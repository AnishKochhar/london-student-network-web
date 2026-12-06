# Database migrations

Production schema changes run only through the `DB migrate` GitHub Actions job
(`.github/workflows/db-migrate.yml`). The production connection string exists
only as the `PROD_DATABASE_URL` repository secret. Nobody applies a migration
to production by hand.

## Add a migration

1. Add `migrations/NNN_short_name.sql`, where NNN is the next number. Files run
   in filename order.
2. Write it so a failure leaves nothing behind. The runner puts each file in its
   own transaction. A file may contain its own leading `BEGIN;` and trailing
   `COMMIT;`; the runner removes that outer pair and wraps the file itself.
   Statements that cannot run inside a transaction (`CREATE INDEX CONCURRENTLY`,
   `ALTER TYPE ... ADD VALUE` on older Postgres) do not work here.
3. Never edit a file after it has been applied. The runner records a SHA-256
   checksum of every applied file and refuses to run if one changed. Add a new
   migration instead. It also refuses if an applied file is deleted or renamed.
4. Optional read-only preflight: put a query in
   `migrations/preflight/<same file name>.sql`. Before that migration runs, the
   job executes it in a `READ ONLY` transaction (always rolled back) and prints
   every row. If any row has a column named `ok` that is false, the run stops
   and the migration is not applied. Select table names and booleans only,
   because the rows appear in the job log. Do not put `BEGIN` or `ROLLBACK` in
   the file.

   ```sql
   SELECT name AS table_name, to_regclass('public.' || name) IS NULL AS ok
   FROM unnest(ARRAY['societies', 'society_sources']) AS name;
   ```
5. Open a PR. Merging to `main` runs the job.

## How the job runs

- Triggers: a push to `main` that touches `migrations/**`, or a manual
  `workflow_dispatch` from `main`. Dispatch from any other branch does nothing.
- One run at a time (`concurrency: db-migrate`). Later runs queue.
- If the `STAGING_DATABASE_URL` secret exists, the job runs against staging
  first and production starts only if staging succeeded. Without it, staging is
  skipped.
- Each target runs `--plan` (lists pending files, applies nothing) and then
  `--apply`. Each file commits in its own transaction together with its row in
  `schema_migrations (filename, checksum, applied_at)`, so a failed file rolls
  back completely and later files do not run.
- Plan and apply pass `--require-baseline`: if `schema_migrations` does not
  exist or has no rows, they stop with a message and change nothing. Only a
  dispatch with `mode = baseline` can create the table, so a forgotten baseline
  can never replay 002 onward.
- The script reads only `DATABASE_URL` and never prints it. Error messages have
  the URL, host, user, password and database name removed.

Manual runs (Actions, DB migrate, Run workflow) take `mode`:

| mode | what it does |
| --- | --- |
| `plan` | lists pending migrations, applies nothing |
| `apply` | plan, then apply |
| `baseline` | records files up to `baseline_to` as applied without running them, then plans |

## One-time baseline for production

Migrations 002 to 016 were applied by hand, and there is no `schema_migrations`
table yet. Before the first real run, dispatch the workflow with
`mode = baseline` and `baseline_to = 016_event_invitations.sql`. That records
002 to 016 without executing them. Then dispatch `mode = plan` and check the
pending list is only what you expect (017 and later). Do this once, before
merging any migration PR, otherwise the first push to `main` fails with a
"dispatch baseline first" message (it will not replay 002 onward).

If the staging database was also built by hand, the same baseline step runs
there first. A staging database created from the current production schema
needs it too.

## Running the runner locally

Only against a throwaway database:

```bash
DATABASE_URL=postgres://postgres:scratch@localhost:5432/scratch pnpm db:migrate --plan
DATABASE_URL=... pnpm db:migrate --apply
DATABASE_URL=... pnpm db:migrate --baseline 016_event_invitations.sql
```

Tests need a throwaway local Postgres. They skip when `TEST_DATABASE_URL` is
unset, and refuse a non-local host because they drop the `public` schema:

```bash
docker run -d --name lsn-mig-pg -e POSTGRES_PASSWORD=scratch -e POSTGRES_DB=scratch -p 54329:5432 postgres:16
TEST_DATABASE_URL=postgres://postgres:scratch@localhost:54329/scratch pnpm test scripts/db-migrate.test.ts
```

## Known gaps

- There is no base schema file. The migrations assume tables such as `users`,
  `events`, `tickets` and `event_registrations` already exist, so a brand new
  empty database cannot be built from `migrations/` alone.
- Two files share the number 007. Filename order runs
  `007_add_analytics_tracking.sql` first, and the baseline treats both as
  covered by `016`.
