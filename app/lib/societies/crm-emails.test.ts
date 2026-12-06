/**
 * CRM (outreach sheet) emails are admin-only. They may be stored in
 * contactEmails, but must never fill publicContactEmail, the only email field a
 * public page can read.
 */

import { describe, it, expect } from "vitest";
import { candidateToDraftSociety, publishSocietyProfile } from "./publish";
import { mergeCandidateIntoSociety } from "./dedupe";
import { createImportCandidate, createSociety } from "./mutations";
import { getSocietyById } from "./queries";

const CRM_EMAIL = "outreach.contact@example.com";

describe("CRM emails never become public", () => {
    it("promoting a CRM candidate keeps the email admin-only", async () => {
        const cand = await createImportCandidate({
            universityId: "ucl",
            rawName: "UCL Crm Society",
            rawEmail: CRM_EMAIL,
            extractedData: { name: "UCL Crm Society", universityId: "ucl" },
        });
        const draft = await candidateToDraftSociety(cand.id);
        expect(draft.publicContactEmail).toBeNull();
        expect(draft.contactEmails).toEqual([CRM_EMAIL]);
    });

    it("publishing a CRM-sourced society leaves publicContactEmail empty", async () => {
        const cand = await createImportCandidate({
            universityId: "lse",
            rawName: "LSE Crm Published Society",
            rawEmail: CRM_EMAIL,
            extractedData: { name: "LSE Crm Published Society", universityId: "lse" },
        });
        const draft = await candidateToDraftSociety(cand.id);
        const { society } = await publishSocietyProfile(draft.id, { force: true });
        expect(society.status).toBe("published");
        expect(society.isPublic).toBe(true);
        expect(society.publicContactEmail).toBeNull();
        expect((await getSocietyById(draft.id))?.publicContactEmail).toBeNull();
    });

    it("merging a CRM candidate into a society does not fill the public email", async () => {
        const soc = await createSociety({
            name: "KCL Crm Merge Society",
            universityId: "kcl",
        });
        const cand = await createImportCandidate({
            universityId: "kcl",
            rawName: "KCL Crm Merge Society",
            rawEmail: CRM_EMAIL,
        });
        const { society } = await mergeCandidateIntoSociety(cand.id, soc.id);
        expect(society?.publicContactEmail).toBeNull();
        expect(society?.contactEmails).toContain(CRM_EMAIL);
    });

    it("still uses a public email the society itself supplied", async () => {
        const cand = await createImportCandidate({
            universityId: "qmul",
            rawName: "QMUL Own Email Society",
            rawEmail: CRM_EMAIL,
            extractedData: {
                name: "QMUL Own Email Society",
                universityId: "qmul",
                publicContactEmail: "hello@qmul-society.example",
            },
        });
        const draft = await candidateToDraftSociety(cand.id);
        expect(draft.publicContactEmail).toBe("hello@qmul-society.example");
    });
});
