import { getGatewayHttp } from "@/lib/payments/gateway/runtime";

export async function GET(request: Request): Promise<Response> {
  return (await getGatewayHttp()).offer(request);
}
