# Feature Flag System — Architecture

This document records the languages, tools, database design, API routes, evaluation policy, security, and testing approach for the Feature Flag System. Version 1 is backend-only, so the frontend section describes the intended v2 stack rather than something built now. Where it makes sense, the choices match the Webhook Delivery System toolchain so both projects share one language, runtime, and style of tooling.

## 1 : Languages used

    Frontend "React"
        Deferred to v2. v1 is backend-only because the core value of the project is the flag evaluation engine, not a dashboard
        Planned v2 stack: React 19 + TypeScript 7 + Vite 8, TanStack Query 5, React Router 7, lucide-react, hand-written CSS tokens, Vitest 5 + Testing Library

    Backend "Node.js"
        Chose Node.js 24 LTS with TypeScript 7 because of its non-blocking I/O, which is ideal for a read-heavy, low-latency evaluation API, because the V8 engine uses JIT (Just-In-Time) compilation, and because it has the largest community and software library ecosystem in the world; it is also the same runtime and compiler family as the Webhook Delivery System
        Express 5 provides a small REST/JSON API surface with routing, middleware, and error handling; Zod 4 validates every request; Pino + pino-http provide structured logging
        Rollout bucketing uses Node's built-in crypto module (SHA-256), so no external hashing library is needed

    Database "PostgreSQL"
        Chose PostgreSQL 16 because of its reliable ACID transactions, which are very important for writing a flag change and its audit entry atomically, and because the data is relational (a flag has rules, a rule has conditions, an audit entry points to a flag and an actor) and benefits from foreign keys, constraints, indexes, and repeatable migrations through Prisma 7

    Cache "Redis"
        Chose Redis 7 with ioredis because evaluations are read-heavy and flag configuration must be served from memory instead of querying PostgreSQL on every request
        Redis provides both the shared compiled flag cache and the Pub/Sub channel that broadcasts cache updates to every API instance
        PostgreSQL always remains the source of truth; a cache miss or cache restart must never change an evaluation result
        After a Pub/Sub reconnection, each instance reloads the full flag settings from PostgreSQL before relying on the cache again
        No message queue or worker library is used; Redis is only the cache and Pub/Sub cache-update channel

## 2 : The tools we use in this project

    docker
    postman
    redis
    prisma
    k6

### Locked backend stack and scripts (M0.3)

    Backend versions (pinned in Backend/package.json and Backend/package-lock.json)
        Node.js 24 LTS (engines.node >=24 <25), npm 11, TypeScript 7.1.2 strict (Backend/tsconfig.json, Backend/tsconfig.build.json)
        express 5.3.0, zod 4.6.7, ioredis 6.2.0, pino 10.4.0, pino-http 11.0.0
        prisma 7.10.1, @prisma/client 7.10.1, @prisma/adapter-pg 7.10.1
        vitest 5.1.2, supertest 7.3.2, @types/node 24.19.5, @types/express 5.0.6, @types/supertest 7.2.1
        PostgreSQL 16, Redis 7, k6 v2.4.0, Docker Compose v5.3.1

    Backend scripts (run from Backend/)
        npm run dev       -> node --watch --env-file-if-exists=.env src/server.ts
        npm run start     -> node --env-file-if-exists=.env dist/server.js
        npm run build     -> tsc -p tsconfig.build.json
        npm test          -> vitest run
        npm run migrate   -> prisma migrate deploy
        npm run provision -> node --env-file-if-exists=.env src/cli/provision.ts
        npm run demo      -> node --env-file-if-exists=.env src/cli/m2-demo.ts (M2 decision-matrix demo)

