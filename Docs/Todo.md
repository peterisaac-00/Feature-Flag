# Todo

## M0.1 — Confirm v1 contract for M1 ✅

Status: Completed

Work completed:
- Reviewed the six M0.1 proposed decisions against `Docs/Details.md` and `Docs/Architecture.md`; all six match the documented M1–M2 contract.
- Recorded the confirmed answers in `Docs/Details.md` under `## Resolved Decisions (M0.1)`.
- Updated `Docs/Details.md` `## Open Questions` so resolved contract questions are removed and all non-blocking or deferred questions remain open.
- Verified that no decision blocking M1 remains open.
- Normalized two proposal terms to the documented contract names: the archived-flag outcome is recorded as `reason: FLAG_ARCHIVED` (not `status`), and the 503 outcome applies when the flag definition cannot be loaded at all. An existing active flag that cannot be evaluated still returns its `defaultValue` with `reason: DEFAULT`.

Confirmed decisions:
- [x] Single workspace per deployment; Boolean flags only.
- [x] RESTful routes, camelCase JSON fields, offset-based pagination, a unified error envelope, and six defined reason codes.
- [x] Four operators: `equals`, `not_equals`, `in`, and `not_in`. Flat string context. Empty conditions act as a "catch-all."
- [x] Archived flags return `false` with reason `FLAG_ARCHIVED`. Strict separation between management keys and evaluation keys.
- [x] Boolean `defaultValue`; mandatory `userId`; deterministic rollout using SHA-256 and `BigInt`; no caller-provided fallbacks; 503 `service_unavailable` if the definition fails to load.
- [x] 32-byte random API keys with `ffm_`/`ffe_` prefixes; stored as SHA-256 hashes; flag keys are immutable and permanently reserved.

Remaining open questions in `Docs/Details.md` (non-blocking for M1, recorded as open):
- v2 dashboard/API key management, batch evaluation, client SDKs, unarchive route, and corrupted-config reporting beyond logs.
- Rate limits and maximum request body size.
- Cache topology, cache update ordering, Pub/Sub publish-failure reconciliation, audit retention/key-event auditing, archival retention.
- Production TLS details, API key rotation/expiration, additional key scopes, provisioning CLI bootstrap security, CORS, sensitive-attribute logging.
- Performance targets/load profile, Docker resource limits, alerting/monitoring, and v2 dashboard design approval questions.

## M0.2 — Record stage ownership for unresolved questions ✅

Status: Completed

Work completed:
- Reviewed the unresolved questions in `Docs/Details.md`, recorded the accepted stage ownership there under `## Open Questions`, and tagged every remaining question as open with its stage handling; the duplicate Open Questions list was removed from `Docs/Phase.md` so `Docs/Details.md` is the single source.
- Left the cache versioning/ordering, Pub/Sub publish-failure, request body size, rate limiting, and all other open questions unanswered; none was removed or treated as decided.
- Kept the existing v1 scope and M1 contract unchanged; no implementation decision was made beyond stage ownership.

Stage ownership accepted (ownership only — the questions remain open):
- [x] Cache update messages: version numbers or sequence checks to reject out-of-order updates go to M4 — Cache & Invalidation (M4.1). Decide with the owner and record in the Cache sections of `Docs/Details.md` before implementing Pub/Sub update application.
- [x] Pub/Sub publish failure while the connection stays up, and how reconciliation is triggered, goes to M4 — Cache & Invalidation (M4.1, M4.6). Decide and record the convergence mechanism, then prove convergence with a test before the cache is done.
- [x] Maximum request body size goes to M5 — Security and Operational Hardening (M5.1). Confirm with the owner and enforce, or record an explicit deferral.
- [x] Rate limiting stays deferred from v1. It remains open and no v1 milestone adds it.
- [x] All other open questions in `Docs/Details.md`: only questions blocking the current milestone are settled at that point with the owner; the rest stay open and are asked before related implementation starts. Never assumed.

Still open and not decided in M0.2:
- [ ] Cache update ordering/versioning decision (M4.1).
- [ ] Pub/Sub publish-failure convergence mechanism and tests (M4.1, M4.6).
- [ ] Maximum request body size (M5.1).
- [ ] Rate limiting (deferred from v1).
- [ ] All other Open Questions in `Docs/Details.md` (as needed; never assumed).

## M0.3 — Lock stack and scripts ✅

Status: Completed

