import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { generateApiKey, hashApiKey } from "../src/lib/api-keys.ts";

const KEY_PATTERNS = {
  management: /^ffm_[A-Za-z0-9_-]{43}$/,
  evaluation: /^ffe_[A-Za-z0-9_-]{43}$/,
} as const;

describe("API key generation and hashing", () => {
  it.each(["management", "evaluation"] as const)("generates %s keys as a prefix plus base64url(32 random bytes)", (type) => {
    const key = generateApiKey(type);

    expect(key).toMatch(KEY_PATTERNS[type]);
    const encoded = key.slice(4);
    const decoded = Buffer.from(encoded, "base64url");
    expect(decoded).toHaveLength(32);
    expect(decoded.toString("base64url")).toBe(encoded);
  });

  it("generates distinct keys on every call", () => {
    const managementKeys = new Set(Array.from({ length: 64 }, () => generateApiKey("management")));
    const evaluationKeys = new Set(Array.from({ length: 64 }, () => generateApiKey("evaluation")));

    expect(managementKeys.size).toBe(64);
    expect(evaluationKeys.size).toBe(64);
  });

  it("hashes the full plaintext key as lowercase SHA-256 hex", () => {
    const key = generateApiKey("management");
    const expected = createHash("sha256").update(key, "utf8").digest("hex");

    const hash = hashApiKey(key);

    expect(hash).toBe(expected);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(key);
  });

  it("matches the standard SHA-256 test vector", () => {
    expect(hashApiKey("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});
