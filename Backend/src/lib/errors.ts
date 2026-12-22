import { z, type ZodError } from "zod";

export interface ValidationIssue {
  readonly path: string;
  readonly message: string;
}

export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details: unknown;

  constructor(statusCode: number, code: string, message: string, details: unknown = null) {
    super(message);
    this.name = "AppError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }

  static unauthorized(message = "Authentication required."): AppError {
    return new AppError(401, "unauthorized", message);
  }

  static forbiddenKeyType(message = "API key type is not allowed for this route."): AppError {
    return new AppError(403, "forbidden_key_type", message);
  }

  static notFound(message = "Resource not found."): AppError {
    return new AppError(404, "not_found", message);
  }

  static serviceUnavailable(message = "Service unavailable."): AppError {
    return new AppError(503, "service_unavailable", message);
  }
}

export class ValidationError extends AppError {
  constructor(issues: readonly ValidationIssue[], message = "Request validation failed.") {
    super(400, "validation_error", message, { issues });
    this.name = "ValidationError";
  }
}

export function zodIssues(error: ZodError): ValidationIssue[] {
  return error.issues.map((issue) => ({
    path: issue.path.map(String).join("."),
    message: issue.message,
  }));
}

export function parseWithSchema<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new ValidationError(zodIssues(result.error));
  }
  return result.data;
}
