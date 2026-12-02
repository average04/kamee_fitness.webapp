import {
  HOSTED_GATEWAY_MODE, HOSTED_GATEWAY_RETURN_ORIGIN, HOSTED_GATEWAY_SITE_ID, HOSTED_GATEWAY_SUPABASE_URL,
} from './hosted-build';

type GatewayCredentials = {
  supabaseUrl: string;
  anonKey: string;
  serviceKey: string;
  secretKey: string;
  webhookSecret: string;
  returnOrigin: string;
};

export type HostedGatewayConfig = GatewayCredentials & {
  mode: typeof HOSTED_GATEWAY_MODE;
  workerSecret: string;
  redisUrl: string | undefined;
  redisToken: string | undefined;
};

export type GatewayConfig = (GatewayCredentials & { mode?: undefined }) | HostedGatewayConfig;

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

export function readGatewayConfig(
  env: Record<string, string | undefined>, hostedBuild?: string,
): GatewayConfig | null {
  if (env.KAMEE_GATEWAY_SANDBOX === HOSTED_GATEWAY_MODE) {
    if (hostedBuild !== 'true' || env.SITE_ID !== HOSTED_GATEWAY_SITE_ID) return null;
    const { NEXT_PUBLIC_SUPABASE_URL: supabaseUrl, NEXT_PUBLIC_SUPABASE_ANON_KEY: anonKey,
      SUPABASE_SERVICE_ROLE_KEY: serviceKey, PAYMONGO_SECRET_KEY: secretKey, PAYMONGO_WEBHOOK_SECRET: webhookSecret,
      KAMEE_GATEWAY_WORKER_SECRET: workerSecret, KAMEE_GATEWAY_RETURN_ORIGIN: returnOrigin,
      UPSTASH_REDIS_REST_URL: redisUrl, UPSTASH_REDIS_REST_TOKEN: redisToken } = env;
    if (supabaseUrl !== HOSTED_GATEWAY_SUPABASE_URL ||
      (returnOrigin !== undefined && returnOrigin !== HOSTED_GATEWAY_RETURN_ORIGIN) ||
      !hasKey(anonKey) || !hasKey(serviceKey) || anonKey === serviceKey ||
      !secretKey || !/^sk_test_[A-Za-z\d_-]{1,250}$/.test(secretKey) ||
      !webhookSecret || !/^[\x21-\x7e]{1,256}$/.test(webhookSecret) || webhookSecret === secretKey ||
      !workerSecret || !/^[A-Za-z\d_-]{32,128}$/.test(workerSecret) ||
      workerSecret === secretKey || workerSecret === webhookSecret || workerSecret === serviceKey) {
      throw new Error("Coaching gateway configuration is unavailable.");
    }
    return { mode: HOSTED_GATEWAY_MODE, supabaseUrl, anonKey, serviceKey, secretKey, webhookSecret,
      returnOrigin: HOSTED_GATEWAY_RETURN_ORIGIN, workerSecret, redisUrl, redisToken };
  }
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
