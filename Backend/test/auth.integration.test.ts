import type { PrismaClient } from "@prisma/client";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { createApiKeyAuth, getAuthenticatedApiKey } from "../src/auth.ts";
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

describe("M1.5 API key authentication", () => {
  let database: MigratedTestDatabase;
  let prisma: PrismaClient;
  let managementKey: string;
  let managementKeyId: string;
  let evaluationKey: string;
  let evaluationKeyId: string;
  let managementKeyHash: string;
  let evaluationKeyHash: string;

  beforeAll(async () => {
    database = await createMigratedTestDatabase("ff_m15");
    prisma = database.prisma;
  }, 120_000);

  afterAll(async () => {
    if (database) {
      await database.drop();
    }
  }, 60_000);

  beforeEach(async () => {
    await prisma.apiKey.deleteMany();

    managementKey = generateApiKey("management");
    managementKeyHash = hashApiKey(managementKey);
    const managementRecord = await prisma.apiKey.create({
      data: { type: "management", name: "Operations", keyHash: managementKeyHash },
      select: { id: true },
    });
    managementKeyId = managementRecord.id;

    evaluationKey = generateApiKey("evaluation");
    evaluationKeyHash = hashApiKey(evaluationKey);
    const evaluationRecord = await prisma.apiKey.create({
      data: { type: "evaluation", name: "Checkout Service", keyHash: evaluationKeyHash },
      select: { id: true },
    });
    evaluationKeyId = evaluationRecord.id;
  });

  it("authenticates a valid Management key and exposes its identity to the next handler", async () => {
    const { logger } = captureLogger();
    const probe = express();
    probe.use("/protected", createApiKeyAuth(prisma, "management"));
    probe.get("/protected", (_req, res) => {
      res.json(getAuthenticatedApiKey(res));
    });

    const response = await request(probe)
      .get("/protected")
      .set("Authorization", `Bearer ${managementKey}`)
      .expect(200);

    expect(response.body).toEqual({
      id: managementKeyId,
      type: "management",
      name: "Operations",
    });
    expect(response.headers.authorization).toBeUndefined();

    const app = createApp({ logger, prisma });
    for (const path of ["/api/v1/flags", "/api/v1/api-keys", "/api/v1/audit-logs"]) {
      const groupResponse = await request(app)
        .get(path)
        .set("Authorization", `Bearer ${managementKey}`)
        .expect(404);
      expect(groupResponse.body.error.code).toBe("not_found");
    }
  });

  it("authenticates a valid Evaluation key on the evaluation route and attaches its identity", async () => {
    const { logger } = captureLogger();
    const probe = express();
    probe.use("/protected", createApiKeyAuth(prisma, "evaluation"));
    probe.get("/protected", (_req, res) => {
      res.json(getAuthenticatedApiKey(res));
    });

    const response = await request(probe)
      .get("/protected")
      .set("Authorization", `Bearer ${evaluationKey}`)
      .expect(200);

    expect(response.body).toEqual({
      id: evaluationKeyId,
      type: "evaluation",
      name: "Checkout Service",
    });

    const app = createApp({ logger, prisma });
    const evaluationResponse = await request(app)
      .post("/api/v1/evaluate")
      .set("Authorization", `Bearer ${evaluationKey}`)
      .send({ flagKey: "new-checkout", context: { userId: "user-1042" } })
      .expect(200);
    expect(evaluationResponse.body).toEqual({
      flagKey: "new-checkout",
      enabled: false,
      reason: "FLAG_NOT_FOUND",
    });
  });

  it("returns 401 unauthorized for missing, malformed, and unknown keys on every protected route group", async () => {
    const { logger, lines } = captureLogger();
    const app = createApp({ logger, prisma });

    const unknownManagementKey = generateApiKey("management");
    const unknownEvaluationKey = generateApiKey("evaluation");

    const cases: Array<{ label: string; authorization?: string }> = [
      { label: "missing header" },
      { label: "wrong scheme", authorization: `Basic ${managementKey}` },
      { label: "missing token", authorization: "Bearer" },
      { label: "blank token", authorization: "Bearer   " },
      { label: "extra token segments", authorization: `Bearer ${managementKey} extra` },
      { label: "wrong scheme word", authorization: `Token ${managementKey}` },
      { label: "non-key token", authorization: "Bearer not-a-feature-flag-key" },
      { label: "truncated prefix key", authorization: "Bearer ffm_short" },
      { label: "unknown Management key", authorization: `Bearer ${unknownManagementKey}` },
      { label: "unknown Evaluation key", authorization: `Bearer ${unknownEvaluationKey}` },
    ];

    const protectedRequests = [
      () => request(app).get("/api/v1/flags"),
      () => request(app).get("/api/v1/api-keys"),
      () => request(app).get("/api/v1/audit-logs"),
      () =>
        request(app)
          .post("/api/v1/evaluate")
          .send({ flagKey: "new-checkout", context: { userId: "user-1042" } }),
    ];

    for (const testCase of cases) {
      for (const makeRequest of protectedRequests) {
        const pending = makeRequest();
        if (testCase.authorization !== undefined) {
          pending.set("Authorization", testCase.authorization);
        }
        const response = await pending.expect(401);
        expect(response.body, testCase.label).toEqual(UNAUTHORIZED_BODY);
      }
    }

    const output = lines.join("");
    expect(output).not.toContain(managementKey);
    expect(output).not.toContain(evaluationKey);
    expect(output).not.toContain(unknownManagementKey);
    expect(output).not.toContain(unknownEvaluationKey);
    expect(output).not.toContain(managementKeyHash);
    expect(output).not.toContain(evaluationKeyHash);
  });

  it("returns 401 unauthorized for revoked keys immediately, including on the wrong route group", async () => {
    const { logger } = captureLogger();
    const app = createApp({ logger, prisma });

    await request(app)
      .get("/api/v1/flags")
      .set("Authorization", `Bearer ${managementKey}`)
      .expect(404);

    await prisma.apiKey.update({
      where: { id: managementKeyId },
      data: { revokedAt: new Date() },
    });
    await prisma.apiKey.update({
      where: { id: evaluationKeyId },
      data: { revokedAt: new Date() },
    });

    const managementOwnGroup = await request(app)
      .get("/api/v1/flags")
      .set("Authorization", `Bearer ${managementKey}`)
      .expect(401);
    expect(managementOwnGroup.body).toEqual(UNAUTHORIZED_BODY);

    const managementWrongGroup = await request(app)
      .post("/api/v1/evaluate")
      .set("Authorization", `Bearer ${managementKey}`)
      .send({ flagKey: "new-checkout", context: { userId: "user-1042" } })
      .expect(401);
    expect(managementWrongGroup.body).toEqual(UNAUTHORIZED_BODY);

    const evaluationOwnGroup = await request(app)
      .post("/api/v1/evaluate")
      .set("Authorization", `Bearer ${evaluationKey}`)
      .send({ flagKey: "new-checkout", context: { userId: "user-1042" } })
      .expect(401);
    expect(evaluationOwnGroup.body).toEqual(UNAUTHORIZED_BODY);

    const evaluationWrongGroup = await request(app)
      .get("/api/v1/flags")
      .set("Authorization", `Bearer ${evaluationKey}`)
      .expect(401);
    expect(evaluationWrongGroup.body).toEqual(UNAUTHORIZED_BODY);
  });

  it("returns 403 forbidden_key_type when a valid key is used on the wrong route group", async () => {
    const { logger, lines } = captureLogger();
    const app = createApp({ logger, prisma });

    for (const path of ["/api/v1/flags", "/api/v1/api-keys", "/api/v1/audit-logs"]) {
      const response = await request(app)
        .get(path)
        .set("Authorization", `Bearer ${evaluationKey}`)
        .expect(403);
      expect(response.body).toEqual(FORBIDDEN_KEY_TYPE_BODY);
      expect(JSON.stringify(response.body)).not.toContain(evaluationKey);
      expect(JSON.stringify(response.body)).not.toContain(evaluationKeyHash);
    }

    const evaluationRoute = await request(app)
      .post("/api/v1/evaluate")
      .set("Authorization", `Bearer ${managementKey}`)
      .send({ flagKey: "new-checkout", context: { userId: "user-1042" } })
      .expect(403);
    expect(evaluationRoute.body).toEqual(FORBIDDEN_KEY_TYPE_BODY);
    expect(JSON.stringify(evaluationRoute.body)).not.toContain(managementKey);
    expect(JSON.stringify(evaluationRoute.body)).not.toContain(managementKeyHash);

    const output = lines.join("");
    expect(output).not.toContain(managementKey);
    expect(output).not.toContain(evaluationKey);
    expect(output).not.toContain(managementKeyHash);
    expect(output).not.toContain(evaluationKeyHash);
  });

  it("looks keys up by SHA-256 hash and stores no plaintext key", async () => {
    const stored = await prisma.apiKey.findMany({
      select: { id: true, keyHash: true, type: true },
      orderBy: { id: "asc" },
    });
    expect(stored.map((row) => row.keyHash).sort()).toEqual([managementKeyHash, evaluationKeyHash].sort());
    expect(stored.some((row) => row.keyHash === managementKey || row.keyHash === evaluationKey)).toBe(false);

    const { logger, lines } = captureLogger();
    const app = createApp({ logger, prisma });
    await request(app)
      .get("/api/v1/flags")
      .set("Authorization", `Bearer ${managementKey}`)
      .expect(404);

    const output = lines.join("");
    expect(output).not.toContain(managementKey);
    expect(output).not.toContain(managementKeyHash);
  });

  it("returns 503 service_unavailable when the key lookup fails", async () => {
    const { logger, lines } = captureLogger();
    const failingPrisma = {
      apiKey: {
        findUnique: async () => {
          throw new Error("database secret detail");
        },
      },
    } as unknown as PrismaClient;
    const app = createApp({ logger, prisma: failingPrisma });

    const response = await request(app)
      .get("/api/v1/flags")
      .set("Authorization", `Bearer ${managementKey}`)
      .expect(503);

    expect(response.body).toEqual({
      error: {
        code: "service_unavailable",
        message: "Service unavailable.",
        details: null,
      },
    });
    expect(JSON.stringify(response.body)).not.toContain("database secret detail");
    expect(lines.join("")).not.toContain("database secret detail");
    expect(lines.join("")).not.toContain(managementKey);
  });
});
