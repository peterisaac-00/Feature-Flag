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
