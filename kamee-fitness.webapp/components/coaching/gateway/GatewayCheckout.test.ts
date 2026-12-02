import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayCheckout } from "./GatewayCheckout";
import { GatewayOrderView } from "./GatewayOrderView";
import { broadcastAuthBoundary } from "@/lib/auth-boundary";

const buyer = "aaaa1111-1111-4111-8111-111111111111";
const otherBuyer = "bbbb2222-2222-4222-8222-222222222222";
const offer = {
  buyerId: buyer, listingId: "10000000-0000-4000-8000-000000000001",
  versionId: "10000000-0000-4000-8000-000000000003",
  priceRevisionId: "10000000-0000-4000-8000-000000000004",
  title: "Strength Test plan", amountMinor: "20000", currency: "PHP",
};
const order = {
  orderId: "cccc3333-3333-4333-8333-333333333333", listingId: offer.listingId,
  versionId: offer.versionId, priceRevisionId: offer.priceRevisionId,
  amountMinor: "20000", currency: "PHP", state: "pending",
  checkoutUrl: "https://checkout.paymongo.com/test/checkouts/test123", expiresAt: "2099-12-02T12:00:00Z",
};
const backend = vi.hoisted(() => ({
  getUser: vi.fn(), fetch: vi.fn(), navigate: vi.fn(),
  authChanged: null as ((event: string, session: { user: { id: string } } | null) => void) | null,
}));
vi.mock("@/lib/supabase/browser", () => ({
  createBrowserSupabase: () => ({ auth: {
    getUser: backend.getUser,
    onAuthStateChange: (listener: NonNullable<typeof backend.authChanged>) => {
      backend.authChanged = listener;
      return { data: { subscription: { unsubscribe() {} } } };
    },
  } }),
}));
vi.mock("./navigation", () => ({ navigateToTestCheckout: backend.navigate }));

let root: Root | undefined;
let dom: JSDOM | undefined;

beforeEach(() => {
  backend.getUser.mockReset().mockResolvedValue({ data: { user: { id: buyer } }, error: null });
  backend.fetch.mockReset();
  backend.navigate.mockReset();
  backend.authChanged = null;
});
afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = undefined;
  dom?.window.close(); dom = undefined;
  vi.unstubAllGlobals();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(accept => { resolve = accept; });
  return { promise, resolve };
}
function response(value: unknown, status = 200) { return Response.json(value, { status }); }
function button(text: string) {
  const value = [...document.querySelectorAll("button")].find(item => item.textContent?.includes(text));
  expect(value, text).toBeDefined();
  return value!;
}
async function mount(kind: "checkout" | "order" = "checkout") {
  dom = new JSDOM('<div id="root"></div>', { url: `https://kamee.fit/me/coaching-checkout/${order.orderId}?result=success&paid=true` });
  vi.stubGlobal("window", dom.window); vi.stubGlobal("document", dom.window.document);
  vi.stubGlobal("self", dom.window);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); vi.stubGlobal("fetch", backend.fetch);
  root = (await import("react-dom/client")).createRoot(document.getElementById("root")!);
  await act(async () => root!.render(kind === "checkout"
    ? createElement(GatewayCheckout, { ownerId: buyer })
    : createElement(GatewayOrderView, { ownerId: buyer, orderId: order.orderId })));
}
async function click(text: string) { await act(async () => button(text).click()); }

