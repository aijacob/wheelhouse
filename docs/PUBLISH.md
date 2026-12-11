# Publishing Wheelhouse

How to get Wheelhouse from this repo to people: the server, the PC installers, Google Play and the App Store. Steps are in the order they depend on each other.

## 1. Put the server online

Nothing works until `https://wheelhouse.oldport.ae` answers, because every app signs in there. Follow [DEPLOY.md](DEPLOY.md): a small VPS with Docker, an `A` record for `wheelhouse` (and the TURN host) pointing at it, then `docker compose up -d --build`. Check `https://wheelhouse.oldport.ae/healthz` returns `{"ok":true}`.

Apple and Google both review with the live server, so it must be up before you submit.

## 2. PC installers

| File | For |
|---|---|
| `Wheelhouse-Setup-<version>-x64.exe` | Windows 10 and 11 (also runs on Windows on Arm) |
| `Wheelhouse-<version>-mac-universal.dmg` | macOS 11+, Intel and Apple silicon |
| `Wheelhouse-<version>-linux-x86_64.AppImage` | Any 64-bit Linux desktop |
| `Wheelhouse-<version>-linux-amd64.deb` | Ubuntu, Debian, Mint |

Build them locally (`npm run dist:win`, `dist:mac`, `dist:linux` in `desktop/`) or let GitHub build all of them: push a tag, or open Actions, Release, Run workflow and enter the version. The **Release** workflow attaches every installer to a draft GitHub release.

```bash
git tag v1.0.0 && git push origin v1.0.0
```

The repo is public, so anyone can download a published release's files. Publish the draft release when the server is live. The server can also hand out the installers itself: copy them into `deploy/downloads/`; it serves them at `/downloads/`, and `/download` sends each visitor to the right one (set the `DOWNLOAD_*_URL` variables in `.env`, or point them at the release files).

**Signing.** Unsigned installers work, but:

- **Windows** shows a SmartScreen warning ("Windows protected your PC") until enough people install the file. Signing removes it. The cheapest route is Azure Trusted Signing; set the `AZURE_*` secrets below and the workflow signs the installer.
- **macOS** refuses to open an unsigned app with a double-click (right-click, Open works). For a normal install you need a Developer ID Application certificate (Apple Developer Program) and notarisation, which the workflow does when the `MAC_*` and `APPLE_API_*` secrets are set.

## 3. Google Play

1. Create a Google Play developer account as an organisation (Old Port Solutions LLC) and verify it.
2. Create the app with package name `ae.oldport.wheelhouse`.
3. Create an upload key once and keep it safe:
   ```bash
   keytool -genkey -v -keystore upload.jks -keyalg RSA -keysize 2048 -validity 10000 -alias upload
   ```
   Store it, its passwords and alias as the `ANDROID_*` secrets. Let Play App Signing manage the app signing key.
