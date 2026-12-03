import { Hono, type Context, type MiddlewareHandler } from "hono";
import { streamSSE } from "hono/streaming";
import { bodyLimit } from "hono/body-limit";
import { secureHeaders } from "hono/secure-headers";
import { serve } from "@hono/node-server";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { z } from "zod/v4";
import { env } from "./config.js";
import { runAgentTurn } from "./agent-loop.js";
import { toSseFrame, type AgentStreamEvent } from "./streaming-types.js";
import { buildTraceRecord } from "./lib/trace-accumulator.js";
import { writeTraceRecord } from "./lib/trace-writer.js";
import { getMetrics, getTraceById } from "./lib/metrics.js";
import { getLatestEvalReport } from "./lib/eval-reports.js";
import { getRowById, ROW_ID_FORMAT } from "./lib/rows.js";
import { checkReadiness } from "./lib/readiness.js";
import { cognitoSignIn, cognitoVerifier, requireAuth, type AuthVariables, type SignInResult, type VerifyToken } from "./lib/auth.js";
import { UsageLimiter } from "./lib/usage-limits.js";
import { closePool, createPool } from "./db/client.js";
import { closeWarehouse } from "./lib/duckdb.js";
import { logger } from "./lib/logger.js";
import { exportTurnTrace } from "./lib/telemetry.js";
import { getAdvisorMetrics, getAdvisorTrace, recordAgentTurn } from "./db/agent-turns.js";
import { beginThreadTurn, createThread, finishThreadTurn, getThread, listThreads, ThreadBusyError, ThreadNotFoundError } from "./db/threads.js";
import { resolveAdvisorSession } from "./advisor/tenant.js";
import { getAdvisorRowById } from "./advisor/queries.js";
import {
  decideProposal,
  listAuditLog,
  listProposals,
  ProposalConflictError,
  ProposalNotFoundError,
  type ProposalStatus,
} from "./advisor/proposals.js";
import { ingestDocument, IngestValidationError, type ExtractDocumentFn } from "./advisor/ingest.js";
import type { Pool } from "pg";
import type { BetaMessageParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";

interface ServiceLifecycle {
  accepting: boolean;
  shutdown: AbortController;
  activeTurns: Set<Promise<void>>;
}

export interface AppOptions {
  authMode: "cognito" | "none";
  verify?: VerifyToken;
  limiter: UsageLimiter;
  /** Signs in the shared demo user server-side; absent when no demo user is configured. */
  demoSignIn?: () => Promise<SignInResult>;
  /** SSE comment interval, so a long tool step never reaches the ALB's 60 s idle timeout. */
  heartbeatMs?: number;
  /** Shared CloudFront custom header (X-Origin-Verify) blocking direct Lambda Function URL access. */
  originVerifySecret?: string;
  /** Optional Postgres pool enabling Phase 3 multi-advisor mode with RLS, proposals & audit log. */
  advisorPool?: Pool;
  /** Optional extractor override for deterministic testing of POST /api/ingest. */
  ingestExtractFn?: ExtractDocumentFn;
  lifecycle?: ServiceLifecycle;
}

function equalSecret(provided: string, expected: string): boolean {
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

const DEFAULT_HEARTBEAT_MS = 15_000;

/** Routes anyone may call: liveness, readiness, and how to sign in. */
const PUBLIC_PATHS = new Set(["/api/health", "/api/ready", "/api/auth/config", "/api/auth/demo"]);

const ChatRequestSchema = z.object({
  message: z.string().trim().min(1).max(8000),
  thread_id: z.uuid().optional(),
  history: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        content: z.string().min(1).max(8000),
      })
    )
    .max(40)
    .default([]),
}).refine(
  ({ message, history }) => message.length + history.reduce((sum, item) => sum + item.content.length, 0) <= 64000,
  { message: "Conversation exceeds the 64000-character context limit" },
);

