import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { createPrismaClient } from "../lib/prisma.ts";

const BACKEND_ROOT = resolve(import.meta.dirname, "..", "..");
const PRISMA_CLI = resolve(BACKEND_ROOT, "node_modules", "prisma", "build", "index.js");
const PROVISION_CLI = resolve(BACKEND_ROOT, "src", "cli", "provision.ts");
const MANAGEMENT_KEY_PATTERN = /ffm_[A-Za-z0-9_-]{43}/g;

export interface IssuedEvaluationKey {
  readonly id: string;
  readonly type: string;
  readonly name: string | null;
  readonly revokedAt: string | null;
  readonly key: string;
}

export interface CreatedFlag {
  readonly id: string;
  readonly key: string;
}

export interface EvaluationDecision {
  readonly flagKey: string;
  readonly enabled: boolean;
  readonly reason: string;
}

export class DemoError extends Error {
  override readonly name = "DemoError";
}

export function loadDemoEnv(): { databaseUrl: string; redisUrl: string } {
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

export async function createDemoDatabase(baseUrl: string): Promise<{
  url: string;
  drop(): Promise<void>;
}> {
  const databaseName = `ff_demo_${String(process.pid)}_${randomBytes(4).toString("hex")}`.toLowerCase();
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

export function getFreePort(): Promise<number> {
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

export function provisionManagementKey(databaseUrl: string): string {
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

export async function postJson<T>(url: string, apiKey: string, body: unknown): Promise<T> {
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
