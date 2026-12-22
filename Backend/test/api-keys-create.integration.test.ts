import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { generateApiKey, hashApiKey } from "../src/lib/api-keys.ts";
import { createLogger } from "../src/lib/logger.ts";
import { createMigratedTestDatabase, type MigratedTestDatabase } from "./helpers/test-database.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MANAGEMENT_KEY_PATTERN = /^ffm_[A-Za-z0-9_-]{43}$/;
const EVALUATION_KEY_PATTERN = /^ffe_[A-Za-z0-9_-]{43}$/;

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

describe("M1.6 create API keys", () => {
  let database: MigratedTestDatabase;
  let prisma: PrismaClient;
  let managementKey: string;
  let managementKeyHash: string;

  beforeAll(async () => {
    database = await createMigratedTestDatabase("ff_m16");
    prisma = database.prisma;
  }, 120_000);

  afterAll(async () => {
    if (database) {
      await database.drop();
    }
  }, 60_000);

  beforeEach(async () => {
    await prisma.auditLog.deleteMany();
    await prisma.apiKey.deleteMany();

    managementKey = generateApiKey("management");
    managementKeyHash = hashApiKey(managementKey);
    await prisma.apiKey.create({
      data: { type: "management", name: "Operations", keyHash: managementKeyHash },
    });
  });

  it("issues an Evaluation key, returns plaintext once, and stores only its SHA-256 hash", async () => {
    const { logger, lines } = captureLogger();
    const app = createApp({ logger, prisma });

    const response = await request(app)
      .post("/api/v1/api-keys")
      .set("Authorization", `Bearer ${managementKey}`)
      .send({ type: "evaluation", name: "  Checkout Service  " })
      .expect(201);

    const body = response.body as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["createdAt", "id", "key", "name", "revokedAt", "type"]);
    expect(body.id).toMatch(UUID_PATTERN);
    expect(body.type).toBe("evaluation");
    expect(body.name).toBe("Checkout Service");
    expect(body.revokedAt).toBeNull();
    expect(body.key).toEqual(expect.stringMatching(EVALUATION_KEY_PATTERN));
    expect(typeof body.createdAt).toBe("string");

    const apiKey = body.key as string;
    const keyHash = hashApiKey(apiKey);
    const stored = await prisma.apiKey.findUniqueOrThrow({ where: { keyHash } });
    expect(stored.id).toBe(body.id);
    expect(stored.type).toBe("evaluation");
    expect(stored.name).toBe("Checkout Service");
    expect(stored.revokedAt).toBeNull();
    expect(stored.createdAt.toISOString()).toBe(body.createdAt);
    expect(stored.keyHash).toBe(keyHash);

    const serializedBody = JSON.stringify(response.body);
    expect(serializedBody).not.toContain(keyHash);
    expect(serializedBody).not.toContain("keyHash");

    const persistedRows = await prisma.$queryRaw<Array<{ row: string }>>`
      SELECT row_to_json(k)::text AS row FROM "api_keys" AS k
    `;
    expect(persistedRows.some((row) => row.row.includes(apiKey))).toBe(false);
    expect(persistedRows.some((row) => row.row.includes(keyHash))).toBe(true);
    await expect(prisma.auditLog.count()).resolves.toBe(0);

    const output = lines.join("");
    expect(output).not.toContain(managementKey);
    expect(output).not.toContain(managementKeyHash);
    expect(output).not.toContain(apiKey);
    expect(output).not.toContain(keyHash);

    await request(app)
      .post("/api/v1/evaluate")
      .set("Authorization", `Bearer ${apiKey}`)
      .send({ flagKey: "new-checkout", context: { userId: "user-1042" } })
      .expect(200)
      .expect({ flagKey: "new-checkout", enabled: false, reason: "FLAG_NOT_FOUND" });

    const wrongRoute = await request(app)
      .get("/api/v1/flags")
      .set("Authorization", `Bearer ${apiKey}`)
      .expect(403);
    expect(wrongRoute.body).toEqual(FORBIDDEN_KEY_TYPE_BODY);
  });

  it("issues Management keys and normalizes the optional name", async () => {
    const { logger } = captureLogger();
    const app = createApp({ logger, prisma });
    const maxLengthName = "a".repeat(120);

    const cases: Array<{ label: string; payload: Record<string, unknown>; expectedName: string | null }> = [
      { label: "trimmed name", payload: { type: "management", name: "  Release Bot  " }, expectedName: "Release Bot" },
      { label: "null name", payload: { type: "management", name: null }, expectedName: null },
      { label: "whitespace name", payload: { type: "management", name: "   " }, expectedName: null },
      { label: "omitted name", payload: { type: "management" }, expectedName: null },
      {
        label: "120-character name",
        payload: { type: "management", name: `  ${maxLengthName}  ` },
        expectedName: maxLengthName,
      },
    ];

    const issuedKeys: string[] = [];
    for (const testCase of cases) {
      const response = await request(app)
        .post("/api/v1/api-keys")
        .set("Authorization", `Bearer ${managementKey}`)
        .send(testCase.payload)
        .expect(201);

      expect(response.body, testCase.label).toMatchObject({
        type: "management",
        name: testCase.expectedName,
        revokedAt: null,
      });
      expect(response.body.id, testCase.label).toMatch(UUID_PATTERN);
      expect(response.body.key, testCase.label).toEqual(expect.stringMatching(MANAGEMENT_KEY_PATTERN));
      expect(response.body.createdAt, testCase.label).toEqual(expect.any(String));

      const stored = await prisma.apiKey.findUniqueOrThrow({
        where: { keyHash: hashApiKey(response.body.key) },
      });
      expect(stored.type, testCase.label).toBe("management");
      expect(stored.name, testCase.label).toBe(testCase.expectedName);
      issuedKeys.push(response.body.key as string);
    }

    expect(new Set(issuedKeys).size).toBe(cases.length);
    await expect(prisma.apiKey.count()).resolves.toBe(cases.length + 1);
    await expect(prisma.auditLog.count()).resolves.toBe(0);

    const issuedManagementKey = issuedKeys[0];
    if (!issuedManagementKey) {
      throw new Error("Expected at least one issued Management key");
    }
    await request(app)
      .get("/api/v1/flags")
      .set("Authorization", `Bearer ${issuedManagementKey}`)
      .expect(404);
  });

  it("rejects invalid create bodies with 400 validation_error and details.issues", async () => {
    const { logger } = captureLogger();
    const app = createApp({ logger, prisma });
    const before = await prisma.apiKey.count();

    const cases: Array<{
      label: string;
      send?: Record<string, unknown> | unknown[];
      expectedPath?: string;
      messageIncludes?: string;
    }> = [
      { label: "missing type", send: {}, expectedPath: "type" },
      { label: "unknown type", send: { type: "admin" }, expectedPath: "type" },
      { label: "wrong-cased type", send: { type: "Evaluation" }, expectedPath: "type" },
      { label: "non-string type", send: { type: 123 }, expectedPath: "type" },
      { label: "non-string name", send: { type: "evaluation", name: 42 }, expectedPath: "name" },
      {
        label: "overlong name",
        send: { type: "evaluation", name: "a".repeat(121) },
        expectedPath: "name",
        messageIncludes: "120",
      },
      {
        label: "unknown field",
        send: { type: "evaluation", extra: true },
        messageIncludes: "extra",
      },
      {
        label: "server-managed id",
        send: { type: "evaluation", id: randomUUID() },
        messageIncludes: "id",
      },
      {
        label: "server-managed revokedAt",
        send: { type: "evaluation", revokedAt: "2026-01-01T00:00:00.000Z" },
        messageIncludes: "revokedAt",
      },
      {
        label: "server-managed createdAt",
        send: { type: "evaluation", createdAt: "2026-01-01T00:00:00.000Z" },
        messageIncludes: "createdAt",
      },
      {
        label: "plaintext key field",
        send: { type: "evaluation", key: "ffe_not-allowed" },
        messageIncludes: "key",
      },
      {
        label: "key hash field",
        send: { type: "evaluation", keyHash: "a".repeat(64) },
        messageIncludes: "keyHash",
      },
      { label: "array body", send: [{ type: "evaluation" }] },
    ];

    for (const testCase of cases) {
      const response = await request(app)
        .post("/api/v1/api-keys")
        .set("Authorization", `Bearer ${managementKey}`)
        .send(testCase.send ?? {})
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
      expect(JSON.stringify(response.body), testCase.label).not.toMatch(/ff[me]_/);
    }

    const emptyBodyResponse = await request(app)
      .post("/api/v1/api-keys")
      .set("Authorization", `Bearer ${managementKey}`)
      .expect(400);
    expect(emptyBodyResponse.body.error.code).toBe("validation_error");
    expect(emptyBodyResponse.body.error.details.issues.length).toBeGreaterThan(0);

    await expect(prisma.apiKey.count()).resolves.toBe(before);
    await expect(prisma.auditLog.count()).resolves.toBe(0);
  });

  it("requires a valid Management key and rejects Evaluation and revoked keys", async () => {
    const { logger } = captureLogger();
    const app = createApp({ logger, prisma });
    const before = await prisma.apiKey.count();

    const evaluationKey = generateApiKey("evaluation");
    await prisma.apiKey.create({
      data: { type: "evaluation", name: "Checkout Service", keyHash: hashApiKey(evaluationKey) },
    });

    const missingAuth = await request(app)
      .post("/api/v1/api-keys")
      .send({ type: "evaluation" })
      .expect(401);
    expect(missingAuth.body).toEqual(UNAUTHORIZED_BODY);

    const wrongKeyType = await request(app)
      .post("/api/v1/api-keys")
      .set("Authorization", `Bearer ${evaluationKey}`)
      .send({ type: "evaluation" })
      .expect(403);
    expect(wrongKeyType.body).toEqual(FORBIDDEN_KEY_TYPE_BODY);

    await prisma.apiKey.updateMany({
      where: { keyHash: managementKeyHash },
      data: { revokedAt: new Date() },
    });
    const revokedManagementKey = await request(app)
      .post("/api/v1/api-keys")
      .set("Authorization", `Bearer ${managementKey}`)
      .send({ type: "evaluation" })
      .expect(401);
    expect(revokedManagementKey.body).toEqual(UNAUTHORIZED_BODY);

    await expect(prisma.apiKey.count()).resolves.toBe(before + 1);
  });

  it("returns 503 service_unavailable without leaking details when the key insert fails", async () => {
    const { logger, lines } = captureLogger();
    const failingPrisma = {
      apiKey: {
        findUnique: async () => ({
          id: randomUUID(),
          type: "management",
          name: "Operations",
          revokedAt: null,
        }),
        create: async () => {
          throw new Error("database secret detail");
        },
      },
    } as unknown as PrismaClient;
    const app = createApp({ logger, prisma: failingPrisma });

    const response = await request(app)
      .post("/api/v1/api-keys")
      .set("Authorization", `Bearer ${managementKey}`)
      .send({ type: "evaluation", name: "Checkout Service" })
      .expect(503);

    expect(response.body).toEqual({
      error: {
        code: "service_unavailable",
        message: "Service unavailable.",
        details: null,
      },
    });
    const serializedBody = JSON.stringify(response.body);
    expect(serializedBody).not.toContain("database secret detail");
    expect(serializedBody).not.toMatch(/ffe_/);

    const output = lines.join("");
    expect(output).not.toContain("database secret detail");
    expect(output).not.toContain(managementKey);
    expect(output).not.toMatch(/ff[me]_[A-Za-z0-9_-]{43}/);
  });
});
