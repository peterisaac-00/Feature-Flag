# Feature Flag System — v1 Milestone Plan

This plan is organized as vertical slices, not layers. Each milestone ends with a working demo, includes its own tests, and leaves the system runnable. Settled choices live in `Docs/Details.md` and `Docs/Architecture.md`; do not re-open them during implementation unless a task explicitly calls for a decision. Version 1 is backend-only: the dashboard, React, and v2 UI design are out of scope for every milestone in this plan.

**Rules**

- Execute milestones in order.
- A milestone is done only when every **Done when** condition is true, the demo passes, and the milestone's tests are green.
- If a task needs a decision that is not in `Docs/Details.md` or `Docs/Architecture.md`, stop and ask.
- Do not add features outside the documented v1 scope.
- Do not implement v2 dashboard, React, or UI work in any v1 milestone.
- Tests are written inside each milestone, not saved for the end.
- Unresolved Open Questions stay open until the stage assigned to them; do not expand the project to answer them early.
- M4 (Cache & Invalidation) must decide and test the cache publish-failure and update-ordering questions before the cache is considered done.

## Milestone Overview

| Milestone | Outcome | Demo | Depends on |
|-----------|---------|------|------------|
| *M0* | Decisions, deferrals, and tooling are settled | Open questions and deferrals reviewed | — |
| *M1* | Functional skeleton: a flag is created and evaluated against a real context | Provision keys, create a flag, evaluate a user, get a decision from PostgreSQL | M0 |
| *M2* | Complete targeting, rollout, and fallback engine | Worked example and full decision matrix return the documented results | M1 |
| *M3* | Complete flag lifecycle, API-key, and audit-log APIs | Full Postman collection runs; flag change and audit entry commit together | M2 |
| *M4* | Cache & invalidation: every instance serves the latest applied configuration, with publish failure resolved and tested | Two instances see changes immediately; reconnect reloads; publish-failure convergence proven | M3 |
| *M5* | Security and operational hardening | Restart under load, key-type boundaries, redaction, and dependency failure checks pass | M4 |
| *M6* | Validation and delivery | Test suite green, k6 report, live API, README, acceptance audit | M5 |

## M0 — Decisions

**Goal:** settle what must be decided before code, record what is deliberately deferred, and lock the toolchain.
**Docs:** Details — Open Questions, Rules; Architecture §1–§2

| # | Task | Detail | Done when |
|---|------|--------|-----------|
| M0.1 | Confirm v1 contract for M1 | Walk the Open Questions in `Docs/Details.md` that block M1–M2 (routes, camelCase field names, error envelope, key formats, flag key rules, `defaultValue` behavior) with the owner. Record only confirmed answers; leave everything else open. | Every decision needed for M1 is resolved in `Docs/Details.md`; no blocking question remains. |
| M0.2 | Record stage ownership for unresolved questions | Confirm the "Open Questions and Stage Ownership" table below: cache update ordering and version numbers go to M4; Pub/Sub publish failure without disconnect goes to M4; request body size limits go to M5; rate limiting stays deferred. Do not answer them now. | Table is accepted; no unresolved question is silently treated as decided. |
| M0.3 | Lock stack and scripts | Node.js 24 LTS + TypeScript 7 strict, Express 5, PostgreSQL 16 + Prisma 7, Redis 7 + ioredis, Zod 4, Pino + pino-http, Vitest + Supertest against real PostgreSQL and Redis, k6, Docker Compose. List `dev`, `start`, `build`, `test`, `migrate`, and `provision` scripts. | Versions and commands are recorded in `Docs/Architecture.md` and the backend `package.json` once scaffolded. |

**Demo:** walk through `Docs/Details.md`, `Docs/Architecture.md`, and the unresolved-questions table once.
**Exit:** owner signs off; no decision blocking M1 remains open.

## M1 — Functional Skeleton

**Goal:** prove the whole path with one real flag evaluation.
**Docs:** Details §3–§5, §7; Architecture §3–§6

