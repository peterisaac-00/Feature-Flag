# Feature Flag System

## Glossary

    Flag             -- A named switch that controls whether a feature is enabled, together with its targeting rules, rollout settings, and defaultValue
    Context          -- The attributes of a user or request used to evaluate a flag, such as user ID, plan, or country
    Targeting Rule   -- A condition on the context that decides whether a user is eligible for a feature
    Rollout          -- The percentage of eligible users who receive an enabled flag, from 0% to 100%
    Bucketing        -- Deterministic assignment of a user to a rollout bucket, so the same user always gets the same decision
    Evaluation       -- The decision returned for one flag and one context: enabled or disabled, plus the reason for that decision
    defaultValue     -- The fallback value stored on every flag and returned when that flag cannot be evaluated
    API Key          -- A revocable credential used to authenticate a caller; Management API Keys manage flags and keys, while Evaluation API Keys can only evaluate flags

## The idea behind the Feature Flag project

It's a backend service that lets an application enable or disable a feature for a specific user without redeploying. For example, an online store wants to test a new checkout page with 10% of its users. Before showing the page, the store asks the Feature Flag service whether the feature is on for that user. The service acts as the decision point: it applies the flag's targeting rules and rollout percentage, then returns a simple yes or no. Every flag stores a `defaultValue`, so when an existing flag cannot be evaluated, the caller receives that flag's safe fallback instead of an error. Operators can change the flag at any time, and the new behavior takes effect immediately.

## Things to include in the project

## 1 : "Flag Management API" -- The address where flags (including each flag's `defaultValue`), targeting rules, and rollouts are created, updated, and archived, and where API keys are issued and revoked (for example, `/api/v1/flags`); it is the source of truth for every flag and requires a Management API Key
## 2 : "Targeting Engine"    -- Evaluates a flag's rules against the context in priority order; the first matching rule makes the user eligible, and if no rule matches, the user is not eligible
## 3 : "Percentage Rollout"  -- Uses deterministic hashing of the flag key and a stable user ID to place each eligible user in a bucket, so rollouts stay stable and can be increased gradually without reshuffling users
## 4 : "Evaluation API"      -- The low-latency endpoint applications call at runtime (`POST /api/v1/evaluate`) with an Evaluation API Key, a flag key, and a context; it returns the final decision and the reason for it, or the flag's `defaultValue` when the flag cannot be evaluated
## 5 : "Flag Cache"          -- Holds flag configuration in memory so evaluations stay fast and do not hit the database on every request; changes made through the Management API are broadcast as cache updates over Redis Pub/Sub, and after a Pub/Sub reconnection each instance reloads the full flag settings from PostgreSQL
## 6 : "Audit Log"           -- An append-only history of flag changes that records who changed what and when, so every rollout decision can be traced

Access is split between two revocable key types: Management API Keys can change flags and manage keys, while Evaluation API Keys can only call the Evaluation API. Both are stored only as hashes, and revoking a key prevents any further use.

Version 1 is backend-only. The dashboard is deferred to v2, and no other features will be added for now.
