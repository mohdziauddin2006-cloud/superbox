<div align="center">
  <img src="assets/hero-banner.svg" alt="SuperBox 1.4.5 — one library, every screen" width="100%">
  <br>
  <h1>SUPERBOX</h1>
  <p><b>A private library for films, series, anime, live TV and comics. On-device AI search, a verified VPN, resilient offline downloads and a cinema player built for every screen.</b></p>
  <p>
    <img alt="Version 1.4.5" src="https://img.shields.io/badge/release-v1.4.5-FFC105?style=flat-square&labelColor=0B0B0F">
    <img alt="Windows and Linux" src="https://img.shields.io/badge/desktop-Windows%20%7C%20Linux-FFC105?style=flat-square&labelColor=0B0B0F">
    <img alt="Android and Android TV" src="https://img.shields.io/badge/mobile-Android%20%7C%20TV-FFC105?style=flat-square&labelColor=0B0B0F&logo=android&logoColor=0B0B0F">
    <img alt="Offline ONNX AI" src="https://img.shields.io/badge/AI-offline%20ONNX-FFC105?style=flat-square&labelColor=0B0B0F">
    <img alt="Verified relay VPN" src="https://img.shields.io/badge/VPN-verified%20relay-FFC105?style=flat-square&labelColor=0B0B0F">
    <img alt="Zero ads" src="https://img.shields.io/badge/ads-zero-FFC105?style=flat-square&labelColor=0B0B0F">
    <img alt="MIT license" src="https://img.shields.io/badge/license-MIT-FFC105?style=flat-square&labelColor=0B0B0F">
  </p>
  <p>
    <a href="https://github.com/mohdziauddin2006-cloud/superbox/releases/download/v1.4.5/SuperBox-Setup-1.4.5.exe"><img alt="Download for Windows" src="https://img.shields.io/badge/Download_for_Windows-FFC105?style=for-the-badge&labelColor=0B0B0F&logo=windows&logoColor=0B0B0F"></a>
    &nbsp;
    <a href="https://github.com/mohdziauddin2006-cloud/superbox/releases/download/v1.4.5/SuperBox-1.4.5.apk"><img alt="Download the universal APK" src="https://img.shields.io/badge/Download_APK-FFC105?style=for-the-badge&labelColor=0B0B0F&logo=android&logoColor=0B0B0F"></a>
    &nbsp;
    <a href="https://github.com/mohdziauddin2006-cloud/superbox/releases/download/v1.4.5/SuperBox-TV-1.4.5.apk"><img alt="Download the Android TV APK" src="https://img.shields.io/badge/Download_TV_APK-FFC105?style=for-the-badge&labelColor=0B0B0F&logo=androidtv&logoColor=0B0B0F"></a>
  </p>
  <p><sub>Windows 10/11 · Linux x86_64 · Android 6.0+ · Android TV · five signed builds · zero ads</sub></p>
  <p><sub>MOVIES &nbsp;·&nbsp; SERIES &nbsp;·&nbsp; ANIME &nbsp;·&nbsp; LIVE TV &nbsp;·&nbsp; READING &nbsp;·&nbsp; OFFLINE AI &nbsp;·&nbsp; VERIFIED VPN &nbsp;·&nbsp; DOWNLOADS</sub></p>
</div>

<p align="center">
  <a href="#whats-new-in-145">What's new</a> &nbsp;·&nbsp;
  <a href="#five-builds-one-library">Downloads</a> &nbsp;·&nbsp;
  <a href="#the-shield">VPN</a> &nbsp;·&nbsp;
  <a href="#offline-search">AI search</a> &nbsp;·&nbsp;
  <a href="#reading">Reading</a> &nbsp;·&nbsp;
  <a href="#architecture">Architecture</a> &nbsp;·&nbsp;
  <a href="#controls">Controls</a> &nbsp;·&nbsp;
  <a href="#verify-every-download">Verify</a> &nbsp;·&nbsp;
  <a href="#build-from-source">Build</a>
</p>

---

## What's new in 1.4.5

**Every-category playback reliability, unified download resolution, live transfer metrics without sniffer noise, and responsive desktop navigation.**

### Playback failover & unified stream resolution

