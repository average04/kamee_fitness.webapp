import { notFound } from "next/navigation";
import { requireUser } from "@/lib/user/auth";
import { isUuid } from "@/lib/coaching/uuid";
import { GatewayOrderView } from "@/components/coaching/gateway/GatewayOrderView";

export const metadata = { title: "Private Test order", robots: { index: false, follow: false } };

export default async function TestOrderPage({ params }: { params: Promise<{ orderId: string }> }) {
  const user = await requireUser();
  const { orderId } = await params;
  if (!isUuid(orderId)) notFound();
  return <GatewayOrderView key={`${user.id}:${orderId}`} ownerId={user.id} orderId={orderId.toLowerCase()} />;
}
