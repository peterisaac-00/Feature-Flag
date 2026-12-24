import { describe, expect, it } from "vitest";
import {
  compileFlagConfiguration,
  evaluateFlagWithFallback,
  getErrorClass,
  InvalidFlagConfigurationError,
  isValidFlagConfiguration,
  type EvaluationContext,
} from "../src/evaluation.ts";

function validFlag(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key: "new-checkout",
    defaultValue: false,
    rolloutPercentage: 100,
    rules: [{ conditions: [] }],
    ...overrides,
  };
}

function condition(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    attribute: "country",
    operator: "equals",
    values: ["DE"],
    ...overrides,
  };
}

describe("M2.4 flag configuration validation", () => {
  it("accepts valid configurations at the documented boundaries", () => {
    expect(isValidFlagConfiguration(validFlag())).toBe(true);
    expect(
      isValidFlagConfiguration(
        validFlag({
          key: "a".repeat(64),
          defaultValue: true,
          rolloutPercentage: 0,
          rules: [],
        }),
      ),
    ).toBe(true);

    const twentyConditions = Array.from({ length: 20 }, () => condition());
    expect(
      isValidFlagConfiguration(
        validFlag({ rules: [{ conditions: twentyConditions }] }),
      ),
    ).toBe(true);

    const fiftyRules = Array.from({ length: 50 }, () => ({ conditions: [] }));
    expect(isValidFlagConfiguration(validFlag({ rules: fiftyRules }))).toBe(true);

    expect(
      isValidFlagConfiguration(
        validFlag({
          rolloutPercentage: 100,
          rules: [
            {
              conditions: [
                condition({ attribute: "_Country", operator: "not_equals", values: ["US"] }),
                condition({ attribute: "plan", operator: "in", values: Array(50).fill("pro") }),
                condition({ attribute: "tier", operator: "not_in", values: ["x".repeat(256)] }),
              ],
            },
          ],
        }),
      ),
    ).toBe(true);
  });

  it.each([
    ["null", null],
    ["array", []],
    ["string", "flag"],
    ["empty object", {}],
    ["invalid key uppercase", validFlag({ key: "NewCheckout" })],
    ["overlong key", validFlag({ key: `a${"b".repeat(64)}` })],
    ["non-boolean defaultValue", validFlag({ defaultValue: "true" })],
    ["negative rollout", validFlag({ rolloutPercentage: -1 })],
    ["rollout above 100", validFlag({ rolloutPercentage: 101 })],
    ["fractional rollout", validFlag({ rolloutPercentage: 10.5 })],
    ["non-number rollout", validFlag({ rolloutPercentage: "50" })],
    ["rules not an array", validFlag({ rules: null })],
    [
      "more than 50 rules",
      validFlag({ rules: Array.from({ length: 51 }, () => ({ conditions: [] })) }),
    ],
    ["rule not an object", validFlag({ rules: [null] })],
    ["conditions not an array", validFlag({ rules: [{ conditions: null }] })],
    [
      "more than 20 conditions",
      validFlag({
        rules: [{ conditions: Array.from({ length: 21 }, () => condition()) }],
      }),
    ],
    ["condition not an object", validFlag({ rules: [{ conditions: [null] }] })],
    [
      "invalid attribute name",
      validFlag({ rules: [{ conditions: [condition({ attribute: "bad-attribute" })] }] }),
    ],
    ["empty attribute name", validFlag({ rules: [{ conditions: [condition({ attribute: "" })] }] })],
    ["overlong attribute name", validFlag({ rules: [{ conditions: [condition({ attribute: "a".repeat(65) })] }] })],
    [
      "unknown operator",
      validFlag({ rules: [{ conditions: [condition({ operator: "contains" })] }] }),
    ],
    [
      "values not an array",
      validFlag({ rules: [{ conditions: [condition({ values: "DE" })] }] }),
    ],
    [
      "equals with zero values",
      validFlag({ rules: [{ conditions: [condition({ operator: "equals", values: [] })] }] }),
    ],
    [
      "equals with two values",
      validFlag({
        rules: [{ conditions: [condition({ operator: "equals", values: ["DE", "US"] })] }],
      }),
    ],
    [
      "not_equals with two values",
      validFlag({
        rules: [{ conditions: [condition({ operator: "not_equals", values: ["DE", "US"] })] }],
      }),
    ],
    [
      "in with zero values",
      validFlag({ rules: [{ conditions: [condition({ operator: "in", values: [] })] }] }),
    ],
    [
      "not_in with 51 values",
      validFlag({
        rules: [
          {
            conditions: [
              condition({ operator: "not_in", values: Array.from({ length: 51 }, (_, index) => String(index)) }),
            ],
          },
        ],
      }),
    ],
    [
      "empty condition value",
      validFlag({ rules: [{ conditions: [condition({ values: [""] })] }] }),
    ],
    [
      "overlong condition value",
      validFlag({ rules: [{ conditions: [condition({ values: ["v".repeat(257)] })] }] }),
    ],
    [
      "non-string condition value",
      validFlag({ rules: [{ conditions: [condition({ values: [123] })] }] }),
    ],
  ] as ReadonlyArray<readonly [string, unknown]>)("rejects %s", (_label, candidate) => {
    expect(isValidFlagConfiguration(candidate)).toBe(false);
    expect(() => compileFlagConfiguration(candidate)).toThrow(InvalidFlagConfigurationError);
  });

  it("compiles a sanitized copy of a valid stored flag", () => {
    const stored = {
      id: "flag-id",
      key: "new-checkout",
      name: null,
      description: null,
      defaultValue: true,
      rolloutPercentage: 50,
      archivedAt: null,
      rules: [
        {
          id: "rule-id",
          position: 0,
          conditions: [
            {
              id: "condition-id",
              position: 0,
              attribute: "country",
              operator: "equals",
              values: ["DE"],
            },
          ],
        },
      ],
    };

    expect(compileFlagConfiguration(stored)).toEqual({
      key: "new-checkout",
      defaultValue: true,
      rolloutPercentage: 50,
      rules: [
        {
          conditions: [{ attribute: "country", operator: "equals", values: ["DE"] }],
        },
      ],
    });
  });
});

