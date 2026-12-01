import { useState, type ReactNode } from "react";
import type { ProposalPayload } from "financial-context-agent/streaming-types";
import { ProposalDecisions } from "../lib/proposal-decisions.js";

export function ProposalDecisionsProvider({ children }: { children: ReactNode }) {
  const [decisions, setDecisions] = useState<Record<string, ProposalPayload>>({});
  function recordDecision(decision: ProposalPayload) {
    setDecisions((previous) => ({ ...previous, [decision.proposalId]: decision }));
  }
  return (
    <ProposalDecisions.Provider value={{ decisions, recordDecision }}>
      {children}
    </ProposalDecisions.Provider>
  );
}
