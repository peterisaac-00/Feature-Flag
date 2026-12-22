## 1 : Project Scope

    In Scope
        Backend-only v1 of a feature flag system that stores flags, evaluates them against a user context, and returns enabled or disabled decisions
        Flag management through /api/v1/flags, authenticated with Management API keys
        Runtime evaluation through POST /api/v1/evaluate, authenticated with Evaluation API keys
        PostgreSQL storage for flags, ordered targeting rules, API keys, and the append-only audit log
        Redis-backed shared cache, in-memory API instance cache, and Pub/Sub cache-update broadcasts, with full flag settings reloaded after a Pub/Sub reconnection
        Ordered targeting rules evaluated against a flat string context, where the first matching rule makes the user eligible
        Deterministic percentage rollout using SHA-256 over the flag key and a stable user ID
        Per-flag defaultValue returned when an existing flag cannot be evaluated
        Management and Evaluation API keys, stored only as hashes and revocable through the Management API
        Append-only audit log for flag changes
        API routes for flag management, API key management, audit log reads, and evaluation
        Local development and testing with Docker, Docker Compose, Postman, Vitest, Supertest, and k6

    Out of Scope
        React frontend and dashboard, deferred to v2
        Registration, login, logout, user accounts, teams, ownership, and multi-tenant workspaces; v1 is a single-workspace service identified only by API keys
        Projects and environments such as staging or production; v1 has one flag namespace per deployment
        Multi-variant flags with string, number, or JSON variations; v1 flags return enabled or disabled only
        Message queues, workers, and background jobs; evaluation is synchronous
        Client SDKs; applications call the Evaluation API directly
        Numeric latency or throughput SLAs; k6 records measurements without a pass/fail gate
        Any feature not listed in the v1 components because v1 is limited to the documented components

## 2 : User Roles

    Management Client
        Authenticates with a Management API key (ffm_...) as Authorization: Bearer <key>
        Creates, reads, updates, and archives flags
        Configures each flag's defaultValue, rolloutPercentage, and ordered targeting rules
        Issues and revokes Management and Evaluation API keys
        Reads the append-only audit log
        Cannot call POST /api/v1/evaluate with a Management API key
        Does not use API keys to log in, and no browser session is created

    Evaluation Client
        An application or service that authenticates with an Evaluation API key (ffe_...) as Authorization: Bearer <key>
        Calls POST /api/v1/evaluate with a flag key and context and receives a decision
        Cannot read or change flag configuration, cannot read the audit log, and cannot manage API keys
        Receives decisions only; it never receives flag configuration, API key hashes, or other credentials

    Evaluated End User
        Not a system principal and has no account, password, or API key
        Represented by context attributes such as userId, plan, and country
        Receives feature behavior through the calling application
        The stability of the userId is what keeps a user in the same rollout bucket

    Provisioner
        An operator with server and database access who creates the first Management API key out of band using the provisioning CLI
        Not an HTTP API role and not authenticated with an API key

## 3 : Functional Requirements

    Authentication and API Keys
        Each API key is sent as Authorization: Bearer <key>
        Two key types exist: Management API keys and Evaluation API keys
        Management API keys authorize flag management, API key management, and audit log reads
        Evaluation API keys authorize only POST /api/v1/evaluate
        Management API keys are not accepted by the Evaluation API and return 403; Evaluation API keys are not accepted by management routes and return 403
        Missing, malformed, unknown, or revoked keys return 401
        Management API keys use the format ffm_<base64url(32 random bytes)>
        Evaluation API keys use the format ffe_<base64url(32 random bytes)>
        Plaintext keys are shown exactly once when created or provisioned and are never returned by list or read routes
        Only a SHA-256 hash of each API key is stored in PostgreSQL
        The first Management API key is created out of band by a provisioning CLI (npm run provision) that is not exposed over HTTP
        POST /api/v1/api-keys creates a key and requires type (management or evaluation); name is optional, is trimmed, must be at most 120 characters when provided, and omitted, null, or blank values become null
        POST /api/v1/api-keys returns 201 with the key metadata plus the plaintext key exactly once as { id, type, name, createdAt, revokedAt, key }
        GET /api/v1/api-keys lists key metadata, including revoked keys, and never returns the plaintext key or its hash
        POST /api/v1/api-keys/:id/revoke revokes a key; revoked keys are rejected on every later request
        Revoking the last active Management API key is rejected with 409 last_management_key
        Revoking an already revoked key is idempotent and returns 200 with the existing metadata
        Key rotation is done by issuing a new key and revoking the old one; there is no in-place rotation route in v1
        Registration, login, and logout are not part of v1

    Flag Management
        POST /api/v1/flags creates a flag
        key is required on create, is 1 to 64 characters, matches ^[a-z][a-z0-9_-]{0,63}$, and is immutable after creation
        GET /api/v1/flags lists flags with offset pagination
        GET /api/v1/flags/:id retrieves a flag, including an archived flag
        PATCH /api/v1/flags/:id updates a flag's name, description, defaultValue, rolloutPercentage, or ordered rules
        DELETE /api/v1/flags/:id archives a flag
        The flag key is immutable after creation; an update that attempts to change key is rejected with 400
        Flag keys are unique across active and archived flags and are never reused
        Each flag stores a unique id, a unique key, an optional name, an optional description, a required defaultValue, an integer rolloutPercentage from 0 to 100, an ordered rules array, createdAt, updatedAt, and archivedAt
        defaultValue is a required boolean on create and may be true or false
        rolloutPercentage defaults to 0 on create and must be an integer from 0 to 100
        rules defaults to an empty array on create
        A flag may have at most 50 rules
        A PATCH replaces rules as a complete ordered list when rules is supplied and leaves rules unchanged when it is omitted
        PATCH and DELETE on an archived flag return 409 flag_archived
        DELETE archives an active flag, sets archivedAt, returns 204, and makes no hard delete
        Archived flags are hidden from the default active list but remain readable and remain in the audit history
        There is no restore or unarchive route in v1
        GET /api/v1/flags supports status=active (default), status=archived, or status=all, plus limit and offset
        Flags lists are ordered updatedAt DESC, id DESC
        Every flag create, effective update, and archive writes an audit entry in the same database transaction as the flag change
        A PATCH that changes no fields is a no-op and writes no audit entry
        After the transaction commits, the Management API updates the cache and publishes a cache update over Redis Pub/Sub
        Flag names are trimmed and limited to 120 characters when present
        Flag descriptions are limited to 500 characters when present

    Targeting Rules
        A rule contains a server-generated id and between 0 and 20 conditions
        An empty conditions array is a catch-all rule that matches every valid context
        All conditions in one rule are combined with AND: every condition in the rule must match
        Rules are evaluated in array order and the first matching rule makes the user eligible
        If no rule matches, the user is not eligible and the flag is Off, regardless of defaultValue
        A condition has attribute, operator, and values
        Supported operators are equals, not_equals, in, and not_in
        equals and not_equals require exactly one value; in and not_in require between 1 and 50 values
        Values are strings
        Attribute names are case-sensitive, 1 to 64 characters, and match ^[A-Za-z_][A-Za-z0-9_]{0,63}$
        Condition values are 1 to 256 characters each
        Comparisons use exact string equality and are case-sensitive
        A missing context attribute makes its condition false for every operator, including not_equals and not_in
        After the first matching rule, later matching rules are ignored
        Rule order is the priority; there is no separate numeric priority field in the API response

    Percentage Rollout
        rolloutPercentage is an integer from 0 to 100
        Rollout applies only to users made eligible by a matching rule
        The rollout bucket is computed from the flag key and the context userId only
        The bucket is an integer from 0 to 9999, giving 0.01% precision
        An eligible user is On when bucket < rolloutPercentage * 100; otherwise the eligible user is Off
        The calculation is deterministic: the same flag key and userId always produce the same bucket
        Increasing rolloutPercentage never removes a user who was already included
        Different flags produce independent buckets for the same userId because the flag key is part of the hash input
        Changing rules, defaultValue, name, or description never changes a user's bucket
        Changing the userId changes the bucket
        userId is required in the evaluation context and is a non-empty string of 1 to 128 characters

    Evaluation API
        POST /api/v1/evaluate requires an Evaluation API key
        The request body contains flagKey and context
        flagKey is a non-empty string of 1 to 64 characters
        context is a flat JSON object with a required userId string and at most 49 additional attributes
        Every context attribute value is a string of 1 to 256 characters; nested objects, arrays, numbers, booleans, and null are rejected
        The response contains flagKey, enabled, and reason
        reason is one of RULE_MATCH, ROLLOUT_EXCLUDED, NO_RULE_MATCH, DEFAULT, FLAG_NOT_FOUND, or FLAG_ARCHIVED
        Known flag, unknown flag, archived flag, and fallback decisions all return HTTP 200 with a decision body
        Invalid request bodies return 400 validation_error
        Every decision response is derived from the latest applied flag configuration in the cache
        The Evaluation API never returns flag rules, rollout configuration, API keys, or audit data
        Evaluation is synchronous and makes no background job or outbound webhook call

    Evaluation Fallback
        Every flag includes a required defaultValue
        If an active flag exists but its compiled configuration cannot be evaluated or evaluation throws an unexpected error, the Evaluation API returns enabled equal to the flag's defaultValue with reason DEFAULT
        Fallback is returned with HTTP 200 rather than a 500
        A flag key that does not exist returns enabled false with reason FLAG_NOT_FOUND
        An archived flag returns enabled false with reason FLAG_ARCHIVED
        defaultValue is not used when no targeting rule matches; that case returns enabled false with reason NO_RULE_MATCH
        If no flag definition can be loaded at all, the API cannot know defaultValue and returns 503 service_unavailable
        A fallback never leaks evaluation internals or context values in the response

    Flag Cache and Invalidation
        Flag configuration is cached in process memory on each API instance and in Redis as a shared cache
        PostgreSQL remains the source of truth
        On startup or a local cache miss, an instance loads compiled flag configuration from Redis when available and from PostgreSQL otherwise
        After a flag change commits in PostgreSQL, the Management API updates the cache and publishes the cache update on a Redis Pub/Sub channel
        Every API instance subscribes to the channel, applies the cache update, and immediately serves the new rules
        Cache updates carry compiled flag configuration, not API keys or user context data
        If an instance's Pub/Sub connection is restored after a disconnect, it reloads the full flag settings from PostgreSQL before relying on the cache again
        After the full reload, the instance resumes applying Pub/Sub cache updates normally
        A cache miss, cache restart, or Redis restart must never change an evaluation result
        A cache update that arrives for a missing flag creates the entry; a cache update for an archived flag removes it from active evaluation and marks it archived
        A failed Pub/Sub publish does not roll back the committed flag change; the publishing instance logs the failure and other instances reconcile on reconnect
        A deleted Rule that is removed from the rules array no longer applies after the update is applied

    Audit Log
        GET /api/v1/audit-logs requires a Management API key
        The audit log is append-only; no update or delete route exists
        Each entry stores id, flagId, flagKey, actorApiKeyId, actorName, action, changes, and createdAt
        action is created, updated, or archived
        changes maps each changed field to a from and to pair; fields include name, description, defaultValue, rolloutPercentage, rules, and archivedAt
        On create, from is null for every recorded initial field
        The actor is the Management API key that performed the change; its id and name are stored even if the key is later revoked
        Audit entries are written in the same transaction as the flag change and roll back if the flag change fails
        Audit log reads support optional flag_id and action filters plus limit and offset
        Audit log lists are ordered createdAt DESC, id DESC
        Audit entries are retained for archived flags
        API key issuance and revocation are not recorded in the audit log in v1
        Rule conditions and values appear in audit changes; API keys, hashes, and evaluation contexts never appear

    API Conventions
        API errors use the envelope { "error": { "code", "message", "details" } }
        Validation errors return 400 with error.code validation_error and error.details.issues listing path and message for each issue
        Missing or invalid authentication returns 401 unauthorized
        A valid key used on the wrong route group returns 403 forbidden_key_type
        Missing resources return 404 not_found
        archived-flag mutation conflicts return 409 flag_archived
        Last-management-key revocation conflicts return 409 last_management_key
        Unavailable storage or an unloadable flag definition returns 503 service_unavailable
        List responses use { "data": [...], "pagination": { "limit": 20, "offset": 0, "total": 0 } }
        limit defaults to 20, must be an integer from 1 to 100; offset defaults to 0 and must be a non-negative integer
        Single-resource responses return the resource object directly
        Timestamps are ISO 8601 UTC strings
        Resource ids are UUIDs
        JSON field names use camelCase