- **Unified Electron header dispatcher & proxy token headers (`hid`).** Consolidated `webRequest` header injection and CORS unlocking into a single Electron dispatcher and added session-scoped `hid` token forwarding on `/hls`, `/raw`, Desktop, and Android `LocalServer` proxies so `Origin`, `Referer`, `Cookie`, and `User-Agent` travel reliably across playlists and fMP4/TS segments.
- **Automatic multi-source failover.** When a primary stream returns HTTP `403`/`404`/`410`/`429`/`5xx`, fails `hls.js` manifest loading, or stalls cleanly within the startup window, playback cascades automatically to healthy mirrors without leaving dead screens.
- **Unified Play & Download extraction.** Desktop and Android resolvers normalize episode suffixes (`· SxxExx`), reuse fast cached head probes, parallelize Android embed extraction, and guard against small placeholder/protection payloads so clicking Download resolves the same playable streams cleanly.

### Clean Downloads, live progress & responsive UI

- **Zero sniffer popups & collapsed entries.** Removed intrusive `#sniffPill` popups and noisy `Detected stream` duplicates on Desktop and Android while collapsing multi-bitrate variants per title and episode.
- **Header-preserving transfers & live speed ticks.** Propagated request headers, redirected `finalUrl` playlist bases, and `#EXT-X-BYTERANGE` / `#EXT-X-MAP` `BYTERANGE` slices with sub-second live byte/speed/ETA tracking across HLS and parallel MP4 downloads on Desktop and Android `DownloadManager`.
- **Unclipped navbar & fullscreen HUD polish.** Replaced horizontal mask clipping on desktop `#nav` with an adaptive `More ▾` spillover menu across `1024px–1920px`, kept fullscreen `.pbar` overlaid cleanly inside `100vh`, and raised dark/light contrast across UI surfaces.

## What's new in 1.4.4

**Reliable multi-lane downloads, quality & season batch selection, folder-grouped offline media, and a PLAYit-style internal cinema player across desktop, mobile and TV.**

### Downloads, quality picker & batch episodes

- **Resilient rate-limit handling (`HTTP 429` / `403` / `503`).** Probes never treat non-2xx or tiny error responses as media file sizes. Active connections dial down gracefully on throttles, honor `Retry-After` cooldowns, switch between direct network interfaces and Shield relay lanes, and re-resolve expired stream links automatically.
- **Clean interface selection.** Virtual hotspot and internal tethering interfaces (`ap*`, `swlan*`, `wlan1`, `v4-*`, `192.168.50.*`) are excluded so transfers only bind to working internet interfaces.
- **Quality Selector & Season Batch Downloader.** Pick `1080p Full HD`, `720p HD`, `480p SD`, `360p Data Saver` or `Auto (Best)` with size estimates before downloading (and remember your default cleanly in Download Settings), or queue an entire season with `Select All` / `Select Unwatched` controls.

### Frosted-glass UI & folder-grouped offline library

- **Decluttered Downloads layout.** Replaced legacy diagnostic banners and grid boxes with a sleek hairline storage bar, unified Download Settings dialog (bandwidth saver, concurrency, preferred quality reset, 18+ Vault visibility), and Show-grouped Offline Library folders.
- **Flagship frosted surfaces.** Toned-down translucent cards, strict contrast (`>= 4.5:1` audited across Light and Dark themes on mobile and desktop), and zero raw URLs on media cards.

### PLAYit internal player

- **Edge-to-edge `#000` cinema stage** with auto-hiding vignette HUD (`3s`), buffered progress track, elapsed/remaining toggle, edge Screen Lock, Screenshot capture, and Rotate toggle.
- **Touch & pointer gestures.** Vertical left swipe adjusts brightness (via native Android window control + software dimmer fallback), vertical right swipe controls `0–200%` audio (`AudioContext` boost past 100%), horizontal swipe scrubs with live preview, long-press holds `2.0x` playback speed, double-tap left/right accumulates `10s` skips, and two-finger pinch zooms up to `300%`.
- **Slide-over utility drawer.** Playback speed (`0.25x–3.0x`), embedded/local `.srt`/`.vtt` subtitles with font size & delay sync (`±0.1s`), aspect modes (`Fit`, `Fill`, `Crop`, `16:9`, `4:3`, `100%`), background audio playback, Picture-in-Picture, single-video loop, sleep timer, A–B repeat, Night filter and stream technical details.

## What's new in 1.4.2

**The release that makes the APK start, the downloads finish, and the player feel
native on a phone, a laptop and a TV.** This is a broad release: a startup crash
is gone, the interface has a real fullscreen stage, the downloader runs in
parallel across two network lanes, and the player gained the controls people
actually reach for.

