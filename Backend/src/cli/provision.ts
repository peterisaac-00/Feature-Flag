import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { PrismaClient } from "@prisma/client";
import { createPrismaClient } from "../lib/prisma.ts";
import { ManagementKeyAlreadyProvisionedError, provisionFirstManagementApiKey } from "../provisioning.ts";

const BACKEND_ROOT = resolve(import.meta.dirname, "..", "..");

function loadDatabaseUrl(): string {
  const envPath = resolve(BACKEND_ROOT, ".env");
  if (!process.env.DATABASE_URL && existsSync(envPath)) {
    process.loadEnvFile(envPath);
  }

  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is not set. Add it to Backend/.env or the environment.");
  }
  return databaseUrl;
}

async function main(): Promise<void> {
  let prisma: PrismaClient | undefined;

  try {
    prisma = createPrismaClient(loadDatabaseUrl());
    const { apiKey, record } = await provisionFirstManagementApiKey(prisma);

    process.stdout.write(
      [
        "Management API key provisioned.",
        `Key ID: ${record.id}`,
        `Created at: ${record.createdAt.toISOString()}`,
        "",
        "Copy this key now. It is shown only once and is stored only as a SHA-256 hash:",
        apiKey,
        "",
      ].join("\n"),
    );
  } catch (error) {
    if (error instanceof ManagementKeyAlreadyProvisionedError) {
      process.stderr.write(`Provisioning failed: ${error.message}\n`);
    } else if (error instanceof Error && error.message.startsWith("DATABASE_URL is not set")) {
      process.stderr.write(`Provisioning failed: ${error.message}\n`);
    } else {
      process.stderr.write(
        "Provisioning failed: could not create the Management API key. Check DATABASE_URL, that PostgreSQL is reachable, and that migrations are applied.\n",
      );
    }
    process.exitCode = 1;
  } finally {
    try {
      await prisma?.$disconnect();
    } catch {
      // Do not print raw client errors, which may include connection details.
    }
  }
}

await main();
