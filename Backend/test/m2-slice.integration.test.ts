import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { resolve } from "node:path";
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { computeRolloutBucket } from "../src/evaluation.ts";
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
const RESPONSE_KEYS = ["enabled", "flagKey", "reason"];

interface IssuedEvaluationKey {
  readonly id: string;
  readonly type: string;
  readonly name: string | null;
  readonly revokedAt: string | null;
  readonly key: string;
}

interface CreatedFlag {
  readonly id: string;
  readonly key: string;
  readonly defaultValue: boolean;
  readonly rolloutPercentage: number;
  readonly rules: ReadonlyArray<{ readonly conditions: ReadonlyArray<unknown> }>;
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

describe("M2.6 evaluation slice", () => {
  let database: MigratedTestDatabase;
  let prisma: PrismaClient;
  let running: Awaited<ReturnType<typeof startApiServer>>;
  let baseUrl: string;
  let managementKey: string;
  let evaluationKey: string;

  beforeAll(async () => {
    database = await createMigratedTestDatabase("ff_m26");
    prisma = database.prisma;
    loadBackendEnv();
    const redisUrl = process.env.REDIS_URL ?? "redis://localhost:6380";

    managementKey = provisionManagementKey(database.url);
    const provisionedRecord = await prisma.apiKey.findUniqueOrThrow({
      where: { keyHash: hashApiKey(managementKey) },
    });
    expect(provisionedRecord.type).toBe("management");

    const port = await getFreePort();
    baseUrl = `http://127.0.0.1:${String(port)}/api/v1`;
    running = await startApiServer({
      DATABASE_URL: database.url,
      REDIS_URL: redisUrl,
      PORT: String(port),
      LOG_LEVEL: "silent",
    });

    const issued = await postJson<IssuedEvaluationKey>(`${baseUrl}/api-keys`, managementKey, {
      type: "evaluation",
      name: "M2 Slice Evaluator",
    });
    expect(issued.status).toBe(201);
    expect(issued.body.type).toBe("evaluation");
    evaluationKey = issued.body.key;

    const evaluationRecord = await prisma.apiKey.findUniqueOrThrow({
      where: { id: issued.body.id },
    });
    expect(evaluationRecord.keyHash).toBe(hashApiKey(evaluationKey));
    expect(evaluationRecord.keyHash).not.toBe(evaluationKey);
  }, 120_000);

  afterAll(async () => {
    try {
      await running?.close();
    } finally {
      await database?.drop();
    }
  }, 60_000);

  async function createFlag(payload: Record<string, unknown>): Promise<CreatedFlag> {
    const created = await postJson<CreatedFlag>(`${baseUrl}/flags`, managementKey, payload);
    expect(created.status).toBe(201);
    expect(created.body.key).toBe(payload.key);
    return created.body;
  }

  async function evaluate(
    flagKey: string,
    context: Record<string, string>,
  ): Promise<{ status: number; body: EvaluationDecision }> {
    return postJson<EvaluationDecision>(`${baseUrl}/evaluate`, evaluationKey, {
      flagKey,
      context,
    });
  }

  function expectDecision(
    response: { status: number; body: EvaluationDecision },
    expected: EvaluationDecision,
  ): void {
    expect(response.status).toBe(200);
    expect(Object.keys(response.body).sort()).toEqual(RESPONSE_KEYS);
    expect(response.body).toEqual(expected);
  }

  it("evaluates the new-checkout worked example for DE and US users", async () => {
    const created = await createFlag({
      key: "new-checkout",
      name: "New checkout",
      defaultValue: false,
      rolloutPercentage: 10,
      rules: [
        {
          conditions: [{ attribute: "country", operator: "in", values: ["DE", "FR"] }],
        },
        { conditions: [] },
      ],
    });

    expect(created.defaultValue).toBe(false);
    expect(created.rolloutPercentage).toBe(10);
    expect(created.rules).toHaveLength(2);
    expect(created.rules[0]?.conditions).toEqual([
      { attribute: "country", operator: "in", values: ["DE", "FR"] },
    ]);
    expect(created.rules[1]?.conditions).toEqual([]);

    expect(computeRolloutBucket("new-checkout", "user-33")).toBe(283);
    expect(computeRolloutBucket("new-checkout", "user-1042")).toBe(2742);

    const cases: ReadonlyArray<{
      readonly country: string;
      readonly userId: string;
      readonly expected: EvaluationDecision;
    }> = [
      {
        country: "DE",
        userId: "user-33",
        expected: { flagKey: "new-checkout", enabled: true, reason: "RULE_MATCH" },
      },
      {
        country: "DE",
        userId: "user-1042",
        expected: { flagKey: "new-checkout", enabled: false, reason: "ROLLOUT_EXCLUDED" },
      },
      {
        country: "US",
        userId: "user-33",
        expected: { flagKey: "new-checkout", enabled: true, reason: "RULE_MATCH" },
      },
      {
        country: "US",
        userId: "user-1042",
        expected: { flagKey: "new-checkout", enabled: false, reason: "ROLLOUT_EXCLUDED" },
      },
    ];

    for (const testCase of cases) {
      const response = await evaluate("new-checkout", {
        userId: testCase.userId,
        country: testCase.country,
      });
      expectDecision(response, testCase.expected);
    }
  });

  it("returns NO_RULE_MATCH, FLAG_NOT_FOUND, and FLAG_ARCHIVED decisions with Off regardless of defaultValue", async () => {
    await createFlag({
      key: "no-rule-match",
      name: "No rule match",
      defaultValue: true,
      rolloutPercentage: 100,
      rules: [],
    });

    expectDecision(await evaluate("no-rule-match", { userId: "user-1042", country: "DE" }), {
      flagKey: "no-rule-match",
      enabled: false,
      reason: "NO_RULE_MATCH",
    });

    expectDecision(await evaluate("missing-flag", { userId: "user-1042", country: "DE" }), {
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

    expectDecision(await evaluate("archived-flag", { userId: "user-1042", country: "DE" }), {
      flagKey: "archived-flag",
      enabled: false,
      reason: "FLAG_ARCHIVED",
    });
  });

  it("returns DEFAULT with the stored defaultValue for invalid stored configurations", async () => {
    const fallbackKeys = [
      { key: "fallback-default-true", defaultValue: true },
      { key: "fallback-default-false", defaultValue: false },
    ] as const;

    for (const fallback of fallbackKeys) {
      await prisma.flag.create({
        data: {
          key: fallback.key,
          defaultValue: fallback.defaultValue,
          rolloutPercentage: 100,
          rules: {
            create: [
              {
                position: 0,
                conditions: {
                  create: [
                    {
                      position: 0,
                      attribute: "country",
                      operator: "equals",
                      values: ["DE", "US"],
                    },
                  ],
                },
              },
            ],
          },
        },
      });

      const response = await evaluate(fallback.key, {
        userId: "user-1042",
        country: "DE",
        marker: "ctx-secret-marker",
      });
      expectDecision(response, {
        flagKey: fallback.key,
        enabled: fallback.defaultValue,
        reason: "DEFAULT",
      });

      const serialized = JSON.stringify(response.body);
      expect(serialized).not.toContain("Invalid");
      expect(serialized).not.toContain("error");
      expect(serialized).not.toContain("stack");
      expect(serialized).not.toContain("ctx-secret-marker");
      expect(serialized).not.toContain("context");
    }
  });
});
