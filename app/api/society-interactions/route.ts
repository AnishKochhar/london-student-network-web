import { NextResponse } from "next/server";
import { currentUser } from "@/app/lib/societies/api-helpers";
import { getSocietyById } from "@/app/lib/societies/queries";
import { recordInteraction } from "@/app/lib/societies/mutations";
import {
    PUBLIC_INTERACTION_TYPES,
    SOCIETY_ID,
    sanitizeMetadata,
} from "@/app/lib/societies/interaction-input";
import type { SocietyInteractionType } from "@/app/lib/societies/types";
import {
    createRateLimitResponse,
    getRateLimitIdentifier,
    rateLimitConfigs,
} from "@/app/lib/rate-limit";
import { consumeRateLimit } from "@/app/lib/opportunities/shared-rate-limit";
import { MAX_BODY_BYTES } from "@/app/lib/opportunities/interaction-limits";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/society-interactions  { societyId, type, metadata? }
 *
 * Public analytics endpoint (logged or anonymous). Inbound only: it records a
 * row and never sends anything. Rate limited per IP (and per user when signed
 * in) through the shared Redis-backed limiter, body and metadata are size
 * capped, the type is whitelisted, and it only records for published and
 * public societies.
 */
export async function POST(req: Request) {
    const ip = getRateLimitIdentifier(req);
    const ipLimit = await consumeRateLimit(`society-interactions:ip:${ip}`, rateLimitConfigs.general);
    if (!ipLimit.success) return createRateLimitResponse(ipLimit.resetTime);

    const user = await currentUser();
    if (user?.id) {
        const userLimit = await consumeRateLimit(
            `society-interactions:user:${user.id}`,
            rateLimitConfigs.general,
        );
        if (!userLimit.success) return createRateLimitResponse(userLimit.resetTime);
    }

    const declared = Number(req.headers.get("content-length") ?? 0);
    if (declared > MAX_BODY_BYTES) {
        return NextResponse.json({ error: "Body too large" }, { status: 413 });
    }
    let raw: string;
    try {
        raw = await req.text();
    } catch {
        return NextResponse.json({ error: "Invalid body" }, { status: 400 });
    }
    if (Buffer.byteLength(raw) > MAX_BODY_BYTES) {
        return NextResponse.json({ error: "Body too large" }, { status: 413 });
    }

    let body: { societyId?: unknown; type?: unknown; metadata?: unknown };
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("not an object");
        }
        body = parsed;
    } catch {
        return NextResponse.json({ error: "Invalid body" }, { status: 400 });
    }

    const type = body.type as SocietyInteractionType;
    if (typeof type !== "string" || !PUBLIC_INTERACTION_TYPES.includes(type)) {
        return NextResponse.json({ error: "Unsupported type" }, { status: 400 });
    }
    if (typeof body.societyId !== "string" || !SOCIETY_ID.test(body.societyId)) {
        return NextResponse.json({ error: "Invalid societyId" }, { status: 400 });
    }

    const metadata = sanitizeMetadata(body.metadata);
    if (metadata === false) {
        return NextResponse.json({ error: "Invalid metadata" }, { status: 400 });
    }

    try {
        const society = await getSocietyById(body.societyId);
        if (!society || society.status !== "published" || !society.isPublic) {
            return NextResponse.json({ error: "Society not found" }, { status: 404 });
        }
        await recordInteraction(body.societyId, type, {
            userId: user?.id ?? null,
            metadata: metadata ?? undefined,
        });
        return NextResponse.json({ ok: true });
    } catch (error) {
        console.error("Error recording society interaction:", error);
        return NextResponse.json({ ok: false });
    }
}
