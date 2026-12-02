import "server-only";

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { HOSTED_GATEWAY_MODE, HOSTED_GATEWAY_RETURN_ORIGIN } from "./hosted-build";
import {
  gatewayCheckoutUrl,
  gatewayPaymentId,
  gatewaySessionId,
  parseGatewayOrder,
  type GatewayFact,
  type GatewayOrder,
  type GatewayProvider,
} from "./contracts";

const apiOrigin = "https://api.paymongo.com";
const maxBodyBytes = 512 * 1024;
const paymentMethods = ["card", "gcash", "paymaya"] as const;
const amount = z.number().int().positive().max(2_147_483_647);
const checkoutIdentity = z.object({
  id: gatewaySessionId,
  type: z.literal("checkout_session"),
  attributes: z.object({ checkout_url: gatewayCheckoutUrl, livemode: z.literal(false) }),
});
const paymentSummary = z.object({
  id: gatewayPaymentId,
  type: z.literal("payment"),
  attributes: z.object({ status: z.enum(["paid", "failed", "pending", "processing"]) }).passthrough(),
});
const checkoutDetails = checkoutIdentity.extend({
  attributes: checkoutIdentity.shape.attributes.extend({
    status: z.enum(["active", "expired"]),
    reference_number: z.string().uuid(),
    metadata: z.record(z.unknown()),
    line_items: z.tuple([z.object({ amount, currency: z.literal("PHP"), quantity: z.literal(1) })]),
    payments: z.array(paymentSummary).max(250),
  }),
});
const refundDetails = z.object({
  id: z.string().regex(/^ref_[A-Za-z0-9]{1,100}$/),
  type: z.literal("refund"),
  attributes: z.object({
    amount,
    currency: z.literal("PHP"),
    livemode: z.literal(false),
    payment_id: gatewayPaymentId,
    status: z.enum(["pending", "processing", "succeeded", "failed"]),
  }),
});
const paidPayment = paymentSummary.extend({
  attributes: z.object({
    amount,
    currency: z.literal("PHP"),
    livemode: z.literal(false),
    status: z.literal("paid"),
    paid_at: z.number().int().positive().max(253_402_300_799),
    source: z.object({ type: z.enum(paymentMethods) }),
    refunds: z.array(refundDetails).max(250).optional(),
    disputed: z.boolean().optional(),
  }),
});
const noticeData = z.object({
  type: z.string().max(100).regex(/^[a-z\d_]+(?:\.[a-z\d_]+)+$/),
  livemode: z.literal(false),
  data: z.object({
    id: z.string().max(128).regex(/^[A-Za-z\d][A-Za-z\d_-]*$/),
    type: z.string().max(100).regex(/^[a-z\d_]+$/),
    attributes: z.object({
      livemode: z.literal(false).optional(),
      metadata: z.record(z.unknown()).nullable().optional(),
      reference_number: z.unknown(),
      payment_id: z.unknown(),
    }).optional(),
  }),
});
const eventEnvelope = z.object({
  data: z.object({
    id: z.string().regex(/^evt_[A-Za-z0-9]{1,100}$/),
    type: z.literal("event"),
    attributes: noticeData,
  }),
});
const hostedNotice = z.object({ event_type: z.literal("send.webhook"), data: noticeData });
const reconciliationEvents = new Set([
  "reconcile", "reconciliation", "checkout_session.payment.paid", "payment.paid", "payment.failed",
  "payment.refund.updated", "payment.refunded", "dispute.created", "dispute.resolved",
]);
const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);

export class PayMongoGatewayError extends Error {
  constructor(
    message: string,
    readonly kind: "invalid-response" | "request-failed" | "unsupported-event",
    readonly statusCode?: number,
  ) {
    super(message);
    this.name = "PayMongoGatewayError";
  }
}

function readProviderValue<Schema extends z.ZodTypeAny>(schema: Schema, input: unknown): z.infer<Schema> {
  const result = schema.safeParse(input);
  if (!result.success) throw new PayMongoGatewayError("Invalid PayMongo sandbox response", "invalid-response");
  return result.data;
}

function checkoutMetadata(order: GatewayOrder) {
  if (order.mode === HOSTED_GATEWAY_MODE) {
    return { order_id: order.orderId, binding_token: order.providerBinding };
  }
  return {
    order_id: order.orderId,
    buyer_id: order.buyerId,
    listing_id: order.listingId,
    version_id: order.versionId,
    price_revision_id: order.priceRevisionId,
  };
}