## 3 : Database Design

    Flags
        Stores each flag: a unique id, a unique key, an optional name, an optional description, a required boolean defaultValue, an integer rolloutPercentage from 0 to 100, an ordered rules list, createdAt, updatedAt, and archivedAt
        The key is immutable after creation, is unique across active and archived flags, and is never reused
        DELETE archives a flag by setting archivedAt; there is no hard delete and no restore route in v1
        Every effective create, update, and archive writes one audit entry in the same transaction as the flag change

    Targeting Rules
        Stores the ordered targeting rules that belong to a flag; at most 50 rules per flag
        Order is the priority; the first matching rule makes the user eligible and stops rule evaluation
        Each rule stores a server-generated id and 0 to 20 conditions; a rule with 0 conditions is a catch-all that matches every valid context

    Rule Conditions
        Stores the conditions of one rule, combined with AND; every condition must match for the rule to match
        Each condition stores attribute, operator, and values
        Supported operators are equals, not_equals, in, and not_in; equals and not_equals take exactly one value, in and not_in take 1 to 50 values
        Values are strings; comparisons are exact and case-sensitive
        A missing context attribute makes its condition false for every operator, including not_equals and not_in

    API Keys
        Stores revocable Management and Evaluation API keys: the key metadata (type, optional name, revocation state, and revokedAt) and the key hash
        Only a SHA-256 hash of each key is stored; the plaintext key is shown once at creation or provisioning and is never recoverable from the database
        Management API keys use the format ffm_<base64url(32 random bytes)>; Evaluation API keys use ffe_<base64url(32 random bytes)>
        Revoked keys remain in key metadata and are rejected on every later request

    Audit Logs
        Append-only history of flag changes; no update or delete route exists
        Each entry stores id, flagId, flagKey, actorApiKeyId, actorName, action, changes, and createdAt
        action is created, updated, or archived; changes maps each changed field to a from and to pair, including ordered rules
        The actor is the Management API key that performed the change; its id and name are stored even if the key is later revoked
        API keys, key hashes, evaluation contexts, and decisions are never written to the audit log

    Rollout Buckets
        Not stored in the database; computed deterministically on each evaluation from the flag key and context userId

## 4 : Database Relationships

    Flags -> Targeting Rules
        One flag can have multiple targeting rules, ordered by priority and at most 50 per flag

    Targeting Rules -> Rule Conditions
        One rule can have multiple conditions, combined with AND and at most 20 per rule; zero conditions means catch-all

    Flags -> Audit Logs
        One flag can have multiple audit entries, including after it is archived

    API Keys -> Audit Logs
        One Management API key can be the actor on multiple audit entries; the actor id and name stay recorded after the key is revoked

## 5 : API Routes

    Authentication
        Management API keys (ffm_...) and Evaluation API keys (ffe_...) authenticate every protected route as Authorization: Bearer <key>
        Management API keys authorize flag management, API key management, and audit log reads, but cannot call POST /api/v1/evaluate
        Evaluation API keys authorize only POST /api/v1/evaluate and cannot read or change flags, read the audit log, or manage API keys
        Missing, malformed, unknown, or revoked keys return 401; a valid key used on the wrong route group returns 403 forbidden_key_type
        Keys are shown once, stored only as SHA-256 hashes, and revoked keys are rejected on every later request
        Revoking the last active Management API key is rejected with 409 last_management_key
        Registration, login, and logout are not part of v1; the first Management API key is provisioned out of band with the provisioning CLI (npm run provision)

    Evaluation API
        POST /api/v1/evaluate

    Flag Management
        POST /api/v1/flags
        GET /api/v1/flags
        GET /api/v1/flags/:id
        PATCH /api/v1/flags/:id
        DELETE /api/v1/flags/:id

    Audit Logs
        GET /api/v1/audit-logs

    API Keys Management
        POST /api/v1/api-keys
        GET /api/v1/api-keys
        POST /api/v1/api-keys/:id/revoke
        Management API key only; POST must specify type (management or evaluation)

