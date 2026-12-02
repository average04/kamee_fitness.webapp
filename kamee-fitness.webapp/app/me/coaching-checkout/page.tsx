import { requireUser } from "@/lib/user/auth";
import { GatewayCheckout } from "@/components/coaching/gateway/GatewayCheckout";

export const metadata = { title: "Private Test checkout", robots: { index: false, follow: false } };

export default async function TestCheckoutPage() {
  const user = await requireUser();
  return <GatewayCheckout key={user.id} ownerId={user.id} />;
}