export function createApp(options: AppOptions) {
  const app = new Hono<{ Variables: AuthVariables }>();

  app.use("*", async (c, next) => {
    const startedAt = Date.now();
    c.set("requestId", randomUUID());
    if (options.lifecycle && !options.lifecycle.accepting) {
      return c.json({ error: "The service is restarting. Please try again." }, 503);
    }
    await next();
    if (c.req.path !== "/health" && c.req.path !== "/api/health") {
      logger.info({
        trace_id: c.get("requestId"), user_id: c.get("userId"), route: c.req.routePath,
        status: c.res.status, duration_ms: Date.now() - startedAt,
      }, "Request handled");
    }
  });
  app.onError((_error, c) => {
    logger.error({ trace_id: c.get("requestId"), user_id: c.get("userId"), route: c.req.routePath }, "Request failed");
    return c.json({ error: "The request failed. Please try again." }, 500);
  });

  // nosniff, frame denial, no referrer leakage, etc. on every API response.
  app.use("*", secureHeaders());

  // When deployed behind CloudFront + Lambda Function URL, require CloudFront's
  // custom origin header on every route so callers cannot invoke the Function URL
  // directly and bypass CloudFront.
  if (options.originVerifySecret) {
    const expected = options.originVerifySecret;
    app.use("*", async (c, next) => {
      const provided = c.req.header("X-Origin-Verify") ?? "";
      if (!equalSecret(provided, expected)) {
        return c.json({ error: "Forbidden" }, 403);
      }
      return next();
    });
  }

  // Liveness only: no I/O, so it is safe as the load balancer's health check.
  // A fresh deploy with no traces table must still go healthy.
  // The /api/* aliases exist because the public ALB only forwards /api/* to
  // this service; the target-group health check hits the task directly.
  const health = (c: Context) => c.json({ status: "ok" });
  app.get("/health", health);
  app.get("/api/health", health);

  // Readiness: the warehouse opens and the retrieval service answers. For the
  // deploy smoke test and operators; not the ALB check (see lib/readiness.ts).
  const ready = async (c: Context) => {
    const readiness = await checkReadiness(options.advisorPool);
    return c.json({ status: readiness.ready ? "ready" : "not_ready", checks: readiness.checks }, readiness.ready ? 200 : 503);
  };
  app.get("/ready", ready);
  app.get("/api/ready", ready);

  app.get("/api/auth/config", (c) => c.json({
    authRequired: options.authMode === "cognito",
    demoAvailable: Boolean(options.demoSignIn),
    ...(options.advisorPool ? { advisorMode: true } : {}),
  }));

  // "Try the demo": the server signs in the shared demo user, so its password
  // never reaches the browser. The demo user has the same per-user limits as
  // anyone else; the ALB's WAF rate rule limits how often this can be called.
  app.post("/api/auth/demo", async (c) => {
    if (!options.demoSignIn) return c.json({ error: "The demo account is not enabled." }, 404);
    try {
      return c.json(await options.demoSignIn());
    } catch {
      logger.error({ trace_id: c.get("requestId"), user_id: c.get("userId"), route: c.req.routePath }, "Demo sign-in failed");
      return c.json({ error: "The demo account is unavailable right now. Please try again later." }, 503);
    }
  });

  const auth = requireAuth({ mode: options.authMode, verify: options.verify });
  const protect: MiddlewareHandler<{ Variables: AuthVariables }> = (c, next) => (PUBLIC_PATHS.has(c.req.path) ? next() : auth(c, next));
  app.use("/api/*", protect);

  app.get("/api/metrics", async (c) => {
    const days = Number(c.req.query("days") ?? 7);
    if (![1, 7, 30].includes(days)) return c.json({ error: "Choose a 1, 7 or 30 day range." }, 400);
    try {
      c.header("Cache-Control", "no-store");
      if (!options.advisorPool) return c.json(await getMetrics(days));
      const session = await resolveAdvisorSession(options.advisorPool, c.get("userId"));
      if (!session) return c.json({ error: "Advisor account not found" }, 403);
      return c.json(await getAdvisorMetrics(options.advisorPool, session, days));
    } catch {
      logger.error({ trace_id: c.get("requestId"), user_id: c.get("userId"), route: "/api/metrics" }, "Metrics query failed");
      return c.json({ error: "Metrics are unavailable right now." }, 500);
    }
  });

  app.get("/api/evals/latest", (c) => {
    const report = getLatestEvalReport();
    if (!report) return c.json({ error: "No eval report yet — run `npm run eval` in agent/." }, 404);
    return c.json(report);
  });

  app.get("/api/traces/:id", async (c) => {
    const traceId = c.req.param("id");
    try {
      let trace;
      if (options.advisorPool) {
        const session = await resolveAdvisorSession(options.advisorPool, c.get("userId"));
        if (!session) return c.json({ error: "Advisor account not found" }, 403);
        trace = await getAdvisorTrace(options.advisorPool, session, traceId);
      } else {
        trace = await getTraceById(traceId);
      }
      if (!trace) return c.json({ error: "Trace not found" }, 404);
      return c.json(trace);
    } catch {
      logger.error({ trace_id: c.get("requestId"), user_id: c.get("userId"), route: c.req.routePath }, "Trace lookup failed");
      return c.json({ error: "Failed to fetch trace" }, 500);
    }
  });

  // Opens a cited row or computed result for the UI's source drawer.
  app.get("/api/rows/:rowId", async (c) => {
    const rowId = c.req.param("rowId");
    if (!ROW_ID_FORMAT.test(rowId)) return c.json({ error: "Invalid row id" }, 400);
    try {
      let row;
      if (options.advisorPool) {
        const session = await resolveAdvisorSession(options.advisorPool, c.get("userId"));
        if (!session) return c.json({ error: "Advisor account not found" }, 403);
        row = await getAdvisorRowById(options.advisorPool, session, rowId);
      } else {
        row = await getRowById(rowId);
      }
      if (!row) {
        return c.json({
          error: rowId.startsWith("computed_")
            ? "This computed result is no longer available. Ask the question again to recompute it."
            : "Row not found",
        }, 404);
      }
      return c.json(row);
    } catch {
      logger.error({ trace_id: c.get("requestId"), user_id: c.get("userId"), route: c.req.routePath }, "Row lookup failed");
      return c.json({ error: "Failed to load the source row" }, 500);
    }
  });

  // --- Phase 3 Advisor Mode: session context, proposals & append-only audit log ---

  app.get("/api/advisor/context", async (c) => {
    if (!options.advisorPool) return c.json({ advisorMode: false });
    try {
      const session = await resolveAdvisorSession(options.advisorPool, c.get("userId"));
      if (!session) return c.json({ error: "Advisor account not found" }, 403);
      return c.json({ advisorMode: true, ...session });
    } catch {
      logger.error({ trace_id: c.get("requestId"), user_id: c.get("userId"), route: c.req.routePath }, "Advisor context lookup failed");
      return c.json({ error: "Failed to load advisor context" }, 500);
    }
  });

  app.get("/api/threads", async (c) => {
    if (!options.advisorPool) return c.json({ threads: [] });
    const session = await resolveAdvisorSession(options.advisorPool, c.get("userId"));
    if (!session) return c.json({ error: "Advisor account not found" }, 403);
    c.header("Cache-Control", "no-store");
    return c.json({ threads: await listThreads(options.advisorPool, session) });
  });

  app.post("/api/threads", async (c) => {
    if (!options.advisorPool) return c.json({ error: "Advisor mode is not enabled" }, 404);
    const session = await resolveAdvisorSession(options.advisorPool, c.get("userId"));
    if (!session) return c.json({ error: "Advisor account not found" }, 403);
    return c.json(await createThread(options.advisorPool, session), 201);
  });

  app.get("/api/threads/:id", async (c) => {
    if (!options.advisorPool) return c.json({ error: "Advisor mode is not enabled" }, 404);
    const id = z.uuid().safeParse(c.req.param("id"));
    if (!id.success) return c.json({ error: "Invalid thread ID" }, 400);
    const session = await resolveAdvisorSession(options.advisorPool, c.get("userId"));
    if (!session) return c.json({ error: "Advisor account not found" }, 403);
    const thread = await getThread(options.advisorPool, session, id.data);
    if (!thread) return c.json({ error: "Conversation not found" }, 404);
    c.header("Cache-Control", "no-store");
    return c.json(thread);
  });

  app.get("/api/proposals", async (c) => {
    if (!options.advisorPool) return c.json({ advisorMode: false, proposals: [] });
    const rawStatus = c.req.query("status");
    const status = rawStatus === "pending" || rawStatus === "approved" || rawStatus === "rejected"
      ? (rawStatus as ProposalStatus)
      : undefined;
    try {
      const session = await resolveAdvisorSession(options.advisorPool, c.get("userId"));
      if (!session) return c.json({ error: "Advisor account not found" }, 403);
      const proposals = await listProposals(options.advisorPool, session, { status });
      return c.json({ advisorMode: true, proposals });
    } catch {
      logger.error({ trace_id: c.get("requestId"), user_id: c.get("userId"), route: c.req.routePath }, "Proposals lookup failed");
      return c.json({ error: "Failed to load proposals" }, 500);
    }
  });

  const ApproveBodySchema = z.object({
    after: z.record(z.string(), z.unknown()).optional(),
  }).optional();

  app.post("/api/proposals/:id/approve", async (c) => {
    if (!options.advisorPool) return c.json({ error: "Advisor mode is not enabled" }, 404);
    const body = await c.req.json().catch(() => undefined);
    const parsed = ApproveBodySchema.safeParse(body);
    if (!parsed.success) return c.json({ error: "Invalid approval payload", details: parsed.error.issues }, 400);
    try {
      const session = await resolveAdvisorSession(options.advisorPool, c.get("userId"));
      if (!session) return c.json({ error: "Advisor account not found" }, 403);
      const result = await decideProposal(options.advisorPool, session, {
        proposalId: c.req.param("id"),
        decision: "approve",
        editedAfter: parsed.data?.after,
        actorId: session.advisorId,
      });
      return c.json(result);
    } catch (e) {
      if (e instanceof ProposalNotFoundError) return c.json({ error: e.message }, 404);
      if (e instanceof ProposalConflictError) return c.json({ error: e.message }, 409);
      if (e instanceof z.ZodError) return c.json({ error: "Invalid edited fields", details: e.issues }, 400);
      logger.error({ trace_id: c.get("requestId"), user_id: c.get("userId"), route: c.req.routePath }, "Proposal approval failed");
      return c.json({ error: "Failed to approve proposal" }, 500);
    }
  });

  app.post("/api/proposals/:id/reject", async (c) => {
    if (!options.advisorPool) return c.json({ error: "Advisor mode is not enabled" }, 404);
    try {
      const session = await resolveAdvisorSession(options.advisorPool, c.get("userId"));
      if (!session) return c.json({ error: "Advisor account not found" }, 403);
      const result = await decideProposal(options.advisorPool, session, {
        proposalId: c.req.param("id"),
        decision: "reject",
        actorId: session.advisorId,
      });
      return c.json(result);
    } catch (e) {
      if (e instanceof ProposalNotFoundError) return c.json({ error: e.message }, 404);
      if (e instanceof ProposalConflictError) return c.json({ error: e.message }, 409);
      logger.error({ trace_id: c.get("requestId"), user_id: c.get("userId"), route: c.req.routePath }, "Proposal rejection failed");
      return c.json({ error: "Failed to reject proposal" }, 500);
    }
  });

  app.get("/api/audit-log", async (c) => {
    if (!options.advisorPool) return c.json({ advisorMode: false, entries: [] });
    try {
      const session = await resolveAdvisorSession(options.advisorPool, c.get("userId"));
      if (!session) return c.json({ error: "Advisor account not found" }, 403);
      const entries = await listAuditLog(options.advisorPool, session, 100);
      return c.json({ advisorMode: true, entries });
    } catch {
      logger.error({ trace_id: c.get("requestId"), user_id: c.get("userId"), route: c.req.routePath }, "Audit log lookup failed");
      return c.json({ error: "Failed to load audit log" }, 500);
    }
  });

  const IngestRequestSchema = z.object({
    kind: z.enum(["transcript", "eml"]),
    filename: z.string().trim().max(200).optional(),
    content: z.string().trim().min(1, "Document content is required").max(60_000),
    clientId: z.string().trim().max(120).optional(),
  });

  app.use("/api/ingest", bodyLimit({
    maxSize: 128 * 1024,
    onError: (c) => c.json({ error: "Request body exceeds 128 KiB" }, 413),
  }));

  app.post("/api/ingest", async (c) => {
    if (!options.advisorPool) return c.json({ error: "Advisor mode is not enabled" }, 404);
    const body = await c.req.json().catch(() => null);
    const parsed = IngestRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: "Invalid ingest request", details: parsed.error.issues }, 400);
    }

    const userId = c.get("userId");
    const decision = options.limiter.begin(userId);
    if (!decision.allowed) {
      c.header("Retry-After", String(decision.retryAfterSeconds));
      return c.json({ error: decision.message, reason: decision.reason, retryAfterSeconds: decision.retryAfterSeconds }, 429);
    }

    let tokensUsed = 0;
    try {
      const session = await resolveAdvisorSession(options.advisorPool, userId);
      if (!session) return c.json({ error: "Advisor account not found" }, 403);
      const result = await ingestDocument(
        options.advisorPool,
        session,
        {
          kind: parsed.data.kind,
          filename: parsed.data.filename,
          content: parsed.data.content,
          clientId: parsed.data.clientId,
          signal: c.req.raw.signal,
        },
        options.ingestExtractFn ? { extractFn: options.ingestExtractFn } : undefined,
      );
      tokensUsed = result.usage.inputTokens + result.usage.outputTokens;
      return c.json(result, 201);
    } catch (e) {
      if (e instanceof IngestValidationError) return c.json({ error: e.message }, 400);
      if (e instanceof z.ZodError) return c.json({ error: "Extracted output failed validation", details: e.issues }, 422);
      logger.error({ trace_id: c.get("requestId"), user_id: c.get("userId"), route: c.req.routePath }, "Document ingest failed");
      return c.json({ error: "Failed to ingest document" }, 500);
    } finally {
      options.limiter.record(userId, tokensUsed);
    }
  });

  app.use("/api/chat", bodyLimit({
    maxSize: 128 * 1024,
    onError: (c) => c.json({ error: "Request body exceeds 128 KiB" }, 413),
  }));

  app.post("/api/chat", async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = ChatRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: "Invalid request", details: parsed.error.issues }, 400);
    }
    if (options.advisorPool && parsed.data.history.length > 0) {
      return c.json({ error: "Advisor history is loaded from the conversation on the server." }, 400);
    }
    if (!options.advisorPool && parsed.data.thread_id) {
      return c.json({ error: "Saved conversations require Advisor Mode." }, 400);
    }

    const userId = c.get("userId");
    const decision = options.limiter.begin(userId);
    if (!decision.allowed) {
      c.header("Retry-After", String(decision.retryAfterSeconds));
      return c.json({ error: decision.message, reason: decision.reason, retryAfterSeconds: decision.retryAfterSeconds }, 429);
    }

    const advisorSession = options.advisorPool
      ? await resolveAdvisorSession(options.advisorPool, userId)
      : null;
    if (options.advisorPool && !advisorSession) return c.json({ error: "Advisor account not found" }, 403);

    const traceId = c.get("requestId");
    const thread = parsed.data.thread_id && options.advisorPool && advisorSession
      ? { id: parsed.data.thread_id, pool: options.advisorPool, tenant: advisorSession }
      : undefined;
    let history: BetaMessageParam[] = parsed.data.history.map((m) => ({
      role: m.role,
      content: m.content,
    }));
    if (thread) {
      try {
        history = await beginThreadTurn(thread.pool, thread.tenant, thread.id, traceId,
          parsed.data.message.length, env.AGENT_TURN_TIMEOUT_MS + 60_000);
      } catch (error) {
        if (error instanceof ThreadNotFoundError) return c.json({ error: "Conversation not found" }, 404);
        if (error instanceof ThreadBusyError) return c.json({ error: "This conversation already has an active turn. Try again shortly." }, 409);
        throw error;
      }
    }

    const startedAt = Date.now();
    const { promise: finished, resolve: finish } = Promise.withResolvers<void>();
    const activeTurns = options.lifecycle?.activeTurns;
    activeTurns?.add(finished);
    c.header("Cache-Control", "no-store");
    return streamSSE(c, async (stream) => {
      const events: AgentStreamEvent[] = [];
      let answer = "";
      let saved = false;
      const controller = new AbortController();
      const stop = () => controller.abort();
      const shutdown = options.lifecycle?.shutdown.signal;
      stream.onAbort(stop);
      c.req.raw.signal.addEventListener("abort", stop, { once: true });
      shutdown?.addEventListener("abort", stop, { once: true });
      if (c.req.raw.signal.aborted || shutdown?.aborted) stop();
      // SSE comment lines carry no event, so clients ignore them, but they keep
      // the connection from looking idle to the load balancer.
      const heartbeat = setInterval(() => {
        if (!stream.aborted) stream.write(": keepalive\n\n").catch(() => {});
      }, options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS);
      try {
        for await (const event of runAgentTurn({
          history,
          userMessage: parsed.data.message,
          traceId,
          signal: controller.signal,
          ...(options.advisorPool && advisorSession
            ? { advisorContext: { pool: options.advisorPool, tenant: advisorSession } }
            : {}),
        })) {
          if (event.type === "text_delta") answer += event.text;
          if (event.type === "text_correction") answer = event.text;
          if (event.type === "done" && thread && !controller.signal.aborted && answer.trim()) {
            await finishThreadTurn(thread.pool, thread.tenant, thread.id, traceId, { question: parsed.data.message, answer });
            saved = true;
          }
          events.push(event);
          if (!stream.aborted) await stream.write(toSseFrame(event));
          if (event.type === "done" || (event.type === "error" && event.fatal)) break;
        }
      } catch {
        logger.error({ trace_id: c.get("requestId"), user_id: c.get("userId"), route: c.req.routePath }, "Agent response failed");
        const event: AgentStreamEvent = {
          type: "error", traceId: events[0]?.traceId ?? traceId, fatal: true,
          ...(controller.signal.aborted ? { code: "client_aborted" as const } : {}),
          message: "The response was interrupted. Please try again.",
        };
        events.push(event);
        if (!stream.aborted) await stream.write(toSseFrame(event));
      } finally {
        clearInterval(heartbeat);
        c.req.raw.signal.removeEventListener("abort", stop);
        shutdown?.removeEventListener("abort", stop);
        try {
          if (controller.signal.aborted && !events.some((event) => event.type === "done" || (event.type === "error" && event.fatal))) {
            events.push({
              type: "error", traceId: events[0]?.traceId ?? traceId, fatal: true,
              message: "Client disconnected.", code: "client_aborted",
            });
          }
          const record = buildTraceRecord(events, parsed.data.message);
          if (record.trace_id === "unknown") record.trace_id = traceId;
          if (!events.some((event) => event.type === "done")) record.total_duration_ms = Date.now() - startedAt;
          options.limiter.record(userId,
            record.input_tokens + record.output_tokens + record.cache_creation_input_tokens + record.cache_read_input_tokens);
          const logFields = { trace_id: record.trace_id, user_id: userId, route: "/api/chat" };
          logger.info({
            ...logFields, stop_reason: record.stop_reason, duration_ms: record.total_duration_ms,
            cost_usd: record.cost_usd, turn_error: Number(record.errored),
          }, "Agent turn finished");
          const persistence = options.advisorPool && advisorSession
            ? recordAgentTurn(options.advisorPool, advisorSession, record)
            : writeTraceRecord(record);
          await Promise.all([
            Promise.resolve(persistence).catch(() => logger.error(logFields, "Turn metrics write failed")),
            exportTurnTrace(record, startedAt, events).catch(() => logger.warn(logFields, "Trace export failed")),
            thread && !saved
              ? finishThreadTurn(thread.pool, thread.tenant, thread.id, traceId)
                .catch(() => logger.error(logFields, "Conversation lease release failed"))
              : undefined,
          ]);
        } finally {
          try {
            if (!stream.aborted) await stream.close();
          } finally {
            activeTurns?.delete(finished);
            finish();
          }
        }
      }
    });
  });

  return app;
}

