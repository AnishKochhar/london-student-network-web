import { describe, it, expect } from "vitest";
import { existsSync, readdirSync } from "fs";
import path from "path";

const seedDir = path.resolve(__dirname, "..", "seed");
const routeFiles = ["route.ts", "route.tsx", "route.js", "route.jsx", "route.mjs"];
const pageFiles = ["page.ts", "page.tsx", "page.js", "page.jsx"];

describe("public /seed route", () => {
    it("has no route module at app/seed", () => {
        const found = routeFiles.filter((file) => existsSync(path.join(seedDir, file)));
        expect(found).toEqual([]);
    });

    it("has no page at app/seed", () => {
        const found = pageFiles.filter((file) => existsSync(path.join(seedDir, file)));
        expect(found).toEqual([]);
    });

    it("has no route handlers anywhere under app/seed", () => {
        if (!existsSync(seedDir)) return;
        const entries = readdirSync(seedDir, { recursive: true }) as string[];
        const handlers = entries.filter((entry) => /(^|[\\/])(route|page)\.[cm]?[jt]sx?$/.test(entry));
        expect(handlers).toEqual([]);
    });
});
