# Wheelhouse

Control your laptop from your phone, and your phone from your laptop. People sign up, add their computers and phones to one account, and open any of their devices from any other: see the screen, take control, copy text across, move files and open apps. Every session is encrypted end to end and both devices prove their identity before anything is shown.

Private repository. Copyright © 2026 Athul Iyju Jacob. All rights reserved.

## What's in the box

| Folder | What it is | Built with |
|---|---|---|
| `server/` | Accounts, devices, approvals, signaling, TURN credentials, and it serves the web app | Node 22, Express 5, `ws`, built-in SQLite |
| `web/` | Web app: sign-up, device list, approvals, settings, and the full remote viewer. Works in any modern browser and is bundled into the desktop app | Vanilla JS modules, no build step |
| `desktop/` | Windows, macOS and Linux app. Can be opened and fully controlled from your other devices, even with its window closed, and can open them | Electron 45, nut-js |
| `mobile/` | Android and iPhone app. Controls your computers; Android phones can also be controlled; iPhones can share their screen to view | Flutter 3.50, flutter_webrtc |
| `deploy/` | Docker Compose for a single server: Wheelhouse + Caddy (HTTPS) + coturn (relay) | |
| `e2e/` | End-to-end tests driving real browsers and the real desktop app | Python Playwright |
| `docs/` | Protocol, security design, deployment and app store notes | |

## What each device can do

| | Open other devices | Be opened | Remote input on it | Clipboard | Files | Launch apps |
|---|---|---|---|---|---|---|
| Windows / macOS / Linux app | Yes | Yes | Mouse and keyboard | Both ways, text and images | Browse, download, upload, open | Yes |
| Android app | Yes | Yes | Tap, long press, swipe, back/home/recents, typing | Both ways (while open) | Browse, download, upload, open | Yes |
| iPhone / iPad app | Yes | View only | Not possible on iOS (Apple doesn't allow it for any app) | Both ways (while open) | Wheelhouse folder | No |
| Any browser | Yes | No | | | | |

## Security in one paragraph

Screens, input, clipboard and files go straight between your two devices over WebRTC (DTLS 1.2+/SRTP). Every device creates its own Ed25519 key that never leaves it (Windows DPAPI / macOS Keychain / Android Keystore / iOS Keychain / non-extractable WebCrypto key). Before a session starts, each side signs its DTLS certificate fingerprint with that key and checks the other's signature against a key it has pinned, so the signaling server cannot sit in the middle. A new device only joins after you approve it from a device you already trust, comparing an 8-digit code on both screens; that approval is a signature the server cannot forge. Passwords use scrypt, sessions use rotating refresh tokens, two-step sign-in (TOTP + recovery codes) is built in, TOTP seeds are encrypted at rest with AES-256-GCM, and login is rate-limited. Details: [docs/SECURITY.md](docs/SECURITY.md).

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

- **Server**: [docs/DEPLOY.md](docs/DEPLOY.md). One VPS, `docker compose up -d`.
- **Desktop installers**: `npm run dist:win` (NSIS installer), `dist:mac`, `dist:linux`. Set the server in `desktop/app-config.json` first. Code signing notes in [docs/DESKTOP.md](docs/DESKTOP.md).
- **Mobile**: [docs/MOBILE.md](docs/MOBILE.md), including the Xcode steps for the iPhone screen broadcast extension and the Play Store declarations for the accessibility service.

## Known limits

- Windows reserves Ctrl+Alt+Del, the sign-in screen and UAC prompts; the desktop app runs as the signed-in user and can't reach those. A Windows service build would be needed for that.
- Android asks for screen-capture consent once each time you turn sharing on; a notification stays visible while it's on.
- macOS needs Screen Recording and Accessibility permission for Wheelhouse the first time.
- Linux hosting works on X11; Wayland sessions need the desktop portal and are not wired up yet.
