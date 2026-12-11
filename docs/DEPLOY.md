# Deploying the server

One small VPS runs everything: the Wheelhouse server (API, signaling, web app), Caddy for HTTPS, and coturn as the relay for devices that can't connect directly. A 2 vCPU / 4 GB VPS (for example a Hostinger KVM 2) handles thousands of accounts; relay traffic is the only thing that grows with use.

Shared web hosting won't work: Wheelhouse needs WebSockets that stay open and UDP ports for the relay.

## 1. DNS

Point an A record (for example `wheelhouse.oldport.ae`) at the VPS's public IP.

## 2. Firewall

| Port | Protocol | For |
|---|---|---|
| 80, 443 | TCP | HTTPS (Caddy gets the certificate automatically) |
| 443 | UDP | HTTP/3 |
| 3478 | UDP and TCP | TURN |
| 49160-49260 | UDP | TURN relay range |

## 3. Configure and start

```bash
git clone git@github.com:aijacob/wheelhouse.git && cd wheelhouse/deploy
cp .env.example .env
# fill in DOMAIN, PUBLIC_IP, and three secrets:
for k in JWT_SECRET DATA_KEY TURN_SECRET; do sed -i "s/^$k=.*/$k=$(openssl rand -hex 32)/" .env; done
docker compose up -d --build
curl https://wheelhouse.oldport.ae/healthz   # {"ok":true}
```

## 4. Point the apps at it

- Desktop: `desktop/app-config.json` → `serverUrl`.
- Mobile: build with `--dart-define=WHEELHOUSE_SERVER=https://wheelhouse.oldport.ae` (or change the default in `mobile/lib/core/config.dart`).
- Browser: open the domain.

## Backups

Everything lives in the `wheelhouse-data` volume (`/data/wheelhouse.db`, SQLite in WAL mode). Back it up together with `.env` (losing `DATA_KEY` turns off two-step sign-in for everyone):

```bash
docker run --rm -v deploy_wheelhouse-data:/data -v $PWD:/out alpine \
  sh -c 'apk add -q sqlite && sqlite3 /data/wheelhouse.db ".backup /out/wheelhouse-$(date +%F).db"'
```

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `ALLOW_SIGNUP` | `true` | `false` stops new accounts |
| `DEFAULT_PLAN` | `free` | Plan everyone gets at least. Set `pro` on a private server with no billing |
| `MAX_DEVICES` | `100` | Hard ceiling on devices per account, above every plan |
| `SIGNUP_LIMIT` | `10` | Sign-ups per IP per hour |
| `STUN_URLS` | Google STUN | Comma separated |
| `TURN_URLS`, `TURN_SECRET`, `TURN_TTL` | set by compose, TTL `14400` | Relay and credential lifetime (seconds). Only approved devices get credentials |
| `API_RATE_LIMIT` | `300` | API requests per minute from one IP address |
| `RECOVERY_DELAY_HOURS` | `24` | Wait before a replacement device is approved when an account has lost every approved device |
| `HISTORY_DAYS` | `90` | Days to keep each account's session log and security activity |
| `DOWNLOAD_*_URL` | empty | Where `/download` sends people |
| `CORS_ORIGINS` | `wheelhouse://app` | Extra origins allowed to call the API |

## Paid plans (Paddle)

Plans and limits live in `server/src/plans.js`: Free (3 devices, 1 session at a time, 60-minute sessions), Plus ($2.49 a month or $24 a year, 10 devices, 3 sessions) and Pro ($4.99 a month or $48 a year, 50 devices, 10 sessions, business use). If you change a price there, change it in `web/pricing.html` too; a test checks they match.

Paddle sells the subscriptions as merchant of record, so it handles VAT and sales tax in every country and you get one payout. Until the variables below are set, paid plans show as "Opening soon" and everyone is on `DEFAULT_PLAN`.

1. Create a Paddle account and complete verification. Paddle reviews the website first: it needs the pricing page, terms (with the refund policy) and privacy policy, which are already linked from the sign-in page.
2. In **Catalog**, create a product "Wheelhouse Plus" with two prices, $2.49 monthly and $24 yearly, and "Wheelhouse Pro" with $4.99 monthly and $48 yearly.
3. In **Developer tools**:
   - **Authentication**: create a client-side token and an API key with permission to read and write subscriptions and customer portal sessions.
   - **Notifications**: add a destination `https://YOUR_DOMAIN/api/billing/webhook` for `subscription.created`, `subscription.updated`, `subscription.activated`, `subscription.canceled`, `subscription.past_due`, `subscription.paused` and `subscription.resumed`. Copy its secret key.
4. In **Checkout settings**, set the default payment link to `https://YOUR_DOMAIN/checkout` and approve the domain.
5. Fill these in `.env` and restart:

