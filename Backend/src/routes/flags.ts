import type { PrismaClient, RuleOperator } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import { getAuthenticatedApiKey } from "../auth.ts";
import { AppError, parseWithSchema, ValidationError } from "../lib/errors.ts";

const FLAG_KEY_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const ATTRIBUTE_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MAX_RULES = 50;
const MAX_CONDITIONS_PER_RULE = 20;
const MAX_CONDITION_VALUES = 50;
const MAX_CONDITION_VALUE_LENGTH = 256;
const MAX_NAME_LENGTH = 120;
const MAX_DESCRIPTION_LENGTH = 500;

const flagOperatorSchema = z.enum(["equals", "not_equals", "in", "not_in"]);
type FlagOperator = z.infer<typeof flagOperatorSchema>;

const conditionSchema = z
  .strictObject({
    attribute: z
      .string()
      .min(1, "Attribute must be at least 1 character.")
      .max(64, "Attribute must be at most 64 characters.")
      .regex(ATTRIBUTE_NAME_PATTERN, "Attribute must match ^[A-Za-z_][A-Za-z0-9_]{0,63}$."),
    operator: flagOperatorSchema,
    values: z.array(
      z
        .string()
        .min(1, "Condition values must be at least 1 character.")
        .max(MAX_CONDITION_VALUE_LENGTH, "Condition values must be at most 256 characters."),
    ),
  })
  .superRefine((condition, ctx) => {
    const count = condition.values.length;
    if (condition.operator === "equals" || condition.operator === "not_equals") {
      if (count !== 1) {
        ctx.addIssue({
          code: "custom",
          path: ["values"],
          message: `${condition.operator} requires exactly one value.`,
        });
      }
      return;
    }

    if (count < 1 || count > MAX_CONDITION_VALUES) {
      ctx.addIssue({
        code: "custom",
        path: ["values"],
        message: `${condition.operator} requires between 1 and 50 values.`,
      });
    }
  });

const ruleSchema = z.strictObject({
  conditions: z
    .array(conditionSchema)
    .max(MAX_CONDITIONS_PER_RULE, "A rule may have at most 20 conditions."),
});

const flagNameSchema = z
  .string()
  .transform((value) => value.trim())
  .pipe(z.string().max(MAX_NAME_LENGTH, "Name must be at most 120 characters."))
  .transform((value) => (value.length === 0 ? null : value))
  .nullable()
  .optional();

const flagDescriptionSchema = z
  .string()
  .max(MAX_DESCRIPTION_LENGTH, "Description must be at most 500 characters.")
  .nullable()
  .optional();

const createFlagBodySchema = z.strictObject({
  key: z
    .string()
    .min(1, "Key must be at least 1 character.")
    .max(64, "Key must be at most 64 characters.")
    .regex(FLAG_KEY_PATTERN, "Key must match ^[a-z][a-z0-9_-]{0,63}$."),
  defaultValue: z.boolean(),
  name: flagNameSchema,
  description: flagDescriptionSchema,
  rolloutPercentage: z
    .number()
    .int("Rollout percentage must be an integer.")
    .min(0, "Rollout percentage must be at least 0.")
    .max(100, "Rollout percentage must be at most 100.")
    .default(0),
  rules: z
    .array(ruleSchema)
    .max(MAX_RULES, "A flag may have at most 50 rules.")
    .default([]),
});

export interface FlagConditionResponse {
  readonly attribute: string;
  readonly operator: FlagOperator;
  readonly values: string[];
}

export interface FlagRuleResponse {
  readonly id: string;
  readonly conditions: FlagConditionResponse[];
}

