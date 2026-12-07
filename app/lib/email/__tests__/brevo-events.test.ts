import { describe, it, expect } from "vitest";
import {
    bounceTypeFor,
    getEventTime,
    isWebhookAuthorized,
    mapBrevoEvent,
    normalizeMessageId,
} from "../brevo-events";

describe("mapBrevoEvent", () => {
    it.each([
        ["request", "sent"],
        ["delivered", "delivered"],
        ["opened", "opened"],
        ["unique_opened", "opened"],
        ["click", "clicked"],
        ["hard_bounce", "bounced"],
        ["soft_bounce", "bounced"],
        ["blocked", "bounced"],
        ["invalid_email", "bounced"],
        ["spam", "spam"],
        ["unsubscribed", "unsubscribed"],
        ["error", "dropped"],
    ])("maps %s to %s", (brevo, ours) => {
        expect(mapBrevoEvent(brevo)).toBe(ours);
    });

    it("ignores events we do not store", () => {
        expect(mapBrevoEvent("deferred")).toBeNull();
        expect(mapBrevoEvent("something_new")).toBeNull();
    });
});

describe("bounceTypeFor", () => {
    it("labels bounce kinds", () => {
        expect(bounceTypeFor("hard_bounce")).toBe("hard");
        expect(bounceTypeFor("soft_bounce")).toBe("soft");
        expect(bounceTypeFor("blocked")).toBe("blocked");
        expect(bounceTypeFor("delivered")).toBeNull();
    });
});

describe("normalizeMessageId", () => {
    it("strips angle brackets so send and webhook ids compare equal", () => {
        expect(normalizeMessageId("<abc@smtp-relay.mailin.fr>")).toBe("abc@smtp-relay.mailin.fr");
        expect(normalizeMessageId("abc@smtp-relay.mailin.fr")).toBe("abc@smtp-relay.mailin.fr");
        expect(normalizeMessageId(undefined)).toBeNull();
        expect(normalizeMessageId("  ")).toBeNull();
    });
});

describe("getEventTime", () => {
    it("prefers ts_event, then ts, then ts_epoch", () => {
        expect(getEventTime({ event: "x", email: "a", ts_event: 1700000000, ts: 1 }).toISOString()).toBe(
            "2023-11-14T22:13:20.000Z",
        );
        expect(getEventTime({ event: "x", email: "a", ts: 1700000000 }).getTime()).toBe(1700000000000);
        expect(getEventTime({ event: "x", email: "a", ts_epoch: 1700000000000 }).getTime()).toBe(
            1700000000000,
        );
    });
});

describe("isWebhookAuthorized", () => {
    it("accepts the secret as a bearer token", () => {
        expect(isWebhookAuthorized("s3cret", "Bearer s3cret", null)).toBe(true);
    });

    it("accepts the secret as a query parameter", () => {
        expect(isWebhookAuthorized("s3cret", null, "s3cret")).toBe(true);
    });

    it("rejects a wrong or missing secret", () => {
        expect(isWebhookAuthorized("s3cret", "Bearer nope", null)).toBe(false);
        expect(isWebhookAuthorized("s3cret", null, "nope")).toBe(false);
        expect(isWebhookAuthorized("s3cret", null, null)).toBe(false);
        expect(isWebhookAuthorized("s3cret", "s3cret", null)).toBe(false);
    });

    it("refuses everything when no secret is configured", () => {
        expect(isWebhookAuthorized(undefined, "Bearer ", "")).toBe(false);
        expect(isWebhookAuthorized("", "Bearer x", "x")).toBe(false);
    });
});