## 4 : Business Rules

    Workspace and Ownership
        v1 is a single-workspace service; all flags, API keys, and audit entries belong to that workspace
        There are no user accounts, ownership fields, or client-supplied user identifiers
        A flag belongs to the workspace and is identified internally by id and externally at evaluation time by key
        An API key belongs to the workspace and is typed as management or evaluation
        An audit entry belongs to one flag and one acting Management API key

    Authentication and Authorization
        Missing, malformed, unknown, or revoked credentials return 401
        A valid credential type used on an unauthorized route group returns 403
        A Management API key can manage flags, manage API keys, and read the audit log, but cannot evaluate
        An Evaluation API key can only evaluate, and cannot read or change flags, read the audit log, or manage API keys
        API keys are stored only as SHA-256 hashes and plaintext keys are shown once
        Revoking a key takes effect on every later request
        The last active Management API key cannot be revoked
        Users and sessions do not exist in v1, so API keys are never used to log in
        The provisioning CLI is the only out-of-band way to create the first Management API key

    Flag Identity and Lifecycle
        A flag key is 1 to 64 characters, matches ^[a-z][a-z0-9_-]{0,63}$, and is unique across active and archived flags
        A flag key is immutable after creation
        An endpoint-style hard delete is not available; DELETE archives the flag
        Archived flags are read-only and cannot be updated or archived again
        Archived flags remain readable by id and remain in the audit log
        An archived flag is not served as a normal active configuration; evaluation returns Off with reason FLAG_ARCHIVED
        There is no unarchive route in v1

    Rule Matching
        Rules are ordered; the first rule whose conditions all match makes the user eligible
        All conditions in a rule must match
        A rule with zero conditions matches every valid context
        A missing attribute makes every condition on that attribute false
        String comparisons are exact and case-sensitive
        If no rule matches, the decision is Off with reason NO_RULE_MATCH
        defaultValue is never used to turn a no-match decision On

    Rollout and Bucketing
        Only eligible users are bucketed
        Bucketing uses SHA-256 of flag key + ":" + userId
        The bucket is derived from the first 8 bytes of the digest interpreted as an unsigned big-endian integer and mapped uniformly into 0 through 9999
        An eligible user is On when bucket < rolloutPercentage * 100
        rolloutPercentage 0 makes every eligible user Off; 100 makes every eligible user On
        Changing rollout percentage never moves a user from On to Off when the percentage only increases
        Changing a flag's rules, defaultValue, name, or description does not change the bucket
        Changing userId can change the bucket

    Fallback
        defaultValue is required for every flag and can be true or false
        defaultValue is returned with reason DEFAULT only when an existing active flag cannot be evaluated
        Evaluation failures never return 500 and never expose internal error details
        Unknown flags return Off with reason FLAG_NOT_FOUND, not defaultValue
        Archived flags return Off with reason FLAG_ARCHIVED, not defaultValue
        No rule match returns Off with reason NO_RULE_MATCH, not defaultValue
        If the flag definition itself cannot be loaded, the API returns 503 service_unavailable because defaultValue is unknown

    Cache Consistency
        PostgreSQL is the source of truth for every flag decision
        A committed flag change is broadcast over Redis Pub/Sub as a cache update
        Connected instances apply the update and serve the new configuration immediately
        A Pub/Sub reconnect triggers a full reload of flag settings from PostgreSQL before the instance relies on the cache again
        Redis and in-memory caches are never the only copy of a flag
        A Management API response is not a success unless the PostgreSQL transaction committed

    API Key Lifecycle
        The first Management API key is created out of band by the provisioning CLI
        Management API keys create both Management and Evaluation API keys through POST /api/v1/api-keys
        A newly created key is returned in plaintext exactly once
        Listing keys never reveals plaintext keys or hashes
        Revocation is permanent in v1; there is no un-revoke route
        A revoked key remains in key metadata with its revokedAt timestamp
        Revocation of the last active Management API key is rejected to prevent lockout

    Auditability
        Flag creation, every effective update, and archival each produce one audit entry
        The flag change and audit entry commit atomically
        Rules and their changed values are captured in audit changes
        API keys, key hashes, request contexts, and evaluation results are never written to the audit log
        Audit entries cannot be edited or deleted through the API
        Archived flags retain their audit history

## 5 : Evaluation Lifecycle

    Configuration Change
        The Management Client sends a flag create, update, or archive request with a Management API key
        The Management API authenticates the key and validates the request with Zod
        The API writes the flag change and its audit entry in one PostgreSQL transaction
        After commit, the API refreshes the cached configuration and publishes the cache update on the Redis Pub/Sub channel
        Connected API instances receive the cache update, apply it to their local cache, and serve the new configuration on the next evaluation
        If a Pub/Sub connection is down, the instance restores the connection, reloads the full flag settings from PostgreSQL, and then resumes applying updates

    Runtime Evaluation Request
        The Evaluation Client sends POST /api/v1/evaluate with an Evaluation API key, a flagKey, and a context
        The Evaluation API authenticates the key and validates the body
        The API resolves the flag by key from the local cache, filling a cache miss from Redis or PostgreSQL
        If the key is unknown, the API returns enabled false with reason FLAG_NOT_FOUND
        If the flag is archived, the API returns enabled false with reason FLAG_ARCHIVED
        The API evaluates targeting rules in order against the context
        If no rule matches, the API returns enabled false with reason NO_RULE_MATCH
        If a rule matches, the API computes the rollout bucket from flagKey and context.userId
        If the bucket is below rolloutPercentage * 100, the API returns enabled true with reason RULE_MATCH
        If the bucket is at or above rolloutPercentage * 100, the API returns enabled false with reason ROLLOUT_EXCLUDED

    Evaluation Failure
        If the active flag exists but its compiled configuration is invalid or evaluation throws an unexpected error, the API logs the failure and returns enabled equal to the flag's defaultValue with reason DEFAULT
        The response remains HTTP 200 and contains no stack trace or internal detail

    Caller Handling
        The calling application receives enabled and reason and decides whether to show the feature
        The calling application does not retry decisions; evaluation is synchronous
        The calling application may log the flagKey, enabled, and reason; it must not log API keys

    Cache Recovery
        A cold instance loads compiled flag settings from Redis or PostgreSQL before serving its first evaluation
        If Redis is unavailable, the instance can continue from its last-known in-memory configuration and falls back to PostgreSQL for uncached flags
        When Pub/Sub reconnects, the instance reloads all flag settings from PostgreSQL before trusting cached state again

