/* Provider CDNs frequently use expired / self-signed / incomplete-chain
   certificates. Disable strict TLS verification for the Node side BEFORE any
   module (including srv2.js) can open a socket. */
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

/* main.js - SuperBox (Electron main process)
   ----------------------------------------------------------------------------
   1. One BrowserWindow that loads the local UI with loadFile() - no localhost
      static server, no port 46900, no "UI failed to load" class of errors.
   2. Network-level ad / tracker / popup shield: ONE onBeforeRequest listener
      with a media-extension allowlist so legitimate stream hosts are NEVER
      eaten by the rule regex.
   3. Response-header surgery: X-Frame-Options and CSP frame-ancestors are
      stripped from every response, so valid external video players are
      permitted to render inside the application window.
   4. setWindowOpenHandler -> deny on every web contents: no popups, no
      top-level ad hijacks.
   5. The SuperBox backend (srv2.js) runs alongside on 46901-46903 and now
      also serves the SuperBox catalog + play resolver.
   --------------------------------------------------------------------------- */
const { app, BrowserWindow, shell, ipcMain, session, dialog, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

/* SuperBox Shield: the embedded WARP/MASQUE core. It must install the
   process-wide dispatcher BEFORE srv2.js is required, otherwise the first
   backend requests would leak around the tunnel. The tunnel itself starts in
   app.whenReady(); the UI renders a gate until /vpn/status reports warp=on. */
const vpn = require('./vpn');
try { vpn.installDispatcher(); } catch (e) { logLine('ERROR', 'VPN dispatcher failed', e); }

if (process.env.SB_USER_DATA) {
  try {
    const customUd = path.resolve(process.env.SB_USER_DATA);
    fs.mkdirSync(customUd, { recursive: true });
    app.setPath('userData', customUd);
  } catch (e) {}
}

/* One instance only: launching the shortcut twice focuses the open window. */
const gotLock = app.requestSingleInstanceLock();
/* Headless verification mode: the UI still renders (and CDP works) but no
   window is ever shown. Used by CI and by the agent's background tests. */
const HEADLESS = process.env.SB_HEADLESS === '1';
/* Strip Chromium AutomationControlled blink flag so persist:sb-books matches clean desktop Chrome. */
app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled');
/* Headless verification must be completely silent: Chromium's audio output is
   disabled at the process level, and the window is additionally muted below.
   This applies only to SB_HEADLESS runs - a normal user launch keeps sound. */
if (HEADLESS) {
  app.commandLine.appendSwitch('mute-audio');
  app.commandLine.appendSwitch('disable-audio-output');
  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
  /* Chromium only honours switches that precede the app path, and Electron
     treats later args as app args. Registering CDP here makes headless
     probes independent of launch-order quirks. */
  app.commandLine.appendSwitch('remote-debugging-port', '9333');
}
/* Linux containers and minimal distros often mount /dev/shm at 64 MB;
   Chromium's shared-memory allocator then kills renderer tabs mid-playback.
   The disk-backed shm path is slower but stable on every Linux target. */
if (process.platform === 'linux') {
  app.commandLine.appendSwitch('disable-dev-shm-usage');
}
if (!gotLock) {
  app.exit(0);
} else {
  app.on('second-instance', function () {
    if (!win || win.isDestroyed() || HEADLESS) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
}

/* ---------------------------------------------------------------------------
   CRASH / STARTUP INSTRUMENTATION
   A packaged app has no visible terminal: anything thrown before the window
   opens would look like "double-click did nothing". Every boot milestone and
   every uncaught error is therefore written to a persistent log first, then
   surfaced in a native error box. Logging itself can never throw.
   --------------------------------------------------------------------------- */
let LOG_FILE = '';
function pickLogFile() {
  const candidates = [];
  try { candidates.push(path.join(app.getPath('userData'), 'superbox.log')); } catch (e) {}
  try {
    if (process.env.PORTABLE_EXECUTABLE_DIR) {
      candidates.push(path.join(process.env.PORTABLE_EXECUTABLE_DIR, 'SuperBox.log'));
    }
  } catch (e) {}
  try { candidates.push(path.join(path.dirname(process.execPath), 'SuperBox.log')); } catch (e) {}
  try { candidates.push(path.join(os.tmpdir(), 'SuperBox.log')); } catch (e) {}
  for (let i = 0; i < candidates.length; i++) {
    try {
      fs.mkdirSync(path.dirname(candidates[i]), { recursive: true });
      fs.appendFileSync(candidates[i], '');
      return candidates[i];
    } catch (e) {}
  }
  return '';
}
LOG_FILE = pickLogFile();

function logLine(level, message, err) {
  let detail = '';
  if (err) {
    detail = ' :: ' + (err && err.stack ? err.stack : String(err));
  }
  const line = '[' + new Date().toISOString() + '] [' + level + '] ' + message + detail + '\n';
  try { if (LOG_FILE) fs.appendFileSync(LOG_FILE, line); } catch (e) {}
  /* A detached / packaged launch has no stderr reader. Writing to a broken
     pipe raises an async EPIPE on the stream (not a throw), which used to
     reach uncaughtException and pop a modal error box on a healthy app.
     The file log above is the source of truth; stderr is best-effort only. */
  try {
    if (process.stderr && process.stderr.writable && !process.stderr.destroyed) {
      process.stderr.write(line, function () {});
    }
  } catch (e) {}
}
try { process.stderr.on('error', function () {}); } catch (e) {}

function showFatal(title, message, err) {
  logLine('FATAL', message, err);
  try {
    const detail = err && err.stack ? err.stack : (err ? String(err) : '');
    dialog.showErrorBox(
      'SuperBox - ' + title,
      message + '\n\n' + detail + (LOG_FILE ? '\n\nLog file:\n' + LOG_FILE : '')
    );
  } catch (e) {}
}

/* A dropped TLS socket is not a crash. undici reports every reset as
   `TypeError: terminated` with the real code tucked inside `cause`, and an
   uncaught one used to pop the modal "SuperBox - Crash" box. Classify the
   whole family once and treat it as a logged network event. */
function isTransientNetError(err) {
  if (!err) return false;
  var parts = [];
  try {
    parts.push(String(err.code || ''), String(err.message || err));
    if (err.cause) parts.push(String(err.cause.code || ''), String(err.cause.message || err.cause));
    if (err.errors && err.errors.length) {
      err.errors.slice(0, 3).forEach(function (e) { parts.push(String((e && (e.code || e.message)) || '')); });
    }
  } catch (e) {}
  return /terminated|UND_ERR|ECONNRESET|ECONNABORTED|EPIPE|ETIMEDOUT|ESOCKETTIMEDOUT|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ENOTFOUND|socket hang up|other side closed|client network socket disconnected|premature close|aborted|TLS|SSL|EPROTO|ECONNREFUSED|net::ERR_/i
    .test(parts.join(' '));
}
process.on('uncaughtException', function (err) {
  if (isTransientNetError(err)) {
    logLine('WARN', 'Ignored network stream error: ' + String((err && (err.code || err.message)) || err).slice(0, 180));
    return;
  }
  if (err && (err.code === 'EPIPE' || err.code === 'ECONNRESET')) {
    logLine('WARN', 'Ignored stream error: ' + err.code);
    return;
  }
  showFatal('Crash', 'The application hit an unrecoverable error.', err);
});
process.on('unhandledRejection', function (reason) {
  if (isTransientNetError(reason)) {
    logLine('WARN', 'Network request ended early: ' + String((reason && (reason.code || reason.message)) || reason).slice(0, 180));
    return;
  }
  logLine('ERROR', 'Unhandled promise rejection', reason);
});

app.on('child-process-gone', function (_event, details) {
  try { logLine('ERROR', 'Child process gone: ' + JSON.stringify(details)); } catch (e) {}
});
app.on('render-process-gone', function (_event, _contents, details) {
  try { logLine('ERROR', 'Renderer process gone: ' + JSON.stringify(details)); } catch (e) {}
});
app.on('gpu-process-crashed', function (_event, killed) {
  logLine('ERROR', 'GPU process crashed (killed=' + killed + ')');
});
process.on('exit', function (code) { logLine('INFO', 'Process exit code ' + code); });

logLine('INFO', 'Boot start | version=' + app.getVersion() + ' | electron=' + process.versions.electron +
  ' | node=' + process.versions.node + ' | exe=' + process.execPath + ' | dir=' + __dirname);

app.userAgentFallback =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

/* Each external site gets its own renderer process: a broken stream page can
   never take the app's own renderer down. Autoplay + timers run unthrottled so
   provider playback and watchdogs stay accurate. */
app.commandLine.appendSwitch('site-per-process');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');

/* ---------------------------------------------------------------------------
   EMBEDDED BACKEND (srv2.js)
   It starts the HTTP listeners as a require side effect. A failure there must
   never take the main process down before the UI has a chance to open, so the
   load is isolated and reported instead of escaping to the top level.
   --------------------------------------------------------------------------- */
let proxyError = null;
let downloads = null;
try {
  try { process.env.SB_USER_DATA = app.getPath('userData'); } catch (e) {}
  global.__superboxLog = logLine;
  require(path.join(__dirname, 'srv2.js'));
  downloads = require(path.join(__dirname, 'downloads.js'));
  logLine('INFO', 'srv2.js loaded; backend listeners requested on 46901-46903');
  /* A listener that failed to bind must not look like a healthy backend. */
  setTimeout(function () {
    try {
      const mod = require(path.join(__dirname, 'srv2.js'));
      logLine('INFO', 'srv2 live port=' + mod.LIVE_PORT() +
        ' startError=' + (mod.START_ERROR() ? String(mod.START_ERROR().message || mod.START_ERROR()) : 'none'));
    } catch (e) {}
  }, 1200);
} catch (err) {
  proxyError = err;
  logLine('ERROR', 'srv2.js failed to initialise', err);
}

let win = null;

/* ---------------------------------------------------------------------------
   AGGRESSIVE AD & POPUP SHIELD
   One regex covers every known ad network, tracker, popunder farm and generic
   ad-serving path. Real media files are explicitly allow-listed BEFORE the
   regex runs, so a legitimate stream host can never be blocked by accident.
   --------------------------------------------------------------------------- */
const AD_BLOCK_RE = new RegExp([
  'doubleclick', 'googlesyndication', 'googleadservices', 'google-analytics', 'googletagmanager', 'adservice',
  'exoclick', 'exosrv', 'exdynsrv', 'realsrv', 'magsrv', 'juicyads', 'trafficjunky', 'trafficstars', 'trafficfactory',
  'popads', 'popcash', 'propellerads', 'adsterra', 'hilltopads', 'clickadu', 'clickaine', 'onclickads',
  'tsyndicate', 'mgid', 'outbrain', 'taboola', 'adnxs', 'criteo', 'pubmatic', 'rubiconproject', 'openx',
  'smartadserver', 'adform', 'amazon-adsystem', 'admaven', 'adspyglass', 'adcash', 'adroll', 'adtrue', 'adyoulike',
  'adnium', 'adplugg', 'adpushup', 'adriver', 'bidswitch', 'casalemedia', 'districtm', 'gumgum', 'inmobi',
  'loopme', 'nativeads', 'onetag', 'sharethrough', 'smaato', 'sonobi', 'spotx', 'teads', 'tremor', 'triplelift',
  'unrulymedia', 'vidazoo', 'viqeo', 'yieldmo', 'zergnet', 'revcontent', 'histats', 'statcounter',
  'quantserve', 'scorecardresearch', 'clckd', 'afu\\.php', 'wwdme', 'popunder', 'preroll',
  'adserver', 'adsbygoogle', 'vast\\.xml', 'vpaid', 'adtng',
  'youtube\\.com\\/api\\/stats\\/ads', 'youtube\\.com\\/pagead', 'youtube\\.com\\/ptracking',
  'youtube\\.com\\/api\\/stats\\/qoe', 'youtube\\.com\\/get_midroll_info', 'youtubei\\/v1\\/log_event'
].join('|'), 'i');

const MEDIA_ALLOW_RE = /\.(mp4|m3u8|ts|m4v|webm|mpd|vtt|srt|key)(\?|#|$)/i;

function isBlockedUrl(u) {
  if (!u) return false;
  const s = String(u);
  /* NEVER block the app's own local servers or local files. */
  if (/^https?:\/\/(127\.0\.0\.1|127\.0\.0\.2|localhost)(:|\/|$)/i.test(s)) return false;
  if (/^file:\/\//i.test(s)) return false;
  /* NEVER block YouTube's actual media CDN or poster CDN. The ad regex only
     targets YouTube's ad/telemetry paths, never googlevideo itself. */
  if (/^https?:\/\/[^/]*(googlevideo\.com|ytimg\.com|youtube-nocookie\.com\/embed)/i.test(s)) return false;
  /* NEVER block real media files - ads almost never wear a media extension,
     while legitimate stream hosts always do. */
  if (MEDIA_ALLOW_RE.test(s)) return false;
  try { return AD_BLOCK_RE.test(s); } catch (e) { return false; }
}

function hardenContents(contents) {
  try {
    contents.setWindowOpenHandler(function () { return { action: 'deny' }; });
    contents.on('will-navigate', function (event, navigationUrl) {
      try {
        if (probeJobs.has(contents.id)) {
          if (isBlockedUrl(navigationUrl)) { event.preventDefault(); return; }
          if (/^https?:\/\//i.test(String(navigationUrl || ''))) return;
        }
        const parsed = new URL(navigationUrl);
        if (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') return;
        if (parsed.protocol === 'file:') return;
      } catch (e) {}
      event.preventDefault();
    });
  } catch (e) {}
}

const probeJobs = new Map();
const probeReqHeaders = new Map();
const chromiumReqOverrides = new Map();
const chromiumReqById = new Map();
const chromiumRedirectUrls = new Map();
let chromiumReqSeq = 0;
let activeProbeCount = 0;
let resolveWebHooksReady = null;
const webHooksReady = new Promise(function (r) { resolveWebHooksReady = r; });

function pruneReqMaps() {
  const cutoff = Date.now() - 35000;
  if (probeReqHeaders.size > 400) {
    probeReqHeaders.forEach(function (v, k) { if (v.ts < cutoff) probeReqHeaders.delete(k); });
  }
  if (chromiumRedirectUrls.size > 400) {
    chromiumRedirectUrls.forEach(function (v, k) { if (v.ts < cutoff) chromiumRedirectUrls.delete(k); });
  }
  if (chromiumReqById.size > 400) {
    chromiumReqById.forEach(function (v, k) { if (v.ts < cutoff) chromiumReqById.delete(k); });
  }
}

function normalizeCapturedHeaders(raw, fallbackReferer) {
  const out = {};
  if (raw && typeof raw === 'object') {
    Object.keys(raw).forEach(function (k) {
      const lk = String(k || '').toLowerCase();
      const val = Array.isArray(raw[k]) ? raw[k][0] : raw[k];
      if (!val) return;
      if (lk === 'referer') out.referer = String(val);
      else if (lk === 'origin') out.origin = String(val);
      else if (lk === 'cookie') out.cookie = String(val);
      else if (lk === 'user-agent') out.userAgent = String(val);
    });
  }
  if (!out.referer && fallbackReferer) out.referer = String(fallbackReferer);
  if (!out.origin && out.referer) {
    try { out.origin = new URL(out.referer).origin; } catch (e) {}
  }
  return out;
}

async function collectSessionCookies(urls) {
  const jar = new Map();
  const list = Array.isArray(urls) ? urls : [urls];
  for (let i = 0; i < list.length; i++) {
    const u = list[i];
    if (!u || !/^https?:/i.test(u)) continue;
    try {
      const ck = await session.defaultSession.cookies.get({ url: u });
      if (Array.isArray(ck)) {
        ck.forEach(function (c) {
          if (c && c.name) jar.set(c.name, c.name + '=' + (c.value || ''));
        });
      }
    } catch (e) {}
  }
  return Array.from(jar.values()).join('; ');
}

function isExtractableMedia(url, ct, fullSize, allowDash) {
  if (!url || !/^https?:/i.test(url)) return false;
  if (/^https?:\/\/(?:127\.0\.0\.1|127\.0\.0\.2|localhost)(?::|\/|$)/i.test(url)) return false;
  if (isBlockedUrl(url)) return false;
  const clean = url.split(/[?#]/)[0];
  const lowCt = String(ct || '').toLowerCase();
  const hasHlsCt = /mpegurl/i.test(lowCt);
  const hasDashCt = !!allowDash && /dash\+xml/i.test(lowCt);
  const hasVideoCt = /^video\//i.test(lowCt) && !/mp2t/i.test(lowCt);
  if (/(?:^|[\/_-])(seg[-_]?\d+|chunk[-_]?\d+|init[-_])/i.test(clean)) return false;
  if (/\.vfm$/i.test(clean) || /\/_protection\//i.test(url)) return false;
  if (/\/(?:notifications|custom-banner|banner|ads?|promo)\/|\/(?:icon|ad|logo|thumb|poster|preview)\.(?:mp4|webm|m4v)$/i.test(url)) return false;
  /* Explicit HLS/DASH/MP4 Content-Type overrides disguised CDN path extensions (e.g. /proxy/...png). */
  if (!hasHlsCt && !hasDashCt && !hasVideoCt) {
    if (/\.(ts|m4s|key|bin|vtt|srt|ass|ttml|jpg|jpeg|png|webp|gif|svg|css|js|woff2?)$/i.test(clean)) return false;
  }
  const kind = downloads ? downloads.guessKind(url, ct) : '';
  const hasPlaylistNameHint = (/^(?:text\/plain|application\/octet-stream)/i.test(lowCt) || !lowCt) &&
    (/(?:^|\/)(?:master|playlist|index|manifest)(?:\.(?:m3u8|m3u|txt))?$/i.test(clean) || /[?&](?:type|format)=[^&]*(?:hls|m3u8)/i.test(url));
  const hasHlsHint = hasHlsCt || /\.m3u8$/i.test(clean) || /\.m3u8\b/i.test(url) || /[?&]type=[^&]*(?:hls|m3u8)/i.test(url) || hasPlaylistNameHint;
  const hasDashHint = hasDashCt || (!!allowDash && /\.mpd$/i.test(clean));
  const hasDirectVideo = hasVideoCt || /\.(mp4|m4v|webm|mov|mkv)$/i.test(clean);
  if (!hasHlsHint && !hasDashHint && !hasDirectVideo) return false;
  if (!allowDash && (kind === 'dash' || /dash\+xml/i.test(lowCt) || /\.mpd$/i.test(clean))) return false;
  if (!hasHlsHint && !hasDashHint && fullSize > 0 && fullSize < (2 * 1024 * 1024)) return false;
  return Boolean((kind && kind !== 'file') || hasHlsHint || (hasDirectVideo && (fullSize === 0 || fullSize >= 2 * 1024 * 1024)));
}

function clickPlayerFrames(probeWin) {
  try {
    if (!probeWin || probeWin.isDestroyed()) return;
    const js = '(function(){try{' +
      'var vs=document.querySelectorAll("video");' +
      'for(var i=0;i<vs.length;i++){try{vs[i].muted=true;if(vs[i].paused&&vs[i].play)vs[i].play().catch(function(){});}catch(e){}}' +
      'var sels=[".jw-icon-display",".jw-display-icon-container",".plyr__control--overlaid",".vjs-big-play-button","[aria-label*=\\"play\\" i]","button[class*=\\"play\\" i]",".play-btn","#play-btn",".art-state-play",".icon-play"];' +
      'for(var s=0;s<sels.length;s++){var el=document.querySelector(sels[s]);if(el&&el.click){try{el.click();}catch(e){}}}' +
      '}catch(e){}})()';
    const root = probeWin.webContents.mainFrame;
    const frames = [];
    const walk = function (f) {
      if (!f) return;
      frames.push(f);
      if (Array.isArray(f.frames)) f.frames.forEach(walk);
    };
    walk(root);
    frames.forEach(function (f) {
      try { f.executeJavaScript(js, true).catch(function () {}); } catch (e) {}
    });
  } catch (e) {}
}

/**
 * Loads an embed/player URL in a hidden, muted offscreen BrowserWindow and captures
 * the first live stream URL plus exact request headers (Referer, Origin, Cookie, User-Agent).
 */
async function extractFromEmbedWindow(embedUrl, opts) {
  opts = opts || {};
  if (!embedUrl || !/^https?:/i.test(embedUrl)) return null;
  await app.whenReady();
  await webHooksReady;
  const timeoutMs = Math.max(4000, Math.min(20000, Number(opts.timeoutMs) || 12000));
  activeProbeCount++;
  let probeWin = null;
  let wcId = -1;
  let done = false;
  let timer = null;
  let settleTimer = null;
  let nudgeTimers = [];
  if (opts.signal && opts.signal.aborted) {
    activeProbeCount = Math.max(0, activeProbeCount - 1);
    return null;
  }

  return await new Promise(function (resolve) {
    let bestCandidate = null;
    let onAbort = null;
    const cleanup = function () {
      if (timer) { clearTimeout(timer); timer = null; }
      if (settleTimer) { clearTimeout(settleTimer); settleTimer = null; }
      nudgeTimers.forEach(function (t) { clearTimeout(t); });
      nudgeTimers = [];
      if (opts.signal && onAbort) {
        try { opts.signal.removeEventListener('abort', onAbort); } catch (e) {}
      }
      if (wcId >= 0) probeJobs.delete(wcId);
      if (probeWin && !probeWin.isDestroyed()) {
        try { probeWin.destroy(); } catch (e) {}
      }
      probeWin = null;
      activeProbeCount = Math.max(0, activeProbeCount - 1);
    };
    const finish = async function (candidate) {
      if (done) return;
      done = true;
      let result = null;
      if (candidate && candidate.url) {
        const hdrs = normalizeCapturedHeaders(candidate.headers, candidate.referer || embedUrl);
        if (!hdrs.cookie) {
          const ck = await collectSessionCookies([candidate.url, hdrs.referer, embedUrl]);
          if (ck) hdrs.cookie = ck;
        }
        result = {
          url: candidate.url,
          kind: candidate.kind || (downloads ? downloads.guessKind(candidate.url, candidate.ct) : 'hls'),
          contentType: candidate.ct || '',
          size: candidate.size || 0,
          headers: hdrs
        };
      }
      cleanup();
      resolve(result);
    };
    if (opts.signal) {
      onAbort = function () { finish(null); };
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      probeWin = new BrowserWindow({
        width: 1280, height: 720,
        show: false, skipTaskbar: true, focusable: false,
        paintWhenInitiallyHidden: true,
        webPreferences: {
          preload: path.join(__dirname, 'preload.js'),
          contextIsolation: true, nodeIntegration: false,
          nodeIntegrationInSubFrames: true,
          webSecurity: false, allowRunningInsecureContent: true,
          backgroundThrottling: false, domStorageEnabled: true,
          spellcheck: false
        }
      });
      try { probeWin.setAudioMuted(true); } catch (e) {}
      try { probeWin.webContents.setAudioMuted(true); } catch (e) {}
      wcId = probeWin.webContents.id;
      probeJobs.set(wcId, {
        embedUrl: embedUrl,
        allowDash: !!opts.allowDash,
        onCandidate: function (cand) {
          if (done || !cand || !cand.url) return;
          const isMaster = /master\.m3u8/i.test(cand.url) || (/\.m3u8/i.test(cand.url) && !/index[-_]s?\d+p/i.test(cand.url));
          if (!bestCandidate || (isMaster && !/master\.m3u8/i.test(bestCandidate.url))) {
            bestCandidate = cand;
          }
          if (isMaster) {
            finish(bestCandidate);
            return;
          }
          if (!settleTimer) {
            settleTimer = setTimeout(function () { finish(bestCandidate); }, 350);
          }
        }
      });
      probeWin.webContents.on('did-frame-finish-load', function () {
        if (!probeWin || probeWin.isDestroyed()) return;
        try { probeWin.webContents.setAudioMuted(true); } catch (e) {}
        clickPlayerFrames(probeWin);
      });
      probeWin.webContents.on('did-fail-load', function (_e, code, _desc, _url, isMain) {
        if (isMain && !bestCandidate && code !== -3) {
          /* Allow a brief moment for nested frames or subrequests; timer covers timeout. */
        }
      });
      nudgeTimers.push(setTimeout(function () { clickPlayerFrames(probeWin); }, 1100));
      nudgeTimers.push(setTimeout(function () { clickPlayerFrames(probeWin); }, 2800));
      nudgeTimers.push(setTimeout(function () { clickPlayerFrames(probeWin); }, 5200));
      timer = setTimeout(function () { finish(bestCandidate); }, timeoutMs);
      const loadOpts = opts.referer ? { httpReferrer: String(opts.referer) } : undefined;
      probeWin.loadURL(embedUrl, loadOpts).catch(function () {});
    } catch (e) {
      cleanup();
      resolve(null);
    }
  });
}

/**
 * Performs a network fetch using Chromium's session.defaultSession.fetch stack
 * (native TLS fingerprint, cookies, redirect URL tracking, and scoped header overrides).
 */
async function chromiumFetch(targetUrl, opts) {
  opts = opts || {};
  await app.whenReady();
  await webHooksReady;
  const token = 'sbreq_' + (++chromiumReqSeq) + '_' + Date.now();
  const custom = { ts: Date.now() };
  if (opts.referer) custom.referer = String(opts.referer);
  if (opts.origin) custom.origin = String(opts.origin);
  if (opts.cookie) custom.cookie = String(opts.cookie);
  if (opts.userAgent) custom.userAgent = String(opts.userAgent);
  if (opts.headers && typeof opts.headers === 'object') {
    Object.keys(opts.headers).forEach(function (k) {
      const lk = String(k || '').toLowerCase();
      if (opts.headers[k] == null) return;
      if (lk === 'referer') custom.referer = String(opts.headers[k]);
      else if (lk === 'origin') custom.origin = String(opts.headers[k]);
      else if (lk === 'cookie') custom.cookie = String(opts.headers[k]);
      else if (lk === 'user-agent') custom.userAgent = String(opts.headers[k]);
    });
  }
  chromiumReqOverrides.set(token, custom);
  const timeoutMs = Math.max(2000, Number(opts.timeoutMs) || 20000);
  const ac = new AbortController();
  let t = null;
  if (opts.signal) {
    if (opts.signal.aborted) ac.abort();
    else opts.signal.addEventListener('abort', function () { ac.abort(); }, { once: true });
  }
  t = setTimeout(function () { ac.abort(new Error('chromiumFetch timeout')); }, timeoutMs);
  const safeInitHeaders = { 'x-sb-req-id': token };
  if (opts.range) safeInitHeaders['Range'] = String(opts.range);
  try {
    const res = await session.defaultSession.fetch(targetUrl, {
      method: opts.method || 'GET',
      headers: safeInitHeaders,
      redirect: 'follow',
      signal: ac.signal
    });
    const tracked = chromiumRedirectUrls.get(token);
    chromiumRedirectUrls.delete(token);
    const finalUrl = (tracked && tracked.url) ? tracked.url : (res.url || targetUrl);
    return { res: res, finalUrl: finalUrl };
  } finally {
    if (t) clearTimeout(t);
    chromiumReqOverrides.delete(token);
    chromiumRedirectUrls.delete(token);
  }
}

/**
 * Loads an HTML page inside an offscreen, muted BrowserWindow using Chromium's
 * native TLS stack & cookies. Fails fast without bypassing if an anti-bot or
 * CAPTCHA gate is returned.
 */
async function fetchHtmlViaElectron(targetUrl, opts) {
  opts = opts || {};
  await app.whenReady();
  await webHooksReady;
  const timeoutMs = Math.max(2500, Math.min(10000, Number(opts.timeoutMs) || 8000));
  return new Promise(function (resolve) {
    let winOff = null;
    let settled = false;
    let timer = null;
    const finish = function (res) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (winOff && !winOff.isDestroyed()) {
        try { winOff.destroy(); } catch (e) {}
      }
      resolve(res || { ok: false, status: 0, html: '', blocked: false });
    };
    try {
      winOff = new BrowserWindow({
        width: 1280,
        height: 800,
        show: false,
        skipTaskbar: true,
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          autoplayPolicy: 'user-gesture-required',
          backgroundThrottling: false,
          spellcheck: false
        }
      });
      try { winOff.setAudioMuted(true); } catch (e) {}
      try { winOff.webContents.setAudioMuted(true); } catch (e) {}
      timer = setTimeout(function () { finish({ ok: false, status: 408, html: '', error: 'timeout' }); }, timeoutMs);
      winOff.webContents.on('did-finish-load', async function () {
        if (settled || !winOff || winOff.isDestroyed()) return;
        try {
          const finalUrl = winOff.webContents.getURL() || targetUrl;
          const html = await winOff.webContents.executeJavaScript('document.documentElement ? document.documentElement.outerHTML : ""');
          const txt = String(html || '');
          const isGate = /just a moment|cf-chl|verify you are human|challenge-platform\/h\/|attention required/i.test(txt.slice(0, 4500));
          if (isGate || txt.length < 300) {
            finish({ ok: false, status: 403, url: finalUrl, html: '', blocked: true });
            return;
          }
          finish({ ok: true, status: 200, url: finalUrl, html: txt, blocked: false });
        } catch (err) {
          finish({ ok: false, status: 500, html: '', error: String((err && err.message) || err) });
        }
      });
      winOff.webContents.on('did-fail-load', function (_e, code) {
        if (code !== -3) finish({ ok: false, status: 0, html: '', error: 'load failed ' + code });
      });
      const loadOpts = opts.referer ? { httpReferrer: String(opts.referer) } : undefined;
      winOff.loadURL(targetUrl, loadOpts).catch(function (e) {
        finish({ ok: false, status: 0, html: '', error: String((e && e.message) || e) });
      });
    } catch (e) {
      finish({ ok: false, status: 0, html: '', error: String((e && e.message) || e) });
    }
  });
}

global.__superboxEmbedExtract = extractFromEmbedWindow;
global.__superboxChromiumFetch = chromiumFetch;
global.__superboxFetchHtml = fetchHtmlViaElectron;

/* ---------------------------------------------------------------------------
   DEDICATED BOOKS SESSION & OFFSCREEN RESOLVER (persist:sb-books)
   --------------------------------------------------------------------------- */
const BOOKS_CHROME_VER = (process.versions && process.versions.chrome) ? process.versions.chrome : '134.0.0.0';
const BOOKS_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' + BOOKS_CHROME_VER + ' Safari/537.36';
const BOOKS_PRELOAD = path.join(__dirname, 'books-preload.js');
const BOOKS_BAD_EXT_RE = /\.(?:exe|bat|cmd|msi|scr|vbs|vbe|ps1|js|jse|wsf|com|pif|jar|dll|sys|lnk|hta)(?:[?#"]|$)/i;
const BOOK_VERIFY_URLS = {
  pdfroom: 'https://pdfroom.com/',
  pdfdrive: 'https://pdfdrive.com.co/',
  oceanofpdf: 'https://oceanofpdf.com/',
  readanybook: 'https://lib.readanybook.com/en/'
};
let booksSession = null;
let booksProxyCfg = { mode: 'direct' };
let activeVerifyWin = null;
const bookCaptureJobs = new Map();
const bookDownloadHandlers = new Map();
const booksHostLocks = new Map();

function booksHostKey(targetUrl) {
  try {
    return new URL(String(targetUrl || '')).hostname.replace(/^www\./i, '').toLowerCase() || 'default';
  } catch (e) {
    return 'default';
  }
}

async function runBooksHostSerialized(targetUrl, fn) {
  const key = booksHostKey(targetUrl);
  const prev = booksHostLocks.get(key) || Promise.resolve();
  let release;
  const next = new Promise(function (resolve) { release = resolve; });
  booksHostLocks.set(key, prev.then(function () { return next; }, function () { return next; }));
  try {
    await prev.catch(function () {});
    return await fn();
  } finally {
    release();
    if (booksHostLocks.get(key) === next) booksHostLocks.delete(key);
  }
}

function cleanChromeUa(rawUa) {
  return String(rawUa || BOOKS_UA)
    .replace(/\s*Electron\/[^\s]+/gi, '')
    .replace(/\s*SuperBox\/[^\s]+/gi, '')
    .trim() || BOOKS_UA;
}

function getBooksSession() {
  if (booksSession) return booksSession;
  booksSession = session.fromPartition('persist:sb-books');
  try { booksSession.setCertificateVerifyProc(function (_req, cb) { cb(0); }); } catch (e) {}
  try { booksSession.setPermissionRequestHandler(function (_wc, _perm, cb) { cb(true); }); } catch (e) {}
  try { booksSession.setUserAgent(BOOKS_UA, 'en-US,en;q=0.9'); } catch (e) {}
  try { booksSession.setProxy(booksProxyCfg).catch(function () {}); } catch (e) {}

  booksSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, function (d, cb) {
    try {
      const u = String(d.url || '');
      if (isBlockedUrl(u)) return cb({ cancel: true });
      const job = d.webContentsId != null ? bookCaptureJobs.get(d.webContentsId) : null;
      if (job && /^https?:/i.test(u) && !BOOKS_BAD_EXT_RE.test(u)) {
        if (/\.(?:pdf|epub)(?:[?#]|$)|Fetching_Resource\.php|openpdfs\.org\/[^/]+\.pdf/i.test(u)) {
          job.onDirectUrl(u, '');
        }
      }
    } catch (e) {}
    cb({ cancel: false });
  });

  booksSession.webRequest.onBeforeSendHeaders({ urls: ['<all_urls>'] }, function (d, cb) {
    try {
      const hh = d.requestHeaders || {};
      const uaKey = Object.keys(hh).find(function (k) { return k.toLowerCase() === 'user-agent'; }) || 'User-Agent';
      hh[uaKey] = cleanChromeUa(hh[uaKey]);
      if (!hh['Accept-Language'] && !hh['accept-language']) {
        hh['Accept-Language'] = 'en-US,en;q=0.9';
      }
      return cb({ requestHeaders: hh });
    } catch (e) {}
    cb({});
  });

  booksSession.webRequest.onHeadersReceived({ urls: ['<all_urls>'] }, function (d, cb) {
    try {
      const job = d.webContentsId != null ? bookCaptureJobs.get(d.webContentsId) : null;
      const u = String(d.url || '');
      const st = d.statusCode || 0;
      if (job && st >= 200 && st < 400 && /^https?:/i.test(u) && !BOOKS_BAD_EXT_RE.test(u)) {
        const hh = d.responseHeaders || {};
        let ct = '', cd = '';
        Object.keys(hh).forEach(function (k) {
          const lk = k.toLowerCase();
          const v = Array.isArray(hh[k]) ? hh[k][0] : hh[k];
          if (lk === 'content-type') ct = String(v || '');
          if (lk === 'content-disposition') cd = String(v || '');
        });
        const isDocCt = /application\/(?:pdf|epub\+zip)/i.test(ct) ||
          (/application\/octet-stream/i.test(ct) && /\.(?:pdf|epub)|filename=/i.test(u + ' ' + cd));
        const isDocUrl = /\.(?:pdf|epub)(?:[?#]|$)|Fetching_Resource\.php/i.test(u) && !/text\/html/i.test(ct);
        if (isDocCt || isDocUrl) {
          job.onDirectUrl(u, ct, cd);
        }
      }
    } catch (e) {}
    cb({});
  });

  booksSession.on('will-download', function (_event, item, webContents) {
    try {
      const wcId = webContents && !webContents.isDestroyed() ? webContents.id : -1;
      const dlHandler = bookDownloadHandlers.get(wcId);
      if (!dlHandler) {
        try { item.cancel(); } catch (e) {}
        return;
      }
      dlHandler(item);
    } catch (e) {
      try { item.cancel(); } catch (e2) {}
    }
  });

  return booksSession;
}

function hasVerifiedBookMagic(buf, url, fileName) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  if (b.length < 8192) return null;
  if (BOOKS_BAD_EXT_RE.test(String(url || '') + ' ' + String(fileName || ''))) return null;
  let start = 0;
  while (start < Math.min(16, b.length) && (b[start] === 0x20 || b[start] === 0x09 || b[start] === 0x0a || b[start] === 0x0d || b[start] === 0xef || b[start] === 0xbb || b[start] === 0xbf)) {
    start++;
  }
  const head = b.subarray(start, Math.min(b.length, start + 16)).toString('latin1');
  if (head.startsWith('%PDF-')) return { format: 'pdf', mimeType: 'application/pdf' };
  if (b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04) {
    return { format: 'epub', mimeType: 'application/epub+zip' };
  }
  return null;
}

async function booksFetch(targetUrl, opts) {
  opts = opts || {};
  await app.whenReady();
  const ses = getBooksSession();
  const timeoutMs = Math.max(2500, Math.min(60000, Number(opts.timeoutMs) || 25000));
  const ac = new AbortController();
  const tm = setTimeout(function () { ac.abort(new Error('booksFetch timeout')); }, timeoutMs);
  const hdrs = Object.assign({ 'User-Agent': BOOKS_UA }, opts.headers || {});
  if (opts.referer && !hdrs.Referer && !hdrs.referer) hdrs.Referer = String(opts.referer);
  try {
    const init = {
      method: opts.method || 'GET',
      headers: hdrs,
      redirect: 'follow',
      signal: ac.signal
    };
    if (opts.body !== undefined) init.body = opts.body;
    const res = await ses.fetch(targetUrl, init);
    const buf = Buffer.from(await res.arrayBuffer());
    const outHdrs = {};
    try { res.headers.forEach(function (v, k) { outHdrs[k.toLowerCase()] = v; }); } catch (e) {}
    return { ok: res.ok, status: res.status, url: res.url || targetUrl, headers: outHdrs, buf: buf };
  } finally {
    clearTimeout(tm);
  }
}

async function electronFetchHtml(targetUrl, opts) {
  opts = opts || {};
  await app.whenReady();
  const ses = getBooksSession();
  const timeoutMs = Math.max(3000, Math.min(18000, Number(opts.timeoutMs) || 10000));
  const waitMs = Math.max(0, Math.min(4000, Number(opts.waitMs) || 400));
  return runBooksHostSerialized(targetUrl, async function () {
    /* Force direct routing on challenged/books verification probes so shared
       WARP proxy IPs do not trigger Turnstile cooldown loops. */
    try { await ses.setProxy({ mode: 'direct' }); } catch (e) {}
    return new Promise(function (resolve) {
    let winOff = null;
    let settled = false;
    let timer = null;
    const finish = async function (res) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      let cookies = '';
      try {
        const list = await ses.cookies.get({ url: (res && res.finalUrl) || targetUrl });
        cookies = list.map(function (c) { return c.name + '=' + (c.value || ''); }).join('; ');
      } catch (e) {}
      if (winOff && !winOff.isDestroyed()) {
        try { winOff.destroy(); } catch (e) {}
      }
      resolve(Object.assign({ ok: false, status: 0, finalUrl: targetUrl, html: '', cookies: cookies, blocked: false }, res || {}, { cookies: cookies }));
    };
    try {
      winOff = new BrowserWindow({
        width: 1280, height: 820, show: false, skipTaskbar: true,
        webPreferences: {
          session: ses,
          preload: BOOKS_PRELOAD,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          autoplayPolicy: 'user-gesture-required',
          backgroundThrottling: false,
          spellcheck: false
        }
      });
      try { winOff.setAudioMuted(true); } catch (e) {}
      try { winOff.webContents.setAudioMuted(true); } catch (e) {}
      winOff.webContents.setWindowOpenHandler(function () { return { action: 'deny' }; });
      timer = setTimeout(function () { finish({ ok: false, status: 408, error: 'timeout' }); }, timeoutMs);

      winOff.webContents.on('did-finish-load', function () {
        setTimeout(async function () {
          if (settled || !winOff || winOff.isDestroyed()) return;
          try {
            if (opts.clickSelector) {
              const selJson = JSON.stringify(String(opts.clickSelector));
              await winOff.webContents.executeJavaScript(
                '(function(){try{var el=document.querySelector(' + selJson + ');if(el&&el.click)el.click();}catch(e){}})()'
              ).catch(function () {});
              await new Promise(function (r) { setTimeout(r, 450); });
            }
            if (opts.waitSelector) {
              const wJson = JSON.stringify(String(opts.waitSelector));
              const deadline = Date.now() + Math.min(3500, Math.max(500, timeoutMs - 2000));
              while (Date.now() < deadline && !settled && winOff && !winOff.isDestroyed()) {
                const found = await winOff.webContents.executeJavaScript('!!document.querySelector(' + wJson + ')').catch(function () { return false; });
                if (found) break;
                await new Promise(function (r) { setTimeout(r, 200); });
              }
            }
            const finalUrl = winOff.webContents.getURL() || targetUrl;
            const html = await winOff.webContents.executeJavaScript('document.documentElement ? document.documentElement.outerHTML : ""');
            const txt = String(html || '');
            const isGate = /just a moment|cf-chl|verify you are human|challenge-platform\/h\/|attention required/i.test(txt.slice(0, 4500));
            if (isGate || txt.length < 240) {
              finish({ ok: false, status: 403, finalUrl: finalUrl, html: '', blocked: isGate });
              return;
            }
            finish({ ok: true, status: 200, finalUrl: finalUrl, html: txt, blocked: false });
          } catch (err) {
            finish({ ok: false, status: 500, error: String((err && err.message) || err) });
          }
        }, waitMs);
      });
      winOff.webContents.on('did-fail-load', function (_e, code, desc) {
        if (code !== -3) finish({ ok: false, status: 0, error: desc || ('load failed ' + code) });
      });
      const loadOpts = opts.referer ? { httpReferrer: String(opts.referer) } : undefined;
      winOff.loadURL(targetUrl, loadOpts).catch(function (e) {
        finish({ ok: false, status: 0, error: String((e && e.message) || e) });
      });
    } catch (e) {
      finish({ ok: false, status: 0, error: String((e && e.message) || e) });
    }
  });
  });
}

async function electronCaptureFile(pageUrl, opts) {
  opts = opts || {};
  await app.whenReady();
  const ses = getBooksSession();
  const timeoutMs = Math.max(5000, Math.min(45000, Number(opts.timeoutMs) || 25000));
  return new Promise(function (resolve) {
    let winOff = null;
    let wcId = -1;
    let settled = false;
    let timer = null;
    let directTried = false;
    let tempFiles = [];

    const finish = function (res) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (wcId >= 0) {
        bookCaptureJobs.delete(wcId);
        bookDownloadHandlers.delete(wcId);
      }
      if (winOff && !winOff.isDestroyed()) {
        try { winOff.destroy(); } catch (e) {}
      }
      tempFiles.forEach(function (tf) {
        try { fs.unlinkSync(tf); } catch (e) {}
      });
      resolve(res || { ok: false, error: 'capture failed' });
    };

    try {
      winOff = new BrowserWindow({
        width: 1280, height: 820, show: false, skipTaskbar: true,
        webPreferences: {
          session: ses,
          preload: BOOKS_PRELOAD,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          autoplayPolicy: 'user-gesture-required',
          backgroundThrottling: false,
          spellcheck: false
        }
      });
      wcId = winOff.webContents.id;
      try { winOff.setAudioMuted(true); } catch (e) {}
      try { winOff.webContents.setAudioMuted(true); } catch (e) {}
      winOff.webContents.setWindowOpenHandler(function () { return { action: 'deny' }; });

      timer = setTimeout(function () {
        finish({ ok: false, error: 'Book capture timeout' });
      }, timeoutMs);

      bookCaptureJobs.set(wcId, {
        onDirectUrl: async function (candUrl, ct, cd) {
          if (settled || directTried) return;
          directTried = true;
          try {
            const got = await booksFetch(candUrl, { referer: opts.referer || pageUrl, timeoutMs: Math.max(15000, timeoutMs - 2000) });
            const magic = got.ok ? hasVerifiedBookMagic(got.buf, got.url, cd) : null;
            if (magic) {
              finish({
                ok: true,
                buffer: got.buf,
                mimeType: magic.mimeType,
                format: magic.format,
                fileName: (cd && /filename="?([^";]+)"?/i.test(cd) && cd.match(/filename="?([^";]+)"?/i)[1]) || ('book.' + magic.format),
                directUrl: got.url || candUrl,
                headers: { Referer: opts.referer || pageUrl, 'User-Agent': BOOKS_UA }
              });
              return;
            }
          } catch (e) {}
          directTried = false;
        }
      });

      bookDownloadHandlers.set(wcId, function (item) {
        const fname = String(item.getFilename() || 'book.pdf');
        if (BOOKS_BAD_EXT_RE.test(fname)) {
          try { item.cancel(); } catch (e) {}
          return;
        }
        const tmp = path.join(os.tmpdir(), 'sb-book-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex') + path.extname(fname || '.bin'));
        tempFiles.push(tmp);
        item.setSavePath(tmp);
        item.once('done', function (_ev, state) {
          if (settled) return;
          if (state !== 'completed') return;
          try {
            const buf = fs.readFileSync(tmp);
            const magic = hasVerifiedBookMagic(buf, item.getURL(), fname);
            if (!magic) return;
            finish({
              ok: true,
              buffer: buf,
              mimeType: magic.mimeType,
              format: magic.format,
              fileName: fname,
              directUrl: item.getURL() || pageUrl,
              headers: { Referer: pageUrl, 'User-Agent': BOOKS_UA }
            });
          } catch (e) {}
        });
      });

      winOff.webContents.on('did-finish-load', async function () {
        if (settled || !winOff || winOff.isDestroyed()) return;
        if (opts.triggerJs) {
          setTimeout(async function () {
            if (settled || !winOff || winOff.isDestroyed()) return;
            try {
              await winOff.webContents.executeJavaScript(String(opts.triggerJs), true);
            } catch (e) {}
          }, 350);
        }
      });
      winOff.webContents.on('did-fail-load', function (_e, code) {
        if (code !== -3 && !directTried) {
          // Wait briefly in case will-download was triggered by navigation
          setTimeout(function () { if (!settled && !directTried) finish({ ok: false, error: 'load failed ' + code }); }, 1500);
        }
      });

      const loadOpts = opts.referer ? { httpReferrer: String(opts.referer) } : undefined;
      winOff.loadURL(pageUrl, loadOpts).catch(function (e) {
        if (!directTried) finish({ ok: false, error: String((e && e.message) || e) });
      });
    } catch (e) {
      finish({ ok: false, error: String((e && e.message) || e) });
    }
  });
}

async function booksStreamToFile(targetUrl, destPath, opts) {
  opts = opts || {};
  await app.whenReady();
  const ses = getBooksSession();
  const timeoutMs = Math.max(5000, Math.min(120000, Number(opts.timeoutMs) || 60000));
  const stallMs = Math.max(4000, Math.min(25000, Number(opts.stallMs) || 12000));
  const ac = new AbortController();
  const totalTimer = setTimeout(function () { ac.abort(new Error('Book stream timeout')); }, timeoutMs);
  let stallTimer = null;
  const resetStall = function () {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(function () { ac.abort(new Error('Book stream stalled (0 bytes for ' + Math.round(stallMs / 1000) + 's)')); }, stallMs);
  };
  const hdrs = Object.assign({ 'User-Agent': BOOKS_UA }, opts.headers || {});
  if (opts.referer && !hdrs.Referer && !hdrs.referer) hdrs.Referer = String(opts.referer);
  let ws = null;
  try {
    resetStall();
    const init = {
      method: opts.method || 'GET',
      headers: hdrs,
      redirect: 'follow',
      signal: ac.signal
    };
    if (opts.body !== undefined) init.body = opts.body;
    const res = await ses.fetch(targetUrl, init);
    if (!res.ok) {
      throw Object.assign(new Error('HTTP ' + res.status), { status: res.status });
    }
    const ct = String(res.headers.get('content-type') || '');
    const cd = String(res.headers.get('content-disposition') || '');
    const totalBytes = Number(res.headers.get('content-length') || 0) || 0;
    const finalUrl = res.url || targetUrl;
    if (/text\/html/i.test(ct) && !/\.(?:pdf|epub)(?:[?#]|$)/i.test(finalUrl)) {
      return { ok: false, isHtml: true, status: res.status, url: finalUrl, ct: ct, cd: cd };
    }
    if (!res.body || typeof res.body.getReader !== 'function') {
      const buf = Buffer.from(await res.arrayBuffer());
      const magic = hasVerifiedBookMagic(buf, finalUrl, cd);
      if (!magic) return { ok: false, isHtml: /text\/html/i.test(ct), status: res.status, url: finalUrl, ct: ct, cd: cd };
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.writeFileSync(destPath, buf);
      if (typeof opts.onProgress === 'function') opts.onProgress(buf.length, totalBytes || buf.length);
      return { ok: true, url: finalUrl, ct: magic.mimeType, format: magic.format, cd: cd, bytes: buf.length };
    }

    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    ws = fs.createWriteStream(destPath);
    const reader = res.body.getReader();
    let received = 0;
    let headBuf = Buffer.alloc(0);
    let checkedMagic = false;
    let detectedFormat = null;
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      resetStall();
      const val = Buffer.from(chunk.value);
      received += val.length;
      if (!checkedMagic) {
        headBuf = Buffer.concat([headBuf, val]);
        if (headBuf.length >= 16) {
          checkedMagic = true;
          let sOff = 0;
          while (sOff < Math.min(16, headBuf.length) && (headBuf[sOff] === 32 || headBuf[sOff] === 9 || headBuf[sOff] === 10 || headBuf[sOff] === 13 || headBuf[sOff] === 239 || headBuf[sOff] === 187 || headBuf[sOff] === 191)) sOff++;
          const hs = headBuf.subarray(sOff, sOff + 8).toString('latin1');
          if (hs.startsWith('%PDF-')) detectedFormat = { format: 'pdf', mimeType: 'application/pdf' };
          else if (headBuf[0] === 0x50 && headBuf[1] === 0x4b && headBuf[2] === 0x03 && headBuf[3] === 0x04) detectedFormat = { format: 'epub', mimeType: 'application/epub+zip' };
          else {
            try { await reader.cancel(); } catch (e) {}
            try { ws.destroy(); fs.unlinkSync(destPath); } catch (e) {}
            return { ok: false, isHtml: /<!doctype|<html|\{/i.test(hs), status: res.status, url: finalUrl, ct: ct, cd: cd };
          }
        }
      }
      if (!ws.write(val)) {
        await new Promise(function (r) { ws.once('drain', r); });
      }
      if (typeof opts.onProgress === 'function') {
        try { opts.onProgress(received, totalBytes); } catch (e) {}
      }
    }
    await new Promise(function (resEnd, rejEnd) {
      ws.on('finish', resEnd);
      ws.on('error', rejEnd);
      ws.end();
    });
    if (!detectedFormat || received < 8192) {
      try { fs.unlinkSync(destPath); } catch (e) {}
      return { ok: false, status: res.status, url: finalUrl, ct: ct, cd: cd };
    }
    return {
      ok: true,
      url: finalUrl,
      ct: detectedFormat.mimeType,
      format: detectedFormat.format,
      cd: cd,
      bytes: received
    };
  } finally {
    clearTimeout(totalTimer);
    if (stallTimer) clearTimeout(stallTimer);
    try { if (ws && !ws.writableEnded) ws.destroy(); } catch (e) {}
  }
}

async function openBookVerifyWindow(sourceId) {
  const src = String(sourceId || 'oceanofpdf').toLowerCase().trim();
  const verifyUrl = BOOK_VERIFY_URLS[src] || BOOK_VERIFY_URLS.oceanofpdf;
  await app.whenReady();
  const ses = getBooksSession();

  if (HEADLESS) {
    return {
      ok: true,
      headless: true,
      verified: false,
      blocked: true,
      source: src,
      verifyUrl: verifyUrl,
      message: 'Interactive verification window suppressed in SB_HEADLESS=1 mode'
    };
  }

  if (activeVerifyWin && !activeVerifyWin.isDestroyed()) {
    try { activeVerifyWin.focus(); } catch (e) {}
    return { ok: false, busy: true, source: src, verifyUrl: verifyUrl };
  }

  return runBooksHostSerialized(verifyUrl, async function () {
    /* Always run Cloudflare Turnstile challenges direct (no proxy) so shared
       WARP exit IPs never spin Turnstile trust checks in a loop. */
    booksProxyCfg = { mode: 'direct' };
    try { await ses.setProxy({ mode: 'direct' }); } catch (e) {}

    return new Promise(function (resolve) {
      let settled = false;
      let checkInFlight = false;
      let pollTimer = null;
      let safetyTimer = null;
      let cookieListener = null;

      const finish = function (res) {
        if (settled) return;
        settled = true;
        if (pollTimer) clearInterval(pollTimer);
        if (safetyTimer) clearTimeout(safetyTimer);
        if (cookieListener) {
          try { ses.cookies.removeListener('changed', cookieListener); } catch (e) {}
        }
        if (activeVerifyWin && !activeVerifyWin.isDestroyed()) {
          try { activeVerifyWin.close(); } catch (e) {}
        }
        activeVerifyWin = null;
        resolve(res);
      };

      try {
        const parentWin = (win && !win.isDestroyed()) ? win : undefined;
        activeVerifyWin = new BrowserWindow({
          parent: parentWin,
          modal: false,
          show: true,
          width: 520,
          height: 640,
          center: true,
          autoHideMenuBar: true,
          backgroundColor: '#0b0e16',
          title: 'SuperBox Source Verification \u2014 Complete Check to Continue',
          webPreferences: {
            session: ses,
            preload: BOOKS_PRELOAD,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            spellcheck: false
          }
        });
        activeVerifyWin.webContents.setWindowOpenHandler(function () { return { action: 'deny' }; });

        const checkReady = async function () {
          if (settled || checkInFlight || !activeVerifyWin || activeVerifyWin.isDestroyed()) return;
          checkInFlight = true;
          try {
            const curUrl = activeVerifyWin.webContents.getURL() || '';
            if (!/^https?:/i.test(curUrl)) return;
            const html = await activeVerifyWin.webContents.executeJavaScript('document.documentElement ? document.documentElement.outerHTML : ""').catch(function () { return ''; });
            const txt = String(html || '');
            const isGate = /just a moment|cf-chl|verify you are human|performing security verification|challenge-platform\/h\/|attention required/i.test(txt.slice(0, 5000));
            if (!isGate && txt.length > 1000) {
              const cks = await ses.cookies.get({ url: curUrl }).catch(function () { return []; });
              const hasCf = cks.some(function (c) { return c && c.name === 'cf_clearance'; });
              const cookieStr = cks.map(function (c) { return c.name + '=' + (c.value || ''); }).join('; ');
              try {
                const ckHost = new URL(curUrl).hostname.toLowerCase();
                if (cookieStr) {
                  fetch('http://127.0.0.1:46901/ck', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ host: ckHost, cookie: cookieStr })
                  }).catch(function () {});
                }
              } catch (e) {}
              /* Return verified DOM HTML immediately so caller parses & paints
                 Reading Room in <500ms with zero redundant second page fetch. */
              finish({
                ok: true,
                verified: true,
                hasCfClearance: hasCf,
                source: src,
                verifyUrl: verifyUrl,
                finalUrl: curUrl,
                html: txt,
                cookies: cookieStr
              });
            }
          } catch (e) {
          } finally {
            checkInFlight = false;
          }
        };

        cookieListener = function (_ev, cookie, _cause, removed) {
          if (!removed && cookie && cookie.name === 'cf_clearance') {
            setTimeout(checkReady, 350);
          }
        };
        ses.cookies.on('changed', cookieListener);
        activeVerifyWin.webContents.on('did-finish-load', function () { setTimeout(checkReady, 250); });
        activeVerifyWin.on('closed', function () {
          activeVerifyWin = null;
          finish({ ok: false, verified: false, cancelled: true, source: src, verifyUrl: verifyUrl });
        });
        safetyTimer = setTimeout(function () {
          finish({ ok: false, verified: false, timeout: true, source: src, verifyUrl: verifyUrl });
        }, 180000);
        pollTimer = setInterval(checkReady, 800);
        activeVerifyWin.loadURL(verifyUrl).catch(function (e) {
          finish({ ok: false, verified: false, source: src, verifyUrl: verifyUrl, error: String((e && e.message) || e) });
        });
      } catch (e) {
        finish({ ok: false, verified: false, source: src, verifyUrl: verifyUrl, error: String((e && e.message) || e) });
      }
    });
  });
}

async function getBooksSessionInfo(probeDom) {
  await app.whenReady();
  const ses = getBooksSession();
  const ua = cleanChromeUa(ses.getUserAgent());
  const out = {
    partition: 'persist:sb-books',
    userAgent: ua,
    hasElectronInUa: /electron/i.test(ua),
    chromeVersion: BOOKS_CHROME_VER,
    preloadFile: fs.existsSync(BOOKS_PRELOAD) ? BOOKS_PRELOAD : '',
    webdriver: undefined
  };
  if (probeDom) {
    let w = null;
    try {
      w = new BrowserWindow({
        width: 400, height: 300, show: false, skipTaskbar: true,
        webPreferences: { session: ses, preload: BOOKS_PRELOAD, contextIsolation: true, nodeIntegration: false, sandbox: true }
      });
      try { w.setAudioMuted(true); } catch (e) {}
      await w.loadURL('data:text/html,<html><body>ok</body></html>');
      const domProps = await w.webContents.executeJavaScript('({ ua: navigator.userAgent, webdriverType: typeof navigator.webdriver, webdriverVal: navigator.webdriver === undefined ? "undefined" : String(navigator.webdriver), hasChrome: !!window.chrome, plugins: navigator.plugins ? navigator.plugins.length : 0 })');
      Object.assign(out, domProps);
    } catch (e) {
      out.probeError = String((e && e.message) || e);
    } finally {
      if (w && !w.isDestroyed()) try { w.destroy(); } catch (e) {}
    }
  }
  return out;
}

global.__superboxBooksFetch = booksFetch;
global.__superboxBooksStream = booksStreamToFile;
global.__superboxBooksOpenStream = async function (targetUrl, opts) {
  opts = opts || {};
  await app.whenReady();
  const ses = getBooksSession();
  const hdrs = Object.assign({ 'User-Agent': BOOKS_UA }, opts.headers || {});
  if (opts.referer && !hdrs.Referer && !hdrs.referer) hdrs.Referer = String(opts.referer);
  const res = await ses.fetch(targetUrl, {
    method: opts.method || 'GET',
    headers: hdrs,
    redirect: 'follow',
    signal: opts.signal
  });
  const outHdrs = {};
  try { res.headers.forEach(function (v, k) { outHdrs[k.toLowerCase()] = v; }); } catch (e) {}
  return { ok: res.ok, status: res.status, url: res.url || targetUrl, headers: outHdrs, body: res.body };
};
global.__superboxElectronFetchHtml = electronFetchHtml;
global.__superboxElectronCaptureFile = electronCaptureFile;
global.__superboxVerifyBookSource = openBookVerifyWindow;
global.__superboxBooksSessionInfo = getBooksSessionInfo;
global.__superboxBooksSetDirect = function (useDirect) {
  booksProxyCfg = useDirect ? { mode: 'direct' } : { proxyRules: 'http=127.0.0.1:46950;https=127.0.0.1:46950;socks=127.0.0.1:46950' };
  if (booksSession) {
    try { return booksSession.setProxy(booksProxyCfg); } catch (e) {}
  }
  return Promise.resolve();
};

/* Cloudflare challenge sniff: Electron's own network stack sees every
   subframe response, so a challenged embed (403/503 + cf-mitigated, or a
   turnstile challenge-platform load) is reported to the renderer BEFORE the
   user could ever stare at "Verifying you are not a robot". */
function cfSniff(details, why) {
  try {
    if (!win || win.isDestroyed() || !win.webContents) return;
    const chain = [];
    let f = details.frame;
    for (let i = 0; f && i < 5; i++) {
      try { if (f.url) chain.push(String(f.url).slice(0, 200)); } catch (e) {}
      f = f.parent;
    }
    win.webContents.send('wab:cf', {
      u: String(details.url || '').slice(0, 240),
      c: chain,
      s: details.statusCode || 0,
      w: why || '',
      t: Date.now()
    });
  } catch (e) {}
}

function createWindow() {
  win = new BrowserWindow({
    width: 1500, height: 940, minWidth: 1080, minHeight: 680,
    backgroundColor: '#050705', autoHideMenuBar: true, title: 'SuperBox',
    show: false,
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false,
      /* The preload also runs inside every direct player iframe - that is how
         a cross-origin embed's dead-media text and media progress reach the
         app without any DOM privileges. */
      nodeIntegrationInSubFrames: true,
      /* External sources play inside sandboxed iframes fed by the local proxy;
         the shell session needs DOM storage, mixed content and per-source user
         agents without ever sharing the app's renderer. */
      webSecurity: false, allowRunningInsecureContent: true,
      backgroundThrottling: false, domStorageEnabled: true,
      plugins: true,
      spellcheck: false
    }
  });
  /* Belt and braces: even if a page tries to force audio, the headless
     verification window is muted at the webContents level. */
  if (HEADLESS) {
    try { win.webContents.setAudioMuted(true); } catch (e) {}
    win.webContents.on('did-frame-finish-load', function () {
      if (!win || win.isDestroyed()) return;
      try { win.webContents.setAudioMuted(true); } catch (e) {}
    });
  }
  const appUrl = 'file:///' + path.join(__dirname, 'index.html').replace(/\\/g, '/');
  logLine('INFO', 'Creating window for ' + appUrl);
  win.once('ready-to-show', function () {
    if (!win || win.isDestroyed()) return;
    if (!HEADLESS) win.show();
    logLine('INFO', 'Window ready-to-show; visible=' + win.isVisible());
  });
  win.loadFile(path.join(__dirname, 'index.html')).catch(function (err) {
    showFatal('UI failed to load', 'The app UI could not be loaded from ' + appUrl, err);
  });
  hardenContents(win.webContents);
  try { win.setMenuBarVisibility(false); } catch (e) {}

  win.webContents.on('did-finish-load', function () {
    logLine('INFO', 'UI finished loading: ' + appUrl);
  });
  win.webContents.on('did-fail-load', function (_e, code, desc, failedUrl, isMainFrame) {
    logLine('ERROR', 'did-fail-load code=' + code + ' desc=' + desc + ' url=' + failedUrl + ' main=' + isMainFrame);
    if (isMainFrame) {
      showFatal('UI failed to load',
        'The window could not load ' + failedUrl + '\nError ' + code + ': ' + desc, null);
    }
  });
  win.webContents.on('console-message', function (_e, level, message) {
    if (level >= 2) logLine('RENDERER', String(message || '').slice(0, 2000));
  });
  win.on('closed', function () { logLine('INFO', 'Window closed'); win = null; });

  /* Self-heal: if the app's own renderer ever dies or wedges, reload it
     automatically instead of leaving a black unresponsive window. */
  let lastHeal = 0;
  win.webContents.on('render-process-gone', function (_e, details) {
    logLine('ERROR', 'Renderer gone: ' + JSON.stringify(details || {}));
    const now = Date.now();
    if (now - lastHeal < 10000) return;
    lastHeal = now;
    setTimeout(function () {
      if (!win || win.isDestroyed()) return;
      Promise.race([
        win.webContents.executeJavaScript('1+1', true).catch(function () { throw new Error('dead'); }),
        new Promise(function (_z, rej) { setTimeout(function () { rej(new Error('wedged')); }, 4000); })
      ]).then(function () {}).catch(function () {
        try { win.webContents.reload(); } catch (e) {}
      });
    }, 600);
  });
}

app.whenReady().then(function () {
  try { app.setAppUserModelId('com.superbox.desktop'); } catch (e) {}
  logLine('INFO', 'app ready');

  /* Shield first: hidden provisioning/tunnel process, then point the whole
     Chromium session at the local proxy. The renderer gate polls
     /vpn/status and only opens the catalogue once WARP reports warp=on. */
  const SHIELD_PROXY_RULES = 'http=127.0.0.1:46950;https=127.0.0.1:46950;socks=127.0.0.1:46950';
  const SHIELD_BYPASS = [
    '<local>', '127.0.0.1', '127.0.0.2', 'localhost', '::1',
    'image.tmdb.org', 'aoneroom.com', '*.aoneroom.com',
    'hakunaymatata.com', '*.hakunaymatata.com',
    '1hanime.com', '*.1hanime.com',
    'huangguodrama.ai', '*.huangguodrama.ai', 'huangguo.chat', '*.huangguo.chat',
    'archive.org', '*.archive.org', 'googlevideo.com', '*.googlevideo.com', 'ytimg.com', '*.ytimg.com',
    'youtube.com', '*.youtube.com', 'youtube-nocookie.com', '*.youtube-nocookie.com',
    'vidfast.pro', '*.vidfast.pro', 'vidfast.vc', '*.vidfast.vc',
    'goldenkite.top', '*.goldenkite.top', 'mintblade.top', '*.mintblade.top',
    'vidlink.pro', '*.vidlink.pro', 'videasy.net', '*.videasy.net', 'videasy.to', '*.videasy.to',
    'vidsrc.pm', '*.vidsrc.pm', 'vidsrc.to', '*.vidsrc.to', 'vidsrc.mov', '*.vidsrc.mov',
    'vidsrc.cc', '*.vidsrc.cc', 'vidprime.top', '*.vidprime.top',
    'flixcdn.cyou', '*.flixcdn.cyou', 'fcxmb.com', '*.fcxmb.com',
    'vidcore.org', '*.vidcore.org', 'embedwave.cc', '*.embedwave.cc',
    'vixsrc.to', '*.vixsrc.to', 'multiembed.mov', '*.multiembed.mov',
    'boldmaal.com', '*.boldmaal.com'
  ].join(',');
  let shieldDirect = false;
  let lastRouteKey = '';
  /* A verified country exit is an HTTP or SOCKS5 relay; Chromium needs the
     matching rule shape. WARP keeps the local CONNECT proxy. */
  const rulesForProxy = function (raw) {
    try {
      const u = new URL(raw);
      /* Electron's proxyRules grammar: scheme=host:port for HTTP, but SOCKS
         must keep the URI spelling. Using socks5=host:port is silently
         ignored by Chromium and sends traffic direct. */
      if (u.protocol === 'socks5:') return 'socks5://' + u.host;
      return 'http=' + u.host + ';https=' + u.host;
    } catch (e) {
      return SHIELD_PROXY_RULES;
    }
  };
  /* Sync Chromium's session proxy strictly to actual tunnel readiness so an
     unready, provisioning, or errored tunnel never breaks playback/feeds. */
  vpn.setListener(function (st) {
    const direct = !(st && st.ok && !st.off && st.enabled !== false);
    const relayProxy = (!direct && st && st.mode === 'relay' && st.proxy) ? st.proxy : '';
    const rules = relayProxy ? rulesForProxy(relayProxy) : SHIELD_PROXY_RULES;
    const key = direct ? 'direct' : (relayProxy || 'shield');
    if (key === lastRouteKey) return;
    lastRouteKey = key;
    shieldDirect = direct;
    try {
      const nextProxyCfg = direct
        ? { mode: 'direct' }
        : { proxyRules: rules, proxyBypassRules: SHIELD_BYPASS };
      session.defaultSession.setProxy(nextProxyCfg).then(function () {
        logLine('INFO', direct ? 'Chromium session switched to direct routing'
          : (relayProxy ? 'Chromium session routed through regional exit ' + relayProxy
            : 'Chromium session routed through SuperBox Shield'));
      }).catch(function (e) {
        logLine('ERROR', 'session proxy switch failed: ' + String((e && e.message) || e));
      });
    } catch (e) {
      logLine('ERROR', 'session proxy switch setup failed: ' + String((e && e.message) || e));
    }
  });
  vpn.start(process.env.SB_VPN_REGION || 'auto').then(function (st) {
    logLine('INFO', 'Shield ready: ' + JSON.stringify(st));
  }).catch(function (e) {
    logLine('ERROR', 'Shield start failed: ' + String((e && e.message) || e));
  });
  try {
    const bootStatus = vpn.status();
    const bootOn = !!(bootStatus && bootStatus.ok && !bootStatus.off && bootStatus.enabled !== false);
    const bootRelay = (bootOn && bootStatus.mode === 'relay' && bootStatus.proxy) ? bootStatus.proxy : '';
    lastRouteKey = bootOn ? (bootRelay || 'shield') : 'direct';
    shieldDirect = !bootOn;
    const bootProxyCfg = bootOn
      ? { proxyRules: bootRelay ? rulesForProxy(bootRelay) : SHIELD_PROXY_RULES, proxyBypassRules: SHIELD_BYPASS }
      : { mode: 'direct' };
    session.defaultSession.setProxy(bootProxyCfg).then(function () {
      logLine('INFO', bootOn ? 'Chromium session routed through SuperBox Shield' : 'Chromium session booted direct until Shield is ready');
    }).catch(function (e) {
      logLine('ERROR', 'session proxy failed: ' + String((e && e.message) || e));
    });
  } catch (e) {
    logLine('ERROR', 'session proxy setup failed: ' + String((e && e.message) || e));
  }

  if (proxyError) {
    showFatal('Streaming engine failed',
      'The embedded streaming engine (srv2.js) did not start. The UI will open, but playback will not work.',
      proxyError);
  }

  session.defaultSession.setPermissionRequestHandler(function (_wc, _perm, cb) { cb(true); });

  /* Accept any upstream certificate in the app window too: embedded player
     frames and provider pages with broken/expired chains must render instead
     of dying with a certificate-verification error. */
  try {
    session.defaultSession.setCertificateVerifyProc(function (_req, cb) { cb(0); });
  } catch (e) {}

  /* ONE listener per event (Electron keeps only the last attached per event). */
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, function (d, cb) {
    try {
      const u = String(d.url || '');
      if (!/\/jsd\//i.test(u) && /cloudflare|cdn-cgi/i.test(u) &&
          (/challenges\.cloudflare\.com\/cdn-cgi\//i.test(u) || /cdn-cgi\/challenge-platform\/h\//i.test(u) || /cf_chl_/i.test(u))) cfSniff(d, 'turnstile');
    } catch (e) {}
    cb({ cancel: isBlockedUrl(d.url) });
  });

  /* Hotlink-protected media CDNs accept a file only when the Referer belongs
     to the site they serve for. Media elements played straight from this
     local page send ours (or none) - rewrite it for media traffic only. */
  const REF_FOR = [
    [/\.eporner\.com$|\.twinrdengine\.com$/i, 'https://www.eporner.com/'],
    [/\.hentaicity\.com$/i, 'https://www.hentaicity.com/'],
    [/\.1hanime\.com$|\.nhplayer\.com$/i, 'https://nhplayer.com/'],
    [/\.rule34video\.com$/i, 'https://rule34video.com/'],
    [/\.xbooru\.com$/i, 'https://xbooru.com/'],
    [/\.googlevideo\.com$/i, 'https://www.youtube.com/'],
    [/\.huangguo\.chat$|\.huangguodrama\.ai$/i, 'https://huangguodrama.ai/'],
    [/\.hakunaymatata\.com$/i, 'https://movieboxph.org/'],
    [/\.vidprime\.top$|\.flixcdn\.cyou$|\.fcxmb\.com$|\.goldenkite\.top$|\.mintblade\.top$/i, 'https://vidprime.top/'],
    [/\.vidfast\.(?:pro|vc)$/i, 'https://vidfast.pro/'],
    [/\.vidlink\.pro$/i, 'https://vidlink.pro/'],
    [/\.videasy\.(?:net|to)$/i, 'https://player.videasy.net/'],
    [/\.vixsrc\.to$/i, 'https://vixsrc.to/'],
    [/\.vidsrc\.(?:pm|to|mov|cc)$/i, 'https://vidsrc.pm/'],
    [/\.embedwave\.cc$/i, 'https://embedwave.cc/'],
    [/\.vidcore\.org$/i, 'https://vidcore.org/']
  ];

  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ['<all_urls>'] }, function (d, cb) {
    try {
      const hh = d.requestHeaders || {};
      const u = d.url || '';
      if (!hh['Accept-Language'] && !hh['accept-language']) {
        hh['Accept-Language'] = 'en-US,en;q=0.9';
      }
      /* Check scoped Chromium fetch overrides via temporary token header or active request ID. */
      const reqIdKey = String(d.id);
      let reqToken = '';
      Object.keys(hh).forEach(function (k) {
        if (k.toLowerCase() === 'x-sb-req-id') {
          reqToken = Array.isArray(hh[k]) ? String(hh[k][0] || '') : String(hh[k] || '');
          delete hh[k];
        }
      });
      let override = reqToken ? chromiumReqOverrides.get(reqToken) : null;
      if (override) {
        override.token = reqToken;
        override.ts = Date.now();
        chromiumReqById.set(reqIdKey, override);
      } else {
        override = chromiumReqById.get(reqIdKey) || null;
      }
      if (override) {
        if (override.referer) hh['Referer'] = override.referer;
        if (override.origin) hh['Origin'] = override.origin;
        if (override.cookie) hh['Cookie'] = override.cookie;
        if (override.userAgent) hh['User-Agent'] = override.userAgent;
        chromiumRedirectUrls.set(override.token || reqIdKey, { url: u, ts: Date.now() });
      }
      /* YouTube embeds loaded inside a file:// renderer send no Referer by default,
         triggering Error 152/153. Keep valid HTTP 127.0.0.1 / localhost referers
         matching ?origin=..., and only seed youtube.com when coming from file:. */
      if (/^https?:\/\/(?:www\.)?(?:youtube\.com|youtube-nocookie\.com)\/embed\//i.test(u) &&
          (d.resourceType === 'subFrame' || d.resourceType === 'document' || d.resourceType === 'xhr')) {
        const curYtRef = hh['Referer'] || hh['referer'] || '';
        if (!curYtRef || /^file:/i.test(curYtRef)) {
          hh['Referer'] = 'https://www.youtube.com/';
          if (!hh['Origin'] && !hh['origin']) hh['Origin'] = 'https://www.youtube.com';
        }
      }
      /* nhplayer's page script refuses to boot without a site Referer. */
      if (/^https?:\/\/nhplayer\.com\//i.test(u) && d.resourceType === 'document') {
        if (!hh['Referer'] && !hh['referer']) hh['Referer'] = 'https://hentai.tv/';
      }
      const isMedia = d.resourceType === 'media' || /\.(mp4|webm|m4v|mov|ts|m4s|mpd|m3u8|key|bin)(\?|#|$)/i.test(u);
      if (!override && isMedia && /^https?:/i.test(u) && !/^https?:\/\/(127\.0\.0\.1|127\.0\.0\.2|localhost)(:|\/)/i.test(u)) {
        const cur = hh['Referer'] || hh['referer'] || '';
        if (!cur || /(127\.0\.0\.1|127\.0\.0\.2|localhost|file:)/i.test(cur)) {
          let o = '';
          try {
            const m = new URL(u);
            for (let i = 0; i < REF_FOR.length; i++) {
              if (REF_FOR[i][0].test(m.hostname)) { o = REF_FOR[i][1]; break; }
            }
            if (!o) o = m.origin + '/';
          } catch (e) {}
          if (o) hh['Referer'] = o;
        }
      }
      const isProbeReq = d.webContentsId != null && probeJobs.has(d.webContentsId);
      const isTrackableMedia = !isProbeReq && /^https?:/i.test(u) &&
        !/^https?:\/\/(?:127\.0\.0\.1|127\.0\.0\.2|localhost)(?::|\/|$)/i.test(u) &&
        (isMedia || d.resourceType === 'xhr' || d.resourceType === 'fetch');
      if (isProbeReq || isTrackableMedia) {
        pruneReqMaps();
        probeReqHeaders.set(reqIdKey, { headers: Object.assign({}, hh), ts: Date.now() });
      }
      return cb({ requestHeaders: hh });
    } catch (e) {}
    cb({});
  });

  /* Framing fix: strip X-Frame-Options and CSP frame-ancestors from EVERY
     response. CRITICAL: every header set is rebuilt from scratch as arrays of
     clean non-empty strings - a header value that is empty or contains
     CR/LF/NUL fails Chromium's IPC validation and terminates the renderer
     with "bad IPC message". */
  session.defaultSession.webRequest.onHeadersReceived({ urls: ['<all_urls>'] }, function (d, cb) {
    const isProbeWin = d.webContentsId != null && probeJobs.has(d.webContentsId);
    const reqMeta = chromiumReqById.get(String(d.id));
    if (reqMeta && d.url) {
      chromiumRedirectUrls.set(reqMeta.token || String(d.id), { url: String(d.url), ts: Date.now() });
    }
    try {
      const st = d.statusCode || 0;
      if (!isProbeWin && (st === 403 || st === 503)) {
        const hh = d.responseHeaders || {};
        let mit = '';
        Object.keys(hh).forEach(function (k) {
          const lk = k.toLowerCase();
          const v = Array.isArray(hh[k]) ? hh[k][0] : hh[k];
          if (lk === 'cf-mitigated') mit = String(v || '');
        });
        if (/challenge/i.test(mit)) cfSniff(d, 'hdr' + st);
      }
    } catch (e) {}
    try {
      const u = String(d.url || '');
      const st = d.statusCode || 0;
      if (st >= 200 && st < 400 && /^https?:/i.test(u) && !/^https?:\/\/(?:127\.0\.0\.1|127\.0\.0\.2|localhost)(?::|\/|$)/i.test(u)) {
        const hh = d.responseHeaders || {};
        let ct = '', cl = 0, crTotal = 0;
        Object.keys(hh).forEach(function (k) {
          const lk = k.toLowerCase();
          const v = Array.isArray(hh[k]) ? hh[k][0] : hh[k];
          if (lk === 'content-type') ct = String(v || '');
          if (lk === 'content-length') cl = Number(v || 0) || 0;
          if (lk === 'content-range') {
            const m = String(v || '').match(/\/(\d+)$/);
            if (m) crTotal = Number(m[1]) || 0;
          }
        });
        const fullSize = crTotal || cl;
        const captured = probeReqHeaders.get(String(d.id));
        if (isProbeWin) {
          const job = probeJobs.get(d.webContentsId);
          if (job && isExtractableMedia(u, ct, fullSize, !!job.allowDash)) {
            job.onCandidate({
              url: u,
              ct: ct,
              size: fullSize,
              kind: downloads ? downloads.guessKind(u, ct) : 'hls',
              referer: job.embedUrl,
              headers: captured ? captured.headers : null
            });
          }
        } else if (downloads && !reqMeta && !downloads.isSegmentUrl(u, ct, fullSize)) {
          const kind = downloads.guessKind(u, ct);
          const media = /^(video|audio)\//i.test(ct) || /mpegurl|dash\+xml/i.test(ct) ||
            /\.(?:mp4|m4v|webm|mov|mkv|m3u8|mpd|mp3|m4a|aac|flac|ogg)(?:[?#]|$)/i.test(u);
          const act = typeof downloads.getActiveMedia === 'function' ? downloads.getActiveMedia() : null;
          if (media && kind && kind !== 'file' && act && act.title) {
            const capHdrs = captured ? normalizeCapturedHeaders(captured.headers, '') : null;
            downloads.sniff(u, { type: ct, size: fullSize, headers: capHdrs });
          }
        }
      }
    } catch (e) {}
    const out = {};
    let hasAcaOrigin = false, hasAcaExpose = false, hasAcaMethods = false, hasAcaHeaders = false, hasAcaCreds = false;
    try {
      const h = d.responseHeaders || {};
      const isRemote = /^https?:/i.test(String(d.url || '')) &&
        !/^https?:\/\/(?:127\.0\.0\.1|127\.0\.0\.2|localhost)(?::|\/|$)/i.test(String(d.url || ''));
      let reqOrigin = '*';
      try {
        if (d.referrer && /^https?:/i.test(d.referrer)) reqOrigin = new URL(d.referrer).origin;
      } catch (e2) {}
      Object.keys(h).forEach(function (k) {
        let vals = h[k];
        if (vals == null) return;
        if (!Array.isArray(vals)) vals = [String(vals)];
        const lk = k.toLowerCase();
        if (lk === 'x-frame-options') return;              /* drop entirely */
        if (lk === 'access-control-allow-credentials') {
          hasAcaCreds = vals.some(function (x) { return String(x).trim().toLowerCase() === 'true'; });
        }
        if (lk === 'access-control-allow-origin') hasAcaOrigin = true;
        if (lk === 'access-control-expose-headers') hasAcaExpose = true;
        if (lk === 'access-control-allow-methods') hasAcaMethods = true;
        if (lk === 'access-control-allow-headers') hasAcaHeaders = true;
        vals = vals.map(function (v) {
          v = String(v);
          if (lk === 'content-security-policy' || lk === 'content-security-policy-report-only') {
            v = v.replace(/frame-ancestors[^;]*(;|$)/gi, '').replace(/;;+/g, ';').trim();
          }
          return v.replace(/[\r\n\u0000]/g, '');
        }).filter(function (v) { return v.length > 0; });
        if (vals.length) out[k] = vals;
      });
      if (isRemote && !isProbeWin) {
        if (!hasAcaOrigin) {
          out['Access-Control-Allow-Origin'] = [hasAcaCreds && reqOrigin !== '*' ? reqOrigin : '*'];
        } else {
          Object.keys(out).forEach(function (k) {
            if (k.toLowerCase() === 'access-control-allow-origin') {
              const curV = String(out[k][0] || '').trim();
              if (curV !== '*' && (!reqOrigin || curV !== reqOrigin)) {
                out[k] = [hasAcaCreds && reqOrigin !== '*' ? reqOrigin : '*'];
              }
            }
          });
        }
        if (!hasAcaExpose) out['Access-Control-Expose-Headers'] = ['Content-Length, Content-Range, Accept-Ranges, Content-Type'];
        if (!hasAcaMethods) out['Access-Control-Allow-Methods'] = ['GET, HEAD, POST, OPTIONS'];
        if (!hasAcaHeaders) out['Access-Control-Allow-Headers'] = ['Range, Origin, Accept, Content-Type, Authorization'];
      }
    } catch (e) {
      return cb({});                                       /* unmodified on doubt */
    }
    cb({ responseHeaders: out });
  });

  const cleanReqId = function (d) {
    const k = String(d && d.id);
    chromiumReqById.delete(k);
    probeReqHeaders.delete(k);
  };
  session.defaultSession.webRequest.onCompleted({ urls: ['<all_urls>'] }, cleanReqId);
  session.defaultSession.webRequest.onErrorOccurred({ urls: ['<all_urls>'] }, cleanReqId);
  if (resolveWebHooksReady) resolveWebHooksReady();

  /* Cloudflare clearance sync: after the browser itself solves a challenge,
     the cookies are pushed to the Node proxy so server-side grabs of the
     same host return real pages instead of a challenge. */
  const CK_HOSTS = [
    'hentaicity.com', 'hentai.tv', 'nhplayer.com',
    'kdramasmaza.net', 'katmoviehd.pk', 'xmaal.in', 'animixplay.la'
  ];
  function pushClearance() {
    CK_HOSTS.forEach(function (h) {
      try {
        session.defaultSession.cookies.get({ domain: h }).then(function (list) {
          if (!list || !list.length) return;
          const str = list.map(function (c) { return c.name + '=' + c.value; }).join('; ');
          fetch('http://127.0.0.1:46901/ck', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ host: h, cookie: str })
          }).catch(function () {});
        }).catch(function () {});
      } catch (e) {}
    });
  }
  setTimeout(pushClearance, 12000);
  setInterval(pushClearance, 25000);

  if (process.platform === 'darwin') {
    try {
      Menu.setApplicationMenu(Menu.buildFromTemplate([
        { role: 'appMenu' },
        { role: 'editMenu' },
        { role: 'windowMenu' }
      ]));
    } catch (e) {}
  }

  if (process.env.SB_TEST_NO_WINDOW !== '1') createWindow();
}).catch(function (err) {
  showFatal('Startup failed', 'Electron could not finish its startup sequence.', err);
  app.quit();
});

ipcMain.handle('open-external', function (_e, url) { return shell.openExternal(url); });

/* ------------------------------------------------------------------ updater
   The renderer can ask for a release asset, but it never gets a filesystem or
   a shell. The host downloads to its own temp directory, hashes the stream as
   it arrives, refuses to keep a byte that does not match the published
   SHA-256, and only then launches the installer. */
function hashFile(file) {
  return new Promise(function (resolve, reject) {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(file);
    s.on('data', function (d) { h.update(d); });
    s.on('end', function () { resolve(h.digest('hex')); });
    s.on('error', reject);
  });
}

function updateDir() {
  const dir = path.join(app.getPath('temp'), 'superbox-update');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

ipcMain.handle('update-download', async function (event, opts) {
  const url = String((opts && opts.url) || '');
  const name = path.basename(String((opts && opts.name) || ''));
  const want = String((opts && opts.sha256) || '').toLowerCase();
  if (!/^https:\/\//i.test(url)) throw new Error('update URL must use https');
  if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error('invalid asset name');
  if (!/^[0-9a-f]{64}$/.test(want)) throw new Error('missing published SHA-256');

  const dest = path.join(updateDir(), name);
  try { fs.unlinkSync(dest); } catch (e) {}
  const res = await fetch(url, {
    redirect: 'follow',
    headers: { 'User-Agent': 'SuperBox/' + app.getVersion(), 'Accept': 'application/octet-stream' }
  });
  if (!res.ok) throw new Error('download HTTP ' + res.status);
  const total = Number(res.headers.get('content-length') || 0);
  const hash = crypto.createHash('sha256');
  const out = fs.createWriteStream(dest);
  let seen = 0;
  let lastTick = 0;
  const reader = res.body.getReader();
  for (;;) {
    const step = await reader.read();
    if (step.done) break;
    const chunk = Buffer.from(step.value);
    hash.update(chunk);
    seen += chunk.length;
    if (!out.write(chunk)) {
      await new Promise(function (resolve) { out.once('drain', resolve); });
    }
    const now = Date.now();
    if (now - lastTick > 250) {
      lastTick = now;
      try {
        event.sender.send('update-progress', {
          received: seen,
          total: total,
          pct: total ? Math.min(99, Math.round((seen / total) * 100)) : 0
        });
      } catch (e) {}
    }
  }
  await new Promise(function (resolve, reject) {
    out.once('error', reject);
    out.end(function () { resolve(); });
  });
  const got = hash.digest('hex');
  if (got !== want) {
    try { fs.unlinkSync(dest); } catch (e) {}
    throw new Error('SHA-256 mismatch (expected ' + want.slice(0, 12) + '…, got ' + got.slice(0, 12) + '…)');
  }
  try {
    event.sender.send('update-progress', { received: seen, total: total || seen, pct: 100 });
  } catch (e) {}
  return { ok: true, path: dest, size: seen, sha256: got };
});

ipcMain.handle('update-install', async function (_e, opts) {
  const file = String((opts && opts.path) || '');
  const want = String((opts && opts.sha256) || '').toLowerCase();
  const dir = updateDir();
  const resolved = path.resolve(file);
  if (resolved.indexOf(path.resolve(dir) + path.sep) !== 0) throw new Error('installer is outside the update folder');
  if (!fs.existsSync(resolved)) throw new Error('installer is missing');
  if (!/^[0-9a-f]{64}$/.test(want)) throw new Error('missing published SHA-256');
  const got = await hashFile(resolved);
  if (got !== want) {
    try { fs.unlinkSync(resolved); } catch (e) {}
    throw new Error('installer changed after verification');
  }
  if (process.platform === 'win32') {
    const { spawn } = require('child_process');
    const child = spawn(resolved, [], { detached: true, stdio: 'ignore' });
    child.unref();
    setTimeout(function () { app.quit(); }, 1800);
    return { ok: true, launched: true };
  }
  if (process.platform === 'linux') {
    /* AppImage is the self-contained Linux update: make it executable and
       launch it. A .deb is handed to the desktop's package installer, which
       asks for the user's own password - SuperBox never elevates silently. */
    if (/\.appimage$/i.test(resolved)) {
      try { fs.chmodSync(resolved, 0o755); } catch (e) {}
      const { spawn } = require('child_process');
      const child = spawn(resolved, [], { detached: true, stdio: 'ignore' });
      child.unref();
      setTimeout(function () { app.quit(); }, 1800);
      return { ok: true, launched: true };
    }
    const err = await shell.openPath(resolved);
    if (err) throw new Error(err);
    return { ok: true, launched: true };
  }
  const err = await shell.openPath(resolved);
  if (err) throw new Error(err);
  return { ok: true, launched: true };
});

/* Deny popups + external navigation for EVERY web contents ever created. */
app.on('web-contents-created', function (_event, contents) { hardenContents(contents); });

app.on('before-quit', function () {
  try {
    const mod = require(path.join(__dirname, 'srv2.js'));
    const eng = mod && typeof mod.torrentEngine === 'function' ? mod.torrentEngine() : null;
    if (eng && typeof eng.destroyAll === 'function') eng.destroyAll();
  } catch (e) {}
});

app.on('window-all-closed', function () {
  if (activeProbeCount > 0 || process.env.SB_TEST_NO_WINDOW === '1') return;
  if (process.platform !== 'darwin') app.quit();
});
app.on('activate', function () { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
