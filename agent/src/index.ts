import { monitorEventLoopDelay } from "node:perf_hooks";
import { closeWarehouse } from "./lib/duckdb.js";
import { exportTurnTrace } from "./lib/telemetry.js";
import { logger } from "./lib/logger.js";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { streamSSE } from "hono/streaming";
import { bodyLimit } from "hono/body-limit";
import { secureHeaders } from "hono/secure-headers";
import { serve } from "@hono/node-server";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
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
import { UsageLimiter, type LimitDecision, type UsageGate, type UsageReservation } from "./lib/usage-limits.js";
import { PostgresUsageLimiter } from "./db/usage-limiter.js";
import { closePool, createPool } from "./db/client.js";
import { resolveAdvisorSession } from "./advisor/tenant.js";
import { portfolioQuestions, portfolioTurn } from "./advisor/portfolio.js";
import { getAdvisorMetrics, getAdvisorTrace, recordAgentTurn } from "./db/agent-turns.js";
import { getAdvisorRowById } from "./advisor/queries.js";
import {
  beginThreadTurn, createThread, finishThreadTurn, getThread, listThreads, renewThreadTurn, ThreadBusyError, ThreadNotFoundError,
} from "./db/threads.js";
import { advanceThreadAnswer, collectThreadEvidence, threadDisplayEvents } from "./lib/thread-evidence.js";
import {
  decideProposal,
  reserveChatRequest,
  listAuditLog,
  listProposals,
  ProposalConflictError,
  ProposalNotFoundError,
  type ProposalStatus,
} from "./advisor/proposals.js";
import { extractWithAnthropic, ingestDocument, IngestKeyConflict, IngestValidationError, type ExtractDocumentFn } from "./advisor/ingest.js";
import type { Pool } from "pg";
import type { BetaMessageParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";

interface ServiceLifecycle {
  accepting: boolean;
  shutdown: AbortController;
  activeTurns: Set<Promise<void>>;
}

export interface AppOptions {
  portfolio?: boolean;
  lifecycle?: ServiceLifecycle;
  authMode: "cognito" | "none";
  verify?: VerifyToken;
  limiter: UsageGate;
  /** Signs in the shared demo user server-side; absent when no demo user is configured. */
  demoSignIn?: () => Promise<SignInResult>;
  /** SSE comment interval, so a long tool step never reaches the ALB's 60 s idle timeout. */
  heartbeatMs?: number;
  /**
   * How long a saved conversation's turn lease lasts between renewals. A
   * running turn renews it; a crashed one frees the conversation within this time.
   */
  threadLeaseMs?: number;
  /** Shared CloudFront custom header (X-Origin-Verify) blocking direct Lambda Function URL access. */
  originVerifySecret?: string;
  /** Optional Postgres pool enabling Phase 3 multi-advisor mode with RLS, proposals & audit log. */
  advisorPool?: Pool;
  /** Optional extractor override for deterministic testing of POST /api/ingest. */
  ingestExtractFn?: ExtractDocumentFn;
}

function equalSecret(provided: string, expected: string): boolean {
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

const DEFAULT_HEARTBEAT_MS = 15_000;
const DEFAULT_THREAD_LEASE_MS = 60_000;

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

function workingTokens(events: AgentStreamEvent[], question: string): number {
  const r = buildTraceRecord(events, question);
  return r.input_tokens + r.output_tokens + r.cache_creation_input_tokens + r.cache_read_input_tokens;
}

// A failed settlement leaves the full reservation charged. Never retry a
// model call or discard an otherwise successful response on this path.
async function settleUsage(reservation: UsageReservation, tokens: number, complete: boolean, traceId: string) {
  try {
    await reservation.record(tokens, complete);
  } catch {
    logger.error({trace_id: traceId}, "Model usage settlement failed");
  }
}

export function createApp(options: AppOptions) {
  if (options.portfolio && !options.advisorPool) throw new Error("Portfolio requires advisor data");
  const app = new Hono<{ Variables: AuthVariables }>();

  app.use("*", async (c, next) => {
    c.set("requestId", randomUUID());
    if (options.lifecycle && !options.lifecycle.accepting) {
      return c.json({ error: "The service is restarting. Please try again." }, 503);
    }
    await next();
  });

  app.onError((_error, c) => {
    logger.error({ trace_id: c.get("requestId"), route: c.req.routePath }, "Unhandled request error");
    return c.json({ error: "Internal server error" }, 500);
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
    const readiness = await checkReadiness(options.advisorPool, options.portfolio && options.authMode === "cognito");
    return c.json({ status: readiness.ready ? "ready" : "not_ready", checks: readiness.checks }, readiness.ready ? 200 : 503);
  };
  app.get("/ready", ready);
  app.get("/api/ready", ready);

  app.get("/api/auth/config", (c) => c.json({
    authRequired: options.authMode === "cognito",
    demoAvailable: Boolean(options.demoSignIn),
    advisorMode: Boolean(options.advisorPool),
    ...(options.portfolio && { portfolioQuestions }),
  }));

  // "Try the demo": the server signs in the shared demo user, so its password
  // never reaches the browser. The demo user has the same per-user limits as
  // anyone else. The portfolio offers only predefined questions.
  app.post("/api/auth/demo", async (c) => {
    if (!options.demoSignIn) return c.json({ error: "The demo account is not enabled." }, 404);
    try {
      return c.json(await options.demoSignIn());
    } catch (e) {
      logger.error({ trace_id: c.get("requestId"), user_id: c.get("userId"), route: c.req.routePath }, "Demo sign-in failed");
      return c.json({ error: "The demo account is unavailable right now. Please try again later." }, 503);
    }
  });

  const auth = requireAuth({ mode: options.authMode, verify: options.verify });
  const protect: MiddlewareHandler<{ Variables: AuthVariables }> = (c, next) => (PUBLIC_PATHS.has(c.req.path) ? next() : auth(c, next));
  app.use("/api/*", async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
  });
  app.use("/api/*", protect);

  // The Cognito demo identity is shared. Never expose user-provided text,
  // private threads, uploads, decisions or traces through a shared session.
  if (options.portfolio) {
    app.use("/api/*", async (c, next) => {
      if (c.req.method === "POST" && c.req.path === "/api/chat") return next();
      if (c.req.method === "GET" && /^\/api\/rows\/computed_(clients|review)_[0-9a-f]{16}$/.test(c.req.path)) return next();
      return c.json({ error: "Unavailable in the guided demo." }, 403);
    });
  }

  app.get("/api/metrics", async (c) => {
    try {
      if (options.advisorPool) {
        const session = await resolveAdvisorSession(options.advisorPool, c.get("userId"), undefined, options.authMode);
        if (!session) return c.json({ error: "Advisor account not found" }, 403);
        const range = z.coerce.number().int().min(1).max(365).safeParse(c.req.query("days") ?? 30);
        if (!range.success) return c.json({ error: "Choose between 1 and 365 days" }, 400);
        return c.json(await getAdvisorMetrics(options.advisorPool, session, range.data));
      }
      return c.json(await getMetrics());
    } catch (e) {
      logger.error({ trace_id: c.get("requestId"), user_id: c.get("userId"), route: c.req.routePath }, "Metrics query failed");
      return c.json({ error: "Metrics are unavailable right now." }, 500);
    }
  });

  app.get("/api/evals/latest", async (c) => {
    // Local reports describe a shared synthetic benchmark. Never expose the
    // host's report directory to a real advisor or an unmapped principal.
    if (options.advisorPool) {
      const session = await resolveAdvisorSession(options.advisorPool, c.get("userId"), undefined, options.authMode);
      if (!session?.isSynthetic) return c.json({ error: "Benchmark unavailable for this account" }, 403);
    }
    const report = getLatestEvalReport();
    if (!report) return c.json({ error: "No eval report yet â€” run `npm run eval` in agent/." }, 404);
    return c.json(report);
  });

  app.get("/api/traces/:id", async (c) => {
    const traceId = c.req.param("id");
    try {
      let trace;
      if (options.advisorPool) {
        const session = await resolveAdvisorSession(options.advisorPool, c.get("userId"), undefined, options.authMode);
        if (!session) return c.json({ error: "Advisor account not found" }, 403);
        trace = await getAdvisorTrace(options.advisorPool, session, traceId);
      } else {
        trace = await getTraceById(traceId);
      }
      if (!trace) return c.json({ error: "Trace not found" }, 404);
      return c.json(trace);
    } catch (e) {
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
        const session = await resolveAdvisorSession(options.advisorPool, c.get("userId"), undefined, options.authMode);
        if (!session) return c.json({ error: "Advisor account not found" }, 403);
        if (options.portfolio && !session.isSynthetic) return c.json({ error: "Synthetic book required" }, 403);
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
    } catch (e) {
      logger.error({ trace_id: c.get("requestId"), user_id: c.get("userId"), route: c.req.routePath }, "Row lookup failed");
      return c.json({ error: "Failed to load the source row" }, 500);
    }
  });

  // --- Phase 3 Advisor Mode: session context, proposals & append-only audit log ---

  app.get("/api/advisor/context", async (c) => {
    if (!options.advisorPool) return c.json({ advisorMode: false });
    try {
      const session = await resolveAdvisorSession(options.advisorPool, c.get("userId"), undefined, options.authMode);
      if (!session) return c.json({ error: "Advisor account not found" }, 403);
      return c.json({ advisorMode: true, ...session });
    } catch (e) {
      logger.error({ trace_id: c.get("requestId"), user_id: c.get("userId"), route: c.req.routePath }, "Advisor context lookup failed");
      return c.json({ error: "Failed to load advisor context" }, 500);
    }
  });

  app.get("/api/threads", async (c) => {
    if (!options.advisorPool) return c.json({ threads: [] });
    const session = await resolveAdvisorSession(options.advisorPool, c.get("userId"), undefined, options.authMode);
    if (!session) return c.json({ error: "Advisor account not found" }, 403);
    c.header("Cache-Control", "no-store");
    return c.json({ threads: await listThreads(options.advisorPool, session) });
  });

  app.post("/api/threads", async (c) => {
    if (!options.advisorPool) return c.json({ error: "Advisor mode is not enabled" }, 404);
    const session = await resolveAdvisorSession(options.advisorPool, c.get("userId"), undefined, options.authMode);
    if (!session) return c.json({ error: "Advisor account not found" }, 403);
    return c.json(await createThread(options.advisorPool, session), 201);
  });

  app.get("/api/threads/:id", async (c) => {
    if (!options.advisorPool) return c.json({ error: "Advisor mode is not enabled" }, 404);
    const id = z.uuid().safeParse(c.req.param("id"));
    if (!id.success) return c.json({ error: "Invalid thread ID" }, 400);
    const session = await resolveAdvisorSession(options.advisorPool, c.get("userId"), undefined, options.authMode);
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
      const session = await resolveAdvisorSession(options.advisorPool, c.get("userId"), undefined, options.authMode);
      if (!session) return c.json({ error: "Advisor account not found" }, 403);
      const proposals = await listProposals(options.advisorPool, session, { status });
      return c.json({ advisorMode: true, proposals });
    } catch (e) {
      logger.error({ trace_id: c.get("requestId"), user_id: c.get("userId"), route: c.req.routePath }, "Proposals lookup failed");
      return c.json({ error: "Failed to load proposals" }, 500);
    }
  });

  const ApproveBodySchema = z.object({
    after: z.record(z.string(), z.unknown()).optional(),
  }).strict();

  app.post("/api/proposals/:id/approve", bodyLimit({
    maxSize: 128 * 1024,
    onError: c => c.json({ error: "Approval body exceeds 128 KiB" }, 413),
  }), async (c) => {
    if (!options.advisorPool) return c.json({ error: "Advisor mode is not enabled" }, 404);
    const rawBody = await c.req.text();
    let body: unknown = {};
    if (rawBody.length > 0) {
      try {
        body = JSON.parse(rawBody);
      } catch {
        return c.json({ error: "Invalid approval payload" }, 400);
      }
    }
    const parsed = ApproveBodySchema.safeParse(body);
    if (!parsed.success) return c.json({ error: "Invalid approval payload", details: parsed.error.issues }, 400);
    try {
      const session = await resolveAdvisorSession(options.advisorPool, c.get("userId"), undefined, options.authMode);
      if (!session) return c.json({ error: "Advisor account not found" }, 403);
      const result = await decideProposal(options.advisorPool, session, {
        proposalId: c.req.param("id"),
        decision: "approve",
        editedAfter: parsed.data.after,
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
      const session = await resolveAdvisorSession(options.advisorPool, c.get("userId"), undefined, options.authMode);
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
      const session = await resolveAdvisorSession(options.advisorPool, c.get("userId"), undefined, options.authMode);
      if (!session) return c.json({ error: "Advisor account not found" }, 403);
      const entries = await listAuditLog(options.advisorPool, session, 100);
      return c.json({ advisorMode: true, entries });
    } catch (e) {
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
    try {
      const session = await resolveAdvisorSession(options.advisorPool, userId, undefined, options.authMode);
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
          idempotencyKey: c.req.header("Idempotency-Key"),
        },
        { extractFn: async (input) => {
          // Replaying a committed upload consumes no model call or usage allowance.
          let decision: LimitDecision;
          try {
            decision = await options.limiter.reserve(userId, session);
          } catch {
            throw new HTTPException(503, {res:c.json({error:"Usage tracking unavailable."},503)});
          }
          if (!decision.allowed) {
            const res = c.json({ error: decision.message, reason: decision.reason, retryAfterSeconds: decision.retryAfterSeconds }, 429);
            res.headers.set("Retry-After", String(decision.retryAfterSeconds));
            throw new HTTPException(429, { res });
          }
          let tokens: number | undefined;
          try {
            const result = await (options.ingestExtractFn ?? extractWithAnthropic)(input);
            tokens = result.inputTokens + result.outputTokens;
            return result;
          } finally {
            await settleUsage(decision, tokens ?? 0, tokens !== undefined, c.get("requestId"));
          }
        } },
      );
      return c.json(result, 201);
    } catch (e) {
      if (e instanceof IngestKeyConflict) return c.json({ error: e.message }, 409);
      if (e instanceof HTTPException) return e.getResponse();
      if (e instanceof IngestValidationError) return c.json({ error: e.message }, 400);
      if (e instanceof z.ZodError) return c.json({ error: "Extracted output failed validation", details: e.issues }, 422);
      logger.error({ trace_id: c.get("requestId"), user_id: c.get("userId"), route: c.req.routePath }, "Document ingest failed");
      return c.json({ error: "Failed to ingest document" }, 500);
    }
  });

  app.use("/api/chat", bodyLimit({
    maxSize: 128 * 1024,
    onError: (c) => c.json({ error: "Request body exceeds 128 KiB" }, 413),
  }));

  app.post("/api/chat", async (c) => {
    const requestKey = c.req.header("Idempotency-Key");
    if (requestKey !== undefined && !z.string().uuid().safeParse(requestKey).success) {
      return c.json({error:"Idempotency-Key must be a UUID."},400);
    }
    const body = await c.req.json().catch(() => null);
    const parsed = ChatRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: "Invalid request", details: parsed.error.issues }, 400);
    }

    if (options.portfolio && (parsed.data.thread_id || parsed.data.history.length ||
        !portfolioQuestions.some(q => q === parsed.data.message))) {
      return c.json({ error: "Choose a guided demo question." }, 400);
    }
    const userId = c.get("userId");
    let advisorSession = null;
    if (options.advisorPool) {
      try {
        advisorSession = await resolveAdvisorSession(options.advisorPool, userId, undefined, options.authMode);
      } catch {
        return c.json({ error: "Advisor context is unavailable. Please try again." }, 503);
      }
      if (!advisorSession) return c.json({ error: "Advisor account not found" }, 403);
    }
    if (options.portfolio && !advisorSession?.isSynthetic) return c.json({ error: "Synthetic book required" }, 403);
    // The private isolation test identity has its own book. Deny the fixed
    // review before reserving quota or streaming any household details.
    if (options.portfolio && parsed.data.message === portfolioQuestions[1] && advisorSession?.advisorId !== "adv_sarah") {
      return c.json({ error: "Review unavailable for this advisor" }, 403);
    }
    if (options.advisorPool && parsed.data.history.length) {
      return c.json({error: "Use a saved conversation for advisor follow-ups."}, 400);
    }
    if (parsed.data.thread_id && !options.advisorPool) return c.json({error: "Saved conversations require Advisor Mode."}, 400);
    let history: BetaMessageParam[] = parsed.data.history.map((m) => ({
      role: m.role,
      content: m.content,
    }));

    const traceId = c.get("requestId");
    const leaseMs = options.threadLeaseMs ?? DEFAULT_THREAD_LEASE_MS;
    const thread = parsed.data.thread_id && options.advisorPool && advisorSession
      ? {id: parsed.data.thread_id, pool: options.advisorPool, tenant: advisorSession} : undefined;
    if (thread) {
      try {
        history = await beginThreadTurn(thread.pool, thread.tenant, thread.id, traceId, parsed.data.message.length, leaseMs);
      } catch (error) {
        if (error instanceof ThreadNotFoundError) return c.json({error: "Conversation not found"}, 404);
        if (error instanceof ThreadBusyError) return c.json({error: "This conversation already has an active turn."}, 409);
        throw error;
      }
    }
    const releaseUnusedTurn = async () => {
      if (thread) await finishThreadTurn(thread.pool, thread.tenant, thread.id, traceId)
        .catch(() => logger.error({trace_id:traceId,route:"/api/chat"}, "Conversation lease release failed"));
    };
    let decision: LimitDecision;
    try {
      decision = await options.limiter.reserve(userId, advisorSession ?? undefined);
    } catch {
      await releaseUnusedTurn();
      return c.json({error:"Usage tracking unavailable."},503);
    }
    if (!decision.allowed) {
      await releaseUnusedTurn();
      c.header("Retry-After", String(decision.retryAfterSeconds));
      return c.json({ error: decision.message, reason: decision.reason, retryAfterSeconds: decision.retryAfterSeconds }, 429);
    }
    if (requestKey && advisorSession && options.advisorPool) {
      let reservation;
      try {
        reservation = await reserveChatRequest(options.advisorPool, advisorSession, requestKey,
          parsed.data.message, parsed.data.thread_id);
      } catch {
        reservation = "unavailable";
      }
      if (reservation !== "new") {
        try {
          await decision.cancelBeforeStart();
        } catch {
          logger.error({trace_id:traceId}, "Unused model reservation release failed");
        }
        await releaseUnusedTurn();
        if (reservation === "unavailable") return c.json({error:"Request tracking unavailable."},503);
        return c.json({error: reservation === "repeat"
          ? "Request already accepted. Check the conversation and pending proposals before retrying."
          : "Idempotency key already used for a different request."},409);
      }
    }
    const startedAt = Date.now();
    let finish!: () => void;
    const finished = new Promise<void>(resolve => { finish = resolve; });
    options.lifecycle?.activeTurns.add(finished);
    c.header("Cache-Control", "no-store");
    return streamSSE(c, async (stream) => {
      const events: AgentStreamEvent[] = [];
      const evidence = thread ? collectThreadEvidence() : undefined;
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
      // Keep the conversation's lease while this turn runs. The lease is short,
      // so a turn whose process dies stops renewing and frees the conversation
      // soon after; a renewal that finds the turn no longer holds it stops.
      let renewing = false;
      const renewal = thread && setInterval(() => {
        if (renewing) return;
        renewing = true;
        renewThreadTurn(thread.pool, thread.tenant, thread.id, traceId, leaseMs)
          .then((held) => { if (!held) clearInterval(renewal); })
          .catch(() => logger.error({ trace_id: traceId, user_id: userId, route: "/api/chat" }, "Conversation lease renewal failed"))
          .finally(() => { renewing = false; });
      }, Math.max(1, Math.floor(leaseMs / 4)));
      try {
        const turn = options.portfolio
          ? portfolioTurn(options.advisorPool!, advisorSession!, parsed.data.message, traceId)
          : runAgentTurn({
              history,
              traceId,
              onToolEvidence: evidence?.add,
              userMessage: parsed.data.message,
              signal: controller.signal,
              ...(options.advisorPool && advisorSession
                ? { advisorContext: { pool: options.advisorPool, tenant: advisorSession } }
                : {}),
            });
        for await (const event of turn) {
          if (thread) {
            answer = advanceThreadAnswer(answer, event);
            if (event.type === "done" && !controller.signal.aborted && answer.trim()) {
              await finishThreadTurn(thread.pool, thread.tenant, thread.id, traceId, {
                question: parsed.data.message, answer, events: threadDisplayEvents([...events, event]),
                results: evidence?.forAnswer(events.flatMap(e => e.type === "citation" ? [e.rowId] : [])),
              });
              saved = true;
            }
          }
          events.push(event);
          if (!stream.aborted) await stream.write(toSseFrame(event));
          if (event.type === "done" || (event.type === "error" && event.fatal)) break;
        }
      } catch (e) {
        logger.error({ trace_id: c.get("requestId"), user_id: c.get("userId"), route: c.req.routePath }, "Agent response failed");
        const event: AgentStreamEvent = {
          type: "error", traceId, fatal: true,
          message: "The response was interrupted. Please try again.",
        };
        events.push(event);
        if (!stream.aborted) await stream.write(toSseFrame(event));
      } finally {
        try {
          c.req.raw.signal.removeEventListener("abort", stop);
          shutdown?.removeEventListener("abort", stop);
          clearInterval(heartbeat);
          clearInterval(renewal);
          if (thread && !saved) {
            await finishThreadTurn(thread.pool, thread.tenant, thread.id, traceId).catch(() => logger.error({ trace_id: traceId, user_id: userId, route: "/api/chat" }, "Conversation lease release failed"));
          }
          if (controller.signal.aborted && !events.some((event) => event.type === "done" || (event.type === "error" && event.fatal))) {
            events.push({
              type: "error", traceId, fatal: true,
              message: "Client disconnected", code: "client_aborted",
            });
          }
          // Charge what the turn actually used, including a failed or abandoned one.
          await settleUsage(decision, workingTokens(events, parsed.data.message),
            events.some(event => event.type === "done"), traceId);
          // Trace persistence is best-effort: a disk/permissions failure here
          // must never take down the response the user already received.
          try {
            const record = buildTraceRecord(events, parsed.data.message, options.portfolio ? "guided" : undefined);
            logger.info({ trace_id: record.trace_id, user_id: userId, route: "/api/chat",
              cost_usd: record.cost_usd, duration_ms: record.total_duration_ms, turn_error: Number(record.errored),
            }, "Agent turn finished");
            await exportTurnTrace(record, startedAt, events).catch(() => logger.warn({ trace_id: traceId }, "Trace export failed"));
            if (options.advisorPool && advisorSession) {
              await recordAgentTurn(options.advisorPool, advisorSession, record);
            } else {
              await writeTraceRecord(record);
            }
          } catch (e) {
            logger.error({ trace_id: c.get("requestId"), user_id: c.get("userId"), route: c.req.routePath }, "Failed to persist trace record");
          }
          if (!stream.aborted) await stream.close();
        } finally {
          options.lifecycle?.activeTurns.delete(finished);
          finish();
        }
      }
    });
  });

  return app;
}