## 6 : Evaluation Logic

    Request Validation
        flagKey is required, must be a string, and must be 1 to 64 characters
        context is required and must be a flat JSON object
        context.userId is required, must be a string, and must be 1 to 128 characters
        Every other context value must be a string of 1 to 256 characters
        Attribute names must match ^[A-Za-z_][A-Za-z0-9_]{0,63}$
        context has at most 50 attributes including userId
        Invalid requests fail with 400 validation_error before any flag lookup

    Flag Resolution
        Look up the flag by key in the local compiled cache
        On a local miss, read the compiled flag from Redis and populate the local cache
        On a Redis miss, read the flag from PostgreSQL, compile it, populate Redis and the local cache
        A missing key returns FLAG_NOT_FOUND
        An archived flag returns FLAG_ARCHIVED

    Rule Evaluation
        Iterate rules by array order
        For each rule, evaluate every condition; every condition must be true
        If a rule has no conditions, it matches
        For a condition, the named attribute must exist in context and be a string
        equals is true when the context value equals values[0]
        not_equals is true when the context value exists and does not equal values[0]
        in is true when values contains the context value
        not_in is true when the context value exists and values does not contain the context value
        The first matching rule makes the user eligible and stops rule evaluation
        If no rule matches, return enabled false with reason NO_RULE_MATCH

    Rollout Calculation
        Compute SHA-256 over the UTF-8 bytes of flagKey + ":" + userId
        Take the first 8 bytes of the digest as an unsigned big-endian 64-bit integer n
        Compute bucket = floor((n / 2^64) * 10000), an integer from 0 to 9999
        The user is inside the rollout when bucket < rolloutPercentage * 100
        A user inside the rollout receives enabled true with reason RULE_MATCH
        A user outside the rollout receives enabled false with reason ROLLOUT_EXCLUDED

    Decision Matrix

        | Situation | HTTP | enabled | reason |
        | --- | --- | --- | --- |
        | A rule matches and the bucket is inside the rollout | 200 | true | RULE_MATCH |
        | A rule matches and the bucket is outside the rollout | 200 | false | ROLLOUT_EXCLUDED |
        | No rule matches | 200 | false | NO_RULE_MATCH |
        | Active flag exists but evaluation fails | 200 | flag defaultValue | DEFAULT |
        | Flag key does not exist | 200 | false | FLAG_NOT_FOUND |
        | Flag is archived | 200 | false | FLAG_ARCHIVED |
        | Invalid request body | 400 | not returned | not returned |

    Worked Example
        Flag key: new-checkout
        defaultValue: false
        rolloutPercentage: 10
        Rule 1: country in ["DE", "FR"]
        Rule 2: conditions [] (catch-all)
        A user with userId "user-1042", country "DE" matches Rule 1 and is eligible
        Hash("new-checkout:user-1042") gives a bucket; bucket < 1000 returns enabled true with RULE_MATCH, otherwise enabled false with ROLLOUT_EXCLUDED
        A user with country "US" skips Rule 1, matches Rule 2, and is eligible for the same rollout calculation
        A flag with no rules returns NO_RULE_MATCH for every user, even when rolloutPercentage is greater than 0

    Fallback Boundary
        Fallback is evaluated after the flag definition has been resolved and compiled
        Failure to parse or validate the stored configuration, failure to compute a rule result, or an unexpected exception during evaluation returns defaultValue with DEFAULT
        A flag lookup failure at every cache and database layer returns 503 service_unavailable because defaultValue cannot be read
        Fallback responses never include error messages, stack traces, or context values

## 7 : Rollout and Fallback Policy

    Match Conditions
        There is no retry model; each evaluation runs once and returns immediately
        A rule matches when all of its conditions match
        A catch-all rule matches every valid context
        Missing attributes do not match, including for not_equals and not_in
        The first matching rule ends rule evaluation and makes the user eligible

    Rollout Conditions
        Rollout is evaluated only after a rule matches
        Rollout percentage is an integer from 0 to 100
        Rollout uses a 10,000-bucket space
        Threshold is rolloutPercentage * 100
        bucket < threshold is On; bucket >= threshold is Off

    Bucketing Stability
        Bucket input is exactly flagKey + ":" + userId encoded as UTF-8
        Hash algorithm is SHA-256
        Only the first 8 bytes of the digest are used
        Bucket assignment is independent of rollout percentage, rules, defaultValue, name, description, and time
        Increasing rollout only adds newly included users; it never excludes previously included users
        Bucketing is tested for determinism and for distribution near the configured percentage

    Fallback Conditions
        Every flag has a boolean defaultValue
        defaultValue is used only when an active flag exists but cannot be evaluated
        Default fallback reason is DEFAULT
        Unknown key returns Off and FLAG_NOT_FOUND
        Archived flag returns Off and FLAG_ARCHIVED
        No rule match returns Off and NO_RULE_MATCH
        A fallback returns HTTP 200

    No Retries
        Evaluation is synchronous and is not retried by the backend
        There are no background workers, queue jobs, or delayed retry schedules in v1

## 8 : Failure Handling

    Authentication Failure
        Missing Authorization header, malformed Bearer value, unknown key, or revoked key returns 401 unauthorized
        A valid Evaluation API key on a management route returns 403 forbidden_key_type
        A valid Management API key on POST /api/v1/evaluate returns 403 forbidden_key_type

    Validation Failure
        Invalid create or update bodies return 400 validation_error with details.issues
        Invalid evaluation bodies return 400 validation_error with details.issues
        Unknown JSON fields and server-managed fields such as id, createdAt, and updatedAt are rejected in request bodies
        Attempts to change a flag key return 400 validation_error

    Resource and Conflict Failure
        A missing flag id or API key id returns 404 not_found
        PATCH or DELETE on an archived flag returns 409 flag_archived
        Revoking the last active Management API key returns 409 last_management_key

    Evaluation Failure
        An existing active flag that cannot be evaluated returns defaultValue with reason DEFAULT and HTTP 200
        The failure is logged with flag id, flag key, and error class; context values and API keys are not logged
        Unknown flags and archived flags return their defined Off decisions rather than errors

    Storage and Cache Failure
        If Redis is unavailable, evaluations continue from the instance's in-memory cache or PostgreSQL; cache misses load from PostgreSQL
        If Redis Pub/Sub is unavailable, committed flag changes still succeed and the publishing instance updates its own cache; other instances reconcile through the full reload on reconnect
        If PostgreSQL is unavailable during a flag write, the request returns 503 service_unavailable and no audit entry commits
        If neither cache nor PostgreSQL can provide a flag definition, evaluation returns 503 service_unavailable
        A failed audit insert rolls back the flag change in the same transaction

    Recovery
        Flag state is recoverable from PostgreSQL at any time
        A restarted API instance reloads compiled flag configuration from PostgreSQL or Redis before serving requests
        A reconnected Pub/Sub subscriber reloads the full flag settings from PostgreSQL before relying on the cache again
        A revoked API key requires issuing a new key; it cannot be restored
        An archived flag cannot be restored in v1

## 9 : Security Requirements

    Authentication
        Management API keys and Evaluation API keys are the only authentication mechanism in v1
        Keys are sent only in the Authorization: Bearer header
        Keys are generated from 32 random bytes and use the ffm_ and ffe_ prefixes
        Only SHA-256 hashes of keys are stored; plaintext keys are shown once
        Revoked keys are rejected on every later request
        The last active Management API key cannot be revoked
        The first Management API key is created by an operator-only provisioning CLI and never over HTTP
        There is no registration, login, logout, password, session, or cookie authentication in v1

    Authorization Matrix

        | Route group | Management API key | Evaluation API key | Missing or invalid key |
        | --- | --- | --- | --- |
        | /api/v1/flags and /api/v1/flags/:id | Allowed | 403 | 401 |
        | /api/v1/api-keys and /api/v1/api-keys/:id/revoke | Allowed | 403 | 401 |
        | /api/v1/audit-logs | Allowed | 403 | 401 |
        | POST /api/v1/evaluate | 403 | Allowed | 401 |

        A Management API key can never read plaintext API keys after creation
        An Evaluation API key can never read flag configuration, rules, audit entries, or key metadata

    Secrets and Logging
        Plaintext API keys are never logged, cached, or stored
        Key hashes are never returned by API responses
        Pino logs redact Authorization headers and any key, hash, or secret fields
        Request logs may include method, path, status, duration, request id, flagKey, flag id, actor key id, and reason code
        Request logs do not include evaluation context values by default
        Redis Pub/Sub messages contain compiled flag configuration only, never API keys or context values

    Input and Data Safety
        Zod validates every request body and query parameter
        Prisma parameterizes database access
        Rule and context values are treated as data and never evaluated as code
        Flag keys, attribute names, and values are length-limited and pattern-checked
        JSON responses never include stack traces or internal error details
        API keys are compared by hash lookup; revoked state is checked on every request

    Audit Integrity
        The audit log is append-only with no update or delete routes
        Each flag change and its audit entry commit in one PostgreSQL transaction
        The actor is the Management API key id and name, recorded so revoked keys remain attributable
        Audit entries never store API keys, key hashes, evaluation contexts, or decisions

    Transport and Deployment
        Production deployments must terminate TLS and expose the API only over HTTPS
        Local development may use HTTP on localhost
        PostgreSQL, Redis, and the backend process are private services and are not exposed publicly
        Redis Pub/Sub is an internal update channel and is not a public API

    Scope Reduction
        v1 has no frontend or dashboard, so there is no browser session, cookie, or CORS surface in v1
        v1 has no registration, login, or logout
        Rate limiting is not implemented in v1 and is tracked as an open question

## 10 : Performance Requirements

    Load Testing
        The Evaluation API is load-tested with k6
        The documented target is performance under high request volumes
        v1 defines no numeric k6 thresholds and no numeric pass/fail gate
        k6 records throughput, p95 and p99 latency, error rate, and environment details

    Architecture Expectations
        Node.js non-blocking I/O serves the read-heavy Evaluation API
        Evaluation decisions are served from the in-memory compiled cache on the hot path
        Redis provides the shared cache and Pub/Sub update channel
        PostgreSQL provides ACID transactions for flags, audit entries, and API keys
        Bucketing uses one SHA-256 digest and constant-time arithmetic per eligible user
        Rule evaluation stops at the first matching rule

    Correctness Under Load
        Concurrent evaluations for the same flag and userId must return the same bucket and the same decision
        A rollout increase must not remove previously included users
        Cache updates and Pub/Sub reconnect reloads must converge every instance to the committed PostgreSQL state

