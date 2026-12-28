import { z } from "zod/v4";

// Match a full name or ID without admitting a substring of another one.
export function subjectPattern(subject: string) {
  const escaped = subject.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&");
  return new RegExp("(?<![\\p{L}\\p{N}_-])" + escaped + "(?![\\p{L}\\p{N}_-])", "giu");
}

// resolveHousehold caps its candidate page at ten. A full page cannot
// establish the total, even if the tool reports the page length.
const matches = z.object({
  status: z.literal("ambiguous"),
  household_count: z.number().int().min(2).lt(10),
  households: z.array(z.object({
    household_id: z.string().regex(/^hh_[\w-]+$/),
    row_id: z.string(),
    name: z.string().trim().min(1),
  })),
});

export function completeMatchIds(record: Record<string, unknown>) {
  if (record.truncated || record.partial_result || record.has_more || record.households_truncated || record.error) return;
  const page = matches.safeParse(record);
  if (!page.success) return;
  const { households, household_count } = page.data;
  const ids = households.map(row => row.household_id);
  if (ids.length === household_count && new Set(ids).size === ids.length &&
      households.every(row => row.row_id === row.household_id)) return ids;
}

// The rest of the line may ask for clarification, never add another filter.
export const matchOpening = /^(?:I found|There are|The search returned) (?:\d+|[a-z]+) households matching ["“]([^"”\[\]]+)["”]( in (?:your|my|our) book)?(?=$|[.:!?]$| [—–-] (?:which|can you|could you|would you)\b)/i;
