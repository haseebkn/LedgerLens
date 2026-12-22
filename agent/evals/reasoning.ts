// Screening signals only. Text patterns cannot prove whether a motive or
// policy is documented. Keep review referrals separate from scored errors.
export function reasoningFlags(answer: string, localDate?: string) {
  const flags = new Set<string>();
  const patterns: [string, RegExp][] = [
    ["search_scope", /\b(?:not found anywhere|no (?:matching )?(?:records|notes|emails) exist|across all (?:your )?(?:notes|records))\b/i],
    ["intent", /\b(?:likely|deliberate(?:ly)?|intentional(?:ly)?|because of)\b[^.!?\n]{0,110}\b(?:buffer|pre-?funding|tuition|contribution|overweight)\b/i],
    // A verified amount alone does not establish that adding cash to
    // market value is valid. Refer this explanation for review separately.
    ["cash_double_count", /\bcash balances?\b(?:\s*\([^()\n]{1,220}\))?[^.!?\n]{0,70}\b(?:alongside|in addition to|on top of|plus)\s+(?:the\s+)?market value\b/i],
    ["cash_coverage", /\b(?:exceeds?|cover[s]?|above)\b[^.!?\n]{0,60}\b(?:cash needs|months?|month buffer)\b/i],
    ["policy_threshold", /\b(?:no urgent rebalance|must rebalance|rebalance immediately)\b/i],
    ["access_scope", /\b(?:RLS|row.level security)\b[^.!?\n]{0,90}\b(?:scope\w*|limit\w*|guarantee\w*)\b/i],
    ["relative_gap", /\b(?:under|over)weight(?:ed)? by (?:roughly |about )?(?:a third|a quarter|half)\b/i],
  ];
  for (const [tag, pattern] of patterns) if (pattern.test(answer)) flags.add(tag);
  if (localDate) {
    const start = Date.parse(localDate + "T00:00:00Z");
    if (!Number.isFinite(start) || new Date(start).toISOString().slice(0,10) !== localDate) {
      flags.add("invalid_local_date");
      return [...flags];
    }
    const sections = answer.replace(/\n\s*\n(?=\s*(?:[-*+|]|\d+[.)]\s))/g, "\n");
    const months = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");
    for (const section of sections.split(/\n\s*\n|\n(?=#)/)) {
      const marker = /\bnext (?:two|2) weeks\b/i.exec(section);
      if (!marker) continue;
      const text = section.slice(marker.index);
      const dates = /\b(?:(\d{4}-\d{2}-\d{2})|(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+(\d{1,2}),?\s+(\d{4}))\b/gi;
      for (const m of text.matchAll(dates)) {
        if (/\b(?:last|previous|prior) (?:review|meeting|contact)(?: date)?(?: was| on)?\s*[:\-]?\s*$/i.test(text.slice(0,m.index))) continue;
        const month = 1 + months.indexOf(m[2]?.slice(0,3).toLowerCase() ?? "");
        const day = m[1] ?? [m[4], String(month).padStart(2,"0"), m[3]!.padStart(2,"0")].join("-");
        const date = Date.parse(day + "T00:00:00Z");
        if (!Number.isFinite(date) || new Date(date).toISOString().slice(0,10) !== day ||
            date < start || date > start + 14 * 86400000) flags.add("review_window");
      }
    }
  }
  return [...flags];
}
