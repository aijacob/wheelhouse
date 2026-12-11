# Desktop app (Electron)

```bash
cd desktop
npm install
npm run dev        # against http://localhost:8080
npm start          # against desktop/app-config.json serverUrl
npm run dist:win   # Windows installer in desktop/dist/ (any OS with NSIS 3 installed)
```

## How it's put together

| File | Job |
|---|---|
| `src/main.js` | Tray, windows, the always-on signaling socket, accepting sessions, OS actions (clipboard, files, apps, lock) |
| `src/signal.js` | WebSocket with reconnect; reconnects on wake and unlock |
| `src/store.js` | Encrypted vault (safeStorage) for tokens, pinned keys and the device key |
| `src/host/input.js` | Mouse and keyboard injection with libnut (the native core of nut-js), strictly ordered, releases held keys when a session ends |
| `src/host/files.js` | Folder listing and transfers (never overwrites, `.part` files, safe names) |
| `src/host/apps.js` | Start Menu / Applications / .desktop scanning |
| `src/renderer/host.js` | Hidden per-session window: verifies the controller, captures the screen, runs the shared WebRTC host |
| `src/renderer/prompt.*`, `banner.*` | "Allow?" prompt and the "Controlled from…" banner |
| `src/preload*.cjs` | The only bridge between pages and Node, one per window type |

The shared web UI is copied into `web-bundle/` at build time (`npm run bundle-web`) and served from `wheelhouse://app`.

## Behaviour

- Closing the window keeps Wheelhouse in the tray so the computer stays reachable. Quit from the tray.
- Starts with Windows / at login by default (tray toggle), hidden in the tray.
- Tray toggles: Allow remote access, Ask before each connection.

## Signing before release

- **Windows**: the installer is packaged by `scripts/build-win.mjs` with `build/installer.nsi` (per-user install, no admin rights, Start menu and desktop shortcuts, an Apps and features entry). Sign it (the Release workflow can use Azure Trusted Signing) or SmartScreen will warn people. Remote-access tools without a signature are often flagged by antivirus.
- **macOS**: Developer ID signing and notarization (`APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`). On first use, people grant Screen Recording and Accessibility in System Settings.
- **Auto-update**: add `electron-updater` with a GitHub Releases or S3 feed when you publish the first version.
