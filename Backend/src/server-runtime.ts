import type { Server } from "node:http";
import type { PrismaClient } from "@prisma/client";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import { createApp } from "./app.ts";
import { parseConfig, type AppConfig } from "./config.ts";
import { createLogger } from "./lib/logger.ts";
import { createPrismaClient } from "./lib/prisma.ts";
import { closeRedis, connectRedis, createRedisClient } from "./lib/redis.ts";

export interface RunningServer {
  readonly server: Server;
  readonly config: AppConfig;
  readonly logger: Logger;
  readonly prisma: PrismaClient;
  readonly redis: Redis;
  close(): Promise<void>;
}

function listen(app: ReturnType<typeof createApp>, port: number): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = app.listen(port);

    const handleError = (error: Error): void => {
      server.removeListener("listening", handleListening);
      reject(error);
    };
    const handleListening = (): void => {
      server.removeListener("error", handleError);
      resolve(server);
    };

    server.once("error", handleError);
    server.once("listening", handleListening);
  });
}

function closeHttpServer(server: Server): Promise<void> {
  if (!server.listening) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

export async function startApiServer(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<RunningServer> {
  const config = parseConfig(env);
  const logger = createLogger(config.logLevel);
  const prisma = createPrismaClient(config.databaseUrl);

  try {
    await prisma.$connect();
    await prisma.$queryRawUnsafe("SELECT 1");
  } catch (error) {
    try {
      await prisma.$disconnect();
    } catch {
      // Preserve the original connection failure.
    }
    throw new Error("PostgreSQL connection failed", { cause: error });
  }

  let redis: Redis;
  try {
    redis = createRedisClient(config.redisUrl, logger);
    await connectRedis(redis);
  } catch (error) {
    try {
      await prisma.$disconnect();
    } catch {
      // Preserve the original connection failure.
    }
    throw new Error("Redis connection failed", { cause: error });
  }

  const app = createApp({ logger, prisma });
  let server: Server;
  try {
    server = await listen(app, config.port);
  } catch (error) {
    await closeRedis(redis).catch(() => undefined);
    await prisma.$disconnect().catch(() => undefined);
    throw new Error("HTTP server failed to start", { cause: error });
  }

  logger.info({ port: config.port }, "Feature Flag API listening");

  return {
    server,
    config,
    logger,
    prisma,
    redis,
    async close(): Promise<void> {
      await closeHttpServer(server);
      await closeRedis(redis);
      await prisma.$disconnect();
    },
  };
}
