import {
    MAX_METADATA_KEYS,
    MAX_METADATA_STRING,
} from "@/app/lib/opportunities/interaction-limits";
import type { SocietyInteractionType } from "./types";

/** Types the public beacon may record. save and unsave are not accepted here. */
export const PUBLIC_INTERACTION_TYPES: SocietyInteractionType[] = [
    "profile_view",
    "membership_click",
    "instagram_click",
    "website_click",
    "event_click",
    "share",
    "search_result_click",
];

export const SOCIETY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const METADATA_KEY = /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/;

/** Flat object of short keys with string, number or boolean values; else null. */
export function sanitizeMetadata(raw: unknown): Record<string, unknown> | null | false {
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
