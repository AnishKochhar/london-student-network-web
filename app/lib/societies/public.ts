import type { Society } from "./types";

/**
 * The only society shape that may cross into a client component or be
 * serialised into public page HTML. Everything is copied field by field, so a
 * new column on `Society` stays private until it is added here on purpose.
 * Contact emails, scores, source ids and claim state are deliberately absent.
 */
export type PublicSociety = Pick<
    Society,
    | "id"
    | "slug"
    | "name"
    | "universityId"
    | "universityShortName"
    | "type"
    | "category"
    | "tags"
    | "shortDescription"
    | "description"
    | "logoUrl"
    | "isFeatured"
    | "publishedAt"
> & {
    /** 0 is the most active society. Replaces the internal activity score. */
    activityRank: number;
};

export function toPublicSociety(
    society: Society,
    activityRank: number,
): PublicSociety {
    return {
        id: society.id,
        slug: society.slug,
        name: society.name,
        universityId: society.universityId,
        universityShortName: society.universityShortName,
        type: society.type,
        category: society.category ?? null,
        tags: [...(society.tags ?? [])],
        shortDescription: society.shortDescription ?? null,
        description: society.description ?? null,
        logoUrl: society.logoUrl ?? null,
        isFeatured: society.isFeatured,
        publishedAt: society.publishedAt ?? null,
        activityRank,
    };
}

export function toPublicSocieties(societies: Society[]): PublicSociety[] {
    const order = [...societies].sort(
        (a, b) => (b.activityScore ?? 0) - (a.activityScore ?? 0),
    );
    const rank = new Map(order.map((s, i) => [s.id, i]));
    return societies.map((s) => toPublicSociety(s, rank.get(s.id) ?? 0));
}
