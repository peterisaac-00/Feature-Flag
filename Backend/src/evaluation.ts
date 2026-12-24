import { createHash } from "node:crypto";
import type { RuleOperator } from "@prisma/client";

export type EvaluationReason =
  | "RULE_MATCH"
  | "ROLLOUT_EXCLUDED"
  | "NO_RULE_MATCH"
  | "DEFAULT"
  | "FLAG_NOT_FOUND"
  | "FLAG_ARCHIVED";

export interface EvaluationCondition {
  readonly attribute: string;
  readonly operator: RuleOperator;
  readonly values: readonly string[];
}

export interface EvaluationRule {
  readonly conditions: readonly EvaluationCondition[];
}

export interface EvaluatableFlag {
  readonly key: string;
  readonly defaultValue: boolean;
  readonly rolloutPercentage: number;
  readonly rules: readonly EvaluationRule[];
}

export type EvaluationContext = Readonly<Record<string, string>>;

export interface EvaluationDecision {
  readonly flagKey: string;
  readonly enabled: boolean;
  readonly reason: EvaluationReason;
}

const BUCKET_SPACE = 10_000n;
const UINT64_SPACE = 1n << 64n;

const FLAG_KEY_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const ATTRIBUTE_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const VALID_OPERATORS: ReadonlySet<string> = new Set<RuleOperator>([
  "equals",
  "not_equals",
  "in",
  "not_in",
]);
const MAX_RULES = 50;
const MAX_CONDITIONS_PER_RULE = 20;
const MAX_CONDITION_VALUES = 50;
const MAX_CONDITION_VALUE_LENGTH = 256;

export class InvalidFlagConfigurationError extends Error {
  constructor() {
    super("Flag configuration is invalid.");
    this.name = "InvalidFlagConfigurationError";
  }
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidCondition(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }

  const { attribute, operator, values } = value;
  if (typeof attribute !== "string" || !ATTRIBUTE_NAME_PATTERN.test(attribute)) {
    return false;
  }
  if (typeof operator !== "string" || !VALID_OPERATORS.has(operator)) {
    return false;
  }
  if (!Array.isArray(values)) {
    return false;
  }

  if (operator === "equals" || operator === "not_equals") {
    if (values.length !== 1) {
      return false;
    }
  } else if (values.length < 1 || values.length > MAX_CONDITION_VALUES) {
    return false;
  }

  return values.every(
    (entry) =>
      typeof entry === "string" &&
      entry.length >= 1 &&
      entry.length <= MAX_CONDITION_VALUE_LENGTH,
  );
}

function isValidRule(value: unknown): boolean {
  if (!isRecord(value) || !Array.isArray(value.conditions)) {
    return false;
  }
  return (
    value.conditions.length <= MAX_CONDITIONS_PER_RULE &&
    value.conditions.every(isValidCondition)
  );
}

export function isValidFlagConfiguration(value: unknown): value is EvaluatableFlag {
  if (!isRecord(value)) {
    return false;
  }
  if (typeof value.key !== "string" || !FLAG_KEY_PATTERN.test(value.key)) {
    return false;
  }
  if (typeof value.defaultValue !== "boolean") {
    return false;
  }
  if (
    typeof value.rolloutPercentage !== "number" ||
    !Number.isInteger(value.rolloutPercentage) ||
    value.rolloutPercentage < 0 ||
    value.rolloutPercentage > 100
  ) {
    return false;
  }
  if (!Array.isArray(value.rules) || value.rules.length > MAX_RULES) {
    return false;
  }
  return value.rules.every(isValidRule);
}

export function compileFlagConfiguration(value: unknown): EvaluatableFlag {
  if (!isValidFlagConfiguration(value)) {
    throw new InvalidFlagConfigurationError();
  }

  return {
    key: value.key,
    defaultValue: value.defaultValue,
    rolloutPercentage: value.rolloutPercentage,
    rules: value.rules.map((rule) => ({
      conditions: rule.conditions.map((condition) => ({
        attribute: condition.attribute,
        operator: condition.operator,
        values: [...condition.values],
      })),
    })),
  };
}

export function getErrorClass(error: unknown): string {
  return error instanceof Error && error.name.length > 0 ? error.name : typeof error;
}

export interface FlagEvaluationFailure {
  readonly errorClass: string;
}

export interface FlagEvaluationOutcome {
  readonly decision: EvaluationDecision;
  readonly failure: FlagEvaluationFailure | null;
}

export function evaluateFlagWithFallback(
  value: unknown,
  context: EvaluationContext,
  flagKey: string,
): FlagEvaluationOutcome {
  let defaultValue = false;
  try {
    if (isRecord(value) && typeof value.defaultValue === "boolean") {
      defaultValue = value.defaultValue;
    }
    const compiledFlag = compileFlagConfiguration(value);
    defaultValue = compiledFlag.defaultValue;
    return {
      decision: evaluateActiveFlag(compiledFlag, context, flagKey),
      failure: null,
    };
  } catch (error) {
    return {
      decision: { flagKey, enabled: defaultValue, reason: "DEFAULT" },
      failure: { errorClass: getErrorClass(error) },
    };
  }
}

export function computeRolloutBucket(flagKey: string, userId: string): number {
  const digest = createHash("sha256").update(`${flagKey}:${userId}`, "utf8").digest();
  const n = digest.readBigUInt64BE(0);
  return Number((n * BUCKET_SPACE) / UINT64_SPACE);
}

function conditionMatches(condition: EvaluationCondition, context: EvaluationContext): boolean {
  if (!Object.hasOwn(context, condition.attribute)) {
    return false;
  }

  const contextValue = context[condition.attribute];
  if (typeof contextValue !== "string") {
    return false;
  }

  switch (condition.operator) {
    case "equals":
      return condition.values.length === 1 && contextValue === condition.values[0];
    case "not_equals":
      return condition.values.length === 1 && contextValue !== condition.values[0];
    case "in":
      return condition.values.includes(contextValue);
    case "not_in":
      return !condition.values.includes(contextValue);
  }
}

export function ruleMatches(rule: EvaluationRule, context: EvaluationContext): boolean {
  return rule.conditions.every((condition) => conditionMatches(condition, context));
}

export function firstMatchingRuleIndex(
  rules: readonly EvaluationRule[],
  context: EvaluationContext,
): number {
  let index = 0;
  for (const rule of rules) {
    if (ruleMatches(rule, context)) {
      return index;
    }
    index += 1;
  }
  return -1;
}

export function evaluateActiveFlag(
  flag: EvaluatableFlag,
  context: EvaluationContext,
  flagKey: string = flag.key,
): EvaluationDecision {
  if (firstMatchingRuleIndex(flag.rules, context) === -1) {
    return { flagKey, enabled: false, reason: "NO_RULE_MATCH" };
  }

  const userId = context.userId;
  if (typeof userId !== "string") {
    throw new Error("Evaluation context requires userId");
  }

  const bucket = computeRolloutBucket(flag.key, userId);
  if (bucket < flag.rolloutPercentage * 100) {
    return { flagKey, enabled: true, reason: "RULE_MATCH" };
  }

  return { flagKey, enabled: false, reason: "ROLLOUT_EXCLUDED" };
}
