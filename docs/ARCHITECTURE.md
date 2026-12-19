# LanVault Architecture — Phase 1

## Product model

LanVault is a single Windows desktop application. The PC hosts a local Fastify server and serves a mobile web app to the phone browser. No cloud service, STUN/TURN, UPnP, or mobile store install is required.

```
Phone browser  --HTTP/WS (LAN only)-->  Windows host
                                         ├─ Fastify API
                                         ├─ WebSocket hub
                                         ├─ Share sandbox
                                         ├─ Chunked transfer engine
                                         └─ Electron shell (Phase 3)
```

## Folder tree

```
LanVault/
├── package.json
├── tsconfig.json
├── tsconfig.server.json
├── vitest.config.ts
├── README.md
├── docs/
│   └── ARCHITECTURE.md
├── src/
│   ├── shared/
│   │   ├── constants.ts
│   │   ├── errors.ts
│   │   ├── types.ts
│   │   ├── api-contract.ts
│   │   └── ws-contract.ts
│   ├── server/
│   │   ├── index.ts
│   │   ├── app.ts
│   │   ├── standalone.ts
│   │   ├── config.ts
│   │   ├── pair-page.ts
│   │   ├── firewall.ts
│   │   ├── network/
│   │   │   ├── private-ip.ts
│   │   │   ├── adapters.ts
│   │   │   └── lan-filter.ts
│   │   ├── security/
│   │   │   ├── tokens.ts
│   │   │   ├── safe-resolve-path.ts
│   │   │   ├── sessions.ts
│   │   │   └── tls.ts
│   │   ├── shares/
│   │   │   ├── share-registry.ts
│   │   │   ├── permissions.ts
│   │   │   └── listing.ts
│   │   ├── transfer/
│   │   │   ├── range.ts
│   │   │   ├── range-download.ts
│   │   │   ├── chunked-upload.ts
│   │   │   └── zip-stream.ts
│   │   ├── media/mime.ts
│   │   ├── audit/audit-log.ts
│   │   ├── clipboard/clipboard-store.ts
│   │   ├── websocket/hub.ts
│   │   ├── middleware/auth.ts
│   │   └── store/persist.ts
│   ├── electron/          # Phase 3
│   ├── desktop/           # Phase 3 React host console
│   ├── mobile/            # Phase 4 PWA
│   └── cast/              # Phase 5 WindowCastModule
└── tests/
    ├── helpers.ts
    ├── lan-filter.test.ts
    ├── safe-resolve-path.test.ts
    ├── range.test.ts
    └── transfer-engine.test.ts
```

## Runtime dependencies

| Package | Role |
| --- | --- |
| `fastify` | HTTP API and static/PWA hosting |
| `@fastify/cookie` | HttpOnly session cookies |
| `ws` | Local WebSocket signaling and live progress |
| `archiver` | On-the-fly folder ZIP streaming |
| `qrcode` | Pairing QR generation |
| `selfsigned` | Optional local TLS certificate |
| `electron` | Desktop shell (Phase 3) |
| `react`, `tailwindcss`, `vite` | Desktop + mobile UI (Phases 3–4) |
| `electron-builder` | Portable Windows `.exe` (Phase 6) |

## Data models

### ShareRecord (server-only)

| Field | Meaning |
| --- | --- |
| `shareId` | Opaque UUID exposed to phones |
| `displayName` | User-facing folder label |
| `canonicalRoot` | `fs.realpathSync.native()` result; never sent to phones |
| `permission` | `read-only` \| `drop-box` \| `read-write` |
| `allowDeleteRename` | Extra flag, valid only for `read-write` |
| `expiresAt` | Temporary share deadline, or `null` |

### SessionRecord

| Field | Meaning |
| --- | --- |
| `sessionId` | Secret cookie value |
| `deviceId` | Public device identifier |
| `deviceName` / `userAgent` / `remoteIp` | Shown on the host approval dialog |
| `lastSeenAt` | Idle-timeout clock |

### UploadSession

4 MB chunks, per-chunk SHA-256, resume via `receivedChunks`, conflict modes `keep-both` \| `overwrite` \| `skip`.

### PublicShare (mobile)

