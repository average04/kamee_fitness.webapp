import { getGatewayHttp } from "@/lib/payments/gateway/runtime";

export async function POST(request: Request, { params }: { params: Promise<{ orderId: string }> }): Promise<Response> {
  const { orderId } = await params;
  return (await getGatewayHttp()).reconcile(request, orderId);
}
