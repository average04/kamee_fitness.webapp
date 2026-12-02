import { createHash, createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { parseGatewayOrder, type GatewayOrder } from "./contracts";
import { createPayMongoGateway } from "./paymongo";

vi.mock("server-only", () => ({}));

const key = "sk_test_fixture123";
const signingSecret = "whsk_fixture";
const returnOrigin = "http://localhost:3100";
const hostedMode = "hosted-retained-test-v1" as const;
const hostedOrigin = "https://kamee.fit";
const now = Date.parse("2026-12-01T02:00:00Z");
const paidAt = 1796090218;
const checkoutUrl = "https://checkout.paymongo.com/cs_fixture#provider";
const order: GatewayOrder = {
  orderId: "11111111-1111-4111-8111-111111111111",
  buyerId: "22222222-2222-4222-8222-222222222222",
  listingId: "33333333-3333-4333-8333-333333333333",
  versionId: "44444444-4444-4444-8444-444444444444",
  priceRevisionId: "55555555-5555-4555-8555-555555555555",
  amountMinor: "129900",
  currency: "PHP",
  state: "pending",
  checkoutSessionId: "cs_fixture",
  checkoutUrl,
  createdAt: "2026-12-01T01:00:00.000Z",
  expiresAt: "2026-12-01T03:00:00.000Z",
};
const metadata = {
  order_id: "11111111-1111-4111-8111-111111111111",
  buyer_id: "22222222-2222-4222-8222-222222222222",
  listing_id: "33333333-3333-4333-8333-333333333333",
  version_id: "44444444-4444-4444-8444-444444444444",
  price_revision_id: "55555555-5555-4555-8555-555555555555",
};
const paidEvent = "checkout_session.payment.paid";
const hostedOrder = {
  ...order,
  mode: hostedMode,
  ownerId: "66666666-6666-4666-8666-666666666666",
  providerBinding: "77777777-7777-4777-8777-777777777777",
};
const hostedProviderMetadata = {
  order_id: "11111111-1111-4111-8111-111111111111",
  binding_token: "77777777-7777-4777-8777-777777777777",
};

function payment(overrides: Record<string, unknown> = {}) {
  return {
    id: "pay_fixture",
    type: "payment",
    attributes: {
      amount: 129900,
      currency: "PHP",
      livemode: false,
      status: "paid",
      paid_at: paidAt,
      source: { type: "gcash" },
      refunds: [],
      disputed: false,
      ...overrides,
    },
  };
}

function session(overrides: Record<string, unknown> = {}) {
  return {
    id: "cs_fixture",
    type: "checkout_session",
    attributes: {
      checkout_url: checkoutUrl,
      livemode: false,
      status: "active",
      reference_number: order.orderId,
      metadata,
      line_items: [{ amount: 129900, currency: "PHP", quantity: 1 }],
      payments: [payment()],
      ...overrides,
    },
  };
}

function makeGateway(...responses: Response[]) {
  const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new Error("unexpected fetch"));
  for (const response of responses) fetch.mockResolvedValueOnce(response);
  const gateway = createPayMongoGateway({ secretKey: key, webhookSecret: signingSecret, returnOrigin, fetch, now: () => now });
  return { gateway, fetch };
}

function makeHostedGateway(...responses: Response[]) {
  const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new Error("unexpected fetch"));
  for (const response of responses) fetch.mockResolvedValueOnce(response);
  const gateway = createPayMongoGateway({ secretKey: key, webhookSecret: signingSecret,
    returnOrigin: hostedOrigin, mode: hostedMode, fetch, now: () => now });
  return { gateway, fetch };
}

function sign(rawBody: string, time = now / 1000) {
  const digest = createHmac("sha256", signingSecret).update(`${time}.${rawBody}`).digest("hex");
  return `t=${time},te=${digest},li=`;
}

const rawEvent = JSON.stringify({
  data: { id: "evt_fixture", type: "event", attributes: { type: paidEvent, livemode: false, data: session() } },
}, null, 2);

