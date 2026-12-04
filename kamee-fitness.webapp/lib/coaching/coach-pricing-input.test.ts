import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlanPricingPanel } from "@/components/coaching/plans/PlanPricingPanel";
import { coachPricingError, type CoachPricingActions, type CoachPricingResult } from "./coach-pricing";
import { coachListingId, coachPricingFixture, publishedCoachTerms } from "./coach-pricing-fixtures";

let dom: JSDOM | undefined;
let root: Root | undefined;
const save = vi.fn<CoachPricingActions["save"]>();
const refresh = vi.fn<CoachPricingActions["refresh"]>();
const accept = vi.fn<CoachPricingActions["accept"]>();

function pricing(minor = "20000", revision = "9007199254740993"): CoachPricingResult {
  const workspace = coachPricingFixture(false);
  workspace.canRequestPrice = true;
  workspace.acceptance = { ...workspace.terms!, acceptedAt: "2026-12-03T00:00:00Z" };
  workspace.pricing = { ...workspace.pricing, revision, requested: {
    id: coachListingId, optionId: workspace.options[0].id, referenceMoney: { currency: "PHP", exponent: 2, minor },
    acceptedTermsVersion: publishedCoachTerms.version, requestedAt: "2026-12-03T00:00:00Z",
  } };
  return { data: { workspace, terms: publishedCoachTerms, termsError: false } };
}

beforeEach(() => {
  vi.clearAllMocks();
  save.mockResolvedValue({ ...pricing("49999", "9007199254740994"), mutationApplied: true });
  refresh.mockResolvedValue(pricing("30000", "9007199254740994"));
  accept.mockResolvedValue(pricing());
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = undefined;
  dom?.window.close();
  dom = undefined;
  vi.unstubAllGlobals();
});

async function mount(initial = pricing()) {
  dom = new JSDOM('<div id="root"></div>', { url: "https://kamee.fit/coaching/plans" });
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.window.document);
  vi.stubGlobal("navigator", dom.window.navigator);
  vi.stubGlobal("FormData", dom.window.FormData);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = (await import("react-dom/client")).createRoot(document.getElementById("root")!);
  await act(async () => root!.render(createElement(PlanPricingPanel, {
    listingId: coachListingId, initial, actions: { save, refresh, accept },
  })));
}

function amountInput() {
  const input = document.querySelector<HTMLInputElement>('input[name="amount"]');
  expect(input, "custom amount input must be rendered").not.toBeNull();
  return input!;
}

function button(text: string) {
  const value = [...document.querySelectorAll<HTMLButtonElement>("button")].find(element => element.textContent === text);
  expect(value).toBeDefined();
  return value!;
}

async function typeAmount(value: string) {
  const input = amountInput();
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom!.window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new dom!.window.Event("input", { bubbles: true }));
    input.dispatchEvent(new dom!.window.Event("change", { bubbles: true }));
    input.dispatchEvent(new dom!.window.FocusEvent("focusout", { bubbles: true }));
  });
}

async function submit() {
  await act(async () => amountInput().form!.dispatchEvent(new dom!.window.Event("submit", { bubbles: true, cancelable: true })));
}

