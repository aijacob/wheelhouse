<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg">
    <img src="docs/images/logo-light.svg" alt="Wheelhouse" width="340">
  </picture>
</p>

<p align="center">
  <strong>Your laptop from your phone, and your phone from your laptop.</strong><br>
  Remote control for Windows, macOS, Linux, Android and iPhone, encrypted end to end.
</p>

<p align="center">
  <a href="https://github.com/aijacob/wheelhouse/actions/workflows/ci.yml"><img src="https://github.com/aijacob/wheelhouse/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <img src="https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20Android%20%7C%20iOS%20%7C%20web-16232a" alt="Platforms: Windows, macOS, Linux, Android, iOS, web">
  <img src="https://img.shields.io/badge/ads-none-8a5f22" alt="No ads">
</p>

<p align="center">
  <img src="docs/images/hero.png" alt="A phone running Wheelhouse in front of a laptop. The phone shows the laptop's desktop, and a banner on the laptop reads Controlled from Pixel 9." width="880">
</p>

Sign up once and add your computers and phones to your account. Any of them can open any other: see the screen, take the mouse and keyboard, move files across, copy text both ways or start an app. The picture and your input travel directly between the two devices, and each one proves who it is before a single frame is shown.

## What you can do

**Take over a computer from your phone.** The phone works as a trackpad: drag to move the pointer, tap to click. Touch mode lets you tap exactly where you want instead. The keyboard panel covers typing and special keys, and zoom helps with small text.

**Open your phone from your computer.** Android phones can be fully controlled with the mouse and keyboard, plus back, home and recents buttons. iPhones can share their screen to watch, since iOS doesn't let any app control the phone.

**Move files and text.** Browse folders on the other device, download, upload, or drop files onto the remote screen. The clipboard syncs both ways, text and images included.

**Start apps remotely.** Search the other device's installed apps and open one with a tap.

**Use the whole desk.** Switch between monitors or lock the remote computer when you're done. On mobile data, Data saver keeps the picture moving at under 1 Mbit/s.

**Reach a computer that's left alone.** The desktop app keeps running in the tray, so the computer can be opened with its window closed. Whoever sits at it is asked first unless you turn that off for your own computers, and sees a banner with an End session button for as long as you're connected.

## A look around

<table>
  <tr>
    <td width="50%"><img src="docs/images/screens/devices.png" alt="Device list with five devices online"><br><sub>Every device on your account, with its status and what it can do.</sub></td>
    <td width="50%"><img src="docs/images/screens/approve.png" alt="Approval dialog showing an 8-digit code"><br><sub>New devices join only when you approve them and the codes match on both screens.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/images/screens/files.png" alt="Remote session with the file panel open"><br><sub>Files on the remote computer, next to its screen.</sub></td>
    <td><img src="docs/images/desktop-prompt.png" alt="A prompt on the computer: Pixel 9 wants to connect, with Decline and Allow buttons"><br><sub>The computer asks before anyone takes over, and declines on its own after 40 seconds.</sub></td>
  </tr>
</table>

<table>
  <tr>
    <td width="33%"><img src="docs/images/screens/phone-devices.png" alt="Device list on a phone"></td>
    <td width="33%"><img src="docs/images/screens/phone-awaiting.png" alt="A phone waiting for approval, showing its code"></td>
    <td width="33%"><img src="docs/images/screens/phone-viewer.png" alt="A phone controlling a laptop"></td>
  </tr>
  <tr>
    <td colspan="3"><sub>On a phone: your devices, a new phone waiting for approval, and a laptop opened from the phone.</sub></td>
  </tr>
</table>

<table>
  <tr>
    <td width="50%"><img src="docs/images/screens/pricing.png" alt="Pricing page with Free, Plus and Pro plans"><br><sub>Three plans, all with the full app.</sub></td>
    <td width="50%"><img src="docs/images/screens/settings.png" alt="Account and security settings"><br><sub>Account and security: password, two-step sign-in, plan and devices.</sub></td>
  </tr>
</table>

## Platforms

