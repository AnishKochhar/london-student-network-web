import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { mockReserve, mockRelease, mockSendViaBrevo } = vi.hoisted(() => ({
    mockReserve: vi.fn(),
    mockRelease: vi.fn(),
    mockSendViaBrevo: vi.fn(),
}));

vi.mock("@vercel/postgres", () => ({ sql: vi.fn() }));

vi.mock("../daily-cap", async () => {
    const actual = await vi.importActual<typeof import("../daily-cap")>("../daily-cap");
    return { ...actual, reserveSlot: mockReserve, releaseSlot: mockRelease };
});

vi.mock("../brevo", async () => {
    const actual = await vi.importActual<typeof import("../brevo")>("../brevo");
    return { ...actual, sendViaBrevo: mockSendViaBrevo };
});

import { sendEmail, EmailDeferredError } from "../send";
import { BrevoSendError } from "../brevo";

const payload = {
    to: "student@example.com",
    from: "hello@londonstudentnetwork.com",
    subject: "Hi",
    text: "Hello",
};

describe("sendEmail", () => {
    beforeEach(() => {
        vi.resetAllMocks();
        process.env.BREVO_API_KEY = "test-key";
        mockReserve.mockResolvedValue(true);
        mockRelease.mockResolvedValue(undefined);
        mockSendViaBrevo.mockResolvedValue({ messageId: "<abc@smtp-relay.mailin.fr>" });
    });

    afterEach(() => {
        delete process.env.BREVO_API_KEY;
    });

    it("sends transactional mail by default and returns the message id", async () => {
        await expect(sendEmail(payload)).resolves.toEqual({
            success: true,
            messageId: "<abc@smtp-relay.mailin.fr>",
        });
        expect(mockReserve).toHaveBeenCalledWith("transactional", expect.any(Object), expect.any(Date));
    });

    it("defers bulk mail without calling the provider when the budget is used up", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        mockReserve.mockResolvedValue(false);

        await expect(sendEmail(payload, { priority: "bulk" })).rejects.toBeInstanceOf(
            EmailDeferredError,
        );
        expect(mockSendViaBrevo).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("Deferred bulk send"));
        warn.mockRestore();
    });

    it("still sends transactional mail when the counter cannot be written", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        mockReserve.mockRejectedValue(new Error("db down"));

        await expect(sendEmail(payload)).resolves.toMatchObject({ success: true });
        expect(mockSendViaBrevo).toHaveBeenCalledTimes(1);
        error.mockRestore();
    });

    it("defers bulk mail when the counter cannot be read (table missing, db error)", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        mockReserve.mockRejectedValue(new Error('relation "email_daily_usage" does not exist'));

        await expect(sendEmail(payload, { priority: "bulk" })).rejects.toBeInstanceOf(
            EmailDeferredError,
        );
        expect(mockSendViaBrevo).not.toHaveBeenCalled();
        warn.mockRestore();
    });

    it("defers bulk mail when BREVO_API_KEY is not set", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        delete process.env.BREVO_API_KEY;

        await expect(sendEmail(payload, { priority: "bulk" })).rejects.toBeInstanceOf(
            EmailDeferredError,
        );
        expect(mockReserve).not.toHaveBeenCalled();
        expect(mockSendViaBrevo).not.toHaveBeenCalled();
        warn.mockRestore();
    });

    it("defers bulk mail on a retryable provider failure and gives the slot back", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        for (const status of [null, 401, 429, 503]) {
            mockRelease.mockClear();
            mockSendViaBrevo.mockRejectedValue(new BrevoSendError("provider trouble", status));
            await expect(sendEmail(payload, { priority: "bulk" })).rejects.toBeInstanceOf(
                EmailDeferredError,
            );
            expect(mockRelease).toHaveBeenCalledTimes(1);
        }
        warn.mockRestore();
    });

    it("does not defer bulk mail the provider rejects for the message itself", async () => {
        mockSendViaBrevo.mockRejectedValue(new BrevoSendError("invalid recipient", 400));

        const error = await sendEmail(payload, { priority: "bulk" }).catch((e) => e);
        expect(error).not.toBeInstanceOf(EmailDeferredError);
        expect(error.message).toContain("invalid recipient");
    });

    it("never defers transactional mail on provider failures", async () => {
        mockSendViaBrevo.mockRejectedValue(new BrevoSendError("down", 503));
        const error = await sendEmail(payload).catch((e) => e);
        expect(error).not.toBeInstanceOf(EmailDeferredError);
    });

    it("gives the slot back on the day it was taken", async () => {
        mockSendViaBrevo.mockRejectedValue(new Error("Brevo rejected the email (HTTP 400)"));
        await sendEmail(payload, { priority: "bulk" }).catch(() => undefined);
        const reservedAt = mockReserve.mock.calls[0][2];
        expect(mockRelease).toHaveBeenCalledWith("bulk", reservedAt);
    });

    it("gives the slot back when the provider rejects the send", async () => {
        mockSendViaBrevo.mockRejectedValue(new Error("Brevo rejected the email (HTTP 400)"));

        await expect(sendEmail(payload, { priority: "bulk" })).rejects.toThrow(/Brevo rejected/);
        expect(mockRelease).toHaveBeenCalledWith("bulk", expect.any(Date));
    });

    it("fails clearly when BREVO_API_KEY is missing for transactional mail", async () => {
        delete process.env.BREVO_API_KEY;
        await expect(sendEmail(payload)).rejects.toThrow(/BREVO_API_KEY/);
        expect(mockReserve).not.toHaveBeenCalled();
    });

    it("rejects a message with no body", async () => {
        await expect(sendEmail({ to: "a@b.com", subject: "x" })).rejects.toThrow(/text|html/);
    });
});
