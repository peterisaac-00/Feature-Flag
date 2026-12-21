import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";

const BACKEND_ROOT = resolve(import.meta.dirname, "..", "..");
const PRISMA_CLI = resolve(BACKEND_ROOT, "node_modules", "prisma", "build", "index.js");

export interface MigratedTestDatabase {
  readonly url: string;
  readonly prisma: PrismaClient;
  drop(): Promise<void>;
}

export function loadBackendEnv(): void {
  if (process.env.DATABASE_URL) {
    return;
  }

  const envPath = resolve(BACKEND_ROOT, ".env");
  if (!existsSync(envPath)) {
    throw new Error(`DATABASE_URL is not set and ${envPath} does not exist`);
  }
  process.loadEnvFile(envPath);
}

function withDatabase(baseUrl: string, databaseName: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/${databaseName}`;
  url.searchParams.delete("schema");
  return url.toString();
}

function createClient(connectionString: string): PrismaClient {
  return new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
}

export async function createMigratedTestDatabase(prefix = "ff_m12"): Promise<MigratedTestDatabase> {
  loadBackendEnv();
  const baseUrl = process.env.DATABASE_URL;
  if (!baseUrl) {
    throw new Error("DATABASE_URL must be set before creating a test database");
  }

  const databaseName = `${prefix}_${process.pid}_${randomBytes(4).toString("hex")}`.toLowerCase();
  const admin = createClient(withDatabase(baseUrl, "postgres"));
  const url = withDatabase(baseUrl, databaseName);
  let prisma: PrismaClient | undefined;

  const drop = async (): Promise<void> => {
    if (prisma) {
      await prisma.$disconnect();
      prisma = undefined;
    }
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await admin.$disconnect();
  };

  try {
    await admin.$executeRawUnsafe(`CREATE DATABASE "${databaseName}"`);

    const migration = spawnSync(process.execPath, [PRISMA_CLI, "migrate", "deploy"], {
      cwd: BACKEND_ROOT,
      env: { ...process.env, DATABASE_URL: url },
      encoding: "utf8",
    });

    if (migration.status !== 0) {
      throw new Error(
        `prisma migrate deploy failed for ${databaseName} (exit ${String(migration.status)})\n` +
          `stdout:\n${migration.stdout}\nstderr:\n${migration.stderr}`,
      );
    }

    prisma = createClient(url);
    return {
      url,
      prisma,
      drop: async () => {
        await drop();
      },
    };
  } catch (error) {
    await drop();
    throw error;
  }
}
