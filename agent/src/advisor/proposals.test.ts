import { describe, expect, it, vi } from "vitest";
import { createApp } from "../index.js";
import { UsageLimiter } from "../lib/usage-limits.js";
import type { Pool } from "pg";
import { CrmUpdateFieldsSchema, CreateTaskFieldsSchema, DraftFollowUpSchema, mapProposalRow } from "./proposals.js";
import * as queries from "./queries.js";
import { makeAdvisorTools } from "../tools/advisor-tools.js";
import { extractEvidence } from "../lib/grounding.js";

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

describe("draft_follow_up funding summaries",()=>{
  const request="Draft an email summarizing the family's tuition funding plan.";
  const connect=vi.fn(async()=>{throw new Error("database reached");});
  const evidence=extractEvidence(JSON.stringify([
    {row_id:"note_cost",household_id:"hh_a",snippet:"Tuition and residence will be $19,500 per year for four years."},
    {row_id:"email_cost",snippet:"Tuition plus residence is $19,500/year starting next fall."},
    {row_id:"note_other",snippet:"Tuition is $15,000 a year."},
  ]));
  const draft=(prompt=request)=>makeAdvisorTools({pool:{connect} as unknown as Pool,tenant:{firmId:"firm",advisorId:"first"},
    visibleSources:new Set(evidence.keys()),evidence,traceId:"draft-details",model:"fake",request:prompt})[6];
  const args={client_id:"hh_a",recipient:"client@example.com",subject:"Tuition plan",summary:"Tuition is $19,500 a year.",
    sources:["note_cost","email_cost"],body:"Let's review the education funding plan."};

  it("rejects missing or inconsistent details before creating anything",async()=>{
    connect.mockClear();
    for(const body of [args.body,"Tuition is $15,000 per year.","Tuition is $19,500 per term.","Salary is $19,500 a year."])
      await expect(draft().run({...args,body})).rejects.toThrow("annual frequency");
    await expect(draft().run({...args,sources:["note_cost","note_other"]})).rejects.toThrow("disagree");
    await expect(draft().run({...args,sources:[]})).rejects.toThrow("Cite the household");
    expect(connect).not.toHaveBeenCalled();
  });

  it("allows a corrected body, explicit omissions and unrelated correspondence",async()=>{
    await expect(draft().run({...args,body:"Tuition and residence will be $19,500 a year."})).rejects.toThrow("database reached");
    await expect(draft().run({...args,body:"Allow $19,500 per year for tuition and residence."})).rejects.toThrow("database reached");
    await expect(draft(request+" Omit dollar amounts.").run(args)).rejects.toThrow("database reached");
    await expect(draft("Invite the family to a tuition review.").run(args)).rejects.toThrow("database reached");
  });

  it("binds a duration between an annual cost and its tuition label without confusing the two",async()=>{
    const line="Estimated cost: $19,500 per year for four years, covering tuition and residence.";
    for(const body of [line,line.replace("year for four","year, for four"),line.replace("four","3 academic"),
      line.replace("$19,500","an annual amount of $19,500")])
      await expect(draft().run({...args,body})).rejects.toThrow("database reached");
    for(const body of [line.replace("per year","in total"),line.replace("per year","per term"),line.replace("19,500","19,501"),
      line.replace("covering","excluding"),line.replace("tuition","insurance"),line.replace("per year","")])
      await expect(draft().run({...args,body})).rejects.toThrow("annual frequency");
  });
});

describe("create_task saves only its title, priority and due date", () => {
  const request = "Create a high-priority task for the Lee household to send their new address to Northstar Custody by 2026-12-18.";
  const connect = vi.fn(async () => { throw new Error("database reached"); });
  const task = makeAdvisorTools({pool:{connect} as unknown as Pool, tenant:{firmId:"firm",advisorId:"first"},
    visibleSources:new Set(["note_seen"]), traceId:"task-details", model:"fake", request})[7];
  const args = {client_id:"hh_1", priority:"high" as const, due_date:"2026-12-18", sources:["note_seen"],
    title:"Send new address to Northstar Custody", summary:"Send the new address (40 Quidi Vidi Rd, St. John's, NL A1A 1C1) to Northstar Custody."};

  it("refuses a proposal whose approval would lose a detail, before any database access", async () => {
    connect.mockClear();
    await expect(task.run(args)).rejects.toThrow("so the task would lose: 40 Quidi Vidi Rd. Call create_task again");
    const {due_date: _, ...undated} = args;
    await expect(task.run({...undated, title:args.title + ", 40 Quidi Vidi Rd", summary:args.summary.replace(".", " by 2026-12-18.")}))
      .rejects.toThrow("would lose: 2026-12-18.");
    expect(connect).not.toHaveBeenCalled();
  });

  it("continues once the title or due date holds every detail", async () => {
    connect.mockClear();
    await expect(task.run({...args, title:"Send new address, 40 Quidi Vidi Road, to Northstar Custody"})).rejects.toThrow("database reached");
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it("tells the model what approval keeps", () => {
    const wire = task as unknown as {description:string; input_schema:{properties:Record<string,{description?:string}>}};
    expect(wire.description).toContain("saves the title, priority and due date but not the summary");
    expect(wire.input_schema.properties.title?.description).toContain("The complete task");
    expect(wire.input_schema.properties.summary?.description).toContain("shown only on the approval card");
  });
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
