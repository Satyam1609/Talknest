# TalkNest

Someone to talk to, whenever you need it. A marketplace where people list a skill (therapist, career coach, language partner, friendly conversation…) and clients **chat, voice call or video call** them, either **right now (pay per minute)** or as a **booked, prepaid session**.

## Run it locally

```bash
pip install -r requirements.txt
python seed.py                 # demo accounts, password: demo12345
uvicorn app:app --port 8077
```

Then open http://localhost:8077.

**Demo accounts** (password `demo12345`):

| Account | Role |
|---|---|
| `client@demo.talknest` | US client with $50 |
| `client.in@demo.talknest` | India client with ₹1,000 |
| `maya@`, `sofia@`, `kenji@` (US) · `arjun@`, `rohan@`, `ananya@` (India) `…demo.talknest` | Providers with weekly hours set |
| `admin@demo.talknest` | Admin: disputes, suspensions, reports |

## Ways to sign up

- **Client:** "Join free", then "I want to talk".
- **Provider:** "Become a provider" (in the top bar, on the home page and on the sign-up page), then "I want to offer". They pay a one-time $9.99 listing fee, then set their photo, rates and weekly hours.
- **Existing client becomes a provider:** Wallet → "Become a provider" switches the account over.

## Wallet (Astrotalk-style)

Clients **recharge a prepaid wallet once**, and every chat, call and booking is paid from it. No card is needed per session.

- **Recharge packs with bonus money:** $5, $10 (+5%), $25 (+10%, "Popular"), $50 (+15%, "Best value"), $100 (+20%), $200 (+25%), or any custom whole-dollar amount from $5 to $500. Change these in `RECHARGE_PACKS` in `app.py`.
- **First-recharge offer:** +50% extra, up to $10.
- **Minimum balance to start a call:** enough for 5 minutes. Profiles show "≈ N min talk time" for your balance.
- **Not enough money?** The top-up popup opens automatically, recommends a pack that covers the shortfall, then carries on with the call or booking.
- **Low-balance warning** when about 2 minutes are left, with a Recharge button inside the call, so it isn't cut off. The provider sees a heads-up too.
- Clicking the wallet balance in the top bar opens top-up from any page.
- Refunds go straight back into the wallet.
- Only **real earnings** can be withdrawn. Recharged money and bonus credit can never be cashed out, even by switching to a provider account.
- Bonuses are paid for by the platform; providers are always paid on the full per-minute rate.

## Markets: India 🇮🇳 and the US 🇺🇸 (English only)

- **Each wallet stays in one currency.** Indians recharge and pay in ₹ (INR), Americans and everyone else in $ (USD). The currency is set from the country at sign-up and is fixed after the first recharge or session, so balances never drift with exchange rates.
- **Providers price in their own currency** (e.g. exactly ₹20/min). People in the same market see the exact price. Across markets the price is converted at the live rate, shown with "≈", and **locked for that session**. Rupee prices are rounded to whole rupees.
- **India:** recharge packs of ₹100 / ₹200 / ₹500 (Popular) / ₹1,000 (Best value) / ₹2,000 / ₹5,000, with **18% GST added at checkout** (₹500 → you pay ₹590). The first-recharge bonus is capped at ₹500. Listing fee ₹499, minimum withdrawal ₹500.
- **US:** packs of $5 to $200, no tax line (sales-tax rules vary by state; check with an accountant). Listing fee $9.99, minimum withdrawal $10.
- All amounts are stored in paise/cents. The platform's books are kept per currency, and GST is tracked separately as money owed to the government.
- The 🇮🇳/🇺🇸 button in the top bar switches region for visitors who aren't logged in.
- English only. To add a language later, add a block to `static/i18n.js`.
- All per-market settings live in `MONEY` in `app.py`.

**Demo accounts:** `client@demo.talknest` (US, $50) and `client.in@demo.talknest` (India, ₹1,000). Indian providers: `arjun@`, `rohan@`, `ananya@`. US providers: `maya@`, `sofia@`, `kenji@`.

## Rules that protect the money

| Situation | What happens |
|---|---|
| Instant call | Billed per started minute, **only once both people are in the room**. Nobody is charged if they never connect. |
| Booking made | The client pays upfront. The money is **held by TalkNest**, not sent to the provider. |
| Provider hasn't joined 10 min after the start | **Full automatic refund** to the client, plus a strike for the provider |
| Provider joins late | The session is extended, so the client still gets the full booked time |
| Provider ends early or drops off | Unused minutes are refunded to the client |
| Client doesn't show | The provider is still paid |
| After the session | The provider's payout is **held for 24h**. If the client reports a problem, the payout is frozen and an admin refunds or releases it. |
| Client cancels | 24h or more ahead: full refund. Later: 50% back. |
| Provider cancels | Full refund to the client, plus a strike |
| 3 strikes in 30 days | The provider's listing is suspended automatically. An admin can reinstate it. |
| Double booking | Blocked for both providers and clients. Instant calls are also blocked when the provider has a booking starting within 30 min. |

Each provider's profile shows a **reliability score**: the share of booked sessions they actually showed up for.

## Put it on the web

Everything is in this folder: `Dockerfile`, `render.yaml`, `requirements.txt`.

**Render (simplest):** push this folder to a GitHub repo, then in Render choose New → Blueprint and select the repo. It uses a 1 GB persistent disk for the database and photos, which needs the paid "starter" plan (about $7/month). Render asks for an `ADMIN_EMAIL` and generates a random `ADMIN_PASSWORD` (Environment tab); the public admin never uses the demo password. Set `SEED_DEMO=0` before real users arrive.

**Any Docker host** (Railway, Fly.io, a VPS): build the image and mount a volume at `/data`.

Run **only one instance**. The scheduler and live call connections live in memory.

### Before taking real money (India + US)

- **India:** Razorpay or Cashfree for UPI, cards and netbanking. Collect GST correctly and register for it. Pay providers via RazorpayX payouts to bank or UPI, with TDS where applicable. Follow India's DPDP privacy act.
- **US:** Stripe for cards, Apple Pay and Google Pay, and Stripe Connect for provider payouts (1099 tax forms). Check state sales tax and money-transmitter rules for stored wallet balances.
- **Therapy:** licensed providers only, and only in the states or countries where they're licensed.

### Also before taking real money

1. **Payments:** the mock `mock_checkout` in `app.py` must be replaced with Stripe Checkout (wallet top-ups and listing fees, credited only from the webhook) and Stripe Connect (provider payouts when `release_payout` runs).
2. **TURN server** so calls connect on mobile and office networks (Twilio, Cloudflare Calls or coturn). Set it in `ICE` in `static/app.js`.
3. **HTTPS** (Render provides it), and set `secure=True` on the login cookie.
4. **Email/SMS reminders:** notifications are in-app only right now.
5. **ID and age verification** for providers, plus licence checks for the Therapy category.
6. **Terms of service and a privacy policy** written by a lawyer, especially for therapy and payments.
7. Postgres instead of SQLite once you need more than one server.