Work completed:
- Scaffolded the `Backend/` toolchain: `Backend/package.json`, `Backend/package-lock.json`, `Backend/tsconfig.json` (TypeScript 7 strict), `Backend/tsconfig.build.json`, and `Backend/.gitignore`.
- Pinned exact backend npm versions in `Backend/package.json` and generated the lockfile with `npm install`.
- Recorded the locked versions and all six required commands in `Docs/Architecture.md` under `### Locked backend stack and scripts (M0.3)`.
- Verified the toolchain locally with Node.js v24.16.0 and npm 11.13.0: TypeScript 7.1.2, Vitest 5.1.2, and Prisma 7.10.1 respond correctly; a temporary smoke module confirmed Node 24 direct TypeScript execution and TypeScript 7 emission to `dist/` with `.ts` imports rewritten to `.js` (smoke artifacts removed).
- Left application source, schema, migrations, Docker Compose, and API routes to their assigned milestones; no M1 behavior was implemented in M0.3.

Locked stack:
- [x] Node.js 24 LTS (`engines.node`: `>=24 <25`; local toolchain v24.16.0) and npm 11.13.0.
- [x] TypeScript 7.1.2 strict (`tsconfig.json` + `tsconfig.build.json`) targeting ES2024 with NodeNext modules.
- [x] Express 5.3.0, Zod 4.6.7, ioredis 6.2.0, pino 10.4.0, pino-http 11.0.0.
- [x] Prisma 7.10.1 (`prisma`, `@prisma/client`, and `@prisma/adapter-pg`).
- [x] Vitest 5.1.2 and Supertest 7.3.2, plus `@types/node` 24.19.5, `@types/express` 5.0.6, and `@types/supertest` 7.2.1.
- [x] PostgreSQL 16 and Redis 7 services (image tags to be pinned in Docker Compose in M1.1); Docker Compose v5.3.1 locally.
- [x] k6 v2.4.0 recorded for the M6.2 load test (installed separately from npm).

Locked scripts (`Backend/package.json`):
- [x] `dev`: `node --watch --env-file-if-exists=.env src/server.ts`
- [x] `start`: `node --env-file-if-exists=.env dist/server.js`
- [x] `build`: `tsc -p tsconfig.build.json`
- [x] `test`: `vitest run`
- [x] `migrate`: `prisma migrate deploy`
- [x] `provision`: `node --env-file-if-exists=.env src/cli/provision.ts`

Known toolchain note:
- `npm audit` reports 3 high advisories in the Prisma 7 CLI dependency chain (`prisma@7.10.1` -> `@prisma/config@7.10.1` -> `effect@3.20.0`, GHSA-7589-6fvf-x4pw). The only npm-proposed fix downgrades to Prisma 6.12.0, which violates the locked Prisma 7 stack, so it was not applied. Revisit when Prisma 7.10.x ships a patched dependency.

## M1.1 — Local infrastructure ✅

Status: Completed

Work completed:
- Added `Infra/docker-compose.yml` with `postgres:16.16-alpine` and `redis:7.4.12-alpine` (pinned patches of PostgreSQL 16 and Redis 7), named volumes `postgres-data` and `redis-data`, healthchecks (`pg_isready`, `redis-cli ping`), and `restart: unless-stopped`. Compose project name is `feature-flag`.
- Bound both local services to loopback only: PostgreSQL on `127.0.0.1:5433` and Redis on `127.0.0.1:6380`, per owner decision to avoid the ports held by the local `webhook-delivery-system` stack. Redis runs with `--appendonly yes` so the named volume holds its data.
- Added `Infra/.env.example` with `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`, `POSTGRES_PORT`, `REDIS_PORT`, `DATABASE_URL`, and `REDIS_URL` matching the Compose services; the backend values can be copied into `Backend/.env`, which the backend scripts load.
- All infrastructure files live under `Infra/` (`docker-compose.yml` and `.env.example`); no compose or example env files remain outside it.
- Verified local stack from a clean state: `docker compose up -d --wait` in `Infra/` created both volumes and both containers reported healthy; PostgreSQL answered `select version()` with 16.16 and Redis answered `PONG`; host ports 5433 and 6380 accepted connections; a Redis key and a PostgreSQL row survived `docker compose restart`; test data was removed afterwards. The local stack is left running.

## M1.2 — Schema and migration ✅

Status: Completed

