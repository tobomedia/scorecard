# Pro, tips and clubs: agreed plan (not built yet)

Goal: cover running costs plus a bit. Scoring stays free.

## Free vs Pro

| Free (always) | Pro |
|---|---|
| Scoring every sport, all presets, custom sports, golf courses | **Live sharing** (Go live) |
| Share result, Copy link, Open a shared link | **Track scorers**, squads and **Top scorers** |
| Backup / restore | **Full history** |
| History: the **10 most recent** matches are shown | |

- Older matches are **never deleted**. They are kept on the phone and in backups, and reappear with Pro.
- **No trial:** Pro features show a "Get Pro" screen.
- **When a pass ends:** everything made with Pro stays viewable and shareable. Only *new* Pro use pauses until renewal.

## Pro pass

- **6 months £2.99** or **12 months £4.99**, chosen at checkout. It **doesn't renew automatically**, and there's a reminder near the end.
- **Payments:** Stripe direct, **UK buyers only** (billing address required, non-UK cards blocked with a Radar rule), to avoid EU VAT registration. Overseas users still get everything free.
- **Unlocking, no accounts:**
  - After Stripe Checkout, the user returns to the app. The live worker verifies the session and returns a signed pass (expiry date).
  - The app shows a **pass code** (e.g. `SC-7KQ2-MX9P`). Entering it on another device unlocks there too, on **up to 3 devices**.
  - **Restore with purchase email** is the backup: the worker looks up the Stripe customer and issues the code.
- Server side: extend the Cloudflare Worker in `live/` with Stripe webhook / session verification and pass-code storage (Durable Object or KV). Live sharing checks the pass.

## Clubs (sold by hand at first)

- A "For clubs" page in Help with a contact link.
- Price agreed per club (e.g. £30/season for up to 30 people). The user sends a Stripe payment link.
- A simple admin page (behind a secret) creates a **club code** with an expiry date and a member limit. Members enter it to get Pro until the end of the season.
- Build self-serve club checkout later, if clubs ask.

## Tips

- A **Ko-fi** link (no fee on tips) in Help and Settings, plus a small, dismissible line after a match ends.

## Later: invite-only access code

- Optionally require a code to use the app at all (e.g. a closed beta, or club-only installs). It would reuse the pass-code and club-code checks above.

## Before building

- [ ] Stripe account (UK), products for the 6- and 12-month passes, Radar rule blocking non-GB cards
- [ ] Ko-fi page
- [ ] Privacy policy and terms (Claude can draft them for review)
- [ ] Update Help & FAQ, plus `HELP_TERMS`, when built