| # | Task | Detail | Done when |
|---|------|--------|-----------|
| M1.1 | Local infrastructure | Add PostgreSQL 16 and Redis 7 to Docker Compose with pinned images, named volumes, healthchecks, and an example env file. | Both services start healthy from a fresh checkout. |
| M1.2 | Schema and migration | Prisma models for flags, targeting rules, rule conditions, API keys, and audit logs. Include UUIDs, foreign keys, unique flag key across active and archived flags, rollout-percentage check constraint, and core indexes (flag list order `updatedAt DESC, id DESC`; audit order `createdAt DESC, id DESC`). | A clean database migrates; relation and constraint tests pass. |
| M1.3 | Provisioning | Operator-only `npm run provision` CLI creates the first Management API key, prints the plaintext key once, and stores only its SHA-256 hash. Management keys use `ffm_<base64url(32 random bytes)>`; Evaluation keys use `ffe_<base64url(32 random bytes)>`. | A fresh database yields a usable `ffm_...` key; only its hash is stored; the plaintext is never persisted. |
| M1.4 | API skeleton | Express 5 app with validated environment config, Prisma client, Redis connection setup only, Zod validation, Pino + pino-http, and one error handler producing `{ "error": { "code", "message", "details" } }`. Caching is not part of M1: shared Redis cache, in-memory compiled cache, and Pub/Sub invalidation are addressed in M4. | App starts, rejects bad config, connects to PostgreSQL and Redis (connection setup only; M1 evaluations read PostgreSQL directly), and errors use the envelope. |
| M1.5 | Authentication | Bearer key authentication with hash lookup and revoked-state check. Management API keys and Evaluation API keys are accepted only on their own route groups. | Valid key passes; missing, malformed, unknown, or revoked key returns 401; a valid key on the wrong route group returns 403 `forbidden_key_type`. |
| M1.6 | Create API keys | Management-authenticated `POST /api/v1/api-keys` creates a key from required `type` (`management` or `evaluation`) and optional `name`, returning key metadata plus the plaintext exactly once. Listing and revocation arrive in M3. | A Management key can issue an Evaluation key; create response shows plaintext once; stored record contains only the hash. |
| M1.7 | Create and read flag | `POST /api/v1/flags` validates required `key`, required boolean `defaultValue`, optional `name` and `description`, integer `rolloutPercentage` defaulting to 0, and `rules` defaulting to an empty array. `GET /api/v1/flags/:id` reads a flag. Flag create writes its `created` audit entry in the same transaction. Key is immutable after creation; attempts to change it return 400. | Flag is stored with its audit entry committed atomically; invalid bodies return 400 `validation_error` with `details.issues`. |
| M1.8 | Evaluation happy path | `POST /api/v1/evaluate` authenticates an Evaluation key, validates `flagKey` and the flat string `context` (required `userId`, limits, attribute-name pattern), loads the flag from PostgreSQL, evaluates a catch-all rule and the rollout bucket, and returns `{ flagKey, enabled, reason }`. | Catch-all rule with 100% rollout returns `enabled: true`, `reason: RULE_MATCH`; 0% returns `enabled: false`, `reason: ROLLOUT_EXCLUDED`; invalid bodies return 400. |
| M1.9 | Slice tests and demo | Add an integration test for provision, issue Evaluation key, create flag, and evaluate; add a short demo script. | Test suite is green; demo succeeds. |

**Demo:** start the stack, provision a Management key, issue an Evaluation key, create a flag with a catch-all rule and 100% rollout, and evaluate a `userId` to receive an On decision. Create a second flag at 0% to show `ROLLOUT_EXCLUDED`.
**Note:** full rule operators, fallback cases, flag list/update/archive, audit reads, and caching arrive in M2–M4.

## M2 — Targeting, Rollout, and Fallback

**Goal:** make evaluation exact for every documented rule, rollout, and fallback case.
**Docs:** Details §3 (Targeting Rules, Percentage Rollout, Evaluation API, Evaluation Fallback), §4, §6–§7, §11; Architecture §6