| Variable | Value |
|---|---|
| `PADDLE_ENV` | `sandbox` while testing, then `production` |
| `PADDLE_CLIENT_TOKEN` | client-side token (`test_…` or `live_…`) |
| `PADDLE_API_KEY` | API key |
| `PADDLE_WEBHOOK_SECRET` | the notification destination's secret key |
| `PADDLE_PRICE_PLUS_MONTHLY`, `PADDLE_PRICE_PLUS_YEARLY`, `PADDLE_PRICE_PRO_MONTHLY`, `PADDLE_PRICE_PRO_YEARLY` | the four price IDs (`pri_…`) |

Test the whole flow in the sandbox with Paddle's test card before switching to production. Sandbox and production have separate tokens, keys and price IDs.

## In-app purchases (iPhone and Android)

The phone apps sell the same plans through Apple's and Google's own purchase sheets, as their store rules require. Whichever way someone pays, the server records it as one subscription and the plan applies on every device. A person can only have one live subscription: the website checkout and the apps both refuse a second one and point to where the first is billed.

The product IDs are fixed in `server/src/plans.js` and `mobile/lib/core/purchases.dart` (a test keeps them equal):

| Product ID | Plan | Period |
|---|---|---|
| `wheelhouse.plus.monthly` | Plus | 1 month |
| `wheelhouse.plus.yearly` | Plus | 1 year |
| `wheelhouse.pro.monthly` | Pro | 1 month |
| `wheelhouse.pro.yearly` | Pro | 1 year |

### App Store Connect

1. Accept the Paid Apps agreement and fill in banking and tax. Join the App Store Small Business Program so Apple's commission is 15% rather than 30%.
2. Under the app, **Subscriptions**: create one group, "Wheelhouse", with the four products above. Rank Pro above Plus inside the group so Apple treats Plus to Pro as an upgrade. Pick prices at or near the website's ($2.49, $24, $4.99, $48), add a display name and description for each, and a review screenshot of the Plans screen.
3. **App Information**, App Store Server Notifications: set Version 2 and the URL `https://YOUR_DOMAIN/api/billing/apple/notify` for both production and sandbox.
4. **Users and Access**, Integrations, In-App Purchase: generate a key. Put its key ID, the issuer ID and the contents of the `.p8` file in `.env`.
5. Test with a sandbox account or TestFlight. The server tries Apple's production API first and falls back to the sandbox, as Apple recommends, so one server handles both.

### Google Play Console

1. Set up a payments profile (merchant account).
2. **Monetize, Subscriptions**: create four subscriptions with the product IDs above, each with one auto-renewing base plan (monthly or yearly) at the matching price.
3. In Google Cloud, create a service account and a JSON key. In the Play Console, **Users and permissions**, invite its email with "View financial data" and "Manage orders and subscriptions".
4. Real-time notifications: in Google Cloud Pub/Sub, create a topic, give `google-play-developer-notifications@system.gserviceaccount.com` the Publisher role on it, and add a push subscription to `https://YOUR_DOMAIN/api/billing/google/notify?token=GOOGLE_RTDN_TOKEN` (any long random string, also set in `.env`). In the Play Console, **Monetization setup**, enter the topic name.
5. Test with license testers on an internal testing track.

| Variable | Value |
|---|---|
| `APPLE_BUNDLE_ID` | `ae.oldport.wheelhouse` (default) |
| `APPLE_IAP_KEY_ID`, `APPLE_IAP_ISSUER_ID` | from the In-App Purchase key |
| `APPLE_IAP_PRIVATE_KEY` | the `.p8` contents on one line, newlines written as `\n` |
| `GOOGLE_PLAY_PACKAGE` | `ae.oldport.wheelhouse` (default) |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | the service account key, as JSON or base64 |
| `GOOGLE_RTDN_TOKEN` | the random string in the push URL |

How purchases are checked: the app sends the transaction ID (Apple) or purchase token (Google) to `/api/billing/store/verify`, and the server looks it up with Apple or Google using its own credentials before changing anything. Notifications only prompt the same lookup, and an hourly job rechecks subscriptions whose period ended without word from the store. A purchase belongs to the first account that registers it, and the app tags each purchase with the account ID, so one person's receipt can't unlock another account.

Deleting an account cancels Paddle and Google Play subscriptions automatically. Apple doesn't allow that, so the apps and the web tell the person to cancel in their Apple ID settings first.

## Before you open sign-ups

- **Legal pages.** `web/privacy.html` and `web/terms.html` are drafts written from what the server actually stores. Fill in who runs the service, check the contact address (`privacy@oldport.ae`), add the governing law, and have someone qualified read them.
- **Your domain.** If you deploy somewhere other than `wheelhouse.oldport.ae`, replace it in `web/index.html` (canonical and Open Graph tags), `web/privacy.html`, `web/terms.html`, `web/robots.txt`, `web/sitemap.xml` and `web/llms.txt`.
- **Logs.** The server prints security events as JSON lines (`"level":"security"`). Ship them somewhere you'll see them, or at least check `docker compose logs wheelhouse | grep security` after launch.

## Scaling later

The server keeps live sockets in memory, so run one instance per region. When you need more, put accounts on Postgres (swap `server/src/db.js`) and route each account's devices to the same instance, or add Redis pub/sub between instances. TURN scales separately: add more coturn boxes and list them in `TURN_URLS`.
