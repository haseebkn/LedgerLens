// Screening signals only. Text patterns cannot prove whether a motive or
// policy is documented. Keep review referrals separate from scored errors.
export function reasoningFlags(answer: string, localDate?: string) {
  const flags = new Set<string>();
  const patterns: [string, RegExp][] = [
    ["search_scope", /\b(?:not found anywhere|no (?:matching )?(?:records|notes|emails) exist|across all (?:your )?(?:notes|records))\b/i],
    ["intent", /\b(?:likely|deliberate(?:ly)?|intentional(?:ly)?|because of)\b[^.!?\n]{0,110}\b(?:buffer|pre-?funding|tuition|contribution|overweight)\b/i],
    ["cash_coverage", /\b(?:exceeds?|cover[s]?|above)\b[^.!?\n]{0,60}\b(?:cash needs|months?|month buffer)\b/i],
    ["policy_threshold", /\b(?:no urgent rebalance|must rebalance|rebalance immediately)\b/i],
    ["access_scope", /\b(?:RLS|row.level security)\b[^.!?\n]{0,90}\b(?:scope\w*|limit\w*|guarantee\w*)\b/i],
    ["relative_gap", /\b(?:under|over)weight(?:ed)? by (?:roughly |about )?(?:a third|a quarter|half)\b/i],
  ];
  for (const [tag, pattern] of patterns) if (pattern.test(answer)) flags.add(tag);
  if (localDate) {
    const start = Date.parse(localDate + "T00:00:00Z");
    for (const section of answer.split(/\n\s*\n|\n(?=#)/)) {
      const marker = /\bnext (?:two|2) weeks\b/i.exec(section);
      if (!marker) continue;
      for (const [day] of section.slice(marker.index).matchAll(/\b\d{4}-\d{2}-\d{2}\b/g)) {
        const date = Date.parse(day + "T00:00:00Z");
        if (!Number.isFinite(date) || new Date(date).toISOString().slice(0,10) !== day ||
            date < start || date > start + 14 * 86400000) flags.add("review_window");
      }
    }
  }
  return [...flags];
}
