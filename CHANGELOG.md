<div align="center">
  <img src="assets/hero-banner.svg" alt="SuperBox 2.0.0" width="640">
  <h1>CHANGELOG</h1>
  <p><b>One box. Every screen.</b></p>
  <p>
    <img alt="Version 2.0.0" src="https://img.shields.io/badge/release-v2.0.0-FFC105?style=flat-square&labelColor=0B0B0F">
    <img alt="Windows macOS Linux" src="https://img.shields.io/badge/desktop-Win%20%7C%20macOS%20%7C%20Linux-FFC105?style=flat-square&labelColor=0B0B0F">
    <img alt="Android and Android TV" src="https://img.shields.io/badge/mobile-Android%20%7C%20TV-FFC105?style=flat-square&labelColor=0B0B0F">
    <img alt="Offline ONNX AI" src="https://img.shields.io/badge/AI-offline%20ONNX-FFC105?style=flat-square&labelColor=0B0B0F">
    <img alt="Zero ads" src="https://img.shields.io/badge/ads-zero-FFC105?style=flat-square&labelColor=0B0B0F">
  </p>
</div>

All notable changes to SuperBox are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

## [2.0.0] - 2026-12-02

### Added

- **Unified Vivid Color Shader + Liquid Glass UI Across Desktop, Android Phone & Android TV**: Alive animated WebGL2 `Vivid Color Shader` backdrop (`#liquidGlassCanvas` with GPU Canvas2D silk-mesh fallback) + stationary Fresnel-rimmed Liquid Glass chrome across Windows, macOS, Linux, Android Phone/Tablet, and Android TV, including Settings -> `Interface & Glass` (`Full Liquid Glass` / `Balanced` presets + interactive Live Liquid Glass Lab), borderless `2:3` poster shelves, slim D-pad focusable left icon rail, centered top omnibox, split/stacked Detail view, and luminous glass VPN control drawer.
- **Native Multi-Source Torrent Streaming + Live Remux Across All Platforms**: Desktop (`webtorrent` + `ffmpeg-static`) and Android Phone / TV (`org.libtorrent4j:libtorrent4j:2.1.0-39` across `arm64-v8a`, `armeabi-v7a`, `x86`, `x86_64` + `FFmpegKit` fMP4 live remux + Real-Debrid / AllDebrid / TorBox / custom Torznab support) with in-player live swarm HUD (`#pTorrentHud`), instant source switcher (`#pSourceSheet`), and automatic 60s idle cleanup.
- **4-Source Reading Room Books & Native `PDF.js` / EPUB Reader**: Integrated `PDF Room`, `PDF Drive`, `OceanOfPDF`, and `ReadAnyBook` alongside MangaDex & WEBTOON on Desktop and Android (`BooksBridge.java` + bundled `PDF.js` v4 + pure Java ZIP EPUB chapter parser) with universal offline chapter/book downloads (`manifest.json`, `.pdf`, `.epub`) and Reading Room `18+` adult comic isolation (`NSFW_BOOK_RE`).
- **Multi-Source Free Live TV Aggregator (`LiveTvAggregator`)**: Unified `Free-TV`, `iptv-org`, and `Shovo` streams filterable by country, category, and search query across Desktop and Android (download controls disabled for live channels).

### Fixed

- **Cloudflare Turnstile Verification Hang Eliminated**: Forced direct routing (`setProxy({ mode: 'direct' })`) during Turnstile checks on `persist:sb-books` (Desktop) and `MainActivity` verification WebView (Android), serialized per-host checks, and hydrated parsed catalogs directly from cleared HTML (`ingestVerifiedHtml`) in `< 500 ms` with zero duplicate fetches.
- **Per-Device GPU & Memory Optimization**: Unified WebGL2 Vivid Color Shader (`maxDpr: 1.25`) + GPU Canvas2D fallback across Desktop, Android Phone/Tablet, and Android TV with auto-pause on player open/blur; `Full Liquid Glass` and `Balanced` presets restrict `backdrop-filter` away from scrolling poster cards (`<= 180 ms` `transform`-only TV D-pad focus rings) while preserving luminous stationary glass chrome and `STRICT_ON_DEMAND` (`30s` idle cleanup) AI.
- **Cross-Platform Packaging & Archive.org Query Precision**: Added `ffmpeg.exe` x64 emulation staging for Windows ARM64 (`desktop/torrent/remux.js` fallback), `x64ArchFiles` `ffmpeg-static` exemption for macOS Universal, direct CI release asset upload normalization, and Archive.org exact Lucene title matching + direct `btih` fast path.

### Artifacts (SHA-256)

