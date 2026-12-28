import { describe, expect, it, vi } from "vitest";
import { createApp } from "../index.js";
import { UsageLimiter } from "../lib/usage-limits.js";
import type { Pool } from "pg";
import { CrmUpdateFieldsSchema, CreateTaskFieldsSchema, DraftFollowUpSchema, mapProposalRow } from "./proposals.js";
import * as queries from "./queries.js";
import { makeAdvisorTools } from "../tools/advisor-tools.js";

describe("Advisor proposals schemas & toolset", () => {
  it("allows only explicit CRM fields and rejects tenancy or empty mutations", () => {
    expect(CrmUpdateFieldsSchema.safeParse({ address: "12 Water St, St. John's, NL" }).success).toBe(true);
    expect(CrmUpdateFieldsSchema.safeParse({}).success).toBe(false);
    expect(CrmUpdateFieldsSchema.safeParse({ advisor_id: "adv_marcus" }).success).toBe(false);
    expect(CrmUpdateFieldsSchema.safeParse({ firm_id: "evil_firm" }).success).toBe(false);
  });

  it("validates follow-up email drafts and tasks strictly", () => {
    expect(
      DraftFollowUpSchema.safeParse({
        recipient: "priya.nair@example.com",
        subject: "Portfolio review follow-up",
        body: "Thanks for meeting today.",
      }).success,
    ).toBe(true);
    expect(DraftFollowUpSchema.safeParse({ recipient: "not-an-email", subject: "Hi", body: "Text" }).success).toBe(false);

    expect(CreateTaskFieldsSchema.safeParse({ title: "Confirm wire", priority: "high", due_date: "2026-12-10" }).success).toBe(true);
    expect(CreateTaskFieldsSchema.safeParse({ title: "Confirm wire", due_date: "next week" }).success).toBe(false);
    expect(CreateTaskFieldsSchema.safeParse({ title: "Confirm wire", due_date: "2026-02-31" }).success).toBe(false);
  });

  it("shares the compiled schema while binding each tool invocation to its own advisor", async () => {
    const pool = {} as Pool;
    const first = { firmId: "firm", advisorId: "first" };
    const second = { firmId: "firm", advisorId: "second" };
    const lookup = vi.spyOn(queries, "getClientProfile").mockResolvedValue(null);
    try {
      const [, a] = makeAdvisorTools({ pool, tenant: first, traceId: "a", model: "primary" });
      const [, b] = makeAdvisorTools({ pool, tenant: second, traceId: "b", model: "fallback" });
      expect(a.parse).toBe(b.parse);
      expect(a.run).not.toBe(b.run);
      const args = { client_id: "household" };
      await Promise.all([b.run(args), a.run(args)]);
      expect(lookup.mock.calls).toEqual([[pool, second, "household"], [pool, first, "household"]]);
    } finally {
      lookup.mockRestore();
    }
  });

  it("exposes all 8 structured advisor tools plus read-only query_warehouse", () => {
    const tools = makeAdvisorTools({
      pool: {} as Pool,
      tenant: { firmId: "firm_atlantic_wealth", advisorId: "adv_sarah" },
      traceId: "trace_test",
      model: "claude-sonnet-5",
    });
    expect(tools.map((t) => t.name)).toEqual([
      "find_clients",
      "get_client_profile",
      "get_client_activity",
      "search_notes",
      "prepare_portfolio_review",
      "propose_crm_update",
      "draft_follow_up",
      "create_task",
      "query_warehouse",
    ]);
  });
});

describe("proposal approval request", () => {
  it("rejects malformed or misspelled edits before deciding the proposal", async () => {
    const lookup = vi.fn().mockResolvedValue({ rows: [] });
    const app = createApp({
      advisorPool: { query: lookup } as unknown as Pool,
      authMode: "none",
      limiter: new UsageLimiter({ turnsPerHour: 10, userTokensPerDay: 1000, globalTokensPerDay: 1000 }),
    });
    const approve = (body?: string) => app.request("/api/proposals/prop_demo/approve", {
      method: "POST", headers: { "Content-Type": "application/json" }, body,
    });
    for (const malformed of ['{"after":', '{"aftr":{"address":"123 Water St"}}', 'null']) {
      expect((await approve(malformed)).status).toBe(400);
    }
    expect(lookup).not.toHaveBeenCalled();
    // A bodyless approval and an empty JSON object still reach the advisor check.
    expect((await approve()).status).toBe(403);
    expect((await approve("{}")).status).toBe(403);
  });
});

it("rejects unseen proposal sources before database access",async()=>{
  const connect=vi.fn();
  const tools=makeAdvisorTools({pool:{connect} as unknown as Pool,tenant:{firmId:"firm",advisorId:"first"},
    visibleSources:new Set(["note_seen"]),traceId:"source-check",model:"fake"});
  const task=tools[7];
  await expect(task.run({
    client_id:"hh_1",title:"Review",priority:"medium",summary:"Review",
    sources:["note_seen","note_unseen"],
  })).rejects.toThrow("visible in this conversation");
  expect(connect).not.toHaveBeenCalled();
});

it("includes advisorId on mapped proposal receipts when present", () => {
  const mapped = mapProposalRow({
    proposal_id: "prop_abc",
    advisor_id: "adv_marcus",
    household_id: "hh_041",
    household_name: "Victor Poirier",
    kind: "create_task",
    status: "pending",
    summary: "Confirm agenda",
    before_json: {},
    after_json: { title: "Confirm agenda", priority: "medium" },
    sources: ["hh_041"],
    model: "claude-sonnet-5",
    trace_id: "trace_1",
    created_at: "2026-11-30T16:00:00.000Z",
    decided_at: null,
    decided_by: null,
  });
  expect(mapped.advisorId).toBe("adv_marcus");
  const withoutOwner = mapProposalRow({
    proposal_id: "prop_def",
    household_id: "hh_041",
    kind: "create_task",
    status: "pending",
    summary: "Confirm agenda",
    before_json: {},
    after_json: { title: "Confirm agenda", priority: "medium" },
    sources: [],
    model: "claude-sonnet-5",
    trace_id: "trace_1",
    created_at: "2026-11-30T16:00:00.000Z",
    decided_at: null,
    decided_by: null,
  });
  expect(withoutOwner).not.toHaveProperty("advisorId");
});
