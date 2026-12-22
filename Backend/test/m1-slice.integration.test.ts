import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { resolve } from "node:path";
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashApiKey } from "../src/lib/api-keys.ts";
import { startApiServer } from "../src/server-runtime.ts";
import {
  createMigratedTestDatabase,
  loadBackendEnv,
  type MigratedTestDatabase,
} from "./helpers/test-database.ts";

const BACKEND_ROOT = resolve(import.meta.dirname, "..");
const PROVISION_CLI = resolve(BACKEND_ROOT, "src", "cli", "provision.ts");
const MANAGEMENT_KEY_PATTERN = /ffm_[A-Za-z0-9_-]{43}/g;
const EVALUATION_KEY_PATTERN = /^ffe_[A-Za-z0-9_-]{43}$/;

interface IssuedEvaluationKey {
  readonly id: string;
  readonly type: string;
  readonly name: string | null;
  readonly createdAt: string;
  readonly revokedAt: string | null;
  readonly key: string;
}

interface CreatedFlag {
  readonly id: string;
  readonly key: string;
  readonly defaultValue: boolean;
  readonly rolloutPercentage: number;
  readonly rules: ReadonlyArray<{
    readonly id: string;
    readonly conditions: ReadonlyArray<unknown>;
  }>;
}

interface EvaluationDecision {
  readonly flagKey: string;
  readonly enabled: boolean;
  readonly reason: string;
}

function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Could not determine a free port"));
        return;
      }
      const { port } = address;
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolvePort(port);
      });
    });
  });
}

function provisionManagementKey(databaseUrl: string): string {
  const result = spawnSync(process.execPath, [PROVISION_CLI], {
    cwd: BACKEND_ROOT,
    env: { ...process.env, DATABASE_URL: databaseUrl },
    encoding: "utf8",
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`Provisioning CLI failed (exit ${String(result.status)}): ${result.stderr}`);
  }

  const matches = result.stdout.match(MANAGEMENT_KEY_PATTERN) ?? [];
  expect(matches).toHaveLength(1);
  const managementKey = matches[0];
  if (!managementKey) {
    throw new Error("Expected provisioning output to contain one Management API key");
  }
  return managementKey;
}

async function postJson<T>(
  url: string,
  apiKey: string,
  body: unknown,
): Promise<{ status: number; body: T }> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as T };
}

describe("M1.9 full slice", () => {
  let database: MigratedTestDatabase;
  let prisma: PrismaClient;
  let redisUrl: string;

  beforeAll(async () => {
    database = await createMigratedTestDatabase("ff_m19");
    prisma = database.prisma;
    loadBackendEnv();
    redisUrl = process.env.REDIS_URL ?? "redis://localhost:6380";
  }, 120_000);

  afterAll(async () => {
    if (database) {
      await database.drop();
    }
  }, 60_000);

  it("provisions a Management key, issues an Evaluation key, creates flags, and evaluates them over HTTP", async () => {
    const managementKey = provisionManagementKey(database.url);
    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${String(port)}/api/v1`;
    const running = await startApiServer({
      DATABASE_URL: database.url,
      REDIS_URL: redisUrl,
      PORT: String(port),
      LOG_LEVEL: "silent",
    });

    try {
      const managementRecord = await prisma.apiKey.findUniqueOrThrow({
        where: { keyHash: hashApiKey(managementKey) },
      });
      expect(managementRecord.type).toBe("management");
      expect(managementRecord.revokedAt).toBeNull();

      const issued = await postJson<IssuedEvaluationKey>(`${baseUrl}/api-keys`, managementKey, {
        type: "evaluation",
        name: "M1 Slice Evaluator",
      });
      expect(issued.status).toBe(201);
      expect(issued.body.type).toBe("evaluation");
      expect(issued.body.name).toBe("M1 Slice Evaluator");
      expect(issued.body.revokedAt).toBeNull();
      expect(issued.body.key).toMatch(EVALUATION_KEY_PATTERN);

      const evaluationRecord = await prisma.apiKey.findUniqueOrThrow({
        where: { id: issued.body.id },
      });
      expect(evaluationRecord.type).toBe("evaluation");
      expect(evaluationRecord.keyHash).toBe(hashApiKey(issued.body.key));
      expect(evaluationRecord.keyHash).not.toBe(issued.body.key);

      const enabledFlag = await postJson<CreatedFlag>(`${baseUrl}/flags`, managementKey, {
        key: "m1-slice-enabled",
        name: "M1 slice enabled",
        defaultValue: false,
        rolloutPercentage: 100,
        rules: [{ conditions: [] }],
      });
      expect(enabledFlag.status).toBe(201);
      expect(enabledFlag.body.key).toBe("m1-slice-enabled");
      expect(enabledFlag.body.defaultValue).toBe(false);
      expect(enabledFlag.body.rolloutPercentage).toBe(100);
      expect(enabledFlag.body.rules).toHaveLength(1);
      expect(enabledFlag.body.rules[0]?.conditions).toEqual([]);

      const excludedFlag = await postJson<CreatedFlag>(`${baseUrl}/flags`, managementKey, {
        key: "m1-slice-excluded",
        name: "M1 slice excluded",
        defaultValue: true,
        rolloutPercentage: 0,
        rules: [{ conditions: [] }],
      });
      expect(excludedFlag.status).toBe(201);
      expect(excludedFlag.body.key).toBe("m1-slice-excluded");
      expect(excludedFlag.body.defaultValue).toBe(true);
      expect(excludedFlag.body.rolloutPercentage).toBe(0);
      expect(excludedFlag.body.rules).toHaveLength(1);

      await expect(prisma.auditLog.count()).resolves.toBe(2);

      const enabledDecision = await postJson<EvaluationDecision>(
        `${baseUrl}/evaluate`,
        issued.body.key,
        {
          flagKey: "m1-slice-enabled",
          context: { userId: "user-1042", country: "DE" },
        },
      );
      expect(enabledDecision.status).toBe(200);
      expect(enabledDecision.body).toEqual({
        flagKey: "m1-slice-enabled",
        enabled: true,
        reason: "RULE_MATCH",
      });

      const excludedDecision = await postJson<EvaluationDecision>(
        `${baseUrl}/evaluate`,
        issued.body.key,
        {
          flagKey: "m1-slice-excluded",
          context: { userId: "user-1042" },
        },
      );
      expect(excludedDecision.status).toBe(200);
      expect(excludedDecision.body).toEqual({
        flagKey: "m1-slice-excluded",
        enabled: false,
        reason: "ROLLOUT_EXCLUDED",
      });
    } finally {
      await running.close();
    }
  }, 30_000);
});
