# Database migrations

Production schema changes run only through the `DB migrate` GitHub Actions job
(`.github/workflows/db-migrate.yml`). Nobody applies a migration to production
by hand.

## One-time setup (repository admin)

The connection strings are **environment secrets**, not repository secrets. A
repository secret can be read by a workflow file pushed on any branch; an
environment secret is released only to jobs that run on the branches the
environment allows.

1. Settings, Environments, New environment: `prod-db`. Under Deployment
   branches and tags choose "Selected branches and tags" and add `main` only.
   Required reviewers are optional.
2. Add the secret `PROD_DATABASE_URL` to that environment (never to the
   repository secrets).
3. Optional staging: create an environment `staging-db`, also limited to `main`,
   with the secret `STAGING_DATABASE_URL`. Without that secret the staging job
   does nothing.

   Do not reuse the `Production` environment that Vercel creates: it has no
   branch restriction, and environment names are case-insensitive, so
   `production` would be the same environment.
4. Use the **direct** Neon connection string (the host has no `-pooler`), which
   is what Neon recommends for schema changes, and end it with
   `?sslmode=verify-full`. Do not use `channel_binding` options you have not
   tested. The runner works through a pooled URL too (its locks are
   transaction-scoped), but use the direct one.

## Add a migration

1. Add `migrations/NNN_short_name.sql`, where NNN is the next number. Files run
   in filename order.
2. Write it so a failure leaves nothing behind. The runner puts each file in its
   own transaction. A file may contain exactly one leading `BEGIN;` and one
   trailing `COMMIT;`; the runner strips that pair and wraps the file itself.
   Any other top-level `BEGIN`, `COMMIT`, `ROLLBACK`, `END`, `ABORT` or
   `START TRANSACTION` is rejected by `--plan` and `--apply` before anything
   runs, and the runner also checks it is still in its own transaction before
   it records the file. Statements that cannot run inside a transaction
   (`CREATE INDEX CONCURRENTLY`, `ALTER TYPE ... ADD VALUE` on older Postgres)
   do not work here.
3. Never edit a file after it has been applied. The runner records a SHA-256
   checksum of every applied file and refuses to run if one changed. Add a new
   migration instead. It also refuses if an applied file is deleted or renamed.
4. Optional read-only preflight: put a query in
   `migrations/preflight/<same file name>.sql`. Before that migration runs, the
   job executes it in a `READ ONLY` transaction (always rolled back) and prints
   every row. If any row has a column named `ok` that is not exactly true (false
   or NULL), the run stops and the migration is not applied. A preflight must
   not contain `COMMIT`, `ROLLBACK` or `BEGIN`. Select table names and booleans only,
   because the rows appear in the job log. Do not put `BEGIN` or `ROLLBACK` in
   the file.

   ```sql
   SELECT name AS table_name, to_regclass('public.' || name) IS NULL AS ok
   FROM unnest(ARRAY['societies', 'society_sources']) AS name;
   ```
5. Ship the migration in its own PR, separate from application code. Keep it
   additive only: new tables, new nullable or defaulted columns, new indexes.
   Do not drop, rename or retype anything the live site still reads. Merge the
   migration PR first and check the job went green; only then merge the code
   that needs it. Merging to `main` runs the job.
6. On a table the live site reads or writes (`events`, `users`,
   `event_registrations`, `tickets`, `event_payments`), start the file with
   `SET LOCAL lock_timeout = '5s';`. It lasts only for that file's transaction.
   If another session holds a conflicting lock, the migration fails fast and
   rolls back instead of queueing behind it and blocking every query that
   follows. Re-run the job when traffic is quiet.

## How the job runs

- The jobs use the `staging-db` and `prod-db` environments and run only on `main`. Actions are pinned by commit SHA, checkout does not persist credentials, and the job uses Node 24.
- Triggers: a push to `main` that touches `migrations/**`, or a manual
  `workflow_dispatch` from `main`. Dispatch from any other branch does nothing.
- One run at a time (`concurrency: db-migrate`). GitHub keeps only one waiting
  run per group and a newer waiting run replaces an older one. That is
  harmless for apply runs (each applies everything pending), but a plan or
  baseline dispatch made while another run is going can be dropped, so check
  that it actually ran.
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
| `baseline` | records files up to `baseline_to` as applied without running them, then plans. Refused if `schema_migrations` already has any rows, so it can only be run once per database |

## One-time baseline for production

Migrations 002 to 016 were applied by hand, and there is no `schema_migrations`
table yet. Plan and apply refuse to run on a database where that table is
missing or empty, so a forgotten baseline cannot replay 002 onward. Before the
first real run, dispatch the workflow with
`mode = baseline` and `baseline_to = 016_event_invitations.sql`. That records
002 to 016 without executing them. Then dispatch `mode = plan` and check the
pending list is only what you expect (017 and later). Do this once, before
merging any migration PR, otherwise the first push to `main` fails with a
"dispatch baseline first" message (it will not replay 002 onward). Baseline
cannot be re-run: if it recorded the wrong range, someone with database access
has to correct `schema_migrations` by hand.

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

- The transaction-control check is a small scanner, not a full SQL parser. It
  understands comments, quoted strings (including `E'...'` backslash escapes),
  quoted identifiers and dollar quotes, and skips `$` inside identifiers. The
  runner's transaction check is the backstop for anything it misses: a file
  that ends the runner's transaction is not recorded and the run stops, but
  statements that committed before that point stay committed. Review
  migrations for stray transaction statements.

- `000_base_schema.sql` recreates the tables, functions and triggers that exist
  on production but are created by no migration (`users`, `events`, `tickets`,
  `event_registrations` and the rest), taken from a schema-only snapshot of
  production. It sorts first, so a brand new empty database can be built from
  `migrations/` alone with a local `pnpm db:migrate --apply` (the workflow
  cannot do this: it refuses an empty tracking table). On production it is
  recorded by the baseline and never run, so it is checksum-final: never edit it.
  `016a_backfill_missing_schema.sql` adds what production lacked from 002 to 016
  (`events.link_only`) plus `event_payments.donation_amount`, which no earlier
  migration creates. Its name sorts after `016_event_invitations.sql` on
  purpose: the baseline records every file whose name is at or before
  `baseline_to`, so a backfill named `016_1_...` would be recorded as applied
  and never run.
- Two files share the number 007. Filename order runs
  `007_add_analytics_tracking.sql` first, and the baseline treats both as
  covered by `016`.
