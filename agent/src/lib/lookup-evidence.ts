import { z } from "zod/v4";

const household = z.object({row_id:z.string().regex(/^hh_[\w-]+$/), household_id:z.string()});
const schedule = z.array(household.extend({next_review_date:z.iso.date()})).min(1);
const accounts = z.array(household.extend({
  account_count:z.int().nonnegative(), custodians:z.array(z.string().trim().min(1)),
  name:z.string().optional(), last_review_date:z.iso.date().nullish(),
})).min(1);

function completeList<T extends z.infer<typeof household>>(record:Record<string,unknown>, rows:T[]|undefined) {
  if (record.truncated!==false || record.has_more || record.partial_result || record.error) return;
  if (!rows || rows.length!==record.client_count || rows.some(r=>r.household_id!==r.row_id)) return;
  if (new Set(rows.map(r=>r.row_id)).size===rows.length) return rows;
}

// A complete client list proves a schedule only if every distinct
// household in it has a date. A client_count alone cannot prove this.
export function completeSchedule(record: Record<string, unknown>) {
  const rows=completeList(record,schedule.safeParse(record.clients).data);
  if (rows) return new Map(rows.map(r=>[r.row_id,r.next_review_date]));
}

// find_clients reports active account counts independently of the number
// of custodians. One household can have multiple accounts at the same firm.
export function completeClientAccounts(record: Record<string, unknown>) {
  const rows=completeList(record,accounts.safeParse(record.clients).data);
  if (rows?.every(r=>r.custodians.length<=r.account_count && (!r.account_count || r.custodians.length) &&
      new Set(r.custodians).size===r.custodians.length)) return rows;
}

export const scheduledReviewCount = /^All (?:\d+|[a-z]+) have (?:their )?next review dates (?:already )?scheduled(?=[,.!]|$| \[computed_clients_)/i;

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
export const matchOpening = /^(?:I found|There are|The search returned) (?:\d+|[a-z]+) households (?:matching|that could match) ["“]([^"”\[\]]+)["”]( in (?:your|my|our) book)?(?=$|[.:!?]$| [—–-] (?:which|can you|could you|would you)\b)/i;
