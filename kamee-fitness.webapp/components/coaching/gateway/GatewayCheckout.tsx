"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { testOffer, testOrder, testPrice, type TestOffer } from "./public-contracts";
import { useGatewayOwner } from "./useGatewayOwner";
import { navigateToTestCheckout } from "./navigation";
import { RetiredTestCheckout, TestCheckoutHeader, testButtonClass, testLinkClass } from "./TestCheckoutFrame";

export function GatewayCheckout({ ownerId }: { ownerId: string }) {
  const [quote, setQuote] = useState<TestOffer | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [orderId, setOrderId] = useState<string | null>(null);
  const requestId = useRef<string | null>(null);
  const working = useRef(false);
  const clear = useCallback(() => {
    setQuote(null); setError(""); setOrderId(null); setBusy(false); setLoading(false);
    requestId.current = null; working.current = false;
  }, []);
  const { retired, setSurface, capture, live, request, verify } = useGatewayOwner(ownerId, clear);

  useEffect(() => {
    const generation = capture();
    if (generation === null) return;
    void (async () => {
      try {
        const value = await request(generation, "/api/coaching/gateway/offer");
        if (!live(generation)) return;
        const result = testOffer.safeParse(value);
        if (!result.success || result.data.buyerId !== ownerId) throw new Error("Unavailable Test offer");
        setQuote(result.data);
      } catch {
        if (live(generation)) setError("Test checkout unavailable. This account does not have an available Test offer. Reload to check again.");
      } finally {
        if (live(generation)) setLoading(false);
      }
    })();
  }, [capture, live, ownerId, request]);

  async function checkout(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const generation = capture();
    if (!quote || working.current || generation === null) return;
    working.current = true; setBusy(true); setError("");
    try {
      requestId.current ??= crypto.randomUUID();
      const value = await request(generation, "/api/coaching/gateway/checkouts", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedBuyerId: ownerId, listingId: quote.listingId,
          expectedVersionId: quote.versionId, expectedPriceRevisionId: quote.priceRevisionId, requestId: requestId.current }),
      });
      if (!live(generation)) return;
      const result = testOrder.parse(value);
      if (result.listingId !== quote.listingId || result.versionId !== quote.versionId ||
          result.priceRevisionId !== quote.priceRevisionId || result.amountMinor !== quote.amountMinor || result.currency !== quote.currency) {
        throw new Error("Test offer changed");
      }
      setOrderId(result.orderId);
      if (result.state === "pending" && result.checkoutUrl && !result.recoveryRequired && Date.now() < Date.parse(result.expiresAt)) {
        if (!(await verify(generation)) || !live(generation) || Date.now() >= Date.parse(result.expiresAt)) return;
        navigateToTestCheckout(result.checkoutUrl);
      }
    } catch {
      if (live(generation)) setError("Test checkout could not be opened. Retry with this same request, or reload if the Test offer changed.");
    } finally {
      if (live(generation)) { working.current = false; setBusy(false); }
    }
  }

  if (retired) return <RetiredTestCheckout />;
  return <main className="relative z-10 mx-auto max-w-2xl px-6 py-10">
    <section ref={setSurface} aria-busy={loading || busy}>
      <TestCheckoutHeader title="Your Test checkout" />
      <div className="rounded-2xl border border-leaf-500/20 bg-ink-900/80 p-6 sm:p-8">
        {loading && <p role="status" aria-live="polite" className="text-muted">Loading Test offer…</p>}
        {quote && <>
          <h2 className="font-display text-xl font-semibold text-mist">{quote.title}</h2>
          <dl className="mt-6 flex flex-wrap items-baseline justify-between gap-3 border-y border-white/10 py-5">
            <dt className="text-sm text-muted">Test amount</dt><dd className="font-display text-3xl font-semibold text-leaf-300">{testPrice(quote.amountMinor)}</dd>
          </dl>
          <p id="test-checkout-help" className="mt-5 text-sm leading-relaxed text-muted">You&apos;ll enter Test payment details on PayMongo. Use Test details only. Test payments do not enroll you in the mobile app.</p>
          <form onSubmit={checkout} className="mt-6" aria-describedby="test-checkout-help">
            <button type="submit" className={testButtonClass} disabled={busy}>{busy ? "Opening Test checkout…" : "Continue to Test checkout"}</button>
          </form>
        </>}
        {error && <p role="alert" className="mt-5 text-sm leading-relaxed text-mist">{error}</p>}
        {orderId && <p className="mt-5"><Link className={testLinkClass} href={`/me/coaching-checkout/${orderId}`}>View your Test order status</Link></p>}
      </div>
    </section>
  </main>;
}