| File | Size | SHA-256 |
|---|---:|---|
| `SuperBox-Setup-2.0.0-win-x64.exe` | 313,767,286 | `36c3e9d9a13c018bca0e210eca3aa968e01bdd9a753534b86a85e3cf2cba4af9` |
| `SuperBox-Setup-2.0.0-win-arm64.exe` | 308,152,615 | `473372c3135336ebf8239357ba6b03227635ff152839a3fd5fe3ad0888bf64ef` |
| `SuperBox-2.0.0-mac-universal.dmg` | 392,003,511 | `97b0dcf63cd90672583da507537443c15c9e1d8b4ec56465d17979229063ff0d` |
| `SuperBox-2.0.0-mac-universal.zip` | 378,006,512 | `e51d0d9c906e63226a35a3730fe851714e69a94b6802eefe0572c9324b36e5f5` |
| `SuperBox-2.0.0-linux-x86_64.AppImage` | 510,358,143 | `47f6b291aaa656030e66a3573082faf7721a0b1a5ac940ceebe9850c5cbed05d` |
| `SuperBox-2.0.0-linux-amd64.deb` | 412,251,604 | `fb55155c15c371ab9411febc6e16fb628cda18bc87097f00a60b4836dca14f4a` |
| `SuperBox-2.0.0-linux-x86_64.rpm` | 371,714,177 | `6377a9353dd6cdae7ddbfa4a2c722eb3e75e050c9845301a6f86112187dbb9dc` |
| `SuperBox-2.0.0-linux-x64.tar.gz` | 505,907,838 | `f3dc0aa254751b8bcc30fd9854fbab5940cfb2cf9b76f06483fa7cf20da66b5e` |
| `SuperBox-2.0.0-linux-arm64.AppImage` | 282,570,628 | `41fcedb07f0a19348c1e0b43e3dad0c721a4d7916d8abe1fa20e339d6033fb89` |
| `SuperBox-2.0.0-linux-arm64.deb` | 219,722,000 | `aca827904dbeaf60c14688979615f726cd0fc859cf37738f21698931ee689f72` |
| `SuperBox-2.0.0-linux-aarch64.rpm` | 186,848,645 | `5e8bd8e3ac3e874cc3a8d1a69c9ad53db8013de06da41b5f1b340cc87657539f` |
| `SuperBox-2.0.0-linux-arm64.tar.gz` | 279,476,890 | `490808d56ad8b226f524a88ec0c4c0835a06d63bb9e0220580a632e59b02d65b` |
| `SuperBox-2.0.0.apk` | 295,001,720 | `3f379f5d04724ff8b014d349bd7f760c80bf01b503a05856539868e124ba025a` |
| `SuperBox-TV-2.0.0.apk` | 294,952,568 | `5cae150b7b8470c1d199e60a269b304591669d52cfed8c526be8117e888c0ea1` |

## [1.5.1] - 2026-12-01

### Added

- **100-Episode Chunked Range Tabs (`1–100`, `101–200`, …)**: Added instant numbered range pills across the Detail sheet, Download episode picker (`dl-pickers.js`), and Android Phone / Android TV views so 1,100+ episode series like *One Piece* never stall rendering or scrolling.
- **Instant `< 100 ms` Episode Skeletons & Active-Season Fast Endpoints**: Added `/eps?tmdb=...&se=...` and single-season `/api/episodes?...&se=...` caching on Desktop (`srv2.js`, `tmdb-client.js`) and Android (`LocalServer.java`, `libraries.js`), rendering selectable `E1..EN` entries immediately from known counts/cache while hydrating real episode titles in the background.
- **Live v1.5.1 Cross-Platform Visual Showcase**: Captured headless dark/light Desktop, live muted PLAYit Player, Downloads drawer, Mobile (`390x844`), and Android TV (`1920x1080`) screenshots into `assets/screenshots/` via `tools/capture-screenshots.mjs`.

### Fixed

- **Empty `"No episodes found for this season."` in Download Picker**: Fixed Season `0` (Specials) coercion in `dl-pickers.js`, wired unified episode resolver + `state.epCache` sharing across Detail and Download pickers, raised TMDB `/season/` fetch timeouts with fast direct fallback, fixed AniList `format` + `episodes` prioritization for long-running TV anime, and patched checkbox state in-place without wiping DOM rows.
- **Strict On-Demand Lazy AI on Mobile, Android TV & Low-RAM Desktops**: Auto-enabled strict on-demand AI (`<= 4 GB` RAM on Desktop; all Android Phone/Tablet/TV devices) with zero boot initialization, zero background shelf indexing during normal browsing, bounded similarity (`<= 24`) / search (`<= 48`) scoring only when Search or Similar Results opens, immediate `AbortController` / generation-token cancellation on navigation, and `30s` idle memory release.

### Changed

- Updated Desktop (`package.json`, `renderer.js`, `preload.js`, `index.html`), Android Phone/TV (`versionCode=12`, `versionName=1.5.1`), `assets/hero-banner.svg`, and `README.md` to `1.5.1` while keeping all frosted-glass blur, glows, Dark/Light palettes, and TV Leanback visuals pixel-identical.

### Artifacts (SHA-256)

| File | Size | SHA-256 |
|---|---:|---|
| `SuperBox-Setup-1.5.1-win-x64.exe` | 248,737,619 | `16023ad0085b79dda78e08bd8cdaaa83d63717e81051e11a49663b1b4701ae25` |
| `SuperBox-Setup-1.5.1-win-arm64.exe` | 243,122,808 | `70a5f203bed8e16036bde7db0aa8c0f95ba34f3ae0af0065e7497cf80937994d` |
| `SuperBox-1.5.1-mac-universal.dmg` | 343,229,456 | `ce847f491d25c09eb6c98b15e39b756b46a51cb4c7318e0c233db4086908104a` |
| `SuperBox-1.5.1-mac-universal.zip` | 330,861,480 | `90d948c404b92748adccaca7f02885026e9f3a5ad08b51fb3922245e830c7dfb` |
| `SuperBox-1.5.1-linux-x86_64.AppImage` | 449,076,336 | `26d6f4203807cd6c01e9041f5c628ca7631e9dcfc92d24891d58221ff8be5a9d` |
| `SuperBox-1.5.1-linux-amd64.deb` | 366,646,036 | `6abf1d582822f21f872aec4c9781c7dff57ce2c482224a4b4ca4cb21c09f0c16` |
| `SuperBox-1.5.1-linux-x86_64.rpm` | 330,247,518 | `002d2cdf44166a4c4cefc9dbfba7c720634db9037ddb19b3aaa4f7e94abdd1cf` |
| `SuperBox-1.5.1-linux-x64.tar.gz` | 448,387,740 | `3b8b14f97c0287217128e3147b6b2498bcd976ac023765f14eef10d161607e7b` |
| `SuperBox-1.5.1-linux-arm64.AppImage` | 226,849,233 | `0a9f7774f887154e7b5e665b75017d19dd9f7ca4f7ecb654e5604e9687c96c0d` |
| `SuperBox-1.5.1-linux-arm64.deb` | 180,206,364 | `a66cbe69b5fe827d8fe3ad87ad48cae1d3fc41879875df1fd25aa6e4e8f6bd6d` |
| `SuperBox-1.5.1-linux-aarch64.rpm` | 147,220,393 | `931cef0153b37913137de7538b8b1ccc098cd963f307430772e5ecdeffeb95f8` |
| `SuperBox-1.5.1-linux-arm64.tar.gz` | 227,148,991 | `e11cc75a13ffc947e0df55ee78fa4f2cbb9b9a5c794073fdc036c6882d399e97` |
| `SuperBox-1.5.1.apk` | 302,914,270 | `9a098e2f8bd7dd42b16b052ec3d854cdd26e76baec5a71f17ce52dea686b95c2` |
| `SuperBox-TV-1.5.1.apk` | 302,942,942 | `d41b7b2c75d88f926c81b8e6162d685c088b7a0d5b4397b42141ff8cac63b9a5` |

