/**
 * Spam Protection Utilities
 *
 * Provides time-based validation and rate limiting for form submissions
 */

import crypto from 'crypto';

// Sign form-timing tokens with a dedicated secret, falling back to the app's
// AUTH_SECRET so we never ship a predictable, source-visible signing key.
// (The previous hardcoded fallback let anyone forge valid timing tokens.)
const FORM_SECRET = process.env.FORM_SECRET || process.env.AUTH_SECRET;

function getFormSecret(): string {
    if (!FORM_SECRET) {
        throw new Error(
            'Cannot sign form tokens: set FORM_SECRET (or AUTH_SECRET) in the environment.',
        );
    }
    return FORM_SECRET;
}

// Minimum time (in seconds) a human would take to fill the form
const MIN_FORM_TIME_SECONDS = 3;

// Rate limiting: max submissions per IP within time window
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000; // 1 hour
const MAX_SUBMISSIONS_PER_WINDOW = 5;

// In-memory store for rate limiting (works per serverless instance)
// For production at scale, consider Redis or database-backed solution
interface RateLimitEntry {
    count: number;
    windowStart: number;
}

const rateLimitStore = new Map<string, RateLimitEntry>();

/**
 * Creates a signed timestamp token for form timing validation
 * This token is generated when the form loads and verified on submission
 */
export function createFormToken(): string {
    const timestamp = Date.now().toString();
    const signature = crypto
        .createHmac('sha256', getFormSecret())
        .update(timestamp)
        .digest('hex')
        .substring(0, 16); // Truncate for shorter token

    // Base64 encode to make it URL-safe
    return Buffer.from(`${timestamp}:${signature}`).toString('base64');
}

/**
 * Verifies the form token and checks if enough time has passed
 * Returns { valid: boolean, reason?: string }
 */
export function verifyFormToken(token: string): { valid: boolean; reason?: string } {
    try {
        // Decode the token
        const decoded = Buffer.from(token, 'base64').toString('utf-8');
        const [timestamp, signature] = decoded.split(':');

        if (!timestamp || !signature) {
            return { valid: false, reason: 'Invalid token format' };
        }

        // Verify the signature
        const expectedSignature = crypto
            .createHmac('sha256', getFormSecret())
            .update(timestamp)
            .digest('hex')
            .substring(0, 16);

        if (signature !== expectedSignature) {
            return { valid: false, reason: 'Token signature mismatch' };
        }

        // Check if enough time has passed
        const formLoadTime = parseInt(timestamp, 10);
        const currentTime = Date.now();
        const elapsedSeconds = (currentTime - formLoadTime) / 1000;

        if (elapsedSeconds < MIN_FORM_TIME_SECONDS) {
            return {
                valid: false,
                reason: `Form submitted too quickly (${elapsedSeconds.toFixed(1)}s < ${MIN_FORM_TIME_SECONDS}s minimum)`
            };
        }

        // Token is too old (more than 1 hour) - could be replay attack
        const MAX_TOKEN_AGE_MS = 60 * 60 * 1000; // 1 hour
        if (currentTime - formLoadTime > MAX_TOKEN_AGE_MS) {
            return { valid: false, reason: 'Token expired' };
        }

        return { valid: true };
    } catch {
        return { valid: false, reason: 'Token verification failed' };
    }
}

/**
 * Checks rate limiting for an IP address
 * Returns { allowed: boolean, remaining?: number, reason?: string }
 */
export function checkRateLimit(ip: string): { allowed: boolean; remaining?: number; reason?: string } {
    const now = Date.now();
    const entry = rateLimitStore.get(ip);

    // Clean up old entries periodically
    if (rateLimitStore.size > 10000) {
        for (const [key, value] of rateLimitStore.entries()) {
            if (now - value.windowStart > RATE_LIMIT_WINDOW_MS) {
                rateLimitStore.delete(key);
            }
        }
    }

    if (!entry || now - entry.windowStart > RATE_LIMIT_WINDOW_MS) {
        // New window
        rateLimitStore.set(ip, { count: 1, windowStart: now });
        return { allowed: true, remaining: MAX_SUBMISSIONS_PER_WINDOW - 1 };
    }

    if (entry.count >= MAX_SUBMISSIONS_PER_WINDOW) {
        const resetTime = Math.ceil((entry.windowStart + RATE_LIMIT_WINDOW_MS - now) / 1000 / 60);
        return {
            allowed: false,
            remaining: 0,
            reason: `Rate limit exceeded. Try again in ${resetTime} minutes.`
        };
    }

    entry.count++;
    return { allowed: true, remaining: MAX_SUBMISSIONS_PER_WINDOW - entry.count };
}

