# Wheelhouse

Control your laptop from your phone, and your phone from your laptop. Each person signs up once and adds their computers and phones to that account. Any device on it can open any other to see the screen and take control, move files and text across, or launch an app. Sessions are encrypted end to end, and both devices prove who they are before anything is shown.

Private repository. Copyright © 2026 Athul Iyju Jacob. All rights reserved.

## What's in the box

| Folder | What it is | Built with |
|---|---|---|
| `server/` | Accounts, devices, approvals, signaling, TURN credentials, and it serves the web app | Node 22, Express 5, `ws`, built-in SQLite |
| `web/` | Web app: sign-up, device list, approvals, settings, and the full remote viewer. Works in any modern browser and is bundled into the desktop app | Vanilla JS modules, no build step |
| `desktop/` | Windows, macOS and Linux app. Can be opened and fully controlled from your other devices, even with its window closed, and can open them | Electron 45, libnut |
| `mobile/` | Android and iPhone app. Controls your computers; Android phones can also be controlled; iPhones can share their screen to view | Flutter 3.50, flutter_webrtc |
| `deploy/` | Docker Compose for a single server: Wheelhouse + Caddy (HTTPS) + coturn (relay) | |
| `e2e/` | End-to-end tests driving real browsers and the real desktop app | Python Playwright |
| `docs/` | Protocol, security design, deployment and app store notes | |

## Plans

No ads on any plan. Free covers 3 devices with one 60-minute session at a time. Plus ($2.49 a month or $24 a year) covers 10 devices and 3 sessions with no time limit. Pro ($4.99 a month or $48 a year) covers 50 devices, 10 sessions and business use. Billing runs through Paddle on the web and through the App Store and Google Play in the phone apps; setup is in [docs/DEPLOY.md](docs/DEPLOY.md#paid-plans-paddle).

## What each device can do

| | Open other devices | Be opened | Remote input on it | Clipboard | Files | Launch apps |
|---|---|---|---|---|---|---|
| Windows / macOS / Linux app | Yes | Yes | Mouse and keyboard | Both ways, text and images | Browse, download, upload, open | Yes |
| Android app | Yes | Yes | Tap, long press, swipe, back/home/recents, typing | Both ways (while open) | Browse, download, upload, open | Yes |
| iPhone / iPad app | Yes | View only | Not possible on iOS (Apple doesn't allow it for any app) | Both ways (while open) | Wheelhouse folder | No |
| Any browser | Yes | No | | | | |

## Security in one paragraph

Screens, input, clipboard and files go straight between your two devices over WebRTC (DTLS 1.2+/SRTP). Every device creates its own Ed25519 key that never leaves it (Windows DPAPI / macOS Keychain / Android Keystore / iOS Keychain / non-extractable WebCrypto key). Before a session starts, each side signs its DTLS certificate fingerprint with that key and checks the other's signature against a key it has pinned, so the signaling server cannot sit in the middle. A new device only joins after you approve it from a device you already trust, comparing an 8-digit code on both screens; that approval is a signature the server cannot forge. On the server, passwords are hashed with scrypt and must pass a strength check, and refresh tokens rotate on every use. Two-step sign-in (TOTP + recovery codes) is built in; seeds are encrypted at rest with AES-256-GCM and a code can't be replayed. Every API route is rate-limited. If you lose every approved device, a replacement waits 24 hours before it's trusted, which gives you time to spot a stolen password. Users can delete their account from settings, and history is pruned after 90 days. Details: [docs/SECURITY.md](docs/SECURITY.md).

## Run it locally

```bash
# 1. server + web app on http://localhost:8080
cd server && npm install && npm start

# 2. desktop app pointed at your local server (Windows: use PowerShell or Git Bash)
cd desktop && npm install && npm run dev

# 3. phone app (Android device or emulator; use your computer's LAN IP)
cd mobile && flutter run --dart-define=WHEELHOUSE_SERVER=http://192.168.1.20:8080
```

Sign up in the browser first (that browser becomes your first trusted device), then sign in on the desktop app and approve it from the browser by matching the code.

## Tests

```bash
cd server && npm test                    # 16 API and signaling tests
cd desktop && npm test                   # key mapping, safe file names, transfers
node --test web/test/*.test.mjs          # chain of trust: forged approvals, swapped keys, MITM fingerprints
cd mobile && flutter test                # crypto parity with the server
python3 e2e/run_e2e.py                   # two browsers: sign-up, approval, control, clipboard, files, phone layout
python3 e2e/run_desktop_e2e.py           # real Electron host under Xvfb: real screen capture and real pointer
```

## Ship it

The server runs on one VPS with `docker compose up -d`; [docs/DEPLOY.md](docs/DEPLOY.md) has the steps.

For desktop installers, set the server in `desktop/app-config.json`, then run `npm run dist:win` (NSIS installer) or the `dist:mac` and `dist:linux` scripts. Code signing is covered in [docs/DESKTOP.md](docs/DESKTOP.md), and releasing to people and the app stores in [docs/PUBLISH.md](docs/PUBLISH.md).

The mobile guide, [docs/MOBILE.md](docs/MOBILE.md), includes the Xcode steps for the iPhone screen broadcast extension and the Play Store declarations for the accessibility service.

## Known limits

- Windows reserves Ctrl+Alt+Del, the sign-in screen and UAC prompts; the desktop app runs as the signed-in user and can't reach those. A Windows service build would be needed for that.
- Android asks for screen-capture consent once each time you turn sharing on; a notification stays visible while it's on.
- macOS needs Screen Recording and Accessibility permission for Wheelhouse the first time.
- Linux hosting works on X11; Wayland sessions need the desktop portal and are not wired up yet.
