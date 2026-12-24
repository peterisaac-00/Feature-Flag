import type { PrismaClient, RuleOperator } from "@prisma/client";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.ts";
import { generateApiKey, hashApiKey } from "../src/lib/api-keys.ts";
import { createLogger } from "../src/lib/logger.ts";
import { createMigratedTestDatabase, type MigratedTestDatabase } from "./helpers/test-database.ts";

const RESPONSE_KEYS = ["enabled", "flagKey", "reason"];
const ALLOWED_REASONS = new Set([
  "RULE_MATCH",
  "ROLLOUT_EXCLUDED",
  "NO_RULE_MATCH",
  "DEFAULT",
  "FLAG_NOT_FOUND",
  "FLAG_ARCHIVED",
]);

function captureLogger(): { logger: ReturnType<typeof createLogger>; lines: string[] } {
  const lines: string[] = [];
  const logger = createLogger("info", {
    write(message: string) {
      lines.push(message);
    },
  });
  return { logger, lines };
}

function parseLogs(lines: readonly string[]): Array<Record<string, unknown>> {
  return lines
    .join("")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("M2.5 evaluation API contract", () => {
  let database: MigratedTestDatabase;
  let prisma: PrismaClient;
  let managementKey: string;
  let evaluationKey: string;

  beforeAll(async () => {
    database = await createMigratedTestDatabase("ff_m25");
    prisma = database.prisma;
  }, 120_000);

  afterAll(async () => {
    if (database) {
      await database.drop();
    }
  }, 60_000);

  afterEach(() => {
    vi.restoreAllMocks();
  });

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
  ): Promise<{ id: string; key: string }> {
    const response = await request(app)
      .post("/api/v1/flags")
      .set("Authorization", `Bearer ${managementKey}`)
      .send(payload)
      .expect(201);
    return response.body as { id: string; key: string };
  }

  async function evaluate(
    app: ReturnType<typeof createApp>,
    body: unknown,
    key: string = evaluationKey,
  ) {
    return request(app)
      .post("/api/v1/evaluate")
      .set("Authorization", `Bearer ${key}`)
      .send(body as object);
  }

  it("returns only the documented decision shape for a valid evaluation body", async () => {
    const { logger, lines } = captureLogger();
    const app = createApp({ logger, prisma });

    const flag = await createFlag(app, {
      key: "new-checkout",
      name: "New Checkout",
      description: "Rule and rollout internals must stay private",
      defaultValue: false,
      rolloutPercentage: 100,
      rules: [
        {
          conditions: [
            { attribute: "country", operator: "equals", values: ["DE"] },
            { attribute: "plan", operator: "in", values: ["pro", "enterprise"] },
          ],
        },
      ],
    });

    const response = await evaluate(app, {
      flagKey: "new-checkout",
      context: {
        userId: "user-1042",
        country: "DE",
        plan: "pro",
        secret_attr_key_marker: "ctx-value-secret-marker",
      },
    });

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toMatch(/^application\/json/);
    expect(Object.keys(response.body as Record<string, unknown>).sort()).toEqual(RESPONSE_KEYS);
    expect(response.body).toEqual({
      flagKey: "new-checkout",
      enabled: true,
      reason: "RULE_MATCH",
    });
    expect(ALLOWED_REASONS.has((response.body as { reason: string }).reason)).toBe(true);
    expect(typeof (response.body as { flagKey: unknown }).flagKey).toBe("string");
    expect(typeof (response.body as { enabled: unknown }).enabled).toBe("boolean");

    const serialized = JSON.stringify(response.body);
    for (const forbidden of [
      "rules",
      "conditions",
      "attribute",
      "operator",
      "values",
      "rolloutPercentage",
      "defaultValue",
      "description",
      "archivedAt",
      "audit",
      "apiKey",
      "keyHash",
      "hash",
      flag.id,
      managementKey,
      evaluationKey,
      hashApiKey(managementKey),
      hashApiKey(evaluationKey),
      "user-1042",
      "ctx-value-secret-marker",
      "secret_attr_key_marker",
    ]) {
      expect(serialized, forbidden).not.toContain(forbidden);
    }

    const logs = parseLogs(lines);
    const requestLog = logs.find(
      (entry) =>
        (entry.req as { url?: unknown } | undefined)?.url === "/api/v1/evaluate" &&
        entry.res !== undefined,
    );
    expect(requestLog).toBeDefined();
    expect(requestLog?.req).toMatchObject({ method: "POST", url: "/api/v1/evaluate" });
    expect(requestLog?.res).toMatchObject({ statusCode: 200 });
    expect(typeof requestLog?.responseTime).toBe("number");
    expect(lines.join("")).toContain(String(response.headers["x-request-id"]));

    const output = lines.join("");
    for (const forbidden of [
      managementKey,
      evaluationKey,
      hashApiKey(managementKey),
      hashApiKey(evaluationKey),
      "user-1042",
      "ctx-value-secret-marker",
      "secret_attr_key_marker",
    ]) {
      expect(output, forbidden).not.toContain(forbidden);
    }
  });

  it("rejects invalid evaluation bodies with 400 validation_error before any flag lookup", async () => {
    const { logger, lines } = captureLogger();
    const app = createApp({ logger, prisma });

    await prisma.flag.create({
      data: {
        key: "new-checkout",
        defaultValue: false,
        rolloutPercentage: 100,
        rules: { create: [{ position: 0, conditions: { create: [] } }] },
      },
    });
    const auditCountBefore = await prisma.auditLog.count();

    const tooManyAttributes: Record<string, string> = { userId: "user-1042" };
    for (let index = 0; index < 50; index += 1) {
      tooManyAttributes[`attr_${String(index)}`] = "value";
    }

    const cases: Array<{
      readonly label: string;
      readonly body: unknown;
      readonly expectedPath?: string;
    }> = [
      { label: "empty object", body: {} },
      { label: "missing flagKey", body: { context: { userId: "user-1042" } } },
      { label: "empty flagKey", body: { flagKey: "", context: { userId: "user-1042" } } },
      {
        label: "65-character flagKey",
        body: { flagKey: "a".repeat(65), context: { userId: "user-1042" } },
      },
      {
        label: "non-string flagKey",
        body: { flagKey: 123, context: { userId: "user-1042" } },
      },
      { label: "missing context", body: { flagKey: "new-checkout" } },
      {
        label: "missing userId",
        body: { flagKey: "new-checkout", context: { secret_attr_key_marker: "ctx-value-secret-marker" } },
        expectedPath: "context.userId",
      },
      {
        label: "empty userId",
        body: { flagKey: "new-checkout", context: { userId: "" } },
        expectedPath: "context.userId",
      },
      {
        label: "129-character userId",
        body: { flagKey: "new-checkout", context: { userId: "u".repeat(129) } },
        expectedPath: "context.userId",
      },
      {
        label: "non-object context",
        body: { flagKey: "new-checkout", context: ["user-1042"] },
        expectedPath: "context",
      },
      {
        label: "invalid attribute name",
        body: {
          flagKey: "new-checkout",
          context: { userId: "user-1042", "1secret_attr_key_marker": "ctx-value-secret-marker" },
        },
        expectedPath: "context.1secret_attr_key_marker",
      },
      {
        label: "empty attribute value",
        body: { flagKey: "new-checkout", context: { userId: "user-1042", plan: "" } },
        expectedPath: "context.plan",
      },
      {
        label: "257-character attribute value",
        body: { flagKey: "new-checkout", context: { userId: "user-1042", plan: "p".repeat(257) } },
        expectedPath: "context.plan",
      },
      {
        label: "nested object context value",
        body: {
          flagKey: "new-checkout",
          context: { userId: "user-1042", meta: { secret: "ctx-value-secret-marker" } },
        },
        expectedPath: "context.meta",
      },
      {
        label: "array context value",
        body: { flagKey: "new-checkout", context: { userId: "user-1042", tags: ["a"] } },
        expectedPath: "context.tags",
      },
      {
        label: "number context value",
        body: { flagKey: "new-checkout", context: { userId: "user-1042", age: 42 } },
        expectedPath: "context.age",
      },
      {
        label: "boolean context value",
        body: { flagKey: "new-checkout", context: { userId: "user-1042", admin: true } },
        expectedPath: "context.admin",
      },
      {
        label: "null context value",
        body: { flagKey: "new-checkout", context: { userId: "user-1042", plan: null } },
        expectedPath: "context.plan",
      },
      {
        label: "51 context attributes",
        body: { flagKey: "new-checkout", context: tooManyAttributes },
        expectedPath: "context",
      },
      {
        label: "unknown body field",
        body: {
          flagKey: "new-checkout",
          context: { userId: "user-1042" },
          fallback: true,
        },
      },
      {
        label: "server-managed body field",
        body: {
          flagKey: "new-checkout",
          context: { userId: "user-1042" },
          defaultValue: true,
        },
      },
    ];

    const flagLookup = vi.spyOn(prisma.flag, "findUnique");
    try {
      for (const testCase of cases) {
        const response = await evaluate(
          app,
          JSON.parse(JSON.stringify(testCase.body)) as unknown,
        );

        expect(response.status, testCase.label).toBe(400);
        expect(response.body, testCase.label).toMatchObject({
          error: {
            code: "validation_error",
            message: "Request validation failed.",
          },
        });
        const issues = (response.body as { error: { details: { issues: unknown } } }).error.details
          .issues as Array<{ path: string; message: string }>;
        expect(issues.length, testCase.label).toBeGreaterThan(0);
        expect(Object.keys(issues[0] ?? {}).sort(), testCase.label).toEqual(["message", "path"]);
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
        expect(flagLookup, testCase.label).not.toHaveBeenCalled();
        expect(JSON.stringify(response.body), testCase.label).not.toContain(
          "ctx-value-secret-marker",
        );
      }

      const malformedJson = await request(app)
        .post("/api/v1/evaluate")
        .set("Authorization", `Bearer ${evaluationKey}`)
        .set("Content-Type", "application/json")
        .send('{"flagKey":"new-checkout","context":{"userId":"user-1042"}');
      expect(malformedJson.status).toBe(400);
      expect(malformedJson.body).toEqual({
        error: {
          code: "validation_error",
          message: "Request body must be valid JSON.",
          details: { issues: [{ path: "body", message: "Invalid JSON body" }] },
        },
      });
      expect(flagLookup).not.toHaveBeenCalled();
    } finally {
      flagLookup.mockRestore();
    }

    expect(await prisma.auditLog.count()).toBe(auditCountBefore);

    const output = lines.join("");
    for (const forbidden of [
      managementKey,
      evaluationKey,
      hashApiKey(managementKey),
      hashApiKey(evaluationKey),
      "user-1042",
      "ctx-value-secret-marker",
      "secret_attr_key_marker",
    ]) {
      expect(output, forbidden).not.toContain(forbidden);
    }
  });

  it("authenticates before validating or looking up a flag", async () => {
    const { logger } = captureLogger();
    const app = createApp({ logger, prisma });
    const validBody = { flagKey: "new-checkout", context: { userId: "user-1042" } };
    const invalidBody = { flagKey: "" };
    const flagLookup = vi.spyOn(prisma.flag, "findUnique");

    try {
      const missing = await request(app).post("/api/v1/evaluate").send(validBody);
      expect(missing.status).toBe(401);
      expect(missing.body).toEqual({
        error: { code: "unauthorized", message: "Authentication required.", details: null },
      });

      const management = await evaluate(app, validBody, managementKey);
      expect(management.status).toBe(403);
      expect(management.body).toEqual({
        error: {
          code: "forbidden_key_type",
          message: "API key type is not allowed for this route.",
          details: null,
        },
      });

      const revokedKey = generateApiKey("evaluation");
      await prisma.apiKey.create({
        data: { type: "evaluation", keyHash: hashApiKey(revokedKey), revokedAt: new Date() },
      });
      const revoked = await evaluate(app, invalidBody, revokedKey);
      expect(revoked.status).toBe(401);
      expect(revoked.body).toMatchObject({ error: { code: "unauthorized" } });

      const unauthenticatedInvalid = await request(app).post("/api/v1/evaluate").send(invalidBody);
      expect(unauthenticatedInvalid.status).toBe(401);
      expect(unauthenticatedInvalid.body).toMatchObject({ error: { code: "unauthorized" } });

      expect(flagLookup).not.toHaveBeenCalled();
    } finally {
      flagLookup.mockRestore();
    }
  });

  it("logs only flag id, flag key, and error class for evaluation failures", async () => {
    const { logger, lines } = captureLogger();
    const app = createApp({ logger, prisma });

    const condition = {
      attribute: "country",
      operator: "equals" as RuleOperator,
      values: ["DE", "US"],
    };
    const flag = await prisma.flag.create({
      data: {
        key: "invalid-stored-config",
        name: "Secret config name",
        description: "Secret config description",
        defaultValue: true,
        rolloutPercentage: 100,
        rules: {
          create: [
            {
              position: 0,
              conditions: {
                create: [
                  {
                    position: 0,
                    attribute: condition.attribute,
                    operator: condition.operator,
                    values: condition.values,
                  },
                ],
              },
            },
          ],
        },
      },
    });

    const response = await evaluate(app, {
      flagKey: flag.key,
      context: {
        userId: "secret-user-id-marker",
        secret_attr_key_marker: "ctx-value-secret-marker",
        country: "DE",
      },
    });

    expect(response.status).toBe(200);
    expect(Object.keys(response.body as Record<string, unknown>).sort()).toEqual(RESPONSE_KEYS);
    expect(response.body).toEqual({
      flagKey: flag.key,
      enabled: true,
      reason: "DEFAULT",
    });

    const logs = parseLogs(lines);
    const failureLogs = logs.filter((entry) => entry.msg === "Flag evaluation failed; returning defaultValue.");
    expect(failureLogs).toHaveLength(1);
    const failureLog = failureLogs[0] ?? {};
    expect(failureLog.flagId).toBe(flag.id);
    expect(failureLog.flagKey).toBe(flag.key);
    expect(failureLog.errorClass).toBe("InvalidFlagConfigurationError");

    const {
      level: _level,
      time: _time,
      pid: _pid,
      hostname: _hostname,
      msg: _msg,
      ...applicationFields
    } = failureLog;
    expect(Object.keys(applicationFields).sort()).toEqual(["errorClass", "flagId", "flagKey"]);

    const requestLog = logs.find(
      (entry) =>
        (entry.req as { url?: unknown } | undefined)?.url === "/api/v1/evaluate" &&
        entry.res !== undefined,
    );
    expect(requestLog).toBeDefined();
    expect(requestLog?.req).toMatchObject({ method: "POST", url: "/api/v1/evaluate" });
    expect(requestLog?.res).toMatchObject({ statusCode: 200 });
    expect(typeof requestLog?.responseTime).toBe("number");
    expect(lines.join("")).toContain(String(response.headers["x-request-id"]));

    const output = lines.join("");
    for (const forbidden of [
      managementKey,
      evaluationKey,
      hashApiKey(managementKey),
      hashApiKey(evaluationKey),
      "secret-user-id-marker",
      "ctx-value-secret-marker",
      "secret_attr_key_marker",
      "Flag configuration is invalid.",
      "Secret config name",
      "Secret config description",
      "InvalidFlagConfigurationError:",
      "stack",
      "ctx-value-secret",
    ]) {
      expect(output, forbidden).not.toContain(forbidden);
    }
  });

  it("evaluates using only synchronous reads with no outbound call, background write, or audit entry", async () => {
    const { logger, lines } = captureLogger();
    const app = createApp({ logger, prisma });

    await createFlag(app, {
      key: "new-checkout",
      defaultValue: false,
      rolloutPercentage: 100,
      rules: [
        {
          conditions: [{ attribute: "country", operator: "equals", values: ["DE"] }],
        },
      ],
    });
    const auditCountBefore = await prisma.auditLog.count();

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("outbound fetch attempted");
    });
    const flagCreate = vi.spyOn(prisma.flag, "create");
    const flagUpdate = vi.spyOn(prisma.flag, "update");
    const flagDelete = vi.spyOn(prisma.flag, "delete");
    const auditCreate = vi.spyOn(prisma.auditLog, "create");
    const apiKeyCreate = vi.spyOn(prisma.apiKey, "create");
    const flagLookup = vi.spyOn(prisma.flag, "findUnique");
    const apiKeyLookup = vi.spyOn(prisma.apiKey, "findUnique");

    try {
      const response = await evaluate(app, {
        flagKey: "new-checkout",
        context: {
          userId: "user-1042",
          country: "DE",
          secret_attr_key_marker: "ctx-value-secret-marker",
        },
      });

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        flagKey: "new-checkout",
        enabled: true,
        reason: "RULE_MATCH",
      });

      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(flagCreate).not.toHaveBeenCalled();
      expect(flagUpdate).not.toHaveBeenCalled();
      expect(flagDelete).not.toHaveBeenCalled();
      expect(auditCreate).not.toHaveBeenCalled();
      expect(apiKeyCreate).not.toHaveBeenCalled();
      expect(flagLookup).toHaveBeenCalledTimes(1);
      expect(apiKeyLookup).toHaveBeenCalledTimes(1);
      expect(await prisma.auditLog.count()).toBe(auditCountBefore);

      const requestLog = parseLogs(lines).find(
        (entry) =>
          (entry.req as { url?: unknown } | undefined)?.url === "/api/v1/evaluate" &&
          entry.res !== undefined,
      );
      expect(requestLog?.req).toMatchObject({ method: "POST", url: "/api/v1/evaluate" });
      expect(requestLog?.res).toMatchObject({ statusCode: 200 });

      const output = lines.join("");
      expect(output).not.toContain("ctx-value-secret-marker");
      expect(output).not.toContain("secret_attr_key_marker");
      expect(output).not.toContain("user-1042");
      expect(output).not.toContain(evaluationKey);
    } finally {
      fetchSpy.mockRestore();
      flagCreate.mockRestore();
      flagUpdate.mockRestore();
      flagDelete.mockRestore();
      auditCreate.mockRestore();
      apiKeyCreate.mockRestore();
      flagLookup.mockRestore();
      apiKeyLookup.mockRestore();
    }
  });
});