## 11 : Acceptance Criteria

    Scope
        v1 is backend-only
        No React frontend or dashboard is part of v1
        Registration, login, and logout are not part of v1
        A single workspace exists with no user accounts or ownership fields
        Flags are boolean enabled/disabled and have no variants

    Authentication and API Keys
        Each request to a protected route requires Authorization: Bearer <key>
        Missing, malformed, unknown, or revoked keys return 401
        A valid key used on the wrong route group returns 403
        Management API keys authorize flag management, API key management, and audit log reads
        Evaluation API keys authorize only POST /api/v1/evaluate
        POST /api/v1/api-keys with type management or evaluation creates a key and returns the plaintext key exactly once
        GET /api/v1/api-keys lists key metadata without plaintext keys or hashes
        POST /api/v1/api-keys/:id/revoke revokes a key and later requests with that key return 401
        Revoking the last active Management API key returns 409 last_management_key
        The provisioning CLI creates the first Management API key out of band
        Management and Evaluation API key formats are ffm_ and ffe_ followed by base64url(32 random bytes)

    Flag Management
        POST /api/v1/flags creates a flag with key, defaultValue, rolloutPercentage, and rules
        Flag keys are 1 to 64 characters and match ^[a-z][a-z0-9_-]{0,63}$
        Each flag stores an id, unique key, optional name, optional description, required defaultValue, integer rolloutPercentage from 0 to 100, ordered rules, createdAt, updatedAt, and archivedAt
        Flag keys are immutable and unique across active and archived flags
        GET /api/v1/flags lists flags with status, limit, and offset and returns the pagination envelope
        GET /api/v1/flags/:id returns an active or archived flag
        PATCH /api/v1/flags/:id updates allowed fields and replaces rules as an ordered list when provided
        DELETE /api/v1/flags/:id archives the flag and returns 204
        PATCH and DELETE on an archived flag return 409 flag_archived
        Archived flags are excluded from the default active list, remain readable, and have no restore route
        Every effective create, update, and archive writes one audit entry in the same transaction

    Targeting Rules
        Rules are evaluated in array order and the first matching rule makes the user eligible
        All conditions in a rule must match
        A rule with no conditions is a catch-all
        equals, not_equals, in, and not_in are supported with the documented value counts
        String comparisons are exact and case-sensitive
        A missing attribute makes its condition false for every operator
        If no rule matches, the decision is Off with reason NO_RULE_MATCH
        defaultValue is not used for a no-rule-match decision
        A flag has at most 50 rules and a rule has at most 20 conditions

    Rollout and Bucketing
        Bucketing uses SHA-256 of flagKey + ":" + userId
        The bucket is derived from the first 8 bytes of the digest and falls from 0 to 9999
        An eligible user is On when bucket < rolloutPercentage * 100
        The same flag key and userId always produce the same bucket
        Increasing rolloutPercentage never excludes a previously included user
        Changing rules, defaultValue, name, or description does not change a bucket
        rolloutPercentage 0 makes every eligible user Off and 100 makes every eligible user On

    Evaluation API
        POST /api/v1/evaluate requires an Evaluation API key and accepts flagKey and context
        The response returns flagKey, enabled, and reason
        RULE_MATCH, ROLLOUT_EXCLUDED, NO_RULE_MATCH, DEFAULT, FLAG_NOT_FOUND, and FLAG_ARCHIVED are the only reason values
        Known, unknown, archived, and fallback outcomes return HTTP 200
        Invalid request bodies return 400 validation_error
        The Evaluation API never returns flag configuration, API keys, or audit data
        The Evaluation API makes no outbound HTTP requests and uses no queue or worker

    Evaluation Fallback
        Every flag requires a boolean defaultValue
        An active flag that cannot be evaluated returns enabled equal to defaultValue with reason DEFAULT and HTTP 200
        A missing flag returns enabled false with reason FLAG_NOT_FOUND
        An archived flag returns enabled false with reason FLAG_ARCHIVED
        A no-rule-match decision returns enabled false with reason NO_RULE_MATCH
        An unloadable flag definition returns 503 service_unavailable
        Fallback responses contain no stack traces or context values

    Cache and Invalidation
        PostgreSQL is the source of truth for flags, keys, and audit entries
        Compiled flag configuration is cached in process memory and Redis
        A committed flag change is published as a cache update over Redis Pub/Sub
        Connected API instances apply the update and return decisions from the new configuration
        After a Pub/Sub reconnection, an instance reloads the full flag settings from PostgreSQL before relying on the cache again
        Cache and Redis restarts do not change evaluation results
        A failed Pub/Sub publish does not roll back a committed flag change

    Audit Log
        GET /api/v1/audit-logs requires a Management API key and supports flag_id, action, limit, and offset
        Audit entries contain id, flagId, flagKey, actorApiKeyId, actorName, action, changes, and createdAt
        action is created, updated, or archived
        Rule and field changes appear as from and to pairs
        Audit entries are append-only and no update or delete route exists
        Archived flags retain their audit entries
        API keys, hashes, contexts, and decisions never appear in audit entries

    Failure and Security
        API errors use the { error: { code, message, details } } envelope
        Validation errors include details.issues
        Flag writes and their audit entries roll back together on database failure
        Plaintext API keys are never stored, logged, or returned after creation
        Authorization headers and key fields are redacted from logs
        Evaluation context values are not logged by default
        Production transport requires HTTPS; local development may use HTTP on localhost

    Testing
        Unit testing covers rule evaluation, missing-attribute behavior, catch-all rules, and bucket determinism and distribution
        Integration testing covers PostgreSQL transactions, Redis caching, Redis Pub/Sub cache updates, Pub/Sub reconnect reloads, and audit atomicity
        API testing covers authentication, authorization by key type, request validation, status codes, pagination, and error envelopes
        Fallback testing covers defaultValue with DEFAULT, unknown flags, archived flags, no rule match, and unloadable definitions
        Security testing covers API key hashing, revocation, last-key protection, log redaction, and rejection of keys in the wrong route group
        Load testing covers high request volumes with k6

    Performance
        A k6 load test runs the Evaluation API under high request volumes
        v1 defines no numeric k6 thresholds and no numeric pass/fail gate
        k6 records throughput, p95 and p99 latency, error rate, and environment details

## Resolved Decisions (M0.1)

    Scope and Workspace
        v1 is a single workspace per deployment with one flag namespace per deployment; there are no users, teams, projects, environments, or multi-tenant ownership
        Flags are boolean enabled/disabled only; multi-variant flags are not part of v1

    API and Evaluation Contract
        The routes, camelCase JSON field names, offset-based pagination envelope, unified error envelope, and six reason codes defined in this document are confirmed for v1
        The only v1 operators are equals, not_equals, in, and not_in
        The evaluation context is a flat map of strings; nested objects, numbers, booleans, and arrays are not supported
        A rule with an empty conditions array is a catch-all rule
        An archived flag returns enabled false with reason FLAG_ARCHIVED
        Management API keys and Evaluation API keys remain strictly separated; a valid key used on the wrong route group returns 403 forbidden_key_type
        defaultValue is always a boolean
        Every evaluation must provide a userId
        Rollout bucketing uses the documented SHA-256 and BigInt formula: SHA-256 over flagKey + ":" + userId, the first 8 digest bytes as an unsigned big-endian integer, mapped to a 0–9999 bucket; eligible users are On when bucket < rolloutPercentage * 100
        Callers cannot provide a fallback value; if no flag definition can be loaded at all, the API returns 503 service_unavailable

    API Keys and Flag Keys
        Management API keys use ffm_<base64url(32 random bytes)> and Evaluation API keys use ffe_<base64url(32 random bytes)>
        Only a SHA-256 hash of each API key is stored; plaintext is shown once
        Flag keys are immutable after creation and permanently reserved across active and archived flags

## Open Questions

    Stage Ownership (M0.2 — accepted; every question below remains open)
        Stage ownership was accepted in M0.2 and is recorded here; ownership does not answer any question or make it a decision
        Cache update message version numbers or sequence checks for out-of-order updates -> M4 — Cache & Invalidation (M4.1); decide with the owner and record in the Cache sections of Docs/Details.md before Pub/Sub update application is implemented
        Pub/Sub publish failure while the connection stays up, and how reconciliation is triggered -> M4 — Cache & Invalidation (M4.1, M4.6); decide with the owner, record in the Cache sections of Docs/Details.md, and prove convergence with a test before the cache is done
        Maximum request body size -> M5 — Security and Operational Hardening (M5.1); confirm with the owner and enforce, or record an explicit deferral
        Rate limiting -> Deferred from v1; stays open and no v1 milestone adds it
        All other questions below -> As needed; never assumed. Only questions blocking the current milestone are settled at that point with the owner; all others stay open and are asked before related implementation starts

    Scope and Roles
        Does v2 include API key management in the dashboard, or does key administration stay outside the dashboard as planned? [Open — as needed; never assumed]
        What are the rate limits for Management and Evaluation API requests? [Open — deferred from v1]
        What is the maximum request body size that should be enforced and documented? [Open — M5.1]
        Should the Evaluation API support batch evaluation, and are client SDKs planned after v1? [Open — as needed; never assumed]

    API and Evaluation Contract
        Is an unarchive route needed after v1? [Open — as needed; never assumed]
        How should invalid or corrupted stored flag configuration be reported to operators beyond logs? [Open — as needed; never assumed]

    Cache, Persistence, and Audit
        Confirm the cache topology: in-process cache on every instance plus Redis shared cache, with PostgreSQL as source of truth [Open — as needed; never assumed]
        Do cache update messages need version numbers or sequence checks to reject out-of-order updates? [Open — M4.1]
        What should happen after a Pub/Sub publish failure if the connection never drops, and how should reconciliation be triggered? [Open — M4.1, M4.6]
        How long should audit entries be retained, and should API key issuance and revocation be added to the audit log? [Open — as needed; never assumed]
        Should flag archival be reversible in a later version, and how long must archived flags be retained? [Open — as needed; never assumed]

    Security
        What are the TLS and deployment requirements for production? [Open — as needed; never assumed]
        Is API key rotation or expiration required in v1 beyond issue-new-and-revoke-old? [Open — as needed; never assumed]
        Are additional key scopes needed beyond Management and Evaluation? [Open — as needed; never assumed]
        Should the first Management API key be created by npm run provision only, and is operator access to that CLI sufficient bootstrap security? [Open — as needed; never assumed]
        What CORS policy is needed when the v2 dashboard is deployed on a different origin? [Open — as needed; never assumed]
        Which context attributes are considered sensitive, and should any request or audit logging be restricted further? [Open — as needed; never assumed]

    Performance and Operations
        What numeric latency, throughput, and error-rate targets should the Evaluation API meet? [Open — as needed; never assumed]
        What load profile and maximum concurrency should k6 exercise? [Open — as needed; never assumed]
        What CPU and memory limits apply to the Docker environment? [Open — as needed; never assumed]
        What alerting and monitoring are required for Pub/Sub disconnects, fallback decisions, and storage failures? [Open — as needed; never assumed]

    v2 Dashboard
        Does the owner approve the "Release Switchboard" direction, palette, typography, screens, and F0 technical decisions below? [Open — as needed; never assumed]
        Should the dashboard's Playground and flag preview require a separate Evaluation API Key as planned, or should a management-authenticated preview route exist? [Open — as needed; never assumed]
        Should API key management be added to the v2 dashboard later? [Open — as needed; never assumed]
        Should archived flags be visible in the Flags list by default, only behind the Archived filter, or in a separate view? [Open — as needed; never assumed]

