import type { PrismaClient } from "@prisma/client";
import type { RequestHandler, Response } from "express";
import { hashApiKey, type ApiKeyType } from "./lib/api-keys.ts";
import { AppError } from "./lib/errors.ts";

export interface AuthenticatedApiKey {
  readonly id: string;
  readonly type: ApiKeyType;
  readonly name: string | null;
}

const AUTHENTICATED_API_KEY_LOCAL = "authenticatedApiKey";
const BEARER_HEADER_PATTERN = /^Bearer[ \t]+([A-Za-z0-9_-]+)$/i;
const API_KEY_FORMAT_PATTERN = /^(?:ffm_|ffe_)[A-Za-z0-9_-]{43}$/;

export function extractBearerApiKey(authorizationHeader: string | undefined): string | null {
  if (authorizationHeader === undefined) {
    return null;
  }

  const match = BEARER_HEADER_PATTERN.exec(authorizationHeader.trim());
  const token = match?.[1];
  if (token === undefined || !API_KEY_FORMAT_PATTERN.test(token)) {
    return null;
  }

  return token;
}

export function createApiKeyAuth(prisma: PrismaClient, expectedType: ApiKeyType): RequestHandler {
  return async (req, res, next) => {
    try {
      const apiKey = extractBearerApiKey(req.headers.authorization);
      if (apiKey === null) {
        throw AppError.unauthorized();
      }

      const record = await prisma.apiKey.findUnique({
        where: { keyHash: hashApiKey(apiKey) },
        select: { id: true, type: true, name: true, revokedAt: true },
      });

      if (record === null || record.revokedAt !== null) {
        throw AppError.unauthorized();
      }

      if (record.type !== expectedType) {
        throw AppError.forbiddenKeyType();
      }

      const authenticatedApiKey: AuthenticatedApiKey = {
        id: record.id,
        type: record.type,
        name: record.name,
      };
      res.locals[AUTHENTICATED_API_KEY_LOCAL] = authenticatedApiKey;
      next();
    } catch (error) {
      next(error);
    }
  };
}

export function getAuthenticatedApiKey(res: Response): AuthenticatedApiKey {
  const apiKey: unknown = res.locals[AUTHENTICATED_API_KEY_LOCAL];
  if (apiKey === undefined) {
    throw new Error("Authenticated API key is not available on this request");
  }
  return apiKey as AuthenticatedApiKey;
}
