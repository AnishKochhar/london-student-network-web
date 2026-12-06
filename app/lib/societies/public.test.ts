import { isValidElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toPublicSocieties, type PublicSociety } from "./public";
import { filterSocieties, sortSocieties } from "./selectors";
import type { Society } from "./types";

const PRIVATE_VALUES = [
    "jane.president@gmail.com",
    "crm.private@example.com",
    "committee@society.example",
    "primary-source-uuid",
];
const PRIVATE_KEYS = [
    "contactEmails",
    "publicContactEmail",
    "activityScore",
    "profileCompletenessScore",
    "sourceConfidenceScore",
    "duplicateRiskScore",
    "publishConfidenceScore",
    "primarySourceId",
    "claimStatus",
    "status",
    "isPublic",
    "normalisedName",
    "lastEnrichedAt",
    "lastReviewedAt",
    "createdAt",
    "updatedAt",
    "memberCount",
    "followerCount",
    "membershipUrl",
    "suProfileUrl",
    "instagramUrl",
];

function society(over: Partial<Society> & Pick<Society, "id" | "name">): Society {
    return {
        slug: over.name.toLowerCase().replace(/\s+/g, "-"),
        normalisedName: over.name.toLowerCase(),
        universityId: "kcl",
        universityName: "King's College London",
        universityShortName: "KCL",
        type: "academic",
        category: "Debate",
        tags: ["debate"],
        shortDescription: "Short",
        description: "Long",
        logoUrl: "https://example.com/logo.png",
        suProfileUrl: "https://kclsu.org/x",
        membershipUrl: "https://kclsu.org/join",
        instagramUrl: "https://instagram.com/x",
        publicContactEmail: "committee@society.example",
        contactEmails: ["jane.president@gmail.com", "crm.private@example.com"],
        followerCount: 900,
        memberCount: 120,
        activityScore: 50,
        profileCompletenessScore: 91,
        sourceConfidenceScore: 88,
        duplicateRiskScore: 3,
        publishConfidenceScore: 95,
        lastEnrichedAt: "2026-01-01T00:00:00Z",
        lastReviewedAt: "2026-01-02T00:00:00Z",
        status: "published",
        claimStatus: "unclaimed",
        isPublic: true,
        isFeatured: false,
        primarySourceId: "primary-source-uuid",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-03T00:00:00Z",
        publishedAt: "2026-01-04T00:00:00Z",
        ...over,
    } as Society;
}

const ROWS = [
    society({ id: "a", name: "Chess Society", activityScore: 10 }),
    society({ id: "b", name: "Debating Society", activityScore: 90, isFeatured: true }),
    society({ id: "c", name: "Robotics Society", activityScore: 40 }),
];

describe("toPublicSocieties", () => {
    it("copies only display fields", () => {
        const [first] = toPublicSocieties(ROWS);
        expect(Object.keys(first).sort()).toEqual(
            [
                "activityRank",
                "category",
                "description",
                "id",
                "isFeatured",
                "logoUrl",
                "name",
                "publishedAt",
                "shortDescription",
                "slug",
                "tags",
                "type",
                "universityId",
                "universityShortName",
            ].sort(),
        );
    });

    it("serialises with no private keys or values", () => {
        const json = JSON.stringify(toPublicSocieties(ROWS));
        for (const key of PRIVATE_KEYS) expect(json, key).not.toContain(`"${key}"`);
        for (const value of PRIVATE_VALUES) expect(json, value).not.toContain(value);
    });

    it("does not pass through a column it does not know about", () => {
        const row = { ...ROWS[0], futureSecret: "s3cret" } as unknown as Society;
        expect(JSON.stringify(toPublicSocieties([row]))).not.toContain("s3cret");
    });

    it("ranks by activity, most active first, without exposing the score", () => {
        const out = toPublicSocieties(ROWS);
        const byId = Object.fromEntries(out.map((s) => [s.id, s.activityRank]));
        expect(byId).toEqual({ b: 0, c: 1, a: 2 });
        expect(sortSocieties(out, "activity").map((s) => s.id)).toEqual(["b", "c", "a"]);
        expect(sortSocieties(out, "featured")[0].id).toBe("b");
    });

    it("keeps search and filters working on public rows", () => {
        const out: PublicSociety[] = toPublicSocieties(ROWS);
        expect(filterSocieties(out, { search: "robotics" }).map((s) => s.id)).toEqual(["c"]);
        expect(filterSocieties(out, { universitySlug: "ucl" })).toHaveLength(0);
    });
});

const getPublishedSocieties = vi.fn();
const listUniversities = vi.fn();
vi.mock("@/app/lib/societies/queries", () => ({
    getPublishedSocieties: () => getPublishedSocieties(),
    listUniversities: () => listUniversities(),
}));

import NetworkPage from "@/app/network/page";
import NetworkDirectory from "@/app/components/network/network-directory";

function findProps(node: ReactNode, type: unknown): Record<string, unknown> | null {
    if (Array.isArray(node)) {
        for (const child of node) {
            const hit = findProps(child, type);
            if (hit) return hit;
        }
        return null;
    }
    if (!isValidElement(node)) return null;
    const props = node.props as Record<string, unknown>;
    if (node.type === type) return props;
    return findProps(props.children as ReactNode, type);
}

describe("/network page props", () => {
    beforeEach(() => {
        getPublishedSocieties.mockReset().mockResolvedValue(ROWS);
        listUniversities
            .mockReset()
            .mockResolvedValue([{ id: "kcl", shortName: "KCL" }]);
    });

    it("hands the client directory only public fields", async () => {
        const props = findProps(await NetworkPage(), NetworkDirectory);
        expect(props).not.toBeNull();
        const json = JSON.stringify(props);
        for (const key of PRIVATE_KEYS) expect(json, key).not.toContain(`"${key}"`);
        for (const value of PRIVATE_VALUES) expect(json, value).not.toContain(value);
        expect((props?.societies as PublicSociety[]).map((s) => s.name)).toContain(
            "Debating Society",
        );
    });
});