## Rules

    No Assumptions
        Do not invent any business rules or technical decisions that are not explicitly stated in the documentation

    Ask Before Implementing
        If any information is missing or contradictory, you must ask for clarification before proceeding with implementation

    Documentation Compliance
        All implementation must align with the project files; any proposed changes must first be reviewed with me

---

# Feature Flag Console — Product Context (v2)

## Platform

web

## Stack

React 19 + TypeScript 7 + Vite 8, React Router 7, TanStack Query 5, lucide-react icons, hand-written CSS tokens (no UI kit), Vitest 5 + Testing Library. Chosen for the v2 dashboard and recorded in `Docs/Architecture.md`; dev traffic reaches the API through the Vite `/api` proxy to `http://localhost:3000`. Not built in v1.

## Users

Developers, product engineers, and release operators who hold a Management API key (`ffm_...`) and manage feature exposure from a browser. They sit at a desk next to their application code, API docs, or terminal; they need to see rule order, rollout percentages, fallback defaults, and recent changes without hand-editing JSON in curl or Postman. Some also hold an Evaluation API key (`ffe_...`) to test decisions before and after a rollout. API key administration stays outside the dashboard in v2 as planned.

## Product Purpose

Give a human-readable control surface over the existing v1 feature flag API: connect with a Management API key, inspect and create flags, edit ordered targeting rules, tune rollout exposure, set the per-flag fallback default, archive flags, test decisions with an Evaluation API key, and read the append-only audit log. Success means an operator can ship, adjust, or retire a flag without curl or Postman, and every decision, rule, percentage, and fallback shown in the UI matches the backend contract exactly.

## Positioning

A focused release switchboard over a deterministic evaluation engine: rule priority, exposure, and fallback defaults are first-class editing surfaces, and the reason behind every decision is visible rather than hidden behind a toggle. The dashboard adds no backend features and invents no data.

## Operating Context

- Local development: backend on `http://localhost:3000`, frontend on Vite (`http://localhost:5173`) with `/api` proxied to the backend.
- Deployed backend: configured with `VITE_API_BASE_URL`; same-origin deployment or proxy is recommended because the v1 API sends no CORS headers.
- Authentication: paste a Management API key (`ffm_...`); kept in `sessionStorage` (`ffc.dashboard.managementKey`) for the browser tab and sent as `Authorization: Bearer <key>`.
- Evaluation testing: paste an Evaluation API key (`ffe_...`) in the Playground or flag preview; kept separately in `sessionStorage` (`ffc.dashboard.evaluationKey`) and sent as `Authorization: Bearer <key>`. A Management API key cannot call `POST /api/v1/evaluate` and returns 403.
- Backend error contract: `{ "error": { "code", "message", "details" } }`, with `details.issues` for validation failures.
- Lists use offset pagination: default `limit=20`, max `100`, envelope `{ data, pagination: { limit, offset, total } }`. Flags are ordered `updatedAt DESC, id DESC`; audit logs are ordered `createdAt DESC, id DESC`.

## Capabilities and Constraints

Defined backend routes used:

- `POST /api/v1/flags`, `GET /api/v1/flags`, `GET /api/v1/flags/:id`, `PATCH /api/v1/flags/:id`, `DELETE /api/v1/flags/:id`
- `GET /api/v1/audit-logs` (optional filters: `flag_id`, `action`)
- `POST /api/v1/evaluate`

Routes that exist but are excluded from the dashboard:

- `POST /api/v1/api-keys`, `GET /api/v1/api-keys`, `POST /api/v1/api-keys/:id/revoke`

Constraints and known backend limits the UI must respect:

- Single workspace; no user accounts, login, registration, logout, teams, projects, or environments.
- Flags are boolean enabled/disabled only; there are no variants. Each flag has a required boolean `defaultValue`, an integer `rolloutPercentage` from 0 to 100, and an ordered `rules` array of at most 50 rules. Each rule has 0 to 20 conditions; 0 conditions means catch-all.
- Flag key: 1 to 64 characters, matches `^[a-z][a-z0-9_-]{0,63}$`, is unique across active and archived flags, and is immutable after creation.
- `name` is optional, trimmed, max 120 characters; `description` is optional, max 500 characters.
- Operators: `equals`, `not_equals`, `in`, `not_in`. Values are strings; `equals` and `not_equals` take exactly one value; `in` and `not_in` take 1 to 50 values. Comparisons are case-sensitive; all conditions in a rule are ANDed; the first matching rule wins.
- Evaluation context is a flat JSON object of strings with a required `userId` (1–128 characters) and at most 49 additional attributes; attribute names match `^[A-Za-z_][A-Za-z0-9_]{0,63}$`; each value is 1–256 characters. Nested objects, arrays, numbers, booleans, and null are rejected.
- A missing context attribute makes its condition false for every operator, including `not_equals` and `not_in`.
- If no rule matches, the decision is Off with reason `NO_RULE_MATCH`; `defaultValue` is never used for a no-match decision.
- If an active flag exists but cannot be evaluated, the decision is `defaultValue` with reason `DEFAULT` and HTTP 200. Unknown flags return Off with `FLAG_NOT_FOUND`; archived flags return Off with `FLAG_ARCHIVED`.
- Archiving via `DELETE /api/v1/flags/:id` soft-deletes the flag and returns 204. Archived flags stop serving decisions, remain readable, remain in the audit log, and cannot be updated or restored in v1.
- Audit log actions are `created`, `updated`, and `archived`; entries contain `actorApiKeyId`, `actorName`, and `changes` as from/to pairs. The log is append-only with no edit or delete route. API key events are not in the audit log.
- There is no realtime feed or push channel to the browser. Flag changes made in another tab or with curl appear on the next fetch (window focus, refetch, or an explicit refresh action). The dashboard does not poll.
- Deleting a rule or reordering rules is saved as a full ordered `rules` replacement through `PATCH`; new rules get server-assigned ids.
- Signing secrets, webhook-style endpoints, delivery attempts, and retries do not exist in this product.

## Brand Commitments

Existing product name: Feature Flag System. The dashboard is named Feature Flag Console. No existing visual assets or brand system exist; v2 establishes the console's visual system in the design specification below. The console should read as a working operational tool, not a marketing dashboard.

## Evidence on Hand

- Product idea and decisions: `Docs/Idea.md`.
- Technology choices: `Docs/Architecture.md`.
- Backend contract and design specification: `Docs/Details.md`.
- No backend or frontend source exists yet for this project; the v1 implementation will follow the contract in this file.
- No production data or real user content is available; the UI ships with empty states and clearly illustrative placeholders, not invented workspace data.

## Product Principles

1. Show the contract exactly: flag keys, rule order, rollout percentages, reason codes, and fallback defaults map directly to backend fields and responses.
2. Make exposure legible: the rollout band, eligibility rules, and first-match behavior are the primary editing surfaces, not hidden behind an advanced panel.
3. Explain every decision: Playground and flag preview show `enabled`, `reason`, and the inputs that produced them; a result without its reason is unfinished.
4. Keep fallback distinct from Off: `defaultValue` is labeled as the value used when evaluation fails, and no-rule-match is clearly described as always Off.
5. No silent state: unsaved changes, save progress, validation issues, revoked evaluation keys, and archive consequences are visible with a recovery path.
6. Operate first: dense, scannable tables and inline forms; no decorative charts, fake trends, or metric filler.

## Accessibility & Inclusion

Target WCAG 2.2 AA for the dashboard: keyboard-operable controls, visible focus rings, semantic landmarks, labelled inputs with described errors, status never conveyed by color alone, native `<dialog>` semantics for confirmations, accessible rule reordering with live announcements, and `prefers-reduced-motion` respected. The exposure band uses a native range control with keyboard support and a linked numeric input, not pointer-only dragging.

---

# Feature Flag Console — Design Specification (F0)

Status: **Draft — awaiting owner review** (F0 not yet approved; no frontend implementation starts before approval).
Product truth: `Docs/Details.md` (Product Context above).
Architecture reference: `Docs/Architecture.md`.

---

## 1. Direction contract

**THESIS** — A release switchboard for feature exposure: every screen makes rule order, rollout percentage, fallback defaults, and the reason behind a decision readable at a glance, with a calm, instrument-like surface instead of decorative analytics.

**OWN-WORLD** — A warm chalk ground (`#f2efe8`) under clean ivory panels (`#fffdf9`), anchored by a deep spruce sidebar (`#11241e`). Signal orange (`#b83c0a`) is reserved for primary actions, active navigation, focus, links, and the filled part of the exposure band. Status colors (emerald for On, amber for caution/fallback, crimson for failure, slate for Off, warm grey for archived) appear only on real state. The signature move is the **exposure band**: a graduated 0–100% control with 25% ticks, a numeric percentage field, and a compact meter version in the Flags table.

**STORY** — The operator connects with a Management API key, scans exposure in the Flags register, opens a flag to shape rule order and rollout, adds an Evaluation key to test a decision in context, and reads the audit log to see who changed what.

**FIRST VIEWPORT** — Persistent 240 px spruce sidebar with brand mark and three nav items (Flags, Playground, Audit log); the main chalk canvas opens with the "Flags" heading, a one-line description, and a "New flag" primary button, then the Flags register table. Each row shows the flag name and mono key, rule count, a compact exposure band with its percentage, fallback default, and updated time. Below the header the page stays a working table, not a chart wall.

**FORM** — Operate mode, instrument-like and precise. Owner-pinned seed: none yet (draft awaiting review) — proposed direction: "Release Switchboard", "Spruce sidebar + exposure bands + dense registers", "Calm, exact release control". No concept roll or comp round has been run; this is the single proposed direction for owner review.

**FINISH** — A frontend is not finished until it has been visually reviewed, its design decisions are recorded in `DESIGN.md`, and every shipping visual state has been checked against this specification. For v2, this file is the F0 record; approval must be given before F1 starts.

---

## 2. Physical scene

A developer or release operator at a desk in daylight, browser beside the application code, API docs, or terminal, adjusting who sees a feature and checking why a test user got a decision. Light theme is the default because the scene is daytime desk work; the deep spruce sidebar provides permanent wayfinding without turning the entire screen into a dark terminal.