## [1.5.0] - 2026-12-01

### Added

- **Family-First Hidden `More Content` Vault (Zero Persistence)**: Replaced all visible `18+` tabs, Home `Deep` toggle pills, adult Source Directory cards, and `"18+ Offline Vault"` Settings toggles across Desktop, Android, and Android TV with a single neutral **`More Content`** entry gated every visit by password **`superbox@123`** (case-insensitive) plus explicit `18+` Yes/No confirmation in volatile memory (auto-relocks upon returning to any family section or restarting).
- **Universal Platform Packaging & CI Matrix (`.github/workflows/release-universal.yml`)**: Added native builds for Windows (`win-x64`, `win-arm64`), macOS Universal (`dmg` + `zip` with `@img/sharp` and `onnxruntime-node` merged cleanly), and Linux (`x64` & `arm64` `.AppImage`, `.deb`, `.rpm`, `.tar.gz`), alongside universal Phone/Tablet/Chromebook and Android TV APKs (`versionCode=11`).
- **Adaptive Tablet / Chromebook / Hybrid TV Support**: Optional `touchscreen`, `faketouch`, and `gamepad` features + expanded `configChanges` in Android manifests; `>=768px` (5-col) and `>=1024px` (6–7 col) responsive grids, hover row chevrons, `/` search & `Esc` back shortcuts, and TV Air-Mouse + Enter form submission.

### Fixed

- **PLAYit Controls Flash & Dual-Timer Bug (`player-playit.js`)**: Fixed the `pointerdown`/`toggleHud` self-cancellation race and unified Android competing timers into one `2500ms` idle delay; HUD clicks stop bubbling and controls remain pinned while paused, scrubbing, or in any sheet/drawer/menu.
- **Invisible Smoothness & Performance Optimizations**: Kept every glass `backdrop-filter`, ambient glow, blur, and shadow pixel-identical while refactoring active downloads and VPN panels to patch DOM nodes in place by `data-dl-id` (zero poster `<img>` reloads), adding `content-visibility: auto`, `loading="lazy" decoding="async"`, standardized `180ms` search debounces, idle-chunked ONNX indexing, `View.LAYER_TYPE_HARDWARE`, and bounded HTTP/1.1 Keep-Alive in `LocalServer.java` for exact `Content-Length` responses.

### Changed

- **Arch-Aware Auto-Updater (`SB_UPDATER`)**: Exposed `bridge.arch` on Desktop and updated Desktop + Android asset pickers to select exact OS + CPU architecture (`win-x64`, `win-arm64`, `mac-universal`, `linux-x64`/`arm64`, Phone vs TV APK) verified against `SHA256SUMS.txt`.
- Bumped Desktop, Android (`versionCode=11`), reading, and relay version strings cleanly to `1.5.0`.

### Artifacts (SHA-256)

| File | Size | SHA-256 |
|---|---:|---|
| `SuperBox-Setup-1.5.0-win-x64.exe` | 248,731,948 | `987499292443341a7615a9aa9981eddee556036a07e036f932480d0f0d200d26` |
| `SuperBox-Setup-1.5.0-win-arm64.exe` | 243,117,117 | `d2067a5eccb45ccca71de533d1c00950fd88dffa992ea97302e5cb8fdf484dce` |
| `SuperBox-1.5.0-mac-universal.dmg` | 343,209,643 | `b3a86484b6808022a1f6b12b1bce2431d07fb8cacc092f8d4a1c69fd54f5b3ed` |
| `SuperBox-1.5.0-mac-universal.zip` | 330,852,993 | `30288d10eefd8763819a944168ebffd25d0ada429331099b8cb0b6fea2eca61c` |
| `SuperBox-1.5.0-linux-x86_64.AppImage` | 449,072,120 | `adbc07bc3631dba5113c9f6873b7bbc1fa5612bf2dfff38e92114adb25069f28` |
| `SuperBox-1.5.0-linux-amd64.deb` | 366,635,224 | `e47870f32fb909005a4909745cea83906f0bcead77e0f51873187f8da6085ef2` |
| `SuperBox-1.5.0-linux-x86_64.rpm` | 330,247,150 | `cd2e5a0858877f7c40f72aa438d81a37cfe3fda65bbf11799aebac98d00d5e25` |
| `SuperBox-1.5.0-linux-x64.tar.gz` | 447,975,526 | `c166eb3ba01d9cfb8aafcf9b99cdb4f0813235cae5afb4c011084c925c59db17` |
| `SuperBox-1.5.0-linux-arm64.AppImage` | 226,840,977 | `f64f2cc4927d6b21502ec78f80f416a371c35f026f33919774de35ce4f69ece6` |
| `SuperBox-1.5.0-linux-arm64.deb` | 180,199,224 | `c493e22b16b175ef11cb67a18ae44ae71fac5a798470490a001fc62160e3dfbf` |
| `SuperBox-1.5.0-linux-aarch64.rpm` | 147,219,529 | `3145309e107dd9ec8c3e2109f2bc71d38c73bf3829e4e9392dea8a73e2122e96` |
| `SuperBox-1.5.0-linux-arm64.tar.gz` | 226,734,649 | `aa58020ae0933471d72197bc14e9e2b7090d57badcbf60024ef93ce513112aa1` |
| `SuperBox-1.5.0.apk` | 302,897,886 | `49575b5422d86a9c69d13810d5a7879f5a2563a6cca1d1332d82a6d519ce3863` |
| `SuperBox-TV-1.5.0.apk` | 302,930,654 | `5ddc73f91d5155d7bb0da2735d732a9b6c126d2f004d9294d16118a3a6448202` |

