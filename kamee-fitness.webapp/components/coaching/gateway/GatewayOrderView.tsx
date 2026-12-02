"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { testOrder, testPrice, type TestOrder } from "./public-contracts";
import { useGatewayOwner } from "./useGatewayOwner";
import { RetiredTestCheckout, TestCheckoutHeader, testButtonClass, testLinkClass } from "./TestCheckoutFrame";

const states: Record<TestOrder["state"], { title: string; detail: string }> = {
  reserved: { title: "Test checkout reserved", detail: "The Test checkout is being prepared. Check again before retrying." },
  pending: { title: "Test payment pending", detail: "The server has not confirmed a successful Test payment yet." },
  paid: { title: "Test payment confirmed", detail: "The server verified this Test payment. No real money was charged." },
  expired: { title: "Test checkout expired", detail: "This Test checkout is closed. Return to Test checkout to check the current offer." },
  failed: { title: "Test payment failed", detail: "This Test payment was not completed. Check its status before trying again." },
  refunded: { title: "Test payment refunded", detail: "This Test payment was refunded and its Test access is suspended." },
  disputed: { title: "Test payment disputed", detail: "This Test payment is under review and its Test access is suspended." },
  review: { title: "Test payment under review", detail: "This Test order needs review. Its Test checkout cannot be reopened here." },
};

export function GatewayOrderView({ ownerId, orderId }: { ownerId: string; orderId: string }) {
  const [order, setOrder] = useState<TestOrder | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const working = useRef(false);
  const clear = useCallback(() => {
    setOrder(null); setError(""); setBusy(false); setLoading(false); working.current = false;
  }, []);
  const { retired, setSurface, capture, live, request } = useGatewayOwner(ownerId, clear);
  const path = `/api/coaching/gateway/orders/${orderId}`;

  useEffect(() => {
    const generation = capture();
    if (generation === null) return;
    void (async () => {
      try {
        const value = await request(generation, path);
        if (!live(generation)) return;
        const result = testOrder.parse(value);
        if (result.orderId !== orderId) throw new Error("Unavailable Test order");
        setOrder(result);
      } catch {
        if (live(generation)) setError("Test order unavailable. Reload with the account that created this Test checkout.");
      } finally {
        if (live(generation)) setLoading(false);
      }
    })();
  }, [capture, live, orderId, path, request]);

  async function reconcile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const generation = capture();
    if (!order || working.current || generation === null) return;
    working.current = true; setBusy(true); setError("");
    try {
      const value = await request(generation, `${path}/reconcile`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ expectedBuyerId: ownerId }),
      });
      if (!live(generation)) return;
      const result = testOrder.parse(value);
      if (result.orderId !== orderId || result.listingId !== order.listingId || result.versionId !== order.versionId ||
          result.priceRevisionId !== order.priceRevisionId || result.amountMinor !== order.amountMinor || result.currency !== order.currency) {
        throw new Error("Unavailable Test order");
      }
      setOrder(result);
    } catch {
      if (live(generation)) setError("The Test payment status could not be checked. Try again shortly.");
    } finally {
      if (live(generation)) { working.current = false; setBusy(false); }
    }
  }

  if (retired) return <RetiredTestCheckout />;
  const state = order ? states[order.state] : null;
  return <main className="relative z-10 mx-auto max-w-2xl px-6 py-10">
    <section ref={setSurface} aria-busy={loading || busy}>
      <TestCheckoutHeader title="Your Test order" />
      <div className="rounded-2xl border border-leaf-500/20 bg-ink-900/80 p-6 sm:p-8">
        {loading && <p role="status" className="text-muted">Loading Test order…</p>}
        {order && state && <>
          <div role="status" aria-live="polite">
            <h2 className="font-display text-xl font-semibold text-leaf-300">{state.title}</h2>
            <p className="mt-3 text-sm leading-relaxed text-muted">{state.detail}</p>
          </div>
          <dl className="mt-6 space-y-4 border-y border-white/10 py-5 text-sm">
            <div className="flex flex-wrap justify-between gap-2"><dt className="text-muted">Test amount</dt><dd className="font-semibold text-mist">{testPrice(order.amountMinor)}</dd></div>
            <div><dt className="text-muted">Test order reference</dt><dd className="mt-1 break-all text-mist">{order.orderId}</dd></div>
          </dl>
          <form onSubmit={reconcile} className="mt-6">
            <button type="submit" className={testButtonClass} disabled={busy}>{busy ? "Checking Test payment…" : "Check Test payment status"}</button>
          </form>
        </>}
        {error && <p role="alert" className="mt-5 text-sm leading-relaxed text-mist">{error}</p>}
        <Link href="/me/coaching-checkout" className={`${testLinkClass} mt-5`}>Back to Test checkout</Link>
      </div>
    </section>
  </main>;
}
