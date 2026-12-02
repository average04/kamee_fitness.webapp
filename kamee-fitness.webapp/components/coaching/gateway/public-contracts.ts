import { z } from "zod";
import { gatewayCheckoutUrl } from "@/lib/payments/gateway/contracts";

const uuid = z.string().uuid();
const amount = z.string().regex(/^[1-9]\d{0,9}$/).refine(value => Number(value) <= 2_147_483_647);

export const testOffer = z.object({
  buyerId: uuid, listingId: uuid, versionId: uuid, priceRevisionId: uuid,
  title: z.string().trim().min(1).max(240), amountMinor: amount, currency: z.literal("PHP"),
}).strict();

// This is the owner-facing HTTP DTO. Privileged order records never enter the browser.
export const testOrder = z.object({
  orderId: uuid, listingId: uuid, versionId: uuid, priceRevisionId: uuid,
  amountMinor: amount, currency: z.literal("PHP"),
  state: z.enum(["reserved", "pending", "paid", "expired", "failed", "refunded", "disputed", "review"]),
  checkoutUrl: gatewayCheckoutUrl.nullable(), expiresAt: z.string().datetime({ offset: true }),
  recoveryRequired: z.boolean().optional(),
  recoveryAction: z.enum(["new_request", "retry_checkout", "inspect_or_wait", "reconcile_checkout", "operator_review"]).optional(),
}).strict();

export type TestOffer = z.infer<typeof testOffer>;
export type TestOrder = z.infer<typeof testOrder>;

export function testPrice(amountMinor: string) {
  return new Intl.NumberFormat("en-PH", { style: "currency", currency: "PHP" }).format(Number(amountMinor) / 100);
}
