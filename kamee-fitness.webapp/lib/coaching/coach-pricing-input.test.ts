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
    expect(document.querySelector(`label[for="${amountInput().id}"]`)?.textContent).toBe("Web checkout price (PHP)");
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
    await mount();await typeAmount("499.99");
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
    expect(button("Save price").disabled).toBe(true);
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
});