## [1.4.5] - 2026-12-01

### Fixed

- **Every-category playback reliability & automatic multi-source failover**: Consolidated Electron `webRequest` header injection and CORS unlocking into a single central dispatcher, added session-scoped `hid` token header forwarding across Desktop `/hls` / `/raw` and Android `LocalServer` proxies (`Origin`, `Referer`, `Cookie`, `User-Agent`), hardened `hls.js` TS/fMP4 error recovery, and wired automatic mirror cascade when streams stall or fail.
- **Unified Play & Download stream extraction**: Exported `resolvePlayableStreams` in `desktop/srv2.js`, normalized `· SxxExx` title suffixes across episode resolvers, parallelized Android `LocalServer` embed extraction, filtered out tiny protection placeholders, and reused probe headers so Download resolves the same healthy sources as Play.
- **Zero sniffer popups & accurate download metrics**: Removed automatic `#sniffPill` popups and `Detected stream` duplicates while collapsing multi-variant streams cleanly per title/episode; propagated request headers, `finalUrl` playlist redirects, `#EXT-X-BYTERANGE`, and `#EXT-X-MAP` byte ranges with sub-second live byte/speed/ETA tracking and HTTP `403`/`410` re-resolution across Desktop and Android `DownloadManager`.
- **Desktop navbar overflow & UI contrast**: Replaced horizontal mask clipping on `#nav` with an adaptive `More ▾` dropdown menu (`1024px–1920px`), kept fullscreen `.pbar` overlaid inside `100vh`, and tightened dark/light WCAG AA contrast (`>= 4.5:1`) with `Escape`/backdrop modal dismissal.

### Changed

- Updated Desktop (`package.json`, `package-lock.json`), Android Phone (`com.superbox.mobile`), Android TV (`com.superbox.tv`), and remote/WSL Linux build helpers to `1.4.5` (`versionCode=10`).

### Artifacts (SHA-256)

| File | Size | SHA-256 |
|---|---:|---|
| `SuperBox-Setup-1.4.5.exe` | 248,728,566 | `46848ebcded916c6cb320828868c6088ce3ef69d0734e0ee8097bdc5c0143dd0` |
| `SuperBox-1.4.5-x86_64.AppImage` | 449,068,023 | `19eff228115fb8184e29fc90e58f0193064e3239f47496466f96b7185fc4c95a` |
| `SuperBox-1.4.5-amd64.deb` | 366,598,080 | `6e292914e075d7621f2ec26bd56eae00f6e7ad93b0669a605f4ea8f860dc83a6` |
| `SuperBox-1.4.5.apk` | 302,795,486 | `b93e58fb4cb53a98ffb2aaaa0d2ec68f692cc835fc1589c6e177d7b50dd05a98` |
| `SuperBox-TV-1.4.5.apk` | 302,807,774 | `ad2a61de9c6007b95e372e4956b3b34f31364056ca8935f7d5a5aa7c79cb1891` |

## [1.4.4] - 2026-11-30

### Added

- **Quality Selector & Season Batch Episode Downloader** (`dl-pickers.js`, `/api/dl/probe`): Pre-download sheet offering `1080p Full HD`, `720p HD`, `480p SD`, `360p Data Saver`, and `Auto (Best)` with variant size estimation and optional preference saving; season tabs with `Select All` and `Select Unwatched` batch queuing across Desktop, Android Phone, and Android TV.
- **Show-grouped Offline Library & Download Settings**: Series downloads organize into expandable show folders sorted by season and episode; global queue controls, connection limits, preferred-quality reset, and 18+ Vault toggling live cleanly inside a compact Download Settings modal.
- **PLAYit-class internal player** (`player-playit.js`): Full-bleed `#000` cinema stage, auto-hiding vignette HUD (`3s`), buffered progress track, clickable elapsed/remaining timer, floating edge Lock / Screenshot / Rotate controls, `2.0x` long-press speed hold, double-tap `10s` seek accumulation ripples, vertical left brightness gesture (`MainActivity.setScreenBrightness` + software dimmer fallback), vertical right `0–200%` AudioContext GainNode volume boost HUD, two-finger pinch zoom (`100%–300%`) with pan & reset pill, and a right-side slide-over utility drawer (`0.25x–3.0x` speed, `.srt`/`.vtt` loader + size + delay sync, aspect framing, Repeat One, Background Play, PiP, Sleep Timer, A–B loop, Night filter, stream details).
- **Android bridge enhancements** (`MainActivity.java`): Window screen brightness control (`setScreenBrightness`), live battery percentage readout (`getBatteryPct`), and background audio playback guard when minimized.

