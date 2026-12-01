# How SuperBox works

SuperBox is one product across every screen: an Electron desktop app for Windows (`x64` / `arm64`), macOS (Universal), and Linux (`x64` / `arm64`), an adaptive Android app (Phone, Tablet, Foldable, DeX, Chromebook), and an Android TV APK. All shells share the same interface contract, loopback API model, AI similarity engine, and offline player behavior.

```mermaid
flowchart LR
    UI["UI<br/>Electron renderer · Android WebView"]
    BFF["Loopback BFF<br/>127.0.0.1 · per-session token"]
    CAT["Catalogue adapters<br/>search · artwork · episodes"]
    AI["Offline AI<br/>q8 MiniLM · ONNX"]
    READ["Reader<br/>paged · vertical · drawer"]
    DL["Downloads<br/>MP4 ranges · HLS"]
    PLAYER["Player (2.5s HUD)<br/>MP4 · HLS · DASH"]
    SHIELD["Shield manager<br/>relay proof · failover"]
    EXIT["Verified exit<br/>relay or WARP"]
    STORE["Local state<br/>safe index · volatile More Content vault · files"]

    UI --> BFF
    BFF --> CAT
    BFF --> AI
    BFF --> READ
    BFF --> DL
    UI --> PLAYER
    CAT --> SHIELD
    DL --> SHIELD
    PLAYER --> SHIELD
    SHIELD --> EXIT
    BFF --> STORE
    DL --> STORE
```

## Process model

| Surface | Shell | Local server | Notes |
|---|---|---|---|
| Windows 10/11 | Electron 44, NSIS (`x64` / `arm64`) | `desktop/srv2.js` on `46901–46903` | Chromium session proxy + Node dispatcher + bundled `usque.exe` |
| macOS | Electron 44, Universal (`.dmg` / `.zip`) | same `srv2.js` | Verified relay fallback, `x64ArchFiles` universal ONNX packaging |
| Linux | Electron 44 (`x64` / `arm64` `.AppImage` / `.deb` / `.rpm` / `.tar.gz`) | same `srv2.js` | `--disable-dev-shm-usage`; verified relay fallback |
| Android Phone / Tablet / Chromebook | WebView + Java (`LAYER_TYPE_HARDWARE`) | `LocalServer.java` on `47821–47832` (HTTP/1.1 Keep-Alive) | Universal 4-ABI APK, `>=768px`/`>=1024px` breakpoints, pointer + `/` Esc shortcuts |
| Android TV | same WebView bundle | same `LocalServer.java` | Leanback entry, hybrid D-pad + Air-Mouse support, 10-foot CSS |

The renderer never talks to a catalogue or a media host directly. It asks the
loopback server, which adds the required headers, applies the active route, and
returns clean JSON or bytes. That keeps CORS, signed URLs and anti-bot headers
out of the UI.

## The loopback boundary

Desktop binds only to `127.0.0.1`. Android binds to loopback as well. On Android,
privileged routes (`/api/`, `/page`, `/extract`, `/tmdb/`, `/img`, `/stream`,
`/raw`, `/hls`, `/hlsseg`, `/dash`, `/dashseg`) require a token generated for the
current process. The server injects it into `index.html`, and a small fetch
wrapper signs every same-origin request before it leaves the WebView. Missing or
stale tokens receive `403`.

First-party JavaScript is obfuscated at build time and stored as AES-256-GCM
ciphertext (`SBX1` magic, 12-byte IV, 16-byte tag). The key lives in the generated
`BuildSecrets.java`; the server decrypts each asset in memory when the WebView
requests it. The packaged APK does not contain readable first-party scripts.

## Catalogue adapters

Catalogue names, endpoints and extraction rules are private build inputs. The
public repository documents the contract, not the providers:

- an adapter returns normalised items with a title, year, artwork, synopsis and
  a stable identifier;
- playback resolution returns either a direct media URL or an ordered ladder of
  candidates;
- every candidate is validated before it reaches the player;
- failures fall through to the next candidate or to the in-app web shell instead
  of leaving a dead button.

Search is scoped. The safe lane and the isolated lane use separate indexes, and adult
items are rejected from the safe store. The family UI displays only the neutral
**`More Content`** entry point; unlocking private sections requires entering the
fixed password (`superbox@123`, case-insensitive) and passing the 18+ age
confirmation in volatile RAM every single visit (auto-locking immediately when
returning to any family view or restarting).

## Stream sniffer and downloads

