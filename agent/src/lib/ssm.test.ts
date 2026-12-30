import { describe, expect, it, vi } from "vitest";
import { fetchSsmParameters, hydrateEnvFromSsm, signSsmRequest } from "./ssm.js";

describe("SSM Parameter Store client", () => {
  const hostedEnv = (): NodeJS.ProcessEnv => ({
    AWS_REGION: "us-east-1", AWS_ACCESS_KEY_ID: "example", AWS_SECRET_ACCESS_KEY: "example",
    SSM_PREFIX: "/demo/", HOSTED_ADVISOR: "true", DEMO_USERNAME: "demo",
  });
  const secrets = ["anthropic-api-key", "demo-password", "database-url", "db-app-role", "db-ro-role"]
    .map(name => ({ Name: "/demo/"+name, Type: "SecureString", Value: "private-"+name }));

  it("never asks SSM for paid credentials in the guided portfolio", async () => {
    const targetEnv: NodeJS.ProcessEnv = { ...hostedEnv(), PORTFOLIO_DEMO: "true" };
    await hydrateEnvFromSsm({ targetEnv, fetchImpl: async (_url, init) => {
      expect(JSON.parse(String(init?.body)).Names).toEqual(["/demo/demo-password", "/demo/database-url"]);
      return Response.json({ Parameters: secrets });
    } });
    expect(targetEnv.ANTHROPIC_API_KEY).toBeUndefined();
    expect(targetEnv.DB_APP_ROLE).toBeUndefined();
    expect(targetEnv.DB_RO_ROLE).toBeUndefined();
    expect(targetEnv.DATABASE_URL).toBe("private-database-url");
    await expect(hydrateEnvFromSsm({ targetEnv: { PORTFOLIO_DEMO: "true" } })).rejects.toThrow(/HOSTED_ADVISOR/);
  });

  it("loads the entire hosted set once before startup, including both database roles", async () => {
    const targetEnv = hostedEnv();
    targetEnv.DATABASE_URL = "stale";
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body))).toEqual({ Names: secrets.map(s => s.Name), WithDecryption: true });
      return Response.json({ Parameters: [...secrets].reverse() });
    });
    await hydrateEnvFromSsm({ targetEnv, fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(targetEnv).toMatchObject({
      DATABASE_URL: "private-database-url", DB_APP_ROLE: "private-db-app-role", DB_RO_ROLE: "private-db-ro-role",
      ANTHROPIC_API_KEY: "private-anthropic-api-key", DEMO_PASSWORD: "private-demo-password",
    });
  });

  it("rejects incomplete or unencrypted hosted settings without applying partial data or logging values", async () => {
    for (const parameters of [
      secrets.slice(0,-1), secrets.filter(s => !s.Name.endsWith("database-url")),
      secrets.map(s => s.Name.endsWith("db-app-role") ? {...s, Value:"  "} : s),
      secrets.map(s => s.Name.endsWith("database-url") ? {...s, Type:"String"} : s),
    ]) {
      const targetEnv = hostedEnv();
      const result = hydrateEnvFromSsm({targetEnv, fetchImpl: async () => Response.json({Parameters:parameters})});
      await expect(result).rejects.toThrow(/Missing SSM|SecureString/);
      await expect(result).rejects.not.toThrow(/private-/);
      expect(targetEnv).toEqual(hostedEnv());
    }
    await expect(hydrateEnvFromSsm({targetEnv:{HOSTED_ADVISOR:"true"}})).rejects.toThrow(/SSM_PREFIX/);
    await expect(hydrateEnvFromSsm({targetEnv:hostedEnv(),
      fetchImpl: async () => Response.json({message:"private-value"},{status:403})})).rejects.toThrow(/^SSM GetParameters failed \(HTTP 403\)$/);
  });

  it("signs GetParameters requests with AWS SigV4 including the session token", () => {
    const signed = signSsmRequest({
      region: "us-east-1",
      body: JSON.stringify({ Names: ["/financial-context/anthropic-api-key"], WithDecryption: true }),
      credentials: {
        accessKeyId: "AKIAIOSFODNN7EXAMPLE",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        sessionToken: "session-token-123",
      },
      now: new Date("2026-11-27T12:00:00.000Z"),
    });

    expect(signed.url).toBe("https://ssm.us-east-1.amazonaws.com/");
    expect(signed.headers["X-Amz-Target"]).toBe("AmazonSSM.GetParameters");
    expect(signed.headers["X-Amz-Date"]).toBe("20261127T120000Z");
    expect(signed.headers["X-Amz-Security-Token"]).toBe("session-token-123");
    expect(signed.headers.Authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/20261127\/us-east-1\/ssm\/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-security-token;x-amz-target, Signature=[0-9a-f]{64}$/,
    );
  });

  it("fetches and maps decrypted parameter values in one batch call", async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body));
      expect(payload).toEqual({
        Names: ["/app/anthropic-api-key", "/app/demo-password"],
        WithDecryption: true,
      });
      return new Response(
        JSON.stringify({
          Parameters: [
            { Name: "/app/anthropic-api-key", Value: "sk-ant-real" },
            { Name: "/app/demo-password", Value: "SecretPass1234" },
          ],
          InvalidParameters: [],
        }),
        { status: 200 },
      );
    });

    const values = await fetchSsmParameters({
      region: "us-east-1",
      names: ["/app/anthropic-api-key", "/app/demo-password"],
      credentials: { accessKeyId: "AKIA", secretAccessKey: "SECRET" },
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(values.get("/app/anthropic-api-key")).toBe("sk-ant-real");
    expect(values.get("/app/demo-password")).toBe("SecretPass1234");
  });

  it("hydrates missing secrets when SSM_PREFIX is configured and skips when unset", async () => {
    const noopEnv: NodeJS.ProcessEnv = {};
    const fetchMock = vi.fn();
    await hydrateEnvFromSsm({ targetEnv: noopEnv, fetchImpl: fetchMock as unknown as typeof fetch });
    expect(fetchMock).not.toHaveBeenCalled();

    const lambdaEnv: NodeJS.ProcessEnv = {
      SSM_PREFIX: "/ledgerlens/",
      AWS_REGION: "us-east-1",
      AWS_ACCESS_KEY_ID: "AKIA",
      AWS_SECRET_ACCESS_KEY: "SECRET",
      AWS_SESSION_TOKEN: "TOK",
      DEMO_USERNAME: "demo",
    };

    const ssmFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          Parameters: [
            { Name: "/ledgerlens/anthropic-api-key", Value: "sk-ant-from-ssm" },
            { Name: "/ledgerlens/demo-password", Value: "DemoPassword1234" },
          ],
        }),
        { status: 200 },
      ),
    );

    await hydrateEnvFromSsm({ targetEnv: lambdaEnv, fetchImpl: ssmFetch as unknown as typeof fetch });
    expect(lambdaEnv.ANTHROPIC_API_KEY).toBe("sk-ant-from-ssm");
    expect(lambdaEnv.DEMO_PASSWORD).toBe("DemoPassword1234");
  });

  it("fails loudly with CLI guidance when a required SSM parameter is missing", async () => {
    const lambdaEnv: NodeJS.ProcessEnv = {
      SSM_PREFIX: "/ledgerlens",
      AWS_REGION: "us-east-1",
      AWS_ACCESS_KEY_ID: "AKIA",
      AWS_SECRET_ACCESS_KEY: "SECRET",
    };

    const ssmFetch = vi.fn(async () =>
      new Response(JSON.stringify({ Parameters: [], InvalidParameters: ["/ledgerlens/anthropic-api-key"] }), { status: 200 }),
    );

    await expect(
      hydrateEnvFromSsm({ targetEnv: lambdaEnv, fetchImpl: ssmFetch as unknown as typeof fetch }),
    ).rejects.toThrow(/Missing SSM parameter.*\/ledgerlens\/anthropic-api-key.*aws ssm put-parameter/);
  });
});
