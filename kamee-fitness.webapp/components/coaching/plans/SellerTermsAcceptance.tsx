"use client";

import { useId, useState } from "react";
import type { PublishedSellerTerms } from "@/lib/coaching/coach-pricing";
import styles from "./PlanPricingPanel.module.css";

export function SellerTermsAcceptance({terms,accepted,pending,accepting=false,disabled=false,updated=false,onAccept}: {
  terms: PublishedSellerTerms;
  accepted: boolean;
  pending: boolean;
  accepting?: boolean;
  disabled?: boolean;
  updated?: boolean;
  onAccept: (accepted: boolean) => Promise<void>;
}) {
  const id = useId();
  const [checked,setChecked] = useState(false);
  return <section className={accepted ? styles.termsAccepted : styles.terms} aria-labelledby={`${id}-heading`}>
    {accepted ? <p id={`${id}-heading`} className={styles.accepted}>Terms accepted</p> : <><h3 id={`${id}-heading`}>{updated ? "Commercial terms updated" : "Before you save"}</h3><p className={styles.muted}>Review and accept the commercial terms to save your price.</p></>}
    <details>
      <summary className={styles.summary}>{accepted ? "View terms" : "Read commercial terms"}</summary>
      <p className={styles.muted}>Version {terms.version}. Review the current published text before accepting.</p>
      <p className={styles.muted}>Your coach onboarding consent does not replace this commercial agreement.</p>
      <div className={styles.termsBody}>{terms.body}</div>
    </details>
    {!accepted && <form onSubmit={event=>{event.preventDefault();if (checked && !pending && !disabled) void onAccept(true);}}>
      <label className={styles.checkbox} htmlFor={`${id}-accept`}>
        <input id={`${id}-accept`} type="checkbox" required checked={checked} disabled={pending || disabled} onChange={event=>setChecked(event.target.checked)} />
        <span>I accept these commercial terms</span>
      </label>
      <button className={styles.primary} type="submit" disabled={!checked || pending || disabled}>{accepting ? "Accepting terms…" : "Accept commercial terms"}</button>
    </form>}
  </section>;
}
