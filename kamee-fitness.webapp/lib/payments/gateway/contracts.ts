import { z } from "zod";
import { HOSTED_GATEWAY_MODE } from "./hosted-build";

export { HOSTED_GATEWAY_MODE } from "./hosted-build";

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

const orderFields = z.object({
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
});

const localOrder = orderFields.extend({
  mode: z.never().optional(),
  ownerId: z.never().optional(),
  providerBinding: z.never().optional(),
});

const hostedOrder = orderFields.extend({
  mode: z.literal(HOSTED_GATEWAY_MODE),
  ownerId: z.string().uuid().nullable(),
  providerBinding: z.string().regex(/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/),
}).refine(({ ownerId, buyerId, orderId, providerBinding }) =>
  ownerId !== buyerId && providerBinding !== orderId && providerBinding !== ownerId && providerBinding !== buyerId);

const gatewayOrder = z.union([localOrder, hostedOrder])
  .refine((order) => Date.parse(order.createdAt) < Date.parse(order.expiresAt));

export type GatewayOrder = z.infer<typeof gatewayOrder>;
export type HostedGatewayOrder = z.infer<typeof hostedOrder>;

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