### Changed

- Redesigned Downloads header to a sleek hairline storage bar without diagnostic banners, raw CDN URLs, or boxed KPI grids; audited Light & Dark contrast (`>= 4.5:1`) across `360px–1920px`.
- Bumped Android `versionCode=9` (`versionName=1.4.4`) and desktop/updater manifests to `1.4.4`.

### Fixed

- **Fixed `HTTP 429 · 0 B / 587 B` download failures**: `inspectStream()` in both `desktop/downloads.js` and `DownloadManager.java` now rejects non-2xx/HTML/JSON error responses instead of persisting error payload lengths as media sizes; honors `Retry-After` cooldowns, scales connections cleanly (`4` default, scaling up on healthy runs or halving on `429`/`503`), bypasses local tunnel on CDN throttles, and re-resolves fresh stream URLs automatically.
- **Filtered virtual hotspot/tethering interfaces**: Excluded `ap*`, `swlan*`, `wlan1`, `v4-*`, `ccmni*`, `192.168.50.*`, `192.168.43.*`, `192.168.49.*`, and `192.0.0.*` from interface binding in both Desktop and Android downloaders.
- Fixed background audio pausing unintentionally on Android when switching apps with Background Play enabled.

## [1.4.2] - 2026-11-29

**The every-screen release.** The APK starts again, the player behaves like a
native app, downloads run in parallel across two network lanes, and the same
library now ships to Windows, Linux, Android and Android TV.

### Added

- **Android TV build.** `com.superbox.tv`, Leanback and launcher entries,
  landscape, 320×180 banner, `versionCode=7`, a spatial D-pad focus engine,
  media-key bridge and `tv-mode.css` / `tv-mode.js` for a 10-foot layout.
- **Stream sniffer.** Captures media URL, kind, page, `Referer`, `Origin`,
  `Cookie` and `User-Agent` from the app's own web shells and offers the stream
  in a frosted Downloads drawer.
- **Parallel downloader.** MP4 byte ranges with tail racing; HLS master and
  variant parsing, segments and keys, init-segment reuse; pause/resume with a
  persisted manifest; byte-exact output; two network lanes.
- **Offline HTTP server.** `/offline/<id>/<file>` with `206` and
  `Content-Range`, so downloaded media seeks without a network.
- **Player Pro.** Gesture seek/volume/brightness, 200% WebAudio boost, aspect
  fit/fill/zoom/stretch, rotate, lock, night filter, speed, A–B loop, sleep
  timer, screenshot, PiP, background audio, embedded and local subtitles,
  audio/quality selection, next/previous episode, keyboard and TV D-pad.
- **Linux builds.** AppImage and deb targets, 512×512 icon, bundled ONNX
  weights, `--disable-dev-shm-usage`, updater asset matching and a verified
  relay fallback when WARP is unavailable.
- **Crash log.** `CrashLog` writes `crash.log` with boot breadcrumbs and mirrors
  it internally, so a startup failure leaves evidence instead of a silent exit.

### Changed

- Every modal and drawer now has a sticky `×`, backdrop dismissal and
  `Escape` / Android Back handling. Settings resets its scroll position.
- Light mode uses bright porcelain surfaces and dark text tokens. Text over
  artwork remains white. Contrast is audited on Home, Spotlight, Detail,
  Settings, VPN, Downloads and Reading.
- Fullscreen is a true edge-to-edge stage. The top and bottom HUD fade out and
  wake on pointer movement, a tap or a remote key.
- The Android update provider is a zero-dependency class scoped to
  `cacheDir/updates`, with an authority derived from the package name.
- The updater selects the release asset for the running platform and re-checks
  the digest before launch.

### Fixed

- **APK startup crash.** The 1.4.1 manifest declared
  `androidx.core.content.FileProvider`, but the class was absent from
  `classes.dex`. Android threw `ClassNotFoundException` before
  `MainActivity.onCreate()`. Replaced with `UpdateFileProvider`.
- Manifest components are now audited against the DEX before release.
- Startup no longer performs disk I/O on the UI thread, and cleartext is scoped
  to `127.0.0.1`.
- Pause/resume cannot be overwritten by an aborted run: a generation counter
  protects newer progress.
- HLS resume reuses init segments instead of re-downloading them.
- Light-theme gold buttons, reading badges and active search pills now use dark
  text at AA contrast.
- Android Back closes the topmost surface before leaving the app.

### Security

- Adult catalogue identifiers, endpoints and vectors remain outside the public
  shell, public search and safe index.
- The age gate is the only route into adult reading. Deep search and the 18+
  video lane reuse the same verification.
- Android privileged routes require the per-session token, and every first-party
  `.js` asset remains AES-256-GCM ciphertext at rest.
- Relay verification compares two independent HTTPS endpoints before a proxy is
  handed to Chromium or the Android tunnel.
- The APK verifier checks signature schemes v2 and v3, `zipalign -p 4`, all four
  ABIs, the manifest classes and the encrypted asset set.

### Verified

- **Desktop downloads:** sniff add/list/clear, pause freeze, resume, byte-exact
  MP4, offline `206` and range bytes, full-file SHA, parallel range requests.
- **Desktop resume:** chunk snapshot at pause, exact received bytes after resume,
  exact file size and SHA.
- **Desktop player:** aspect modes, lock/unlock, night filter, 200% boost,
  A–B loop, sleep timer, PiP row, background audio, subtitle track, Escape close
  and state reset.
- **Desktop contrast:** 0 failures across seven surfaces in both themes.
- **Android downloads (JVM harness):** token guard, sniff add/list/clear, MP4
  parallel byte-exact, offline `206` and range bytes, HLS segments and offline
  playlist, pause/resume and delete cleanup.