/**
 * Gets client IP from request headers (handles proxies like Vercel)
 */
export function getClientIP(request: Request): string {
    // Vercel/Cloudflare headers
    const forwardedFor = request.headers.get('x-forwarded-for');
    if (forwardedFor) {
        return forwardedFor.split(',')[0].trim();
    }

    const realIP = request.headers.get('x-real-ip');
    if (realIP) {
        return realIP;
    }

    // Fallback
    return 'unknown';
}

// ================================
// Cloudflare Turnstile Integration
// ================================

const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const TURNSTILE_TIMEOUT_MS = 5000;

// Error codes Cloudflare returns with success: false when the problem is on its side
const TURNSTILE_OUTAGE_ERROR_CODES = ['internal-error'];

export const TURNSTILE_REJECTION_MESSAGE =
    "We couldn't verify that you're human. Please try again.";

interface TurnstileVerifyResponse {
    success: boolean;
    'error-codes'?: string[];
    challenge_ts?: string;
    hostname?: string;
}

export type TurnstileRejectionCode = 'missing_token' | 'invalid_token';

export interface TurnstileResult {
    success: boolean;
    fallbackAllowed: boolean;
    reason?: string;
    code?: TurnstileRejectionCode;
}

function logTurnstile(event: string, details: Record<string, string>): void {
    console.warn(JSON.stringify({ source: 'turnstile', event, ...details }));
}

/**
 * Verifies a Turnstile token with Cloudflare.
 *
 * - success: true if Turnstile verified the user
 * - fallbackAllowed: true only when the caller may fall back to its other
 *   protections: Turnstile is not configured (no secret), or Cloudflare could
 *   not be reached (network error, timeout, 5xx).
 *
 * When the secret is configured, a missing or rejected token is never
 * allowed to fall back.
 */
export async function verifyTurnstile(token: string | null | undefined, clientIP: string): Promise<TurnstileResult> {
    const secret = process.env.TURNSTILE_SECRET_KEY;

    if (!secret) {
        return { success: false, fallbackAllowed: true, reason: 'Turnstile not configured' };
    }

    if (!token || typeof token !== 'string') {
        logTurnstile('rejected', { reason: 'missing-token', ip: clientIP });
        return { success: false, fallbackAllowed: false, reason: 'missing-token', code: 'missing_token' };
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), TURNSTILE_TIMEOUT_MS);

    try {
        const response = await fetch(TURNSTILE_VERIFY_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: new URLSearchParams({
                secret,
                response: token,
                remoteip: clientIP,
            }),
            signal: controller.signal,
        });

        if (!response.ok) {
            const reason = `HTTP ${response.status}`;
            if (response.status >= 500) {
                logTurnstile('fallback', { reason, ip: clientIP });
                return { success: false, fallbackAllowed: true, reason };
            }
            logTurnstile('rejected', { reason, ip: clientIP });
            return { success: false, fallbackAllowed: false, reason, code: 'invalid_token' };
        }

        const data: TurnstileVerifyResponse = await response.json();

        if (data.success) {
            return { success: true, fallbackAllowed: false };
        }

        const errorCodes = data['error-codes'] ?? [];
        const reason = errorCodes.join(', ') || 'unknown';

        if (errorCodes.some(code => TURNSTILE_OUTAGE_ERROR_CODES.includes(code))) {
            logTurnstile('fallback', { reason, ip: clientIP });
            return { success: false, fallbackAllowed: true, reason };
        }

        logTurnstile('rejected', { reason, ip: clientIP });
        return { success: false, fallbackAllowed: false, reason, code: 'invalid_token' };
    } catch (error) {
        const reason = error instanceof Error ? error.message : 'Unknown error';
        logTurnstile('fallback', { reason, ip: clientIP });
        return { success: false, fallbackAllowed: true, reason };
    } finally {
        clearTimeout(timeoutId);
    }
}
