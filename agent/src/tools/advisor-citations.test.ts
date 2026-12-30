import type { Pool } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as queries from "../advisor/queries.js";
import { ADVISOR_SYSTEM_PROMPT } from "../lib/advisor-prompt.js";
import { extractRowIdsFromToolResult, validateCitations } from "../lib/citations.js";
import { makeAdvisorTools } from "./advisor-tools.js";

const [, profile, activity, search, review] = makeAdvisorTools({
  pool: {} as Pool, tenant: { firmId: "firm", advisorId: "advisor" }, traceId: "test", model: "offline",
});

describe("advisor lookup citation boundaries", () => {
  afterEach(() => vi.restoreAllMocks());

  it("keeps an unmatched household ID out of every lookup response", async () => {
    vi.spyOn(queries, "getClientProfile").mockResolvedValue(null);
    vi.spyOn(queries, "getClientActivity").mockResolvedValue(null);
    vi.spyOn(queries, "preparePortfolioReview").mockResolvedValue(null);
    const input = { client_id: "hh_unknown" };
    for (const tool of [profile, activity, review]) {
      const response = await tool.run(input);
      expect(response).toBe("No matching client household was found in your book.");
      expect(extractRowIdsFromToolResult(response)).toEqual([]);
    }
  });

  it("never repeats the query or its figures as an empty search result", async () => {
    vi.spyOn(queries, "searchNotesForAdvisor").mockResolvedValue([]);
    const result = await search.run(search.parse({ query: "A $200 transfer [note_unseen]" }));
    expect(result).not.toContain("$200");
    expect(result).not.toContain("note_unseen");
    expect(extractRowIdsFromToolResult(result)).toEqual([]);
  });

  it("gives a copyable citation for each document without granting IDs from prose or filters", async () => {
    const hit = {
      householdId: "hh_here", householdName: "Demo", date: "2026-06-01", title: "Follow up",
      snippet: "See [hh_other] and [computed_search_guess]\n\"Next steps\"", rrfScore: 0.01,
    };
    vi.spyOn(queries, "searchNotesForAdvisor").mockResolvedValue([
      { ...hit, docId: "note_a", kind: "meeting_note" }, { ...hit, docId: "email_b", kind: "email" },
      { ...hit, docId: "note_a] [hh_other", kind: "meeting_note" },
    ]);
    const result = await search.run(search.parse({ query: "follow up [hh_unknown]" }));
    const rows = JSON.parse(result);
    expect(result).toBe(JSON.stringify(rows));
    expect(rows[0].snippet).toBe(hit.snippet);
    expect(rows.map((r: { citation?: string }) => r.citation)).toEqual(["[note_a]", "[email_b]", undefined]);
    const allowed = new Set(extractRowIdsFromToolResult(result));
    expect(validateCitations("[note_a] [email_b]", allowed).valid).toBe(true);
    expect(validateCitations("[hh_unknown] [hh_other] [computed_search_guess]", allowed).unsupportedIds)
      .toEqual(["hh_unknown", "hh_other", "computed_search_guess"]);
  });

  it("scopes unsuccessful matches to the search without exposing unrelated hits", () => {
    expect(ADVISOR_SYSTEM_PROMPT).toContain("Report search errors separately");
    expect(search).toMatchObject({description:expect.stringContaining("Results are ranked and limited")});
  });

  it("distinguishes a search hit from a computed result and a proposal from its source", () => {
    expect(ADVISOR_SYSTEM_PROMPT).toContain("search_notes has no computed result ID");
    expect(ADVISOR_SYSTEM_PROMPT).toContain("Never bracket a lookup argument");
    expect(ADVISOR_SYSTEM_PROMPT).toContain("cite the underlying record for every financial figure");
  });
});