---

## 3. Design tokens

### 3.1 Color

| Token | Value | Role |
|-------|-------|------|
| `--spruce-950` | `#0b1915` | Dialog backdrop base |
| `--spruce-900` | `#11241e` | Sidebar background |
| `--spruce-800` | `#1a332b` | Sidebar cards and elevated dark surfaces |
| `--sidebar-text` | `#eef4ef` | Sidebar primary text |
| `--sidebar-muted` | `#a8bbb2` | Sidebar secondary text |
| `--sidebar-border` | `rgba(255,255,255,0.09)` | Sidebar dividers |
| `--canvas` | `#f2efe8` | Main page background |
| `--surface` | `#fffdf9` | Panels, inputs, dialogs |
| `--surface-2` | `#f8f5ee` | Table headers, subtle fills |
| `--border` | `#e1dcd1` | Panel and table hairlines |
| `--border-strong` | `#c8c1b3` | Input borders, stronger dividers |
| `--text` | `#18201d` | Primary text |
| `--text-2` | `#47534e` | Secondary text |
| `--text-3` | `#5f6b65` | Muted labels and metadata (≥ 4.5:1 on canvas and panels) |
| `--accent` | `#b83c0a` | Primary buttons, active nav, links, focus ring, exposure fill |
| `--accent-hover` | `#93300a` | Primary button hover |
| `--accent-soft` | `#fff2e9` | Active nav tint, selection, soft highlights |
| `--accent-border` | `#f3c6ab` | Accent-tinted borders |
| `--focus-on-dark` | `#ff9a66` | Focus ring on the spruce sidebar |
| `--on-accent` | `#fffdf9` | Text on accent fills |

Semantic status colors (used only for badges, exposure decisions, and callouts):

| State | Text | Background | Border | Dot |
|-------|------|------------|--------|-----|
| On / Success / Rule match | `#0d6b4f` | `#e6f5ee` | `#b7e0ce` | `#12805f` |
| Caution / Rollout excluded / Fallback | `#8a4b06` | `#fdf2dd` | `#efd39b` | `#c27a16` |
| Failure / Invalid | `#a92c1f` | `#fcebe8` | `#efbdb6` | `#c63a2b` |
| Off / Neutral / No rule match | `#45534e` | `#eef1ed` | `#d2dad4` | `#72807a` |
| Archived | `#5f6b65` | `#f1efe9` | `#d9d4c8` | `#8b8778` |

Color strategy: **Committed and warm** — a spruce shell, chalk ground, and signal orange accent do the navigation and action work; semantic colors never decorate. The exposure band uses accent fill against a neutral track, with the percentage always written as text so the state is never color-alone. No gradient text, no glass/blur decoration, no one-sided accent bars, no decorative charts.

### 3.2 Typography

- Sans: `"IBM Plex Sans"`, self-hosted woff2 (400/500/600/700), fallback `"Segoe UI", system-ui, -apple-system, sans-serif`.
- Mono: `"IBM Plex Mono"`, self-hosted woff2 (400/500/600), fallback `"Cascadia Mono", Consolas, monospace`.
- Base body: 15 px / 1.5; tables and compact UI 14 px; labels and badges 12–13 px.
- Scale: page title 26 px / 700 / tracking −0.02em; panel title 15 px / 650; section or empty-state title 16 px / 650; body 14–15 px; micro labels 11.5 px / 600 uppercase with 0.07em tracking only for table column headers and compact field labels.
- Numerals: tabular (`font-variant-numeric: tabular-nums`) for rollout percentages, rule counts, timestamps, and pagination totals.
- Mono is reserved for machine data: flag keys, UUIDs, JSON context, attribute names, condition values, and raw API responses. No display/serif pairing; this is a working tool with one sans voice and one mono data voice.

### 3.3 Spacing, shape, elevation

- Spacing base 4 px; common steps 4, 8, 10, 12, 14, 16, 20, 24, 32, 40.
- Radii: inputs and buttons 8 px (small 7 px), panels 12 px, dialogs 16 px, connect card 18 px, chips and exposure track 999 px.
- Panel elevation is a single 1 px `--border`; no soft panel shadows. Dialogs and the connect card use shadow without a border: `0 18px 40px -12px rgba(11,25,21,0.28), 0 3px 8px rgba(11,25,21,0.08)`.
- Content max-width 1400 px, side padding `clamp(16px, 3vw, 40px)`, bottom padding 56 px.
- Density: table rows 48–52 px tall; rule rows separated by hairlines inside the panel, never nested cards.

### 3.4 Motion

- Transitions 150–200 ms ease-out on color, border, background, and dialog entrance; button active nudges 1 px.
- Exposure band fill and numeric value update immediately with input; no eased lag between the slider and its value.
- State motion only: spinner inside loading buttons, dialog fade/scale entrance, callout arrival without bounce. No page-load choreography, no pulsing status dots, no decorative animation.
- `prefers-reduced-motion: reduce` disables transitions, dialog entrance, and button nudges, and stops or slows the spinner.

### 3.5 Browser surfaces

- `::selection` uses `--accent-border` with `--text`; `caret-color: var(--accent)`; thin themed scrollbars via `scrollbar-color`; global `:focus-visible` 2 px accent outline with 2 px offset; light `--focus-on-dark` ring on the sidebar.
- Links in prose use an underline with offset; links inside tables are underlined on hover/focus.
- All JSON and key blocks use native text selection and horizontal scrolling rather than truncating machine data.

---

## 4. Layout and navigation

### 4.1 Application shell (authenticated)

- Desktop (`>= 960px`): CSS grid `240px minmax(0, 1fr)`. Sticky full-height spruce sidebar with:
  - brand: signal-orange rounded tile with a white toggle-lever SVG mark + "Feature Flag" / "Console" wordmark;
  - primary nav: Flags (`/flags`), Playground (`/playground`), Audit log (`/audit-log`);
  - active nav: `rgba(184,60,10,0.22)` rounded row with warm icon/text and `--focus-on-dark` for focus;
  - sidebar footer: connection card with a static green status dot, "Connected", "Management key", API target host or proxy label, and a "Disconnect key" ghost button.
- Main: `<main id="main-content">` with a skip link before the sidebar; page content inside `.content`.
- Mobile (`< 960px`): the sidebar becomes a sticky top bar with brand + compact Disconnect button on the first row and a horizontally scrollable nav row below; the sidebar footer is hidden; content padding reduces; tables scroll horizontally inside a bordered wrap.
- `/` redirects to `/flags` when connected. Unknown authenticated paths render the not-found screen inside the shell; unauthenticated paths redirect to `/connect`.

### 4.2 Page structure

Every screen uses `PageHeader`: an h1, one short description line, and actions on the right that wrap below the heading on mobile. Headings have more space above than below (24 px header bottom margin; panel title padding 16–20 px). Page content is either a single register panel, a two-column detail layout, or an inline form panel above its table.

---

## 5. Component vocabulary

| Component | Spec |
|-----------|------|
| Button | Height 36 px (md) or 30 px (sm), radius 8/7 px, gap 8 px, 14/13 px semibold; variants: primary signal-orange fill with `--on-accent`, secondary surface with strong border, ghost transparent, danger crimson fill. Disabled opacity 0.55; loading shows a spinner and disables. Links styled as buttons share the same classes. |
| Icon button | 32×32 px, radius 7 px, transparent 1 px border; hover tint; danger hover crimson tint; used for move up/down, copy, clear, and dialog close. Always has `aria-label` and `title`. |
| Field | Label 12.5 px semibold `--text-2` (uppercase only for compact metadata fields); input/select/textarea min-height 38 px, radius 8 px, 1 px `--border-strong`, background `--surface`; focus accent border + 3 px soft ring; error border crimson + 13 px message below; hint 12.5 px `--text-3`; invalid sets `aria-invalid` and `aria-describedby`. Mono style for key, JSON, attribute, and value fields. |
| Toggle | 44×24 px target with 18 px knob; off neutral, on signal-orange; `role="switch"`, `aria-checked`, visible text label and state word (On/Off) beside it. Used for defaultValue and Match everyone. |
| Exposure band | Signature control. Native `<input type="range" min="0" max="100" step="1">` skinned as a 12 px track with 0/25/50/75/100 tick marks and accent fill up to the value; linked numeric percentage input (72 px wide, 0–100) to its right; both share a label and helper text. Arrow keys move 1, Page Up/Down move 10, Home/End jump to 0/100. Read-only version in tables is a 6 px accent-on-neutral meter with the percentage written beside it and `aria-hidden` on the meter. |
| Rule block | A hairline-separated block inside the Targeting rules panel, not a nested card. Left: 30 px position tile showing priority (1, 2, …). Main: condition rows or a "Matches everyone" line. Right: Move up, Move down, and Remove icon buttons; disabled controls at list ends. Reordering announces the new position through a polite live region. |
| Condition row | Four-column grid on desktop: Attribute text input, Operator select, Values editor, Remove icon button; stacks to two rows on mobile. Values editor is a single mono input for equals/not_equals and a token input with removable value chips plus an "Add value" field for in/not_in. Helper text states that all conditions must match. |
| Panel | Surface panel, 1 px border, 12 px radius, no shadow. Header with 15 px title, optional description, and optional action; body padding 18–20 px. Flush variant for tables and rule lists. |
| Table | 14 px rows on `--surface`, 12 px uppercase column headers on `--surface-2`, 12–14 px cell padding, 1 px row dividers, hover tint, last row without a divider. Table is a labelled, keyboard-focusable horizontally scrollable region on narrow screens. Numeric columns right-aligned? No: rollout meter and percentages align left with the flag name; counts and percentages use tabular numerals. |
| Badge | Pill with 12 px semibold text, tinted background, 1 px border, 6 px dot, and a text label. Used for Active/Archived, On/Off, and reason codes. State is never color alone. |
| Mono chip | Compact flag key or UUID display in IBM Plex Mono 12.5–13 px, optional copy icon button. Full value in `title`; no truncation for keys up to 64 characters when space allows. |
| Callout | Tinted row with a leading icon, 1 px border, title, and optional action: success (emerald), info (neutral), caution (amber). Used for saved state, archive results, and evaluation notes. No toasts. |
| Error banner | Full-border crimson-tinted panel with warning icon, bold title, message line including backend `details.issues`, and an optional Retry or recovery action; `role="alert"`. |
| Empty state | Centered icon tile, 16 px title, one teaching sentence, and one optional primary action. No illustrations or fake sample rows. |
| Skeleton | Neutral shimmer blocks (1.4 s) sized to the table rows, panels, or form being loaded; no centered spinner inside content areas. |
| Dialog | Native `<dialog>` with backdrop, Escape and backdrop-click close, max width 480 px, 16 px radius, shadow, title + close icon, description, body, and right-aligned actions. Reserved for the archive confirmation. |
| Copy button | Ghost small button with copy/check icon; icon-only 24 px version in tables and chips. Clipboard failure triggers an error message and never claims "Copied". Announces success through `aria-live`. |
| Pagination | Row under tables: "Showing X–Y of Z" on the left, Previous/Next buttons on the right, disabled at ends; hidden when total is 0. |
| JSON block | Mono 13 px / 1.55 scrollable `<pre>` on `--surface-2` with a copy control. Used for raw evaluation responses and audit changes; long content scrolls, never breaks the page width. |
| Segmented filter | Row of pill buttons such as Active / Archived / All or action filters with `aria-pressed`; selected uses accent-soft fill with accent text and border; changing filter resets pagination. |

