import { describe, expect, it } from "vitest";
import {
  evaluateActiveFlag,
  firstMatchingRuleIndex,
  ruleMatches,
  type EvaluatableFlag,
  type EvaluationCondition,
  type EvaluationContext,
  type EvaluationRule,
} from "../src/evaluation.ts";

function condition(
  attribute: string,
  operator: EvaluationCondition["operator"],
  values: string[],
): EvaluationCondition {
  return { attribute, operator, values };
}

function rule(...conditions: EvaluationCondition[]): EvaluationRule {
  return { conditions };
}

const context: EvaluationContext = {
  userId: "user-1042",
  country: "DE",
  plan: "pro",
  tier: "Gold",
};

describe("M2.1 targeting rule engine", () => {
  describe("operators", () => {
    it("evaluates equals with exact, case-sensitive matches", () => {
      expect(ruleMatches(rule(condition("country", "equals", ["DE"])), context)).toBe(true);
      expect(ruleMatches(rule(condition("country", "equals", ["FR"])), context)).toBe(false);
      expect(ruleMatches(rule(condition("country", "equals", ["de"])), context)).toBe(false);
      expect(
        ruleMatches(rule(condition("tier", "equals", ["Gold"])), context),
      ).toBe(true);
      expect(
        ruleMatches(rule(condition("tier", "equals", ["gold"])), context),
      ).toBe(false);
    });

    it("evaluates not_equals with exact, case-sensitive matches", () => {
      expect(ruleMatches(rule(condition("country", "not_equals", ["US"])), context)).toBe(true);
      expect(ruleMatches(rule(condition("country", "not_equals", ["DE"])), context)).toBe(false);
      expect(ruleMatches(rule(condition("country", "not_equals", ["de"])), context)).toBe(true);
      expect(
        ruleMatches(rule(condition("tier", "not_equals", ["Gold"])), context),
      ).toBe(false);
      expect(
        ruleMatches(rule(condition("tier", "not_equals", ["gold"])), context),
      ).toBe(true);
    });

    it("evaluates in when the context value is an exact member of the values", () => {
      expect(
        ruleMatches(rule(condition("country", "in", ["FR", "DE", "US"])), context),
      ).toBe(true);
      expect(
        ruleMatches(rule(condition("plan", "in", ["free", "pro"])), context),
      ).toBe(true);
      expect(
        ruleMatches(rule(condition("country", "in", ["FR", "US"])), context),
      ).toBe(false);
      expect(
        ruleMatches(rule(condition("country", "in", ["de", "fr"])), context),
      ).toBe(false);
    });

    it("evaluates not_in when the context value is not an exact member of the values", () => {
      expect(
        ruleMatches(rule(condition("country", "not_in", ["FR", "US"])), context),
      ).toBe(true);
      expect(
        ruleMatches(rule(condition("country", "not_in", ["FR", "DE", "US"])), context),
      ).toBe(false);
      expect(
        ruleMatches(rule(condition("country", "not_in", ["de", "fr"])), context),
      ).toBe(true);
      expect(
        ruleMatches(rule(condition("tier", "not_in", ["gold", "silver"])), context),
      ).toBe(true);
    });
  });

  it("requires every condition in a rule to match", () => {
    expect(
      ruleMatches(
        rule(
          condition("country", "in", ["DE", "FR"]),
          condition("plan", "equals", ["pro"]),
          condition("tier", "not_in", ["Bronze"]),
        ),
        context,
      ),
    ).toBe(true);

    expect(
      ruleMatches(
        rule(
          condition("country", "in", ["DE", "FR"]),
          condition("plan", "equals", ["free"]),
          condition("tier", "not_in", ["Bronze"]),
        ),
        context,
      ),
    ).toBe(false);

    expect(
      ruleMatches(
        rule(
          condition("country", "in", ["DE", "FR"]),
          condition("plan", "equals", ["pro"]),
          condition("tier", "not_in", ["Gold"]),
        ),
        context,
      ),
    ).toBe(false);

    expect(
      ruleMatches(
        rule(
          condition("country", "in", ["US"]),
          condition("plan", "equals", ["pro"]),
        ),
        context,
      ),
    ).toBe(false);
  });

  it("treats an empty conditions array as a catch-all", () => {
    expect(ruleMatches(rule(), { userId: "user-1" })).toBe(true);
    expect(ruleMatches(rule(), context)).toBe(true);
    expect(firstMatchingRuleIndex([rule()], { userId: "user-1" })).toBe(0);
  });

  it("treats missing attributes as failing every operator", () => {
    const absentContext: EvaluationContext = { userId: "user-1042", country: "DE" };
    const cases: Array<[EvaluationCondition["operator"], string[]]> = [
      ["equals", ["DE"]],
      ["not_equals", ["US"]],
      ["in", ["DE", "FR"]],
      ["not_in", ["US", "FR"]],
    ];

    for (const [operator, values] of cases) {
      expect(
        ruleMatches(rule(condition("plan", operator, values)), absentContext),
        operator,
      ).toBe(false);
    }
  });

  it("does not treat inherited object properties as present context attributes", () => {
    for (const operator of ["equals", "not_equals", "in", "not_in"] as const) {
      expect(
        ruleMatches(
          rule(condition("toString", operator, ["function toString() { [native code] }"])),
          { userId: "user-1042" },
        ),
        operator,
      ).toBe(false);
    }
  });

  describe("rule order and first-match precedence", () => {
    it("returns the index of the first matching rule in array order", () => {
      const nonMatching = rule(condition("country", "equals", ["US"]));
      const firstMatch = rule(condition("country", "equals", ["DE"]));
      const secondMatch = rule(condition("plan", "equals", ["pro"]));

      expect(firstMatchingRuleIndex([nonMatching, firstMatch, secondMatch], context)).toBe(1);
      expect(firstMatchingRuleIndex([firstMatch, secondMatch], context)).toBe(0);
      expect(firstMatchingRuleIndex([], context)).toBe(-1);
      expect(firstMatchingRuleIndex([nonMatching], context)).toBe(-1);
    });

    it("ignores every rule after the first matching rule", () => {
      let laterRuleRead = false;
      const laterRule: EvaluationRule = {
        get conditions(): readonly EvaluationCondition[] {
          laterRuleRead = true;
          throw new Error("Rules after the first match must not be evaluated.");
        },
      };

      expect(firstMatchingRuleIndex([rule(), laterRule], context)).toBe(0);
      expect(laterRuleRead).toBe(false);
      expect(
        firstMatchingRuleIndex(
          [rule(condition("country", "equals", ["US"])), rule(), laterRule],
          context,
        ),
      ).toBe(1);
      expect(laterRuleRead).toBe(false);
    });
  });

  it("returns NO_RULE_MATCH with enabled false regardless of defaultValue or rollout", () => {
    const nonMatchingRules = [rule(condition("country", "equals", ["US"]))];

    for (const defaultValue of [true, false]) {
      for (const rolloutPercentage of [0, 100]) {
        const flag: EvaluatableFlag = {
          key: "new-checkout",
          defaultValue,
          rolloutPercentage,
          rules: nonMatchingRules,
        };
        expect(
          evaluateActiveFlag(flag, context),
          `defaultValue=${String(defaultValue)} rollout=${String(rolloutPercentage)}`,
        ).toEqual({
          flagKey: "new-checkout",
          enabled: false,
          reason: "NO_RULE_MATCH",
        });
        expect(
          evaluateActiveFlag({ ...flag, rules: [] }, context).reason,
          `empty rules defaultValue=${String(defaultValue)} rollout=${String(rolloutPercentage)}`,
        ).toBe("NO_RULE_MATCH");
      }
    }
  });

  it("makes a user eligible from the first matching rule before applying rollout", () => {
    const flag: EvaluatableFlag = {
      key: "new-checkout",
      defaultValue: false,
      rolloutPercentage: 100,
      rules: [
        rule(condition("country", "in", ["DE", "FR"])),
        rule(condition("country", "equals", ["US"])),
      ],
    };

    expect(evaluateActiveFlag(flag, { userId: "user-1042", country: "DE" })).toEqual({
      flagKey: "new-checkout",
      enabled: true,
      reason: "RULE_MATCH",
    });
    expect(evaluateActiveFlag(flag, { userId: "user-1042", country: "US" })).toEqual({
      flagKey: "new-checkout",
      enabled: true,
      reason: "RULE_MATCH",
    });
    expect(evaluateActiveFlag(flag, { userId: "user-1042", country: "GB" })).toEqual({
      flagKey: "new-checkout",
      enabled: false,
      reason: "NO_RULE_MATCH",
    });
  });
});