Work completed:
- Added `Backend/prisma.config.ts` and `Backend/prisma/schema.prisma` with Prisma models `Flag`, `TargetingRule`, `RuleCondition`, `ApiKey`, and `AuditLog` mapped to snake_case tables, plus enums for API key type, rule operator, and audit action.
- Used UUID primary keys (`UUID DEFAULT gen_random_uuid()`), `TIMESTAMPTZ(3)` timestamps, ordered child rows with unique `(flagId, position)` / `(ruleId, position)` constraints, and foreign keys to flags, rules, and acting API keys.
- Kept flag keys globally unique across active and archived flags, rollout percentages constrained by `flags_rolloutPercentage_check` to 0–100, and the list-order indexes `flags_updatedAt_id_idx` and `audit_logs_createdAt_id_idx` on the documented descending columns.
- Added the initial migration `Backend/prisma/migrations/20261221184109_init/migration.sql` with the check constraint included and `migration_lock.toml`.
- Added integration tests in `Backend/test/schema.integration.test.ts` (with a temporary-database helper in `Backend/test/helpers/test-database.ts`) covering a clean `prisma migrate deploy`, UUID defaults, rule/condition relations and cascades, foreign-key violations, unique positions and hashes, archived flag key uniqueness, the rollout check constraint, enum enforcement, audit actor/flag links and delete restrictions, and the required indexes.
- Applied the migration to the local `feature_flag` database with `npm run migrate`; `prisma migrate status` reports the schema up to date.
- Verified `npm test` (9 tests passing) and `npx tsc --noEmit -p tsconfig.json`. `npm run build` still has no `src/` inputs until the API skeleton arrives in M1.4.

## M1.3 — Provisioning ✅

Status: Completed

Work completed:
- Added `Backend/src/lib/api-keys.ts` with the shared key helpers: Management keys use `ffm_<base64url(32 random bytes)>`, Evaluation keys use `ffe_<base64url(32 random bytes)>`, and hashing is lowercase SHA-256 hex over the full plaintext key.
- Added `Backend/src/lib/prisma.ts` (`createPrismaClient` with `@prisma/adapter-pg`) and `Backend/src/provisioning.ts` (`provisionFirstManagementApiKey`). Provisioning runs in one transaction, takes a table lock so concurrent runs cannot both create a first key, refuses when an active Management key already exists, and stores only the hash with `type: management`, no name, and no revoked state.
- Added the operator-only CLI at `Backend/src/cli/provision.ts`, wired to the locked `npm run provision` script. It loads `DATABASE_URL` from the environment or `Backend/.env`, prints the plaintext key once with the new key id and creation time, never prints the hash, and exits 1 with a generic message (no connection URL or secret) on failure.
- Added unit tests in `Backend/test/api-keys.test.ts` (formats, 32-byte base64url payload, uniqueness, SHA-256 vector) and integration tests in `Backend/test/provision.integration.test.ts` against a fresh migrated temporary database. The integration tests run the real CLI and cover: one printed `ffm_...` key, stored SHA-256 hash only, no plaintext in the persisted row, no audit entries, hash-lookup usability, refusal on a second run, concurrent provisioning leaving exactly one key, and an unreachable database failing without leaking connection secrets.
- Verified `npm test` (18 tests passing across 3 files), `npx tsc --noEmit -p tsconfig.json`, `npm run build`, and a manual `npm run provision` run against a fresh temporary migrated database (one key printed, second run refused, temporary database removed afterwards).

## M1.4 — API skeleton ✅

Status: Completed