4. Set up the subscriptions and notifications as in [DEPLOY.md](DEPLOY.md#in-app-purchases-iphone-and-android).
5. Fill in the store listing (text below), the Data safety form, content rating and target audience.
6. **Accessibility declaration.** Wheelhouse uses an AccessibilityService to perform taps and gestures sent from your other devices. Play requires a declaration and a short video showing why: record turning on remote input in Settings and controlling the phone from a computer.
7. **Foreground service declaration** for `mediaProjection` (screen sharing during a session).
8. **All files access.** The app asks for `MANAGE_EXTERNAL_STORAGE` so other devices can browse and fetch files on the phone. Google allows it only for a short list of uses (file managers, backup, device-to-device transfer and a few others) and asks for a declaration. If Google refuses it, remove the permission from `AndroidManifest.xml`: the phone can still send files chosen with the system picker and receive files into Wheelhouse's own folder, but other devices won't be able to browse its storage.
9. Push a tag. With `PLAY_SERVICE_ACCOUNT_JSON` set, the workflow uploads the app bundle to the internal testing track. Promote it to closed testing, then production. New personal developer accounts must run a closed test with testers for 14 days first; organisation accounts don't.

## 4. App Store (iPhone and iPad)

1. Enrol in the Apple Developer Program as an organisation (needs a D-U-N-S number for Old Port Solutions LLC).
2. In Certificates, Identifiers and Profiles, the App IDs `ae.oldport.wheelhouse` and `ae.oldport.wheelhouse.broadcast` are registered with the App Group `group.ae.oldport.wheelhouse`. In App Store Connect, create the app with bundle ID `ae.oldport.wheelhouse` (the name "Wheelhouse" is taken on the App Store, so pick another listing name; the home screen still shows Wheelhouse).
3. Subscriptions and notifications as in [DEPLOY.md](DEPLOY.md#in-app-purchases-iphone-and-android).
4. Build: on a Mac, `flutter build ipa` in `mobile/`, then upload with Xcode or Transporter. Or set the `APPLE_*` secrets and the repository variable `IOS_RELEASE=true`, and the workflow archives and uploads to TestFlight.
5. Fill in the listing (below), App Privacy, age rating (4+), and the review notes.
6. **Review needs a working account and something to connect to.** Create a demo account on the live server and keep a computer signed in to it and online during review (a small cloud VM running the Linux app is enough). Put the account and these steps in the review notes:

> Sign in with the demo account. "Demo computer" in the device list is a computer we keep online. Tap it, tap Connect to see and control its screen. To try sharing this iPhone's screen, open Settings, Share this screen. Plans can be bought in Settings, See plans (sandbox).

Wheelhouse mirrors the whole screen of a computer the person owns, so the extra rules for apps that stream specific software (guideline 4.2.7) don't apply. Account deletion is in Settings (guideline 5.1.1(v)).

## 5. Secrets for the Release workflow

Set these in GitHub, Settings, Secrets and variables, Actions. Each one is optional; without it, that part is skipped or built unsigned.

| Secret | Used for |
|---|---|
| `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_SIGNING_ENDPOINT`, `AZURE_SIGNING_ACCOUNT`, `AZURE_SIGNING_PROFILE` | Signing the Windows installer |
| `MAC_CERT_P12_BASE64`, `MAC_CERT_PASSWORD` | Developer ID Application certificate for the Mac app |
| `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`, `APPLE_API_KEY_BASE64` | App Store Connect API key: notarising the Mac app and uploading iPhone builds |
| `APPLE_TEAM_ID` | iPhone builds |
| `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD` | Signing the Android app |
| `PLAY_SERVICE_ACCOUNT_JSON` | Uploading to Google Play |

`base64 -i file` (macOS) or `base64 -w0 file` (Linux) turns a file into the text a secret needs.

## 6. Store listing text

**Name:** Wheelhouse (pick a longer App Store name; "Wheelhouse" alone is taken there)

**Subtitle (App Store, 30 characters):** Your computers, from your phone

**Short description (Play, 80 characters):** See and control your computers from your phone, and your phone from them.

**Promotional text (App Store):** Free for 3 devices. No ads on any plan.

**Description:**

Wheelhouse puts your computers and phones on one account so each can open the others.

From your phone, see your laptop's screen and use it: move the mouse with your finger, type, scroll, copy text across, send files both ways and open apps. From your computer, open your Android phone and control it with your mouse and keyboard, or watch your iPhone's screen.

Your screen, keystrokes and files go directly between your own devices, encrypted end to end. Each device has its own key and proves who it is before anything is shown, so even our server can't watch a session. A new device only joins your account when one you already use approves it by comparing a code.

- Control Windows, Mac and Linux computers from iPhone, Android or a browser
- Control Android phones from a computer
- View your iPhone or iPad screen from a computer
- Clipboard and file transfer in both directions
- Ask before every connection, or turn remote access off on any device
- Two-step sign-in and a list of every sign-in and session

Free covers 3 devices with sessions up to an hour. Plus and Pro add more devices, more sessions at once and no time limit. There are no ads on any plan.

**Keywords (App Store, 100 characters):** remote desktop,remote control,screen share,vnc,laptop,pc,mac,file transfer,clipboard,access

**Category:** Utilities (primary), Productivity (secondary)

**Support URL:** https://wheelhouse.oldport.ae · **Privacy policy:** https://wheelhouse.oldport.ae/privacy · **Terms (EULA):** https://wheelhouse.oldport.ae/terms

### App Privacy (App Store) and Data safety (Play)

From what the server stores (see the privacy policy):

| Data | Collected | Linked to the person | Used for tracking |
|---|---|---|---|
| Email address, name | Yes | Yes | No |
| User ID, device IDs (device names, public keys) | Yes | Yes | No |
| Purchase history (plan, subscription status) | Yes | Yes | No |
| IP address in sign-in activity | Yes | Yes | No |
| Screen content, keystrokes, files, clipboard | No: sent device to device, encrypted, never stored | | |
| Analytics, advertising data, location, contacts | No | | |

Purpose for all collected data: app functionality and account management (plus security for sign-in activity). Data is encrypted in transit, and people can delete their account and data in the app.

### Screenshots to take

On a phone (6.9" iPhone and a recent Android): the device list, a computer's screen being controlled, the file and clipboard panel, the Plans screen. On a computer (Play doesn't need these, the website does): the device list and the connection prompt.
