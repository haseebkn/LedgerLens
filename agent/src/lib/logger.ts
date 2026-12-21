import pino from "pino";
import { env } from "../config.js";

const operationalFields = new Set([
  "trace_id", "user_id", "route", "model", "code", "upstream_status", "component",
  "cost_usd", "duration_ms", "turn_error", "port", "auth_mode", "rss_bytes", "heap_bytes",
  "event_loop_p95_ms", "signal", "active_turns",
]);

export const loggerOptions = {
  level: env.LOG_LEVEL,
  // Only scalar operational fields belong in an application log. Untrusted
  // request or proposal objects may contain secrets at any nesting depth.
  formatters: {
    log(fields: Record<string, unknown>) {
      return Object.fromEntries(Object.entries(fields).filter(([key, value]) =>
        operationalFields.has(key) && ["string", "number", "boolean"].includes(typeof value)));
    },
  },
  redact: {
    paths: ["authorization", "cookie", "password", "apiKey", "token", "answerText", "question",
      "userMessage", "toolEvidence", "transcript", "after", "before", "email", "body", "headers"]
      .flatMap(key => [key, "*." + key, "*.*." + key]),
    remove: true,
  },
};

export const logger = pino(loggerOptions);