- **Android TV:** 11/11 headless D-pad and focus tests; APK verifier 47/47.
- **Phone APK:** verifier 42/42 (the rebuild is re-checked before release).
- **Linux:** AppImage payload (`superbox`, `app.asar`, ONNX weights), deb
  metadata and payload, and a headless smoke boot that reached
  `Boot start` and `UI finished loading` on Ubuntu.
- **JavaScript:** `node --check` passes for the desktop, Android asset and tool
  scripts that run in Node.

### Artifacts

| File | Bytes | SHA-256 |
|---|---:|---|
| `SuperBox-Setup-1.4.2.exe` | 248682979 | `9ec972b56755c76c06849d5b2fa79f878a1cbbf3c756f7e241e22dfad5d9598c` |
| `SuperBox-1.4.2-x86_64.AppImage` | 449006196 | `bf28ed537ff3e9f5bb8fed386c39212d7292f3b47992c9f40f22bb6fa749fca7` |
| `SuperBox-1.4.2-amd64.deb` | 366418856 | `5a28c34c1f52e1b8fda3e72623208119416a821d11d544751d8d7c3b10f06786` |
| `SuperBox-1.4.2.apk` | 302463567 | `e2381b886204536401d79283edb9c1e06384b38b1659c6efd38f13a17069d297` |
| `SuperBox-TV-1.4.2.apk` | 302463567 | `4d25839ec24995189d95a93a66677340003330e3b45bb8703d765ea9c54ee1b5` |

## [1.4.1] - 2026-11-26

**The routing release.** The VPN now selects real exit countries instead of
relabelling one anycast tunnel. The updater, glass interface and Android
transport are finished in the same build.

### Added

- **Verified relay routing.** Public SOCKS5 and HTTP relays are discovered per
  country, tested concurrently, and accepted only when the Cloudflare trace
  endpoint reports the expected country and a second TLS endpoint reports the
  same egress IP. Relays that fail the second check are rejected.
- **Ten countries.** United Kingdom, United States, Japan, Germany, Australia,
  Singapore, Canada, Netherlands, France and India, each with its own relay
  pool and cached candidates.
- **Truthful connection status.** Verified egress IP, country, city, relay
  address and a ticking `HH:MM:SS` uptime. A watchdog rotates to another
  verified relay when the active one stops answering.
- **Desktop transport.** Chromium session proxy rules plus a global `undici`
  dispatcher. Loopback stays direct. Turning the VPN off clears both.
- **Android transport.** `VpnManager` performs discovery, verification, cache
  and failover. `LocalServer` exposes a loopback CONNECT tunnel for the WebView
  and forwards absolute-URI requests through the active relay.
- **WARP fallback.** Cloudflare WARP is now labelled **Fastest / Local Shield
  (WARP)** and is used only when relay discovery has no healthy candidate.
- **Real updater.** `window.SB_UPDATER`, the update modal, streamed download,
  progress reporting, SHA-256 verification and a re-check before launch.
- **App-wide offline search.** The bundled ONNX engine answers semantic search
  from Home and every scoped search bar, with safe and 18+ stores kept apart.
- **Poster fallback chain.** Each poster tries its origin, the local image
  proxy, then a public resizer. A failed CDN no longer leaves a blank card.
- **Episode ranges.** `1–50`, `51–100`, `101+` tabs generated from the real
  season total, with the range preserved across re-renders.
- **Glass interface.** Frosted panels, animated hero slides, spring motion and
  persisted light and dark themes.
- **Instant home.** The UI paints immediately while the VPN connects in the
  background.

### Changed

- The VPN panel reports the actual route. Relay mode names the verified country;
  WARP mode does not promise a country it cannot prove.
- Rapid country changes cancel the previous scan. The newest request wins, and a
  manual OFF is never overwritten by a late scan result.
- Light theme text tokens were darkened for contrast on home, detail, settings
  and VPN surfaces. Gold-on-dark accent text was replaced where it fell below
  AA.
- The updater downloads to a temporary folder and only exposes Install after
  the checksum matches.
- Episode range switches reset the list instead of appending duplicates.

### Fixed

- Chromium proxy rules now use `socks5://host:port`. The old `socks5=host:port`
  form was ignored silently and leaked direct traffic.
- MITM proxies are rejected by the second-host egress comparison.
- Poster failures recover through the local proxy and resizer instead of
  showing a permanent placeholder.
- Safe search no longer returns documents from the isolated 18+ store. A test
  document written to the isolated index was deduplicated on re-index and never
  appeared in safe results.
- Updater checksum mismatches abort the download with the expected and actual
  digests, and leave the installed version untouched.
- Light-theme VPN status rows and brand text now meet AA contrast.

### Security

- Adult catalogue identifiers, endpoints and vectors remain outside the public
  shell, public search and safe index.
- The age gate is the only route into adult reading. Deep search and the 18+
  video lane reuse the same verification.
- Android privileged routes still require the per-session token, and every
  first-party `.js` asset remains AES-256-GCM ciphertext at rest.
- Relay verification compares two independent HTTPS endpoints before a proxy is
  handed to Chromium or the Android tunnel.

### Verified

- Windows, packaged build: AI `mode=onnx`, `Xenova/all-MiniLM-L6-v2`, safe index
  762 documents, isolated index 0.
- Semantic search: warm queries 9–19 ms; similar section 16 unique cards in
  about 112 ms; isolated test item absent from safe search.
- VPN, desktop: US relay egress `US` at `ATL`; UK relay egress `GB` in London;
  Japan relay egress `JP` at `NRT`; Chromium trace IP matched the panel IP;
  uptime advanced from `00:00:02` to `00:00:06` and continued ticking.