Contains `shareId`, `displayName`, permission flags, and expiry. It never contains `canonicalRoot`.

## Permission matrix

| Mode | List | Download/stream | Upload | Mkdir | Delete/Rename |
| --- | --- | --- | --- | --- | --- |
| Read-Only | yes | yes | no | no | no |
| Drop-Box | no | no | yes | yes | no |
| Read-Write | yes | yes | yes | yes | only if checkbox enabled |

## HTTP contract

Mobile routes require the `lanvault_session` cookie except pairing and health.

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/api/health` | LAN | Liveness |
| GET | `/api/pair/info` | LAN | Pairing window metadata |
| POST | `/api/pair/request` | LAN | Submit QR token or PIN |
| GET | `/api/pair/status/:requestId` | LAN + same IP | Poll approval; sets cookie |
| GET | `/api/session/me` | session | Current device |
| POST | `/api/session/logout` | session | Drop cookie |
| GET | `/api/shares` | session | Public share list |
| GET | `/api/shares/:shareId/list?path=` | session | Directory listing |
| GET | `/api/shares/:shareId/file?path=` | session | Inline stream with Range |
| GET | `/api/shares/:shareId/preview?path=` | session | Same as file, inline |
| GET | `/api/shares/:shareId/download?path=` | session | Attachment download |
| GET | `/api/shares/:shareId/zip?path=` | session | Streaming ZIP |
| POST | `/api/shares/:shareId/mkdir` | session | Create folder |
| POST | `/api/shares/:shareId/rename` | session | Rename if allowed |
| DELETE | `/api/shares/:shareId/entry?path=` | session | Delete if allowed |
| POST | `/api/uploads/init` | session | Start/resume chunked upload |
| GET | `/api/uploads/:uploadId` | session | Received chunk bitmap |
| PUT | `/api/uploads/:uploadId/chunks/:index` | session | Raw chunk + `X-Chunk-SHA256` |
| POST | `/api/uploads/:uploadId/complete` | session | Assemble on disk |
| DELETE | `/api/uploads/:uploadId` | session | Abort |
| GET/POST | `/api/clipboard` | session | LAN clipboard |
| GET/POST/DELETE | `/api/notes` | session | Quick notes |

Desktop routes require loopback **and** `x-lanvault-desktop-token`:

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/desktop/state` | Console snapshot, including real share roots |
| GET | `/api/desktop/adapters` | Bindable local IPv4 adapters |
| GET | `/api/desktop/qr` | Pairing URL, PIN, QR data URL |
| POST | `/api/desktop/pair/approve` | Grant session |
| POST | `/api/desktop/pair/deny` | Reject device |
| POST | `/api/desktop/devices/:deviceId/disconnect` | Instant disconnect |
| POST | `/api/desktop/panic` | Kill switch |
| POST/PATCH/DELETE | `/api/desktop/shares` | Folder manager |
| GET | `/api/desktop/audit` | Searchable audit log |
| GET | `/api/desktop/firewall` | Private-profile firewall commands |

## WebSocket contract

`GET /ws`

- Mobile: session cookie
- Desktop: loopback + desktop token

Client messages: `ping`, `clipboard:set`, `cast:signal`, `cast:stop`

Server messages: `hello`, `pong`, `session:revoked`, `shares:updated`, `devices:updated`, `pair:request`, `pair:resolved`, `transfer:progress`, `clipboard:updated`, `notes:updated`, `audit:event`, `server:panic`, `cast:signal`, `cast:state`, `error`

Casting messages are rejected while `windowCastEnabled` is false.

## Transfer rules

- Downloads use `fs.createReadStream` and honor a single `Range` with `206 Partial Content`.
- ZIP downloads pipe `archiver` directly to the response. No temp archive is written.
- Uploads are 4 MB chunks written to `%DATA%\uploads\<uploadId>\chunk-XXXXXX.part`, then concatenated to a `.lanvault-partial-*` file and renamed into the share.
- Full files are never buffered in memory.

## Bind model

The host selects one local IPv4 adapter (Wi-Fi, Ethernet, or Windows hotspot `192.168.137.1`). LanVault binds that address for phones and also binds `127.0.0.1` for the desktop console. It never binds `0.0.0.0`.
