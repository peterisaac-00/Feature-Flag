import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import express, { type ErrorRequestHandler, type Express, type RequestHandler } from "express";
import type { Logger } from "pino";
import { pinoHttp } from "pino-http";
import { ZodError } from "zod";
import { createApiKeyAuth } from "./auth.ts";
import { AppError, ValidationError, zodIssues } from "./lib/errors.ts";
import { createApiKeysRouter } from "./routes/api-keys.ts";
import { createEvaluateRouter } from "./routes/evaluate.ts";
import { createFlagsRouter } from "./routes/flags.ts";

export interface AppDependencies {
  readonly logger: Logger;
  readonly prisma: PrismaClient;
}

function isJsonParseError(error: unknown): boolean {
  return (
    error instanceof SyntaxError &&
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    (error as { status?: unknown }).status === 400
  );
}

function logUnhandledError(logger: Logger, error: unknown, requestId: unknown): void {
  logger.error(
    {
      errorClass: error instanceof Error ? error.name : typeof error,
      requestId,
    },
    "Unhandled request error",
  );
}

export function createErrorHandler(logger: Logger): ErrorRequestHandler {
  return (error, req, res, next) => {
    if (res.headersSent) {
      next(error);
      return;
    }

    const requestId: unknown = req.id;

    if (error instanceof AppError) {
      if (error.statusCode >= 500) {
        logUnhandledError(logger, error, requestId);
      }
      res.status(error.statusCode).json({
        error: {
          code: error.code,
          message: error.message,
          details: error.details,
        },
      });
      return;
    }

    if (error instanceof ZodError) {
      const validationError = new ValidationError(zodIssues(error));
      res.status(validationError.statusCode).json({
        error: {
          code: validationError.code,
          message: validationError.message,
          details: validationError.details,
        },
      });
      return;
    }

    if (isJsonParseError(error)) {
      res.status(400).json({
        error: {
          code: "validation_error",
          message: "Request body must be valid JSON.",
          details: {
            issues: [{ path: "body", message: "Invalid JSON body" }],
          },
        },
      });
      return;
    }

    logUnhandledError(logger, error, requestId);
    res.status(503).json({
      error: {
        code: "service_unavailable",
        message: "Service unavailable.",
        details: null,
      },
    });
  };
}

export const notFoundHandler: RequestHandler = (_req, _res, next) => {
  next(AppError.notFound());
};

export function createApp({ logger, prisma }: AppDependencies): Express {
  const app = express();
  app.disable("x-powered-by");

  app.use(
    pinoHttp({
      logger,
      genReqId(_req, res) {
        const requestId = randomUUID();
        res.setHeader("x-request-id", requestId);
        return requestId;
      },
      customLogLevel(_req, res, error) {
        if (error || res.statusCode >= 500) {
          return "error";
        }
        if (res.statusCode >= 400) {
          return "warn";
        }
        return "info";
      },
    }),
  );
  app.use(express.json());

  const requireManagementKey = createApiKeyAuth(prisma, "management");
  const requireEvaluationKey = createApiKeyAuth(prisma, "evaluation");

  app.use("/api/v1/flags", requireManagementKey);
  app.use("/api/v1/flags", createFlagsRouter(prisma));
  app.use("/api/v1/api-keys", requireManagementKey);
  app.use("/api/v1/api-keys", createApiKeysRouter(prisma));
  app.use("/api/v1/audit-logs", requireManagementKey);
  app.use("/api/v1/evaluate", requireEvaluationKey);
  app.use("/api/v1/evaluate", createEvaluateRouter(prisma, logger));

  app.use(notFoundHandler);
  app.use(createErrorHandler(logger));

  return app;
}