### Stability first

The 1.4.1 APK could die before `MainActivity.onCreate()`. The manifest declared
`androidx.core.content.FileProvider`, but that class was not in `classes.dex`.
Android throws `ClassNotFoundException` while inflating the application, so no
Java code, no crash handler and no UI ever ran.

- Replaced it with a zero-dependency `UpdateFileProvider` scoped to
  `cacheDir/updates`, returning `application/vnd.android.package-archive`.
- The authority is derived from the package name, so the phone and TV builds
  share one class without a second manifest copy.
- Added `SuperBoxApp` and `CrashLog`, installed in `Application.onCreate`, which
  writes `crash.log` with boot breadcrumbs and mirrors it internally.
- Startup hardening: no UI-thread disk I/O, explicit `exported` flags, receiver
  flags, and cleartext allowed only for `127.0.0.1`.
- `scripts/verify-apk.ps1` now compares every manifest component against the DEX
  before a build is allowed to ship.

### Interface

- Every modal and drawer has a sticky `×`, plus backdrop click and `Escape` /
  Android Back dismissal. Settings no longer traps the user.
- Light mode uses bright porcelain surfaces with dark text tokens. Text over
  artwork stays white. Contrast was audited across Home, Spotlight, Detail,
  Settings, VPN, Downloads and Reading: **0 failures** at 4.5:1.
- True edge-to-edge fullscreen: the stage fills the display, while the top and
  bottom HUD fade out and wake on pointer movement, a tap or a remote key.

### Downloads

- **Stream sniffer.** Captures the URL, media kind, page, `Referer`, `Origin`,
  `Cookie` and `User-Agent` from the app's own web shells, then offers the
  stream in a frosted Downloads drawer.
- **Parallel engine.** MP4 byte ranges with tail racing; HLS master/variant
  parsing, segment and key downloads, init-segment reuse; pause/resume with a
  persisted manifest; byte-exact output.
- **Two lanes.** Android uses the active proxy lane and a direct host lane;
  desktop uses the VPN dispatcher and a direct agent. A CDN that rejects VPN
  egress still downloads.
- **Offline server.** Completed files are served over `/offline/<id>/<file>` with
  HTTP `206` and `Content-Range`, so seeking works with no network.

### Player Pro

- Gestures: horizontal seek, left-side brightness, right-side volume,
  double-tap play/pause.
- 200% WebAudio boost, mute, audio-track and quality selection.
- Aspect fit/fill/zoom/stretch, rotate, lock, night filter, speed, A–B loop,
  sleep timer, screenshot, PiP and background audio.
- Embedded subtitles plus a local `.srt`/`.vtt` file, with size and delay.
- Next/previous episode, keyboard map and Android TV D-pad support.
- The same control layer on desktop and Android, with native bridges where the
  platform requires them.

### New platforms

- **Linux.** AppImage and deb builds, a 512×512 icon, bundled ONNX weights, a
  `--disable-dev-shm-usage` switch for Chromium, updater asset matching for
  AppImage/deb, and a verified-relay fallback because no WARP binary ships.
- **Android TV.** `com.superbox.tv`, Leanback + launcher entry, landscape,
  320×180 banner, `versionCode=7`, a spatial D-pad focus engine, media-key
  bridge and a 10-foot stylesheet. The phone UI is untouched.

## Five builds, one library

| Build | Platform | Architecture | Size | SHA-256 |
|---|---|---:|---:|---|
| `SuperBox-Setup-1.4.5.exe` | Windows 10/11 | x64 | 237.2 MB | `46848ebcded916c6cb320828868c6088ce3ef69d0734e0ee8097bdc5c0143dd0` |
| `SuperBox-1.4.5-x86_64.AppImage` | Linux | x86_64 | 428.3 MB | `19eff228115fb8184e29fc90e58f0193064e3239f47496466f96b7185fc4c95a` |
| `SuperBox-1.4.5-amd64.deb` | Debian / Ubuntu | amd64 | 349.6 MB | `6e292914e075d7621f2ec26bd56eae00f6e7ad93b0669a605f4ea8f860dc83a6` |
| `SuperBox-1.4.5.apk` | Android 6.0+ | `arm64-v8a` · `armeabi-v7a` · `x86` · `x86_64` | 288.8 MB | `b93e58fb4cb53a98ffb2aaaa0d2ec68f692cc835fc1589c6e177d7b50dd05a98` |
| `SuperBox-TV-1.4.5.apk` | Android TV | `arm64-v8a` · `armeabi-v7a` · `x86` · `x86_64` | 288.8 MB | `ad2a61de9c6007b95e372e4956b3b34f31364056ca8935f7d5a5aa7c79cb1891` |