function optionsFromEnv(): AppOptions {
  const cognito = env.AUTH_MODE === "cognito";
  const demo = cognito && env.DEMO_USERNAME && env.DEMO_PASSWORD
    ? { username: env.DEMO_USERNAME, password: env.DEMO_PASSWORD }
    : null;
  return {
    authMode: env.AUTH_MODE,
    verify: cognito ? cognitoVerifier(env.COGNITO_USER_POOL_ID!, env.COGNITO_CLIENT_ID!) : undefined,
    limiter: new UsageLimiter({
      turnsPerHour: env.TURNS_PER_HOUR,
      userTokensPerDay: env.USER_TOKENS_PER_DAY,
      globalTokensPerDay: env.GLOBAL_TOKENS_PER_DAY,
    }),
    demoSignIn: demo
      ? () => cognitoSignIn({
          region: env.COGNITO_USER_POOL_ID!.split("_")[0]!,
          clientId: env.COGNITO_CLIENT_ID!,
          ...demo,
        })
      : undefined,
    originVerifySecret: env.ORIGIN_VERIFY_SECRET,
    advisorPool: env.DATABASE_URL ? createPool(env.DATABASE_URL) : undefined,
  };
}

const lifecycle: ServiceLifecycle = { accepting: true, shutdown: new AbortController(), activeTurns: new Set() };
const options = { ...optionsFromEnv(), lifecycle };
options.advisorPool?.on("error", () => logger.error({ component: "postgres" }, "Idle Postgres connection failed"));
const app = createApp(options);