export interface FlagResponse {
  readonly id: string;
  readonly key: string;
  readonly name: string | null;
  readonly description: string | null;
  readonly defaultValue: boolean;
  readonly rolloutPercentage: number;
  readonly rules: FlagRuleResponse[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly archivedAt: string | null;
}

interface StoredFlag {
  readonly id: string;
  readonly key: string;
  readonly name: string | null;
  readonly description: string | null;
  readonly defaultValue: boolean;
  readonly rolloutPercentage: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly archivedAt: Date | null;
  readonly rules: ReadonlyArray<{
    readonly id: string;
    readonly conditions: ReadonlyArray<{
      readonly attribute: string;
      readonly operator: RuleOperator;
      readonly values: string[];
    }>;
  }>;
}

const FLAG_INCLUDE = {
  rules: {
    orderBy: { position: "asc" },
    include: {
      conditions: {
        orderBy: { position: "asc" },
      },
    },
  },
} as const;

function toFlagResponse(flag: StoredFlag): FlagResponse {
  return {
    id: flag.id,
    key: flag.key,
    name: flag.name,
    description: flag.description,
    defaultValue: flag.defaultValue,
    rolloutPercentage: flag.rolloutPercentage,
    rules: flag.rules.map((rule) => ({
      id: rule.id,
      conditions: rule.conditions.map((condition) => ({
        attribute: condition.attribute,
        operator: condition.operator,
        values: [...condition.values],
      })),
    })),
    createdAt: flag.createdAt.toISOString(),
    updatedAt: flag.updatedAt.toISOString(),
    archivedAt: flag.archivedAt === null ? null : flag.archivedAt.toISOString(),
  };
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "P2002"
  );
}

export function createFlagsRouter(prisma: PrismaClient): Router {
  const router = Router();

  router.post("/", async (req, res, next) => {
    try {
      const body = parseWithSchema(createFlagBodySchema, req.body);
      const actor = getAuthenticatedApiKey(res);

      let response: FlagResponse;
      try {
        response = await prisma.$transaction(async (tx) => {
          const created = await tx.flag.create({
            data: {
              key: body.key,
              name: body.name ?? null,
              description: body.description ?? null,
              defaultValue: body.defaultValue,
              rolloutPercentage: body.rolloutPercentage,
              ...(body.rules.length === 0
                ? {}
                : {
                    rules: {
                      create: body.rules.map((rule, ruleIndex) => ({
                        position: ruleIndex,
                        conditions: {
                          create: rule.conditions.map((condition, conditionIndex) => ({
                            position: conditionIndex,
                            attribute: condition.attribute,
                            operator: condition.operator,
                            values: condition.values,
                          })),
                        },
                      })),
                    },
                  }),
            },
            include: FLAG_INCLUDE,
          });

          const flagResponse = toFlagResponse(created);
          await tx.auditLog.create({
            data: {
              flagId: created.id,
              flagKey: created.key,
              actorApiKeyId: actor.id,
              actorName: actor.name,
              action: "created",
              changes: {
                name: { from: null, to: flagResponse.name },
                description: { from: null, to: flagResponse.description },
                defaultValue: { from: null, to: flagResponse.defaultValue },
                rolloutPercentage: { from: null, to: flagResponse.rolloutPercentage },
                rules: {
                  from: null,
                  to: flagResponse.rules.map((rule) => ({
                    id: rule.id,
                    conditions: rule.conditions.map((condition) => ({
                      attribute: condition.attribute,
                      operator: condition.operator,
                      values: condition.values,
                    })),
                  })),
                },
              },
            },
          });

          return flagResponse;
        });
      } catch (error) {
        if (isUniqueConstraintError(error)) {
          throw new ValidationError([{ path: "key", message: "Flag key already exists." }]);
        }
        throw error;
      }

      res.status(201).json(response);
    } catch (error) {
      next(error);
    }
  });

  router.get("/:id", async (req, res, next) => {
    try {
      const id = req.params.id;
      if (typeof id !== "string" || !UUID_PATTERN.test(id)) {
        throw AppError.notFound();
      }

      const flag = await prisma.flag.findUnique({
        where: { id },
        include: FLAG_INCLUDE,
      });

      if (flag === null) {
        throw AppError.notFound();
      }

      res.status(200).json(toFlagResponse(flag));
    } catch (error) {
      next(error);
    }
  });

  return router;
}