Work completed:
- Added `Backend/src/config.ts` with Zod-validated environment configuration: required `DATABASE_URL` (`postgresql://` or `postgres://`) and `REDIS_URL` (`redis://` or `rediss://`), optional `PORT` defaulting to `3000` (integer 1–65535), and optional `LOG_LEVEL` defaulting to `info`. Invalid configuration raises `ConfigValidationError` with safe path/message issues that never echo URL secrets or values.
- Added `Backend/src/lib/logger.ts` using Pino with redaction for Authorization/cookie headers and key, plaintext-key, hash, password, secret, and token fields. Added `Backend/src/lib/redis.ts` for Redis connection setup only (`lazyConnect`, explicit connect + `PING`, error logging, clean close); no caching, compiled cache, or Pub/Sub was added (reserved for M4).
- Added `Backend/src/lib/errors.ts` with the shared `AppError` / `ValidationError` types, Zod issue mapping to `{ path, message }`, and `parseWithSchema` helper for later route validation.
- Added `Backend/src/app.ts`: Express 5 app with `x-powered-by` disabled, `pino-http` request logging with generated UUID request ids returned in `x-request-id`, JSON body parsing, a not-found handler, and one error handler producing `{ "error": { "code", "message", "details" } }`. App errors keep their status/code/message/details; Zod and malformed-JSON errors return `400 validation_error` with `details.issues`; unknown routes return `404 not_found`; unexpected errors log only the error class and request id and return `503 service_unavailable` without stack traces or internal details.
- Added `Backend/src/server-runtime.ts` (`startApiServer`) and `Backend/src/server.ts`: config is validated before any connection, PostgreSQL (`$connect` + `SELECT 1`) and Redis (`connect` + `PING`) must connect before the HTTP server listens, startup failures close opened resources and print safe messages, and resources can be closed cleanly. No routes or evaluation/authentication behavior were added in M1.4.
- Added tests in `Backend/test/config.test.ts`, `Backend/test/app.test.ts`, and `Backend/test/server.integration.test.ts` covering config defaults/rejections and secret safety, log redaction and pino-http request ids, the error envelope for 404/malformed JSON/AppError/Zod/unexpected errors, live startup against a fresh migrated temporary database and local Redis, unreachable Redis startup failure, and server-entrypoint rejection of bad config.
- Verified `npm test` (38 tests passing across 6 files), `npx tsc --noEmit -p tsconfig.json`, `npm run build`, and a built-server startup check against the local PostgreSQL and Redis stack returning the envelope for an unknown route.

## M1.5 — Authentication ✅

Status: Completed

Work completed:
- Added `Backend/src/auth.ts` with `createApiKeyAuth(prisma, expectedType)`: it parses `Authorization: Bearer <key>`, checks the documented `ffm_`/`ffe_` key format, looks up the SHA-256 hash in `api_keys`, rejects missing, malformed, unknown, and revoked keys with 401 `unauthorized`, and rejects a valid key whose stored type does not match the route group with 403 `forbidden_key_type`. On success it attaches the authenticated key id, type, and name to `res.locals` for later handlers and exposes `getAuthenticatedApiKey`.
- Added `AppError.unauthorized()` and `AppError.forbiddenKeyType()` in `Backend/src/lib/errors.ts`, so authentication failures use the shared `{ "error": { "code", "message", "details" } }` envelope.
- Wired route-group middleware in `Backend/src/app.ts`: Management keys are required for `/api/v1/flags`, `/api/v1/api-keys`, and `/api/v1/audit-logs`; Evaluation keys are required for `POST /api/v1/evaluate`. Passed the Prisma client into `createApp` and `startApiServer` for hash lookup. No management route handlers, key issuance, flag routes, or evaluation logic were added (reserved for M1.6–M1.8).
- Added `Backend/test/auth.integration.test.ts` against a fresh migrated temporary database covering valid Management and Evaluation keys (including attached identity), missing/malformed/unknown keys returning 401 on all protected route groups, revoked keys rejected immediately (including on the wrong route group), wrong-key-type 403 `forbidden_key_type`, hash-only lookup, no plaintext or hash in responses/logs, and 503 `service_unavailable` on lookup failure.
- Updated `Backend/test/app.test.ts` to pass a Prisma stub to `createApp` for the existing skeleton tests.
- Verified `npm test` (45 tests passing across 7 files), `npx tsc --noEmit -p tsconfig.json`, and `npm run build`.

## M1.6 — Create API keys ✅

Status: Completed

Work completed:
- Confirmed the create-key contract with the owner: `POST /api/v1/api-keys` returns `201` with `{ id, type, name, createdAt, revokedAt, key }` (flat key metadata plus the plaintext `ffm_`/`ffe_` value once), and `name` is optional, trimmed, at most 120 characters, with omitted, null, or blank values stored and returned as `null`. Recorded the confirmed contract in `Docs/Details.md`.
- Added `Backend/src/routes/api-keys.ts` with the strict Zod create schema (`type` required as `management` or `evaluation`, optional `name`, unknown and server-managed fields rejected) and the Management-authenticated `POST /api/v1/api-keys` handler. The handler generates the key, inserts only its SHA-256 hash and metadata, and returns the plaintext once; no audit entry is written.
- Wired the API-keys router in `Backend/src/app.ts` behind the existing Management key authentication middleware. Listing and revocation remain unimplemented for M3.4.
- Added integration tests in `Backend/test/api-keys-create.integration.test.ts` covering Management-to-Evaluation issuance, plaintext-once response, hash-only storage, usable issued keys and key-type boundaries, Management key issuance, name normalization and limits, invalid bodies with `details.issues`, 401/403 authentication failures, and 503 handling without leaking plaintext, hashes, or internal details.
- Verified `npm test` (50 tests passing across 8 files), `npx tsc --noEmit -p tsconfig.json`, and `npm run build`.