describe("PayMongo sandbox checkout", () => {
  it("validates orders before accepting an external checkout link", () => {
    expect(parseGatewayOrder(order)).toEqual(order);
    expect(() => parseGatewayOrder({ ...order, checkoutUrl: "https://checkout.paymongo.com.evil.test/cs_fixture" })).toThrow();
    expect(() => parseGatewayOrder({ ...order, checkoutSessionId: "../pay_other" })).toThrow();
    expect(() => parseGatewayOrder({ ...order, createdAt: "2026-02-30T00:00:00Z" })).toThrow();
    expect(() => parseGatewayOrder({ ...order, amountMinor: "1299.00" })).toThrow();
  });

  it("rejects a live key and non-loopback insecure return origins", () => {
    const options = { secretKey: key, webhookSecret: signingSecret, returnOrigin };
    expect(() => createPayMongoGateway({ ...options, secretKey: "sk_live_fixture" })).toThrow();
    expect(() => createPayMongoGateway({ ...options, returnOrigin: "http://example.test" })).toThrow();
  });

  it("sends the same provider request and idempotency key for a retried order", async () => {
    const { gateway, fetch } = makeGateway(
      Response.json({ data: session() }), Response.json({ data: session() }),
      Response.json({ data: session() }), Response.json({ data: session() }),
    );
    const reserved = { ...order, state: "reserved" as const, checkoutSessionId: null, checkoutUrl: null };
    await expect(gateway.createCheckout(reserved)).resolves.toEqual({ sessionId: "cs_fixture", checkoutUrl });
    await gateway.createCheckout(reserved);

    const [url, request] = fetch.mock.calls[0];
    expect(url).toBe("https://api.paymongo.com/v2/checkout_sessions");
    expect(request).toMatchObject({ method: "POST", redirect: "error", cache: "no-store", signal: expect.any(AbortSignal) });
    const headers = new Headers(request?.headers);
    expect(headers.get("authorization")).toBe(`Basic ${Buffer.from("sk_test_fixture123:").toString("base64")}`);
    expect(headers.get("idempotency-key")).toBe("11111111-1111-4111-8111-111111111111");
    expect(fetch.mock.calls[1][0]).toBe("https://api.paymongo.com/v1/checkout_sessions/cs_fixture");
    expect(fetch.mock.calls[2][1]?.body).toBe(request?.body);
    expect(gateway.checkoutRequestHash(reserved)).toBe(createHash('sha256').update(String(request?.body)).digest('hex'));
    const { data: { attributes } } = JSON.parse(String(request?.body));
    expect(attributes).toMatchObject({
      line_items: [{ amount: 129900, currency: "PHP", quantity: 1 }],
      payment_method_types: ["card", "gcash", "paymaya"],
      reference_number: "11111111-1111-4111-8111-111111111111",
      metadata,
      send_email_receipt: false,
      pass_on_fees: false,
    });
    for (const url of [attributes.success_url, attributes.cancel_url]) {
      expect(new URL(url)).toMatchObject({ origin: returnOrigin, pathname: `/api/coaching/gateway/orders/${order.orderId}` });
      expect(new URL(url).search).toBe("");
      expect(url).not.toContain(order.buyerId);
    }
  });

  it.each([
    { livemode: true },
    { checkout_url: "https://evil.test/cs_fixture" },
  ])("rejects an invalid checkout creation result (%j)", async (attributes) => {
    const { gateway } = makeGateway(Response.json({ data: session(attributes) }));
    await expect(gateway.createCheckout({ ...order, checkoutSessionId: null, checkoutUrl: null })).rejects.toThrow();
  });

  it("does not return a checkout URL when the provider read shows a different order binding", async () => {
    const { gateway } = makeGateway(
      Response.json({ data: session() }),
      Response.json({ data: session({ metadata: { ...metadata, price_revision_id: order.listingId } }) }),
    );
    await expect(gateway.createCheckout({ ...order, checkoutSessionId: null, checkoutUrl: null })).rejects.toThrow(/match the order/i);
  });

  it("rejects an oversized provider body", async () => {
    const { gateway } = makeGateway(new Response(`{"unused":"${"x".repeat(1024 * 1024)}"}`));
    await expect(gateway.retrieveFact(order, "evt_fixture", paidEvent)).rejects.toThrow(/large/i);
  });

  it("verifies the bound session, then requests explicit expiry", async () => {
    const { gateway, fetch } = makeGateway(
      Response.json({ data: session({ payments: [] }) }),
      Response.json({ data: session({ status: "expired", payments: [] }) }),
    );
    await expect(gateway.expireCheckout(order)).resolves.toBeUndefined();
    expect(fetch.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      ["https://api.paymongo.com/v1/checkout_sessions/cs_fixture", "GET"],
      ["https://api.paymongo.com/v1/checkout_sessions/cs_fixture/expire", "POST"],
    ]);
  });

  it("does not expire a checkout that belongs to a different order", async () => {
    const { gateway, fetch } = makeGateway(Response.json({ data: session({ reference_number: "other-order" }) }));
    await expect(gateway.expireCheckout(order)).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("PayMongo fixed-origin hosted Test Mode", () => {
  it("recognizes a distinct hosted wire contract and rejects a partial or unknown mode", () => {
    expect(parseGatewayOrder(hostedOrder)).toEqual(hostedOrder);
    expect(parseGatewayOrder({ ...hostedOrder, ownerId: null })).toMatchObject({ ownerId: null });
    for (const invalid of [
      { ...hostedOrder, mode: "unknown-test" },
      { ...hostedOrder, mode: undefined },
      { ...hostedOrder, ownerId: undefined },
      { ...hostedOrder, providerBinding: undefined },
      { ...hostedOrder, providerBinding: "invalid-binding" },
      { ...hostedOrder, providerBinding: hostedOrder.ownerId },
      { ...hostedOrder, buyerId: hostedOrder.ownerId },
    ]) expect(() => parseGatewayOrder(invalid)).toThrow();
  });

  it("requires explicit hosted mode paired with the canonical HTTPS origin", () => {
    const options = { secretKey: key, webhookSecret: signingSecret };
    expect(() => createPayMongoGateway({ ...options, returnOrigin: hostedOrigin, mode: hostedMode })).not.toThrow();
    expect(() => createPayMongoGateway({ ...options, returnOrigin: hostedOrigin })).toThrow();
    expect(() => createPayMongoGateway({ ...options, returnOrigin, mode: hostedMode })).toThrow();
    for (const unexpected of ["http://kamee.fit", "https://kamee.fit:444", "https://kamee.fit.evil.test", "https://other.test", "https://kamee.fit/path"]) {
      expect(() => createPayMongoGateway({ ...options, returnOrigin: unexpected, mode: hostedMode })).toThrow();
    }
  });

  it("rejects cross-mode order operations before requesting PayMongo", async () => {
    const local = makeGateway();
    const hosted = makeHostedGateway();
    await expect(local.gateway.retrieveFact(hostedOrder, "evt_fixture", paidEvent)).rejects.toThrow(/mode/i);
    await expect(hosted.gateway.retrieveFact(order, "evt_fixture", paidEvent)).rejects.toThrow(/mode/i);
    expect(() => hosted.gateway.checkoutRequestHash(order)).toThrow(/mode/i);
    expect(local.fetch).not.toHaveBeenCalled();
    expect(hosted.fetch).not.toHaveBeenCalled();
  });

  it("preserves exact hosted retry bytes without sending private identities", async () => {
    const response = () => Response.json({ data: session({ metadata: hostedProviderMetadata }) });
    const { gateway, fetch } = makeHostedGateway(response(), response(), response(), response());
    const reserved = { ...hostedOrder, state: "reserved" as const, checkoutSessionId: null, checkoutUrl: null };
    await expect(gateway.createCheckout(reserved)).resolves.toEqual({ sessionId: "cs_fixture", checkoutUrl });
    await gateway.createCheckout(reserved);
    const request = fetch.mock.calls[0][1];
    const body = String(request?.body);
    expect(fetch.mock.calls[2][1]?.body).toBe(body);
    expect(new Headers(request?.headers).get("idempotency-key")).toBe(reserved.orderId);
    expect(gateway.checkoutRequestHash(reserved)).toBe(createHash("sha256").update(body).digest("hex"));
    expect(gateway.checkoutRequestHash({ ...reserved, ownerId: null })).toBe(gateway.checkoutRequestHash(reserved));
    const { data: { attributes } } = JSON.parse(body);
    expect(attributes.metadata).toEqual(hostedProviderMetadata);
    expect(attributes.reference_number).toBe(reserved.orderId);
    expect(attributes.line_items).toEqual([{ name: "Coaching plan (sandbox)", amount: 129900, quantity: 1, currency: "PHP" }]);
    expect(attributes.payment_method_types).toEqual(["card", "gcash", "paymaya"]);
    expect(attributes.success_url).toBe(`https://kamee.fit/me/coaching-checkout/${reserved.orderId}?result=success`);
    expect(attributes.cancel_url).toBe(`https://kamee.fit/me/coaching-checkout/${reserved.orderId}?result=cancel`);
    for (const identity of [reserved.ownerId, reserved.buyerId, reserved.listingId, reserved.versionId, reserved.priceRevisionId]) {
      expect(body).not.toContain(identity);
    }
  });

  it.each([
    { metadata: { ...hostedProviderMetadata, binding_token: "88888888-8888-4888-8888-888888888888" } },
    { metadata: { ...hostedProviderMetadata, order_id: order.buyerId } },
    { reference_number: order.buyerId },
    { line_items: [{ amount: 129901, currency: "PHP", quantity: 1 }] },
    { line_items: [{ amount: 129900, currency: "USD", quantity: 1 }] },
    { livemode: true },
  ])("rejects mismatched hosted session facts before retrieving payment (%j)", async (invalid) => {
    const { gateway, fetch } = makeHostedGateway(Response.json({ data: session({ metadata: hostedProviderMetadata, ...invalid }) }));
    await expect(gateway.retrieveFact(hostedOrder, "evt_fixture", paidEvent)).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("derives private hosted fact identities from the frozen order after both authenticated reads", async () => {
    const { gateway, fetch } = makeHostedGateway(
      Response.json({ data: session({ metadata: hostedProviderMetadata }) }),
      Response.json({ data: payment() }),
    );
    const fact = await gateway.retrieveFact(hostedOrder, "evt_fixture", paidEvent);
    expect(fact).toMatchObject({ ...metadataAsFact(), amountMinor: "129900", status: "paid", livemode: false });
    expect(fact).not.toHaveProperty("ownerId");
    expect(fact).not.toHaveProperty("providerBinding");
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "https://api.paymongo.com/v1/checkout_sessions/cs_fixture", "https://api.paymongo.com/v1/payments/pay_fixture",
    ]);
  });

  it("accepts signed documented checkout envelopes with opaque hosted metadata", () => {
    const { gateway } = makeHostedGateway();
    const resource = { type: paidEvent, livemode: false, data: session({ metadata: hostedProviderMetadata }) };
    for (const body of [
      { data: { id: "evt_fixture", type: "event", attributes: resource } },
      { event_type: "send.webhook", data: resource },
    ]) {
      const raw = JSON.stringify(body);
      const notice = gateway.verifyWebhook(raw, sign(raw));
      expect(notice).toMatchObject({ objectId: "cs_fixture", orderId: hostedOrder.orderId });
      expect(notice).not.toHaveProperty("ownerId");
      expect(notice).not.toHaveProperty("providerBinding");
    }
  });
});

describe("PayMongo webhook authentication", () => {
  it("extracts a raw-body authenticated provider event", () => {
    const { gateway } = makeGateway();
    expect(gateway.verifyWebhook(rawEvent, sign(rawEvent))).toMatchObject({
      eventId: "evt_fixture", eventType: paidEvent, objectId: "cs_fixture", orderId: order.orderId,
    });
    expect(() => gateway.verifyWebhook(rawEvent.trim().replace("\n", ""), sign(rawEvent))).toThrow();
  });

  it("rejects stale, live, duplicate-field and wrongly signed callbacks", () => {
    const { gateway } = makeGateway();
    const header = sign(rawEvent);
    const live = rawEvent.replace('"livemode": false', '"livemode": true');
    for (const [body, signature] of [
      [rawEvent, sign(rawEvent, now / 1000 - 301)],
      [rawEvent, `${header}${"1".repeat(64)}`],
      [rawEvent, `${header},t=${now / 1000}`],
      [rawEvent, sign("other bytes")],
      [live, sign(live)],
    ]) expect(() => gateway.verifyWebhook(body, signature)).toThrow();
  });

  it("distinguishes the documented ID-less notice from a provider event ID", () => {
    const { gateway } = makeGateway();
    const event = JSON.stringify({ event_type: "send.webhook", data: { type: paidEvent, livemode: false, data: session() } });
    const first = gateway.verifyWebhook(event, sign(event));
    expect(first.eventId).toMatch(/^paymongo:notice:[a-f\d]{64}$/);
    expect(gateway.verifyWebhook(event, sign(event, now / 1000 + 1)).eventId).toBe(first.eventId);
  });

  it("returns authenticated unsupported events for quarantine", () => {
    const { gateway } = makeGateway();
    const event = JSON.stringify({ data: { id: "evt_other", type: "event", attributes: {
      type: "dispute.created", livemode: false, data: { id: "dsp_fixture", type: "dispute", attributes: { payment_id: "pay_fixture" } },
    } } });
    expect(gateway.verifyWebhook(event, sign(event))).toMatchObject({
      eventId: "evt_other", eventType: "dispute.created", objectId: "dsp_fixture", objectType: "dispute", paymentId: "pay_fixture", orderId: null,
    });
  });
});

describe("PayMongo provider facts", () => {
  it("requires independent session and payment reads for a paid fact", async () => {
    const { gateway, fetch } = makeGateway(Response.json({ data: session() }), Response.json({ data: payment() }));
    await expect(gateway.retrieveFact(order, "evt_fixture", paidEvent)).resolves.toEqual({
      ...metadataAsFact(),
      eventId: "evt_fixture", eventType: paidEvent, sessionId: "cs_fixture", checkoutUrl, paymentId: "pay_fixture",
      amountMinor: "129900", currency: "PHP", livemode: false, status: "paid",
      paidAt: new Date(paidAt * 1000).toISOString(), refundedMinor: "0",
    });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "https://api.paymongo.com/v1/checkout_sessions/cs_fixture",
      "https://api.paymongo.com/v1/payments/pay_fixture",
    ]);
  });

  it.each([
    { metadata: { ...metadata, buyer_id: order.listingId } },
    { metadata: { ...metadata, price_revision_id: order.listingId } },
    { line_items: [{ amount: 1, currency: "PHP", quantity: 1 }] },
    { livemode: true },
    { payments: [payment(), payment()] },
  ])("rejects an incorrectly bound paid session (%j)", async (badSession) => {
    const { gateway, fetch } = makeGateway(Response.json({ data: session(badSession) }));
    await expect(gateway.retrieveFact(order, "evt_fixture", paidEvent)).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    { amount: 129901 },
    { currency: "USD" },
    { livemode: true },
    { paid_at: null },
    { source: { type: "bitcoin" } },
  ])("rejects an independently retrieved payment with conflicting facts (%j)", async (badPayment) => {
    const { gateway } = makeGateway(Response.json({ data: session() }), Response.json({ data: payment(badPayment) }));
    await expect(gateway.retrieveFact(order, "evt_fixture", paidEvent)).rejects.toThrow();
  });

  it("derives the cumulative succeeded refund amount from independent payment data", async () => {
    const refund = (id: string, amount: number, status: string) => ({
      id, type: "refund", attributes: { amount, status, currency: "PHP", livemode: false, payment_id: "pay_fixture" },
    });
    const refunds = [refund("ref_one", 500, "succeeded"), refund("ref_two", 600, "succeeded"), refund("ref_three", 700, "processing")];
    const { gateway } = makeGateway(Response.json({ data: session() }), Response.json({ data: payment({ refunds }) }));
    await expect(gateway.retrieveFact(order, "evt_fixture", "payment.refund.updated")).resolves.toMatchObject({
      status: "refunded", paymentId: "pay_fixture", refundedMinor: "1100",
    });
  });

  it("recognizes a documented refund on the authenticated checkout child when the direct read omits refund details", async () => {
    const refund = { id: "ref_one", type: "refund", attributes: {
      amount: 800, status: "succeeded", currency: "PHP", livemode: false, payment_id: "pay_fixture",
    } };
    const { gateway } = makeGateway(
      Response.json({ data: session({ payments: [payment({ refunds: [refund] })] }) }),
      Response.json({ data: payment({ refunds: undefined }) }),
    );
    await expect(gateway.retrieveFact(order, "evt_fixture", "payment.refund.updated")).resolves.toMatchObject({
      status: "refunded", refundedMinor: "800",
    });
  });

  it("does not issue a paid fact when the two reads conflict over a reversal", async () => {
    const refund = { id: "ref_one", type: "refund", attributes: {
      amount: 800, status: "succeeded", currency: "PHP", livemode: false, payment_id: "pay_fixture",
    } };
    const { gateway } = makeGateway(
      Response.json({ data: session({ payments: [payment({ refunds: [refund] })] }) }),
      Response.json({ data: payment() }),
    );
    await expect(gateway.retrieveFact(order, "evt_fixture", paidEvent)).rejects.toThrow();
  });

  it("quarantines an unsupported dispute and an unverified refund notification", async () => {
    const response = () => [Response.json({ data: session() }), Response.json({ data: payment() })] as const;
    await expect(makeGateway(...response()).gateway.retrieveFact(order, "evt_fixture", "dispute.created")).rejects.toThrow();
    await expect(makeGateway(...response()).gateway.retrieveFact(order, "evt_fixture", "payment.refund.updated")).rejects.toThrow();
  });

  it.each([
    [undefined, undefined],
    [true, false],
    [false, true],
  ])("rejects absent or conflicting dispute evidence (checkout %s, payment %s)", async (checkoutDisputed, paymentDisputed) => {
    const { gateway } = makeGateway(
      Response.json({ data: session({ payments: [payment({ disputed: checkoutDisputed })] }) }),
      Response.json({ data: payment({ disputed: paymentDisputed }) }),
    );
    await expect(gateway.retrieveFact(order, "evt_fixture", paidEvent)).rejects.toThrow(/dispute/i);
  });

  it.each([
    [false, undefined, "paid"],
    [undefined, false, "paid"],
    [true, undefined, "disputed"],
    [undefined, true, "disputed"],
  ])("uses explicit dispute evidence when only one resource reports it (checkout %s, payment %s)", async (checkoutDisputed, paymentDisputed, status) => {
    const { gateway } = makeGateway(
      Response.json({ data: session({ payments: [payment({ disputed: checkoutDisputed })] }) }),
      Response.json({ data: payment({ disputed: paymentDisputed }) }),
    );
    await expect(gateway.retrieveFact(order, "evt_fixture", paidEvent)).resolves.toMatchObject({ status });
  });

  it("keeps an empty active session pending and recognizes an explicitly expired session", async () => {
    const { gateway } = makeGateway(
      Response.json({ data: session({ payments: [] }) }),
      Response.json({ data: session({ payments: [], status: "expired" }) }),
    );
    await expect(gateway.retrieveFact(order, "reconcile:pending", "reconcile")).resolves.toMatchObject({ status: "pending", paymentId: null });
    await expect(gateway.retrieveFact(order, "reconcile:expired", "reconcile")).resolves.toMatchObject({ status: "expired", paymentId: null });
  });
});

function metadataAsFact() {
  return { orderId: order.orderId, buyerId: order.buyerId, listingId: order.listingId, versionId: order.versionId, priceRevisionId: order.priceRevisionId };
}
