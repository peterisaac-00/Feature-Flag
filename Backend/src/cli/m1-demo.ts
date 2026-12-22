import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { createPrismaClient } from "../lib/prisma.ts";
import { startApiServer } from "../server-runtime.ts";

const BACKEND_ROOT = resolve(import.meta.dirname, "..", "..");
const PRISMA_CLI = resolve(BACKEND_ROOT, "node_modules", "prisma", "build", "index.js");
const PROVISION_CLI = resolve(BACKEND_ROOT, "src", "cli", "provision.ts");
const MANAGEMENT_KEY_PATTERN = /ffm_[A-Za-z0-9_-]{43}/g;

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
}

interface EvaluationDecision {
  readonly flagKey: string;
  readonly enabled: boolean;
  readonly reason: string;
}

class DemoError extends Error {
  override readonly name = "DemoError";
}

function loadEnv(): { databaseUrl: string; redisUrl: string } {
  const envPath = resolve(BACKEND_ROOT, ".env");
  if ((!process.env.DATABASE_URL || !process.env.REDIS_URL) && existsSync(envPath)) {
    process.loadEnvFile(envPath);
  }

  const databaseUrl = process.env.DATABASE_URL?.trim();
  const redisUrl = process.env.REDIS_URL?.trim();
  if (!databaseUrl || !redisUrl) {
    throw new DemoError("Set DATABASE_URL and REDIS_URL in Backend/.env or the environment.");
  }
  return { databaseUrl, redisUrl };
}

function withDatabase(baseUrl: string, databaseName: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/${databaseName}`;
  url.searchParams.delete("schema");
  return url.toString();
}

async function createDemoDatabase(baseUrl: string): Promise<{
  url: string;
  drop(): Promise<void>;
}> {
  const databaseName = `ff_m1_demo_${String(process.pid)}_${randomBytes(4).toString("hex")}`.toLowerCase();
  const admin = createPrismaClient(withDatabase(baseUrl, "postgres"));
  const url = withDatabase(baseUrl, databaseName);

  const drop = async (): Promise<void> => {
    try {
      await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    } finally {
      await admin.$disconnect();
    }
  };

  try {
    await admin.$executeRawUnsafe(`CREATE DATABASE "${databaseName}"`);
    const migration = spawnSync(process.execPath, [PRISMA_CLI, "migrate", "deploy"], {
      cwd: BACKEND_ROOT,
      env: { ...process.env, DATABASE_URL: url },
      encoding: "utf8",
    });
    if (migration.status !== 0) {
      throw new DemoError("Could not apply migrations to the demo database.");
    }
    return { url, drop };
  } catch (error) {
    await drop().catch(() => undefined);
    throw error;
  }
}

function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new DemoError("Could not find a free port for the demo server."));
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
    throw new DemoError("Provisioning the first Management API key failed.");
  }
  const matches = result.stdout.match(MANAGEMENT_KEY_PATTERN) ?? [];
  const managementKey = matches[0];
  if (matches.length !== 1 || !managementKey) {
    throw new DemoError("Provisioning did not return exactly one Management API key.");
  }
  return managementKey;
}

async function postJson<T>(url: string, apiKey: string, body: unknown): Promise<T> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const payload: unknown = await response.json();
  if (!response.ok) {
    throw new DemoError(`Request to ${new URL(url).pathname} failed with HTTP ${String(response.status)}.`);
  }
  return payload as T;
}

async function main(): Promise<void> {
  const { databaseUrl, redisUrl } = loadEnv();
  const database = await createDemoDatabase(databaseUrl);
  let running: Awaited<ReturnType<typeof startApiServer>> | undefined;

  try {
    const managementKey = provisionManagementKey(database.url);
    console.log("M1 Feature Flag demo");
    console.log("1. Provisioned the first Management API key.");

    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${String(port)}/api/v1`;
    running = await startApiServer({
      DATABASE_URL: database.url,
      REDIS_URL: redisUrl,
      PORT: String(port),
      LOG_LEVEL: "silent",
    });

    const evaluationKey = await postJson<IssuedEvaluationKey>(
      `${baseUrl}/api-keys`,
      managementKey,
      { type: "evaluation", name: "M1 Demo Evaluator" },
    );
    console.log(`2. Issued Evaluation API key ${evaluationKey.id}.`);

    const enabledFlag = await postJson<CreatedFlag>(`${baseUrl}/flags`, managementKey, {
      key: "m1-demo-enabled",
      name: "M1 demo enabled",
      defaultValue: false,
      rolloutPercentage: 100,
      rules: [{ conditions: [] }],
    });
    console.log(`3. Created flag "${enabledFlag.key}" with a catch-all rule and 100% rollout.`);

    const enabledDecision = await postJson<EvaluationDecision>(
      `${baseUrl}/evaluate`,
      evaluationKey.key,
      { flagKey: enabledFlag.key, context: { userId: "user-1042" } },
    );
    if (enabledDecision.enabled !== true || enabledDecision.reason !== "RULE_MATCH") {
      throw new DemoError("Expected the 100% rollout flag to return enabled true with RULE_MATCH.");
    }
    console.log("4. Evaluated user-1042:", JSON.stringify(enabledDecision));

    const excludedFlag = await postJson<CreatedFlag>(`${baseUrl}/flags`, managementKey, {
      key: "m1-demo-excluded",
      name: "M1 demo excluded",
      defaultValue: true,
      rolloutPercentage: 0,
      rules: [{ conditions: [] }],
    });
    console.log(`5. Created flag "${excludedFlag.key}" with a catch-all rule and 0% rollout.`);

    const excludedDecision = await postJson<EvaluationDecision>(
      `${baseUrl}/evaluate`,
      evaluationKey.key,
      { flagKey: excludedFlag.key, context: { userId: "user-1042" } },
    );
    if (excludedDecision.enabled !== false || excludedDecision.reason !== "ROLLOUT_EXCLUDED") {
      throw new DemoError("Expected the 0% rollout flag to return enabled false with ROLLOUT_EXCLUDED.");
    }
    console.log("6. Evaluated user-1042:", JSON.stringify(excludedDecision));
    console.log("Demo complete.");
  } finally {
    try {
      await running?.close();
    } finally {
      await database.drop();
    }
  }
}

try {
  await main();
} catch (error) {
  if (error instanceof DemoError) {
    process.stderr.write(`Demo failed: ${error.message}\n`);
  } else {
    const errorClass = error instanceof Error ? error.name : typeof error;
    process.stderr.write(
      `Demo failed: unexpected ${errorClass}. Check that PostgreSQL and Redis are running and Backend/.env is configured.\n`,
    );
  }
  process.exitCode = 1;
}