The sniffer watches media requests made by the app's own web shells. It records
the URL, media kind, page, and the headers a later request needs: `Referer`,
`Origin`, `Cookie` and `User-Agent`. The Downloads drawer lists candidates and
lets the user add one with a single tap.

The downloader is deliberately independent of the player:

- **MP4.** Probes `Content-Length` and `Accept-Ranges`, splits the file into
  ranges, races the tail so the index is available early, and writes chunks in
  order.
- **HLS.** Fetches the master playlist, selects a variant, downloads segments
  and keys, rewrites the playlist to local paths, and keeps init segments for
  reuse across resumes.
- **Pause and resume.** Progress is persisted with the manifest. A generation
  counter prevents an aborted run from overwriting newer progress. Resume
  continues from the recorded byte or segment, not from zero.
- **Two lanes.** Android uses the active proxy lane and a direct host lane; the
  desktop uses the VPN dispatcher and a direct agent. The lane is chosen per
  host, so a CDN that rejects VPN egress still downloads.
- **Offline server.** Completed files are served from `/offline/<id>/<file>` with
  HTTP `206` and `Content-Range`, so the player can seek without a network.

Downloads are written under the app's private files directory. Deleting a queue
item removes its manifest, chunks and completed file.

## Player

The player is a native `<video>` element with a custom control layer, not a
third-party embed.

- Gestures: horizontal drag seeks, vertical drag on the left changes brightness,
  vertical drag on the right changes volume, double-tap toggles play.
- Audio: volume boost up to 200% through WebAudio, mute, and audio-track choice.
- Video: aspect fit/fill/zoom/stretch, rotate, lock, night filter, playback
  speed, A–B loop, sleep timer, screenshot, PiP and background audio.
- Subtitles: embedded tracks plus a local `.srt`/`.vtt` file, with size and delay
  controls.
- Navigation: next/previous episode, quality ladder, and a keyboard map that
  also serves Android TV D-pad events.
- Fullscreen: a true edge-to-edge stage. The top and bottom HUD fade out and wake
  on pointer movement, a tap, or a remote key.

On Android, playback of a downloaded file bypasses the proxy wrappers and reads
the local `/offline/` URL directly. PiP uses `PictureInPictureParams`; background
audio keeps the media session alive when the activity pauses.

## The Shield

The Shield is a routing manager with two exits:

1. **Verified relay.** Public SOCKS5 and HTTP relays are discovered per country,
   tested concurrently, and accepted only when two independent HTTPS endpoints
   report the same egress IP and the expected country. A relay that rewrites
   traffic is rejected. Healthy candidates are cached per country; a watchdog
   rotates when the active relay stops answering.
2. **WARP fallback.** On Windows and Android the app can start its bundled
   Cloudflare WARP client. WARP is anycast, so the UI reports the actual egress
   and never promises a country it cannot prove. Linux builds ship no WARP
   binary and go straight to a verified relay.

Turning the Shield off removes the Chromium proxy rules, the Node dispatcher and
the Android proxy target, returning traffic to the system route. The app does not
log browsing history.

## Local state

| Store | Contents | Isolation |
|---|---|---|
| Safe index | embeddings for public catalogue items | separate vector file |
| 18+ vault | adult catalogue embeddings | separate file, age-gated |
| Downloads | manifests, chunks, completed media | app-private files |
| Settings | theme, region, player prefs | local only |
| Cache | artwork, pages, relay candidates | bounded, clearable |

There is no account, no telemetry endpoint and no cloud inference call. The ONNX
model and tokenizer are bundled with both builds, and the loader uses
`local_files_only: true`.

## Build and release

- **Windows & macOS & Linux:** `.github/workflows/release-universal.yml` builds Windows (`x64` / `arm64`), macOS Universal (`.dmg` / `.zip`), and Linux (`x64` / `arm64` `.AppImage`, `.deb`, `.rpm`, `.tar.gz`). Locally: `desktop/npm run dist:win` or `scripts/build-linux-wsl.ps1`.
- **Android:** `android/build.ps1 -Target phone|tv` calls `aapt2`, `javac`, `d8`, `zipalign` and `apksigner` directly. No Gradle.
- **Release:** all signed/universal binaries plus unified `SHA256SUMS.txt` are published to the GitHub release. The desktop auto-updater (`SB_UPDATER`) matches `platform` + `arch` (`x64`/`arm64`/universal), verifies SHA-256 against `SHA256SUMS.txt`, and launches the installer.
