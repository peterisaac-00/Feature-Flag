import http from "node:http";
import https from "node:https";
import { describe, expect, it, vi } from "vitest";
import {
  evaluateFlagWithFallback,
  type EvaluationContext,
  type EvaluatableFlag,
} from "../src/evaluation.ts";

describe("M2.5 synchronous evaluation contract", () => {
  const flag: EvaluatableFlag = {
    key: "new-checkout",
    defaultValue: false,
    rolloutPercentage: 100,
    rules: [{ conditions: [] }],
  };
  const context: EvaluationContext = {
    userId: "user-1042",
    country: "DE",
    secret_attr_key_marker: "ctx-secret-marker",
  };

  it("returns decisions synchronously without network calls or scheduled work", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("outbound fetch attempted");
    });
    const httpRequestSpy = vi.spyOn(http, "request").mockImplementation(() => {
      throw new Error("outbound http request attempted");
    });
    const httpsRequestSpy = vi.spyOn(https, "request").mockImplementation(() => {
      throw new Error("outbound https request attempted");
    });
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(() => {
      throw new Error("background timer attempted");
    });
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval").mockImplementation(() => {
      throw new Error("background interval attempted");
    });
    const setImmediateSpy = vi.spyOn(globalThis, "setImmediate").mockImplementation(() => {
      throw new Error("background immediate attempted");
    });
    const queueMicrotaskSpy = vi.spyOn(globalThis, "queueMicrotask").mockImplementation(() => {
      throw new Error("background microtask attempted");
    });

    try {
      const outcome = evaluateFlagWithFallback(flag, context, "new-checkout");
      expect(outcome).toEqual({
        decision: { flagKey: "new-checkout", enabled: true, reason: "RULE_MATCH" },
        failure: null,
      });
      expect(outcome instanceof Promise).toBe(false);

      const invalid = evaluateFlagWithFallback(
        {
          ...flag,
          defaultValue: true,
          rules: [
            {
              conditions: [{ attribute: "country", operator: "equals", values: [] }],
            },
          ],
        },
        context,
        "new-checkout",
      );
      expect(invalid).toEqual({
        decision: { flagKey: "new-checkout", enabled: true, reason: "DEFAULT" },
        failure: { errorClass: "InvalidFlagConfigurationError" },
      });
      expect(invalid instanceof Promise).toBe(false);

      for (const spy of [
        fetchSpy,
        httpRequestSpy,
        httpsRequestSpy,
        setTimeoutSpy,
        setIntervalSpy,
        setImmediateSpy,
        queueMicrotaskSpy,
      ]) {
        expect(spy).not.toHaveBeenCalled();
      }
    } finally {
      vi.restoreAllMocks();
    }
  });
});