---

## 6. Screen specifications

### 6.1 Connect (`/connect`)

- Standalone canvas-centered card, max 460 px, surface, 18 px radius, shadow; brand tile + "Feature Flag Console" at the top.
- Title "Connect to your workspace"; explanation says a Management API key (`ffm_...`) is required and points to `npm run provision` in `Backend/` for the first key.
- Password-style input with key icon, show/hide eye action, placeholder `ffm_...`, no autocomplete, autoFocus; hint says the key stays in this tab's session and is sent as `Authorization: Bearer`.
- Optional note below the form: "Testing flags in Playground needs an Evaluation API key (`ffe_...`); you can add it there later."
- Full-width primary "Connect" button with "Checking key…" loading state; validates by calling `GET /api/v1/flags?limit=1`.
- Errors in an ErrorBanner above the form: 401 → "That Management API key was not accepted. Check the key and try again."; 403 → "That key can evaluate flags, but it cannot manage them. Use a Management API key."; network/other → the API or network message.
- Footer shows the current API target and a note about the Vite `/api` proxy or `VITE_API_BASE_URL`.
- If already connected, redirects to the originally requested route or `/flags`.

### 6.2 Flags (`/flags`)

- Default home screen. Header: "Flags" h1, one-line description ("Shape who is eligible, control exposure, and keep a safe fallback."), primary "New flag" button.
- A segmented filter sits above the register: Active (default), Archived, All; stored in `?status=` and resetting pagination on change.
- "New flag" toggles an inline panel above the table. Fields: Key (required, mono, hint: lowercase letters, numbers, hyphens, underscores; cannot be changed later), Name (optional), Description (optional), Default value toggle with helper "Returned only when this flag cannot be evaluated." Actions: Create flag (primary, loading) and Cancel. Server validation issues map to fields with a banner fallback. On success, navigate to `/flags/:id` with a success callout explaining that the flag starts with 0% rollout and no rules, so nobody is eligible until a rule is added.
- Register table columns: Flag (name link + mono key chip with copy), Rules (e.g., "2 rules" or "Catch-all"), Exposure (compact exposure meter + percentage), Fallback default (On/Off badge), Updated (relative time, full datetime in `title`). Archived rows show an Archived badge next to the name and remain linkable. There are no row action menus in v1 of the dashboard.
- Loading uses skeleton rows; errors use a banner with Retry.
- Empty states: Active empty shows "No active flags yet" with a teaching sentence and "Create your first flag" primary action that opens the inline panel; Archived empty shows "No archived flags"; All empty matches Active.
- Pagination 20 per page with `keepPreviousData` while changing pages; archive is performed from the flag detail page, so the list never steps back a page on its own.

### 6.3 Flag detail (`/flags/:id`)

- Back link "All flags"; header shows the flag name (or key when unnamed), mono key chip with copy, and an Active/Archived badge. If the form has unsaved changes, an "Unsaved changes" caution badge appears beside the title. Header actions: Save changes (primary; disabled unless dirty, loading "Saving…"), Discard (secondary, visible only when dirty), and Archive (danger ghost, active flags only).
- Archived state: an information callout states "Archived on {date}. Evaluations return Off with reason FLAG_ARCHIVED. This flag is read-only." All fields and action buttons are disabled/removed except back and evaluation preview. There is no restore action.
- The page is a two-column grid on wide desktop: main configuration on the left (wider), preview and recent changes on the right. It stacks to one column below 1100 px.
- Left column panels:
  1. **Flag details** — Name and Description fields; key shown as read-only mono with the note "Flag keys are permanent because applications evaluate by key."
  2. **Evaluation fallback** — Default value toggle (On/Off) with the exact helper "Used only when this flag cannot be evaluated. If no rule matches, the flag is Off." This distinction is repeated in the preview explanation.
  3. **Exposure** — The signature exposure band and linked numeric percentage field, plus the helper "Share of rule-eligible users who receive the feature. The same user always gets the same result for this flag." At 0% and 100%, short extreme labels read "No eligible user is On" and "Every eligible user is On".
  4. **Targeting rules** — An intro strip: "Rules run top to bottom. The first matching rule makes a user eligible. All conditions in a rule must match. If no rule matches, the flag is Off." Then ordered rule blocks. Each rule has a Match everyone toggle; when off, condition rows are shown with Add condition (disabled at 20) and Remove condition controls. Add rule appends a catch-all rule at the bottom (disabled at 50 rules) and focuses its toggle. Remove rule asks for confirmation only when the rule has conditions? No: rule removal is part of the unsaved draft and is restored by Discard, so it removes immediately from the draft without a separate dialog. Empty-states inside this panel: "No rules yet. Add a rule to make users eligible; otherwise this flag is always Off."
- Editing model: all configuration edits are local draft changes. Save sends one `PATCH /api/v1/flags/:id` with changed fields and the whole ordered rules array; new rules have no id, existing rules keep their ids. On success, the form clears dirty state, queries invalidate, and a success callout says "Saved. Evaluations use the new configuration immediately." Discard restores the last saved server state. Leaving with unsaved changes asks for confirmation (native browser prompt via a router blocker). Preview is disabled while dirty with the hint "Save changes before testing the new configuration."
- Right column:
  - **Test this flag** (evaluation preview). Without an evaluation key, shows a compact setup state: explanation that previews call `POST /api/v1/evaluate` and need an Evaluation API key, a password-style `ffe_...` input, Save key button, and hint that the key stays in this tab's session. With a key, shows a Context JSON textarea (mono, placeholder `{"userId":"user-1042","plan":"pro","country":"DE"}`, "Use sample" link), Run evaluation button (secondary, loading "Evaluating…"), and the latest result. The result card shows a large On/Off verdict, a reason badge (RULE_MATCH, ROLLOUT_EXCLUDED, NO_RULE_MATCH, DEFAULT, FLAG_NOT_FOUND, FLAG_ARCHIVED), a one-line explanation, and the raw JSON response in a collapsible JSON block. A 401/403 from the evaluation call clears only the stored evaluation key and explains how to replace it.
  - **Recent changes** — Last 5 audit entries for this flag (action badge, relative time, actor key name or short id, short summary), with a "View full audit log" link to `/audit-log?flag_id=<id>`. Empty state: "No changes recorded yet."
- Archive action opens the native confirmation dialog: title "Archive {flag name}?"; body explains that the flag stops serving decisions immediately, evaluations return Off with FLAG_ARCHIVED, the flag and audit history remain readable, and it cannot be restored in v1. Cancel and Archive flag (danger, loading) actions. On success, navigate to `/flags?status=archived` with a success callout "Flag archived."
- Missing or invalid id renders a not-found panel: "Flag not found" with a link back to `/flags`; API errors show a banner with Retry.

### 6.4 Playground (`/playground`)

- Header: "Playground" h1 and description "Test any active flag against a context using your Evaluation API Key."
- Evaluation key setup panel: if no key is stored, an explanation that Management API keys cannot call the Evaluation API, a password-style `ffe_...` input with show/hide, "Save evaluation key" primary button, and hint that the key is kept in this tab's session. If a key is stored, a compact connected row says "Evaluation key connected" with a "Replace key" ghost action that reveals the input again; stored keys are never displayed.
- Evaluation form panel: Flag select (active flags, showing name and key; the list loads every active flag, paging through results when there are more than 100), Context textarea (mono, placeholder with `userId`, plan, country; "Use sample" link), and an Evaluate primary button with "Evaluating…" state. Client-side validation blocks obviously invalid JSON or a missing userId before calling the API; server validation issues appear inline and in an error banner.
- Result panel: same verdict card as flag preview, plus meta rows for Flag (name + key), Reason (badge), HTTP status, and a raw JSON block. Explanations: RULE_MATCH → "A targeting rule matched and this user fell inside the rollout percentage."; ROLLOUT_EXCLUDED → "A targeting rule matched, but this user's bucket is outside the rollout percentage."; NO_RULE_MATCH → "No targeting rule matched, so the flag is Off. The fallback default is not used here."; DEFAULT → "The flag could not be evaluated, so its fallback default was returned."; FLAG_NOT_FOUND → "No active flag exists for that key, so the decision is Off."; FLAG_ARCHIVED → "That flag is archived, so the decision is Off."
- Recent runs: below the result or in a right column on wide screens, the last 5 evaluations from this tab session with time, flag key, userId, and verdict badge; "Clear history" ghost action. History is local component state, not persisted, and is never sent anywhere except the evaluation call itself.
- No result yet: a calm empty state with a teaching sentence and a "Use sample" action, not a fake decision. Errors preserve the form values for retry.

### 6.5 Audit log (`/audit-log`)

