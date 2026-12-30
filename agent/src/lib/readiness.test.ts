import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";

const mocks = vi.hoisted(() => ({ queryRows: vi.fn() }));
vi.mock("./duckdb.js", () => ({ queryRows: mocks.queryRows }));
import { checkReadiness, checkRetrieval, checkWarehouse } from "./readiness.js";

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("readiness checks", () => {
  it("reports the warehouse ok when a context row can be read", async () => {
    mocks.queryRows.mockResolvedValue([{ row_id: "plaid_1" }]);
    expect(await checkWarehouse()).toBe("ok");
  });

  it("reports the warehouse failed when DuckDB can't open it", async () => {
    mocks.queryRows.mockRejectedValue(new Error("IO Error: file not found"));
    expect(await checkWarehouse()).toBe("failed");
  });

  it("reports retrieval failed on a non-2xx /health or a network error", async () => {
    expect(await checkRetrieval(async () => new Response("{}", { status: 503 }))).toBe("failed");
    expect(await checkRetrieval(async () => { throw new TypeError("fetch failed"); })).toBe("failed");
    expect(await checkRetrieval(async () => new Response("{}", { status: 200 }))).toBe("ok");
  });

  it("checks Postgres tables and pgvector for the advisor demo", async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [{ warehouse: true, retrieval: true }] })
      .mockResolvedValueOnce({ rows: [{ warehouse: true, retrieval: false }] })
      .mockRejectedValueOnce(new Error("offline"));
    const pool = { query } as unknown as Pool;
    expect((await checkReadiness(pool)).ready).toBe(true);
    expect(query.mock.calls[0]![0]).toContain("model_usage_global");
    expect(query.mock.calls[0]![0]).toContain("advisor_model_usage");
    expect(await checkReadiness(pool)).toMatchObject({ ready: false, checks: { retrieval: "failed" } });
    expect(await checkReadiness(pool)).toMatchObject({ ready: false, checks: { warehouse: "failed" } });
    expect(mocks.queryRows).not.toHaveBeenCalled();
  });

  it("is ready only when both checks pass", async () => {
    mocks.queryRows.mockResolvedValue([]);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 })));
    expect(await checkReadiness()).toEqual({ ready: false, checks: { warehouse: "ok", retrieval: "failed" } });
    vi.unstubAllGlobals();
  });

  it("verifies retrieval against the warehouse without HTTP in local retrieval mode", async () => {
    const { env } = await import("../config.js");
    const prev = env.RETRIEVAL_MODE;
    (env as { RETRIEVAL_MODE: "http" | "local" }).RETRIEVAL_MODE = "local";
    try {
      mocks.queryRows.mockResolvedValue([{ row_id: "plaid_1" }]);
      const fetchSpy = vi.fn();
      expect(await checkRetrieval(fetchSpy as unknown as typeof fetch)).toBe("ok");
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      (env as { RETRIEVAL_MODE: "http" | "local" }).RETRIEVAL_MODE = prev;
    }
  });
});
