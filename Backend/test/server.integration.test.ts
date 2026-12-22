import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigValidationError } from "../src/config.ts";
import { startApiServer } from "../src/server-runtime.ts";
import { createMigratedTestDatabase, loadBackendEnv, type MigratedTestDatabase } from "./helpers/test-database.ts";

const BACKEND_ROOT = resolve(import.meta.dirname, "..");
const SERVER_ENTRY = resolve(BACKEND_ROOT, "src", "server.ts");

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

describe("M1.4 API server startup", () => {
  let database: MigratedTestDatabase;
  let redisUrl: string;

  beforeAll(async () => {
    database = await createMigratedTestDatabase("ff_m14");
    loadBackendEnv();
    redisUrl = process.env.REDIS_URL ?? "redis://localhost:6380";
  }, 120_000);

  afterAll(async () => {
    if (database) {
      await database.drop();
    }
  }, 60_000);

  it("starts the app only after connecting to PostgreSQL and Redis and serves envelope errors", async () => {
    const port = await getFreePort();
    const running = await startApiServer({
      DATABASE_URL: database.url,
      REDIS_URL: redisUrl,
      PORT: String(port),
      LOG_LEVEL: "silent",
    });

    try {
      expect(running.config.port).toBe(port);
      await expect(running.prisma.$queryRawUnsafe("SELECT 1")).resolves.toHaveLength(1);
      await expect(running.redis.ping()).resolves.toBe("PONG");

      const response = await fetch(`http://127.0.0.1:${port}/api/v1/missing`);
      expect(response.status).toBe(404);
      expect(response.headers.get("x-request-id")).toBeTruthy();
      await expect(response.json()).resolves.toEqual({
        error: {
          code: "not_found",
          message: "Resource not found.",
          details: null,
        },
      });
    } finally {
      await running.close();
    }

    expect(running.server.listening).toBe(false);
    expect(running.redis.status).toBe("end");
  }, 30_000);

  it("rejects bad configuration before connecting", async () => {
    await expect(
      startApiServer({
        DATABASE_URL: database.url,
        REDIS_URL: redisUrl,
        PORT: "0",
      }),
    ).rejects.toBeInstanceOf(ConfigValidationError);

    await expect(
      startApiServer({
        DATABASE_URL: "not-a-database-url",
        REDIS_URL: redisUrl,
      }),
    ).rejects.toBeInstanceOf(ConfigValidationError);
  });

  it("fails startup when Redis is unreachable", async () => {
    const port = await getFreePort();

    await expect(
      startApiServer({
        DATABASE_URL: database.url,
        REDIS_URL: "redis://127.0.0.1:1",
        PORT: String(port),
        LOG_LEVEL: "silent",
      }),
    ).rejects.toThrow("Redis connection failed");
  }, 15_000);

  it("exits non-zero and rejects bad config through the server entrypoint without printing secrets", () => {
    const secret = "server-entry-secret";
    const result = spawnSync(process.execPath, [SERVER_ENTRY], {
      cwd: BACKEND_ROOT,
      env: {
        ...process.env,
        DATABASE_URL: `mysql://user:${secret}@localhost:3306/flags`,
        REDIS_URL: `http://user:${secret}@localhost:6380`,
      },
      encoding: "utf8",
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Invalid configuration");
    expect(result.stderr).toContain("DATABASE_URL");
    expect(result.stderr).toContain("REDIS_URL");
    expect(result.stderr).not.toContain(secret);
    expect(result.stdout).toBe("");
  }, 15_000);
});