## M1.7 — Create and read flag ✅

Status: Completed

Work completed:
- Added `Backend/src/routes/flags.ts` with strict Zod validation for `POST /api/v1/flags`: required `key` (1–64 characters, `^[a-z][a-z0-9_-]{0,63}$`), required boolean `defaultValue`, optional trimmed `name` (max 120), optional `description` (max 500), integer `rolloutPercentage` defaulting to 0 within 0–100, and `rules` defaulting to `[]` (max 50 rules, each with 0–20 conditions). Conditions validate `attribute`, `operator`, and `values` per the documented limits (`equals`/`not_equals` exactly one value; `in`/`not_in` 1–50 values; values 1–256 characters); unknown and server-managed fields are rejected.
- `POST /api/v1/flags` creates the flag with ordered rule and condition positions in one PostgreSQL transaction and writes its `created` audit entry in the same transaction. The audit entry stores actor id/name, flag id/key, action `created`, and `from`/`to` changes (with `from: null`) for `name`, `description`, `defaultValue`, `rolloutPercentage`, and `rules`. The response is `201` with the flag object including server-generated rule ids, timestamps, and `archivedAt: null`. A duplicate flag key returns 400 `validation_error` with a `key` issue and writes no audit entry.
- Added `GET /api/v1/flags/:id` returning active or archived flags with ordered rules and conditions, and 404 `not_found` for unknown or malformed ids. Wired both routes in `Backend/src/app.ts` behind the existing Management key authentication middleware.
- Added integration tests in `Backend/test/flags-create-read.integration.test.ts` covering default creation and audit atomicity, full metadata/rule/condition creation and ordering, active/archived reads and 404s, duplicate keys, validation limits and `details.issues` paths, name/description boundaries, 401/403/revoked-key boundaries, and trigger-injected rollback tests proving a failed audit insert rolls back the flag and a failed flag write leaves no audit entry.
- `PATCH /api/v1/flags/:id` (including immutable `key` rejection) remains scheduled for M3.2; no update route was added in M1.7.
- Verified `npm test` (59 tests passing across 9 files), `npx tsc --noEmit -p tsconfig.json`, and `npm run build`.

## M1.8 — Evaluation happy path ✅

Status: Completed

Work completed:
- Added `Backend/src/evaluation.ts` with the documented deterministic rollout bucket (`SHA-256` over `flagKey + ":" + userId`, first 8 digest bytes as an unsigned big-endian `BigInt` mapped to `0–9999` without floating-point precision loss) and flag decision evaluation. A catch-all rule (`conditions: []`) matches every valid context; rule conditions use the documented `equals`, `not_equals`, `in`, and `not_in` exact case-sensitive semantics with missing attributes always false. Matching rules make the user eligible; `bucket < rolloutPercentage * 100` returns `enabled: true`, `reason: RULE_MATCH`, otherwise `enabled: false`, `reason: ROLLOUT_EXCLUDED`; no matching rule returns `enabled: false`, `reason: NO_RULE_MATCH` regardless of `defaultValue`.
- Added `Backend/src/routes/evaluate.ts` with a strict Zod body schema for `POST /api/v1/evaluate`: required `flagKey` (1–64 characters) and required flat string `context` with attribute names matching `^[A-Za-z_][A-Za-z0-9_]{0,63}$`, required `userId` (1–128 characters), at most 50 attributes including `userId`, every other value 1–256 characters, nested objects/arrays/numbers/booleans/null rejected, and unknown/server-managed body fields rejected. Invalid bodies return 400 `validation_error` with `details.issues` before any flag lookup.
- The handler loads the flag and its ordered rules/conditions directly from PostgreSQL (no cache in M1), returns HTTP 200 `{ flagKey, enabled, reason }` decisions, and returns `FLAG_NOT_FOUND` for unknown keys and `FLAG_ARCHIVED` for archived flags. The response contains no rules, rollout configuration, API keys, audit data, or context values.
- Wired the evaluation router in `Backend/src/app.ts` behind the existing Evaluation-key middleware. Existing integration tests that previously expected 404 for `POST /api/v1/evaluate` now assert the documented `FLAG_NOT_FOUND` decision.
- Added unit tests in `Backend/test/evaluation.test.ts` (fixed bucket vectors, determinism/range/flag independence, 0%/100% catch-all edges, partial-rollout thresholds, no-match, and operator semantics) and integration tests in `Backend/test/evaluate.integration.test.ts` (catch-all 100% and 0% through flag creation + evaluation, response redaction, unknown/archived/no-match decisions, boundary-valid bodies, invalid-body paths and messages, and Evaluation-key authentication boundaries including management/revoked keys).
- Left `DEFAULT` fallback for invalid stored configuration/unexpected evaluation errors and the full M2 decision-matrix and rollout test suite to M2.4/M2.3; no Redis cache, Pub/Sub, or management routes were added.
- Verified `npm test` (70 tests passing across 11 files), `npx tsc --noEmit -p tsconfig.json`, and `npm run build`.

