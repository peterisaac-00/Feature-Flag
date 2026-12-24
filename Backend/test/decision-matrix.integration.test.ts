import type { PrismaClient, RuleOperator } from "@prisma/client";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.ts";
import { generateApiKey, hashApiKey } from "../src/lib/api-keys.ts";
import { createLogger } from "../src/lib/logger.ts";
import { createMigratedTestDatabase, type MigratedTestDatabase } from "./helpers/test-database.ts";

const RESPONSE_KEYS = ["enabled", "flagKey", "reason"];

function captureLogger(): { logger: ReturnType<typeof createLogger>; lines: string[] } {
  const lines: string[] = [];
  const logger = createLogger("info", {
    write(message: string) {
      lines.push(message);
    },
  });
  return { logger, lines };
}

describe("M2.4 decision matrix and fallback", () => {
  let database: MigratedTestDatabase;
  let prisma: PrismaClient;
  let managementKey: string;
  let evaluationKey: string;

  beforeAll(async () => {
    database = await createMigratedTestDatabase("ff_m24");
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
    flagKey: string,
    context: Record<string, string> = { userId: "user-1042" },
  ) {
    return request(app)
      .post("/api/v1/evaluate")
      .set("Authorization", `Bearer ${evaluationKey}`)
      .send({ flagKey, context });
  }

  it("returns every rule, rollout, unknown, and archived decision with HTTP 200", async () => {
    const { logger, lines } = captureLogger();
    const app = createApp({ logger, prisma });

    await createFlag(app, {
      key: "rule-match",
      defaultValue: false,
      rolloutPercentage: 100,
      rules: [{ conditions: [] }],
    });
    await createFlag(app, {
      key: "rollout-excluded",
      defaultValue: true,
      rolloutPercentage: 0,
      rules: [{ conditions: [] }],
    });
    await createFlag(app, {
      key: "no-rule-match",
      defaultValue: true,
      rolloutPercentage: 100,
      rules: [
        {
          conditions: [{ attribute: "country", operator: "equals", values: ["DE"] }],
        },
      ],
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

    const cases: ReadonlyArray<{
      readonly flagKey: string;
      readonly context: Record<string, string>;
      readonly expected: { flagKey: string; enabled: boolean; reason: string };
    }> = [
      {
        flagKey: "rule-match",
        context: { userId: "user-1042", marker: "ctx-secret-marker" },
        expected: { flagKey: "rule-match", enabled: true, reason: "RULE_MATCH" },
      },
      {
        flagKey: "rollout-excluded",
        context: { userId: "user-1042", marker: "ctx-secret-marker" },
        expected: { flagKey: "rollout-excluded", enabled: false, reason: "ROLLOUT_EXCLUDED" },
      },
      {
        flagKey: "no-rule-match",
        context: { userId: "user-1042", country: "US", marker: "ctx-secret-marker" },
        expected: { flagKey: "no-rule-match", enabled: false, reason: "NO_RULE_MATCH" },
      },
      {
        flagKey: "archived-flag",
        context: { userId: "user-1042", marker: "ctx-secret-marker" },
        expected: { flagKey: "archived-flag", enabled: false, reason: "FLAG_ARCHIVED" },
      },
      {
        flagKey: "missing-flag",
        context: { userId: "user-1042", marker: "ctx-secret-marker" },
        expected: { flagKey: "missing-flag", enabled: false, reason: "FLAG_NOT_FOUND" },
      },
    ];

    for (const testCase of cases) {
      const response = await evaluate(app, testCase.flagKey, testCase.context);
      expect(response.status, testCase.flagKey).toBe(200);
      expect(Object.keys(response.body as Record<string, unknown>).sort(), testCase.flagKey).toEqual(
        RESPONSE_KEYS,
      );
      expect(response.body, testCase.flagKey).toEqual(testCase.expected);
    }

    const output = lines.join("");
    expect(output).not.toContain("ctx-secret-marker");
    expect(output).not.toContain("user-1042");
    expect(output).not.toContain(managementKey);
    expect(output).not.toContain(evaluationKey);
  });

  it("returns DEFAULT with the stored defaultValue for invalid stored configurations", async () => {
    const { logger, lines } = captureLogger();
    const app = createApp({ logger, prisma });

    const invalidConfigs: ReadonlyArray<{
      readonly key: string;
      readonly defaultValue: boolean;
      readonly condition: {
        readonly attribute: string;
        readonly operator: RuleOperator;
        readonly values: string[];
      };
    }> = [
      {
        key: "invalid-equals-values",
        defaultValue: true,
        condition: { attribute: "country", operator: "equals", values: ["DE", "US"] },
      },
      {
        key: "invalid-in-empty",
        defaultValue: false,
        condition: { attribute: "plan", operator: "in", values: [] },
      },
      {
        key: "invalid-attribute",
        defaultValue: true,
        condition: { attribute: "bad-attribute", operator: "equals", values: ["DE"] },
      },
      {
        key: "invalid-condition-value",
        defaultValue: false,
        condition: { attribute: "plan", operator: "not_equals", values: ["v".repeat(257)] },
      },
    ];

    const createdFlags = [];
    for (const config of invalidConfigs) {
      const created = await prisma.flag.create({
        data: {
          key: config.key,
          defaultValue: config.defaultValue,
          rolloutPercentage: 100,
          rules: {
            create: [
              {
                position: 0,
                conditions: {
                  create: [
                    {
                      position: 0,
                      attribute: config.condition.attribute,
                      operator: config.condition.operator,
                      values: config.condition.values,
                    },
                  ],
                },
              },
            ],
          },
        },
        include: {
          rules: {
            include: { conditions: true },
          },
        },
      });
      createdFlags.push({ config, id: created.id });
    }

    for (const { config, id } of createdFlags) {
      const response = await evaluate(app, config.key, {
        userId: "user-1042",
        country: "DE",
        plan: "pro",
        marker: "ctx-secret-marker",
      });

      expect(response.status, config.key).toBe(200);
      expect(Object.keys(response.body as Record<string, unknown>).sort(), config.key).toEqual(
        RESPONSE_KEYS,
      );
      expect(response.body, config.key).toEqual({
        flagKey: config.key,
        enabled: config.defaultValue,
        reason: "DEFAULT",
      });

      const serialized = JSON.stringify(response.body);
      expect(serialized).not.toContain("Invalid");
      expect(serialized).not.toContain("error");
      expect(serialized).not.toContain("stack");
      expect(serialized).not.toContain("ctx-secret-marker");
      expect(serialized).not.toContain("message");
      expect(serialized).not.toContain("context");

      expect(lines.some((line) => line.includes(id))).toBe(true);
    }

    const failureLogs = lines
      .filter((line) => line.includes("Flag evaluation failed"))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(failureLogs).toHaveLength(invalidConfigs.length);
    for (const [index, log] of failureLogs.entries()) {
      const entry = createdFlags[index];
      expect(entry).toBeDefined();
      if (entry === undefined) {
        continue;
      }
      expect(log.flagId).toBe(entry.id);
      expect(log.flagKey).toBe(entry.config.key);
      expect(log.errorClass).toBe("InvalidFlagConfigurationError");
      expect(log.err).toBeUndefined();
      expect(log.error).toBeUndefined();
      expect(log.context).toBeUndefined();
      expect(log.stack).toBeUndefined();
    }

    const output = lines.join("");
    expect(output).not.toContain("Flag configuration is invalid.");
    expect(output).not.toContain("ctx-secret-marker");
    expect(output).not.toContain("user-1042");
    expect(output).not.toContain(managementKey);
    expect(output).not.toContain(evaluationKey);
  });

  it("returns DEFAULT with the stored defaultValue when evaluation throws an unexpected error", async () => {
    const { logger, lines } = captureLogger();
    const app = createApp({ logger, prisma });

    const createdFlags = [];
    for (const defaultValue of [true, false]) {
      const key = `throwing-${String(defaultValue)}`;
      const created = await createFlag(app, {
        key,
        defaultValue,
        rolloutPercentage: 100,
        rules: [{ conditions: [] }],
      });
      const row = await prisma.flag.findUnique({
        where: { key },
        include: {
          rules: {
            orderBy: { position: "asc" },
            include: { conditions: { orderBy: { position: "asc" } } },
          },
        },
      });
      if (row === null) {
        throw new Error(`Seeded row ${key} not found`);
      }
      createdFlags.push({ key, id: created.id, defaultValue, row });
    }

    const findUnique = vi.spyOn(prisma.flag, "findUnique");
    try {
      for (const entry of createdFlags) {
        const throwingRow = { ...entry.row };
        Object.defineProperty(throwingRow, "rules", {
          enumerable: true,
          get() {
            throw new TypeError("evaluation secret detail ctx-secret-marker");
          },
        });
        findUnique.mockResolvedValueOnce(throwingRow as never);

        const response = await evaluate(app, entry.key, {
          userId: "user-1042",
          marker: "ctx-secret-marker",
        });

        expect(response.status, entry.key).toBe(200);
        expect(Object.keys(response.body as Record<string, unknown>).sort(), entry.key).toEqual(
          RESPONSE_KEYS,
        );
        expect(response.body, entry.key).toEqual({
          flagKey: entry.key,
          enabled: entry.defaultValue,
          reason: "DEFAULT",
        });

        const serialized = JSON.stringify(response.body);
        expect(serialized).not.toContain("TypeError");
        expect(serialized).not.toContain("evaluation secret detail");
        expect(serialized).not.toContain("ctx-secret-marker");
        expect(serialized).not.toContain("stack");
      }
    } finally {
      findUnique.mockRestore();
    }

    const failureLogs = lines
      .filter((line) => line.includes("Flag evaluation failed"))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(failureLogs).toHaveLength(createdFlags.length);
    for (const [index, log] of failureLogs.entries()) {
      const entry = createdFlags[index];
      expect(entry).toBeDefined();
      if (entry === undefined) {
        continue;
      }
      expect(log.flagId).toBe(entry.id);
      expect(log.flagKey).toBe(entry.key);
      expect(log.errorClass).toBe("TypeError");
    }

    const output = lines.join("");
    expect(output).not.toContain("evaluation secret detail");
    expect(output).not.toContain("ctx-secret-marker");
    expect(output).not.toContain("user-1042");
    expect(output).not.toContain(managementKey);
    expect(output).not.toContain(evaluationKey);
  });

  it("returns 503 service_unavailable when no flag definition can be loaded", async () => {
    const { logger, lines } = captureLogger();
    const app = createApp({ logger, prisma });

    const findUnique = vi.spyOn(prisma.flag, "findUnique").mockRejectedValueOnce(
      new Error("database offline ctx-secret-marker"),
    );

    let response;
    try {
      response = await evaluate(app, "any-flag", {
        userId: "user-1042",
        marker: "ctx-secret-marker",
      });
    } finally {
      findUnique.mockRestore();
    }

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      error: {
        code: "service_unavailable",
        message: "Service unavailable.",
        details: null,
      },
    });

    const serialized = JSON.stringify(response.body);
    expect(serialized).not.toContain("database offline");
    expect(serialized).not.toContain("ctx-secret-marker");
    expect(serialized).not.toContain("stack");
    expect(serialized).not.toContain("Error");

    const output = lines.join("");
    expect(output).not.toContain("database offline");
    expect(output).not.toContain("ctx-secret-marker");
    expect(output).not.toContain("user-1042");
    expect(output).not.toContain(managementKey);
    expect(output).not.toContain(evaluationKey);
  });
});