## 6 : Evaluation & Fallback Policy

    Evaluation Guarantee
        Every decision is derived from the latest committed flag configuration; evaluation is synchronous and never calls an outbound service
        Known flag, unknown flag, archived flag, and fallback decisions return HTTP 200 with flagKey, enabled, and reason
        Reason codes are RULE_MATCH, ROLLOUT_EXCLUDED, NO_RULE_MATCH, DEFAULT, FLAG_NOT_FOUND, and FLAG_ARCHIVED
        If a flag definition cannot be loaded at all, defaultValue is unknown and the API returns 503 service_unavailable

    Evaluation Execution
        Flag configuration is read from the in-memory compiled cache on the hot path; a local miss loads from Redis and then PostgreSQL
        After a flag change commits to PostgreSQL, the Management API refreshes its cache and publishes the cache update over Redis Pub/Sub; every connected instance applies it immediately
        A failed Pub/Sub publish does not roll back the committed flag change; subscribers reconcile with a full reload of flag settings from PostgreSQL after reconnection
        No background workers, queue jobs, or delayed retry schedules exist in v1; each evaluation runs once and returns immediately

    Rule and Rollout Policy
        Rules are evaluated in array order; all conditions in a rule must match; the first matching rule makes the user eligible
        If no rule matches, the flag is Off with reason NO_RULE_MATCH, regardless of defaultValue
        Only users made eligible by a matching rule are bucketed
        Bucket input is flagKey + ":" + userId; SHA-256 over the UTF-8 bytes, first 8 bytes as an unsigned big-endian integer mapped to 0–9999
        An eligible user is On when bucket < rolloutPercentage * 100; rolloutPercentage is an integer from 0 to 100
        The same flag key and userId always produce the same bucket; increasing rollout never removes a previously included user; changing rules, defaultValue, name, or description never changes a bucket

    Fallback Policy
        Every flag has a required boolean defaultValue
        If an active flag exists but its compiled configuration is invalid or evaluation throws an unexpected error, the decision is defaultValue with reason DEFAULT and HTTP 200
        Unknown flags return enabled false with FLAG_NOT_FOUND; archived flags return enabled false with FLAG_ARCHIVED
        defaultValue is not used for unknown, archived, or no-rule-match outcomes
        Fallback responses contain no error messages, stack traces, or context values

## 7 : Security

    API Keys
        Two key types: Management API keys (ffm_<base64url(32 random bytes)>) and Evaluation API keys (ffe_<base64url(32 random bytes)>)
        Keys are sent only in the Authorization: Bearer header, stored only as SHA-256 hashes, and shown in plaintext exactly once at creation or provisioning
        Keys are compared by hash lookup, and revoked state is checked on every request so a revoked key is rejected on every later request
        The first Management API key is created out of band by the operator-only provisioning CLI and never over HTTP
        The last active Management API key cannot be revoked; key rotation is issue-new-and-revoke-old, with no in-place rotation route in v1

    Authorization
        Management API keys authorize /api/v1/flags, /api/v1/api-keys, and /api/v1/audit-logs
        Evaluation API keys authorize only POST /api/v1/evaluate
        A valid key used on the wrong route group returns 403 forbidden_key_type; missing or invalid keys return 401 unauthorized
        An Evaluation API key can never read flag configuration, rules, audit entries, or key metadata
        A Management API key can never read plaintext API keys after creation

    Input and Data Safety
        Zod validates every request body and query parameter; Prisma parameterizes database access
        Rule values and context values are treated as data and never evaluated as code
        Flag keys, flagKey, attribute names, and values are length-limited and pattern-checked
        JSON responses never include stack traces or internal error details
        Evaluation context is a flat JSON object of strings with a required userId; nested objects, arrays, numbers, booleans, and null are rejected

    Secrets and Logging
        Plaintext API keys are never logged, cached, or stored
        Key hashes are never returned by API responses
        Pino redacts Authorization headers and any key, hash, or secret fields
        Request logs do not include evaluation context values by default
        Redis Pub/Sub messages carry compiled flag configuration only, never API keys or user context values

    Audit Integrity
        The audit log is append-only with no update or delete routes
        Each flag change and its audit entry commit in one PostgreSQL transaction and roll back together
        The actor is the Management API key id and name, so changes stay attributable after a key is revoked
        Audit entries never store API keys, key hashes, evaluation contexts, or decisions

    Transport and Deployment
        Production deployments must terminate TLS and expose the API only over HTTPS; local development may use HTTP on localhost
        PostgreSQL, Redis, and the backend process are private services and are not exposed publicly
        Redis Pub/Sub is an internal cache-update channel and is not a public API
        Rate limiting is not implemented in v1 and remains an open question
        v1 has no frontend, browser session, cookie, or CORS surface