## M1.9 — Slice tests and demo ✅

Status: Completed

Work completed:
- Added `Backend/test/m1-slice.integration.test.ts` against a fresh migrated temporary database. It runs the real provisioning CLI, starts the API server against PostgreSQL and Redis, issues an Evaluation key with the provisioned Management key, creates catch-all flags at 100% and 0% rollout, and evaluates `user-1042` over HTTP. It asserts the provisioned and issued keys are stored only as hashes, both flag creations commit audit entries, the 100% flag returns `enabled: true` with `RULE_MATCH`, and the 0% flag returns `enabled: false` with `ROLLOUT_EXCLUDED`.
- Added the short runnable demo at `Backend/src/cli/m1-demo.ts`, wired to `npm run demo`. It loads `Backend/.env`, creates and migrates an isolated temporary database, provisions the first Management key through the real CLI, starts the API server on a free port, issues an Evaluation key, creates and evaluates the 100% and 0% catch-all flags, prints each decision, and cleans up the server and temporary database. Plaintext keys are not printed.
- Recorded `npm run demo` in `Docs/Architecture.md`.
- Verified `npm test` (71 tests passing across 12 files), `npx tsc --noEmit -p tsconfig.json`, `npm run build`, and `npm run demo` (100% flag decision `RULE_MATCH`, 0% flag decision `ROLLOUT_EXCLUDED`).

## M2.1 — Targeting rule engine ✅

Status: Completed

Work completed:
- Refactored `Backend/src/evaluation.ts` so rule resolution is explicit: `firstMatchingRuleIndex` walks rules in array order, returns the first matching rule index, and stops without evaluating later rules; `evaluateActiveFlag` uses it and returns Off with `NO_RULE_MATCH` when no rule matches.
- Preserved the documented operator semantics in `ruleMatches`: all conditions are ANDed, empty `conditions` is a catch-all, `equals`/`not_equals` compare exactly one value, `in`/`not_in` test exact membership, comparisons are case-sensitive, and a missing context attribute fails every operator including `not_equals` and `not_in` (inherited object properties do not count as present).
- Added `Backend/test/targeting-rules.test.ts` with 12 unit tests covering each operator (`equals`, `not_equals`, `in`, `not_in`) for matches and non-matches, case sensitivity, AND across multiple conditions, catch-all rules, missing attributes for every operator, rule order, first-match precedence with later rules never read, no-match decisions regardless of `defaultValue` or rollout percentage, and eligibility entering rollout.
- Verified `npm test` (83 tests passing across 13 files), `npx tsc --noEmit -p tsconfig.json`, and `npm run build`.

## M2.2 — Validation limits ✅

Status: Completed

