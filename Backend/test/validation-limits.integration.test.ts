import type { PrismaClient } from "@prisma/client";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { generateApiKey, hashApiKey } from "../src/lib/api-keys.ts";
import { createLogger } from "../src/lib/logger.ts";
import { createMigratedTestDatabase, type MigratedTestDatabase } from "./helpers/test-database.ts";

interface ValidationIssue {
  readonly path: string;
  readonly message: string;
}

function expectValidationError(
  response: request.Response,
  label: string,
  expectedPath?: string,
  messageIncludes?: string,
): void {
  expect(response.body, label).toMatchObject({
    error: {
      code: "validation_error",
      message: "Request validation failed.",
    },
  });
  const issues = response.body.error.details.issues as ValidationIssue[];
  expect(issues.length, label).toBeGreaterThan(0);
  for (const issue of issues) {
    expect(typeof issue.path, label).toBe("string");
    expect(typeof issue.message, label).toBe("string");
    expect(issue.message.length, label).toBeGreaterThan(0);
  }
  if (expectedPath !== undefined) {
    expect(
      issues.some((issue) => issue.path === expectedPath),
      label,
    ).toBe(true);
  }
  if (messageIncludes !== undefined) {
    expect(
      issues.some((issue) => issue.message.includes(messageIncludes)),
      label,
    ).toBe(true);
  }
}

