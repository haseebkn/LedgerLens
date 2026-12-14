import pino from "pino";
import { env } from "../config.js";

export const loggerOptions = {
  level: env.LOG_LEVEL,
  redact: {
    paths: ["authorization", "cookie", "password", "apiKey", "token", "answerText", "question",
      "userMessage", "toolEvidence", "transcript", "after", "before", "email", "body", "headers"]
      .flatMap(key => [key, "*." + key, "*.*." + key]),
    remove: true,
  },
};

export const logger = pino(loggerOptions);