Work completed:
- Audited the existing Zod validators in `Backend/src/routes/flags.ts` and `Backend/src/routes/evaluate.ts` against every M2.2 limit. All documented limits are already enforced on flag creation and evaluation: flag keys `^[a-z][a-z0-9_-]{0,63}$` at 1–64 characters; at most 50 rules; 0–20 conditions per rule; one value for `equals`/`not_equals`; 1–50 values for `in`/`not_in`; attribute names `^[A-Za-z_][A-Za-z0-9_]{0,63}$`; condition values 1–256 characters; required `userId` of 1–128 characters; 50 context attributes total (userId plus at most 49 others); context values 1–256 characters; non-string context values rejected; strict objects rejecting unknown and server-managed fields. No validator gaps required production changes.
- Added `Backend/test/validation-limits.integration.test.ts` with boundary acceptance tests for every limit: 1- and 64-character flag keys and allowed characters, 50 rules, 20 conditions, empty catch-all conditions, 1- and 256-character condition values, every operator's minimum/maximum value counts, 1- and 64-character attribute names (including leading underscore and uppercase), 1- and 128-character `userId`, 50 total context attributes, 1- and 256-character context values, 0/100 rollout, trimmed 120-character name, 500-character description, and 1- and 64-character evaluation `flagKey` with free-form unknown keys still accepted for evaluation.
- Added invalid-payload coverage for flag create and evaluate bodies: every key, rule count, condition count, operator value count, attribute name, value length/type, context shape/count, `userId`, unknown field, and server-managed field rejection returns `400 validation_error` with `details.issues` paths and messages, and invalid flag creates persist no flags or audit entries.
- Verified `npm test` (89 tests passing across 14 files), `npx tsc --noEmit -p tsconfig.json`, and `npm run build`.

## M2.3 — Percentage rollout ✅

Status: Completed

Work completed:
- Audited `computeRolloutBucket` and `evaluateActiveFlag` in `Backend/src/evaluation.ts` against the M2.3 contract: SHA-256 over UTF-8 `flagKey + ":" + userId`, the first 8 digest bytes read as an unsigned big-endian `BigInt` with `readBigUInt64BE(0)`, and `bucket = Number((n * 10000n) / (1n << 64n))` in 0–9999 without converting `n` to a JavaScript `Number` first. Rule eligibility is resolved before bucketing, the strict `bucket < rolloutPercentage * 100` threshold gives the 0% and 100% edges, and no field other than flag key and `userId` enters the bucket. No production changes were required.
- Added `Backend/test/percentage-rollout.test.ts` with 9 unit tests covering fixed SHA-256 bucket vectors (including UTF-8 input and a vector above 2^53 in the 64-bit integer), determinism across repeated lookups and unrelated/reordered context attributes, the 0% and 100% edges, the exact strict threshold boundary (`bucket === threshold` excluded), monotonic inclusion across every integer percentage from 0 to 100 for 200 users, independent buckets across flags for one user, bucket stability across matching rule shapes/order and both `defaultValue` values, no bucketing of ineligible users, and bucket distribution within 1.5 percentage points of configured percentages across 10,000 users.
- Verified `npm test` (98 tests passing across 15 files), `npx tsc --noEmit -p tsconfig.json`, and `npm run build`.

## M2.4 — Decision matrix and fallback ✅

Status: Completed

Work completed:
- Added stored-configuration validation and compilation in `Backend/src/evaluation.ts`: `isValidFlagConfiguration` checks flag keys, boolean `defaultValue`, integer rollout from 0 to 100, at most 50 rules, at most 20 conditions per rule, attribute names, supported operators, and operator-specific condition value counts and 1–256 character string values. `compileFlagConfiguration` returns a sanitized evaluable copy or throws `InvalidFlagConfigurationError`.
- Added `evaluateFlagWithFallback`, which compiles and evaluates an active stored flag and catches both invalid configuration and unexpected evaluation errors. It returns the flag's stored `defaultValue` with reason `DEFAULT`, reports only the failure `errorClass`, and keeps the decision body limited to `flagKey`, `enabled`, and `reason`.
- Updated `Backend/src/routes/evaluate.ts` and `Backend/src/app.ts` to pass the logger into the evaluation router. Active-flag evaluation failures log only `flagId`, `flagKey`, and `errorClass` (no error messages, stacks, context values, or API keys) and return HTTP 200 with the fallback decision; flag lookup failures continue to the shared error handler and return 503 `service_unavailable`. `FLAG_NOT_FOUND`, `FLAG_ARCHIVED`, and `NO_RULE_MATCH` decisions still return Off regardless of `defaultValue`.
- Added unit tests in `Backend/test/decision-matrix.test.ts` covering valid configuration boundaries, invalid stored configuration shapes for every validated field and limit, sanitized compilation, successful decisions, `DEFAULT` for invalid configuration and thrown evaluation errors with both `defaultValue` values, and error-class extraction.
- Added integration tests in `Backend/test/decision-matrix.integration.test.ts` covering every decision-matrix row (`RULE_MATCH`, `ROLLOUT_EXCLUDED`, `NO_RULE_MATCH`, `FLAG_NOT_FOUND`, `FLAG_ARCHIVED`, and `DEFAULT`) over HTTP with exact response keys and values, seeded invalid stored configurations with both default values, unexpected evaluation throws via a Prisma lookup fault, failure-log content and redaction, and the 503 `service_unavailable` boundary when no flag definition can be loaded. Evaluation failures return 200 rather than 500.
- Verified `npm test` (139 tests passing across 17 files), `npx tsc --noEmit -p tsconfig.json`, and `npm run build`.