describe("M2.4 evaluation fallback", () => {
  const context: EvaluationContext = { userId: "user-1042", country: "DE" };

  it("returns successful decisions without a failure", () => {
    expect(evaluateFlagWithFallback(validFlag(), context, "new-checkout")).toEqual({
      decision: { flagKey: "new-checkout", enabled: true, reason: "RULE_MATCH" },
      failure: null,
    });

    expect(
      evaluateFlagWithFallback(
        validFlag({ defaultValue: true, rolloutPercentage: 0 }),
        context,
        "new-checkout",
      ),
    ).toEqual({
      decision: { flagKey: "new-checkout", enabled: false, reason: "ROLLOUT_EXCLUDED" },
      failure: null,
    });

    expect(
      evaluateFlagWithFallback(
        validFlag({
          defaultValue: true,
          rules: [{ conditions: [condition({ values: ["US"] })] }],
        }),
        context,
        "new-checkout",
      ),
    ).toEqual({
      decision: { flagKey: "new-checkout", enabled: false, reason: "NO_RULE_MATCH" },
      failure: null,
    });
  });

  it("returns DEFAULT with the stored defaultValue for invalid configuration", () => {
    for (const defaultValue of [true, false]) {
      const outcome = evaluateFlagWithFallback(
        validFlag({ defaultValue, rules: [{ conditions: [condition({ values: [] })] }] }),
        context,
        "new-checkout",
      );

      expect(outcome).toEqual({
        decision: { flagKey: "new-checkout", enabled: defaultValue, reason: "DEFAULT" },
        failure: { errorClass: "InvalidFlagConfigurationError" },
      });
      expect(Object.keys(outcome.decision).sort()).toEqual(["enabled", "flagKey", "reason"]);
    }
  });

  it("returns DEFAULT with the stored defaultValue when evaluation throws", () => {
    const throwingContext: EvaluationContext = Object.defineProperty({}, "userId", {
      enumerable: true,
      get() {
        throw new TypeError("context secret marker");
      },
    }) as EvaluationContext;

    for (const defaultValue of [true, false]) {
      const outcome = evaluateFlagWithFallback(
        validFlag({ defaultValue }),
        throwingContext,
        "new-checkout",
      );

      expect(outcome).toEqual({
        decision: { flagKey: "new-checkout", enabled: defaultValue, reason: "DEFAULT" },
        failure: { errorClass: "TypeError" },
      });
      expect(JSON.stringify(outcome.decision)).not.toContain("context secret marker");
    }
  });

  it("returns DEFAULT when reading stored configuration throws", () => {
    const stored = validFlag({ defaultValue: true });
    Object.defineProperty(stored, "rules", {
      enumerable: true,
      get() {
        throw new RangeError("storage detail");
      },
    });

    expect(evaluateFlagWithFallback(stored, context, "new-checkout")).toEqual({
      decision: { flagKey: "new-checkout", enabled: true, reason: "DEFAULT" },
      failure: { errorClass: "RangeError" },
    });
  });

  it("derives only the error class for failures", () => {
    expect(getErrorClass(new InvalidFlagConfigurationError())).toBe(
      "InvalidFlagConfigurationError",
    );
    expect(getErrorClass(new TypeError("secret detail"))).toBe("TypeError");
    expect(getErrorClass("secret detail")).toBe("string");
  });
});