describe("custom coach price input", () => {
  it("submits exact centavos even when every legacy catalogue choice is disabled", async () => {
    await mount();
    expect(document.querySelector(`label[for="${amountInput().id}"]`)?.textContent).toBe("Plan price (PHP)");
    expect(amountInput().inputMode).toBe("decimal");
    await typeAmount("499.99");
    expect(button("Save price").disabled).toBe(false);
    await submit();
    expect(save).toHaveBeenCalledExactlyOnceWith({ listingId: coachListingId, amountMinor: "49999", expectedRevision: "9007199254740993" });
    expect(accept).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Web price saved");
  });

  it("links a fractional-cent error to the input and never submits it", async () => {
    await mount();await typeAmount("499.999");
    expect(amountInput().value).toBe("499.999");
    expect(amountInput().getAttribute("aria-invalid")).toBe("true");
    const error = [...document.querySelectorAll<HTMLElement>('[role="alert"]')].find(element => element.id);
    expect(error?.textContent).toContain("two decimal places");
    expect(amountInput().getAttribute("aria-describedby")).toContain(error!.id);
    expect(button("Save price").disabled).toBe(true);
    await submit();expect(save).not.toHaveBeenCalled();
  });

  it("does not let a browser length limit truncate extra centavos into a valid maximum price", async () => {
    await mount();
    const pasted = "100000.001";
    // JSDOM does not enforce native input limits. Apply that browser rule so
    // an invalid paste cannot silently become a valid, saved monetary value.
    const browserValue = amountInput().maxLength < 0 ? pasted : pasted.slice(0, amountInput().maxLength);
    await typeAmount(browserValue);
    expect(amountInput().value).toBe(pasted);
    expect(amountInput().getAttribute("aria-invalid")).toBe("true");
    await submit();expect(save).not.toHaveBeenCalled();
  });

  it("preserves the edited amount through a pricing-only refresh and uses the refreshed revision", async () => {
    await mount({ ...pricing(), error: coachPricingError("unavailable") });await typeAmount("499.99");
    await act(async () => button("Retry pricing").click());
    expect(amountInput().value).toBe("499.99");
    expect(document.body.textContent).toContain("PHP 300");
    await submit();
    expect(save).toHaveBeenCalledExactlyOnceWith({ listingId: coachListingId, amountMinor: "49999", expectedRevision: "9007199254740994" });
  });

  it("keeps a conflicting edit visible without automatically overwriting newer pricing", async () => {
    save.mockResolvedValue({ ...pricing("79999", "9007199254740994"), error: coachPricingError("conflict") });
    await mount();await typeAmount("499.99");await submit();
    expect(amountInput().value).toBe("499.99");
    expect(document.body.textContent).toContain("PHP 799.99");
    expect(document.body.textContent).toContain("Pricing changed");
    expect(save).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).not.toContain("Web price saved");
  });

  it("retains the amount when terms rotate but requires a new explicit acceptance", async () => {
    const result = pricing();
    const terms = { ...publishedCoachTerms, version: "seller-v2", contentHash: "b".repeat(64), body: "Updated published terms." };
    result.data!.terms = terms;
    result.data!.workspace.terms = { version: terms.version, contentHash: terms.contentHash };
    result.error = coachPricingError("terms_outdated");
    save.mockResolvedValue(result);
    await mount();await typeAmount("499.99");await submit();
    expect(amountInput().value).toBe("499.99");
    expect([...document.querySelectorAll("button")].some(element => element.textContent === "Save price")).toBe(false);
    expect(document.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(false);
    expect(accept).not.toHaveBeenCalled();
  });

  it("reports a recorded mutation with failed refresh without showing a stale success", async () => {
    save.mockResolvedValue({ error: coachPricingError("unavailable"), mutationApplied: true });
    await mount();await typeAmount("499.99");await submit();
    expect(amountInput().value).toBe("499.99");
    expect(document.body.textContent).toContain("recorded, but refreshed pricing is unavailable");
    expect(document.body.textContent).not.toContain("Web price saved");
    expect(button("Save price").disabled).toBe(true);
  });

  it("removes the previous workspace after authorization is lost", async () => {
    save.mockResolvedValue({ error: coachPricingError("unauthorized") });
    await mount();await typeAmount("499.99");await submit();
    expect(document.querySelector('input[name="amount"]')).toBeNull();
    expect(document.body.textContent).toContain("approved coach account");
  });

  it("shows the terms requirement beside the first price and accepts it separately before exposing Save", async () => {
    const initial = pricing();
    initial.data!.workspace.pricing.requested = null;
    initial.data!.workspace.acceptance = null;
    initial.data!.workspace.canRequestPrice = false;
    const accepted = pricing();accepted.data!.workspace.pricing.requested = null;
    accept.mockResolvedValue({ ...accepted, mutationApplied: true });
    await mount(initial);await typeAmount("499.99");
    expect([...document.querySelectorAll("button")].some(element => element.textContent === "Save price")).toBe(false);
    expect([...document.querySelectorAll("button")].some(element => element.textContent === "Retry pricing")).toBe(false);
    const checkbox = document.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox.checked).toBe(false);
    expect(checkbox.form?.contains(amountInput())).toBe(false);
    const stores = [...document.querySelectorAll("summary")].find(element => element.textContent === "App-store offer details")!;
    expect(checkbox.compareDocumentPosition(stores) & dom!.window.Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await act(async () => checkbox.click());
    await act(async () => checkbox.form!.dispatchEvent(new dom!.window.Event("submit", { bubbles: true, cancelable: true })));
    expect(accept).toHaveBeenCalledExactlyOnceWith(coachListingId, {version:publishedCoachTerms.version,contentHash:publishedCoachTerms.contentHash}, true);
    expect(save).not.toHaveBeenCalled();
    expect(amountInput().value).toBe("499.99");
    expect(button("Save price").disabled).toBe(false);
  });

  it("distinguishes a saved price from an unsaved edit without a duplicate overview or healthy retry", async () => {
    await mount();
    expect(button("Save price").disabled).toBe(true);
    expect(document.body.textContent).toContain("Saved");
    expect(document.body.textContent).not.toContain("Current listing content");
    expect([...document.querySelectorAll("button")].some(element => element.textContent === "Retry pricing")).toBe(false);
    await typeAmount("200.0");expect(button("Save price").disabled).toBe(true);
    await typeAmount("499.99");
    expect(button("Save price").disabled).toBe(false);
    expect(document.body.textContent).toContain("Unsaved changes");
    expect(document.body.textContent).toContain("Current price: PHP 200");
    await submit();
    expect(button("Save price").disabled).toBe(true);
    expect(document.body.textContent).not.toContain("Unsaved changes");
  });

  it("refreshes a pristine field after an unavailable read while preserving a dirty field", async () => {
    await mount({ ...pricing(), error: coachPricingError("unavailable") });
    await act(async () => button("Retry pricing").click());
    expect(amountInput().value).toBe("300.00");
    expect(button("Save price").disabled).toBe(true);
  });

  it("resets checked consent when only the published terms hash changes", async () => {
    const initial = pricing();initial.data!.workspace.acceptance = null;
    initial.error = coachPricingError("terms_outdated");
    const next = pricing();
    const terms = { ...publishedCoachTerms, contentHash: "b".repeat(64), body: "New exact body." };
    next.data!.terms = terms;next.data!.workspace.terms = terms;next.data!.workspace.acceptance = null;
    refresh.mockResolvedValue(next);
    await mount(initial);await typeAmount("499.99");
    await act(async () => document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    expect(document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(true);
    await act(async () => button("Retry pricing").click());
    expect(document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(false);
    expect(amountInput().value).toBe("499.99");
    expect(accept).not.toHaveBeenCalled();expect(save).not.toHaveBeenCalled();
  });

  it("names a pending price save and prevents duplicate writes", async () => {
    let finish!: (value: CoachPricingResult) => void;
    save.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    await mount();await typeAmount("499.99");await submit();
    expect(document.body.textContent).toContain("Saving price…");
    expect(amountInput().disabled).toBe(true);
    await submit();expect(save).toHaveBeenCalledTimes(1);
    await act(async () => finish({ ...pricing("49999", "9007199254740994"), mutationApplied: true }));
    expect(button("Save price").disabled).toBe(true);
  });

  it("names pending acceptance and keeps it separate from saving, including refresh failure", async () => {
    let finish!: (value: CoachPricingResult) => void;
    accept.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const initial = pricing();initial.data!.workspace.acceptance = null;
    await mount(initial);await typeAmount("499.99");
    const checkbox = document.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    await act(async () => checkbox.click());
    const submitTerms = () => checkbox.form!.dispatchEvent(new dom!.window.Event("submit", {bubbles:true,cancelable:true}));
    await act(async () => { submitTerms();submitTerms(); });
    expect(document.body.textContent).toContain("Accepting terms…");
    expect(accept).toHaveBeenCalledTimes(1);expect(save).not.toHaveBeenCalled();
    expect(amountInput().disabled).toBe(true);expect(checkbox.disabled).toBe(true);
    await act(async () => finish({error:coachPricingError("unavailable"),mutationApplied:true}));
    expect(amountInput().value).toBe("499.99");
    expect(document.body.textContent).toContain("recorded, but refreshed pricing is unavailable");
    expect(button("Accept commercial terms").disabled).toBe(true);
    expect(button("Retry pricing").disabled).toBe(false);
    expect(save).not.toHaveBeenCalled();
  });

  it("explains a retired read-only price and does not write it", async () => {
    const initial = pricing();initial.data!.workspace.listingStatus = "retired";
    await mount(initial);
    expect(amountInput().disabled).toBe(true);
    expect(document.body.textContent).toContain("pricing is read-only");
    expect(document.body.textContent).not.toContain("You can save a price now");
    expect(button("Save price").disabled).toBe(true);
    await submit();expect(save).not.toHaveBeenCalled();
  });

  it("requires a separate same-amount save under newly accepted terms", async () => {
    const initial = pricing();
    const terms = {...publishedCoachTerms,version:"seller-v2",contentHash:"b".repeat(64),body:"New exact agreement."};
    initial.data!.terms=terms;initial.data!.workspace.terms=terms;
    const accepted = structuredClone(initial);
    accepted.data!.workspace.acceptance={version:terms.version,contentHash:terms.contentHash,acceptedAt:"2026-12-04T00:00:00Z"};
    accept.mockResolvedValue({...accepted,mutationApplied:true});
    const saved = structuredClone(accepted);
    saved.data!.workspace.pricing.requested!.acceptedTermsVersion=terms.version;
    saved.data!.workspace.pricing.revision="9007199254740994";
    save.mockResolvedValue({...saved,mutationApplied:true});
    await mount(initial);
    const checkbox=document.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    await act(async()=>checkbox.click());
    await act(async()=>checkbox.form!.dispatchEvent(new dom!.window.Event("submit",{bubbles:true,cancelable:true})));
    expect(save).not.toHaveBeenCalled();
    expect(amountInput().value).toBe("200.00");
    expect(button("Save price").disabled).toBe(false);
    await submit();
    expect(save).toHaveBeenCalledExactlyOnceWith({listingId:coachListingId,amountMinor:"20000",expectedRevision:"9007199254740993"});
    expect(button("Save price").disabled).toBe(true);
  });

  it("allows the first same-amount web save when revision zero displays a native fallback", async () => {
    save.mockResolvedValue({...pricing("20000","1"),mutationApplied:true});
    await mount(pricing("20000","0"));
    expect(amountInput().value).toBe("200.00");
    expect(button("Save price").disabled).toBe(false);
    await submit();
    expect(save).toHaveBeenCalledExactlyOnceWith({listingId:coachListingId,amountMinor:"20000",expectedRevision:"0"});
    expect(button("Save price").disabled).toBe(true);
  });

  it("keeps first-save confirmation uncertain when the write is recorded but its refresh fails", async () => {
    const initial=pricing("20000","0");initial.data!.workspace.pricing.requested=null;
    save.mockResolvedValue({error:coachPricingError("unavailable"),mutationApplied:true});
    await mount(initial);await typeAmount("499.99");await submit();
    expect(document.body.textContent).toContain("Price confirmation pending");
    expect(document.body.textContent).not.toContain("No price saved yet");
    expect(document.body.textContent).not.toContain("Web price saved");
    expect(amountInput().value).toBe("499.99");
    expect(button("Save price").disabled).toBe(true);
    expect(button("Retry pricing").disabled).toBe(false);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it.each([false,true])("does not claim a price was recorded when only terms acceptance was recorded (existing price: %s)", async hasPrice => {
    const initial=pricing("20000",hasPrice?"1":"0");
    if(!hasPrice) initial.data!.workspace.pricing.requested=null;
    initial.data!.workspace.acceptance=null;
    accept.mockResolvedValue({error:coachPricingError("unavailable"),mutationApplied:true});
    await mount(initial);await typeAmount("499.99");
    const checkbox=document.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    await act(async()=>checkbox.click());
    await act(async()=>checkbox.form!.dispatchEvent(new dom!.window.Event("submit",{bubbles:true,cancelable:true})));
    expect(document.body.textContent).toContain(hasPrice?"Current price: PHP 200":"No price saved yet");
    expect(document.body.textContent).not.toContain("Price confirmation pending");
    expect(document.body.textContent).not.toContain("Last confirmed price");
    expect(document.body.textContent).toContain("recorded, but refreshed pricing is unavailable");
    expect(amountInput().value).toBe("499.99");expect(save).not.toHaveBeenCalled();
  });

  it.each(["refresh","save"] as const)("does not reuse an earlier acceptance mutation after a thrown %s", async operation => {
    const initial=pricing("20000","0");
    initial.data!.workspace.pricing.requested=null;initial.data!.workspace.acceptance=null;
    const accepted=structuredClone(initial);
    accepted.data!.workspace.acceptance={...publishedCoachTerms,acceptedAt:"2026-12-04T00:00:00Z"};
    accept.mockResolvedValue({...accepted,mutationApplied:true,...(operation==="refresh"?{error:coachPricingError("unavailable")}:{})});
    refresh.mockRejectedValue(new Error("Read unavailable"));
    save.mockRejectedValue(new Error("Write outcome unknown"));
    await mount(initial);await typeAmount("499.99");
    const checkbox=document.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    await act(async()=>checkbox.click());
    await act(async()=>checkbox.form!.dispatchEvent(new dom!.window.Event("submit",{bubbles:true,cancelable:true})));
    if(operation==="refresh") await act(async()=>button("Retry pricing").click());
    else await submit();
    expect(document.body.textContent).toContain("No price saved yet");
    expect(document.body.textContent).not.toContain("Price confirmation pending");
    expect(document.body.textContent).not.toContain("recorded, but refreshed pricing is unavailable");
    expect(document.body.textContent).not.toContain("Web price saved");
    expect(amountInput().value).toBe("499.99");
    expect(save).toHaveBeenCalledTimes(operation==="save"?1:0);
    expect(button("Retry pricing").disabled).toBe(false);
  });

  it.each(["throw","no-mutation"] as const)("clears prior recorded-save status when a later refresh has %s", async outcome => {
    const initial=pricing("20000","0");initial.data!.workspace.pricing.requested=null;
    save.mockResolvedValue({error:coachPricingError("unavailable"),mutationApplied:true});
    if(outcome==="throw") refresh.mockRejectedValue(new Error("Read unavailable"));
    else refresh.mockResolvedValue({error:coachPricingError("unavailable")});
    await mount(initial);await typeAmount("499.99");await submit();
    expect(document.body.textContent).toContain("Price confirmation pending");
    await act(async()=>button("Retry pricing").click());
    expect(document.body.textContent).not.toContain("Price confirmation pending");
    expect(document.body.textContent).not.toContain("Web price saved");
    expect(amountInput().value).toBe("499.99");expect(save).toHaveBeenCalledTimes(1);
  });
});
