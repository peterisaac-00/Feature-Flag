# Todo

## M0.1 — Confirm v1 contract for M1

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

## M0.2 — Record stage ownership for unresolved questions

Status: Completed

Work completed:
- Reviewed the "Open Questions and Stage Ownership" table in `Docs/Phase.md` against the unresolved questions in `Docs/Details.md`; the table is accepted as written.
- Recorded the accepted stage ownership in `Docs/Details.md` under `## Open Questions` and tagged every remaining question as open with its stage handling.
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
