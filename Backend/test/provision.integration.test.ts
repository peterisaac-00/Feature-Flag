import { spawn, spawnSync } from "node:child_process";
import { resolve } from "node:path";
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hashApiKey } from "../src/lib/api-keys.ts";
import { createMigratedTestDatabase, type MigratedTestDatabase } from "./helpers/test-database.ts";

const BACKEND_ROOT = resolve(import.meta.dirname, "..");
const PROVISION_CLI = resolve(BACKEND_ROOT, "src", "cli", "provision.ts");
const MANAGEMENT_KEY_PATTERN = /ffm_[A-Za-z0-9_-]{43}/g;

interface CliResult {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

function cliEnv(databaseUrl: string): NodeJS.ProcessEnv {
  return { ...process.env, DATABASE_URL: databaseUrl };
}

function runProvisionCli(databaseUrl: string): CliResult {
  const result = spawnSync(process.execPath, [PROVISION_CLI], {
    cwd: BACKEND_ROOT,
    env: cliEnv(databaseUrl),
    encoding: "utf8",
  });
  if (result.error) {
    throw result.error;
  }
  return { status: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr };
}

function runProvisionCliAsync(databaseUrl: string): Promise<CliResult> {
  return new Promise((resolveResult, reject) => {
    const child = spawn(process.execPath, [PROVISION_CLI], {
      cwd: BACKEND_ROOT,
      env: cliEnv(databaseUrl),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status, signal) => {
      resolveResult({ status, signal, stdout, stderr });
    });
  });
}

function extractManagementKey(stdout: string): string {
  const matches = stdout.match(MANAGEMENT_KEY_PATTERN) ?? [];
  expect(matches).toHaveLength(1);
  const key = matches[0];
  if (!key) {
    throw new Error("Expected provision output to contain one Management API key");
  }
  return key;
}

describe("M1.3 provisioning CLI", () => {
  let database: MigratedTestDatabase;
  let prisma: PrismaClient;

  beforeAll(async () => {
    database = await createMigratedTestDatabase("ff_m13");
    prisma = database.prisma;
  }, 120_000);

  afterAll(async () => {
    if (database) {
      await database.drop();
    }
  }, 60_000);

  beforeEach(async () => {
    await prisma.apiKey.deleteMany();
  });

  it("creates a Management key on a fresh database, prints it once, and stores only its SHA-256 hash", async () => {
    const result = runProvisionCli(database.url);

    expect(result.status).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Management API key provisioned.");

    const apiKey = extractManagementKey(result.stdout);
    expect(Buffer.from(apiKey.slice(4), "base64url")).toHaveLength(32);
    expect(result.stdout).not.toMatch(/ffe_/);

    const rows = await prisma.apiKey.findMany();
    expect(rows).toHaveLength(1);
    const row = rows[0];
    if (!row) {
      throw new Error("Expected one API key row");
    }
    expect(row.type).toBe("management");
    expect(row.name).toBeNull();
    expect(row.revokedAt).toBeNull();
    expect(row.keyHash).toBe(hashApiKey(apiKey));
    expect(row.keyHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.keyHash).not.toBe(apiKey);

    const persistedRows = await prisma.$queryRaw<Array<{ row: string }>>`
      SELECT row_to_json(k)::text AS row FROM "api_keys" AS k
    `;
    expect(persistedRows).toHaveLength(1);
    expect(persistedRows[0]?.row).not.toContain(apiKey);
    expect(persistedRows[0]?.row).toContain(row.keyHash);
    await expect(prisma.auditLog.count()).resolves.toBe(0);

    // The printed key authenticates by hash lookup and is active.
    const usable = await prisma.apiKey.findUnique({ where: { keyHash: hashApiKey(apiKey) } });
    expect(usable?.id).toBe(row.id);
    expect(usable?.type).toBe("management");
    expect(usable?.revokedAt).toBeNull();

    // The CLI reports metadata without revealing the stored hash.
    expect(result.stdout).toContain(`Key ID: ${row.id}`);
    expect(result.stdout).not.toContain(row.keyHash);
  }, 30_000);

  it("refuses to provision again while an active Management key exists", async () => {
    const first = runProvisionCli(database.url);
    expect(first.status).toBe(0);
    const firstKey = extractManagementKey(first.stdout);
    const before = await prisma.apiKey.findMany();

    const second = runProvisionCli(database.url);

    expect(second.status).toBe(1);
    expect(second.stdout).toBe("");
    expect(second.stdout).not.toMatch(/ffm_/);
    expect(second.stderr).toContain("already exists");
    expect(second.stderr).not.toContain(firstKey);
    expect(await prisma.apiKey.findMany()).toEqual(before);
  }, 30_000);

  it("lets only one of two concurrent provisioning runs create the first key", async () => {
    const results = await Promise.all([
      runProvisionCliAsync(database.url),
      runProvisionCliAsync(database.url),
    ]);

    const successes = results.filter((result) => result.status === 0);
    const refusals = results.filter((result) => result.status === 1);

    expect(successes).toHaveLength(1);
    expect(refusals).toHaveLength(1);
    const success = successes[0];
    const refusal = refusals[0];
    if (!success || !refusal) {
      throw new Error("Expected one successful and one refused provisioning run");
    }
    extractManagementKey(success.stdout);
    expect(refusal.stdout).toBe("");
    expect(refusal.stderr).toContain("already exists");
    await expect(prisma.apiKey.count()).resolves.toBe(1);
  }, 30_000);

  it("fails without leaking connection secrets or printing a key when the database is unreachable", async () => {
    const secret = "do-not-print-this-secret";
    const unreachableUrl = `postgresql://feature_flag:${secret}@127.0.0.1:1/feature_flag?schema=public`;

    const result = runProvisionCli(unreachableUrl);

    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stdout).not.toMatch(/ffm_/);
    expect(result.stderr).toContain("Provisioning failed:");
    expect(result.stderr).not.toContain(secret);
    expect(result.stderr).not.toContain("127.0.0.1");
    await expect(prisma.apiKey.count()).resolves.toBe(0);
  }, 30_000);
});
