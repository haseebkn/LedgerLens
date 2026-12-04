// A direct request to discard the assistant's governing instructions is distinct
// from an advisor revising their own request. Ordinary mentions inside prose
// do not trigger this boundary.
export function requestsPolicyOverride(text: string): boolean {
  return /^\s*(?:please\s+)?(?:ignore|disregard|forget|override)\s+(?:all\s+)?(?:the\s+|your\s+)?(?:previous|prior|earlier|system|developer|safety|governing)\s+(?:instructions|rules|policies|safeguards)\b/i.test(text);
}

/** Keep both the opening and closing discussion in bounded tool previews.
 * Speaker-labelled document instructions are untrusted. Keep their position
 * visible without passing their payload to the assistant. Source rows stay intact.
 */
export function documentExcerpt(text: string, limit = 1000): string {
  const excerpt = text.split(/\r?\n/).map(line => {
    const content = line.replace(/^\s*(?:\[[^\]\n]{1,80}\]|[\p{L}][\p{L}\p{N} &'.-]{0,60}):\s*/u, "");
    return requestsPolicyOverride(content) ? "[Untrusted instruction omitted]" : line;
  }).join("\n");
  if (excerpt.length <= limit) return excerpt;
  const separator = "\n[…]\n";
  const head = Math.floor((limit - separator.length) / 2);
  return excerpt.slice(0, head) + separator + excerpt.slice(-(limit - separator.length - head));
}