- Header: "Audit log" h1, description "An append-only record of flag changes and the Management API key that made them.", and a secondary Refresh button with loading state.
- Filters above the table: Flag select (All flags plus every flag, including archived; loads all flags by paging when needed) and Action select (All actions, Created, Updated, Archived). Filters map to `flag_id` and `action` query parameters and URL state, and reset pagination when changed. A "Clear filters" link appears when any filter is active.
- Table columns: Time (relative with full datetime in `title`), Flag (name/key link to `/flags/:id`; archived flags keep their Archived badge), Action (Created green, Updated neutral/amber, Archived warm grey), Actor (key name, or "Management key" + short id when unnamed), Summary (human-readable changed-field summary), and an expand toggle. On narrow screens the table scrolls horizontally inside its wrap.
- Expanded row: changes rendered as a readable before/after table for changed fields (`from` → `to`; rules show rule count and changed condition summary) plus a JSON block with the full `changes` object. Expansion is keyboard-operable with `aria-expanded`; only one row needs to be open at a time (multiple allowed).
- Pagination 20 per page. Empty states: no entries overall → "No flag changes yet" with explanation that created, updated, and archived flags appear here; filtered empty → "No audit entries match these filters" with "Clear filters."
- No edit, delete, or export controls exist. Error banner with Retry on failure.

### 6.6 Not found

- Panel with empty-state icon, "This route does not exist", and a button back to `/flags`. Unknown flag or missing flag id uses a separate "Flag not found" panel with a back link. Both stay inside the authenticated shell.

---

## 7. States and feedback rules

- Every data surface has loading (skeleton), empty (teaching sentence + action), error (banner + Retry), and real-content states.
- Every interactive control has default, hover, focus-visible, active, and disabled states; async buttons add loading and disable while pending.
- Errors name the problem and recovery in product language. Backend `error.message` is surfaced; `details.issues` maps to matching fields (`key`, `name`, `description`, `rolloutPercentage`, `rules`, `context`, `flagKey`) and is appended to the banner when unmapped.
- Success feedback is inline, not transitory: save callouts, archive callout, evaluation verdict, or key-connected status. There are no toast notifications.
- API keys are rendered only inside password-style inputs while being entered; saved keys are never displayed again. Evaluation keys and management keys live only in `sessionStorage` for the tab.
- The fallback default and no-rule-match behavior are explained wherever confusion is likely: the fallback field hint, the rules intro strip, and the NO_RULE_MATCH explanation in previews.
- Unsaved form changes are explicit (badge, Save/Discard actions, leave confirmation); preview is disabled while the draft is dirty, and archive is blocked while dirty until the user saves or discards.
- Exhausted/empty lists keep filters visible so users can widen the view without guessing why nothing is shown.

---

## 8. Accessibility

- WCAG 2.2 AA target: body text and placeholders ≥ 4.5:1, large text and graphical controls ≥ 3:1; palette contrast verified for canvas, surface, sidebar, accent, and status pairs.
- Semantic landmarks (`aside`, `nav`, `main`), skip link, one `h1` per page, labelled form controls, `aria-describedby` for hints and errors, `aria-invalid` on invalid fields.
- Native `<dialog>` for archive confirmation with `aria-labelledby`, Escape/backdrop close, focus moved into the dialog, and focus returned to the trigger; `role="alert"` for error banners; polite `aria-live` for copy confirmations and rule reorder announcements.
- Exposure band: native range input with a visible label, `aria-valuetext` in percent, linked numeric input, full keyboard control, and no pointer-only drag gestures. Table meters are decorative (`aria-hidden`) because their percentage is adjacent text.
- Rule ordering uses explicit Move up/Move down buttons with labels such as "Move rule 2 up"; after a move, an `aria-live` message announces the new position. Every condition's remove button names its rule and condition.
- Status is never conveyed by color alone: On/Off, Active/Archived, and reason codes always include a text label and, where used, a dot.
- Tables are wrapped in focusable, labelled scroll regions when they overflow horizontally; pagination is keyboard-reachable with visible focus.
- JSON textareas and blocks are labelled, monospace, keyboard-scrollable, and do not trap focus. Links inside tables remain reachable in DOM order.
- Validation errors are associated with their fields and summarized in the banner; focus moves to the first invalid field on failed submission when the banner is not the only location.
- Motion is disabled or reduced under `prefers-reduced-motion: reduce`, including spinner animation (slowed/stopped), transitions, and dialog entrance. Color is not the only way to distinguish Active vs Archived, verdicts, or reasons.

---

## 9. Technical decisions resolved in F0 (draft)

| Topic | Resolution |
|-------|------------|
| Stack | React 19 + TypeScript 7 + Vite 8, React Router 7, TanStack Query 5, lucide-react icons, hand-written CSS custom properties; IBM Plex Sans + IBM Plex Mono self-hosted woff2; Vitest 5 + Testing Library. Versions to be pinned in `Frontend/package.json`. |
| API coverage | Seven backend routes used: flags (`POST`, `GET`, `GET :id`, `PATCH :id`, `DELETE :id`), audit (`GET /api/v1/audit-logs`), and evaluation (`POST /api/v1/evaluate`). API key routes are excluded from the dashboard. |
| API base | Relative `/api` by default; Vite dev proxy target `http://localhost:3000` (overridable with `VITE_API_PROXY_TARGET`). Optional absolute `VITE_API_BASE_URL` only if the backend permits CORS; no CORS changes in v1. |
| Key storage | `sessionStorage` keys `ffc.dashboard.managementKey` (`ffm_...`) and `ffc.dashboard.evaluationKey` (`ffe_...`). Stored keys are never rendered in plaintext again. |
| 401/403 handling | A 401 on a management route clears the management key, clears evaluation-dependent state and the query cache, and returns to `/connect`. A 403 on a management route shows the wrong-key-type error. A 401/403 on an evaluation call clears only the evaluation key and shows an inline recovery state; the management session stays. |
| Connect validation | `GET /api/v1/flags?limit=1`; 401 means invalid key, 403 means an evaluation key was entered. |
| Error parsing | Envelope `{ error: { code, message, details } }`; `details.issues` extracted to field issues; network failures become an `ApiError` with code `network_error`; 409 codes map to archive/last-key messages. |
| Fetching and refresh | TanStack Query with invalidation after mutations; no polling. Default refetch on window focus for flags, flag detail, and audit log so changes made elsewhere appear without a live connection. `keepPreviousData` only while changing pages. |
| Dialogs | Native `<dialog>` only for archive confirmation. New flag, rule editing, context entry, evaluation key entry, and delete/discard confirmations for drafts use inline panels/rows or native browser prompts for unsaved navigation. |
| Flag editor | Local draft state; one `PATCH` on save with changed fields and full ordered `rules` array. Existing rule ids preserved; new rules get ids from the server. Preview disabled while dirty. Discard restores server state. |
| Evaluation preview / Playground | Both call `POST /api/v1/evaluate` directly with the separately stored Evaluation API key. Explanations map the six backend reason codes to product copy; raw response available in a JSON block. Playground history is local component state only. |
| Pagination | Backend offset pagination, 20 per page; flags ordered `updatedAt DESC, id DESC`; audit entries ordered `createdAt DESC, id DESC`. Filters live in URL query parameters and reset offset. |
| Styling approach | Single hand-written stylesheet with CSS custom properties; no Tailwind or UI kit; self-hosted IBM Plex Sans and IBM Plex Mono woff2 faces with system fallbacks. No remote font dependency at runtime. |
| API key admin | Excluded from v2; key issuance and revocation stay in the Management API/Postman/CLI. The dashboard only consumes a Management key and an optional Evaluation key. |
| Archived flags | Visible only through the Archived/All filter; flag detail read-only; no restore UI; evaluation preview still allowed to demonstrate FLAG_ARCHIVED. |
| IDs and links | Flag UUIDs in routes (`/flags/:id`); flag keys and UUIDs shown as mono chips with copy; audit filters link to flag detail; `/` redirects to `/flags`. |
| Data honesty | The dashboard shows only real API responses. No fabricated flags, evaluation decisions, counts, trends, or audit entries; placeholders are labeled as sample context only. |

---

## 10. F0 review checklist

- [ ] Direction ("Release Switchboard", spruce sidebar + exposure bands + dense registers, calm exact release control) matches intent.
- [ ] Palette, typography, spacing, component vocabulary, and signature exposure band are approved.
- [ ] Screen behaviours, rule editor interaction, evaluation-key handling, and archive flow are approved.
- [ ] Technical decisions in §9 are approved.
- [ ] The v1 API contract referenced by the dashboard (routes, field names, reason codes, limits, audit shape) is approved before backend implementation.
- [ ] No additional design references or anti-references were added; owner approves this F0 as written before F1 starts.

---

## 11. Frontend local setup, verification, and limitations

- Status: v2 is not built in v1. This section records the intended setup and acceptance steps for when F1 starts; commands and files do not exist yet.
- Prerequisites: Node.js 24 (`>=24 <25`), npm, and Docker Compose for the full local stack. Follow the repository-root README quick start to start PostgreSQL and Redis, configure the backend, run migrations, and provision a Management API key with `npm run provision`.
- Creating an Evaluation API key for Playground and previews: use the Management API (for example, through the Postman collection) with the Management API key; the plaintext `ffe_...` key is shown once.
- From `Frontend/`, planned commands: `npm ci` and `npm run dev`. Vite will serve the dashboard at `http://localhost:5173` and proxy `/api` to `http://localhost:3000` by default. Set `VITE_API_PROXY_TARGET` only when the local backend is elsewhere.
- `VITE_API_BASE_URL` is optional and defaults to relative `/api`. Use an absolute API origin only when the backend explicitly permits the dashboard origin with CORS; the v1 backend sends no CORS headers. For deployment, serve the dashboard and proxy `/api` same-origin rather than relying on Vite's development proxy in production.
- Planned frontend checks: `npm test` (Vitest), `npm run typecheck` (TypeScript), and `npm run build` (typecheck plus production bundle).
- Connection is by pasting an existing Management API key (`ffm_...`) and, separately for evaluation, an Evaluation API key (`ffe_...`); both stay in the current tab's `sessionStorage`. There is no registration, password login, logout/session service, user administration, project/environment switcher, archived-flag restore, or API key management UI.
- The frontend makes no backend CORS or route changes. Real flag edits, cache updates, and evaluation previews require the API, PostgreSQL, Redis, and valid keys; mocked UI tests do not substitute for that end-to-end check.