| # | Task | Detail | Done when |
|---|------|--------|-----------|
| M2.1 | Targeting rule engine | Support `equals`, `not_equals`, `in`, and `not_in` with exact, case-sensitive string comparison. All conditions in a rule are ANDed; rules run in array order; the first matching rule makes the user eligible; later rules are ignored. Empty `conditions` is a catch-all. A missing context attribute makes its condition false for every operator, including `not_equals` and `not_in`. If no rule matches, return Off with `NO_RULE_MATCH` regardless of `defaultValue`. | Unit tests cover every operator, rule order, first-match precedence, catch-all, missing attributes, case sensitivity, and no-match. |
| M2.2 | Validation limits | Enforce 1–64 character flag keys matching `^[a-z][a-z0-9_-]{0,63}$`; max 50 rules; 0–20 conditions per rule; `equals`/`not_equals` exactly one value; `in`/`not_in` 1–50 values; attribute names matching `^[A-Za-z_][A-Za-z0-9_]{0,63}$`; condition values 1–256 characters; context with required `userId` (1–128) and at most 49 additional attributes (50 total); string values 1–256 characters; nested objects, arrays, numbers, booleans, and null rejected; unknown and server-managed fields rejected. | Boundary and invalid-payload tests pass for every limit. |
| M2.3 | Percentage rollout | Compute SHA-256 over UTF-8 `flagKey + ":" + userId`; take the first 8 digest bytes as an unsigned big-endian integer `n` in `BigInt`; compute `bucket = Number((n * 10000n) / (1n << 64n))` in 0–9999 (equivalent to `floor((n / 2^64) * 10000)`). Keep the 64-bit integer and mapping in `BigInt` so precision is never lost — do not convert `n` to a JavaScript `Number` before the division. Only users made eligible by a matching rule are bucketed. Eligible user is On when `bucket < rolloutPercentage * 100`. Bucket is deterministic per flag and userId, independent across flags, unaffected by rules, `defaultValue`, name, or description, and an increased percentage never removes a previously included user. 0% makes every eligible user Off; 100% makes every eligible user On. | Unit tests cover fixed vectors, determinism, monotonic increase, flag independence, the 0% and 100% edges, and distribution near the configured percentage. |
| M2.4 | Decision matrix and fallback | Return HTTP 200 with `flagKey`, `enabled`, and `reason` for every decision. Reason codes: `RULE_MATCH`, `ROLLOUT_EXCLUDED`, `NO_RULE_MATCH`, `DEFAULT`, `FLAG_NOT_FOUND`, and `FLAG_ARCHIVED`. If an active flag exists but its compiled configuration is invalid or evaluation throws an unexpected error, return `enabled` equal to the flag's `defaultValue` with `DEFAULT`. Unknown key returns Off with `FLAG_NOT_FOUND`; archived flag returns Off with `FLAG_ARCHIVED`; no rule match returns Off with `NO_RULE_MATCH`; `defaultValue` is not used for those three. If no flag definition can be loaded at all, return 503 `service_unavailable`. Fallback responses contain no error messages, stack traces, or context values. | Tests cover every row of the decision matrix and the fallback boundary; evaluation failures never return 500. |
| M2.5 | Evaluation API contract | Invalid evaluation bodies return 400 `validation_error` before any flag lookup. The Evaluation API never returns rules, rollout configuration, API keys, or audit data. Evaluation is synchronous and makes no outbound call or background job. Evaluation failures log flag id, flag key, and error class only; context values and keys are not logged. | API tests cover valid and invalid bodies, response shape, status codes, and log content. |
| M2.6 | Slice tests and demo | Add integration tests for the worked example (`new-checkout`, DE and US users, catch-all rule, 10% rollout) and for fallback, unknown, and no-match decisions. | Tests are green; demo shows the decision matrix. |

**Demo:** evaluate the worked example from Details §6 and show `RULE_MATCH`, `ROLLOUT_EXCLUDED`, `NO_RULE_MATCH`, `DEFAULT` (with `defaultValue: true` and `false`), and `FLAG_NOT_FOUND`.
**Note:** `FLAG_ARCHIVED` is covered in M2 tests with a seeded archived flag; the public archive route is added in M3.

## M3 — Flag Lifecycle, API Keys, and Audit Log

