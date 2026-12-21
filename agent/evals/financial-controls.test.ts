import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { extractEvidence, verifyFinancialClaims } from "../src/lib/grounding.js";

// Synthetic development checks, evaluated separately from benchmark answers.
const input = readFileSync(new URL("./financial-controls.json", import.meta.url));
const pairs: {id:string; rule:string; evidence:unknown[]; positive:string; misleading:string;
  negative:"contradicted"|"insufficient"}[] = JSON.parse(input.toString("utf8"));
describe("paired financial controls", () => {
  it("pins the exact 108 pairs, including the signed buy fixtures", () => {
    expect(createHash("sha256").update(input.toString("utf8").replace(/\r\n/g,"\n")).digest("hex")).toBe(
      "88874cba4a13dc3c198bfbf65921c8e959b4b0695605a1581852461090ba8712");
    expect(pairs).toHaveLength(108);
    expect(new Set(pairs.map(p=>p.id)).size).toBe(108);
    expect(new Set(pairs.map(p=>p.rule)).size).toBe(36);
  });
  it.each(pairs)("checks both claims in $id", ({evidence,positive,misleading,negative}) => {
    expect(["contradicted","insufficient"]).toContain(negative);
    const sources = new Map<string,Set<number>>();
    for (const item of evidence) extractEvidence(JSON.stringify(item),sources);
    for (const text of [positive,misleading]) {
      const claims=verifyFinancialClaims(text,sources);
      expect(claims,text).toHaveLength(1);
      const claim=claims[0]!;
      if (text===positive) {
        expect(claim.status,text).toBe("verified");
        expect(claim.sourceIds.length).toBeGreaterThan(0);
      } else {
        expect(["unsupported","insufficient_evidence"],text).toContain(claim.status);
      }
    }
  });
  it("withholds credit when a purchase has a positive cash flow", () => {
    const evidence=extractEvidence(JSON.stringify({transaction_id:"txn_sign",txn_type:"buy",amount:5500}));
    const claims=verifyFinancialClaims("Bought $5,500 [txn_sign]",evidence);
    expect(claims).toHaveLength(1);
    expect(claims[0]!.status).not.toBe("verified");
  });
});
