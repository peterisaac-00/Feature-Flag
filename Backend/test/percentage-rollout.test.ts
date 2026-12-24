import { describe, expect, it } from "vitest";
import {
  computeRolloutBucket,
  evaluateActiveFlag,
  type EvaluatableFlag,
  type EvaluationCondition,
  type EvaluationContext,
  type EvaluationRule,
} from "../src/evaluation.ts";

function catchAllFlag(overrides: Partial<EvaluatableFlag> = {}): EvaluatableFlag {
  return {
    key: "new-checkout",
    defaultValue: false,
    rolloutPercentage: 100,
    rules: [{ conditions: [] }],
    ...overrides,
  };
}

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

describe("M2.3 percentage rollout", () => {
  it("maps fixed SHA-256 vectors to the documented buckets", () => {
    const vectors: ReadonlyArray<readonly [string, string, number]> = [
      ["new-checkout", "user-1042", 2742],
      ["zero-rollout", "user-1042", 3423],
      ["flag", "user-1", 8428],
      ["another", "user-2", 9836],
      ["percentage-test", "user-1", 3452],
      ["new-checkout", "user-0", 24],
      ["new-checkout", "alice@example.com", 8040],
      ["checkout-v2", "用户-42", 5829],
      ["_", "_", 9130],
    ];

    for (const [flagKey, userId, expectedBucket] of vectors) {
      expect(computeRolloutBucket(flagKey, userId)).toBe(expectedBucket);
    }
  });

  it("is deterministic for repeated lookups and unrelated context attributes", () => {
    for (let index = 0; index < 500; index += 1) {
      const userId = `stable-${index}`;
      const bucket = computeRolloutBucket("stable-flag", userId);
      expect(bucket).toBeGreaterThanOrEqual(0);
      expect(bucket).toBeLessThan(10000);
      expect(computeRolloutBucket("stable-flag", userId)).toBe(bucket);
      expect(computeRolloutBucket("stable-flag", userId)).toBe(bucket);
    }

    const firstContext: EvaluationContext = { userId: "user-1042" };
    const reorderedContext: EvaluationContext = {
      plan: "pro",
      userId: "user-1042",
      country: "DE",
    };

    expect(evaluateActiveFlag(catchAllFlag({ rolloutPercentage: 28 }), firstContext)).toEqual({
      flagKey: "new-checkout",
      enabled: true,
      reason: "RULE_MATCH",
    });
    expect(
      evaluateActiveFlag(catchAllFlag({ rolloutPercentage: 28 }), reorderedContext),
    ).toEqual({
      flagKey: "new-checkout",
      enabled: true,
      reason: "RULE_MATCH",
    });
  });

  it("makes every eligible user Off at 0% and On at 100%", () => {
    for (let index = 0; index < 200; index += 1) {
      const context: EvaluationContext = { userId: `edge-${index}` };

      expect(
        evaluateActiveFlag(catchAllFlag({ defaultValue: true, rolloutPercentage: 0 }), context),
      ).toEqual({
        flagKey: "new-checkout",
        enabled: false,
        reason: "ROLLOUT_EXCLUDED",
      });

      expect(
        evaluateActiveFlag(catchAllFlag({ defaultValue: false, rolloutPercentage: 100 }), context),
      ).toEqual({
        flagKey: "new-checkout",
        enabled: true,
        reason: "RULE_MATCH",
      });
    }
  });

  it("uses a strict bucket < rolloutPercentage * 100 threshold", () => {
    expect(computeRolloutBucket("new-checkout", "user-1042")).toBe(2742);
    expect(
      evaluateActiveFlag(catchAllFlag({ rolloutPercentage: 27 }), { userId: "user-1042" }),
    ).toEqual({
      flagKey: "new-checkout",
      enabled: false,
      reason: "ROLLOUT_EXCLUDED",
    });
    expect(
      evaluateActiveFlag(catchAllFlag({ rolloutPercentage: 28 }), { userId: "user-1042" }),
    ).toEqual({
      flagKey: "new-checkout",
      enabled: true,
      reason: "RULE_MATCH",
    });

    expect(computeRolloutBucket("boundary-flag", "boundary-137")).toBe(9100);
    expect(
      evaluateActiveFlag(
        catchAllFlag({ key: "boundary-flag", rolloutPercentage: 91 }),
        { userId: "boundary-137" },
      ),
    ).toEqual({
      flagKey: "boundary-flag",
      enabled: false,
      reason: "ROLLOUT_EXCLUDED",
    });
    expect(
      evaluateActiveFlag(
        catchAllFlag({ key: "boundary-flag", rolloutPercentage: 92 }),
        { userId: "boundary-137" },
      ),
    ).toEqual({
      flagKey: "boundary-flag",
      enabled: true,
      reason: "RULE_MATCH",
    });
  });

  it("never removes a previously included user as the rollout percentage increases", () => {
    for (let index = 0; index < 200; index += 1) {
      const context: EvaluationContext = { userId: `monotonic-${index}` };
      let previouslyIncluded = false;

      for (let percentage = 0; percentage <= 100; percentage += 1) {
        const decision = evaluateActiveFlag(
          catchAllFlag({ defaultValue: true, rolloutPercentage: percentage }),
          context,
        );

        if (previouslyIncluded) {
          expect(decision).toEqual({
            flagKey: "new-checkout",
            enabled: true,
            reason: "RULE_MATCH",
          });
        } else if (decision.enabled) {
          previouslyIncluded = true;
          expect(decision.reason).toBe("RULE_MATCH");
        } else {
          expect(decision).toEqual({
            flagKey: "new-checkout",
            enabled: false,
            reason: "ROLLOUT_EXCLUDED",
          });
        }
      }

      expect(previouslyIncluded).toBe(true);
    }
  });

  it("produces independent buckets across flags for the same user", () => {
    const expectedByFlag: ReadonlyArray<readonly [string, number]> = [
      ["alpha", 9355],
      ["beta", 2193],
      ["gamma", 4578],
      ["delta", 2214],
      ["epsilon", 2353],
    ];

    for (const [flagKey, expectedBucket] of expectedByFlag) {
      expect(computeRolloutBucket(flagKey, "user-1042")).toBe(expectedBucket);
    }
    expect(new Set(expectedByFlag.map(([, bucket]) => bucket)).size).toBe(
      expectedByFlag.length,
    );
  });

  it("keeps the bucket independent of rules, defaultValue, and rule order", () => {
    const context: EvaluationContext = { userId: "user-1042", country: "DE" };
    const matchingRules: ReadonlyArray<readonly EvaluationRule[]> = [
      [rule()],
      [rule(condition("country", "equals", ["DE"])), rule()],
      [rule(condition("country", "in", ["DE", "FR"])), rule()],
    ];

    for (const rules of matchingRules) {
      for (const defaultValue of [false, true]) {
        expect(
          evaluateActiveFlag(
            catchAllFlag({ defaultValue, rolloutPercentage: 28, rules }),
            context,
          ),
        ).toEqual({
          flagKey: "new-checkout",
          enabled: true,
          reason: "RULE_MATCH",
        });

        expect(
          evaluateActiveFlag(
            catchAllFlag({ defaultValue, rolloutPercentage: 27, rules }),
            context,
          ),
        ).toEqual({
          flagKey: "new-checkout",
          enabled: false,
          reason: "ROLLOUT_EXCLUDED",
        });
      }
    }
  });

  it("buckets only users made eligible by a matching rule", () => {
    const matchingContext: EvaluationContext = { userId: "user-1042", country: "DE" };
    const nonMatchingContext: EvaluationContext = { userId: "user-1042", country: "US" };
    const rules = [rule(condition("country", "equals", ["DE"]))];

    expect(
      evaluateActiveFlag(
        catchAllFlag({ defaultValue: true, rolloutPercentage: 0, rules }),
        matchingContext,
      ),
    ).toEqual({
      flagKey: "new-checkout",
      enabled: false,
      reason: "ROLLOUT_EXCLUDED",
    });

    expect(
      evaluateActiveFlag(
        catchAllFlag({ defaultValue: true, rolloutPercentage: 100, rules }),
        nonMatchingContext,
      ),
    ).toEqual({
      flagKey: "new-checkout",
      enabled: false,
      reason: "NO_RULE_MATCH",
    });

    expect(
      evaluateActiveFlag(
        catchAllFlag({ defaultValue: true, rolloutPercentage: 100, rules: [] }),
        matchingContext,
      ),
    ).toEqual({
      flagKey: "new-checkout",
      enabled: false,
      reason: "NO_RULE_MATCH",
    });
  });

  it("distributes buckets near the configured rollout percentage", () => {
    const totalUsers = 10_000;
    const buckets: number[] = [];

    for (let index = 0; index < totalUsers; index += 1) {
      buckets.push(computeRolloutBucket("distribution-check", `user-${index}`));
    }

    expect(buckets.filter((bucket) => bucket < 0).length).toBe(0);
    expect(buckets.filter((bucket) => bucket < 100 * 100).length).toBe(totalUsers);

    const tolerance = totalUsers * 0.015;
    for (const percentage of [0, 10, 25, 37, 50, 90, 100]) {
      const included = buckets.filter((bucket) => bucket < percentage * 100).length;
      expect(Math.abs(included - (totalUsers * percentage) / 100)).toBeLessThanOrEqual(
        tolerance,
      );
    }
  });
});