describe("private Test checkout", () => {
  it("keeps a visible accessible loading state until the allowed quote arrives", async () => {
    const pending = deferred<Response>(); backend.fetch.mockReturnValueOnce(pending.promise);
    await mount();
    expect(document.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(document.body.textContent).toContain("Loading Test offer");
    expect(document.querySelector("button")).toBeNull();
    await act(async () => pending.resolve(response(offer)));
    expect(document.body.textContent).toContain(offer.title);
    expect(document.body.textContent).toContain("200.00");
    expect(button("Continue to Test checkout").disabled).toBe(false);
    expect(document.body.textContent).toContain("No real money");
  });

  it("posts one request bound to the exact quote and locks repeated keyboard submissions", async () => {
    const pending = deferred<Response>();
    backend.fetch.mockResolvedValueOnce(response(offer)).mockReturnValueOnce(pending.promise);
    await mount();
    const form = document.querySelector("form")!;
    await act(async () => {
      form.dispatchEvent(new dom!.window.Event("submit", { bubbles: true, cancelable: true }));
      form.dispatchEvent(new dom!.window.Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(backend.fetch).toHaveBeenCalledTimes(2);
    expect(button("Opening Test checkout").disabled).toBe(true);
    const [url, init] = backend.fetch.mock.calls[1];
    expect(url).toBe("/api/coaching/gateway/checkouts");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({
      expectedBuyerId: buyer, listingId: offer.listingId, expectedVersionId: offer.versionId,
      expectedPriceRevisionId: offer.priceRevisionId, requestId: expect.stringMatching(/^[a-f\d-]{36}$/),
    });
    await act(async () => pending.resolve(response(order)));
    expect(backend.navigate).toHaveBeenCalledExactlyOnceWith(order.checkoutUrl);
  });

  it.each(["https://checkout.paymongo.com.attacker.example/steal", "http://checkout.paymongo.com/test", "https://user@checkout.paymongo.com/test"])("refuses unsafe checkout destinations %s", async url => {
    backend.fetch.mockResolvedValueOnce(response(offer)).mockResolvedValueOnce(response({ ...order, checkoutUrl: url }));
    await mount(); await click("Continue to Test checkout");
    expect(backend.navigate).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Test checkout");
  });

  it("reuses the request ID after an uncertain checkout response", async () => {
    backend.fetch.mockResolvedValueOnce(response(offer)).mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce(response(order));
    await mount(); await click("Continue to Test checkout"); await click("Continue to Test checkout");
    const first = JSON.parse(backend.fetch.mock.calls[1][1].body);
    const retry = JSON.parse(backend.fetch.mock.calls[2][1].body);
    expect(retry.requestId).toBe(first.requestId);
  });

  it("refuses a valid checkout URL attached to a different quote", async () => {
    backend.fetch.mockResolvedValueOnce(response(offer)).mockResolvedValueOnce(response({ ...order, amountMinor: "30000" }));
    await mount(); await click("Continue to Test checkout");
    expect(backend.navigate).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Test checkout");
    expect(document.querySelector(`a[href="/me/coaching-checkout/${order.orderId}"]`)).toBeNull();
  });

  it("rechecks identity after the checkout response before exposing its order or URL", async () => {
    backend.fetch.mockResolvedValueOnce(response(offer)).mockResolvedValueOnce(response(order));
    await mount();
    backend.getUser.mockResolvedValueOnce({ data: { user: { id: buyer } }, error: null })
      .mockResolvedValueOnce({ data: { user: { id: otherBuyer } }, error: null });
    await click("Continue to Test checkout");
    expect(backend.navigate).not.toHaveBeenCalled();
    expect(document.querySelector(`a[href="/me/coaching-checkout/${order.orderId}"]`)).toBeNull();
    expect(document.body.textContent).not.toContain(offer.title);
    expect(document.body.textContent).toContain("Session changed");
  });

  it("never renders an offer belonging to another signed-in buyer", async () => {
    backend.fetch.mockResolvedValueOnce(response({ ...offer, buyerId: otherBuyer }));
    await mount();
    expect(document.body.textContent).not.toContain(offer.title);
    expect(document.body.textContent).toContain("Test checkout unavailable");
  });

  it("retires a pending offer when Auth switches account", async () => {
    const pending = deferred<Response>(); backend.fetch.mockReturnValueOnce(pending.promise);
    await mount();
    await act(async () => backend.authChanged?.("SIGNED_IN", { user: { id: otherBuyer } }));
    await act(async () => pending.resolve(response(offer)));
    expect(document.body.textContent).not.toContain(offer.title);
    expect(document.querySelector("form")).toBeNull();
    expect(document.body.textContent).toContain("Session changed");
  });

  it("checks verified identity again before a mutation even without an Auth event", async () => {
    backend.fetch.mockResolvedValueOnce(response(offer)); await mount();
    backend.getUser.mockResolvedValue({ data: { user: { id: otherBuyer } }, error: null });
    await click("Continue to Test checkout");
    expect(backend.fetch).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).not.toContain(offer.title);
    expect(backend.navigate).not.toHaveBeenCalled();
  });

  it("ignores a checkout body completed after synchronous sign-out retirement", async () => {
    const body = deferred<unknown>();
    backend.fetch.mockResolvedValueOnce(response(offer)).mockResolvedValueOnce({ ok: true, json: () => body.promise });
    await mount(); await click("Continue to Test checkout");
    await act(async () => broadcastAuthBoundary());
    await act(async () => body.resolve(order));
    expect(backend.navigate).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain(offer.title);
    expect(document.querySelector("form")).toBeNull();
  });

  it("offers a safe unavailable state when there is no admission", async () => {
    backend.fetch.mockResolvedValueOnce(response({ error: "Not found." }, 404)); await mount();
    expect(document.body.textContent).toContain("Test checkout unavailable");
    expect(document.querySelector("form")).toBeNull();
    expect(document.body.textContent).not.toContain("Not found.");
  });
});

describe("private Test order status", () => {
  it("ignores success and paid URL hints until the server verifies payment", async () => {
    backend.fetch.mockResolvedValueOnce(response(order)).mockResolvedValueOnce(response({ ...order, state: "paid", checkoutUrl: null }));
    await mount("order");
    expect(document.body.textContent).toContain("Test payment pending");
    expect(document.body.textContent).not.toContain("Test payment confirmed");
    await click("Check Test payment status");
    expect(backend.fetch.mock.calls[1][0]).toBe(`/api/coaching/gateway/orders/${order.orderId}/reconcile`);
    expect(JSON.parse(backend.fetch.mock.calls[1][1].body)).toEqual({ expectedBuyerId: buyer });
    expect(document.body.textContent).toContain("Test payment confirmed");
    expect(backend.navigate).not.toHaveBeenCalled();
  });

  it("clears order status and ignores reconciliation after an account switch", async () => {
    const pending = deferred<Response>();
    backend.fetch.mockResolvedValueOnce(response(order)).mockReturnValueOnce(pending.promise);
    await mount("order"); await click("Check Test payment status");
    await act(async () => backend.authChanged?.("SIGNED_OUT", null));
    await act(async () => pending.resolve(response({ ...order, state: "paid", checkoutUrl: null })));
    expect(document.body.textContent).not.toContain("Test payment pending");
    expect(document.body.textContent).not.toContain("Test payment confirmed");
    expect(document.body.textContent).not.toContain(order.orderId);
    expect(document.querySelector("form")).toBeNull();
  });

  it("does not render a foreign order or privileged server fields", async () => {
    backend.fetch.mockResolvedValueOnce(response({ ...order, buyerId: otherBuyer, providerBinding: "private" }));
    await mount("order");
    expect(document.body.textContent).toContain("Test order unavailable");
    expect(document.body.textContent).not.toContain(order.orderId);
  });

  it("refuses an order response for a different order reference", async () => {
    backend.fetch.mockResolvedValueOnce(response({ ...order, orderId: otherBuyer, state: "paid", checkoutUrl: null }));
    await mount("order");
    expect(document.body.textContent).toContain("Test order unavailable");
    expect(document.body.textContent).not.toContain("Test payment confirmed");
  });
});
