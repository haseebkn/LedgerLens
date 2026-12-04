import { AsyncLocalStorage } from "node:async_hooks";

// The SDK calls tools with parsed arguments only. Scope cancellation to each
// tool invocation and its nested database and retrieval operations.
export const toolSignal = new AsyncLocalStorage<AbortSignal>();

export function toolDeadline(ms: number): AbortSignal {
  const deadline = AbortSignal.timeout(ms);
  const turn = toolSignal.getStore();
  return turn ? AbortSignal.any([turn, deadline]) : deadline;
}
