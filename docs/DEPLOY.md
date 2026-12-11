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
| `MAX_DEVICES` | `25` | Devices per account |
| `SIGNUP_LIMIT` | `10` | Sign-ups per IP per hour |
| `STUN_URLS` | Google STUN | Comma separated |
| `TURN_URLS`, `TURN_SECRET`, `TURN_TTL` | set by compose, TTL `14400` | Relay and credential lifetime (seconds). Only approved devices get credentials |
| `API_RATE_LIMIT` | `300` | API requests per minute from one IP address |
| `RECOVERY_DELAY_HOURS` | `24` | Wait before a replacement device is approved when an account has lost every approved device |
| `HISTORY_DAYS` | `90` | Days to keep each account's session log and security activity |
| `DOWNLOAD_*_URL` | empty | Where `/download` sends people |
| `CORS_ORIGINS` | `wheelhouse://app` | Extra origins allowed to call the API |

## Before you open sign-ups

- **Legal pages.** `web/privacy.html` and `web/terms.html` are drafts written from what the server actually stores. Fill in who runs the service, check the contact address (`privacy@oldport.ae`), add the governing law, and have someone qualified read them.
- **Your domain.** If you deploy somewhere other than `wheelhouse.oldport.ae`, replace it in `web/index.html` (canonical and Open Graph tags), `web/privacy.html`, `web/terms.html`, `web/robots.txt`, `web/sitemap.xml` and `web/llms.txt`.
- **Logs.** The server prints security events as JSON lines (`"level":"security"`). Ship them somewhere you'll see them, or at least check `docker compose logs wheelhouse | grep security` after launch.

## Scaling later

The server keeps live sockets in memory, so run one instance per region. When you need more, put accounts on Postgres (swap `server/src/db.js`) and route each account's devices to the same instance, or add Redis pub/sub between instances. TURN scales separately: add more coturn boxes and list them in `TURN_URLS`.
