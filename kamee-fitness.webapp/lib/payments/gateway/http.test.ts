import { describe, expect, it, vi } from "vitest";
import type { GatewayConfig } from "./config";
import { createGatewayHttp } from "./http";
import { HOSTED_GATEWAY_MODE } from "./hosted-build";

const origin = "http://localhost:3000";
const buyer = "aaaa1111-1111-4111-8111-111111111111";
const otherBuyer = "bbbb2222-2222-4222-8222-222222222222";
const orderId = "cccc3333-3333-4333-8333-333333333333";
const checkoutSessionId = "cs_TestSession123";
const checkout = {
  expectedBuyerId: buyer,
  listingId: "10000000-0000-4000-8000-000000000001",
  requestId: "10000000-0000-4000-8000-000000000002",
  expectedVersionId: "10000000-0000-4000-8000-000000000003",
  expectedPriceRevisionId: "10000000-0000-4000-8000-000000000004",
};
const config: GatewayConfig = {
  supabaseUrl: "http://127.0.0.1:54321",
  anonKey: "fixture-anon-key",
  serviceKey: "fixture-service-key",
  secretKey: "sk_test_fixture",
  webhookSecret: "fixture-webhook-secret",
  returnOrigin: origin,
};
const offer = {
  buyerId: buyer,
  listingId: checkout.listingId,
  versionId: checkout.expectedVersionId,
  priceRevisionId: checkout.expectedPriceRevisionId,
  title: "Test coaching plan",
  amountMinor: "20000",
  currency: "PHP",
};

function setup() {
  const getConfig = vi.fn<() => GatewayConfig | null>(() => config);
  const getActor = vi.fn<() => Promise<string | null>>(async () => buyer);
  const checkRateLimit = vi.fn<(actorId: string, action: "checkout" | "reconcile") => boolean>(() => true);
  const service = {
    getOffer: vi.fn<() => Promise<unknown | null>>(async () => offer),
    createCheckout: vi.fn(async () => ({ orderId, checkoutUrl: "https://checkout.paymongo.com/test" })),
    getOrder: vi.fn<() => Promise<{ orderId: string; state: string } | null>>(async () => ({ orderId, state: "open" })),
    getContent: vi.fn<() => Promise<{ title: string } | null>>(async () => ({ title: "Coaching plan" })),
    reconcile: vi.fn(async () => ({ orderId, state: "expired" })),
    webhook: vi.fn(async () => ({ received: true })),
  };
  return {
    getConfig,
    getActor,
    checkRateLimit,
    service,
    http: createGatewayHttp({ getConfig, getActor, checkRateLimit, service }),
  };
}

function post(body: string = JSON.stringify(checkout), headers?: HeadersInit) {
  return new Request(origin, {
    method: "POST",
    headers: headers ?? { origin, "content-type": "application/json" },
    body,
  });
}

describe('hosted content reconciliation limits', () => {
  function hosted() {
    const test = setup();
    test.getConfig.mockReturnValue({ ...config, mode: HOSTED_GATEWAY_MODE,
      supabaseUrl: 'https://ywkqixaobbjxdncvnqav.supabase.co', returnOrigin: 'https://kamee.fit',
      workerSecret: 'w'.repeat(32), redisUrl: undefined, redisToken: undefined });
    return test;
  }
  it.each(['GET', 'HEAD'])('limits canonical provider reads through content %s', async method => {
    const test = hosted();
    test.checkRateLimit.mockReturnValue(false);
    const result = await test.http.content(new Request(`https://kamee.fit/api/coaching/gateway/orders/${orderId}/content`,
      { method, headers: { host: 'kamee.fit' } }), orderId);
    expect(result.status).toBe(429);
    expect(result.headers.get('retry-after')).toBe('60');
    expect(test.checkRateLimit).toHaveBeenCalledWith(buyer, 'reconcile');
    expect(test.service.getContent).not.toHaveBeenCalled();
  });
  it('refuses provider content work if the distributed limiter is unavailable', async () => {
    const test = hosted();
    test.checkRateLimit.mockImplementation(() => { throw { status: 503, code: 'limiter_unavailable' }; });
    const result = await test.http.content(new Request(`https://kamee.fit/api/coaching/gateway/orders/${orderId}/content`,
      { headers: { host: 'kamee.fit' } }), orderId);
    expect(result.status).toBe(503);
    expect(test.service.getContent).not.toHaveBeenCalled();
  });
  it('keeps pure owner status available while the mutation limiter is unavailable', async () => {
    const test = hosted();
    test.checkRateLimit.mockImplementation(() => { throw { status: 503, code: 'limiter_unavailable' }; });
    const result = await test.http.status(new Request(`https://kamee.fit/api/coaching/gateway/orders/${orderId}`,
      { headers: { host: 'kamee.fit' } }), orderId);
    expect(result.status).toBe(200);
    expect(test.checkRateLimit).not.toHaveBeenCalled();
  });
});

