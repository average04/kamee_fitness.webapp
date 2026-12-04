"use client";

import { useId, useRef, useState, useTransition } from "react";
import type { ReadinessSummary } from "@/lib/coaching/commerce";
import { coachPricingError, formatReferenceMoney, hasCurrentSellerAcceptance, publishedTermsMatch, type CoachPricingActions, type CoachPricingResult } from "@/lib/coaching/coach-pricing";
import { SellerTermsAcceptance } from "./SellerTermsAcceptance";
import { formatWebPriceAmount, parseWebPriceAmount, WEB_PRICE_AMOUNT_HELP } from "@/lib/coaching/web-pricing";
import styles from "./PlanPricingPanel.module.css";

const stateLabels: Record<ReadinessSummary["state"],string> = {
  unconfigured:"Not configured",pending_review:"Store review pending",active:"Verified offer recorded",change_pending:"Price change pending",failed:"Setup failed",unavailable:"Product unavailable",
};
const reasonLabels: Record<NonNullable<ReadinessSummary["reason"]>,string> = {
  not_configured:"Store product setup is needed.",setup_pending:"Store setup is pending.",setup_failed:"Store setup needs attention.",product_unavailable:"New purchases are blocked for this product.",version_changed:"The current content version needs a matching verified offer before new purchases.",terms_required:"Current commercial terms need acceptance.",option_disabled:"The requested reference price is currently disabled.",
};
function StoreStatus({row}: {row:ReadinessSummary}) {
  return <article className={styles.store}>
    <h4>{row.platform === "ios" ? "Apple" : "Google"} · {row.environment === "PRODUCTION" ? "Production" : "Sandbox (test only)"}</h4>
    <p className={styles.status}>{stateLabels[row.state]}</p>
    {row.effective ? <>
      <p>Effective reference <strong>{formatReferenceMoney(row.effective.referenceMoney)}</strong></p>
      <p className={styles.muted}>Content version {row.effectiveVersionNo ?? "unknown"}{row.matchesCurrentVersion ? " · Matches current version" : " · Previous version"}</p>
      {!row.matchesCurrentVersion && <p className={styles.notice}>The current content version needs a matching verified offer before new purchases.</p>}
    </> : <p className={styles.muted}>No effective offer recorded.</p>}
    {row.reason && <p className={styles.muted}>{reasonLabels[row.reason]}</p>}
    {row.setupOutcome === "failed" && row.effective && <p className={styles.notice}>New-price setup failed. The previous effective offer remains recorded; its availability is shown above.</p>}
    {(row.setupOutcome === "change_pending" || row.setupOutcome === "pending_review") && <p className={styles.muted}>Latest setup: {row.setupOutcome === "change_pending" ? "price change pending" : "store review pending"}.</p>}
  </article>;
}
/** Actions and initial values are injectable so local fixtures exercise the same UI without accounts. */
export function PlanPricingPanel({listingId,initial,actions}: {listingId:string;initial:CoachPricingResult;actions:CoachPricingActions}) {
  const id=useId();
  const [result,setResult]=useState(initial);
  const initialAmount=(value:CoachPricingResult)=>{
    try { return formatWebPriceAmount(value.data?.workspace.pricing.requested?.referenceMoney.minor); } catch { return ""; }
  };
  const [amount,setAmount]=useState(()=>initialAmount(initial));
  const [amountTouched,setAmountTouched]=useState(false);
  const [notice,setNotice]=useState("");
  const [pendingAction,setPendingAction]=useState<"save"|"accept"|"refresh"|null>(null);
  const [mutationAction,setMutationAction]=useState<"save"|"accept"|null>(null);
  const draftEdited=useRef(false);
  const inFlight=useRef(false);
  const [pending,startTransition]=useTransition();
  const data=result.data;
  const workspace=data?.workspace;
  const accepted=workspace ? hasCurrentSellerAcceptance(workspace) : false;
  const termsReady=data ? publishedTermsMatch(data) && !data.termsError : false;
  let amountMinor: string | null = null;
  let amountError: string | null = null;
  try { amountMinor=parseWebPriceAmount(amount); } catch (error) {
    amountError=error instanceof Error ? error.message : WEB_PRICE_AMOUNT_HELP;
  }
  const showAmountError=amountTouched && amountError !== null;
  const blockedByError=result.error?.code === "unauthorized" || result.error?.code === "unavailable";
  const priceConfirmationPending=mutationAction === "save" && blockedByError;
  const savedMinor=workspace?.pricing.requested?.referenceMoney.minor ?? null;
  const dirty=amountMinor !== savedMinor;
  const hasWebPrice=Boolean(workspace && workspace.pricing.revision !== "0" && workspace.pricing.requested);
  const priceTermsCurrent=workspace?.pricing.requested?.acceptedTermsVersion === workspace?.terms?.version;
  const needsPriceSave=dirty || !hasWebPrice || !priceTermsCurrent;
  const retired=workspace?.listingStatus === "retired";
  const canSave=Boolean(workspace?.listingId === listingId && workspace.canRequestPrice && amountMinor !== null && needsPriceSave && accepted && termsReady && !retired && !blockedByError);
  const needsRefresh=Boolean(result.error || !workspace || !termsReady);
  const pendingLabel=pendingAction === "save" ? "Saving price…" : pendingAction === "accept" ? "Accepting terms…" : "Refreshing pricing…";
  function run(kind:"save"|"accept"|"refresh",operation:()=>Promise<CoachPricingResult>,success:string) {
    if (inFlight.current) return;
    inFlight.current=true;
    setPendingAction(kind);
    setNotice("");
    startTransition(async()=>{
      try {
        const next=await operation();
        setMutationAction(next.error?.code !== "unauthorized" && next.mutationApplied && kind !== "refresh" ? kind : null);
        if (next.error?.code === "unauthorized") {
          setResult({error:next.error});
          setAmount("");
          draftEdited.current=false;
        } else {
          setResult(previous=>({...next,data:next.data ?? previous.data}));
          if (kind === "refresh" && !draftEdited.current && !next.error && next.data) setAmount(initialAmount(next));
          if (kind === "save" && next.mutationApplied && !next.error && next.data?.workspace.pricing.requested?.referenceMoney.minor === amountMinor) draftEdited.current=false;
          if (next.mutationApplied && kind !== "refresh") setNotice(next.error ? "Your change was recorded, but refreshed pricing is unavailable. Retry pricing to check its status." : success);
        }
      } catch {setMutationAction(null);setResult(previous=>({data:previous.data,error:coachPricingError("unavailable")}));}
      finally {inFlight.current=false;setPendingAction(null);}
    });
  }
  return <section className={styles.panel} aria-labelledby={`${id}-heading`} aria-busy={pending}>
    <div className={styles.heading}>
      <div><h2 id={`${id}-heading`}>Pricing</h2><p className={styles.muted}>Set what clients pay for this plan.</p></div>
    </div>
    {workspace && <>
      <div className={styles.editor}>
      <form id={`${id}-form`} className={styles.priceForm} onSubmit={event=>{event.preventDefault();setAmountTouched(true);if (!pending && canSave && amountMinor !== null) run("save",()=>actions.save({listingId,amountMinor,expectedRevision:workspace.pricing.revision}),"Web price saved.");}}>
        <label htmlFor={`${id}-price`}>Plan price (PHP)</label>
        <div className={styles.priceInput}>
          <span aria-hidden="true">₱</span>
          <input id={`${id}-price`} name="amount" type="text" inputMode="decimal" autoComplete="off"
            aria-describedby={`${id}-amount-help${showAmountError ? ` ${id}-amount-error` : ""}`} aria-invalid={showAmountError}
            value={amount} required disabled={pending || retired}
            onChange={event=>{draftEdited.current=true;setAmount(event.target.value);setNotice("");}} onBlur={()=>setAmountTouched(true)} />
        </div>
        <p id={`${id}-amount-help`} className={styles.muted}>PHP 1–100,000. Up to two decimal places.</p>
        {showAmountError && <p id={`${id}-amount-error`} role="alert" className={styles.fieldError}>{amountError}</p>}
        <p className={styles.priceState}>{!hasWebPrice ? priceConfirmationPending ? "Price confirmation pending" : "No price saved yet." : !needsPriceSave && !blockedByError ? <span className={styles.accepted}>Saved</span> : <>{priceConfirmationPending ? "Last confirmed price: " : "Current price: "}{formatReferenceMoney(workspace.pricing.requested!.referenceMoney)}{!priceConfirmationPending && (dirty ? " · Unsaved changes" : !priceTermsCurrent ? " · Confirm this price under the updated terms" : "")}</>}</p>
      </form>
      {result.error && <p role="alert" className={styles.error}>{result.error.message}</p>}
      {retired && <p className={styles.notice}>This listing is retired. Its pricing is read-only.</p>}
      {termsReady && data?.terms ? <SellerTermsAcceptance key={`${data.terms.version}:${data.terms.contentHash}`} terms={data.terms} accepted={accepted} pending={pending} accepting={pendingAction === "accept"} disabled={retired || blockedByError} updated={Boolean(workspace.acceptance && !accepted)} onAccept={async checked=>run("accept",()=>actions.accept(listingId,{version:data.terms!.version,contentHash:data.terms!.contentHash},checked),"Commercial terms acceptance recorded.")}/> : <section className={styles.terms}><h3>Commercial terms</h3><p className={styles.notice}>{data?.termsError ? "Commercial terms could not be loaded or changed during loading. Retry pricing to review the current text." : "Commercial terms are not available yet. Pricing is being prepared."}</p></section>}
      {accepted && !workspace.canRequestPrice && !retired && !blockedByError && <p className={styles.notice}>Web pricing is not available for this listing yet.</p>}
      <div className={styles.actions}>
        {(accepted || !termsReady || retired) && <button form={`${id}-form`} type="submit" className={styles.primary} disabled={!canSave || pending}>{pendingAction === "save" ? "Saving price…" : "Save price"}</button>}
        {needsRefresh && <button className={styles.secondary} type="button" disabled={pending} onClick={()=>run("refresh",()=>actions.refresh(listingId),"")}>{pendingAction === "refresh" ? "Refreshing pricing…" : "Retry pricing"}</button>}
      </div>
      {(pending || notice) && <p role="status" aria-live="polite" className={styles.feedback}>{pending ? pendingLabel : notice}</p>}
      </div>
      {!workspace.salesEnabled && <p className={styles.gate}>Checkout is not open to clients yet.</p>}
      <details className={styles.platformSection}>
        <summary className={styles.summary}>App-store offer details</summary>
        <p className={styles.muted}>Apple and Google offers are separate from the web checkout price. Changing a web price does not update or enable an app-store offer.</p>
        <div className={styles.stores}>{workspace.platforms.filter(row=>row.environment === "PRODUCTION").map(row=><StoreStatus key={row.platform} row={row}/>)}</div>
        <details className={styles.sandbox}><summary className={styles.summary}>Sandbox test details</summary><p className={styles.muted}>Test environment only. Sandbox status does not establish launch readiness.</p><div className={styles.stores}>{workspace.platforms.filter(row=>row.environment === "SANDBOX").map(row=><StoreStatus key={row.platform} row={row}/>)}</div></details>
      </details>
      <details className={styles.platformSection}><summary className={styles.summary}>Fees and payouts</summary><p className={styles.muted}>Price changes apply to new web checkouts. Existing orders keep their original price.</p><p className={styles.disclosure}>Coaches receive 80% of actual net proceeds after store fees; Kamee receives 20%. Payouts are reviewed monthly and depend on settlement, refunds and adjustments. Your selected reference price is not a payable earnings estimate.</p></details>
    </>}
    {!workspace && <>{result.error && <p role="alert" className={styles.error}>{result.error.message}</p>}<button className={styles.secondary} type="button" disabled={pending} onClick={()=>run("refresh",()=>actions.refresh(listingId),"")}>{pendingAction === "refresh" ? "Refreshing pricing…" : "Retry pricing"}</button></>}
  </section>;
}
