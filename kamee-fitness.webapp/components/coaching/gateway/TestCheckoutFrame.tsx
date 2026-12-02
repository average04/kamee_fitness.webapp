import Link from "next/link";

export const testButtonClass = "min-h-11 rounded-xl bg-leaf-400 px-5 py-3 text-sm font-semibold text-ink-950 transition-colors hover:bg-leaf-300 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-leaf-400 disabled:cursor-wait disabled:opacity-60";
export const testLinkClass = "inline-flex min-h-11 items-center text-sm text-leaf-300 underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-leaf-400";

export function TestCheckoutHeader({ title }: { title: string }) {
  return <header className="mb-8">
    <Link href="/me" className={testLinkClass}>Back to your portal</Link>
    <p className="mt-6 text-xs font-semibold uppercase tracking-[0.16em] text-leaf-300">Private · Test mode</p>
    <h1 className="mt-3 font-display text-3xl font-bold tracking-tight text-mist sm:text-4xl">{title}</h1>
    <p className="mt-4 max-w-xl text-base leading-relaxed text-muted">No real money is charged. This private Test checkout uses PayMongo&apos;s Test environment.</p>
  </header>;
}

export function RetiredTestCheckout() {
  return <main className="relative z-10 mx-auto max-w-2xl px-6 py-10">
    <p role="status" className="rounded-2xl border border-white/10 bg-ink-900 p-6 text-mist">Session changed. Reload this page to continue with a freshly authorized Test checkout.</p>
    <Link href="/me/coaching-checkout" className={testLinkClass}>Reload Test checkout</Link>
  </main>;
}
