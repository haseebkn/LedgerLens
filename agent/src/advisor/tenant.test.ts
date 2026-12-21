import type { Pool } from "pg";
import { afterEach, expect, it, vi } from "vitest";
import { resolveAdvisorSession } from "./tenant.js";

afterEach(() => vi.unstubAllEnvs());

it.each(["demo", "local-user", "adv_sarah"])("disables demo identity shortcuts for Cognito subject %s", async id => {
  vi.stubEnv("AUTH_MODE", "cognito");
  const query = vi.fn().mockResolvedValue({rows: []});
  expect(await resolveAdvisorSession({query} as unknown as Pool, id)).toBeNull();
  expect(query).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("a.auth_subject = $1"), [id, false]);
});

it("uses the request authentication mode even when the environment defaults to local", async () => {
  vi.stubEnv("AUTH_MODE", "none");
  const query = vi.fn().mockResolvedValue({ rows: [] });
  expect(await resolveAdvisorSession({ query } as unknown as Pool, "demo", undefined, "cognito")).toBeNull();
  expect(query).toHaveBeenCalledExactlyOnceWith(expect.any(String), ["demo", false]);
});

it("rejects ambiguous identity matches", async () => {
  const query = vi.fn().mockResolvedValue({rows: [{advisor_id:"a"}, {advisor_id:"b"}]});
  expect(await resolveAdvisorSession({query} as unknown as Pool, "demo")).toBeNull();
  expect(query).toHaveBeenCalledTimes(1);
});
