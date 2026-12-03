import { createRequire } from "node:module";
import { env } from "../config.js";

type LogFields = Record<string, string | number | boolean | undefined>;
type LogLevel = "debug" | "info" | "warn" | "error";
type Logger = Record<LogLevel, (fields: LogFields, message: string) => void>;

function makeLogger(): Logger {
  const require = createRequire(import.meta.url);
  try {
    const pino = require("pino") as (options: { level: LogLevel }) => Logger;
    return pino({ level: env.LOG_LEVEL ?? "info" });
  } catch (error) {
    // Allows the checkout's offline tests to run with the previously installed modules.
    // A complete production installation provides Pino via the workspace lockfile.
    if (process.env.NODE_ENV !== "test" || (error as NodeJS.ErrnoException).code !== "MODULE_NOT_FOUND") throw error;
    return { debug() {}, info() {}, warn() {}, error() {} };
  }
}

export const logger = makeLogger();