**Goal:** complete the documented management surface and make every change attributable.
**Docs:** Details §3 (Authentication and API Keys, Flag Management, Audit Log, API Conventions), §4, §8–§9, §11; Architecture §3–§5, §7

| # | Task | Detail | Done when |
|---|------|--------|-----------|
| M3.1 | Flag list and detail | `GET /api/v1/flags` supports `status=active` (default), `status=archived`, or `status=all`, `limit` (1–100, default 20), and `offset` (default 0), returns `{ "data": [...], "pagination": { "limit", "offset", "total" } }`, and orders `updatedAt DESC, id DESC`. `GET /api/v1/flags/:id` returns active or archived flags and 404 `not_found` for an unknown id. | Filter, ordering, pagination envelope, archived readability, and 404 tests pass. |
| M3.2 | Flag update | `PATCH /api/v1/flags/:id` updates `name` (trimmed, max 120), `description` (max 500), `defaultValue`, `rolloutPercentage`, or `rules`. When `rules` is supplied it replaces the complete ordered list; when omitted it is unchanged. `key` is immutable and any attempt to change it returns 400. PATCH on an archived flag returns 409 `flag_archived`. A PATCH that changes nothing is a no-op and writes no audit entry. An effective update writes one `updated` audit entry in the same transaction with `from`/`to` changes for each changed field. | Tests cover every mutable field, full ordered rules replacement, immutable key, archived conflict, no-op no-audit, validation issues, and atomic audit write. |
| M3.3 | Archive flag | `DELETE /api/v1/flags/:id` archives an active flag by setting `archivedAt` and returns 204; it is never a hard delete. `DELETE` on an archived flag returns 409 `flag_archived`. Archived flags are hidden from the default active list, remain readable by id, remain in audit history, and have no restore route. Evaluation of an archived flag returns Off with `FLAG_ARCHIVED`. Archive writes an `archived` audit entry in the same transaction. | Archive, list exclusion, read, evaluation `FLAG_ARCHIVED`, 409, retained audit, and no-restore tests pass. |
| M3.4 | API key management | Management-authenticated `GET /api/v1/api-keys` lists key metadata including revoked keys and never returns plaintext or hashes. `POST /api/v1/api-keys/:id/revoke` revokes a key; a revoked key is rejected on every later request. Revoking an already revoked key is idempotent and returns 200 with existing metadata. Revoking the last active Management API key returns 409 `last_management_key`. Protect that check against concurrent revocation: the last-key check and revocation must be atomic in PostgreSQL so two simultaneous revocations of the last two Management keys cannot both succeed and leave zero active Management keys. Unknown key id returns 404. There is no un-revoke or in-place rotation route. | List redaction, revocation, immediate rejection, idempotent re-revoke, last-key 409, and 404 tests pass; a concurrent last-key revocation race test confirms one request succeeds, the other returns 409 `last_management_key`, and at least one active Management API key remains. |
| M3.5 | Audit log read | `GET /api/v1/audit-logs` requires a Management key, is append-only with no update or delete route, supports `flag_id` and `action` (`created`, `updated`, `archived`) filters plus `limit`/`offset`, and orders `createdAt DESC, id DESC`. Entries contain `id`, `flagId`, `flagKey`, `actorApiKeyId`, `actorName`, `action`, `changes`, and `createdAt`. `changes` uses `from`/`to` pairs for `name`, `description`, `defaultValue`, `rolloutPercentage`, `rules`, and `archivedAt`; on create `from` is null. The actor's id and name stay recorded after the key is revoked. Archived flags retain their audit entries. | Filter, ordering, pagination, entry shape, actor-after-revocation, archived history, and secret-free content tests pass. |
| M3.6 | Transaction and rollback tests | Prove the flag change and its audit entry commit atomically. A failed audit insert rolls back the flag change; a failed flag write leaves no audit entry; a no-op PATCH writes neither. API keys, key hashes, evaluation contexts, and decisions never appear in audit entries. | Failure-injection tests prove rollback and absence of secret/context data. |
| M3.7 | Postman collection and API sweep tests | Add a Postman collection covering every documented route, both key types, environment variables, and negative cases. Sweep-test authentication boundaries (401/403), 404s, validation errors with `details.issues`, 409 conflicts, and pagination defaults/bounds. | Collection runs end to end; sweep tests pass. |

