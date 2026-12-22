import pino, { type DestinationStream, type Logger } from "pino";
import type { LogLevel } from "../config.ts";

const REDACT_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  "res.headers[\"set-cookie\"]",
  "authorization",
  "cookie",
  "apiKey",
  "plaintextKey",
  "keyHash",
  "hash",
  "password",
  "secret",
  "token",
  "*.authorization",
  "*.apiKey",
  "*.plaintextKey",
  "*.keyHash",
  "*.hash",
  "*.password",
  "*.secret",
  "*.token",
];

export function createLogger(level: LogLevel = "info", destination?: DestinationStream): Logger {
  const options = {
    level,
    redact: {
      paths: REDACT_PATHS,
      censor: "[Redacted]",
    },
  };

  return destination ? pino(options, destination) : pino(options);
}
