/**
 * Unit tests must never reach a real database. Anything that decides between
 * "database mode" and "in-memory mode" (for example hasDb() in
 * app/lib/societies/db.ts) or builds a Postgres client reads one of these, so
 * they are removed before any test file loads, whatever the shell or CI has set.
 */
import { DB_ENV_VARS } from "./vitest.db-env";

for (const name of DB_ENV_VARS) {
    delete process.env[name];
}
