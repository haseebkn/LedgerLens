/**
 * Every call to the agent API goes through apiFetch, which attaches the
 * signed-in session's access token and signs the user out on a 401. The
 * token lives in sessionStorage: it survives a reload, not a closed tab.
 */

export interface Session {
  accessToken: string;
  /** Epoch ms; the session is treated as gone a minute before this. */
  expiresAt: number;
}

export interface AuthConfig {
  authRequired: boolean;
  demoAvailable: boolean;
  advisorMode?: boolean;
  portfolioQuestions?: string[];
}

const STORAGE_KEY = "ledgerlens.session";
const EXPIRY_MARGIN_MS = 60_000;
const listeners = new Set<() => void>();

function storage(): Storage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

export function getSession(now = Date.now()): Session | null {
  const raw = storage()?.getItem(STORAGE_KEY);
  if (!raw) return null;
  try {
    const session = JSON.parse(raw) as Session;
    if (typeof session.accessToken !== "string" || !(session.expiresAt - EXPIRY_MARGIN_MS > now)) return null;
    return session;
  } catch {
    return null;
  }
}

export function setSession(session: Session | null): void {
  const store = storage();
  if (session) store?.setItem(STORAGE_KEY, JSON.stringify(session));
  else store?.removeItem(STORAGE_KEY);
  listeners.forEach((fn) => fn());
}

export function onSessionChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

const signedOrigin = import.meta.env.VITE_PORTFOLIO_OAC === "true";

async function send(path: string, init: RequestInit): Promise<Response> {
  if (!signedOrigin || init.method !== "POST") return fetch(path, init);
  if (init.body != null && typeof init.body !== "string") throw new Error("Expected a JSON string");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(init.body ?? ""));
  const headers = new Headers(init.headers);
  headers.set("x-amz-content-sha256", Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join(""));
  return fetch(path, { ...init, headers });
}

export async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const session = getSession();
  const headers = new Headers(init.headers);
  if (session && signedOrigin) headers.set("x-ledgerlens-token", session.accessToken);
  else if (session) headers.set("Authorization", `Bearer ${session.accessToken}`);
  const response = await send(path, { ...init, headers });
  if (response.status === 401 && session) setSession(null);
  return response;
}

/** The server's user-facing `error` text, or a fallback. */
export async function errorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const body = (await response.clone().json()) as { error?: unknown };
    if (typeof body.error === "string" && body.error) return body.error;
  } catch {
    // Not JSON: use the fallback.
  }
  return fallback;
}

/**
 * The server's sign-in and mode settings, or null when they could not be
 * loaded. Callers must not guess them: assuming personal mode on an advisor
 * deployment would send chat history the server refuses.
 */
export async function fetchAuthConfig(): Promise<AuthConfig | null> {
  try {
    const response = await fetch("/api/auth/config");
    if (!response.ok) return null;
    return (await response.json()) as AuthConfig;
  } catch {
    return null;
  }
}

export async function signInAsDemo(now = Date.now()): Promise<void> {
  const response = await send("/api/auth/demo", { method: "POST" });
  if (!response.ok) throw new Error(await errorMessage(response, "The demo account is unavailable right now."));
  const { accessToken, expiresIn } = (await response.json()) as { accessToken: string; expiresIn: number };
  setSession({ accessToken, expiresAt: now + expiresIn * 1000 });
}