describe("M2.2 validation limits", () => {
  let database: MigratedTestDatabase;
  let prisma: PrismaClient;
  let managementKey: string;
  let evaluationKey: string;

  beforeAll(async () => {
    database = await createMigratedTestDatabase("ff_m22");
    prisma = database.prisma;
  }, 120_000);

  afterAll(async () => {
    if (database) {
      await database.drop();
    }
  }, 60_000);

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE TABLE "audit_logs", "rule_conditions", "targeting_rules", "api_keys", "flags"',
    );

    managementKey = generateApiKey("management");
    await prisma.apiKey.create({
      data: { type: "management", name: "Operations", keyHash: hashApiKey(managementKey) },
    });

    evaluationKey = generateApiKey("evaluation");
    await prisma.apiKey.create({
      data: { type: "evaluation", name: "Checkout Service", keyHash: hashApiKey(evaluationKey) },
    });
  });

  function app(): ReturnType<typeof createApp> {
    return createApp({ logger: createLogger("silent"), prisma });
  }

  function createFlag(
    target: ReturnType<typeof createApp>,
    payload: Record<string, unknown>,
  ): request.Test {
    return request(target)
      .post("/api/v1/flags")
      .set("Authorization", `Bearer ${managementKey}`)
      .send(payload);
  }

  it("accepts flag key boundary lengths and allowed characters", async () => {
    const target = app();
    const maxKey = "a".repeat(64);
    const validKeys = ["a", maxKey, "a_b-c9", "checkout_2-new"];

    for (const key of validKeys) {
      const response = await createFlag(target, { key, defaultValue: false }).expect(201);
      expect(response.body.key).toBe(key);
    }

    await expect(prisma.flag.count()).resolves.toBe(validKeys.length);
  });

  it("accepts rule, condition, and value boundaries", async () => {
    const target = app();
    const maxAttribute = "a".repeat(64);
    const underscoreAttribute = `_${"a".repeat(63)}`;
    const boundaryConditions = [
      { attribute: "a", operator: "equals", values: ["x"] },
      { attribute: "_", operator: "equals", values: ["v".repeat(256)] },
      { attribute: "A", operator: "not_equals", values: ["value"] },
      { attribute: "user_id", operator: "in", values: ["single"] },
      { attribute: maxAttribute, operator: "in", values: Array.from({ length: 50 }, (_, index) => `v${String(index)}`) },
      { attribute: underscoreAttribute, operator: "not_in", values: ["single"] },
      {
        attribute: "segment",
        operator: "not_in",
        values: Array.from({ length: 50 }, (_, index) => `value-${String(index)}`),
      },
      ...Array.from({ length: 13 }, (_, index) => ({
        attribute: `attr_${String(index)}`,
        operator: "equals",
        values: ["z".repeat(256)],
      })),
    ];
    expect(boundaryConditions).toHaveLength(20);

    const rules = [
      { conditions: boundaryConditions },
      ...Array.from({ length: 49 }, () => ({ conditions: [] })),
    ];
    expect(rules).toHaveLength(50);

    const response = await createFlag(target, {
      key: "boundary-rules",
      defaultValue: true,
      rolloutPercentage: 100,
      rules,
    }).expect(201);

    expect(response.body.rules).toHaveLength(50);
    expect(response.body.rules[0].conditions).toHaveLength(20);
    expect(response.body.rules[0].conditions[0]).toEqual({
      attribute: "a",
      operator: "equals",
      values: ["x"],
    });
    expect(response.body.rules[0].conditions[1].values[0]).toHaveLength(256);
    expect(response.body.rules[0].conditions[4].values).toHaveLength(50);
    expect(response.body.rules[1].conditions).toEqual([]);
    expect(response.body.rules[49].conditions).toEqual([]);

    const stored = await prisma.flag.findUniqueOrThrow({
      where: { id: response.body.id as string },
      include: {
        rules: {
          orderBy: { position: "asc" },
          include: { conditions: { orderBy: { position: "asc" } } },
        },
      },
    });
    expect(stored.rules).toHaveLength(50);
    expect(stored.rules[0]?.conditions).toHaveLength(20);
    expect(stored.rules[0]?.conditions.map((condition) => condition.position)).toEqual(
      Array.from({ length: 20 }, (_, index) => index),
    );
  });

  it("accepts metadata and rollout boundaries", async () => {
    const target = app();
    const maxName = "n".repeat(120);
    const maxDescription = "d".repeat(500);

    const response = await createFlag(target, {
      key: "metadata-boundaries",
      name: `  ${maxName}  `,
      description: maxDescription,
      defaultValue: false,
      rolloutPercentage: 100,
    }).expect(201);
    expect(response.body.name).toBe(maxName);
    expect(response.body.description).toBe(maxDescription);
    expect(response.body.rolloutPercentage).toBe(100);

    const zeroRollout = await createFlag(target, {
      key: "zero-rollout-boundary",
      name: null,
      description: null,
      defaultValue: true,
      rolloutPercentage: 0,
    }).expect(201);
    expect(zeroRollout.body.rolloutPercentage).toBe(0);
  });

  it("accepts evaluation body and context boundaries", async () => {
    const target = app();
    const minKey = "a";
    const maxKey = "a".repeat(64);

    await createFlag(target, {
      key: minKey,
      defaultValue: false,
      rolloutPercentage: 100,
      rules: [{ conditions: [] }],
    }).expect(201);
    await createFlag(target, {
      key: maxKey,
      defaultValue: false,
      rolloutPercentage: 100,
      rules: [{ conditions: [] }],
    }).expect(201);

    const maxContext: Record<string, string> = {
      userId: "u",
      ["a".repeat(64)]: "v".repeat(256),
      _: "x",
      A: "y",
    };
    for (let index = 0; index < 46; index += 1) {
      maxContext[`attr_${String(index)}`] = "v".repeat(256);
    }
    expect(Object.keys(maxContext)).toHaveLength(50);

    const minKeyResponse = await request(target)
      .post("/api/v1/evaluate")
      .set("Authorization", `Bearer ${evaluationKey}`)
      .send({ flagKey: minKey, context: maxContext })
      .expect(200);
    expect(minKeyResponse.body).toEqual({
      flagKey: minKey,
      enabled: true,
      reason: "RULE_MATCH",
    });

    const maxKeyResponse = await request(target)
      .post("/api/v1/evaluate")
      .set("Authorization", `Bearer ${evaluationKey}`)
      .send({ flagKey: maxKey, context: { userId: "u".repeat(128) } })
      .expect(200);
    expect(maxKeyResponse.body).toEqual({
      flagKey: maxKey,
      enabled: true,
      reason: "RULE_MATCH",
    });

    const freeFormKeyResponse = await request(target)
      .post("/api/v1/evaluate")
      .set("Authorization", `Bearer ${evaluationKey}`)
      .send({ flagKey: "Unknown Key!", context: { userId: "u" } })
      .expect(200);
    expect(freeFormKeyResponse.body).toEqual({
      flagKey: "Unknown Key!",
      enabled: false,
      reason: "FLAG_NOT_FOUND",
    });
  });

  it("rejects invalid flag create payloads for every limit", async () => {
    const target = app();
    const validCondition = { attribute: "plan", operator: "equals", values: ["pro"] };
    const ruleWith = (conditions: unknown[]) => ({ conditions });

    const cases: Array<{
      label: string;
      send: unknown;
      expectedPath?: string;
      messageIncludes?: string;
    }> = [
      { label: "missing key", send: { defaultValue: false }, expectedPath: "key" },
      { label: "non-string key", send: { key: 123, defaultValue: false }, expectedPath: "key" },
      { label: "empty key", send: { key: "", defaultValue: false }, expectedPath: "key" },
      { label: "65-character key", send: { key: "a".repeat(65), defaultValue: false }, expectedPath: "key" },
      { label: "uppercase key", send: { key: "New-Checkout", defaultValue: false }, expectedPath: "key" },
      { label: "key starting with digit", send: { key: "1flag", defaultValue: false }, expectedPath: "key" },
      { label: "key starting with underscore", send: { key: "_flag", defaultValue: false }, expectedPath: "key" },
      { label: "key with dot", send: { key: "new.checkout", defaultValue: false }, expectedPath: "key" },
      { label: "missing defaultValue", send: { key: "valid-key" }, expectedPath: "defaultValue" },
      { label: "non-boolean defaultValue", send: { key: "valid-key", defaultValue: "true" }, expectedPath: "defaultValue" },
      { label: "121-character name", send: { key: "valid-key", defaultValue: false, name: "n".repeat(121) }, expectedPath: "name" },
      { label: "non-string name", send: { key: "valid-key", defaultValue: false, name: 42 }, expectedPath: "name" },
      {
        label: "501-character description",
        send: { key: "valid-key", defaultValue: false, description: "d".repeat(501) },
        expectedPath: "description",
      },
      { label: "non-string description", send: { key: "valid-key", defaultValue: false, description: 42 }, expectedPath: "description" },
      { label: "negative rollout", send: { key: "valid-key", defaultValue: false, rolloutPercentage: -1 }, expectedPath: "rolloutPercentage" },
      { label: "rollout above 100", send: { key: "valid-key", defaultValue: false, rolloutPercentage: 101 }, expectedPath: "rolloutPercentage" },
      { label: "fractional rollout", send: { key: "valid-key", defaultValue: false, rolloutPercentage: 1.5 }, expectedPath: "rolloutPercentage" },
      { label: "string rollout", send: { key: "valid-key", defaultValue: false, rolloutPercentage: "50" }, expectedPath: "rolloutPercentage" },
      { label: "non-array rules", send: { key: "valid-key", defaultValue: false, rules: {} }, expectedPath: "rules" },
      {
        label: "51 rules",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: Array.from({ length: 51 }, () => ({ conditions: [] })),
        },
        expectedPath: "rules",
        messageIncludes: "50",
      },
      { label: "non-object rule", send: { key: "valid-key", defaultValue: false, rules: ["rule"] }, expectedPath: "rules.0" },
      { label: "rule missing conditions", send: { key: "valid-key", defaultValue: false, rules: [{}] }, expectedPath: "rules.0.conditions" },
      {
        label: "non-array conditions",
        send: { key: "valid-key", defaultValue: false, rules: [{ conditions: {} }] },
        expectedPath: "rules.0.conditions",
      },
      {
        label: "server-managed rule id",
        send: { key: "valid-key", defaultValue: false, rules: [{ id: "rule-id", conditions: [] }] },
        expectedPath: "rules.0",
        messageIncludes: "id",
      },
      {
        label: "unknown field in rule",
        send: { key: "valid-key", defaultValue: false, rules: [{ conditions: [], priority: 1 }] },
        expectedPath: "rules.0",
        messageIncludes: "priority",
      },
      {
        label: "21 conditions",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: [ruleWith(Array.from({ length: 21 }, () => validCondition))],
        },
        expectedPath: "rules.0.conditions",
        messageIncludes: "20",
      },
      {
        label: "non-object condition",
        send: { key: "valid-key", defaultValue: false, rules: [ruleWith(["condition"])] },
        expectedPath: "rules.0.conditions.0",
      },
      {
        label: "condition missing fields",
        send: { key: "valid-key", defaultValue: false, rules: [ruleWith([{}])] },
        expectedPath: "rules.0.conditions.0.attribute",
      },
      {
        label: "unknown field in condition",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: [ruleWith([{ ...validCondition, extra: true }])],
        },
        expectedPath: "rules.0.conditions.0",
        messageIncludes: "extra",
      },
      {
        label: "empty attribute name",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: [ruleWith([{ ...validCondition, attribute: "" }])],
        },
        expectedPath: "rules.0.conditions.0.attribute",
      },
      {
        label: "attribute starting with digit",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: [ruleWith([{ ...validCondition, attribute: "1plan" }])],
        },
        expectedPath: "rules.0.conditions.0.attribute",
      },
      {
        label: "attribute with hyphen",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: [ruleWith([{ ...validCondition, attribute: "user-plan" }])],
        },
        expectedPath: "rules.0.conditions.0.attribute",
      },
      {
        label: "65-character attribute name",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: [ruleWith([{ ...validCondition, attribute: "a".repeat(65) }])],
        },
        expectedPath: "rules.0.conditions.0.attribute",
      },
      {
        label: "invalid operator",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: [ruleWith([{ ...validCondition, operator: "contains" }])],
        },
        expectedPath: "rules.0.conditions.0.operator",
      },
      {
        label: "non-array values",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: [ruleWith([{ ...validCondition, values: "pro" }])],
        },
        expectedPath: "rules.0.conditions.0.values",
      },
      {
        label: "empty condition value",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: [ruleWith([{ ...validCondition, values: [""] }])],
        },
        expectedPath: "rules.0.conditions.0.values.0",
      },
      {
        label: "257-character condition value",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: [ruleWith([{ ...validCondition, values: ["v".repeat(257)] }])],
        },
        expectedPath: "rules.0.conditions.0.values.0",
        messageIncludes: "256",
      },
      {
        label: "non-string condition value",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: [ruleWith([{ ...validCondition, values: [42] }])],
        },
        expectedPath: "rules.0.conditions.0.values.0",
      },
      {
        label: "null condition value",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: [ruleWith([{ ...validCondition, values: [null] }])],
        },
        expectedPath: "rules.0.conditions.0.values.0",
      },
      {
        label: "object condition value",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: [ruleWith([{ ...validCondition, values: [{ value: "pro" }] }])],
        },
        expectedPath: "rules.0.conditions.0.values.0",
      },
      {
        label: "no values for equals",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: [ruleWith([{ ...validCondition, values: [] }])],
        },
        expectedPath: "rules.0.conditions.0.values",
        messageIncludes: "exactly one",
      },
      {
        label: "two values for equals",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: [ruleWith([{ ...validCondition, values: ["pro", "team"] }])],
        },
        expectedPath: "rules.0.conditions.0.values",
        messageIncludes: "exactly one",
      },
      {
        label: "no values for not_equals",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: [ruleWith([{ ...validCondition, operator: "not_equals", values: [] }])],
        },
        expectedPath: "rules.0.conditions.0.values",
        messageIncludes: "exactly one",
      },
      {
        label: "two values for not_equals",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: [ruleWith([{ ...validCondition, operator: "not_equals", values: ["a", "b"] }])],
        },
        expectedPath: "rules.0.conditions.0.values",
        messageIncludes: "exactly one",
      },
      {
        label: "no values for in",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: [ruleWith([{ ...validCondition, operator: "in", values: [] }])],
        },
        expectedPath: "rules.0.conditions.0.values",
        messageIncludes: "between 1 and 50",
      },
      {
        label: "51 values for in",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: [
            ruleWith([
              {
                ...validCondition,
                operator: "in",
                values: Array.from({ length: 51 }, (_, index) => `v${String(index)}`),
              },
            ]),
          ],
        },
        expectedPath: "rules.0.conditions.0.values",
        messageIncludes: "between 1 and 50",
      },
      {
        label: "no values for not_in",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: [ruleWith([{ ...validCondition, operator: "not_in", values: [] }])],
        },
        expectedPath: "rules.0.conditions.0.values",
        messageIncludes: "between 1 and 50",
      },
      {
        label: "51 values for not_in",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: [
            ruleWith([
              {
                ...validCondition,
                operator: "not_in",
                values: Array.from({ length: 51 }, (_, index) => `v${String(index)}`),
              },
            ]),
          ],
        },
        expectedPath: "rules.0.conditions.0.values",
        messageIncludes: "between 1 and 50",
      },
      { label: "unknown top-level field", send: { key: "valid-key", defaultValue: false, extra: true }, messageIncludes: "extra" },
      { label: "server-managed id", send: { key: "valid-key", defaultValue: false, id: "flag-id" }, messageIncludes: "id" },
      {
        label: "server-managed createdAt",
        send: { key: "valid-key", defaultValue: false, createdAt: "2026-01-01T00:00:00.000Z" },
        messageIncludes: "createdAt",
      },
      {
        label: "server-managed updatedAt",
        send: { key: "valid-key", defaultValue: false, updatedAt: "2026-01-01T00:00:00.000Z" },
        messageIncludes: "updatedAt",
      },
      { label: "server-managed archivedAt", send: { key: "valid-key", defaultValue: false, archivedAt: null }, messageIncludes: "archivedAt" },
      { label: "array body", send: [{ key: "valid-key", defaultValue: false }] },
    ];

    for (const testCase of cases) {
      const response = await createFlag(target, testCase.send as Record<string, unknown>).expect(400);
      expectValidationError(response, testCase.label, testCase.expectedPath, testCase.messageIncludes);
    }

    await expect(prisma.flag.count()).resolves.toBe(0);
    await expect(prisma.auditLog.count()).resolves.toBe(0);
  });

  it("rejects invalid evaluation payloads for every limit", async () => {
    const target = app();
    const tooManyAttributes: Record<string, string> = { userId: "user-1042" };
    for (let index = 0; index < 50; index += 1) {
      tooManyAttributes[`attr_${String(index)}`] = "value";
    }

    const cases: Array<{
      label: string;
      send: unknown;
      expectedPath?: string;
      messageIncludes?: string;
    }> = [
      { label: "missing flagKey", send: { context: { userId: "u" } }, expectedPath: "flagKey" },
      { label: "non-string flagKey", send: { flagKey: 123, context: { userId: "u" } }, expectedPath: "flagKey" },
      { label: "empty flagKey", send: { flagKey: "", context: { userId: "u" } }, expectedPath: "flagKey" },
      { label: "65-character flagKey", send: { flagKey: "a".repeat(65), context: { userId: "u" } }, expectedPath: "flagKey", messageIncludes: "64" },
      { label: "missing context", send: { flagKey: "new-checkout" }, expectedPath: "context" },
      { label: "null context", send: { flagKey: "new-checkout", context: null }, expectedPath: "context" },
      { label: "array context", send: { flagKey: "new-checkout", context: ["u"] }, expectedPath: "context" },
      { label: "string context", send: { flagKey: "new-checkout", context: "u" }, expectedPath: "context" },
      { label: "number context", send: { flagKey: "new-checkout", context: 42 }, expectedPath: "context" },
      { label: "boolean context", send: { flagKey: "new-checkout", context: true }, expectedPath: "context" },
      { label: "missing userId", send: { flagKey: "new-checkout", context: { country: "DE" } }, expectedPath: "context.userId", messageIncludes: "userId" },
      { label: "empty userId", send: { flagKey: "new-checkout", context: { userId: "" } }, expectedPath: "context.userId" },
      { label: "129-character userId", send: { flagKey: "new-checkout", context: { userId: "u".repeat(129) } }, expectedPath: "context.userId", messageIncludes: "128" },
      { label: "non-string userId", send: { flagKey: "new-checkout", context: { userId: 42 } }, expectedPath: "context.userId" },
      { label: "null userId", send: { flagKey: "new-checkout", context: { userId: null } }, expectedPath: "context.userId" },
      { label: "array userId", send: { flagKey: "new-checkout", context: { userId: ["u"] } }, expectedPath: "context.userId" },
      { label: "empty context value", send: { flagKey: "new-checkout", context: { userId: "u", plan: "" } }, expectedPath: "context.plan" },
      { label: "257-character context value", send: { flagKey: "new-checkout", context: { userId: "u", plan: "p".repeat(257) } }, expectedPath: "context.plan", messageIncludes: "256" },
      { label: "number context value", send: { flagKey: "new-checkout", context: { userId: "u", age: 42 } }, expectedPath: "context.age" },
      { label: "boolean context value", send: { flagKey: "new-checkout", context: { userId: "u", admin: true } }, expectedPath: "context.admin" },
      { label: "null context value", send: { flagKey: "new-checkout", context: { userId: "u", plan: null } }, expectedPath: "context.plan" },
      { label: "array context value", send: { flagKey: "new-checkout", context: { userId: "u", tags: ["a"] } }, expectedPath: "context.tags" },
      { label: "nested object context value", send: { flagKey: "new-checkout", context: { userId: "u", meta: { a: "b" } } }, expectedPath: "context.meta" },
      { label: "empty attribute name", send: { flagKey: "new-checkout", context: { userId: "u", "": "value" } }, expectedPath: "context." },
      { label: "attribute starting with digit", send: { flagKey: "new-checkout", context: { userId: "u", "1plan": "pro" } }, expectedPath: "context.1plan" },
      { label: "attribute starting with hyphen", send: { flagKey: "new-checkout", context: { userId: "u", "-plan": "pro" } }, expectedPath: "context.-plan" },
      { label: "attribute with hyphen", send: { flagKey: "new-checkout", context: { userId: "u", "user-plan": "pro" } }, expectedPath: "context.user-plan" },
      { label: "attribute with space", send: { flagKey: "new-checkout", context: { userId: "u", "user plan": "pro" } }, expectedPath: "context.user plan" },
      { label: "65-character attribute name", send: { flagKey: "new-checkout", context: { userId: "u", ["a".repeat(65)]: "value" } }, expectedPath: `context.${"a".repeat(65)}` },
      { label: "51 context attributes", send: { flagKey: "new-checkout", context: tooManyAttributes }, expectedPath: "context", messageIncludes: "50" },
      {
        label: "unknown top-level field",
        send: { flagKey: "new-checkout", context: { userId: "u" }, fallback: true },
        messageIncludes: "fallback",
      },
      {
        label: "server-managed id",
        send: { flagKey: "new-checkout", context: { userId: "u" }, id: "flag-id" },
        messageIncludes: "id",
      },
      {
        label: "server-managed createdAt",
        send: { flagKey: "new-checkout", context: { userId: "u" }, createdAt: "2026-01-01T00:00:00.000Z" },
        messageIncludes: "createdAt",
      },
      {
        label: "server-managed updatedAt",
        send: { flagKey: "new-checkout", context: { userId: "u" }, updatedAt: "2026-01-01T00:00:00.000Z" },
        messageIncludes: "updatedAt",
      },
      {
        label: "server-managed archivedAt",
        send: { flagKey: "new-checkout", context: { userId: "u" }, archivedAt: null },
        messageIncludes: "archivedAt",
      },
      {
        label: "server-managed rules",
        send: { flagKey: "new-checkout", context: { userId: "u" }, rules: [] },
        messageIncludes: "rules",
      },
      {
        label: "server-managed rolloutPercentage",
        send: { flagKey: "new-checkout", context: { userId: "u" }, rolloutPercentage: 100 },
        messageIncludes: "rolloutPercentage",
      },
      {
        label: "server-managed defaultValue",
        send: { flagKey: "new-checkout", context: { userId: "u" }, defaultValue: true },
        messageIncludes: "defaultValue",
      },
    ];

    for (const testCase of cases) {
      const response = await request(target)
        .post("/api/v1/evaluate")
        .set("Authorization", `Bearer ${evaluationKey}`)
        .send(testCase.send as Record<string, unknown>)
        .expect(400);
      expectValidationError(response, testCase.label, testCase.expectedPath, testCase.messageIncludes);
    }
  });
});
