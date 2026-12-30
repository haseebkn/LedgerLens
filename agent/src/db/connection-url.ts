export function verifiedDatabaseUrl(value: string): boolean {
  try {
    const url = new URL(value);
    const modes = url.searchParams.getAll("sslmode");
    return ["postgres:", "postgresql:"].includes(url.protocol) && !!url.hostname &&
      !!url.username && url.pathname.length > 1 && modes.length === 1 && modes[0] === "verify-full" &&
      !["ssl", "host", "connectionString"].some(key => url.searchParams.has(key));
  } catch {
    return false;
  }
}

export function portfolioDatabaseUrl(value: string | undefined): boolean {
  if (!value || !verifiedDatabaseUrl(value)) return false;
  const url = new URL(value);
  return url.hostname.endsWith(".neon.tech") && !url.hostname.split(".")[0]?.endsWith("-pooler") &&
    [...url.searchParams.keys()].every(key => key === "sslmode" || key === "channel_binding") &&
    url.username === "ledgerlens_portfolio" && !!url.password;
}
