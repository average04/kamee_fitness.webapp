import { getGatewayHttp } from "@/lib/payments/gateway/runtime";

export async function POST(request: Request): Promise<Response> {
  return (await getGatewayHttp()).webhook(request);
}
