import type { PrismaClient } from "@prisma/client";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { generateApiKey, hashApiKey } from "../src/lib/api-keys.ts";
import { createLogger } from "../src/lib/logger.ts";
import { createMigratedTestDatabase, type MigratedTestDatabase } from "./helpers/test-database.ts";

const UNAUTHORIZED_BODY = {
  error: {
    code: "unauthorized",
    message: "Authentication required.",
    details: null,
  },
};

const FORBIDDEN_KEY_TYPE_BODY = {
  error: {
    code: "forbidden_key_type",
    message: "API key type is not allowed for this route.",
    details: null,
  },
};

function captureLogger(): { logger: ReturnType<typeof createLogger>; lines: string[] } {
  const lines: string[] = [];
  const logger = createLogger("info", {
    write(message: string) {
      lines.push(message);
    },
  });
  return { logger, lines };
}

describe("M1.8 evaluation happy path", () => {
  let database: MigratedTestDatabase;
  let prisma: PrismaClient;
  let managementKey: string;
  let evaluationKey: string;

  beforeAll(async () => {
    database = await createMigratedTestDatabase("ff_m18");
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

  async function createFlag(
    app: ReturnType<typeof createApp>,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await request(app)
      .post("/api/v1/flags")
      .set("Authorization", `Bearer ${managementKey}`)
      .send(payload)
      .expect(201);
  }

  it("evaluates a catch-all rule at 100% and 0% rollout and returns only the decision", async () => {
    const { logger, lines } = captureLogger();
    const app = createApp({ logger, prisma });

    await createFlag(app, {
      key: "new-checkout",
      defaultValue: false,
      rolloutPercentage: 100,
      rules: [{ conditions: [] }],
    });
    await createFlag(app, {
      key: "zero-rollout",
      defaultValue: true,
      rolloutPercentage: 0,
      rules: [{ conditions: [] }],
    });

    const enabledResponse = await request(app)
      .post("/api/v1/evaluate")
      .set("Authorization", `Bearer ${evaluationKey}`)
      .send({
        flagKey: "new-checkout",
        context: { userId: "user-1042", country: "DE", marker: "ctx-secret-marker" },
      })
      .expect(200);

    expect(Object.keys(enabledResponse.body as Record<string, unknown>).sort()).toEqual([
      "enabled",
      "flagKey",
      "reason",
    ]);
    expect(enabledResponse.body).toEqual({
      flagKey: "new-checkout",
      enabled: true,
      reason: "RULE_MATCH",
    });

    const excludedResponse = await request(app)
      .post("/api/v1/evaluate")
      .set("Authorization", `Bearer ${evaluationKey}`)
      .send({ flagKey: "zero-rollout", context: { userId: "user-1042" } })
      .expect(200);

    expect(excludedResponse.body).toEqual({
      flagKey: "zero-rollout",
      enabled: false,
      reason: "ROLLOUT_EXCLUDED",
    });

    const serialized = JSON.stringify([enabledResponse.body, excludedResponse.body]);
    expect(serialized).not.toContain("rules");
    expect(serialized).not.toContain("rolloutPercentage");
    expect(serialized).not.toContain("defaultValue");
    expect(serialized).not.toContain("user-1042");
    expect(serialized).not.toContain("ctx-secret-marker");
    expect(serialized).not.toContain(evaluationKey);

    const output = lines.join("");
    expect(output).not.toContain(evaluationKey);
    expect(output).not.toContain(managementKey);
    expect(output).not.toContain("user-1042");
    expect(output).not.toContain("ctx-secret-marker");
  });

  it("returns FLAG_NOT_FOUND, FLAG_ARCHIVED, and NO_RULE_MATCH decisions with HTTP 200", async () => {
    const { logger } = captureLogger();
    const app = createApp({ logger, prisma });

    const unknownResponse = await request(app)
      .post("/api/v1/evaluate")
      .set("Authorization", `Bearer ${evaluationKey}`)
      .send({ flagKey: "missing-flag", context: { userId: "user-1042" } })
      .expect(200);
    expect(unknownResponse.body).toEqual({
      flagKey: "missing-flag",
      enabled: false,
      reason: "FLAG_NOT_FOUND",
    });

    await prisma.flag.create({
      data: {
        key: "archived-flag",
        defaultValue: true,
        rolloutPercentage: 100,
        archivedAt: new Date(),
        rules: { create: [{ position: 0, conditions: { create: [] } }] },
      },
    });
    const archivedResponse = await request(app)
      .post("/api/v1/evaluate")
      .set("Authorization", `Bearer ${evaluationKey}`)
      .send({ flagKey: "archived-flag", context: { userId: "user-1042" } })
      .expect(200);
    expect(archivedResponse.body).toEqual({
      flagKey: "archived-flag",
      enabled: false,
      reason: "FLAG_ARCHIVED",
    });

    await createFlag(app, {
      key: "no-rules",
      defaultValue: true,
      rolloutPercentage: 100,
      rules: [],
    });
    const noMatchResponse = await request(app)
      .post("/api/v1/evaluate")
      .set("Authorization", `Bearer ${evaluationKey}`)
      .send({ flagKey: "no-rules", context: { userId: "user-1042" } })
      .expect(200);
    expect(noMatchResponse.body).toEqual({
      flagKey: "no-rules",
      enabled: false,
      reason: "NO_RULE_MATCH",
    });
  });

  it("accepts boundary-valid evaluation bodies and contexts", async () => {
    const { logger } = captureLogger();
    const app = createApp({ logger, prisma });

    await createFlag(app, {
      key: "boundary-flag",
      defaultValue: false,
      rolloutPercentage: 100,
      rules: [{ conditions: [] }],
    });

    const maxKeyFlag = "a".repeat(64);
    await createFlag(app, {
      key: maxKeyFlag,
      defaultValue: false,
      rolloutPercentage: 100,
      rules: [{ conditions: [] }],
    });

    const context: Record<string, string> = { userId: "u".repeat(128) };
    for (let index = 0; index < 49; index += 1) {
      context[`attr_${String(index)}`] = "v".repeat(256);
    }

    const response = await request(app)
      .post("/api/v1/evaluate")
      .set("Authorization", `Bearer ${evaluationKey}`)
      .send({ flagKey: maxKeyFlag, context })
      .expect(200);

    expect(response.body).toEqual({
      flagKey: maxKeyFlag,
      enabled: true,
      reason: "RULE_MATCH",
    });
  });

  it("rejects invalid evaluation bodies with 400 validation_error and details.issues", async () => {
    const { logger } = captureLogger();
    const app = createApp({ logger, prisma });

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
      { label: "empty object", send: {}, expectedPath: "flagKey" },
      { label: "missing flagKey", send: { context: { userId: "user-1042" } }, expectedPath: "flagKey" },
      {
        label: "empty flagKey",
        send: { flagKey: "", context: { userId: "user-1042" } },
        expectedPath: "flagKey",
      },
      {
        label: "65-character flagKey",
        send: { flagKey: "a".repeat(65), context: { userId: "user-1042" } },
        expectedPath: "flagKey",
        messageIncludes: "64",
      },
      {
        label: "non-string flagKey",
        send: { flagKey: 123, context: { userId: "user-1042" } },
        expectedPath: "flagKey",
      },
      { label: "missing context", send: { flagKey: "new-checkout" }, expectedPath: "context" },
      {
        label: "null context",
        send: { flagKey: "new-checkout", context: null },
        expectedPath: "context",
      },
      {
        label: "array context",
        send: { flagKey: "new-checkout", context: ["user-1042"] },
        expectedPath: "context",
      },
      {
        label: "string context",
        send: { flagKey: "new-checkout", context: "user-1042" },
        expectedPath: "context",
      },
      {
        label: "numeric context value",
        send: { flagKey: "new-checkout", context: { userId: "user-1042", age: 42 } },
        expectedPath: "context.age",
      },
      {
        label: "boolean context value",
        send: { flagKey: "new-checkout", context: { userId: "user-1042", admin: true } },
        expectedPath: "context.admin",
      },
      {
        label: "null context value",
        send: { flagKey: "new-checkout", context: { userId: "user-1042", plan: null } },
        expectedPath: "context.plan",
      },
      {
        label: "array context value",
        send: { flagKey: "new-checkout", context: { userId: "user-1042", tags: ["a"] } },
        expectedPath: "context.tags",
      },
      {
        label: "nested object context value",
        send: { flagKey: "new-checkout", context: { userId: "user-1042", meta: { a: "b" } } },
        expectedPath: "context.meta",
      },
      {
        label: "missing userId",
        send: { flagKey: "new-checkout", context: { country: "DE" } },
        expectedPath: "context.userId",
        messageIncludes: "userId",
      },
      {
        label: "empty userId",
        send: { flagKey: "new-checkout", context: { userId: "" } },
        expectedPath: "context.userId",
      },
      {
        label: "129-character userId",
        send: { flagKey: "new-checkout", context: { userId: "u".repeat(129) } },
        expectedPath: "context.userId",
        messageIncludes: "128",
      },
      {
        label: "empty context attribute value",
        send: { flagKey: "new-checkout", context: { userId: "user-1042", plan: "" } },
        expectedPath: "context.plan",
      },
      {
        label: "257-character context attribute value",
        send: {
          flagKey: "new-checkout",
          context: { userId: "user-1042", plan: "p".repeat(257) },
        },
        expectedPath: "context.plan",
        messageIncludes: "256",
      },
      {
        label: "invalid attribute name starting with digit",
        send: { flagKey: "new-checkout", context: { userId: "user-1042", "1country": "DE" } },
        expectedPath: "context.1country",
      },
      {
        label: "invalid attribute name with hyphen",
        send: { flagKey: "new-checkout", context: { userId: "user-1042", "user-country": "DE" } },
        expectedPath: "context.user-country",
      },
      {
        label: "overlong attribute name",
        send: {
          flagKey: "new-checkout",
          context: { userId: "user-1042", ["a".repeat(65)]: "value" },
        },
        expectedPath: `context.${"a".repeat(65)}`,
      },
      {
        label: "51 context attributes",
        send: { flagKey: "new-checkout", context: tooManyAttributes },
        expectedPath: "context",
        messageIncludes: "50",
      },
      {
        label: "unknown top-level field",
        send: {
          flagKey: "new-checkout",
          context: { userId: "user-1042" },
          fallback: true,
        },
        messageIncludes: "fallback",
      },
      {
        label: "server-managed field",
        send: {
          flagKey: "new-checkout",
          context: { userId: "user-1042" },
          defaultValue: true,
        },
        messageIncludes: "defaultValue",
      },
    ];

    for (const testCase of cases) {
      const response = await request(app)
        .post("/api/v1/evaluate")
        .set("Authorization", `Bearer ${evaluationKey}`)
        .send(testCase.send as object)
        .expect(400);

      expect(response.body, testCase.label).toMatchObject({
        error: {
          code: "validation_error",
          message: "Request validation failed.",
        },
      });
      const issues = response.body.error.details.issues as Array<{ path: string; message: string }>;
      expect(issues.length, testCase.label).toBeGreaterThan(0);
      for (const issue of issues) {
        expect(typeof issue.path, testCase.label).toBe("string");
        expect(typeof issue.message, testCase.label).toBe("string");
        expect(issue.message.length, testCase.label).toBeGreaterThan(0);
      }
      if (testCase.expectedPath !== undefined) {
        expect(
          issues.some((issue) => issue.path === testCase.expectedPath),
          testCase.label,
        ).toBe(true);
      }
      if (testCase.messageIncludes !== undefined) {
        expect(
          issues.some((issue) => issue.message.includes(testCase.messageIncludes ?? "")),
          testCase.label,
        ).toBe(true);
      }
    }
  });

  it("requires an Evaluation key on the evaluate route", async () => {
    const { logger } = captureLogger();
    const app = createApp({ logger, prisma });
    const body = { flagKey: "new-checkout", context: { userId: "user-1042" } };

    const missing = await request(app).post("/api/v1/evaluate").send(body).expect(401);
    expect(missing.body).toEqual(UNAUTHORIZED_BODY);

    const management = await request(app)
      .post("/api/v1/evaluate")
      .set("Authorization", `Bearer ${managementKey}`)
      .send(body)
      .expect(403);
    expect(management.body).toEqual(FORBIDDEN_KEY_TYPE_BODY);

    const revokedKey = generateApiKey("evaluation");
    const revokedRecord = await prisma.apiKey.create({
      data: { type: "evaluation", keyHash: hashApiKey(revokedKey), revokedAt: new Date() },
    });
    expect(revokedRecord.revokedAt).not.toBeNull();
    const revoked = await request(app)
      .post("/api/v1/evaluate")
      .set("Authorization", `Bearer ${revokedKey}`)
      .send(body)
      .expect(401);
    expect(revoked.body).toEqual(UNAUTHORIZED_BODY);
  });
});
