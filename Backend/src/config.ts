import { z } from "zod";

export const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export interface AppConfig {
  readonly port: number;
  readonly logLevel: LogLevel;
  readonly databaseUrl: string;
  readonly redisUrl: string;
}

export interface ConfigIssue {
  readonly path: string;
  readonly message: string;
}

export class ConfigValidationError extends Error {
  readonly issues: readonly ConfigIssue[];

  constructor(issues: readonly ConfigIssue[]) {
    super(`Invalid configuration: ${issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ")}`);
    this.name = "ConfigValidationError";
    this.issues = issues;
  }
}

function hasProtocol(value: string, allowedProtocols: readonly string[]): boolean {
  try {
    return allowedProtocols.includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

function urlSchema(
  requiredMessage: string,
  protocolMessage: string,
  allowedProtocols: readonly string[],
): z.ZodString {
  return z.string().trim().superRefine((value, ctx) => {
    if (value.length === 0) {
      ctx.addIssue({ code: "custom", message: requiredMessage });
      return;
    }
    if (!hasProtocol(value, allowedProtocols)) {
      ctx.addIssue({ code: "custom", message: protocolMessage });
    }
  });
}

const envSchema = z.object({
  DATABASE_URL: urlSchema(
    "DATABASE_URL is required",
    "DATABASE_URL must be a postgresql:// or postgres:// URL",
    ["postgresql:", "postgres:"],
  ),
  REDIS_URL: urlSchema(
    "REDIS_URL is required",
    "REDIS_URL must be a redis:// or rediss:// URL",
    ["redis:", "rediss:"],
  ),
  PORT: z
    .string()
    .trim()
    .regex(/^\d+$/, "PORT must be an integer from 1 to 65535")
    .transform((value) => Number(value))
    .refine((value) => value >= 1 && value <= 65535, "PORT must be an integer from 1 to 65535")
    .optional(),
  LOG_LEVEL: z.enum(LOG_LEVELS).optional(),
});

export function parseConfig(env: Readonly<Record<string, string | undefined>>): AppConfig {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => ({
      path: issue.path.map(String).join("."),
      message: issue.message,
    }));
    throw new ConfigValidationError(issues);
  }

  return {
    port: result.data.PORT ?? 3000,
    logLevel: result.data.LOG_LEVEL ?? "info",
    databaseUrl: result.data.DATABASE_URL,
    redisUrl: result.data.REDIS_URL,
  };
}
