import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { generateApiKey, hashApiKey } from "../src/lib/api-keys.ts";
import { createLogger } from "../src/lib/logger.ts";
import { createMigratedTestDatabase, type MigratedTestDatabase } from "./helpers/test-database.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

const NOT_FOUND_BODY = {
  error: {
    code: "not_found",
    message: "Resource not found.",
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

describe("M1.7 create and read flag", () => {
  let database: MigratedTestDatabase;
  let prisma: PrismaClient;
  let managementKey: string;
  let managementKeyId: string;
  let managementKeyHash: string;

  beforeAll(async () => {
    database = await createMigratedTestDatabase("ff_m17");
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
    managementKeyHash = hashApiKey(managementKey);
    const record = await prisma.apiKey.create({
      data: { type: "management", name: "Operations", keyHash: managementKeyHash },
      select: { id: true },
    });
    managementKeyId = record.id;
  });

  it("creates a flag with defaults and commits its created audit entry in the same transaction", async () => {
    const { logger } = captureLogger();
    const app = createApp({ logger, prisma });

    const response = await request(app)
      .post("/api/v1/flags")
      .set("Authorization", `Bearer ${managementKey}`)
      .send({ key: "new-checkout", defaultValue: true })
      .expect(201);

    const body = response.body as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual([
      "archivedAt",
      "createdAt",
      "defaultValue",
      "description",
      "id",
      "key",
      "name",
      "rolloutPercentage",
      "rules",
      "updatedAt",
    ]);
    expect(body.id).toMatch(UUID_PATTERN);
    expect(body.key).toBe("new-checkout");
    expect(body.name).toBeNull();
    expect(body.description).toBeNull();
    expect(body.defaultValue).toBe(true);
    expect(body.rolloutPercentage).toBe(0);
    expect(body.rules).toEqual([]);
    expect(body.archivedAt).toBeNull();
    expect(typeof body.createdAt).toBe("string");
    expect(typeof body.updatedAt).toBe("string");
    expect(new Date(body.createdAt as string).toISOString()).toBe(body.createdAt);
    expect(new Date(body.updatedAt as string).toISOString()).toBe(body.updatedAt);

    const stored = await prisma.flag.findUniqueOrThrow({
      where: { id: body.id as string },
      include: { rules: true },
    });
    expect(stored.key).toBe("new-checkout");
    expect(stored.name).toBeNull();
    expect(stored.description).toBeNull();
    expect(stored.defaultValue).toBe(true);
    expect(stored.rolloutPercentage).toBe(0);
    expect(stored.archivedAt).toBeNull();
    expect(stored.createdAt.toISOString()).toBe(body.createdAt);
    expect(stored.updatedAt.toISOString()).toBe(body.updatedAt);
    expect(stored.rules).toEqual([]);

    const auditEntries = await prisma.auditLog.findMany();
    expect(auditEntries).toHaveLength(1);
    const audit = auditEntries[0];
    if (!audit) {
      throw new Error("Expected a created audit entry");
    }
    expect(audit.id).toMatch(UUID_PATTERN);
    expect(audit.flagId).toBe(body.id);
    expect(audit.flagKey).toBe("new-checkout");
    expect(audit.actorApiKeyId).toBe(managementKeyId);
    expect(audit.actorName).toBe("Operations");
    expect(audit.action).toBe("created");
    expect(audit.changes).toEqual({
      name: { from: null, to: null },
      description: { from: null, to: null },
      defaultValue: { from: null, to: true },
      rolloutPercentage: { from: null, to: 0 },
      rules: { from: null, to: [] },
    });
  });

  it("creates a flag with trimmed metadata, ordered rules, and conditions", async () => {
    const { logger } = captureLogger();
    const app = createApp({ logger, prisma });

    const response = await request(app)
      .post("/api/v1/flags")
      .set("Authorization", `Bearer ${managementKey}`)
      .send({
        key: "checkout-v2",
        name: "  Checkout v2  ",
        description: "New checkout flow",
        defaultValue: false,
        rolloutPercentage: 25,
        rules: [
          {
            conditions: [
              { attribute: "country", operator: "in", values: ["DE", "FR"] },
              { attribute: "plan", operator: "equals", values: ["pro"] },
            ],
          },
          { conditions: [] },
          {
            conditions: [
              { attribute: "legacy", operator: "not_equals", values: ["true"] },
              { attribute: "segment", operator: "not_in", values: ["beta", "internal"] },
            ],
          },
        ],
      })
      .expect(201);

    const body = response.body as {
      id: string;
      name: string;
      description: string;
      defaultValue: boolean;
      rolloutPercentage: number;
      rules: Array<{ id: string; conditions: Array<Record<string, unknown>> }>;
      archivedAt: null;
    };
    expect(body.id).toMatch(UUID_PATTERN);
    expect(body.name).toBe("Checkout v2");
    expect(body.description).toBe("New checkout flow");
    expect(body.defaultValue).toBe(false);
    expect(body.rolloutPercentage).toBe(25);
    expect(body.archivedAt).toBeNull();
    expect(body.rules).toHaveLength(3);
    for (const rule of body.rules) {
      expect(rule.id).toMatch(UUID_PATTERN);
      expect(Object.keys(rule).sort()).toEqual(["conditions", "id"]);
    }
    expect(new Set(body.rules.map((rule) => rule.id)).size).toBe(3);
    expect(body.rules[0]?.conditions).toEqual([
      { attribute: "country", operator: "in", values: ["DE", "FR"] },
      { attribute: "plan", operator: "equals", values: ["pro"] },
    ]);
    expect(body.rules[1]?.conditions).toEqual([]);
    expect(body.rules[2]?.conditions).toEqual([
      { attribute: "legacy", operator: "not_equals", values: ["true"] },
      { attribute: "segment", operator: "not_in", values: ["beta", "internal"] },
    ]);

    const stored = await prisma.flag.findUniqueOrThrow({
      where: { id: body.id },
      include: {
        rules: {
          orderBy: { position: "asc" },
          include: { conditions: { orderBy: { position: "asc" } } },
        },
      },
    });
    expect(stored.rules.map((rule) => rule.position)).toEqual([0, 1, 2]);
    expect(stored.rules.map((rule) => rule.id)).toEqual(body.rules.map((rule) => rule.id));
    expect(stored.rules[0]?.conditions.map((condition) => condition.position)).toEqual([0, 1]);
    expect(stored.rules[0]?.conditions[0]?.values).toEqual(["DE", "FR"]);
    expect(stored.rules[1]?.conditions).toEqual([]);
    expect(stored.rules[2]?.conditions.map((condition) => condition.position)).toEqual([0, 1]);

    const audit = await prisma.auditLog.findFirstOrThrow();
    expect(audit.action).toBe("created");
    expect(audit.changes).toEqual({
      name: { from: null, to: "Checkout v2" },
      description: { from: null, to: "New checkout flow" },
      defaultValue: { from: null, to: false },
      rolloutPercentage: { from: null, to: 25 },
      rules: { from: null, to: body.rules },
    });
  });

  it("reads active and archived flags by id and returns 404 for unknown ids", async () => {
    const { logger } = captureLogger();
    const app = createApp({ logger, prisma });

    const created = await request(app)
      .post("/api/v1/flags")
      .set("Authorization", `Bearer ${managementKey}`)
      .send({
        key: "readable-flag",
        defaultValue: true,
        rules: [{ conditions: [{ attribute: "plan", operator: "equals", values: ["pro"] }] }],
      })
      .expect(201);

    const active = await request(app)
      .get(`/api/v1/flags/${created.body.id as string}`)
      .set("Authorization", `Bearer ${managementKey}`)
      .expect(200);
    expect(active.body).toEqual(created.body);

    const archivedAt = new Date("2026-12-22T10:00:00.000Z");
    await prisma.flag.update({
      where: { id: created.body.id as string },
      data: { archivedAt },
    });

    const archived = await request(app)
      .get(`/api/v1/flags/${created.body.id as string}`)
      .set("Authorization", `Bearer ${managementKey}`)
      .expect(200);
    expect(archived.body.archivedAt).toBe(archivedAt.toISOString());
    expect(archived.body.key).toBe("readable-flag");
    expect(archived.body.rules).toEqual(created.body.rules);

    const unknown = await request(app)
      .get(`/api/v1/flags/${randomUUID()}`)
      .set("Authorization", `Bearer ${managementKey}`)
      .expect(404);
    expect(unknown.body).toEqual(NOT_FOUND_BODY);

    const malformed = await request(app)
      .get("/api/v1/flags/not-a-uuid")
      .set("Authorization", `Bearer ${managementKey}`)
      .expect(404);
    expect(malformed.body).toEqual(NOT_FOUND_BODY);
  });

  it("rejects duplicate flag keys with 400 validation_error and writes no audit entry", async () => {
    const { logger } = captureLogger();
    const app = createApp({ logger, prisma });

    await request(app)
      .post("/api/v1/flags")
      .set("Authorization", `Bearer ${managementKey}`)
      .send({ key: "duplicate-flag", defaultValue: false })
      .expect(201);

    const duplicate = await request(app)
      .post("/api/v1/flags")
      .set("Authorization", `Bearer ${managementKey}`)
      .send({ key: "duplicate-flag", defaultValue: true })
      .expect(400);

    expect(duplicate.body).toMatchObject({
      error: {
        code: "validation_error",
        message: "Request validation failed.",
      },
    });
    const issues = duplicate.body.error.details.issues as Array<{ path: string; message: string }>;
    expect(issues).toContainEqual({ path: "key", message: "Flag key already exists." });

    await expect(prisma.flag.count()).resolves.toBe(1);
    await expect(prisma.auditLog.count()).resolves.toBe(1);
  });

  it("rejects invalid create bodies with 400 validation_error and details.issues", async () => {
    const { logger } = captureLogger();
    const app = createApp({ logger, prisma });

    const validCondition = { attribute: "plan", operator: "equals", values: ["pro"] };
    const cases: Array<{
      label: string;
      send: unknown;
      expectedPath?: string;
      messageIncludes?: string;
    }> = [
      { label: "empty object", send: {}, expectedPath: "key" },
      { label: "missing key", send: { defaultValue: false }, expectedPath: "key" },
      { label: "empty key", send: { key: "", defaultValue: false }, expectedPath: "key" },
      { label: "uppercase key", send: { key: "New-Checkout", defaultValue: false }, expectedPath: "key" },
      { label: "key starting with digit", send: { key: "1flag", defaultValue: false }, expectedPath: "key" },
      { label: "key with invalid character", send: { key: "new.checkout", defaultValue: false }, expectedPath: "key" },
      { label: "65-character key", send: { key: `a${"b".repeat(64)}`, defaultValue: false }, expectedPath: "key" },
      { label: "non-string key", send: { key: 123, defaultValue: false }, expectedPath: "key" },
      { label: "missing defaultValue", send: { key: "valid-key" }, expectedPath: "defaultValue" },
      { label: "string defaultValue", send: { key: "valid-key", defaultValue: "true" }, expectedPath: "defaultValue" },
      { label: "null defaultValue", send: { key: "valid-key", defaultValue: null }, expectedPath: "defaultValue" },
      { label: "numeric defaultValue", send: { key: "valid-key", defaultValue: 1 }, expectedPath: "defaultValue" },
      { label: "non-string name", send: { key: "valid-key", defaultValue: false, name: 42 }, expectedPath: "name" },
      {
        label: "overlong name",
        send: { key: "valid-key", defaultValue: false, name: "a".repeat(121) },
        expectedPath: "name",
        messageIncludes: "120",
      },
      {
        label: "overlong description",
        send: { key: "valid-key", defaultValue: false, description: "a".repeat(501) },
        expectedPath: "description",
        messageIncludes: "500",
      },
      {
        label: "non-string description",
        send: { key: "valid-key", defaultValue: false, description: 42 },
        expectedPath: "description",
      },
      {
        label: "negative rollout",
        send: { key: "valid-key", defaultValue: false, rolloutPercentage: -1 },
        expectedPath: "rolloutPercentage",
      },
      {
        label: "rollout above 100",
        send: { key: "valid-key", defaultValue: false, rolloutPercentage: 101 },
        expectedPath: "rolloutPercentage",
      },
      {
        label: "fractional rollout",
        send: { key: "valid-key", defaultValue: false, rolloutPercentage: 50.5 },
        expectedPath: "rolloutPercentage",
      },
      {
        label: "string rollout",
        send: { key: "valid-key", defaultValue: false, rolloutPercentage: "50" },
        expectedPath: "rolloutPercentage",
      },
      {
        label: "null rollout",
        send: { key: "valid-key", defaultValue: false, rolloutPercentage: null },
        expectedPath: "rolloutPercentage",
      },
      {
        label: "non-array rules",
        send: { key: "valid-key", defaultValue: false, rules: {} },
        expectedPath: "rules",
      },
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
      {
        label: "rule missing conditions",
        send: { key: "valid-key", defaultValue: false, rules: [{}] },
        expectedPath: "rules.0.conditions",
      },
      {
        label: "server-managed rule id",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: [{ id: randomUUID(), conditions: [] }],
        },
        expectedPath: "rules.0",
        messageIncludes: "id",
      },
      {
        label: "rule with unknown field",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: [{ conditions: [], priority: 1 }],
        },
        expectedPath: "rules.0",
        messageIncludes: "priority",
      },
      {
        label: "21 conditions",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: [{ conditions: Array.from({ length: 21 }, () => validCondition) }],
        },
        expectedPath: "rules.0.conditions",
        messageIncludes: "20",
      },
      {
        label: "invalid attribute name",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: [{ conditions: [{ ...validCondition, attribute: "bad-name" }] }],
        },
        expectedPath: "rules.0.conditions.0.attribute",
      },
      {
        label: "attribute starting with digit",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: [{ conditions: [{ ...validCondition, attribute: "1plan" }] }],
        },
        expectedPath: "rules.0.conditions.0.attribute",
      },
      {
        label: "65-character attribute",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: [{ conditions: [{ ...validCondition, attribute: "a".repeat(65) }] }],
        },
        expectedPath: "rules.0.conditions.0.attribute",
      },
      {
        label: "invalid operator",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: [{ conditions: [{ ...validCondition, operator: "contains" }] }],
        },
        expectedPath: "rules.0.conditions.0.operator",
      },
      {
        label: "non-array values",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: [{ conditions: [{ ...validCondition, values: "pro" }] }],
        },
        expectedPath: "rules.0.conditions.0.values",
      },
      {
        label: "empty condition value",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: [{ conditions: [{ ...validCondition, values: [""] }] }],
        },
        expectedPath: "rules.0.conditions.0.values.0",
      },
      {
        label: "257-character condition value",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: [{ conditions: [{ ...validCondition, values: ["a".repeat(257)] }] }],
        },
        expectedPath: "rules.0.conditions.0.values.0",
        messageIncludes: "256",
      },
      {
        label: "equals with two values",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: [{ conditions: [{ ...validCondition, values: ["pro", "team"] }] }],
        },
        expectedPath: "rules.0.conditions.0.values",
        messageIncludes: "exactly one",
      },
      {
        label: "not_equals with zero values",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: [{ conditions: [{ ...validCondition, operator: "not_equals", values: [] }] }],
        },
        expectedPath: "rules.0.conditions.0.values",
        messageIncludes: "exactly one",
      },
      {
        label: "in with zero values",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: [{ conditions: [{ ...validCondition, operator: "in", values: [] }] }],
        },
        expectedPath: "rules.0.conditions.0.values",
        messageIncludes: "between 1 and 50",
      },
      {
        label: "not_in with 51 values",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: [
            {
              conditions: [
                {
                  ...validCondition,
                  operator: "not_in",
                  values: Array.from({ length: 51 }, (_value, index) => `v${index}`),
                },
              ],
            },
          ],
        },
        expectedPath: "rules.0.conditions.0.values",
        messageIncludes: "between 1 and 50",
      },
      {
        label: "condition with unknown field",
        send: {
          key: "valid-key",
          defaultValue: false,
          rules: [{ conditions: [{ ...validCondition, extra: true }] }],
        },
        expectedPath: "rules.0.conditions.0",
        messageIncludes: "extra",
      },
      {
        label: "unknown top-level field",
        send: { key: "valid-key", defaultValue: false, extra: true },
        messageIncludes: "extra",
      },
      {
        label: "server-managed id",
        send: { key: "valid-key", defaultValue: false, id: randomUUID() },
        messageIncludes: "id",
      },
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
      {
        label: "server-managed archivedAt",
        send: { key: "valid-key", defaultValue: false, archivedAt: null },
        messageIncludes: "archivedAt",
      },
      { label: "array body", send: [{ key: "valid-key", defaultValue: false }] },
    ];

    for (const testCase of cases) {
      const response = await request(app)
        .post("/api/v1/flags")
        .set("Authorization", `Bearer ${managementKey}`)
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

    await expect(prisma.flag.count()).resolves.toBe(0);
    await expect(prisma.auditLog.count()).resolves.toBe(0);
  });

  it("accepts flag name and description normalization boundaries", async () => {
    const { logger } = captureLogger();
    const app = createApp({ logger, prisma });

    const maxName = "n".repeat(120);
    const maxDescription = "d".repeat(500);
    const response = await request(app)
      .post("/api/v1/flags")
      .set("Authorization", `Bearer ${managementKey}`)
      .send({
        key: "boundary-flag",
        name: `  ${maxName}  `,
        description: maxDescription,
        defaultValue: false,
        rolloutPercentage: 100,
        rules: [
          {
            conditions: [
              {
                attribute: "segment",
                operator: "in",
                values: Array.from({ length: 50 }, (_value, index) => `v${index}`),
              },
            ],
          },
        ],
      })
      .expect(201);

    expect(response.body.name).toBe(maxName);
    expect(response.body.description).toBe(maxDescription);
    expect(response.body.rolloutPercentage).toBe(100);
    expect(response.body.rules[0].conditions[0].values).toHaveLength(50);

    const blankName = await request(app)
      .post("/api/v1/flags")
      .set("Authorization", `Bearer ${managementKey}`)
      .send({ key: "blank-name-flag", name: "   ", description: null, defaultValue: true })
      .expect(201);
    expect(blankName.body.name).toBeNull();
    expect(blankName.body.description).toBeNull();
  });

  it("requires a valid Management key and rejects missing, Evaluation, and revoked keys", async () => {
    const { logger } = captureLogger();
    const app = createApp({ logger, prisma });

    const evaluationKey = generateApiKey("evaluation");
    await prisma.apiKey.create({
      data: { type: "evaluation", name: "Checkout Service", keyHash: hashApiKey(evaluationKey) },
    });

    const payload = { key: "auth-flag", defaultValue: true };

    const missingCreateAuth = await request(app).post("/api/v1/flags").send(payload).expect(401);
    expect(missingCreateAuth.body).toEqual(UNAUTHORIZED_BODY);

    const wrongCreateKeyType = await request(app)
      .post("/api/v1/flags")
      .set("Authorization", `Bearer ${evaluationKey}`)
      .send(payload)
      .expect(403);
    expect(wrongCreateKeyType.body).toEqual(FORBIDDEN_KEY_TYPE_BODY);

    const missingReadAuth = await request(app)
      .get(`/api/v1/flags/${randomUUID()}`)
      .expect(401);
    expect(missingReadAuth.body).toEqual(UNAUTHORIZED_BODY);

    const wrongReadKeyType = await request(app)
      .get(`/api/v1/flags/${randomUUID()}`)
      .set("Authorization", `Bearer ${evaluationKey}`)
      .expect(403);
    expect(wrongReadKeyType.body).toEqual(FORBIDDEN_KEY_TYPE_BODY);

    await prisma.apiKey.updateMany({
      where: { keyHash: managementKeyHash },
      data: { revokedAt: new Date() },
    });

    const revokedCreate = await request(app)
      .post("/api/v1/flags")
      .set("Authorization", `Bearer ${managementKey}`)
      .send(payload)
      .expect(401);
    expect(revokedCreate.body).toEqual(UNAUTHORIZED_BODY);

    const revokedRead = await request(app)
      .get(`/api/v1/flags/${randomUUID()}`)
      .set("Authorization", `Bearer ${managementKey}`)
      .expect(401);
    expect(revokedRead.body).toEqual(UNAUTHORIZED_BODY);

    await expect(prisma.flag.count()).resolves.toBe(0);
    await expect(prisma.auditLog.count()).resolves.toBe(0);
  });

  it("rolls back the flag when the audit insert fails", async () => {
    const { logger, lines } = captureLogger();
    const app = createApp({ logger, prisma });

    await prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION ff_fail_audit_insert() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'audit insert failed';
      END;
      $$ LANGUAGE plpgsql
    `);
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER ff_fail_audit_insert
      BEFORE INSERT ON "audit_logs"
      FOR EACH ROW EXECUTE FUNCTION ff_fail_audit_insert()
    `);

    try {
      const response = await request(app)
        .post("/api/v1/flags")
        .set("Authorization", `Bearer ${managementKey}`)
        .send({ key: "atomic-flag", defaultValue: true })
        .expect(503);

      expect(response.body).toEqual({
        error: {
          code: "service_unavailable",
          message: "Service unavailable.",
          details: null,
        },
      });
      expect(JSON.stringify(response.body)).not.toContain("audit insert failed");
      expect(lines.join("")).not.toContain("audit insert failed");

      await expect(prisma.flag.count()).resolves.toBe(0);
      await expect(prisma.targetingRule.count()).resolves.toBe(0);
      await expect(prisma.auditLog.count()).resolves.toBe(0);
    } finally {
      await prisma.$executeRawUnsafe(
        'DROP TRIGGER IF EXISTS ff_fail_audit_insert ON "audit_logs"',
      );
      await prisma.$executeRawUnsafe("DROP FUNCTION IF EXISTS ff_fail_audit_insert()");
    }
  });

  it("leaves no audit entry when the flag write fails", async () => {
    const { logger } = captureLogger();
    const app = createApp({ logger, prisma });

    await prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION ff_fail_flag_insert() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'flag insert failed';
      END;
      $$ LANGUAGE plpgsql
    `);
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER ff_fail_flag_insert
      BEFORE INSERT ON "flags"
      FOR EACH ROW EXECUTE FUNCTION ff_fail_flag_insert()
    `);

    try {
      const response = await request(app)
        .post("/api/v1/flags")
        .set("Authorization", `Bearer ${managementKey}`)
        .send({ key: "failed-flag", defaultValue: false })
        .expect(503);

      expect(response.body).toEqual({
        error: {
          code: "service_unavailable",
          message: "Service unavailable.",
          details: null,
        },
      });
      expect(JSON.stringify(response.body)).not.toContain("flag insert failed");

      await expect(prisma.flag.count()).resolves.toBe(0);
      await expect(prisma.targetingRule.count()).resolves.toBe(0);
      await expect(prisma.auditLog.count()).resolves.toBe(0);
    } finally {
      await prisma.$executeRawUnsafe(
        'DROP TRIGGER IF EXISTS ff_fail_flag_insert ON "flags"',
      );
      await prisma.$executeRawUnsafe("DROP FUNCTION IF EXISTS ff_fail_flag_insert()");
    }
  });
});