// Only start listening when this file is run directly (`tsx src/index.ts` /
// `node dist/index.js`) — importing `app` for tests must not bind a port.
// Compares resolved filesystem paths (via fileURLToPath) rather than raw
// strings, since a naive `file://` string comparison breaks on Windows
// (backslash vs forward-slash path separators, drive-letter casing).
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const server = serve({ fetch: app.fetch, hostname: env.HOST, port: env.PORT }, ({ port }) => {
    logger.info({ port, auth_mode: env.AUTH_MODE }, "Agent service listening");
  });

  const loopDelay = env.LOG_LEVEL === "debug" ? monitorEventLoopDelay({ resolution: 20 }) : undefined;
  loopDelay?.enable();
  const diagnostics = loopDelay && setInterval(() => {
    const { rss, heapUsed } = process.memoryUsage();
    logger.debug({ rss_bytes: rss, heap_bytes: heapUsed, event_loop_p95_ms: loopDelay.percentile(95) / 1e6 }, "Process diagnostics");
    loopDelay.reset();
  }, 1_000);
  diagnostics?.unref();

  let stopping = false;
  const shutdown = async (signal: NodeJS.Signals) => {
    if (stopping) return;
    stopping = true;
    lifecycle.accepting = false;
    logger.info({ signal, active_turns: lifecycle.activeTurns.size }, "Draining agent service");
    const softDeadline = setTimeout(() => lifecycle.shutdown.abort(), 20_000);
    const hardDeadline = setTimeout(() => {
      logger.error({ signal }, "Agent shutdown deadline exceeded");
      process.exit(1);
    }, 30_000);
    try {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      await Promise.all(lifecycle.activeTurns);
      await Promise.all([closePool(options.advisorPool), closeWarehouse()]);
      logger.info({ signal }, "Agent service stopped");
    } catch {
      process.exitCode = 1;
      logger.error({ signal }, "Agent shutdown failed");
    } finally {
      if (diagnostics) clearInterval(diagnostics);
      loopDelay?.disable();
      clearTimeout(softDeadline);
      clearTimeout(hardDeadline);
    }
  };
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));
}

export { app };
