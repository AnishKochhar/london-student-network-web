import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { safeHttpUrl } from "./safe-url";
import TrackedLink from "@/app/components/network/tracked-link";

describe("safeHttpUrl", () => {
    it.each([
        ["https://www.kclsu.org/activities", "https://www.kclsu.org/activities"],
        ["http://example.com", "http://example.com"],
        ["  https://example.com/a  ", "https://example.com/a"],
        ["HTTPS://EXAMPLE.COM", "HTTPS://EXAMPLE.COM"],
    ])("allows %s", (input, expected) => {
        expect(safeHttpUrl(input)).toBe(expected);
    });

    it.each([
        "javascript:alert(1)",
        "JaVaScRiPt:alert(1)",
        "  javascript:alert(1)",
        "data:text/html,<script>alert(1)</script>",
        "vbscript:msgbox(1)",
        "mailto:a@b.co",
        "ftp://example.com",
        "file:///etc/passwd",
        "//example.com",
        "/relative/path",
        "instagram.com/society",
        "not a url",
        "",
    ])("rejects %s", (input) => {
        expect(safeHttpUrl(input)).toBeNull();
    });

    it("rejects null and undefined", () => {
        expect(safeHttpUrl(null)).toBeNull();
        expect(safeHttpUrl(undefined)).toBeNull();
    });
});

describe("TrackedLink", () => {
    const render = (href: string) =>
        renderToStaticMarkup(
            createElement(TrackedLink, {
                societyId: "s1",
                type: "website_click",
                href,
                className: "btn",
                children: "Visit",
            }),
        );

    it("renders an http(s) url as a link that opens safely", () => {
        const html = render("https://example.com/x");
        expect(html).toContain('<a href="https://example.com/x"');
        expect(html).toContain('rel="noopener noreferrer"');
    });

    it("renders a javascript: url as plain text with no href", () => {
        const html = render("javascript:alert(1)");
        expect(html).not.toContain("<a");
        expect(html).not.toContain("href");
        expect(html).toContain("Visit");
    });
});
