# Wheelhouse protocol

Wheelhouse has three layers:

1. **Account API** (HTTPS, JSON). Sign up, log in, register and manage devices.
2. **Signaling** (WebSocket). Presence, session requests, and relay of WebRTC offers, answers and ICE candidates between two devices of the same account.
3. **Session** (WebRTC, peer to peer, DTLS encrypted). One video track (the host's screen) and three data channels (`ctl`, `input`, `file`).

The server never sees screen content, keystrokes, clipboard data or files. Those travel only inside the encrypted WebRTC session. When a direct path is not possible, traffic goes through the TURN relay, which still only sees encrypted packets.

## Roles

- **Host**: the device being controlled. Shares its screen and accepts input.
- **Controller**: the device doing the controlling.

Every device has capabilities, declared when it registers:

| Platform | Controller | Host |
|---|---|---|
| Windows / macOS / Linux desktop app | yes | yes (full control) |
| Android app | yes | yes (full control, via Accessibility service) |
| iOS app | yes | view only (screen broadcast; Apple blocks remote input) |
| Web browser | yes | no |

## 1. Account API

Base path `/api`. User endpoints take `Authorization: Bearer <accessToken>`. Device endpoints take `Authorization: Device <deviceToken>`.

| Method | Path | Auth | Body | Returns |
|---|---|---|---|---|
| POST | `/auth/signup` | none | `{email, password, name}` | `{user, accessToken, refreshToken}` |
| POST | `/auth/login` | none | `{email, password}` | same |
| POST | `/auth/refresh` | none | `{refreshToken}` | same (refresh token rotates) |
| POST | `/auth/logout` | user | `{refreshToken}` | `{ok}` |
| GET | `/me` | user | | `{user}` |
| PATCH | `/me` | user | `{name}` or `{currentPassword, newPassword}` | `{user}` |
| POST | `/me/2fa/setup` | user | `{password}` | `{secret, otpauthUrl}` |
| POST | `/me/2fa/enable` | user | `{code}` | `{recoveryCodes, user}` |
| POST | `/me/2fa/disable` | user | `{password, code}` | `{user}` |
| GET | `/me/events` | user | | security activity log |
| GET | `/devices` | user or device | | `{devices, revokedKeys}`; devices carry `online`, `publicKey`, `trusted`, `endorsedBy`, `endorsement` |
| POST | `/devices` | user | `{name, platform, caps, publicKey}` | `{device, deviceToken, pairCode}`; trusted only if it's the account's first |
| POST | `/devices/:id/approve` | device (trusted) | `{signature}` over `wheelhouse/endorse/v1\|id\|publicKey` | `{device}` |
| PATCH | `/devices/self` | device | `{caps?, platform?, name?, requireApproval?, allowControl?}` | `{device}` |
| PATCH | `/devices/:id` | user | `{name?, requireApproval?, allowControl?}` | `{device}` |
| DELETE | `/devices/:id` | user, or the device itself | | `{ok}` (revokes token, drops socket; key kept as a tombstone) |
| GET | `/sessions` | user | | recent session audit log |
| GET | `/ice` | user or device | | `{iceServers}` |

Access tokens last 15 minutes. Refresh tokens last 60 days and rotate on every use. Device tokens do not expire; they are revoked by deleting the device. Only hashes of refresh and device tokens are stored.

`caps` object:

```json
{ "host": true, "control": true, "input": "desktop", "clipboard": true, "files": true, "apps": true }
```

`input` is `"desktop"` (mouse and keyboard), `"touch"` (gestures and navigation keys) or `"none"` (view only).

## 2. Signaling

`wss://<server>/ws?token=<deviceToken>` (browsers can also send the token as the first message: `{type:"auth", token}`).

All messages are JSON with a `type` field.

### Server to device

| type | fields | when |
|---|---|---|
| `hello` | `device`, `devices[]`, `iceServers[]` | right after auth |
| `presence` | `deviceId`, `online` | another device of the account connects or disconnects |
| `devices.changed` | | a device was added, renamed or removed |
| `session.incoming` | `sessionId`, `from{id,name,platform}`, `mode` | a controller wants this host |
| `session.pending` | `sessionId`, `to` | request delivered to the host |
| `session.accepted` | `sessionId` | host accepted; wait for its offer |
| `session.rejected` | `sessionId`, `reason`, `message?` | host declined, or is offline / busy, or the plan's session limit is reached (`plan_sessions`) |
| `session.end` | `sessionId`, `reason` | the other side ended or dropped, or the plan's time limit ran out (`plan-time-limit`) |
| `session.notice` | `sessionId`, `code`, `minutesLeft` | `ending_soon`: the plan's time limit ends the session in a few minutes |
| `account.changed` | | the account's plan changed; fetch `/api/me` |
| `signal` | `sessionId`, `data` | relayed SDP or ICE from the peer |
| `error` | `code`, `message`, `ref?` | |
| `revoked` | | this device was removed from the account |
| `device.pending` | `device` | a new device on the account needs approval |
| `device.trusted` | | this device was just approved |

### Device to server

| type | fields |
|---|---|
| `session.request` | `to`, `mode` (`control` or `view`) |
| `session.accept` | `sessionId` |
| `session.reject` | `sessionId`, `reason` |
| `session.end` | `sessionId`, `reason?` |
| `signal` | `sessionId`, `data` |
| `ping` | (server answers `pong`) |

Rules the server enforces:

- Both devices must belong to the same account.
- The target must be online, have `caps.host`, and have `allowControl` on.
- `signal` is relayed only between the two members of an accepted session.
- A pending request expires after 45 seconds.
- The account's plan caps sessions open at once (pending or active), and on Free ends each session after 60 minutes (see `server/src/plans.js`).
- When either device disconnects, the other receives `session.end`.

### Session start

```
Controller               Server                 Host
  session.request  --->
                         session.incoming ---->
  <--- session.pending
                                          (approval prompt if requireApproval)
                         <--- session.accept
  <--- session.accepted
                         <--- signal{offer}     (host creates offer: video track + 3 data channels)
  <--- signal{offer}
  signal{answer}  --->   signal{answer} ---->
  signal{candidate} <-->  relayed both ways
```

`signal.data` is either `{sdp: {type, sdp}, sig}` or `{candidate: RTCIceCandidateInit}`. `sig` is the sender's Ed25519 signature over `wheelhouse/dtls/v1|<sessionId>|<offer|answer>|<sorted DTLS fingerprints>`; the receiver verifies it before using the SDP (see SECURITY.md). Sessions only run between trusted devices.

## 3. Session data channels

The host opens all three when it creates the offer.

| label | options | content |
|---|---|---|
| `ctl` | reliable, ordered | JSON: hello, RPC requests and responses, events |
| `input` | reliable, ordered | JSON: input events |
| `file` | reliable, ordered, binary | file transfer frames |

### `ctl`

Host sends on open:

```json
{"t":"hello","platform":"windows","name":"Athul-Laptop","caps":{...},"screen":{"id":"0","w":1920,"h":1080}}
```

RPC request: `{"t":"req","id":7,"m":"fs.list","p":{"path":"C:\\Users"}}`
RPC response: `{"t":"res","id":7,"ok":true,"r":{...}}` or `{"t":"res","id":7,"ok":false,"e":"message"}`
Event: `{"t":"evt","e":"screen","r":{"id":"1","w":2560,"h":1440}}`

| method | params | result | hosts |
|---|---|---|---|
| `clip.get` | | `{text?, png?}` (png is base64) | desktop, android*, ios* |
| `clip.set` | `{text}` or `{png}` | `{}` | desktop, android*, ios* |
| `fs.roots` | | `[{name, path}]` | desktop, android, ios |
| `fs.list` | `{path}` | `{path, parent, entries:[{name, path, dir, size, mtime}]}` | desktop, android, ios |
| `fs.open` | `{path}` | `{}` (opens with default app on host) | desktop, android |
| `fs.download` | `{path}` | `{xid, name, size}` then binary frames | desktop, android, ios |
| `fs.upload` | `{dir, name, size}` | `{xid}`; controller then sends frames | desktop, android, ios |
| `apps.list` | | `[{id, name}]` | desktop, android |
| `apps.open` | `{id}` | `{}` | desktop, android |
| `screen.list` | | `[{id, name, w, h, primary}]` | desktop |
| `screen.select` | `{id}` | `{id, w, h}` | desktop |
| `quality.set` | `{maxBitrate?, maxFps?}` | `{}` | all hosts |
| `power.lock` | | `{}` (locks the host) | desktop |

\* Android and iOS only allow clipboard access while the app is in the foreground.

Events from host: `screen` (capture source or size changed), `fx.saved` `{xid, path}` (upload finished), `fx.error` `{xid, e}`.

### `input`

Coordinates are normalized to 0..1 over the shared screen, so controller and host resolution never need to match.

Desktop hosts (`caps.input = "desktop"`):

| t | fields |
|---|---|
| `mm` | `x, y` mouse move (absolute) |
| `md` / `mu` | `b` (0 left, 1 middle, 2 right) |
| `wh` | `dx, dy` scroll, in pixels |
| `kd` / `ku` | `code` (KeyboardEvent.code), `key` |
| `text` | `s` (types a string, any language) |

Touch hosts (`caps.input = "touch"`):

| t | fields |
|---|---|
| `tap` | `x, y` |
| `long` | `x, y` |
| `swipe` | `x1, y1, x2, y2, ms` |
| `nav` | `a`: `back`, `home`, `recents`, `notifications` |
| `text` | `s` (inserted into the focused field) |
| `key` | `code`: `Backspace`, `Enter` |

A controller using a mouse on a touch host sends `tap` for a click, `long` for a right click and `swipe` for a drag. A controller using touch on a desktop host works as a trackpad (one finger moves, tap clicks, two-finger tap right clicks, two-finger drag scrolls) or in direct mode (tap where you want to click).

### `file`

Each binary frame is `[uint32 xid, big endian][payload]`, payload up to 16 KB. A transfer is complete when the receiver has `size` bytes. Senders pause when `bufferedAmount` passes 1 MB and resume on `bufferedamountlow`.
