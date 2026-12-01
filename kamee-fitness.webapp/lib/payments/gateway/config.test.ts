import { describe, expect, it } from "vitest";
import { readGatewayConfig } from "./config";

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
