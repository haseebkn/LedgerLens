import { beforeEach, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { decideProposal, ProposalConflictError } from "./proposals.js";
import { embedTexts } from "../db/embeddings.js";

const state = vi.hoisted(() => ({ active: false, query: vi.fn() }));
vi.mock("../db/client.js", () => ({
  withTenantContext: async (_pool: unknown, _ctx: unknown, fn: (client: unknown) => Promise<unknown>) => {
    state.active = true;
    try { return await fn({ query: state.query }); }
    finally { state.active = false; }
  },
}));
vi.mock("../db/embeddings.js", async importOriginal => ({
  ...await importOriginal<typeof import("../db/embeddings.js")>(), embedTexts: vi.fn(),
}));

const draft = { recipient: "owner@example.com", subject: "Review", body: "Please review" };
const row = { household_id: "hh_test", primary_email: draft.recipient, after_json: draft,
  kind: "draft_follow_up", status: "pending" };
const approve = (recipient = draft.recipient) => decideProposal({} as Pool,
  { firmId: "firm", advisorId: "advisor" },
  { actorId: "advisor", proposalId: "p", decision: "approve", editedAfter: { recipient } });

beforeEach(() => {
  state.query.mockReset().mockResolvedValueOnce({ rows: [row] });
  vi.mocked(embedTexts).mockReset();
});

it("blocks recipient substitutions before embedding", async () => {
  await expect(approve("other@example.com")).rejects.toBeInstanceOf(ProposalConflictError);
  expect(embedTexts).not.toHaveBeenCalled();
});

it("rechecks the contact after embedding outside the transaction", async () => {
  vi.mocked(embedTexts).mockImplementationOnce(async () => {
    expect(state.active).toBe(false);
    return [Array(384).fill(0)];
  });
  state.query.mockResolvedValueOnce({ rows: [row] })
    .mockResolvedValueOnce({ rows: [{ email: "advisor@example.com", primary_email: "changed@example.com" }] });
  await expect(approve()).rejects.toBeInstanceOf(ProposalConflictError);
  expect(state.query).toHaveBeenCalledTimes(3);
});

it("does not start the write transaction after a failed or malformed embedding", async () => {
  vi.mocked(embedTexts).mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce([[NaN]]);
  await expect(approve()).rejects.toThrow("offline");
  state.query.mockResolvedValueOnce({ rows: [row] });
  await expect(approve()).rejects.toThrow("Invalid draft embedding");
  expect(state.query).toHaveBeenCalledTimes(2);
});
