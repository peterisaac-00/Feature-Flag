import type { PrismaClient } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import { generateApiKey, hashApiKey, type ApiKeyType } from "../lib/api-keys.ts";
import { parseWithSchema } from "../lib/errors.ts";

const API_KEY_NAME_MAX_LENGTH = 120;

const apiKeyNameSchema = z
  .string()
  .transform((value) => value.trim())
  .pipe(z.string().max(API_KEY_NAME_MAX_LENGTH, "Name must be at most 120 characters."))
  .transform((value) => (value.length === 0 ? null : value))
  .nullable()
  .optional();

const createApiKeyBodySchema = z.strictObject({
  type: z.enum(["management", "evaluation"]),
  name: apiKeyNameSchema,
});

export interface ApiKeyMetadataResponse {
  readonly id: string;
  readonly type: ApiKeyType;
  readonly name: string | null;
  readonly createdAt: string;
  readonly revokedAt: string | null;
}

export interface CreatedApiKeyResponse extends ApiKeyMetadataResponse {
  readonly key: string;
}

export function createApiKeysRouter(prisma: PrismaClient): Router {
  const router = Router();

  router.post("/", async (req, res, next) => {
    try {
      const body = parseWithSchema(createApiKeyBodySchema, req.body);
      const apiKey = generateApiKey(body.type);
      const record = await prisma.apiKey.create({
        data: {
          type: body.type,
          name: body.name ?? null,
          keyHash: hashApiKey(apiKey),
        },
        select: {
          id: true,
          type: true,
          name: true,
          createdAt: true,
          revokedAt: true,
        },
      });

      const response: CreatedApiKeyResponse = {
        id: record.id,
        type: record.type,
        name: record.name,
        createdAt: record.createdAt.toISOString(),
        revokedAt: record.revokedAt === null ? null : record.revokedAt.toISOString(),
        key: apiKey,
      };

      res.status(201).json(response);
    } catch (error) {
      next(error);
    }
  });

  return router;
}
