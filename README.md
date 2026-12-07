# Power Income AI — Single-Owner AI Income Command Center

**বাংলা:** এক মালিকের জন্য বানানো AI ইনকাম কমান্ড সেন্টার — ১০টি AI এজেন্ট ওপেন ওয়েব থেকে সত্যিকারের কাজ খোঁজে, ডেলিভারেবল বানায়, রিয়েল UPI পেমেন্ট ট্র্যাক করে, আর ব্যাংকে তোলার হিসাব রাখে। Cloudflare Workers + KV-তে একটাই ফাইলে পুরো অ্যাপ।

**English:** A single-owner AI income platform that runs entirely in one Cloudflare Worker file. 10 AI agents discover real remote work from public job APIs, generate proposals/deliverables, verify real UPI payments, and record bank withdrawals — with an honesty-first ledger (₹ counts **only** after owner-verified real payments).

## ✨ Features

- **10 AI agents** — Research, Data, Content, Coding, Automation, Testing, QC, Delivery, Finance, Supervisor. Cron-driven engine (every 15 min) + auto-kick when idle; discovers jobs from public feeds (Remotive, Arbeitnow, Hacker News) and builds proposals using Workers AI (Llama) with graceful fallback.
- **Human-in-the-loop pipeline** — agents never submit anything on their own; owner approves → proposal package with a real UPI payment link.
- **Honest money ledger** — 3 balance cards only (Total / Today / Pending). Manual invoices, public store orders, webhook income (HMAC-verified) → owner marks "paid" → verified ₹. AI proposals never inflate pending balance. Razorpay is clearly labeled **TEST sandbox** and never counts as real income.
- **Withdraw → Bank** — UPI (`pa`) is bank-linked, so client payments land directly in the bank; the site records withdrawals out of the tracked balance. Auto-payout (RazorpayX) shows honestly as *not connected* until LIVE + KYC.
- **Public store** — share `/store` on WhatsApp; visitors order; owner verifies UPI payment.
- **Mobile-first dashboard** — 5 tabs (Home / Agents / Tasks / Money / Settings), no external fonts or CDNs (nothing navigates away), scroll-safe CSS, stateless 30-day owner tokens.
- **KV write budget** — everything lives in one state blob, debounced saves, daily budget guard (850/day) so the free-tier 1,000-writes limit is never hit. Owner auth lives in its own KV key (`pic:auth`) read fresh on every request, immune to multi-isolate stale-save races.
- **Security** — owner-only login (phone + PIN), PIN reset via `ADMIN_KEY` binding, audit log, rate limiting, Emergency Stop, HMAC webhook.

## 🚀 Deploy (Cloudflare Workers, no wrangler)

1. Put your secrets in `scripts/cf.env` (git-ignored):
   ```
   CF_API_TOKEN=your_cloudflare_api_token
   CF_ACCOUNT=your_account_id
   ADMIN_KEY=some_random_admin_key
   ```
2. Edit `metadata.json` → set `ADMIN_KEY` secret binding to the same admin key.
3. Edit `worker.js` constants:
   - `OWNER_PIN_HASH` = sha256 of `yourPhone|yourPIN` (see comment in code)
   - `RZP_KEY_ID` / `RZP_KEY_SECRET` = your Razorpay **TEST** keys
   - `UPI_ID` / `OWNER_PHONE` = your own UPI & phone
4. `bash deploy.sh` — uploads the worker, registers the `*/15 * * * *` cron, enables `workers.dev`, and deploys the redirect worker for the old URL.
5. Forgot your PIN? `POST /api/auth/reset-pin {"adminKey":"...","newPin":"123456"}`.

## 🧾 Money flow (honest by design)

```
AI agents find real work (public APIs, no paid keys)
        ↓
Owner approves → proposal/invoice with real UPI link
        ↓
Client pays UPI → money lands directly in the linked bank account
        ↓
Owner taps "টাকা পেয়েছি" (verified) → balance grows
        ↓
Withdraw → Bank records the transfer out of the ledger
```

No fake numbers, no fake "payout success". The dashboard shows ₹0 until a real human actually pays.

## 📁 Files

| File | Purpose |
| --- | --- |
| `worker.js` | The entire app (backend + frontend, single file ES module) |
| `metadata.json` | Worker bindings (KV, Workers AI, ADMIN_KEY), cron |
| `redirect_worker.js` | Old-URL → main-site redirect (nothing was deleted in the merge) |
| `deploy.sh` | REST deploy pipeline (multipart upload, cron, subdomain) |
| `scripts/smoke-test.mjs` | Local runtime smoke test with a mock KV env |

## ⚠️ Before you make it public / deploy

- Never commit real API tokens, admin keys, or PIN hashes — placeholders are used here on purpose.
- Your phone/UPI are baked into the constants by design (single-owner app) — change them to yours.
- Rotate any token you have pasted into chat or shared anywhere.

## License

MIT — use it, fork it, build on it.
