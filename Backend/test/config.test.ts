import { describe, expect, it } from "vitest";
import { ConfigValidationError, parseConfig } from "../src/config.ts";

const DATABASE_URL = "postgresql://feature_flag:feature_flag@localhost:5433/feature_flag?schema=public";
const REDIS_URL = "redis://localhost:6380";

function captureConfigError(env: Readonly<Record<string, string | undefined>>): ConfigValidationError {
  try {
    parseConfig(env);
  } catch (error) {
    if (error instanceof ConfigValidationError) {
      return error;
    }
    throw error;
  }
  throw new Error("Expected configuration validation to fail");
}

describe("M1.4 environment configuration", () => {
  it("applies defaults for PORT and LOG_LEVEL and trims configured values", () => {
    const config = parseConfig({
      DATABASE_URL: `  ${DATABASE_URL}  `,
      REDIS_URL: ` ${REDIS_URL} `,
      UNRELATED_SETTING: "ignored",
    });

    expect(config).toEqual({
      port: 3000,
      logLevel: "info",
      databaseUrl: DATABASE_URL,
      redisUrl: REDIS_URL,
    });
  });

  it("accepts explicit port, log level, postgres:// and rediss:// URLs", () => {
    const config = parseConfig({
      DATABASE_URL: "postgres://user:pass@localhost:5432/flags",
      REDIS_URL: "rediss://localhost:6380/0",
      PORT: "8080",
      LOG_LEVEL: "debug",
    });

    expect(config.port).toBe(8080);
    expect(config.logLevel).toBe("debug");
    expect(config.databaseUrl).toBe("postgres://user:pass@localhost:5432/flags");
    expect(config.redisUrl).toBe("rediss://localhost:6380/0");
  });

  it("rejects missing required settings with issues naming each setting", () => {
    const error = captureConfigError({});

    expect(error.name).toBe("ConfigValidationError");
    expect(error.issues.map((issue) => issue.path)).toEqual(["DATABASE_URL", "REDIS_URL"]);
    expect(error.message).toContain("DATABASE_URL");
    expect(error.message).toContain("REDIS_URL");
  });

  it("rejects malformed database, Redis, port, and log-level settings without leaking secrets", () => {
    const secret = "super-secret-password";
    const error = captureConfigError({
      DATABASE_URL: `mysql://user:${secret}@localhost:3306/flags`,
      REDIS_URL: `http://user:${secret}@localhost:6380`,
      PORT: "70000",
      LOG_LEVEL: "verbose",
    });

    expect(error.issues.map((issue) => issue.path)).toEqual([
      "DATABASE_URL",
      "REDIS_URL",
      "PORT",
      "LOG_LEVEL",
    ]);
    expect(error.message).not.toContain(secret);
    expect(JSON.stringify(error.issues)).not.toContain(secret);
  });

  it.each(["", "0", "65536", "abc", "3000.5", "-1"])("rejects invalid PORT %j", (port) => {
    const error = captureConfigError({
      DATABASE_URL,
      REDIS_URL,
      PORT: port,
    });

    expect(error.issues).toHaveLength(1);
    expect(error.issues[0]?.path).toBe("PORT");
  });

  it("rejects blank required URLs", () => {
    const error = captureConfigError({
      DATABASE_URL: "   ",
      REDIS_URL: "   ",
    });

    expect(error.issues.map((issue) => issue.path)).toEqual(["DATABASE_URL", "REDIS_URL"]);
  });
});