All five files are attached to the **[v1.4.5 release](https://github.com/mohdziauddin2006-cloud/superbox/releases/tag/v1.4.5)**
with `SHA256SUMS.txt`. The Windows build is an NSIS setup wizard, not a portable
archive. The Linux AppImage is self-contained; the deb installs under
`/opt/SuperBox`. The APKs are universal, signed with the SuperBox release key,
and contain all four ABIs, the ONNX model, the tokenizer and the native decoders.

## Download

- **Windows:** run `SuperBox-Setup-1.4.5.exe`. It installs per user by default
  and can create desktop and Start-menu shortcuts.
- **Linux:** `chmod +x SuperBox-1.4.5-x86_64.AppImage && ./SuperBox-1.4.5-x86_64.AppImage`,
  or `sudo apt install ./SuperBox-1.4.5-amd64.deb`.
- **Android phone:** open `SuperBox-1.4.5.apk`. Android 6.0 or newer, arm or x86.
- **Android TV:** sideload `SuperBox-TV-1.4.5.apk`, or install it with
  `adb install`. The Leanback launcher entry appears on the home screen.

The desktop updater checks the release asset for the running platform, verifies
its SHA-256, and only then offers to install. A mismatch aborts the update and
keeps the current installation.

## The Shield

SuperBox ships two transports and chooses between them in this order.

1. **Verified relay.** The app collects public SOCKS5 and HTTP relays for the
   requested country, tests them concurrently, and keeps only the ones that
   answer two independent HTTPS endpoints with the same egress IP and the
   expected country. A relay that rewrites traffic is rejected. Healthy relays
   are cached, and the newest request wins when the country changes during a
   scan.
2. **Fastest / Local Shield (WARP).** If no relay passes, Windows and Android can
   start the bundled Cloudflare WARP client. WARP is anycast, so the interface
   reports the actual egress and does not promise a country it cannot prove.
   Linux builds ship no WARP binary and go straight to a verified relay.

When a relay is active, the panel reports the verified egress IP, country, city,
relay endpoint and a ticking `HH:MM:SS` uptime. A watchdog checks the tunnel; if
it stops answering, the app rotates to another verified relay before showing a
failure.

**Desktop routing.** Chromium receives explicit `socks5://host:port` or
`http=host:port;https=host:port` rules. Node traffic uses a global `undici`
dispatcher. Loopback and the local BFF stay direct. Turning the Shield off
clears both.

**Android routing.** `VpnManager` owns discovery, verification, caching and
failover. The WebView cannot use SOCKS5 directly, so `LocalServer` exposes a
local CONNECT tunnel and forwards requests through the active relay.

Public relays are third-party infrastructure. They can be slow, rate-limited or
taken offline without notice, which is why the app verifies before use and keeps
more than one candidate. The app does not log browsing history.

## Offline search

Recommendations and search run on the device.

- **Model:** `Xenova/all-MiniLM-L6-v2`, quantized to q8 ONNX, bundled with its
  tokenizer and vocabulary in every build.
- **Runtime:** `onnxruntime-node` on desktop; the bundled ONNX runtime and WASM
  on Android, served from the app's loopback origin.
- **No cloud call:** the loader uses `local_files_only: true`. There is no
  inference endpoint and no key to configure.
- **Two stores:** safe and 18+ documents are embedded and persisted separately.
  The index API rejects an adult item in the safe store, and the isolated store
  stays empty until the 18+ vault is unlocked.
- **Fallback:** if the ONNX runtime cannot load, a local TF-IDF engine answers
  instead of disabling search.

## Reading

- Three reader modes: paged, vertical and continuous.
- A chapter drawer that preserves the current page and does not reload the
  catalogue.
- Arrow keys page left and right in paged modes; `C` opens the chapter drawer.
- Touch swipe with a tap guard, so accidental taps do not turn a page.
- English-only filtering for the English lane. Chapters without a hosted page
  are omitted rather than opening a blank reader.
- The 18+ shelf is reachable only through **18+ Reading** and the age gate. It
  is absent from standard Reading, Kids and the safe search index.

## Interface

The shell uses translucent panels over a moving hero backdrop. The search bar,
settings dialog and VPN drawer all use backdrop blur, and card hover states use
short spring curves rather than linear fades. Both themes are token-driven:
dark uses a near-black base with gold accents, light uses warm paper surfaces
with darker text tokens. Text contrast is audited on Home, Spotlight, Detail,
Settings, VPN, Downloads and Reading surfaces in both themes, including the hero
pills, gold buttons and VPN status rows.

`prefers-reduced-motion` is honoured. When it is set, transitions collapse to
near-zero duration and the hero does not animate.

<details id="architecture">
<summary><b>Architecture</b></summary>

<br>

<img src="assets/architecture.svg" alt="SuperBox architecture: clients, loopback BFF, offline AI, reader, downloads, player, Shield, local state" width="100%">

```mermaid
flowchart LR
    UI["Windows · Linux · Android · TV<br/>one UI bundle"]
    BFF["Loopback BFF<br/>127.0.0.1 only"]
    AI["Offline AI<br/>q8 MiniLM · ONNX"]
    READ["Reader HUD<br/>modes · drawer · swipe"]
    DL["Downloads<br/>MP4 ranges · HLS · 206"]
    VAULT["Independent 18+ partition<br/>age-gated"]
    VPN["Shield manager<br/>relay proof · failover"]
    RELAY["Verified relay<br/>SOCKS5 or HTTP"]
    WARP["WARP fallback<br/>Fastest / Local Shield"]
    PLAYER["Player Pro<br/>MP4 · HLS · DASH"]
    NET["Catalogue adapters"]

    UI --> BFF
    UI --> PLAYER
    BFF --> AI
    BFF --> READ
    BFF --> DL
    BFF --> NET
    READ --> VAULT
    VAULT -. verified only .-> READ
    NET --> VPN
    DL --> VPN
    PLAYER --> VPN
    VPN --> RELAY
    VPN --> WARP
    RELAY --> Internet
    WARP --> Internet
    BFF -. signed bytes .-> PLAYER
```

Both apps keep the UI away from CORS and signing problems with a loopback-only
server. Windows uses ports `46901–46903`; Android uses `47821–47832`. Proxied
requests follow the active Shield transport, except for the scoped media path
that rejects VPN egress.

On Android, privileged endpoints require a per-session token, first-party
scripts are obfuscated, and every `.js` asset is stored as AES-256-GCM
ciphertext and decrypted in memory by the local server. The token is injected
into the page at serve time.

The full design is in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

</details>

<details id="controls">
<summary><b>Controls &amp; Remote Map</b></summary>

<br>

| Context | Input | Action |
|---|---|---|
| Reader, paged modes | `←` / `→` | previous or next page |
| Reader, any mode | `C` | open or close the chapter drawer |
| Reader, touch | horizontal or vertical swipe | move one page or one viewport |
| Reader, touch | tap | show or hide the HUD |
| Player | `Space` / `K` | play or pause |
| Player | `←` / `→` | seek 10 seconds |
| Player | `↑` / `↓` | volume |
| Player | `F` | fullscreen |
| Player | `M` | mute |
| Player | `L` | lock controls |
| Player | `Esc` / `Back` | close the player |
| Overlays | `Esc` | close the open menu, age gate or drawer |
| Search | `Enter` | submit the current query |
| Search | Safe / 18+ pills | switch scope; 18+ asks for the age gate |
| VPN panel | power control | connect, disconnect or reconnect |
| VPN panel | region cards | pick a country; scan cancels the previous one |
| Android TV | D-pad | move focus; centre activates |
| Android TV | Back | close the topmost surface |
| Android TV | Menu | open the player or section menu |
| Android TV | Play/Pause, Next, Prev | media transport |
| Android TV | Channel Up/Down | scroll a long page |

The player also responds to its on-screen transport controls. Episode range tabs
are keyboard reachable and keep the active range visible.

</details>

<details id="verify-every-download">
<summary><b>Verify every download</b></summary>

<br>

The release ships one `SHA256SUMS.txt` covering all five binaries. Verify the
file you downloaded before installing it.

Windows PowerShell:

```powershell
Get-FileHash .\SuperBox-Setup-1.4.5.exe -Algorithm SHA256
Get-FileHash .\SuperBox-1.4.5.apk -Algorithm SHA256
Get-FileHash .\SuperBox-TV-1.4.5.apk -Algorithm SHA256
```

Linux, macOS or Termux:

```bash
sha256sum SuperBox-1.4.5-x86_64.AppImage
sha256sum SuperBox-1.4.5-amd64.deb
sha256sum SuperBox-1.4.5.apk
sha256sum SuperBox-TV-1.4.5.apk
```

Or check the whole set at once:

```bash
sha256sum -c SHA256SUMS.txt
```

The in-app updater verifies the downloaded installer against the checksum file
before it offers to install, and verifies it again before launch. A mismatch
aborts the update and keeps the current installation.

</details>

<details id="build-from-source">
<summary><b>Build from source</b></summary>

<br>

**Windows**

```powershell
cd desktop
npm ci
npm start          # run from source
npm run dist       # NSIS installer in ..\dist
```

**Linux**

```bash
# native Linux host
cd desktop
npm ci
npx electron-builder --linux AppImage deb --x64 --publish never
```

Or use the wrapper, which tries the Ubuntu build node, then WSL2, then GitHub
Actions:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\build-linux-remote.ps1
```

**Android phone and TV**

```powershell
cd android
Copy-Item build.local.example.ps1 build.local.ps1   # add keystore details
.\build.ps1 -Target phone
.\build.ps1 -Target tv
```

Requirements: Node.js 20 or newer, JDK 17, Android SDK platform 34,
build-tools 34.0.0 and Python 3. The APK build is SDK-only: it calls `aapt2`,
`javac`, `d8`, `zipalign` and `apksigner` directly, with no Gradle. The offline
model, tokenizer, ONNX runtime, FFmpeg decoders and native VPN cores are bundled
by the build scripts.

The Android build reads signing details from `build.local.ps1` or the
environment. The file is git-ignored. Without it the build stops rather than
producing an unsigned release.

**Repository map**

```text
android/               Java shell, WebView UI, local server, reader, TV mode
  assets/              app shell, libraries, reader, offline AI bundle
  src/                 MainActivity, LocalServer, VpnManager, DownloadManager
  res/                 launcher icon, TV banner, strings, theme
desktop/               Electron app
  main.js              window, lifecycle, Chromium proxy, updater IPC
  renderer.js          desktop UI, age gate, search, views, player wiring
  downloads.js         sniffer queue, parallel MP4/HLS engine, offline server
  reading.js           reading catalogues, readers and HUD
  libraries.js         catalogue client, scoped search, episode wiring
  ai-recommend.js      ONNX / TF-IDF engine and vector partitions
  relay.js             relay discovery, verification, cache, failover
  srv2.js              BFF, VPN routes, resolver and media proxy
  vpn.js               WARP and relay lifecycle, status and watchdog
  models/              bundled q8 ONNX model and tokenizer
build-resources/       app icons, including the 512×512 Linux icon
assets/                README hero and architecture artwork
docs/                  architecture notes
scripts/               Linux builders and APK verifier
tools/                 asset pipeline and verification suites
```

</details>

## Privacy and fair use

- No account, no ads, no trackers and no watch history.
- Local proxies bind to `127.0.0.1` and stop with the app.
- Android privileged routes require a token generated for the current process
  and injected into the page at load time.
- The WARP client registers anonymously with Cloudflare. Relay mode uses public
  relays; those operators can see connection metadata, as with any VPN.
- Catalogue names and endpoints are resolved inside the app. The interface
  shows catalogues, not raw provider URLs.
- SuperBox does not host or re-host media. It indexes public catalogues and
  plays streams from third parties. Rights remain with their owners.
- Use SuperBox for personal, lawful access and follow the laws and service
  terms that apply where you live.
- SuperBox is not affiliated with any catalogue, metadata service, CDN, VPN
  provider or rights holder.

## License

Code is released under the [MIT License](LICENSE). Media, artwork and
third-party catalogues are not covered by that license. Bundled third-party
components remain under their own licenses.

---

<div align="center">
  <img src="assets/hero-banner.svg" alt="SuperBox" width="420">
  <h3>One box. Every screen.</h3>
  <p>
    <a href="https://github.com/mohdziauddin2006-cloud/superbox/stargazers"><b>Star SuperBox</b></a>
    &nbsp;·&nbsp;
    <a href="https://github.com/mohdziauddin2006-cloud/superbox/releases/tag/v1.4.5"><b>Download v1.4.5</b></a>
    &nbsp;·&nbsp;
    <a href="CHANGELOG.md"><b>Changelog</b></a>
  </p>
  <sub>Built for touch, keyboard and remote. Zero ads.</sub>
</div>
