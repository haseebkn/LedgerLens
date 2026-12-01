import { createContext } from "react";
import type { ProposalPayload } from "financial-context-agent/streaming-types";

/** Chat and the proposals tab can both show the same pending proposal. */
export const ProposalDecisions = createContext<{
  decisions: Record<string, ProposalPayload>;
  recordDecision: (decision: ProposalPayload) => void;
} | null>(null);