function succeededRefundTotal(refunds: z.infer<typeof refundDetails>[], paymentId: string) {
  const seen = new Set<string>();
  let total = 0;
  for (const refund of refunds) {
    if (seen.has(refund.id) || refund.attributes.payment_id !== paymentId) {
      throw new PayMongoGatewayError("Conflicting PayMongo sandbox refund data", "invalid-response");
    }
    seen.add(refund.id);
    if (refund.attributes.status === "succeeded") total += refund.attributes.amount;
  }
  return total;
}

function readReturnOrigin(origin: string, mode?: typeof HOSTED_GATEWAY_MODE) {
  if (mode === HOSTED_GATEWAY_MODE && origin === HOSTED_GATEWAY_RETURN_ORIGIN) return origin;
  const url = new URL(origin);
  if (mode !== undefined || url.protocol !== "http:" || !loopbackHosts.has(url.hostname) ||
    url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Invalid sandbox checkout return origin");
  }
  return url.origin;
}

async function boundedJson(response: Response): Promise<unknown> {
  if (Number(response.headers.get("content-length")) > maxBodyBytes || !response.body) {
    void response.body?.cancel().catch(() => {});
    throw new PayMongoGatewayError("Missing or oversized PayMongo sandbox response", "invalid-response");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  let received = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > maxBodyBytes) {
        void reader.cancel().catch(() => {});
        throw new PayMongoGatewayError("PayMongo sandbox response is too large", "invalid-response");
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch (error) {
    if (error instanceof PayMongoGatewayError) throw error;
    void reader.cancel().catch(() => {});
    throw new PayMongoGatewayError("Unreadable PayMongo sandbox response", "invalid-response");
  } finally {
    reader.releaseLock();
  }
}

function checkWebhookSignature(rawBody: Uint8Array, header: string, secret: string, now: number) {
  if (rawBody.byteLength > maxBodyBytes || header.length > 200) throw new Error("Invalid PayMongo webhook signature");
  const fields = header.split(",").map((part) => part.trim().split("="));
  const values = new Map(fields.map(([key, value]) => [key, value]));
  const timestamp = values.get("t");
  const supplied = values.get("te");
  if (fields.length !== 3 || fields.some((field) => field.length !== 2) || values.size !== 3 ||
    values.get("li") !== "" || !timestamp || !/^[1-9]\d{0,11}$/.test(timestamp) ||
    !supplied || !/^[a-f\d]{64}$/i.test(supplied) || !Number.isFinite(now) ||
    Math.abs(now / 1000 - Number(timestamp)) > 300) {
    throw new Error("Invalid PayMongo webhook signature");
  }
  const expected = createHmac("sha256", secret).update(`${timestamp}.`).update(rawBody).digest();
  if (!timingSafeEqual(expected, Buffer.from(supplied, "hex"))) throw new Error("Invalid PayMongo webhook signature");
}

export function createPayMongoGateway(options: {
  secretKey: string;
  webhookSecret: string;
  returnOrigin: string;
  mode?: typeof HOSTED_GATEWAY_MODE;
  fetch?: typeof fetch;
  now?: () => number;
}): GatewayProvider {
  if (!/^sk_test_[A-Za-z\d_-]{1,250}$/.test(options.secretKey) ||
    !/^[\x21-\x7e]{1,256}$/.test(options.webhookSecret) || options.webhookSecret === options.secretKey) {
    throw new Error("Invalid PayMongo sandbox credentials");
  }
  const { mode } = options;
  const origin = readReturnOrigin(options.returnOrigin, mode);
  const auth = `Basic ${Buffer.from(`${options.secretKey}:`).toString("base64")}`;
  const request = options.fetch ?? fetch;
  const now = options.now ?? Date.now;

  function readOrder(input: GatewayOrder): GatewayOrder {
    const order = parseGatewayOrder(input);
    if (order.mode !== mode) throw new Error("PayMongo sandbox order mode does not match the provider");
    return order;
  }

  async function call(path: string, method: "GET" | "POST", body?: string, idempotencyKey?: string) {
    const headers = new Headers({ accept: "application/json", authorization: auth });
    if (body) headers.set("content-type", "application/json");
    if (idempotencyKey) headers.set("idempotency-key", idempotencyKey);
    let response: Response;
    try {
      response = await request(`${apiOrigin}${path}`, {
        method, headers, body, signal: AbortSignal.timeout(8_000), cache: "no-store", redirect: "error",
      });
    } catch {
      throw new PayMongoGatewayError("PayMongo sandbox request failed", "request-failed");
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new PayMongoGatewayError("PayMongo sandbox request failed", "request-failed", response.status);
    }
    return boundedJson(response);
  }

  function verifyBoundCheckout(raw: unknown, order: GatewayOrder) {
    const { data: session } = readProviderValue(z.object({ data: checkoutDetails }), raw);
    const attributes = session.attributes;
    if (session.id !== order.checkoutSessionId || attributes.reference_number !== order.orderId ||
      attributes.line_items[0].amount !== Number(order.amountMinor) ||
      Object.entries(checkoutMetadata(order)).some(([key, value]) => attributes.metadata[key] !== value) ||
      (order.checkoutUrl !== null && attributes.checkout_url !== order.checkoutUrl)) {
      throw new PayMongoGatewayError("PayMongo sandbox checkout does not match the order", "invalid-response");
    }
    return session;
  }

  async function readBoundCheckout(order: GatewayOrder) {
    if (order.checkoutSessionId === null) throw new Error("Sandbox order has no PayMongo checkout session");
    return verifyBoundCheckout(await call(`/v1/checkout_sessions/${order.checkoutSessionId}`, "GET"), order);
  }

  function creationBody(order: GatewayOrder) {
    const hosted = order.mode === HOSTED_GATEWAY_MODE;
    const path = hosted ? `/me/coaching-checkout/${order.orderId}` : `/api/coaching/gateway/orders/${order.orderId}`;
    const returnUrl = new URL(path, origin).href;
    return JSON.stringify({ data: { attributes: {
      line_items: [{ name: "Coaching plan (sandbox)", amount: Number(order.amountMinor), currency: "PHP", quantity: 1 }],
      payment_method_types: paymentMethods,
      reference_number: order.orderId,
      metadata: checkoutMetadata(order),
      success_url: hosted ? `${returnUrl}?result=success` : returnUrl,
      cancel_url: hosted ? `${returnUrl}?result=cancel` : returnUrl,
      send_email_receipt: false,
      pass_on_fees: false,
    } } });
  }

  return {
    checkoutRequestHash(order) {
      return createHash('sha256').update(creationBody(readOrder(order)), 'utf8').digest('hex');
    },
    async createCheckout(input) {
      const order = readOrder(input);
      if (order.checkoutSessionId !== null || order.checkoutUrl !== null) throw new Error("Sandbox order already has a checkout");
      const body = creationBody(order);
      const raw = await call("/v2/checkout_sessions", "POST", body, order.orderId);
      const { data: session } = readProviderValue(z.object({ data: checkoutIdentity }), raw);
      const checkoutUrl = session.attributes.checkout_url;
      await readBoundCheckout({ ...order, checkoutSessionId: session.id, checkoutUrl });
      return { sessionId: session.id, checkoutUrl };
    },

    async retrieveFact(input, eventId, eventType) {
      if (!reconciliationEvents.has(eventType)) {
        throw new PayMongoGatewayError("Unsupported PayMongo sandbox event", "unsupported-event");
      }
      const order = readOrder(input);
      const session = await readBoundCheckout(order);
      const { status, payments, checkout_url } = session.attributes;
      const paid = payments.filter((payment) => payment.attributes.status === "paid");
      const refundNotice = eventType === "payment.refund.updated" || eventType === "payment.refunded";
      const disputeNotice = eventType.startsWith("dispute.");
      const paidNotice = eventType === "checkout_session.payment.paid" || eventType === "payment.paid";
      const fact: GatewayFact = {
        eventId, eventType, orderId: order.orderId, buyerId: order.buyerId, listingId: order.listingId,
        versionId: order.versionId, priceRevisionId: order.priceRevisionId, amountMinor: order.amountMinor,
        currency: "PHP", sessionId: session.id, checkoutUrl: checkout_url, livemode: false,
        status: status === "expired" ? "expired" : "pending", paymentId: null, paidAt: null, refundedMinor: "0",
      };
      if (paid.length === 0) {
        if (paidNotice || refundNotice || disputeNotice ||
          (status === "expired" && payments.some((payment) => payment.attributes.status !== "failed"))) {
          throw new PayMongoGatewayError("PayMongo sandbox notice has no confirmed payment", "invalid-response");
        }
        return fact;
      }
      if (paid.length !== 1 || status !== "active") {
        throw new PayMongoGatewayError("Conflicting PayMongo sandbox checkout payment state", "invalid-response");
      }
      const child = readProviderValue(paidPayment, paid[0]);
      const rawPayment = await call(`/v1/payments/${child.id}`, "GET");
      const { data: payment } = readProviderValue(z.object({ data: paidPayment }), rawPayment);
      const details = payment.attributes;
      if (payment.id !== child.id || details.amount !== Number(order.amountMinor) ||
        details.amount !== child.attributes.amount || details.source.type !== child.attributes.source.type ||
        details.paid_at !== child.attributes.paid_at) {
        throw new PayMongoGatewayError("PayMongo sandbox payment does not match the checkout", "invalid-response");
      }
      const refunds = details.refunds ?? child.attributes.refunds;
      if (refunds === undefined) {
        throw new PayMongoGatewayError("PayMongo sandbox payment omits refund data", "invalid-response");
      }
      const refunded = succeededRefundTotal(refunds, payment.id);
      const sessionRefunded = succeededRefundTotal(child.attributes.refunds ?? [], payment.id);
      if (refunded < sessionRefunded || refunded > details.amount || (refundNotice && refunded === 0)) {
        throw new PayMongoGatewayError("PayMongo sandbox refund has no confirmed amount", "invalid-response");
      }
      const checkoutDisputed = child.attributes.disputed;
      const disputed = details.disputed ?? checkoutDisputed;
      if (disputed === undefined ||
        (details.disputed !== undefined && checkoutDisputed !== undefined && details.disputed !== checkoutDisputed)) {
        throw new PayMongoGatewayError("Missing or conflicting PayMongo sandbox dispute evidence", "invalid-response");
      }
      if (disputeNotice && !disputed) {
        throw new PayMongoGatewayError("PayMongo sandbox dispute has no confirmed payment state", "unsupported-event");
      }
      return {
        ...fact,
        paymentId: payment.id,
        paidAt: new Date(details.paid_at * 1000).toISOString(),
        status: disputed ? "disputed" : refunded > 0 ? "refunded" : "paid",
        refundedMinor: String(refunded),
      };
    },

    async expireCheckout(input) {
      const order = readOrder(input);
      const session = await readBoundCheckout(order);
      if (session.attributes.status === "expired") return;
      if (session.attributes.payments.some((payment) => payment.attributes.status !== "failed")) {
        throw new PayMongoGatewayError("PayMongo sandbox checkout has an unresolved or paid attempt", "invalid-response");
      }
      const result = readProviderValue(z.object({ data: checkoutIdentity.extend({
        attributes: checkoutIdentity.shape.attributes.extend({ status: z.literal("expired") }),
      }) }), await call(`/v1/checkout_sessions/${session.id}/expire`, "POST"));
      if (result.data.id !== session.id) {
        throw new PayMongoGatewayError("PayMongo sandbox expiry does not match the checkout", "invalid-response");
      }
    },

    verifyWebhook(rawBody, signature) {
      const bytes = typeof rawBody === "string" ? Buffer.from(rawBody, "utf8") : rawBody;
      checkWebhookSignature(bytes, signature, options.webhookSecret, now());
      let payload: unknown;
      try {
        payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      } catch {
        throw new Error("Invalid PayMongo webhook body");
      }
      const envelope = eventEnvelope.safeParse(payload);
      const notice = envelope.success ? envelope.data.data.attributes : readProviderValue(hostedNotice, payload).data;
      const object = notice.data;
      const explicitOrder = z.string().uuid().safeParse(object.attributes?.metadata?.order_id ?? object.attributes?.reference_number);
      const paymentId = gatewayPaymentId.safeParse(object.type === "payment" ? object.id : object.attributes?.payment_id);
      return {
        eventId: envelope.success ? envelope.data.data.id : `paymongo:notice:${createHash("sha256").update(bytes).digest("hex")}`,
        eventType: notice.type,
        objectId: object.id,
        objectType: object.type,
        orderId: explicitOrder.success ? explicitOrder.data : null,
        paymentId: paymentId.success ? paymentId.data : null,
      };
    },
  };
}
