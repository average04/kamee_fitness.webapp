# Pricing section usability

The user asked to make the existing pricing section intuitive. Codex's design choice is a focused editor using Kamee's current typography, colors and spacing: one price field, one clear next action, and requirements shown where they affect that action.

The price appears once as the editable amount, with a peso prefix and short range guidance. A compact saved-price/status line distinguishes the current value from an unsaved edit. Remove the duplicate price overview, content-version summary, healthy-state retry button and repeated explanatory paragraphs.

For a coach who has not accepted current seller terms, place the requirement immediately below the amount with a clear explanation and the existing explicit checkbox/acceptance action. Once accepted, show a compact acknowledgment and optional access to the unchanged published terms. Do not automatically accept or combine acceptance with a price write.

Show one primary action at a time: explicit terms acceptance when required, otherwise Save price. Name pending actions specifically. A saved unchanged amount should be clearly marked saved; an invalid, retired or unavailable editor must explain its blocked state. Keep user-entered money through refreshes, terms rotation and conflicts, and never claim success after a failed refresh or lost authorization.

Keep the public-checkout gate visible as one concise note. Move app-store and payout details into secondary disclosures. Preserve the exact commercial agreement, financial disclosures, separate native authority and all server-side checks. Use existing tokens, responsive single-column layout, visible labels/focus and at least 44px controls. No database, provider, money parser or pricing-action authorization changes are required.

Verify actual component behavior for first setup, accepted terms, invalid values, saved/dirty state, conflict/refresh, terms rotation and session loss. Inspect desktop and narrow-screen fixtures without using real accounts or accepting agreements.