function optionsFromEnv(): AppOptions {
  const cognito = env.AUTH_MODE === "cognito";
  const advisorPool = env.DATABASE_URL ? createPool(env.DATABASE_URL,
    // Lambda should finish as soon as the response and active database work
    // complete. An idle connection otherwise keeps every request open for 5s.
    env.PORTFOLIO_DEMO ? { max: 2, idleTimeoutMillis: 5_000, allowExitOnIdle: true } : undefined) : undefined;
  const limits = {
    turnsPerHour: env.TURNS_PER_HOUR,
    userTokensPerDay: env.USER_TOKENS_PER_DAY,
    globalTokensPerDay: env.GLOBAL_TOKENS_PER_DAY,
  };
  const demo = cognito && env.DEMO_USERNAME && env.DEMO_PASSWORD
    ? { username: env.DEMO_USERNAME, password: env.DEMO_PASSWORD }
    : null;
  return {
    authMode: env.AUTH_MODE,
    portfolio: env.PORTFOLIO_DEMO,
    verify: cognito ? cognitoVerifier(env.COGNITO_USER_POOL_ID!, env.COGNITO_CLIENT_ID!) : undefined,
    limiter: advisorPool
      ? new PostgresUsageLimiter(advisorPool, limits, env.TASK_BUDGET_TOKENS)
      : new UsageLimiter(limits),
    demoSignIn: demo
      ? () => cognitoSignIn({
          region: env.COGNITO_USER_POOL_ID!.split("_")[0]!,
          clientId: env.COGNITO_CLIENT_ID!,
          ...demo,
        })
      : undefined,
    originVerifySecret: env.ORIGIN_VERIFY_SECRET,
    advisorPool,
  };
}

const lifecycle: ServiceLifecycle = { accepting: true, shutdown: new AbortController(), activeTurns: new Set() };
const options = { ...optionsFromEnv(), lifecycle };
options.advisorPool?.on("error", () => logger.error({ component: "postgres" }, "Idle Postgres connection failed"));
const app = createApp(options);

// Only start listening when this file is run directly (`tsx src/index.ts` /
// `node dist/index.js`) â€” importing `app` for tests must not bind a port.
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
