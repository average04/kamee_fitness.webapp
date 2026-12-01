export type GatewayConfig = {
  supabaseUrl: string;
  anonKey: string;
  serviceKey: string;
  secretKey: string;
  webhookSecret: string;
  returnOrigin: string;
};

const loopbackOrigin = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::([1-9]\d{0,4}))?\/?$/;

function readLoopbackOrigin(value: string | undefined, requirePort: boolean): string | null {
  if (!value) return null;
  const match = loopbackOrigin.exec(value);
  if (!match || match[0] !== value || (requirePort && !match[1]) || Number(match[1]) > 65535) {
    return null;
  }
  return new URL(value).origin;
}

function hasKey(value: string | undefined): value is string {
  return Boolean(value && !/\s/.test(value));
}

export function readGatewayConfig(env: Record<string, string | undefined>): GatewayConfig | null {
  if (env.KAMEE_GATEWAY_SANDBOX !== "local-only-v1") return null;

  const supabaseUrl = readLoopbackOrigin(env.NEXT_PUBLIC_SUPABASE_URL, true);
  const returnOrigin = readLoopbackOrigin(env.KAMEE_GATEWAY_RETURN_ORIGIN, false);
  const anonKey = env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
  const secretKey = env.PAYMONGO_SECRET_KEY;
  const webhookSecret = env.PAYMONGO_WEBHOOK_SECRET;
  if (!supabaseUrl || !returnOrigin || !hasKey(anonKey) || !hasKey(serviceKey) ||
      !hasKey(secretKey) || !secretKey.startsWith("sk_test_") || secretKey.length <= "sk_test_".length ||
      !hasKey(webhookSecret)) {
    throw new Error("Coaching gateway configuration is unavailable.");
  }
  return { supabaseUrl, anonKey, serviceKey, secretKey, webhookSecret, returnOrigin };
}