**Demo:** run the Postman collection against a local stack: create and update a flag, archive it, read its audit trail, issue and revoke an Evaluation key, confirm the revoked key returns 401, and confirm the archived flag returns `FLAG_ARCHIVED`.

## M4 — Cache & Invalidation

**Goal:** serve evaluations from fast in-memory cache while every instance stays consistent with PostgreSQL, and resolve the cache-consistency open questions with decisions and tests.
**Docs:** Details §3 (Flag Cache and Invalidation), §4 (Cache Consistency), §5, §8–§9, §11; Architecture §1 (Cache), §3, §6; Open Questions and Stage Ownership in this plan

| # | Task | Detail | Done when |
|---|------|--------|-----------|
| M4.1 | Decide cache update ordering and publish-failure consistency | Resolve both cache open questions with the owner before implementing Pub/Sub application. First: whether cache updates carry version numbers or sequence checks to reject or order out-of-order updates. Second: the specification requires evaluations to use the most recently saved configuration, yet a failed Pub/Sub publish does not roll back the committed write; if the publish fails while the connection stays up, peer instances can keep stale configuration with no reconnect. Choose and record a convergence mechanism (for example versioned updates with catch-up recovery, publish retry plus reconciliation, periodic reload, or an explicitly narrowed guarantee). Do not silently pick. Record both decisions in the Cache sections of `Docs/Details.md`. | Owner approves both recorded decisions; no contradiction remains between the latest-saved-configuration guarantee and publish-failure handling. |
| M4.2 | Cache topology and compiled configuration | Compile flag definitions (defaultValue, rollout percentage, ordered rules, archive state) into an evaluable form and cache them in process memory on each API instance and in Redis as a shared cache. PostgreSQL remains the source of truth. Cache updates carry compiled flag configuration only, never API keys or context values. | Compiled configuration round-trips through Redis and local cache; an update for an archived flag removes it from active evaluation and marks it archived. |
| M4.3 | Load, miss, startup, and degraded Redis | On startup or a local cache miss, an instance loads compiled flag configuration from Redis when available and from PostgreSQL otherwise, populating Redis and local cache. Evaluations are served from the in-memory compiled cache on the hot path. A cache miss, cache restart, or Redis restart must never change an evaluation result. If Redis is unavailable, evaluations continue from the instance's last-known in-memory configuration and load uncached flags from PostgreSQL. | Tests cover cold start, local miss, Redis miss, Redis down, and Redis restart; decisions match PostgreSQL truth. |
| M4.4 | Commit, refresh, and publish | After a flag change commits in PostgreSQL, the Management API updates the Redis shared cache and its own local cache, then publishes the cache update over Redis Pub/Sub. Every connected API instance subscribes, applies the update to its local cache, and serves the new configuration on the next evaluation. A deleted rule that is removed from the rules array no longer applies after the update. Message ordering or versioning follows the M4.1 decision. A failed publish never rolls back the committed flag change; the publishing instance logs the failure and its own local cache is current. | Integration tests show Redis shared cache and local caches hold the committed flags after create, update, and archive, and return immediate, correct decisions; publish failure leaves the commit intact and the publishing instance current. |
| M4.5 | Pub/Sub reconnect reload | When an instance's Pub/Sub connection is restored after a disconnect, it reloads the full flag settings from PostgreSQL before relying on the cache again, then resumes applying Pub/Sub cache updates normally. | Test disconnects a subscriber, commits changes while disconnected, reconnects, and proves the instance returns the newest decisions with no stale rules. |
| M4.6 | Publish-failure convergence implementation and tests | Implement the M4.1 publish-failure mechanism for the case where publish fails but the Pub/Sub connection stays up, and the M4.1 ordering/versioning rule. Write an integration test that reproduces the stale-instance risk before the fix, proves peer instances converge (or that the approved narrowed guarantee holds) after it, and confirms no committed change is rolled back or lost. Cover out-of-order update handling per the M4.1 decision. | Reproducing test fails without the mechanism and passes with it; tests assert the recorded M4.1 decisions, including convergence behavior for every connected instance. |
| M4.7 | Cache test suite and demo | Cover cache and Redis restart invariance, archived and unknown flag decisions, archive updates in cache, rule removal, reconnect reload, and publish failure while connected. Run a two-instance demo. | Suite is green; demo shows immediate update across two instances, reconnect reload, and publish-failure convergence as decided in M4.1. |