## M2.5 — Evaluation API contract ✅

Status: Completed

Work completed:
- Audited `POST /api/v1/evaluate` in `Backend/src/routes/evaluate.ts`, `Backend/src/evaluation.ts`, `Backend/src/auth.ts`, `Backend/src/app.ts`, and `Backend/src/lib/logger.ts` against the M2.5 contract. The existing implementation already validated request bodies before flag lookup, returned only `{ flagKey, enabled, reason }`, evaluated synchronously with no outbound call or background job, and logged only `flagId`, `flagKey`, and `errorClass` on evaluation failure. No production changes were required.
- Added unit tests in `Backend/test/evaluation-api-contract.test.ts` proving `evaluateFlagWithFallback` returns synchronous decisions (not promises) for both successful and fallback paths with no `fetch`, HTTP/HTTPS request, timer, interval, immediate, or microtask calls.
- Added integration tests in `Backend/test/evaluation-api-contract.integration.test.ts` covering: valid evaluation response shape, status codes, headers, and absence of rules, conditions, rollout, defaults, descriptions, internal ids, API keys, hashes, audit data, and context values/keys; invalid bodies (every documented validation class plus malformed JSON) returning 400 `validation_error` with `details.issues` and never calling `prisma.flag.findUnique`; authentication precedence (401/403) before validation or flag lookup; failure log content with only `flagId`, `flagKey`, and `errorClass` plus redacted request logs; and a successful evaluation making only the authentication key read and one flag read, with no outbound `fetch`, no flag or key writes, no audit entry creation, and no context values or keys in logs.
- Verified `npm test` (145 tests passing across 19 files), `npx tsc --noEmit -p tsconfig.json`, and `npm run build`.

## M2.6 — Slice tests and demo ✅

Status: Completed

Work completed:
- Added `Backend/test/m2-slice.integration.test.ts` against a fresh migrated temporary database. It provisions the first Management key through the real CLI, starts the API server against PostgreSQL and Redis, issues an Evaluation key over HTTP, and evaluates the full M2 decision surface.
- Covered the worked example (`new-checkout`, `defaultValue: false`, 10% rollout, DE/FR rule, and catch-all rule) for DE and US users inside and outside the rollout: `user-33` (bucket 283) returns `RULE_MATCH` through either rule, while `user-1042` (bucket 2742) returns `ROLLOUT_EXCLUDED` through either rule.
- Covered `NO_RULE_MATCH` with a `defaultValue: true` flag that has no rules and 100% rollout, `FLAG_NOT_FOUND` for an unknown key, `FLAG_ARCHIVED` for a seeded archived flag with `defaultValue: true`, and `DEFAULT` with both `defaultValue: true` and `false` for seeded invalid stored configurations. Asserted HTTP 200, exact response keys, and no error, stack, context, or secret data in fallback responses.
- Added `Backend/src/cli/m2-demo.ts`, wired to `npm run demo`, showing the worked example, `RULE_MATCH`, `ROLLOUT_EXCLUDED`, `NO_RULE_MATCH`, `DEFAULT` for both default values, `FLAG_NOT_FOUND`, and the seeded `FLAG_ARCHIVED` row. Extracted shared demo setup into `Backend/src/cli/demo-support.ts` and kept the M1 demo working on top of it. Updated `Docs/Architecture.md` to record the new `npm run demo` target.
- Verified `npm test` (148 tests passing across 20 files), `npx tsc --noEmit -p tsconfig.json`, `npm run build`, `npm run demo`, and the M1 demo script.
