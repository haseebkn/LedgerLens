import { z } from "zod";
import { hasModelPricing } from "./lib/usage.js";

function verifiedDatabaseUrl(value: string): boolean {
  try {
    const url = new URL(value);
    const modes = url.searchParams.getAll("sslmode");
    return ["postgres:", "postgresql:"].includes(url.protocol) && !!url.hostname &&
      !!url.username && url.pathname.length > 1 && modes.length === 1 && modes[0] === "verify-full" &&
      !["ssl", "host", "connectionString"].some(key => url.searchParams.has(key));
  } catch {
    return false;
  }
}

/**
 * Fail-fast environment schema. The process refuses to boot rather than
 * running with a missing credential or a silently-wrong default — the
 * TypeScript mirror of config/settings.py on the Python side.
 */
const EnvSchema = z.object({
  HOST: z.string().min(1).default("127.0.0.1"),
  PORT: z.coerce.number().int().positive().max(65535).default(8787),
  PORTFOLIO_DEMO: z.enum(["true", "false"]).default("false").transform(value => value === "true"),
  ANTHROPIC_API_KEY: z.string().optional(),
  AGENT_MODEL: z.string().refine(hasModelPricing, "AGENT_MODEL has no token pricing configured").default("claude-sonnet-5"),
  AGENT_FALLBACK_MODEL: z.string().default("claude-haiku-5-5")
    .refine((value) => value === "" || hasModelPricing(value), "AGENT_FALLBACK_MODEL has no token pricing configured")
    .transform((value) => value || undefined),
  ANTHROPIC_TIMEOUT_MS: z.coerce.number().int().positive().default(20_000),
  ANTHROPIC_MAX_RETRIES: z.coerce.number().int().min(0).max(5).default(2),
  AGENT_TURN_TIMEOUT_MS: z.coerce.number().int().positive().max(600_000).default(90_000),
  // Optional override of the Anthropic API endpoint, for the CI smoke test's
  // fake model server. Empty means "not set", never "use an empty URL".
  ANTHROPIC_BASE_URL: z.preprocess((v) => (v === "" ? undefined : v), z.string().url().optional()),

  // The single user's local zone, used to resolve "today", "last month",
  // and similar relative dates in each request.
  USER_TIME_ZONE: z
    .string()
    .default("America/St_Johns")
    .refine(
      (zone) => {
        try {
          new Intl.DateTimeFormat("en-US", { timeZone: zone }).format();
          return true;
        } catch {
          return false;
        }
      },
      { message: "USER_TIME_ZONE must be a valid IANA time zone" }
    ),

  // Path to the DuckDB warehouse file, relative to the repo root.
  DUCKDB_PATH: z.string().default("../financial_engine.db"),

  // Optional Postgres + pgvector connection string for Phase 3 Advisor Mode.
  // When set, /api/chat runs the advisor toolset under Postgres RLS and
  // exposes /api/proposals and /api/audit-log.
  DATABASE_URL: z.preprocess((v) => (v === "" ? undefined : v), z.string().min(1).optional()),
  HOSTED_ADVISOR: z.enum(["true", "false"]).default("false").transform(value => value === "true"),
  DB_APP_ROLE: z.string().optional(),
  DB_RO_ROLE: z.string().optional(),
  DEFAULT_ADVISOR_ID: z.string().min(1).default("adv_sarah"),

  // Retrieval backend: "http" calls the Python ChromaDB/sentence-transformers
  // service; "local" searches main_analytics.fct_context_rows in-process so
  // AWS Lambda can serve the demo without a 3 GiB Python container.
  RETRIEVAL_MODE: z.enum(["http", "local"]).default("http"),
  RETRIEVAL_SERVICE_URL: z.string().url().default("http://127.0.0.1:8100"),
  RETRIEVAL_SERVICE_TOKEN: z.preprocess((v) => (v === "" ? undefined : v), z.string().min(1).optional()),

  // Shared header secret injected by CloudFront (X-Origin-Verify) so callers
  // cannot bypass CloudFront and invoke the Lambda Function URL directly.
  ORIGIN_VERIFY_SECRET: z.preprocess((v) => (v === "" ? undefined : v), z.string().min(1).optional()),

  // Agent loop bounds.
  MAX_TOOL_ITERATIONS: z.coerce.number().int().positive().default(8),
  TASK_BUDGET_TOKENS: z.coerce.number().int().min(20000).default(64000),

  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.preprocess((value) => value === "" ? undefined : value, z.url({ protocol: /^https?$/ }).optional()),
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: z.preprocess((value) => value === "" ? undefined : value, z.url({ protocol: /^https?$/ }).optional()),

  // Sign-in. "none" is for local development and tests only: every request
  // is one local user. Deployments set "cognito" (infra/aws/ecs.tf).
  AUTH_MODE: z.enum(["cognito", "none"]).default("none"),
  COGNITO_USER_POOL_ID: z.string().regex(/^[a-z]{2}-[a-z]+-\d_[A-Za-z0-9]+$/, "COGNITO_USER_POOL_ID looks like us-east-1_AbC123").optional(),
  COGNITO_CLIENT_ID: z.string().min(1).optional(),
  // The shared "Try the demo" account. Its password stays on the server.
  DEMO_USERNAME: z.string().min(1).optional(),
  DEMO_PASSWORD: z.string().min(1).optional(),

  // Spend limits, enforced before each turn (src/lib/usage-limits.ts).
  TURNS_PER_HOUR: z.coerce.number().int().positive().default(20),
  USER_TOKENS_PER_DAY: z.coerce.number().int().positive().default(300_000),
  GLOBAL_TOKENS_PER_DAY: z.coerce.number().int().positive().default(3_000_000),
}).superRefine((value, ctx) => {
  if (value.PORTFOLIO_DEMO) {
    if (!value.DATABASE_URL || value.RETRIEVAL_MODE !== "local" ||
        value.ANTHROPIC_API_KEY || value.ANTHROPIC_BASE_URL) {
      ctx.addIssue({ code: "custom", path: ["PORTFOLIO_DEMO"], message: "Use a synthetic advisor database, local retrieval and no model credentials or endpoint" });
    }
    if (value.HOSTED_ADVISOR) {
      const url = value.DATABASE_URL && verifiedDatabaseUrl(value.DATABASE_URL) ? new URL(value.DATABASE_URL) : null;
      if (!url || !url.hostname.endsWith(".neon.tech") || url.hostname.split(".")[0]?.endsWith("-pooler") ||
          [...url.searchParams.keys()].some(key => key !== "sslmode" && key !== "channel_binding") ||
          url.username !== "ledgerlens_portfolio" || !value.ORIGIN_VERIFY_SECRET || !value.DEMO_USERNAME) {
        ctx.addIssue({ code: "custom", path: ["PORTFOLIO_DEMO"], message: "Use a direct Neon runtime login, protected origin and Cognito demo account" });
      }
    } else if (value.HOST !== "127.0.0.1") {
      ctx.addIssue({ code: "custom", path: ["PORTFOLIO_DEMO"], message: "Local portfolio runs require loopback" });
    }
  } else if (!value.ANTHROPIC_API_KEY) {
    ctx.addIssue({ code: "custom", path: ["ANTHROPIC_API_KEY"], message: "Required to run the agent loop" });
  }
  if (value.HOSTED_ADVISOR) {
    if (value.AUTH_MODE !== "cognito") {
      ctx.addIssue({ code: "custom", path: ["AUTH_MODE"], message: "Hosted advisor mode requires Cognito" });
    }
    if (!value.DATABASE_URL || !verifiedDatabaseUrl(value.DATABASE_URL)) {
      ctx.addIssue({ code: "custom", path: ["DATABASE_URL"], message: "Expected a Postgres URL with sslmode=verify-full" });
    }
    // These are the two roles granted privileges by the advisor migrations.
    if (value.DB_APP_ROLE !== "ledgerlens_app" || value.DB_RO_ROLE !== "ledgerlens_ro") {
      ctx.addIssue({ code: "custom", path: ["DB_APP_ROLE", "DB_RO_ROLE"], message: "Expected the advisor application and read-only roles" });
    }
  }
  if (value.RETRIEVAL_MODE === "http" && !value.RETRIEVAL_SERVICE_TOKEN) {
    ctx.addIssue({
      code: "custom",
      path: ["RETRIEVAL_SERVICE_TOKEN"],
      message: "RETRIEVAL_SERVICE_TOKEN is required when RETRIEVAL_MODE=http",
    });
  }
  if (value.AUTH_MODE === "cognito") {
    for (const key of ["COGNITO_USER_POOL_ID", "COGNITO_CLIENT_ID"] as const) {
      if (!value[key]) ctx.addIssue({ code: "custom", path: [key], message: `${key} is required when AUTH_MODE=cognito` });
    }
  }
  if (Boolean(value.DEMO_USERNAME) !== Boolean(value.DEMO_PASSWORD)) {
    ctx.addIssue({ code: "custom", path: ["DEMO_PASSWORD"], message: "Set both DEMO_USERNAME and DEMO_PASSWORD, or neither" });
  }
});

export type Env = z.infer<typeof EnvSchema>;

/** Pure parse — exported separately so tests can exercise validation without process.exit. */
export function parseEnv(source: NodeJS.ProcessEnv): z.ZodSafeParseResult<Env> {
  return EnvSchema.safeParse(source);
}

function loadEnv(): Env {
  const result = parseEnv(process.env);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`)
      .join("\n");
    // eslint-disable-next-line no-console
    console.error(`Invalid environment configuration:\n${issues}`);
    process.exit(1);
  }
  return result.data;
}

// Tests get real values from vitest.config.ts's `test.env` block, so this
// runs the same validation path as production rather than special-casing
// the test runner — a broken env schema should fail tests too.
export const env: Env = loadEnv();
