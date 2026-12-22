import type { PrismaClient } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import {
  evaluateActiveFlag,
  type EvaluatableFlag,
  type EvaluationDecision,
} from "../evaluation.ts";
import { parseWithSchema } from "../lib/errors.ts";

const FLAG_KEY_MAX_LENGTH = 64;
const MAX_CONTEXT_ATTRIBUTES = 50;
const ATTRIBUTE_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const USER_ID_MAX_LENGTH = 128;
const CONTEXT_VALUE_MAX_LENGTH = 256;

const contextSchema = z
  .record(z.string(), z.string())
  .superRefine((context, ctx) => {
    const attributes = Object.entries(context);

    if (attributes.length > MAX_CONTEXT_ATTRIBUTES) {
      ctx.addIssue({
        code: "custom",
        path: [],
        message: "Context may have at most 50 attributes.",
      });
    }

    for (const [attribute, value] of attributes) {
      if (!ATTRIBUTE_NAME_PATTERN.test(attribute)) {
        ctx.addIssue({
          code: "custom",
          path: [attribute],
          message: "Attribute name must match ^[A-Za-z_][A-Za-z0-9_]{0,63}$.",
        });
      }

      if (attribute === "userId") {
        if (value.length < 1) {
          ctx.addIssue({
            code: "custom",
            path: [attribute],
            message: "userId must be at least 1 character.",
          });
        } else if (value.length > USER_ID_MAX_LENGTH) {
          ctx.addIssue({
            code: "custom",
            path: [attribute],
            message: "userId must be at most 128 characters.",
          });
        }
        continue;
      }

      if (value.length < 1) {
        ctx.addIssue({
          code: "custom",
          path: [attribute],
          message: "Context values must be at least 1 character.",
        });
      } else if (value.length > CONTEXT_VALUE_MAX_LENGTH) {
        ctx.addIssue({
          code: "custom",
          path: [attribute],
          message: "Context values must be at most 256 characters.",
        });
      }
    }

    if (!Object.hasOwn(context, "userId")) {
      ctx.addIssue({
        code: "custom",
        path: ["userId"],
        message: "userId is required.",
      });
    }
  });

const evaluateBodySchema = z.strictObject({
  flagKey: z
    .string()
    .min(1, "Flag key must be at least 1 character.")
    .max(FLAG_KEY_MAX_LENGTH, "Flag key must be at most 64 characters."),
  context: contextSchema,
});

const EVALUATION_FLAG_INCLUDE = {
  rules: {
    orderBy: { position: "asc" },
    include: {
      conditions: {
        orderBy: { position: "asc" },
      },
    },
  },
} as const;

export function createEvaluateRouter(prisma: PrismaClient): Router {
  const router = Router();

  router.post("/", async (req, res, next) => {
    try {
      const body = parseWithSchema(evaluateBodySchema, req.body);

      const flag = await prisma.flag.findUnique({
        where: { key: body.flagKey },
        include: EVALUATION_FLAG_INCLUDE,
      });

      let decision: EvaluationDecision;
      if (flag === null) {
        decision = { flagKey: body.flagKey, enabled: false, reason: "FLAG_NOT_FOUND" };
      } else if (flag.archivedAt !== null) {
        decision = { flagKey: body.flagKey, enabled: false, reason: "FLAG_ARCHIVED" };
      } else {
        const evaluatableFlag: EvaluatableFlag = {
          key: flag.key,
          defaultValue: flag.defaultValue,
          rolloutPercentage: flag.rolloutPercentage,
          rules: flag.rules.map((rule) => ({
            conditions: rule.conditions.map((condition) => ({
              attribute: condition.attribute,
              operator: condition.operator,
              values: condition.values,
            })),
          })),
        };
        decision = evaluateActiveFlag(evaluatableFlag, body.context, body.flagKey);
      }

      res.status(200).json(decision);
    } catch (error) {
      next(error);
    }
  });

  return router;
}