async function expectStatus(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
}

describe("gateway HTTP boundary", () => {
  it("requires an original canonical Host for hosted Test requests before Auth or service access", async () => {
    const { getConfig, getActor, service, http } = setup();
    getConfig.mockReturnValue({ ...config, mode: HOSTED_GATEWAY_MODE, returnOrigin: "https://kamee.fit",
      workerSecret: "fixture-worker-secret", redisUrl: undefined, redisToken: undefined });
    for (const host of [null, "alias.netlify.app", "kamee.fit:443"]) {
      const headers = new Headers({ "x-forwarded-host": "kamee.fit", origin: "https://kamee.fit", "content-type": "application/json", "paymongo-signature": "fixture" });
      if (host !== null) headers.set("host", host);
      const request = new Request("https://kamee.fit/api/coaching/gateway", { headers });
      const mutate = () => new Request(request.url, { method: "POST", headers, body: JSON.stringify(checkout) });
      const responses = await Promise.all([http.offer(request), http.status(request, orderId), http.content(request, orderId),
        http.create(mutate()), http.reconcile(mutate(), orderId), http.webhook(mutate())]);
      for (const response of responses) await expectStatus(response, 404);
    }
    expect(getActor).not.toHaveBeenCalled();
    for (const method of Object.values(service)) expect(method).not.toHaveBeenCalled();
    await expectStatus(await http.offer(new Request("https://kamee.fit/api/coaching/gateway/offer", { headers: { host: "kamee.fit" } })), 200);
  });

  it("returns only the authenticated buyer's validated offer without caching", async () => {
    const { service, http } = setup();
    service.getOffer.mockResolvedValueOnce({ ...offer, privateAdmission: "never expose" });
    const response = await http.offer(new Request(`${origin}?buyer=${otherBuyer}`));
    await expectStatus(response, 200);
    expect(await response.json()).toEqual(offer);
    expect(service.getOffer).toHaveBeenCalledExactlyOnceWith(buyer);
  });

  it("hides anonymous, revoked, foreign, unavailable and malformed offers identically", async () => {
    const { getActor, service, http } = setup();
    getActor.mockResolvedValueOnce(null);
    const anonymous = await http.offer(new Request(origin));
    expect(service.getOffer).not.toHaveBeenCalled();
    const responses = [anonymous];
    for (const value of [null, { ...offer, buyerId: otherBuyer }, { ...offer, amountMinor: "0" }, { ...offer, currency: "USD" }]) {
      service.getOffer.mockResolvedValueOnce(value);
      responses.push(await http.offer(new Request(origin)));
    }
    for (const response of responses) {
      await expectStatus(response, 404);
      expect(await response.json()).toEqual({ error: "Not found." });
    }
  });

  it("keeps local configurations without an offer lookup unavailable", async () => {
    const { getConfig, getActor, service } = setup();
    const { getOffer: unused, ...localService } = service;
    void unused;
    const http = createGatewayHttp({ getConfig, getActor, service: localService });
    await expectStatus(await http.offer(new Request(origin)), 404);
    expect(getActor).not.toHaveBeenCalled();
  });

  it.each([401, 403])("hides service session/admission denial %s behind the same offer 404", async status => {
    const { service, http } = setup();
    service.getOffer.mockRejectedValueOnce({ status, code: "private_session_or_admission", message: "private denial" });
    const result = await http.offer(new Request(origin));
    await expectStatus(result, 404);
    expect(await result.json()).toEqual({ error: "Not found." });
  });

  it("keeps offer outages retryable without disclosing upstream details", async () => {
    const { service, http } = setup();
    service.getOffer.mockRejectedValueOnce(new Error("private outage"));
    const result = await http.offer(new Request(origin));
    await expectStatus(result, 503);
    expect(await result.json()).toEqual({ error: "Coaching gateway unavailable." });
  });

  it("only accepts GET or HEAD for an offer", async () => {
    const { getActor, http } = setup();
    const response = await http.offer(post());
    await expectStatus(response, 405);
    expect(response.headers.get("allow")).toBe("GET, HEAD");
    expect(getActor).not.toHaveBeenCalled();
  });

  it("checks the flag before accessing cookies, bodies or service methods on every endpoint", async () => {
    const { getConfig, getActor, checkRateLimit, service, http } = setup();
    getConfig.mockReturnValue(null);
    const checkoutRequest = post();
    const reconcileRequest = post();
    const webhookRequest = post("{}", { "paymongo-signature": "fixture" });
    const responses = await Promise.all([
      http.create(checkoutRequest),
      http.offer(new Request(origin)),
      http.status(new Request(origin), orderId),
      http.content(new Request(origin), orderId),
      http.reconcile(reconcileRequest, orderId),
      http.webhook(webhookRequest),
    ]);
    for (const response of responses) await expectStatus(response, 404);
    expect(getActor).not.toHaveBeenCalled();
    expect(checkRateLimit).not.toHaveBeenCalled();
    for (const method of Object.values(service)) expect(method).not.toHaveBeenCalled();
    expect([checkoutRequest, reconcileRequest, webhookRequest].some((request) => request.bodyUsed)).toBe(false);
  });

  it("fails closed with a generic no-store 503 for unsafe enabled configuration", async () => {
    const { getConfig, getActor, service, http } = setup();
    getConfig.mockImplementation(() => { throw new Error("private configuration details"); });
    const response = await http.create(post());
    await expectStatus(response, 503);
    expect(await response.text()).not.toContain("private configuration details");
    expect(getActor).not.toHaveBeenCalled();
    expect(service.createCheckout).not.toHaveBeenCalled();
  });

  it.each([
    ["https://external.example", "localhost:3000"],
    ["https://localhost:3000", "localhost:3000"],
    ["http://localhost:3001", "localhost:3000"],
    [origin, "external.example"],
    [origin, "localhost:3001"],
  ])("hides every endpoint for request URL %s and Host %s before using Auth or the service", async (url, host) => {
    const { getActor, checkRateLimit, service, http } = setup();
    const headers = { origin, host, "content-type": "application/json", "x-forwarded-host": "localhost:3000" };
    const checkoutRequest = new Request(url, { method: "POST", headers, body: JSON.stringify(checkout) });
    const reconcileRequest = new Request(url, { method: "POST", headers, body: JSON.stringify({ expectedBuyerId: buyer }) });
    const webhookRequest = new Request(url, { method: "POST", headers: { ...headers, "paymongo-signature": "fixture" }, body: "{}" });
    const readRequest = new Request(url, { headers });
    const responses = await Promise.all([
      http.create(checkoutRequest),
      http.offer(readRequest),
      http.status(readRequest, orderId),
      http.content(readRequest, orderId),
      http.reconcile(reconcileRequest, orderId),
      http.webhook(webhookRequest),
    ]);
    for (const response of responses) await expectStatus(response, 404);
    expect(getActor).not.toHaveBeenCalled();
    expect(checkRateLimit).not.toHaveBeenCalled();
    for (const method of Object.values(service)) expect(method).not.toHaveBeenCalled();
    expect([checkoutRequest, reconcileRequest, webhookRequest].some((request) => request.bodyUsed)).toBe(false);
  });

  it.each([undefined, "null", "https://other.example", "http://localhost:3001"])("rejects cookie mutations from origin %s", async (value) => {
    const { getActor, service, http } = setup();
    const headers = new Headers({ "content-type": "application/json" });
    if (value !== undefined) headers.set("Origin", value);
    await expectStatus(await http.create(post(undefined, headers)), 403);
    await expectStatus(await http.reconcile(post(JSON.stringify({ expectedBuyerId: buyer }), headers), orderId), 403);
    expect(getActor).not.toHaveBeenCalled();
    expect(service.createCheckout).not.toHaveBeenCalled();
    expect(service.reconcile).not.toHaveBeenCalled();
  });

  it("rejects checkout and reconciliation after an account switch", async () => {
    const { getActor, service, http } = setup();
    getActor.mockResolvedValue(otherBuyer);
    await expectStatus(await http.create(post()), 409);
    await expectStatus(await http.reconcile(post(JSON.stringify({ expectedBuyerId: buyer })), orderId), 409);
    await expectStatus(await http.reconcile(post(JSON.stringify({ expectedBuyerId: buyer, checkoutSessionId })), orderId), 409);
    expect(service.createCheckout).not.toHaveBeenCalled();
    expect(service.reconcile).not.toHaveBeenCalled();
  });

  it.each([
    "{",
    "[]",
    "null",
    JSON.stringify({ ...checkout, expectedPriceRevisionId: undefined }),
    JSON.stringify({ ...checkout, requestId: `${checkout.requestId}\n` }),
    JSON.stringify({ ...checkout, amount: 100 }),
    JSON.stringify({ ...checkout, returnUrl: "https://other.example" }),
    JSON.stringify({ ...checkout, requestId: 11 }),
  ])("rejects checkout input %s", async (body) => {
    const { service, http } = setup();
    await expectStatus(await http.create(post(body)), 400);
    expect(service.createCheckout).not.toHaveBeenCalled();
  });

  it("accepts only application/json and enforces the mutation body limit in bytes", async () => {
    const { service, http } = setup();
    await expectStatus(await http.create(post(undefined, { origin, "content-type": "text/plain" })), 415);
    const oversizedHeaders = { origin, "content-type": "application/json", "content-length": "1" };
    await expectStatus(await http.create(post(JSON.stringify({ ...checkout, pad: "é".repeat(8192) }), oversizedHeaders)), 413);
    await expectStatus(await http.reconcile(post(JSON.stringify({ expectedBuyerId: buyer, pad: "é".repeat(8192) }), oversizedHeaders), orderId), 413);
    expect(service.createCheckout).not.toHaveBeenCalled();
    expect(service.reconcile).not.toHaveBeenCalled();
  });

  it("passes only a validated checkout with the authenticated buyer", async () => {
    const { service, http } = setup();
    const listingId = "dddd4444-4444-4444-8444-444444444444";
    const response = await http.create(post(JSON.stringify({
      ...checkout, expectedBuyerId: buyer.toUpperCase(), listingId: listingId.toUpperCase(),
    }), {
      origin, "content-type": "application/json; charset=utf-8",
    }));
    await expectStatus(response, 200);
    expect(await response.json()).toEqual({ orderId, checkoutUrl: "https://checkout.paymongo.com/test" });
    expect(service.createCheckout).toHaveBeenCalledExactlyOnceWith({ ...checkout, listingId });
  });

  it("allows reconciliation only through POST with a matching buyer and exact payload", async () => {
    const { service, http } = setup();
    await expectStatus(await http.reconcile(new Request(origin), orderId), 405);
    await expectStatus(await http.reconcile(post(JSON.stringify({ expectedBuyerId: buyer, state: "expired" })), orderId), 400);
    const response = await http.reconcile(post(JSON.stringify({ expectedBuyerId: buyer })), orderId.toUpperCase());
    await expectStatus(response, 200);
    expect(await response.json()).toEqual({ orderId, state: "expired" });
    expect(service.reconcile).toHaveBeenCalledExactlyOnceWith(buyer, orderId);
  });

  it("forwards a validated PayMongo checkout session to reconciliation", async () => {
    const { service, http } = setup();
    const response = await http.reconcile(post(JSON.stringify({ expectedBuyerId: buyer, checkoutSessionId })), orderId);
    await expectStatus(response, 200);
    expect(service.reconcile).toHaveBeenCalledExactlyOnceWith(buyer, orderId, checkoutSessionId);
  });

  it.each([
    null,
    "cs_",
    "pay_TestSession123",
    "cs_TestSession123/../payments",
    "cs_TestSession123%2Fpayments",
    "cs_TestSession123\n",
    `cs_${"a".repeat(101)}`,
  ])("rejects malformed recovery session %j before reconciliation", async (session) => {
    const { checkRateLimit, service, http } = setup();
    const request = post(JSON.stringify({ expectedBuyerId: buyer, checkoutSessionId: session }));
    await expectStatus(await http.reconcile(request, orderId), 400);
    expect(checkRateLimit).not.toHaveBeenCalled();
    expect(service.reconcile).not.toHaveBeenCalled();
  });

  it("refuses client payment assertions alongside a recovery session", async () => {
    const { service, http } = setup();
    const request = post(JSON.stringify({ expectedBuyerId: buyer, checkoutSessionId, amountMinor: "5000", paid: true }));
    await expectStatus(await http.reconcile(request, orderId), 400);
    expect(service.reconcile).not.toHaveBeenCalled();
  });

  it("applies rate limits to verified checkout and reconcile actions before service calls", async () => {
    const { checkRateLimit, service, http } = setup();
    checkRateLimit.mockReturnValue(false);
    await expectStatus(await http.create(post()), 429);
    await expectStatus(await http.reconcile(post(JSON.stringify({ expectedBuyerId: buyer, checkoutSessionId })), orderId), 429);
    await expectStatus(await http.reconcile(post(JSON.stringify({ expectedBuyerId: buyer })), "invalid-order"), 404);
    expect(checkRateLimit.mock.calls).toEqual([[buyer, "checkout"], [buyer, "reconcile"]]);
    expect(service.createCheckout).not.toHaveBeenCalled();
    expect(service.reconcile).not.toHaveBeenCalled();
  });

  it("uses only verified identity for read-only status and content", async () => {
    const { service, http } = setup();
    const request = new Request(`${origin}?reconcile=1&buyer=${otherBuyer}`);
    const status = await http.status(request, orderId.toUpperCase());
    const content = await http.content(request, orderId.toUpperCase());
    await expectStatus(status, 200);
    await expectStatus(content, 200);
    expect(await status.json()).toEqual({ orderId, state: "open" });
    expect(await content.json()).toEqual({ title: "Coaching plan" });
    expect(service.getOrder).toHaveBeenCalledExactlyOnceWith(buyer, orderId);
    expect(service.getContent).toHaveBeenCalledExactlyOnceWith(buyer, orderId);
    expect(service.reconcile).not.toHaveBeenCalled();
  });

  it("returns the same 404 for anonymous, malformed and foreign orders", async () => {
    const { getActor, service, http } = setup();
    const request = new Request(origin);
    getActor.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    const anonymousStatus = await http.status(request, orderId);
    const anonymousContent = await http.content(request, orderId);
    const malformed = await http.status(request, `${orderId}\n`);
    expect(service.getOrder).not.toHaveBeenCalled();
    expect(service.getContent).not.toHaveBeenCalled();
    service.getOrder.mockResolvedValueOnce(null);
    service.getContent.mockResolvedValueOnce(null);
    const foreignStatus = await http.status(request, orderId);
    const foreignContent = await http.content(request, orderId);
    for (const response of [anonymousStatus, anonymousContent, malformed, foreignStatus, foreignContent]) {
      await expectStatus(response, 404);
      expect(await response.json()).toEqual({ error: "Not found." });
    }
  });

  it("passes the raw webhook and signature without cookie authentication or an Origin", async () => {
    const { getActor, service, http } = setup();
    const raw = '\uFEFF{\n  "message": "é💪" \n}';
    const response = await http.webhook(post(raw, { Host: "localhost:3000", "Paymongo-Signature": "t=123,te=fixture" }));
    await expectStatus(response, 200);
    expect(await response.json()).toEqual({ received: true });
    expect(getActor).not.toHaveBeenCalled();
    expect(service.webhook).toHaveBeenCalledExactlyOnceWith(raw, "t=123,te=fixture");
  });

  it("rejects missing signatures and oversized streamed webhooks before processing", async () => {
    const { service, http } = setup();
    await expectStatus(await http.webhook(post("{}", {})), 400);
    let chunks = 0;
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunks += 1;
        if (chunks > 10) controller.close();
        else controller.enqueue(new Uint8Array(64 * 1024));
      },
      cancel,
    });
    const init = { method: "POST", headers: { "Paymongo-Signature": "fixture" }, body: stream, duplex: "half" };
    await expectStatus(await http.webhook(new Request(origin, init)), 413);
    expect(cancel).toHaveBeenCalledOnce();
    expect(chunks).toBeLessThan(10);
    expect(service.webhook).not.toHaveBeenCalled();
  });

  it("returns a retryable generic 503 for webhook persistence errors", async () => {
    const { service, http } = setup();
    service.webhook.mockRejectedValueOnce(new Error("financial payload and credential"));
    const response = await http.webhook(post("{}", { "Paymongo-Signature": "fixture" }));
    await expectStatus(response, 503);
    expect(await response.text()).not.toContain("financial payload and credential");
  });

  it("maps known service statuses without disclosing messages or error codes", async () => {
    const { service, http } = setup();
    service.createCheckout.mockRejectedValueOnce({ status: 409, code: "PRIVATE_STATE", message: "private provider details" });
    const response = await http.create(post());
    await expectStatus(response, 409);
    expect(await response.json()).toEqual({ error: "Conflict." });
  });

  it("keeps unexpected upstream status errors retryable", async () => {
    const { service, http } = setup();
    service.webhook.mockRejectedValueOnce({ status: 400, message: "unexpected upstream failure" });
    const response = await http.webhook(post("{}", { "Paymongo-Signature": "fixture" }));
    await expectStatus(response, 503);
    expect(await response.text()).not.toContain("unexpected upstream failure");
  });
});
