/**
 * Bounded, in-process memory of computed tool results, so a cited
 * computed_* id can be opened in the UI's source drawer and show the exact
 * SQL and rows the model saw.
 *
 * Result ids are content hashes (lib/result-id.ts), so the same id always
 * refers to the same payload. Entries expire after an hour and the oldest
 * are evicted past MAX_ENTRIES; a restart forgets them, and the drawer then
 * says the result is no longer available. Once requests carry a signed-in
 * user (Phase 2.4), key entries by user as well.
 */

export interface ComputedResult {
  resultId: string;
  kind: "query" | "spend";
  sql: string;
  params?: (string | number | boolean | null)[];
  rows: Record<string, unknown>[];
  /** Extra fields the tool returned alongside the rows (totals, ranges). */
  summary?: Record<string, unknown>;
  /**
   * Tenant that produced the result (advisor mode: "firm:advisor"). An owned
   * result can only be read back by the same tenant, so one advisor can't
   * open another's computed result by guessing or reusing its id.
   */
  owner?: string;
  createdAt: number;
}

const MAX_ENTRIES = 500;
const TTL_MS = 60 * 60 * 1000;
const store = new Map<string, ComputedResult>();

// Result ids are content hashes, so two tenants with an identical payload
// (an empty result, say) get the same id: key by owner as well.
const key = (resultId: string, owner?: string) => `${owner ?? ""}|${resultId}`;

export function rememberComputedResult(entry: Omit<ComputedResult, "createdAt">, now = Date.now()): void {
  const k = key(entry.resultId, entry.owner);
  store.delete(k); // re-insert to refresh recency
  store.set(k, { ...entry, createdAt: now });
  while (store.size > MAX_ENTRIES) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}

/** Reads a result stored without an owner (single-user mode). */
export function getComputedResult(resultId: string, now = Date.now()): ComputedResult | undefined {
  return read(key(resultId), now);
}

/** Reads a result only if `owner` produced it (advisor mode). */
export function getOwnedComputedResult(owner: string, resultId: string, now = Date.now()): ComputedResult | undefined {
  return read(key(resultId, owner), now);
}

function read(k: string, now: number): ComputedResult | undefined {
  const entry = store.get(k);
  if (!entry) return undefined;
  if (now - entry.createdAt > TTL_MS) {
    store.delete(k);
    return undefined;
  }
  return entry;
}

export function tenantOwner(ctx: { firmId: string; advisorId: string }): string {
  return `${ctx.firmId}:${ctx.advisorId}`;
}

/** Test helper. */
export function clearComputedResults(): void {
  store.clear();
}