**Demo:** run two API instances against the local stack. Change a flag through the Management API and show both instances return the new decision immediately. Disconnect a subscriber, change the flag, reconnect, and show the full reload serves the latest configuration. Simulate a failed publish while the connection stays up and show the convergence behavior required by the M4.1 decision.

## M5 — Security and Operational Hardening

**Goal:** make the system safe and operable under failure, not just correct.
**Docs:** Details §8–§9, §11; Architecture §7–§8

| # | Task | Detail | Done when |
|---|------|--------|-----------|
| M5.1 | Request body size limit | Confirm the request body size limit with the owner and enforce it consistently, or record an explicit deferral in `Docs/Details.md`. Do not treat the open question as already answered. | Owner-approved limit is enforced and tested, or an explicit deferral is recorded. |
| M5.2 | Error contract and input safety | Apply the `{ "error": { "code", "message", "details" } }` envelope and documented statuses: 400 `validation_error` with `details.issues` containing `path` and `message`, 401 `unauthorized`, 403 `forbidden_key_type`, 404 `not_found`, 409 `flag_archived`, 409 `last_management_key`, and 503 `service_unavailable`. Validation errors on flag writes and evaluation bodies map cleanly. Responses never include stack traces or internal error details. JSON field names are camelCase, ids are UUIDs, timestamps are ISO 8601 UTC. | Error and validation sweeps match `Docs/Details.md`; tests pass. |
| M5.3 | Logging and redaction | Pino structured JSON logs with request id, method, path, status, duration, flagKey, flag id, actor key id, and reason code as allowed. Redact Authorization headers and all key, hash, and secret fields. Never log plaintext API keys or hashes. Context values are not logged by default. Evaluation failures log flag id, flag key, and error class only. Pub/Sub messages carry compiled configuration only. | Log inspection tests show no plaintext keys, hashes, or context values; a request is traceable by request id. |
| M5.4 | Graceful shutdown and dependency failures | On `SIGTERM`/`SIGINT`, stop the HTTP server and close Prisma and Redis connections cleanly. PostgreSQL unavailable during a flag write returns 503 and commits no audit entry. Redis unavailable leaves evaluations working from in-memory cache and PostgreSQL. A failed audit insert rolls back the flag change. If neither cache nor PostgreSQL can provide a flag definition, evaluation returns 503 `service_unavailable`. Redis Pub/Sub publish failure never rolls back a committed write. Restarted instances reload compiled configuration from Redis or PostgreSQL before serving. | Failure tests for shutdown, restart, PostgreSQL down, Redis down, audit rollback, and 503 `service_unavailable` pass. |
| M5.5 | Security tests and demo | Test API key hashing at rest, plaintext shown once, immediate revocation, last-key protection, wrong-key-type 403, management keys rejected by evaluate, evaluation keys rejected by management routes and audit reads, no secrets in list or audit responses, and append-only audit with no update/delete routes. Document that production must terminate TLS over HTTPS while localhost may use HTTP, and that PostgreSQL, Redis, and the backend are private services with no public exposure. Demo a restart under load with traceable, redacted logs and safe recovery. | Security tests pass; demo shows safe shutdown/restart and dependency-failure behavior described in the docs. |

## M6 — Validation and Delivery

**Goal:** prove the system against the v1 acceptance criteria and present it.
**Docs:** Details §10–§11; Architecture §8–§9

