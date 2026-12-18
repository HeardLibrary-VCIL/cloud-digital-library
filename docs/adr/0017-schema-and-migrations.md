# 0017. Drizzle schema, forward-only SQL migrations applied by a CDK Trigger

- **Status:** Accepted
- **Date:** 2026-10-08
- **Deciders:** core team (build plan §6.4, §6.5, §6.8; slice S1)
- **Slice:** S1

## Context

The plan fixes the tools (drizzle, the Data API, PGlite for tests, a migrator Lambda run as a
CDK Trigger) but leaves open how migrations are authored and run, how ids are generated, how
closed vocabularies are modelled and where the coded terms come from. Constraints: Lambdas reach
Aurora only through the RDS Data API (no `pg` connection, no session state outside a
transaction, no array parameters), the toolchain has no Docker, and Aurora must stay able to
auto-pause.

## Decision

- **Schema in TypeScript, migrations in SQL.** `packages/db/src/schema.ts` (drizzle) is the
  source of truth; `npm run db:generate -w @cdl/db` (drizzle-kit) writes the next
  `packages/db/migrations/NNNN_<name>.sql` plus its snapshot. Hand-written SQL (functions,
  extensions, data fixes) goes in `drizzle-kit generate --custom` migrations. A unit test fails
  when `schema.ts` and the latest snapshot drift apart, so a schema change without a migration
  cannot pass `verify`.
- **Forward-only, expand/contract.** Committed migrations are never edited; a change that would
  break running code ships as expand (add) → deploy → contract (remove) in separate migrations.
- **Applied by the migrator Lambda as a CDK Trigger** (`Cdl-<stage>-Data`). It runs after the
  cluster and its writer exist, and again whenever its bundle changes (code, migrations or
  seeds) or its configuration does (a replaced cluster changes its environment). drizzle's
  migrator applies all pending migrations in **one Data API transaction** and records them in
  `drizzle.__drizzle_migrations`; a failure rolls back and fails the deployment. The function has
  a reserved concurrency of 1, and CloudFormation never updates the Data stack twice at once, so
  migrations never race. Later slices make their API functions `executeAfter`-depend on the
  Trigger so new code never meets an old schema.
- **Coded terms are data, loaded by the migrator.** `npm run seeds:generate -w @cdl/db`
  regenerates `src/seeds/coded-terms/*.json` from the authoritative sources (RightsStatements.org
  data model at a pinned commit, Creative Commons license RDF, id.loc.gov MARC relators) — not
  copied from Meadow. After the migrations, the migrator syncs each scheme in one transaction:
  inserts new terms, updates changed ones, marks vanished ones `deprecated` (never deletes), and
  writes nothing when nothing changed.
- **UUIDv7 ids from SQL.** Migration 0000 defines `uuid_generate_v7()` (PostgreSQL 18's native
  `uuidv7()` is not in Aurora 17); every surrogate key defaults to it, so ids sort by creation
  time whichever driver inserts the row.
- **`text` + `CHECK`, not enum types,** for closed vocabularies (visibility, work type, statuses),
  so adding a value is one transactional `ALTER TABLE`.
- **Two drivers, one repository API.** `createDataApiDatabase()` (production) and PGlite
  (`@cdl/db/pglite`, tests) both yield a drizzle `Database`; repositories take that type. The
  Data API client retries `DatabaseResumingException` with backoff (Aurora resuming from
  auto-pause) up to a deadline the caller chooses.
- **Full core schema in S1.** The §6.5 tables (collections, works, file sets and steps, work
  documents, revisions, ingest batches and rows, outbox, coded terms) land now, so S4–S6 add
  behaviour, not tables; S6 may still tune `work_documents` with new migrations.

## Alternatives considered

- **Hand-written SQL only** — no type-safe query builder, and nothing catches a schema/code
  drift.
- **A separate migration tool (Flyway, node-pg-migrate)** — needs a `pg` connection, which the
  Data API design rules out (no NAT, no VPC Lambdas).
- **Running migrations from the developer machine** — not repeatable per stage, and the cluster
  is not reachable from outside the VPC anyway.
- **App-generated UUIDv7** — every writer (SQL functions, batch imports, tests) would need the
  same library; a column default is uniform.
- **PostgreSQL enum types** — `ALTER TYPE ... ADD VALUE` cannot be used in the transaction that
  adds it, which complicates one-transaction migrations.

## Consequences

- Data API limits shape the repositories: array parameters must be bound as literals or JSON,
  results are capped at 1 MiB (paginate), and timestamps come back without a time zone (code runs
  with `TZ=UTC`, as Lambda does).
- One transaction per deploy limits a migration to what fits Data API statement timeouts; long
  backfills belong in a job, not a migration.
- Concurrency behaviour (`FOR UPDATE SKIP LOCKED`, lock waits) cannot be tested in PGlite (one
  connection); those tests run against a deployed stage.
- Revisit if a migration ever needs to run outside a transaction (e.g. `CREATE INDEX
CONCURRENTLY` on a large table).
