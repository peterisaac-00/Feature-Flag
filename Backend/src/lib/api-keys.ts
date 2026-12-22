import { createHash, randomBytes } from "node:crypto";

export type ApiKeyType = "management" | "evaluation";

const API_KEY_PREFIXES: Readonly<Record<ApiKeyType, string>> = {
  management: "ffm_",
  evaluation: "ffe_",
};

const API_KEY_RANDOM_BYTES = 32;

export function generateApiKey(type: ApiKeyType): string {
  const prefix = API_KEY_PREFIXES[type];
  return `${prefix}${randomBytes(API_KEY_RANDOM_BYTES).toString("base64url")}`;
}

export function hashApiKey(plaintext: string): string {
  return createHash("sha256").update(plaintext, "utf8").digest("hex");
}
