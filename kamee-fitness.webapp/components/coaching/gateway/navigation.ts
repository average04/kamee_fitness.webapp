import { gatewayCheckoutUrl } from "@/lib/payments/gateway/contracts";

export function navigateToTestCheckout(value: string) {
  window.location.assign(gatewayCheckoutUrl.parse(value));
}
