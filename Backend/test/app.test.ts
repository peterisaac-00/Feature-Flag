import type { PrismaClient } from "@prisma/client";
import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createApp, createErrorHandler, notFoundHandler } from "../src/app.ts";
import { createLogger } from "../src/lib/logger.ts";
import { AppError, parseWithSchema } from "../src/lib/errors.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PRISMA_STUB = {} as unknown as PrismaClient;

function captureLogger(level: "info" | "silent" = "info"): { logger: ReturnType<typeof createLogger>; lines: string[] } {
  const lines: string[] = [];
  const logger = createLogger(level, {
    write(message: string) {
      lines.push(message);
    },
  });
  return { logger, lines };
}

describe("M1.4 logging and error envelope", () => {
  it("redacts authorization headers and key, hash, and secret fields", () => {
    const { logger, lines } = captureLogger();

    logger.info(
      {
        req: { headers: { authorization: "Bearer ffm_plaintext_secret" } },
        apiKey: "ffm_direct_secret",
        keyHash: "hash-value",
        nested: { secret: "nested-secret", token: "token-value" },
        flagKey: "new-checkout",
      },
      "redaction check",
    );

    const output = lines.join("");
    expect(output).not.toContain("ffm_plaintext_secret");
    expect(output).not.toContain("ffm_direct_secret");
    expect(output).not.toContain("hash-value");
    expect(output).not.toContain("nested-secret");
    expect(output).not.toContain("token-value");
    expect(output).toContain("[Redacted]");
    expect(output).toContain("new-checkout");
  });

  it("logs HTTP requests through pino-http with a request id and redacts Authorization", async () => {
    const { logger, lines } = captureLogger();
    const app = createApp({ logger, prisma: PRISMA_STUB });

    const response = await request(app)
      .get("/api/v1/unknown")
      .set("Authorization", "Bearer ffm_should-not-be-logged")
      .expect(404);

    const requestId = response.headers["x-request-id"];
    expect(requestId).toMatch(UUID_PATTERN);
    expect(response.body).toEqual({
      error: {
        code: "not_found",
        message: "Resource not found.",
        details: null,
      },
    });

    const output = lines.join("");
    expect(output).toContain(String(requestId));
    expect(output).not.toContain("ffm_should-not-be-logged");
    expect(output).toContain("[Redacted]");
  });

  it("returns 404 not_found in the envelope for unknown routes", async () => {
    const { logger } = captureLogger("silent");
    const app = createApp({ logger, prisma: PRISMA_STUB });

    const response = await request(app).get("/not-a-route").expect(404);

    expect(response.body).toEqual({
      error: {
        code: "not_found",
        message: "Resource not found.",
        details: null,
      },
    });
  });

  it("returns 400 validation_error in the envelope for malformed JSON", async () => {
    const { logger } = captureLogger("silent");
    const app = createApp({ logger, prisma: PRISMA_STUB });

    const response = await request(app)
      .post("/api/v1/anything")
      .set("Content-Type", "application/json")
      .send("{not-valid-json")
      .expect(400);

    expect(response.body).toEqual({
      error: {
        code: "validation_error",
        message: "Request body must be valid JSON.",
        details: {
          issues: [{ path: "body", message: "Invalid JSON body" }],
        },
      },
    });
    expect(JSON.stringify(response.body)).not.toContain("stack");
  });

  it("maps AppError, Zod validation, and unexpected failures to the envelope", async () => {
    const { logger, lines } = captureLogger();
    const app = express();
    app.use(express.json());

    const bodySchema = z.object({
      key: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/, "Invalid key"),
    });

    app.post("/validate", (req, res) => {
      res.json(parseWithSchema(bodySchema, req.body));
    });
    app.get("/conflict", () => {
      throw new AppError(409, "flag_archived", "Flag is archived.");
    });
    app.get("/zod", () => {
      bodySchema.parse({ key: "BAD KEY" });
    });
    app.get("/crash", () => {
      throw new Error("internal secret detail");
    });
    app.use(notFoundHandler);
    app.use(createErrorHandler(logger));

    await request(app).post("/validate").send({ key: "valid-key" }).expect(200, { key: "valid-key" });

    const validation = await request(app)
      .post("/validate")
      .send({ key: "BAD KEY" })
      .expect(400);
    expect(validation.body).toMatchObject({
      error: {
        code: "validation_error",
        message: "Request validation failed.",
        details: {
          issues: [{ path: "key", message: "Invalid key" }],
        },
      },
    });

    const zodThrown = await request(app).get("/zod").expect(400);
    expect(zodThrown.body).toMatchObject({
      error: {
        code: "validation_error",
        details: { issues: [{ path: "key", message: "Invalid key" }] },
      },
    });

    const conflict = await request(app).get("/conflict").expect(409);
    expect(conflict.body).toEqual({
      error: {
        code: "flag_archived",
        message: "Flag is archived.",
        details: null,
      },
    });

    const crash = await request(app).get("/crash").expect(503);
    expect(crash.body).toEqual({
      error: {
        code: "service_unavailable",
        message: "Service unavailable.",
        details: null,
      },
    });
    expect(JSON.stringify(crash.body)).not.toContain("internal secret detail");
    expect(JSON.stringify(crash.body)).not.toContain("stack");
    expect(lines.join("")).not.toContain("internal secret detail");
  });
});
