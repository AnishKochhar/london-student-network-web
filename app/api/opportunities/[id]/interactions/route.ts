import { NextResponse } from "next/server";
import { currentUser } from "@/app/lib/opportunities/api-helpers";
import { getOpportunityById } from "@/app/lib/opportunities/queries";
import { trackInteraction } from "@/app/lib/opportunities/mutations";
import type { OpportunityInteractionType } from "@/app/lib/opportunities/types";
import {
    createRateLimitResponse,
    getRateLimitIdentifier,
    rateLimitConfigs,
} from "@/app/lib/rate-limit";
import { consumeRateLimit } from "@/app/lib/opportunities/shared-rate-limit";
import {
    MAX_BODY_BYTES,
    MAX_METADATA_KEYS,
    MAX_METADATA_STRING,
} from "@/app/lib/opportunities/interaction-limits";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ALLOWED: OpportunityInteractionType[] = [
    "view",
    "apply_click",
    "share",
    "filter_used",
    "search_used",
    // save/unsave are recorded by the save endpoint
];

const METADATA_KEY = /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/;

type Params = { params: Promise<{ id: string }> };

/** Flat object of short keys with string, number or boolean values; else null. */
function sanitizeMetadata(raw: unknown): Record<string, unknown> | null | false {
    if (raw === undefined || raw === null) return null;
    if (typeof raw !== "object" || Array.isArray(raw)) return false;
    const entries = Object.entries(raw as Record<string, unknown>);
    if (entries.length > MAX_METADATA_KEYS) return false;
    const out: Record<string, unknown> = {};
    for (const [key, value] of entries) {
        if (!METADATA_KEY.test(key)) return false;
        if (typeof value === "string") {
            if (value.length > MAX_METADATA_STRING) return false;
        } else if (typeof value === "number") {
            if (!Number.isFinite(value)) return false;
        } else if (typeof value !== "boolean") {
            return false;
        }
        out[key] = value;
    }
    return entries.length ? out : null;
}

/**
 * POST /api/opportunities/[id]/interactions — record an analytics event.
 * Body: { eventType, metadata? }. Anonymous events are allowed (userId null)
 * but rate limited per IP, and per user when signed in.
 */
export async function POST(req: Request, { params }: Params) {
    const ip = getRateLimitIdentifier(req);
    const ipLimit = await consumeRateLimit(`opp-interactions:ip:${ip}`, rateLimitConfigs.general);
    if (!ipLimit.success) return createRateLimitResponse(ipLimit.resetTime);

    const user = await currentUser();
    if (user?.id) {
        const userLimit = await consumeRateLimit(
            `opp-interactions:user:${user.id}`,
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

    let body: { eventType?: unknown; metadata?: unknown };
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("not an object");
        }
        body = parsed;
    } catch {
        return NextResponse.json({ error: "Invalid body" }, { status: 400 });
    }

    const eventType = body.eventType as OpportunityInteractionType;
    if (typeof eventType !== "string" || !ALLOWED.includes(eventType)) {
        return NextResponse.json(
            { error: "Unsupported eventType" },
            { status: 400 },
        );
    }

    const metadata = sanitizeMetadata(body.metadata);
    if (metadata === false) {
        return NextResponse.json({ error: "Invalid metadata" }, { status: 400 });
    }

    const { id } = await params;
    try {
        const opportunity = await getOpportunityById(id);
        if (!opportunity || opportunity.status !== "published") {
            return NextResponse.json(
                { error: "Opportunity not found" },
                { status: 404 },
            );
        }
        await trackInteraction({
            userId: user?.id ?? null,
            opportunityId: id,
            eventType,
            metadata,
        });
        return NextResponse.json({ ok: true });
    } catch (error) {
        console.error("Error recording interaction:", error);
        // Analytics must never break the UX — return ok even on failure.
        return NextResponse.json({ ok: false });
    }
}
