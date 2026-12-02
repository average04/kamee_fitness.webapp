type Environment = Record<string, string | undefined>;
type DeploymentContext = {
  deploy?: { context?: string; published?: boolean };
  site?: { id?: string; url?: string };
};

/** Scheduled entrypoint has no caller-controlled target, body, or payment authority. */
export async function runPayMongoReconcile(env: Environment, fetcher: typeof fetch = fetch, context?: DeploymentContext): Promise<void> {
  if (context?.deploy?.context !== 'production' || context.deploy.published !== true ||
      context.site?.id !== '731e6d27-c805-4b18-aecf-2323dc01aab7' || context.site.url !== 'https://kamee.fit' ||
      env.SITE_ID !== '731e6d27-c805-4b18-aecf-2323dc01aab7' || env.URL !== 'https://kamee.fit' ||
      env.KAMEE_GATEWAY_SANDBOX !== 'hosted-retained-test-v1' ||
      !env.KAMEE_GATEWAY_WORKER_SECRET || !/^[A-Za-z\d_-]{32,128}$/.test(env.KAMEE_GATEWAY_WORKER_SECRET)) return;
  try {
    const response = await fetcher('https://kamee.fit/api/coaching/gateway/worker', {
      method: 'POST', headers: { authorization: `Bearer ${env.KAMEE_GATEWAY_WORKER_SECRET}`, 'content-type': 'application/json' },
      body: '{"action":"drain"}', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(25_000),
    });
    void response.body?.cancel().catch(() => {});
    if (!response.ok) throw new Error('worker unavailable');
  } catch {
    throw new Error('Payment worker invocation failed.');
  }
}

export default async function scheduled(_request: Request, context: DeploymentContext): Promise<void> {
  await runPayMongoReconcile(process.env, fetch, context);
}

export const config = { schedule: '* * * * *' };
