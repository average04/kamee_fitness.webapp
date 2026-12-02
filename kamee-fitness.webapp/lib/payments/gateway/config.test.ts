import { describe, expect, it } from "vitest";
import { readGatewayConfig } from "./config";
import { hostedGatewayBuildExposure } from "./hosted-build";

const localEnv = {
  KAMEE_GATEWAY_SANDBOX: "local-only-v1",
  NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:54321",
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "fixture-anon-key",
  SUPABASE_SERVICE_ROLE_KEY: "fixture-service-key",
  PAYMONGO_SECRET_KEY: "sk_test_fixture",
  PAYMONGO_WEBHOOK_SECRET: "fixture-webhook-secret",
  KAMEE_GATEWAY_RETURN_ORIGIN: "http://localhost:3000/",
};

describe("gateway sandbox configuration", () => {
  it.each([undefined, "", "true", "local-only-v1 "])("stays off for flag %s", (flag) => {
    expect(readGatewayConfig({ KAMEE_GATEWAY_SANDBOX: flag })).toBeNull();
  });

  it("uses only the configured test credentials and normalizes the origin", () => {
    expect(readGatewayConfig(localEnv)).toEqual({
      supabaseUrl: "http://127.0.0.1:54321",
      anonKey: "fixture-anon-key",
      serviceKey: "fixture-service-key",
      secretKey: "sk_test_fixture",
      webhookSecret: "fixture-webhook-secret",
      returnOrigin: "http://localhost:3000",
    });
  });

  it.each(["http://localhost:54321", "http://[::1]:54321"])("allows loopback %s", (url) => {
    expect(readGatewayConfig({ ...localEnv, NEXT_PUBLIC_SUPABASE_URL: url })?.supabaseUrl).toBe(url);
  });

  it.each([
    ["NEXT_PUBLIC_SUPABASE_URL", "https://project.supabase.co"],
    ["NEXT_PUBLIC_SUPABASE_URL", "http://127.0.0.1"],
    ["NEXT_PUBLIC_SUPABASE_URL", "https://127.0.0.1:54321"],
    ["NEXT_PUBLIC_SUPABASE_URL", "http://127.0.0.1:54321@remote.example"],
    ["NEXT_PUBLIC_SUPABASE_URL", "http://127.0.0.1:54321/../"],
    ["NEXT_PUBLIC_SUPABASE_URL", "http://127.0.0.1:54321?"],
    ["NEXT_PUBLIC_SUPABASE_URL", "http://127.1:54321"],
    ["NEXT_PUBLIC_SUPABASE_URL", "http://127.0.0.1:65536"],
    ["KAMEE_GATEWAY_RETURN_ORIGIN", "https://remote.example"],
    ["KAMEE_GATEWAY_RETURN_ORIGIN", "http://localhost:3000/#"],
    ["PAYMONGO_SECRET_KEY", "sk_live_fixture"],
    ["PAYMONGO_SECRET_KEY", "sk_test_"],
    ["PAYMONGO_WEBHOOK_SECRET", "  "],
    ["NEXT_PUBLIC_SUPABASE_ANON_KEY", ""],
    ["SUPABASE_SERVICE_ROLE_KEY", undefined],
  ])("rejects unsafe %s with a generic error", (key, value) => {
    expect(() => readGatewayConfig({ ...localEnv, [key]: value })).toThrowError(
      /^Coaching gateway configuration is unavailable\.$/,
    );
  });
});

const siteId = "731e6d27-c805-4b18-aecf-2323dc01aab7";
const supabaseUrl = "https://ywkqixaobbjxdncvnqav.supabase.co";
const hostedEnv = {
  ...localEnv,
  KAMEE_GATEWAY_SANDBOX: "hosted-retained-test-v1",
  KAMEE_GATEWAY_WORKER_SECRET: "a".repeat(32),
  KAMEE_GATEWAY_RETURN_ORIGIN: "https://kamee.fit",
  SITE_ID: siteId,
  NEXT_PUBLIC_SUPABASE_URL: supabaseUrl,
};

describe("hosted Test eligibility", () => {
  it("compiles an opt-in for only the exact Netlify production site and database", () => {
    const input = { netlify: "true", context: "production", siteId, supabaseUrl };
    expect(hostedGatewayBuildExposure(input)).toBe("true");
    for (const changed of [
      { context: "deploy-preview" }, { context: "branch-deploy" }, { context: undefined },
      { netlify: undefined }, { siteId: "other-site" }, { supabaseUrl: `${supabaseUrl}/` },
    ]) {
      expect(hostedGatewayBuildExposure({ ...input, ...changed })).toBe("false");
    }
  });

  it("requires both the compiled production marker and the runtime site, ignoring raw env overrides", () => {
    expect(readGatewayConfig({ ...hostedEnv, KAMEE_GATEWAY_HOSTED_BUILD: "true" })).toBeNull();
    expect(readGatewayConfig({ ...hostedEnv, SITE_ID: "other-site" }, "true")).toBeNull();
    expect(readGatewayConfig({ ...hostedEnv, KAMEE_GATEWAY_SANDBOX: undefined }, "true")).toBeNull();
    expect(readGatewayConfig(hostedEnv, "false")).toBeNull();
    expect(readGatewayConfig(hostedEnv, "true")).toMatchObject({
      mode: "hosted-retained-test-v1", supabaseUrl, returnOrigin: "https://kamee.fit",
      workerSecret: "a".repeat(32),
    });
  });

  it.each([
    ["NEXT_PUBLIC_SUPABASE_URL", "https://foreign.supabase.co"],
    ["NEXT_PUBLIC_SUPABASE_URL", `${supabaseUrl}:443`],
    ["NEXT_PUBLIC_SUPABASE_URL", `${supabaseUrl}/`],
    ["KAMEE_GATEWAY_RETURN_ORIGIN", "https://www.kamee.fit"],
    ["PAYMONGO_SECRET_KEY", "sk_live_fixture"],
    ["PAYMONGO_SECRET_KEY", "sk_test_fixture/"],
    ["PAYMONGO_SECRET_KEY", "sk_test_fixture\n"],
    ["PAYMONGO_WEBHOOK_SECRET", "sk_test_fixture"],
    ["PAYMONGO_WEBHOOK_SECRET", "fixture-webhook-secret\n"],
    ["SUPABASE_SERVICE_ROLE_KEY", localEnv.NEXT_PUBLIC_SUPABASE_ANON_KEY],
    ["KAMEE_GATEWAY_WORKER_SECRET", "short-secret"],
    ["KAMEE_GATEWAY_WORKER_SECRET", "a".repeat(32) + "\n"],
  ])("rejects malformed or non-hosted configuration %s", (key, value) => {
    expect(() => readGatewayConfig({ ...hostedEnv, [key]: value }, "true")).toThrowError(
      /^Coaching gateway configuration is unavailable\.$/,
    );
  });
});