- VPN, packaged build: GB relay connected with matching egress; OFF returned
  Chromium to the direct `IN` / `BOM` route; WARP fallback reported `IN` / `BOM`.
- Updater: valid `SHA256SUMS.txt` downloaded and verified; a wrong expected hash
  was rejected with a mismatch error; modal and progress elements present.
- Posters: 104 cards, 104 poster elements, 0 broken; a deliberately missing TMDB
  image recovered through the fallback chain.
- Episodes: 137-episode demo produced `1–50`, `51–100`, `101–137`; the last tab
  showed episodes 101–137 with no duplicates.
- Contrast: zero real failures on home, detail, settings and VPN surfaces in
  both themes. The active Safe pill was confirmed as dark text over its separate
  green thumb, not a failure.
- Motion: hero Ken Burns, glass blur and spring transitions present; reduced
  motion collapses durations.
- JavaScript: `node --check` passes for `main.js`, `preload.js`, `renderer.js`,
  `libraries.js`, `relay.js` and `vpn.js`. Java sources compile with `javac`.
- APK: universal, `versionCode=6`, `versionName=1.4.1`, four ABIs, 52 native
  libraries, ONNX model and `infinite icon.jpeg` present, signature verified.

### Artifacts

| File | Bytes | SHA-256 |
|---|---:|---|
| `SuperBox-Setup-1.4.1.exe` | 248,664,675 | `D72EFC55CF2E9F40FDD4AB8F683DC816DF4C29F57147E61BB446C7331BCF8CFF` |
| `SuperBox-1.4.1.apk` | 302,262,719 | `14246D09DC9C5A6080525B614D895172EB5DBBC941ED6CDE36576D7D1ABE92D8` |

## [1.4.0] - 2026-11-24

**The intelligence release.** Recommendations moved on-device, the reader gained
a full HUD, every catalogue shipped behind one private shell, and the VPN became
a control panel instead of a status light.

### Added

- Offline q8 `all-MiniLM-L6-v2` ONNX model, tokenizer and runtime bundled with
  both apps. Loading uses `local_files_only: true`.
- 384-dimensional semantic matching with batched candidate embedding, cached
  document vectors and 12–16 similar previews with match pills.
- Independent safe and adult vector partitions, with the safe index rejecting
  adult documents.
- Reader HUD with paged, vertical and continuous modes, a chapter drawer,
  progress, chapter jump and keyboard or swipe input.
- Strict language filtering that omits chapters without a hosted page.
- Episode range tabs (`1–50`, `51–100`, `101+`) and a season selector.
- Non-blocking metadata fallback when the primary service is slow.
- Scoped search on every surface, with deep search behind the age gate.
- VPN panel with status chip, pulse ring, power copy, manual ON/OFF, latency,
  Auto-Region and searchable region cards.
- Native adapters, detail pages, chapter lists and readers for the complete
  reading catalogue set.
- Private 18+ reading vault and a separate 18+ video lane, both age-gated.
- Desktop and Android parity for the merged AI, reader and search layers.

### Changed

- The AI backend is part of both apps: one renderer state, one adult mode and
  one scoped search path.
- Candidate embedding runs in batches of 16 instead of one pass per title.
- Android serves `.mjs` as JavaScript and `.wasm` as `application/wasm`, and
  accepts model assets up to 40 MB.
- Reader page caches, covers and chapter lists are scoped to the active
  catalogue and language.
- Version 1.4.0; APK `versionCode=5`.

### Fixed

- `undici` and `TLSSocket` failures log once and fail the request instead of
  raising a process-level crash dialog.
- Every outbound fetch has a timeout, retry budget and stream error handler.
- Late AI responses are discarded when the seed changes.
- Episode rows no longer duplicate when a range tab is reselected.
- Reader mode changes preserve the current page.
- The VPN chip reports manual OFF and direct mode correctly.
- A failed ONNX load falls back to TF-IDF without disabling recommendations.
- Mobile AI assets decrypt before use, so the bundled runtime and model load
  from the encrypted asset store.

## [1.3.0] - 2026-11-12

**The everywhere release.** An embedded open-source VPN, restored playback on
both platforms, every catalogue wired, and a native reading room.

### Added

- Cloudflare WARP over MASQUE, bundled with both apps, with anonymous
  registration and a gate that stays closed until the tunnel is healthy.
- 13 region profiles with 12 endpoint profiles each, rotated for redundancy.
- Desktop transport: hidden local proxy, `undici` agent and Chromium proxy
  configuration, with loopback bypassed.
- Android transport: bundled native core per ABI, loopback upstream proxy and
  WebView proxy routing.
- Spotlight hero, front-page rows, detail pages, seasons, episodes and audio
  tracks on both platforms.
- Media proxy with a small first window, larger follow-ups, parallel range
  workers and a scoped direct path for the CDN that rejects VPN egress.
- Searchable internal catalogue directory with native rows where an API exists
  and an in-app shell everywhere else.
- Reading room with public catalogue APIs, genre and age filters, cached covers
  and pages, native readers and an external-chapter fallback card.
- Language, format and genre filters with request sequencing and cancellation.
- IPv6-first transport with an IPv4 fallback ladder.
- Signed-URL capture for players that mint a verification token.
- Universal APK with four ABIs and `versionCode=4`.

### Changed

- Auto-region is preference-only while the tunnel is healthy; a healthy tunnel
  is never torn down mid-session.
- VPN stop and restart wait for port release on both platforms.
- Covers are rewritten to the working image host, learned once and cached.
- Catalogue requests retry once to survive rate limits.

### Fixed

