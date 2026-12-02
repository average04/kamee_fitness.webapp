import { getGatewayWorker } from '@/lib/payments/gateway/runtime';
import { createGatewayWorkerHttp } from '@/lib/payments/gateway/worker-http';

export const runtime = 'nodejs';
export const maxDuration = 25;

export async function POST(request: Request): Promise<Response> {
  return createGatewayWorkerHttp({ getWorker: getGatewayWorker })(request);
}