| | Open other devices | Be opened | Remote input on it | Clipboard | Files | Launch apps |
|---|---|---|---|---|---|---|
| Windows, macOS, Linux app | Yes | Yes | Mouse and keyboard | Both ways, text and images | Browse, download, upload, open | Yes |
| Android app | Yes | Yes | Tap, long press, swipe, back, home, recents, typing | Both ways (while open) | Browse, download, upload, open | Yes |
| iPhone and iPad app | Yes | View only | Not possible on iOS (Apple doesn't allow it for any app) | Both ways (while open) | Wheelhouse folder | No |
| Any browser | Yes | No | | | | |

## Privacy and security

Screens, input, clipboard and files go straight between your two devices over WebRTC (DTLS 1.2+ and SRTP). When a direct path isn't possible, a relay passes the traffic along still encrypted, so it can't read it either.

Every device creates its own Ed25519 key, kept in the Windows DPAPI store, the macOS or iOS Keychain, the Android Keystore, or a non-extractable WebCrypto key in the browser. Before a session starts, each side signs its DTLS certificate fingerprint with that key and checks the other's signature against a key it has pinned, so the signaling server can't sit in the middle. A new device only joins after you approve it from a device you already trust, and that approval is a signature the server can't forge.

On the server, passwords are hashed with scrypt, refresh tokens rotate on every use, two-step sign-in (TOTP with recovery codes) is built in, and every route is rate limited. If you lose every approved device, a replacement waits 24 hours before it's trusted, which gives you time to notice a stolen password. The full design is in [docs/SECURITY.md](docs/SECURITY.md) and the wire protocol in [docs/PROTOCOL.md](docs/PROTOCOL.md).

## Plans

| | Free | Plus | Pro |
|---|---|---|---|
| Price | $0 | $2.49 a month or $24 a year | $4.99 a month or $48 a year |
| Devices | 3 | 10 | 50 |
| Sessions at once | 1 | 3 | 10 |
| Session length | Up to 60 minutes, reconnect any time | No limit | No limit |
| Business use | | | Yes |

Every plan has the full app and none of them show ads. Billing runs through Paddle on the web and through the App Store and Google Play in the phone apps. If you run your own server, `DEFAULT_PLAN` decides what every account gets; setup is in [docs/DEPLOY.md](docs/DEPLOY.md#paid-plans-paddle).

## Get the apps

Desktop installers (Windows `.exe`, macOS `.dmg`, Linux AppImage and `.deb`) and the Android `.apk` are built by the [release workflow](.github/workflows/release.yml) and attached to [Releases](https://github.com/aijacob/wheelhouse/releases). The iPhone app is built from `mobile/` with Xcode; [docs/MOBILE.md](docs/MOBILE.md) has the steps.

## Run it locally

```bash
# 1. server and web app on http://localhost:8080
cd server && npm install && npm start

# 2. desktop app pointed at your local server (Windows: PowerShell or Git Bash)
cd desktop && npm install && npm run dev

# 3. phone app (Android device or emulator; use your computer's LAN IP)
cd mobile && flutter run --dart-define=WHEELHOUSE_SERVER=http://192.168.1.20:8080
```

Sign up in the browser first. That browser becomes your first trusted device. Then sign in on the desktop app and approve it from the browser by matching the code.

## Tests

```bash
cd server && npm test                    # API, signaling, plans and billing
cd desktop && npm test                   # key mapping, safe file names, transfers
node --test web/test/*.test.mjs          # chain of trust: forged approvals, swapped keys, MITM fingerprints
cd mobile && flutter test                # crypto parity with the server, plans
python3 e2e/run_e2e.py                   # two browsers: sign-up, approval, control, clipboard, files, phone layout
python3 e2e/run_desktop_e2e.py           # the real Electron app under Xvfb: real screen capture and pointer
```

The screenshots in this README come from the real app: `python3 e2e/readme_shots.py` takes them and `python3 e2e/demo/compose.py` builds the pictures above.

## Ship it

The server runs on one VPS with `docker compose up -d`; [docs/DEPLOY.md](docs/DEPLOY.md) has the steps. Installers and code signing are covered in [docs/DESKTOP.md](docs/DESKTOP.md), and releasing to people and the app stores in [docs/PUBLISH.md](docs/PUBLISH.md). The mobile guide, [docs/MOBILE.md](docs/MOBILE.md), includes the Xcode steps for the iPhone screen broadcast extension and the Play Store declarations for the accessibility service.

## What's in the repository

| Folder | What it is | Built with |
|---|---|---|
| `server/` | Accounts, devices, approvals, signaling, relay credentials and billing. Also serves the web app | Node 22, Express 5, `ws`, built-in SQLite |
| `web/` | Web app: sign-up, devices, approvals, settings and the remote viewer. Bundled into the desktop app too | Plain JavaScript modules, no build step |
| `desktop/` | Windows, macOS and Linux app | Electron, libnut |
| `mobile/` | Android and iPhone app | Flutter, flutter_webrtc |
| `deploy/` | Docker Compose for one server: Wheelhouse, Caddy for HTTPS and coturn for relaying | |
| `e2e/` | End-to-end tests driving real browsers and the real desktop app | Python, Playwright |
| `docs/` | Protocol, security design, deployment and publishing guides | |

## Known limits

- Windows reserves Ctrl+Alt+Del, the sign-in screen and UAC prompts. The desktop app runs as the signed-in user and can't reach those; that would need a Windows service build.
- Android asks for screen-capture consent each time you turn sharing on, and a notification stays visible while it's on.
- macOS needs Screen Recording and Accessibility permission for Wheelhouse the first time.
- Linux hosting works on X11. Wayland sessions need the desktop portal, which isn't wired up yet.

## License

Copyright © 2026 Athul Iyju Jacob. The source is public to read, but no open-source license has been granted yet, so all rights are reserved.
