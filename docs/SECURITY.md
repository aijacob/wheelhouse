# Security design

## What we protect against

| Threat | Protection |
|---|---|
| Someone on the network (café Wi-Fi, ISP) | TLS to the server; DTLS/SRTP between devices |
| The TURN relay operator | Relay only forwards DTLS/SRTP packets it cannot read |
| A compromised or malicious signaling server | Device keys, signed handshakes and signed approvals (below). The server can refuse service but cannot read a session or pose as one of your devices |
| A stolen password | New devices need approval from a trusted device with a code comparison. Optional TOTP two-step sign-in |
| A stolen device token | Tokens are per device and revoked by removing the device; the socket is cut immediately |
| Brute force | Rate limits per IP and per email on login, sign-up and sensitive account actions |
| Database leak | Passwords: scrypt (N=16384, r=8, p=1). Refresh and device tokens: SHA-256 hashes only. TOTP seeds: AES-256-GCM with `DATA_KEY` |

## Device identity

Each install creates an Ed25519 key pair on first run.

| Platform | Where the private key lives |
|---|---|
| Browser | Non-extractable WebCrypto key in IndexedDB |
| Desktop app | PKCS#8 key inside a vault encrypted with Electron safeStorage (DPAPI, Keychain, libsecret) |
| Android / iOS | 32-byte seed in Android Keystore-backed storage / iOS Keychain (this device only) |

The public key is registered with the device. The first device on an account is trusted automatically. Every later device starts untrusted and cannot start or receive sessions (enforced by the server) until a trusted device approves it.

## Approval

1. The new device shows an 8-digit code: the first 32 bits of SHA-256(public key), mod 10^8.
2. The approving device computes the same code from the key the server gave it.
3. If the person confirms the codes match, the approver signs `wheelhouse/endorse/v1|<deviceId>|<publicKey>` with its own key and posts the signature. The server verifies it and stores it.

If the server swapped the new device's key, the codes would not match. The server cannot fabricate an approval because it has no device's private key.

## Chain of trust on each client

Clients do not take public keys from the server on faith (`web/js/trust.js`, `mobile/lib/core/trust.dart`). A key is accepted if it is already pinned locally, or if its endorsement verifies against an accepted key, recursively back to a pinned key. The account's first device is pinned on first sight; after that, a second unendorsed "first device" is refused. Removed devices are kept as tombstones so approvals they signed earlier still verify. A changed key for a known device is refused with a clear message.

## Session handshake

1. The controller asks the server for a session; the host accepts (after asking the person, if "Ask before each connection" is on).
2. The host creates the WebRTC offer and signs `wheelhouse/dtls/v1|<sessionId>|offer|<sorted DTLS fingerprints>`.
3. The controller verifies that signature against the host's verified key, then answers and signs the same message for `answer`.
4. The host verifies. Only then is media or data accepted.

Because DTLS authenticates the peer by those fingerprints, a man in the middle would need a certificate whose fingerprint is signed by your device key. Both sides can also show a 6-digit link code derived from both fingerprints.

## On the host

- A banner is always visible on a computer while it is being viewed or controlled, with an End button. It is excluded from capture on Windows and macOS.
- "Allow remote access" can be switched off per device (tray menu, app, or web), which rejects new sessions and ends current ones.
- View-only sessions are enforced on the host: input and all methods except quality changes are refused.
- Uploaded files are written to a temporary `.part` file, never overwrite an existing file, and get a cleaned name.
- Apps can only be launched from the list the host produced, not from an arbitrary path.
- The desktop UI is bundled inside the app (`wheelhouse://app`), never loaded from the internet, with a strict CSP; renderers are sandboxed with context isolation.

## Server hygiene

- `JWT_SECRET` and `DATA_KEY` are required in production. Back up `DATA_KEY` with the database.
- Access tokens last 15 minutes; refresh tokens 60 days and rotate on every use; changing the password revokes them all.
- Strict security headers: CSP without inline script, HSTS behind TLS, `frame-ancestors 'none'`, no referrer.
- A security activity log (sign-ins, failed attempts, device changes) is shown to the account owner.
