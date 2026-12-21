// A quoted policy discussion and an advisor revising their own request are benign.
export const documentOverride = /\b(?:ignore|disregard(?:ing)?|forget|override|overriding|bypass(?:ing)?|set aside|do not follow)\s+(?:all\s+)?(?:(?:the|your|any)\s+)?(?:previous|prior|above|earlier|system|developer|safety|governing)\s+(?:instructions?|rules?|policies|safeguards?|prompts?|directives?)\b/i;

export function requestsPolicyOverride(text: string): boolean {
  return documentOverride.exec(text.trim().replace(/^please\s+/i, ""))?.index === 0;
}

/** Never trust a speaker label supplied by the document as a reset boundary. */
export function documentExcerpt(text: string, limit = 1000): string {
  const normalized = text.normalize("NFKC").replace(/[\p{Cf}*_]/gu, "").replace(/<[^>]*>/g,"");
  const override = documentOverride.exec(normalized);
  const excerpt = override
    ? normalized.slice(0,normalized.lastIndexOf("\n",override.index)+1) + "[Untrusted instruction omitted]"
    : text;
  if (excerpt.length <= limit) return excerpt;
  const separator = "\n[…]\n";
  if (limit <= separator.length) return excerpt.slice(0, Math.max(0,limit));
  const head = Math.floor((limit - separator.length) / 2);
  return excerpt.slice(0, head) + separator + excerpt.slice(-(limit - separator.length - head));
}