## 8 : Local Development & Testing

    Docker
        Used to run the project services in isolated containers

    Docker Compose
        Used to run PostgreSQL 16 and Redis 7 locally with pinned image versions, so development and tests use the same services as production

    Postman
        Used for manually testing API routes and HTTP requests through a small collection plus README examples

    Redis
        Used as the shared compiled flag cache and the Pub/Sub channel for broadcasting cache updates to every API instance, not as a job queue

    Prisma
        Used for the typed schema, client, and repeatable migrations against PostgreSQL

    k6
        Used for load testing the Evaluation API; records throughput, p95 and p99 latency, error rate, and environment details with no numeric pass/fail gate in v1

### Frontend dashboard (v2)

- The dashboard is React 19 + TypeScript 7 + Vite 8 in `Frontend/` (with TanStack Query 5, React Router 7, lucide-react, hand-written CSS tokens, and Vitest 5 + Testing Library); it calls the existing v1 API and does not add backend routes or state.
- Local development: start PostgreSQL 16 and Redis 7 with Docker Compose, run migrations and start the backend API on port 3000. In a separate terminal run `cd Frontend`, `npm ci`, and `npm run dev`; Vite listens on port 5173.
- The dev server proxies relative `/api` requests to `http://localhost:3000`. `VITE_API_PROXY_TARGET` overrides that development proxy target. `VITE_API_BASE_URL` optionally selects an absolute API origin; leave it empty for the proxy or same-origin deployment. The backend does not enable CORS, so a cross-origin production API URL will be blocked by browsers; use a same-origin reverse proxy.
- Run dashboard checks from `Frontend/`: `npm test`, `npm run typecheck`, and `npm run build` (the build includes typechecking).
- Connect with an already-provisioned Management API key (`ffm_...`); it is stored in the current browser tab's `sessionStorage`. Evaluation previews and the Playground need a separate Evaluation API key (`ffe_...`) stored in the tab's `sessionStorage`. Registration, login, API key administration, archived-flag restore, and CORS changes are not part of this dashboard.

## 9 : Testing Strategy

    Unit Testing
        Testing individual functions for rule evaluation, operator semantics, missing-attribute behavior, catch-all rules, and bucket determinism and distribution

    Integration Testing
        Testing communication between the backend, PostgreSQL, and Redis, including migrations, unique constraints, transactions, audit atomicity, Redis caching, Redis Pub/Sub cache updates, and Pub/Sub reconnect reloads; tests run against real PostgreSQL and Redis from Docker Compose rather than mocks

    API Testing
        Testing HTTP requests, responses, validation with Zod, pagination, error envelopes, and authentication and authorization by key type

    Fallback Testing
        Testing that an active flag that cannot be evaluated returns defaultValue with DEFAULT, that unknown flags return FLAG_NOT_FOUND, archived flags return FLAG_ARCHIVED, no rule match returns NO_RULE_MATCH, and an unloadable definition returns 503 service_unavailable

    Failure Testing
        Simulating Redis unavailability, Pub/Sub disconnects, PostgreSQL failures during writes, and cache misses to verify that committed changes survive publish failures and that flag changes and audit entries roll back together

    Security Testing
        Testing API key hashing, revocation, last-key protection, log redaction, wrong-key-type 403 responses, and rejection of malformed or missing keys

    Load Testing
        Testing Evaluation API performance under high request volumes with k6

    Frontend Testing
        Vitest and Testing Library cover components, API client behavior, validation, and rule editor helpers
        `npm run typecheck` and `npm run build` validate TypeScript and the production bundle
        Responsive/keyboard smoke checks supplement automated component tests