- Signed media URLs are used unescaped, and the media route returns real
  `206 video/mp4` windows instead of anti-bot HTML.
- Retry bookkeeping and stale play payloads.
- Image cache rejects anti-bot HTML by checking magic bytes.
- External-only chapters no longer open a blank reader.
- Quality rows no longer repeat titles or show model and category tiles, and
  play the highest signed rendition.
- Signed HLS URLs are preserved end to end.
- Home shelves tag every descriptor with its resolver, so no row is empty.
- The signed verification URL is captured and played when the media CDN rejects
  the platform TLS fingerprint.

## [1.2.0] - 2026-11-09

**The hardening release.** Faster cold starts, self-healing artwork, a universal
APK and a playback ladder that keeps trying until a source plays.

### Added

- Universal fat APK with every ABI plus a bundled FFmpeg decoder archive stored
  uncompressed for zero-copy loading.
- Stale-while-revalidate row cache: shelves paint from local storage first and
  refresh silently.
- Viewport-driven row hydration, with the first rows eager and the rest loading
  shortly before they scroll into view.
- Three-tier artwork fallback: local cache, origin, then image resizer.
- Native video error handling, load watchdogs and a fallback-to-embed-to-page
  handoff when a direct stream never starts.
- Desktop stall watchdog that rotates sources only after zero progress and
  cleans media listeners between sources.
- Headless verification mode with process-level audio mute, a hidden window and
  a debugging port.

### Changed

- Desktop releases are NSIS-only; portable and split builds are gone.
- Signed-file extraction uses a fast path, a resolver cache and reuse with
  automatic re-signing on failure.
- Episode requests carry a timeout and purge cached URLs on gateway errors.
- Version 1.2.0; APK `versionCode=3`.

### Fixed

- Galleries and adult lanes that never resolved now race the backend route
  against the client parser.
- Infinite loading shelves: every row has a ceiling and paints cache first.
- Memory and listener leaks when switching sources.
- Dead-image replay and stuck initial placeholders.

## [1.1.0] - 2026-11-05

**The unification release.** One library, faster startup, reliable artwork,
working HLS/DASH/MP4 playback and a hardened Android build.

### Added

- Unified library layer: Movies, Series and Anime render extra-library rows
  inline, with filter chips and combined search.
- Bundled HLS and DASH engines with lazy loading, media-error recovery and an
  ordered quality fallback chain.
- Disk caches for API JSON, metadata, proxied pages, images and manifests.
- Per-session localhost token. Privileged endpoints reject requests without it,
  and the token is injected into the page at serve time.
- AES-256-GCM encryption for every JavaScript asset at rest, plus obfuscation
  of first-party scripts.
- Image retry handling so transient CDN failures do not leave cards stuck.
- New infinity app icon across Android mipmaps and the Windows executable.

### Changed

- The old vault namespace was folded into the library layer.
- Home paints from local storage, then refreshes in the background.
- Stream requests use smaller first windows and parallel chunks.
- Library fetches go through the local proxy, eliminating CORS failures.
- The challenge detector no longer rejects large pages that merely contain a
  warning block.
- Version 1.1.0; the baked-in metadata key was removed from the renderer and
  injected server-side.

### Fixed

- The page fetch wrapper signs same-origin absolute loopback URLs, restoring
  live TV and catalogue calls.
- Stale view state no longer survives a tab switch.

## [1.0.0] - 2026-11-05

**The first standalone SuperBox release.** One brand, two apps, one library.

### Added

- A separate curated library with its own drawer group, hero, sections and
  infinity motif.
- Catalogue sheet reachable from the hero, the drawer and Me, naming every
  catalogue behind the library.
- Gold infinite-aura visual system: breathing logo glow, aura rings, an
  infinity watermark, source chips and a drawer card.
- Native playback for MP4 and HLS streams, with an ordered provider ladder that
  rotates past dead shells.
- Touch-first Android UI: five-tab navigation, search, details, seasons,
  episodes, quality/audio/speed sheets and rotation.
- Windows installer with a normal wizard and a freely chosen install folder or
  drive.

### Changed

- The extended library is branded SuperBox Vault everywhere; upstream brand
  names were removed from the shipped UI.
- The APK is signed with the SuperBox release key and verified before
  packaging.

### Verified

- Spotlight: 226 cards on Home; Movies 103, Series 115, Anime 26.
- Shared library: five rows and 104 cards on Home; 193 web-series titles; live
  TV with 17 groups and 200 channels.
- Detail, catalogue sheet and native playback tested on the reference emulator.
- APK signature and SHA-256 recorded in the release notes.

[1.5.0]: https://github.com/mohdziauddin2006-cloud/superbox/releases/tag/v1.5.0
[1.4.5]: https://github.com/mohdziauddin2006-cloud/superbox/releases/tag/v1.4.5
[1.4.4]: https://github.com/mohdziauddin2006-cloud/superbox/releases/tag/v1.4.4
[1.4.2]: https://github.com/mohdziauddin2006-cloud/superbox/releases/tag/v1.4.2
[1.4.1]: https://github.com/mohdziauddin2006-cloud/superbox/releases/tag/v1.4.1
[1.4.0]: https://github.com/mohdziauddin2006-cloud/superbox/releases/tag/v1.4.0
[1.3.0]: https://github.com/mohdziauddin2006-cloud/superbox/releases/tag/v1.3.0
[1.2.0]: https://github.com/mohdziauddin2006-cloud/superbox/releases/tag/v1.2.0
[1.1.0]: https://github.com/mohdziauddin2006-cloud/superbox/releases/tag/v1.1.0
[1.0.0]: https://github.com/mohdziauddin2006-cloud/superbox/releases/tag/v1.0.0
