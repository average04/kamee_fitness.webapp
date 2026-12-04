# Pricing usability implementation plan

> **For agentic workers:** Use subagent-driven-development. The parent owns Git and deployment; the UI worker owns the component, styles and focused tests.

**Goal:** Make setting a coaching price an obvious, compact flow.

**Architecture:** Reshape the existing client component and seller-terms presentation. Retain injectable actions and current server contracts.

**Tech Stack:** Next.js, React, CSS Modules and Vitest.

**Spec:** `docs/superpowers/specs/2026-12-04-pricing-usability-design.md`

## Constraints

- Preserve PHP1–PHP100,000 exact centavos, current terms/version/hash and explicit acceptance.
- Preserve input through conflicts/refreshes; remove private workspace after session loss.
- No provider activation, business-price write, legal acceptance or backend mutation during UI verification.
- Reuse the current isolated checkout; retain its unrelated untracked setup and QA.

## Implementation and verification

- [x] Add meaningful failing interaction tests for the visible next action, terms prerequisite placement, saved/dirty state and error recovery.
- [x] Simplify `PlanPricingPanel.tsx`, `SellerTermsAcceptance.tsx` and `PlanPricingPanel.module.css`; update relevant existing tests without changing financial contracts.
- [x] Pass focused tests, types and changed-file lint; inspect local responsive fixtures and keyboard/error behavior.
- [x] Independently review the final UI and run the full web suite and Production build. Parent handles merge/deploy under the existing authorization; release evidence is recorded in the canonical backend QA.
- [ ] Update the canonical feature map and QA evidence, verify the exact Production source and report any remaining provider-testing limits.
