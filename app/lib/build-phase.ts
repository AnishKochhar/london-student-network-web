// True only while `next build` runs without a database connection string (CI).
// On Vercel the connection string is present at build time, so this is false there
// and pages prerender with real data exactly as before.
export function isBuildWithoutDatabase(): boolean {
    return (
        process.env.NEXT_PHASE === "phase-production-build" &&
        !process.env.POSTGRES_URL
    );
}
