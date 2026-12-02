import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { HOSTED_GATEWAY_RETURN_ORIGIN } from './hosted-build';

type Worker = { secret: string; workWebhookQueue: () => Promise<unknown> };
type Dependencies = { getWorker: () => Worker | null | Promise<Worker | null> };
const workerPath = '/api/coaching/gateway/worker';
const secretPattern = /^[A-Za-z\d_-]{32,128}$/;
const action = z.object({ action: z.literal('drain') }).strict();
const count = z.number().int().min(0).max(2);
const output = z.object({ processed: count, retried: count, review: count }).strict()
  .refine((value) => value.processed + value.retried + value.review <= 2);

function json(value: unknown, status: number) {
  return Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
}
function error(status: number) {
  const message = status === 401 ? 'Authentication required.' : status === 404 ? 'Not found.' :
    status === 405 ? 'Method not allowed.' : status === 413 ? 'Request too large.' :
      status === 415 ? 'Unsupported media type.' : status === 400 ? 'Invalid request.' : 'Payment worker unavailable.';
  return json({ error: message }, status);
}
function canonicalRequest(request: Request) {
  try {
    const url = new URL(request.url);
    return url.origin === HOSTED_GATEWAY_RETURN_ORIGIN && url.pathname === workerPath &&
      url.username === '' && url.password === '' && url.search === '' && url.hash === '' &&
      request.headers.get('host') === 'kamee.fit';
  } catch { return false; }
}
function authenticated(request: Request, secret: string) {
  const authorization = request.headers.get('authorization') ?? '';
  if (authorization.length > 136 || !authorization.startsWith('Bearer ')) return false;
  const supplied = authorization.slice(7);
  if (!secretPattern.test(supplied)) return false;
  const hash = (value: string) => createHash('sha256').update(value, 'utf8').digest();
  return timingSafeEqual(hash(supplied), hash(secret));
}
class InvalidBody extends Error {
  constructor(readonly status: 400 | 413) { super('Invalid worker body'); }
}
async function readBody(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) throw new InvalidBody(400);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let body = '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new InvalidBody(400)), 2_000); });
  try {
    for (;;) {
      const { value, done } = await Promise.race([reader.read(), deadline]);
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 128) throw new InvalidBody(413);
      body += decoder.decode(value, { stream: true });
    }
    return action.safeParse(JSON.parse(body + decoder.decode())).success;
  } catch (failure) {
    void reader.cancel().catch(() => {});
    if (failure instanceof InvalidBody) throw failure;
    throw new InvalidBody(400);
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}

/** The runtime factory is deliberately called only after canonical host/method/size checks. */
export function createGatewayWorkerHttp({ getWorker }: Dependencies) {
  return async function handle(request: Request): Promise<Response> {
    if (!canonicalRequest(request)) return error(404);
    if (request.method !== 'POST') return error(405);
    const declared = request.headers.get('content-length');
    if (declared !== null && !/^\d{1,10}$/.test(declared)) return error(400);
    if (declared !== null && Number(declared) > 128) return error(413);
    try {
      const worker = await getWorker();
      if (worker === null) return error(404);
      if (!secretPattern.test(worker.secret)) return error(503);
      if (!authenticated(request, worker.secret)) return error(401);
      const contentType = request.headers.get('content-type');
      if (contentType !== null && !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(contentType)) return error(415);
      if (!await readBody(request)) return error(400);
      const result = output.safeParse(await worker.workWebhookQueue());
      return result.success ? json(result.data, 200) : error(503);
    } catch (failure) {
      return error(failure instanceof InvalidBody ? failure.status : 503);
    }
  };
}
