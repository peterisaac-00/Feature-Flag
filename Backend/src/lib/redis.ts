import { Redis } from "ioredis";
import type { Logger } from "pino";

export function createRedisClient(redisUrl: string, logger: Logger): Redis {
  const redis = new Redis(redisUrl, {
    lazyConnect: true,
    connectTimeout: 5_000,
  });

  redis.on("error", (error: Error) => {
    logger.error({ errorClass: error.name }, "Redis connection error");
  });

  return redis;
}

export async function connectRedis(redis: Redis): Promise<void> {
  await redis.connect();
  await redis.ping();
}

export async function closeRedis(redis: Redis): Promise<void> {
  if (redis.status === "ready") {
    await new Promise<void>((resolve) => {
      redis.once("end", () => {
        resolve();
      });
      redis.quit().catch(() => {
        redis.disconnect();
        resolve();
      });
    });
    return;
  }
  redis.disconnect();
}