| # | Task | Detail | Done when |
|---|------|--------|-----------|
| M6.1 | Complete the test suite | Finish unit, integration, API, fallback, failure, security, and cache coverage; add one command to run it all against real PostgreSQL and Redis from Docker Compose. | Every suite is green and results are recorded. |
| M6.2 | k6 load test | Load-test the Evaluation API under high request volumes; record throughput, p95 and p99 latency, error rate, and environment details. v1 defines no numeric k6 thresholds and no numeric pass/fail gate. | Report is committed with environment details. |
| M6.3 | Deploy | Package the backend as a Docker image with validated environment configuration. Use the approved host (ask before choosing), private PostgreSQL and Redis, HTTPS termination, migrations, and out-of-band provisioning of the first Management API key; document the runbook. | A live HTTPS URL works: Evaluation key evaluates a flag, migrations are applied, the first Management key was provisioned out of band, and the smoke test passes. |
| M6.4 | README | Include an architecture diagram, trade-offs (deterministic bucketing, Redis Pub/Sub cache updates with the M4 decision, `defaultValue` fallback, hashed API keys), runbook, Postman usage, and load-test metrics. | A reviewer can understand and run the backend from the README. |
| M6.5 | Acceptance audit | Walk Details §11 criterion by criterion, confirm v1 scope, and record pass/fail evidence and residual gaps honestly in `Docs/acceptance-audit.md`. | Every §11 criterion has pass/fail evidence; out-of-scope v2 items are listed as out of scope, not as failures. |

**Demo:** live API link with an example evaluation call, k6 metrics, and the README walkthrough.

## Open Questions and Stage Ownership

Unresolved questions from `Docs/Details.md` are not decided by this plan. They are resolved at the stage shown, in collaboration with the owner, or remain deferred.

| Open question | Handling | Stage |
|---------------|----------|-------|
| Do cache update messages need version numbers or sequence checks to reject out-of-order updates? | Decide before implementing Pub/Sub update application; record the decision in `Docs/Details.md`. | M4 — Cache & Invalidation (M4.1) |
| What happens when a Pub/Sub publish fails while the connection stays up (some instances keep old configuration with no reconnect)? | Must be decided and tested. Reconcile the latest-saved-configuration guarantee with the allowed publish failure without rollback; record the chosen mechanism in `Docs/Details.md` and prove convergence with a test. | M4 — Cache & Invalidation (M4.1, M4.6) |
| What request body size limit should be enforced? | Confirm with owner and enforce at API hardening, or record an explicit deferral. | M5 — Security and Operational Hardening (M5.1) |
| Rate limiting | `Docs/Details.md` states rate limiting is not implemented in v1. Keep it deferred; no v1 milestone adds it. | Deferred from v1 |
| Other Open Questions in `Docs/Details.md` (scope, API contract, rollout/fallback confirmations, retention, operations, etc.) | Only those blocking the current milestone are settled at that point; the rest stay open and are asked before related implementation starts. | As needed; never assumed |

## Deferred from v1

| Item | Why deferred |
|------|--------------|
| React dashboard, Feature Flag Console, and all v2 React/UI design work | Explicitly v2; not part of v1 and not a v1 milestone. |
| Rate limiting | `Docs/Details.md` states rate limiting is not implemented in v1 and tracks it as an open question. |
| Numeric k6 thresholds and pass/fail gate | v1 defines no numeric k6 thresholds and no numeric pass/fail gate; k6 records metrics only. |
| Message queues, workers, background jobs | Evaluation is synchronous; Redis is cache and Pub/Sub only. |
| Multi-variant flags | v1 flags return enabled or disabled only. |
| Users, teams, multi-tenant workspaces, projects, environments | v1 is a single-workspace service authenticated only with API keys. |
| Client SDKs and batch evaluation | Applications call the Evaluation API directly in v1. |
| Registration, login, logout, browser sessions, CORS | No frontend exists in v1. |
| Unarchive/restore route, hard delete, flag key reuse | Not part of v1; archived flags are read-only and flag keys are never reused. |
| Audit log retention/deletion and auditing of API key issuance/revocation | Not defined in v1; audit entries are append-only and API key events are not recorded. |
| API key rotation route, key expiration, extra key scopes | v1 uses issue-new-and-revoke-old with Management and Evaluation key types only. |
| Out-of-band bootstrap alternatives beyond `npm run provision` | v1 uses the operator-only provisioning CLI; any change needs owner approval. |
