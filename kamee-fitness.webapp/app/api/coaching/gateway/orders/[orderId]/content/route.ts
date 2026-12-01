import { getGatewayHttp } from "@/lib/payments/gateway/runtime";

export async function GET(request: Request, { params }: { params: Promise<{ orderId: string }> }): Promise<Response> {
  const { orderId } = await params;
  return (await getGatewayHttp()).content(request, orderId);
}
