import { describe, expect, it } from "vitest";
import { parseEnv } from "./config.js";

const required = { ANTHROPIC_API_KEY: "test-key", RETRIEVAL_SERVICE_TOKEN: "test-token" };

describe("service configuration", () => {
  it("keeps hosted portfolio mode on a direct Neon runtime connection without a model key", () => {
    const hosted = {
      PORTFOLIO_DEMO: "true", RETRIEVAL_MODE: "local", DEMO_USERNAME: "demo", DEMO_PASSWORD: "example",
      HOSTED_ADVISOR: "true", AUTH_MODE: "cognito", COGNITO_USER_POOL_ID: "us-east-1_Test",
      COGNITO_CLIENT_ID: "app",
      ORIGIN_VERIFY_SECRET: "test", DATABASE_URL: "postgres://ledgerlens_portfolio:test@ep-demo.us-east-1.aws.neon.tech/demo?sslmode=verify-full",
    };
    expect(parseEnv(hosted).success).toBe(true);
    for (const patch of [
      { ANTHROPIC_API_KEY: "live" }, { ANTHROPIC_BASE_URL: "https://example.org" },
      { DB_APP_ROLE: "ledgerlens_app" }, { DB_RO_ROLE: "ledgerlens_ro" },
      { DATABASE_URL: hosted.DATABASE_URL.replace(":test@", "@") },
      { DATABASE_URL: hosted.DATABASE_URL + "&options=-crole=ledgerlens_app" },
      { ORIGIN_VERIFY_SECRET: undefined }, { AUTH_MODE: "none" }, { DATABASE_URL: undefined },
      ...["ep-demo-pooler", "ep-demo"].map((host, i) => ({
        DATABASE_URL: hosted.DATABASE_URL.replace("ep-demo", host).replace("ledgerlens_portfolio", i ? "owner" : "ledgerlens_portfolio"),
      })),
    ]) expect(parseEnv({ ...hosted, ...patch }).success).toBe(false);
    expect(parseEnv({ RETRIEVAL_MODE: "local" }).success).toBe(false);
  });
  it("refuses a hosted advisor deployment with missing roles, local auth or unverified transport", () => {
    const hosted = {
      ...required, HOSTED_ADVISOR: "true", AUTH_MODE: "cognito", COGNITO_USER_POOL_ID: "us-east-1_AbC123",
      COGNITO_CLIENT_ID: "example", DB_APP_ROLE: "ledgerlens_app", DB_RO_ROLE: "ledgerlens_ro",
      DATABASE_URL: "postgresql://app:private-value@db.example.test/advisor?sslmode=verify-full",
    };
    expect(parseEnv(hosted).success).toBe(true);
    for (const patch of [
      { HOSTED_ADVISOR: "yes" }, { AUTH_MODE: "none" }, { DB_APP_ROLE: undefined },
      { DB_RO_ROLE: "ledgerlens_app" }, { DB_APP_ROLE: "postgres" }, { DATABASE_URL: undefined },
      ...["broken", "http://example.org", hosted.DATABASE_URL.split("?")[0],
        hosted.DATABASE_URL.replace("verify-full","disable"), hosted.DATABASE_URL+"&sslmode=no-verify",
        hosted.DATABASE_URL+"&ssl=false"].map(DATABASE_URL => ({ DATABASE_URL })),
    ]) {
      const result = parseEnv({ ...hosted, ...patch });
      expect(result.success).toBe(false);
      if (!result.success) expect(JSON.stringify(result.error.issues)).not.toContain("private-value");
    }
    expect(parseEnv({...required,DATABASE_URL:"postgres://localhost/test"}).success).toBe(true);
  });
  it("requires pricing for both active and fallback models", () => {
    expect(parseEnv({ ...required, AGENT_MODEL: "unknown-model" }).success).toBe(false);
    expect(parseEnv({ ...required, AGENT_FALLBACK_MODEL: "unknown-model" }).success).toBe(false);
    const fallbackDisabled = parseEnv({ ...required, AGENT_FALLBACK_MODEL: "" });
    expect(fallbackDisabled.success && fallbackDisabled.data.AGENT_FALLBACK_MODEL).toBeUndefined();
  });

  it("keeps local launches on loopback and permits an explicit container bind", () => {
    const local = parseEnv(required);
    expect(local.success && local.data.HOST).toBe("127.0.0.1");
    const container = parseEnv({ ...required, HOST: "0.0.0.0", PORT: "9000" });
    expect(container.success && container.data.HOST).toBe("0.0.0.0");
    expect(container.success && container.data.PORT).toBe(9000);
  });

  it("treats an empty ANTHROPIC_BASE_URL as unset and rejects a malformed one", () => {
    const unset = parseEnv({ ...required, ANTHROPIC_BASE_URL: "" });
    expect(unset.success && unset.data.ANTHROPIC_BASE_URL).toBeUndefined();
    const fake = parseEnv({ ...required, ANTHROPIC_BASE_URL: "http://fake-anthropic:9999" });
    expect(fake.success && fake.data.ANTHROPIC_BASE_URL).toBe("http://fake-anthropic:9999");
    expect(parseEnv({ ...required, ANTHROPIC_BASE_URL: "not a url" }).success).toBe(false);
  });

  it("defaults to local auth and refuses Cognito mode without a pool and client", () => {
    const local = parseEnv(required);
    expect(local.success && local.data.AUTH_MODE).toBe("none");
    const half = parseEnv({ ...required, AUTH_MODE: "cognito", COGNITO_USER_POOL_ID: "us-east-1_AbC123" });
    expect(half.success).toBe(false);
    if (!half.success) expect(half.error.issues.map((i) => i.path.join("."))).toContain("COGNITO_CLIENT_ID");
    const full = parseEnv({ ...required, AUTH_MODE: "cognito", COGNITO_USER_POOL_ID: "us-east-1_AbC123", COGNITO_CLIENT_ID: "client" });
    expect(full.success).toBe(true);
    expect(parseEnv({ ...required, AUTH_MODE: "cognito", COGNITO_USER_POOL_ID: "not-a-pool", COGNITO_CLIENT_ID: "c" }).success).toBe(false);
    expect(parseEnv({ ...required, DEMO_USERNAME: "demo" }).success).toBe(false);
  });

  it.each(["0", "-1", "65536", "not-a-port"])("rejects invalid port %s before boot", (PORT) => {
    expect(parseEnv({ ...required, PORT }).success).toBe(false);
  });

  it("allows omitting RETRIEVAL_SERVICE_TOKEN in local retrieval mode but requires it in http mode", () => {
    expect(parseEnv({ ANTHROPIC_API_KEY: "test-key", RETRIEVAL_MODE: "http" }).success).toBe(false);
    const local = parseEnv({ ANTHROPIC_API_KEY: "test-key", RETRIEVAL_MODE: "local" });
    expect(local.success).toBe(true);
    if (local.success) {
      expect(local.data.RETRIEVAL_MODE).toBe("local");
      expect(local.data.RETRIEVAL_SERVICE_TOKEN).toBeUndefined();
    }
  });

  it("treats an empty ORIGIN_VERIFY_SECRET as unset", () => {
    const empty = parseEnv({ ...required, ORIGIN_VERIFY_SECRET: "" });
    expect(empty.success && empty.data.ORIGIN_VERIFY_SECRET).toBeUndefined();
    const set = parseEnv({ ...required, ORIGIN_VERIFY_SECRET: "shared-secret" });
    expect(set.success && set.data.ORIGIN_VERIFY_SECRET).toBe("shared-secret");
  });
});
