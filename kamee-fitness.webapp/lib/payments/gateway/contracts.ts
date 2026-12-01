import { z } from "zod";

export const gatewaySessionId = z.string().regex(/^cs_[A-Za-z0-9]{1,100}$/);
export const gatewayPaymentId = z.string().regex(/^pay_[A-Za-z0-9]{1,100}$/);
export const gatewayCheckoutUrl = z.string().max(2048).refine((value) => {
  if (!value.startsWith("https://") || /[\s\\]/u.test(value)) return false;
  try {
    const url = new URL(value);
    return url.origin === "https://checkout.paymongo.com" &&
      url.username === "" && url.password === "" && url.pathname !== "/";
  } catch {
    return false;
  }
});

const gatewayOrder = z.object({
  orderId: z.string().uuid(),
  buyerId: z.string().uuid(),
  listingId: z.string().uuid(),
  versionId: z.string().uuid(),
  priceRevisionId: z.string().uuid(),
  amountMinor: z.string().regex(/^[1-9]\d{0,9}$/).refine((amount) => Number(amount) <= 2_147_483_647),
  currency: z.literal("PHP"),
  state: z.enum(["reserved", "pending", "paid", "expired", "failed", "refunded", "disputed", "review"]),
  checkoutSessionId: gatewaySessionId.nullable(),
  checkoutUrl: gatewayCheckoutUrl.nullable(),
  createdAt: z.string().datetime({ offset: true }),
  expiresAt: z.string().datetime({ offset: true }),
}).refine((order) => Date.parse(order.createdAt) < Date.parse(order.expiresAt));

export type GatewayOrder = z.infer<typeof gatewayOrder>;

export function parseGatewayOrder(input: unknown): GatewayOrder {
  const result = gatewayOrder.safeParse(input);
  if (!result.success) throw new Error("Invalid sandbox gateway order");
  return result.data;
}

export type GatewayFact = Pick<GatewayOrder,
  "orderId" | "buyerId" | "listingId" | "versionId" | "priceRevisionId" | "amountMinor" | "currency"
> & {
  eventId: string;
  eventType: string;
  sessionId: string;
  checkoutUrl: string;
  paymentId: string | null;
  livemode: false;
  status: "pending" | "paid" | "expired" | "failed" | "refunded" | "disputed";
  paidAt: string | null;
  refundedMinor: string;
};

export type GatewayWebhookNotice = {
  eventId: string;
  eventType: string;
  objectId: string;
  objectType: string;
  paymentId: string | null;
  orderId: string | null;
};

export type GatewayProvider = {
  checkoutRequestHash(order: GatewayOrder): string;
  createCheckout(order: GatewayOrder): Promise<{ sessionId: string; checkoutUrl: string }>;
  retrieveFact(order: GatewayOrder, eventId: string, eventType: string): Promise<GatewayFact>;
  expireCheckout(order: GatewayOrder): Promise<void>;
  verifyWebhook(rawBody: string | Uint8Array, signature: string): GatewayWebhookNotice;
};
