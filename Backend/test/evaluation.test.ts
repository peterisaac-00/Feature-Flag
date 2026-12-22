import { describe, expect, it } from "vitest";
import {
  computeRolloutBucket,
  evaluateActiveFlag,
  ruleMatches,
  type EvaluatableFlag,
  type EvaluationContext,
} from "../src/evaluation.ts";

function flagWith(overrides: Partial<EvaluatableFlag> = {}): EvaluatableFlag {
  return {
    key: "new-checkout",
    defaultValue: false,
    rolloutPercentage: 100,
    rules: [{ conditions: [] }],
    ...overrides,
  };
}

describe("M1.8 evaluation", () => {
  it("maps documented SHA-256 inputs to stable rollout buckets", () => {
    expect(computeRolloutBucket("new-checkout", "user-1042")).toBe(2742);
    expect(computeRolloutBucket("zero-rollout", "user-1042")).toBe(3423);
    expect(computeRolloutBucket("flag", "user-1")).toBe(8428);
    expect(computeRolloutBucket("another", "user-2")).toBe(9836);
  });

  it("keeps buckets deterministic, independent across flags, and within 0-9999", () => {
    for (let index = 0; index < 500; index += 1) {
      const userId = `user-${String(index)}`;
      const first = computeRolloutBucket("checkout", userId);
      const second = computeRolloutBucket("checkout", userId);
      expect(first).toBe(second);
      expect(first).toBeGreaterThanOrEqual(0);
      expect(first).toBeLessThan(10000);
    }

    expect(computeRolloutBucket("checkout", "user-1")).not.toBe(
      computeRolloutBucket("other-flag", "user-1"),
    );
  });

  it("evaluates a catch-all rule at the 100% and 0% rollout edges", () => {
    const context: EvaluationContext = { userId: "user-1042" };

    expect(evaluateActiveFlag(flagWith({ rolloutPercentage: 100 }), context)).toEqual({
      flagKey: "new-checkout",
      enabled: true,
      reason: "RULE_MATCH",
    });

    expect(
      evaluateActiveFlag(flagWith({ defaultValue: true, rolloutPercentage: 0 }), context),
    ).toEqual({
      flagKey: "new-checkout",
      enabled: false,
      reason: "ROLLOUT_EXCLUDED",
    });
  });

  it("uses the bucket threshold for partial rollouts", () => {
    const context: EvaluationContext = { userId: "user-1042" };
    const bucket = computeRolloutBucket("new-checkout", "user-1042");

    expect(bucket).toBe(2742);
    expect(evaluateActiveFlag(flagWith({ rolloutPercentage: 28 }), context).reason).toBe(
      "RULE_MATCH",
    );
    expect(evaluateActiveFlag(flagWith({ rolloutPercentage: 27 }), context).reason).toBe(
      "ROLLOUT_EXCLUDED",
    );
  });

  it("returns NO_RULE_MATCH when no rule matches", () => {
    const context: EvaluationContext = { userId: "user-1042", country: "US" };

    expect(
      evaluateActiveFlag(flagWith({ defaultValue: true, rules: [] }), context),
    ).toEqual({
      flagKey: "new-checkout",
      enabled: false,
      reason: "NO_RULE_MATCH",
    });

    expect(
      evaluateActiveFlag(
        flagWith({
          defaultValue: true,
          rules: [{ conditions: [{ attribute: "country", operator: "equals", values: ["DE"] }] }],
        }),
        context,
      ),
    ).toEqual({
      flagKey: "new-checkout",
      enabled: false,
      reason: "NO_RULE_MATCH",
    });
  });

  it("matches the documented rule operators with exact string comparison", () => {
    const context: EvaluationContext = { userId: "user-1042", country: "DE", plan: "pro" };

    expect(
      ruleMatches(
        { conditions: [{ attribute: "country", operator: "equals", values: ["DE"] }] },
        context,
      ),
    ).toBe(true);
    expect(
      ruleMatches(
        { conditions: [{ attribute: "country", operator: "equals", values: ["de"] }] },
        context,
      ),
    ).toBe(false);
    expect(
      ruleMatches(
        { conditions: [{ attribute: "country", operator: "not_equals", values: ["US"] }] },
        context,
      ),
    ).toBe(true);
    expect(
      ruleMatches(
        { conditions: [{ attribute: "plan", operator: "in", values: ["free", "pro"] }] },
        context,
      ),
    ).toBe(true);
    expect(
      ruleMatches(
        { conditions: [{ attribute: "plan", operator: "not_in", values: ["free", "trial"] }] },
        context,
      ),
    ).toBe(true);

    for (const operator of ["equals", "not_equals", "in", "not_in"] as const) {
      expect(
        ruleMatches(
          { conditions: [{ attribute: "missing", operator, values: ["DE"] }] },
          context,
        ),
      ).toBe(false);
    }
  });
});
