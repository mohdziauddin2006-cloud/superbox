'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const net = require('net');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
const DEFAULT_CHUNK = 2 * 1024 * 1024;    // 2 MB adaptive base chunk (splits 12MB+ into >=6 parts)
const LARGE_CHUNK = 4 * 1024 * 1024;      // 4 MB chunks for >100 MB direct files
const LARGE_THRESHOLD = 100 * 1024 * 1024;
const MIN_SNIFF_BYTES = 2 * 1024 * 1024;  // Ignore < 2 MB non-manifest blobs
const MIN_PARALLEL_BYTES = 4 * 1024 * 1024;
const TAIL_RACE_THRESHOLD = 4;

const MIME = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska', '.ts': 'video/mp2t', '.m4s': 'video/iso.segment',
  '.m3u8': 'application/vnd.apple.mpegurl', '.mpd': 'application/dash+xml',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac',
  '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.opus': 'audio/opus',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
  '.gif': 'image/gif', '.json': 'application/json; charset=utf-8',
  '.pdf': 'application/pdf', '.epub': 'application/epub+zip', '.html': 'text/html; charset=utf-8'
};

function dataRoot() {
  if (process.env.SB_DL_DIR) return path.resolve(process.env.SB_DL_DIR);
  try {
    const { app } = require('electron');
    if (app && typeof app.getPath === 'function') {
      return path.join(app.getPath('userData'), 'downloads');
    }
  } catch (e) {}
  return path.join(os.homedir(), '.superbox', 'downloads');
}

const ROOT = dataRoot();
const INDEX = path.join(ROOT, 'index.json');
const CONFIG_FILE = path.join(ROOT, 'config.json');
const bus = new EventEmitter();
bus.setMaxListeners(40);

const state = {
  loaded: false,
  items: new Map(),
  sniff: [],
  config: { maxConnections: 4, slowMode: false },
  ifaceCache: { ts: 0, list: [], dispatchers: new Map() }
};
const hostState = new Map();
const MAX_CONCURRENT_DOWNLOADS = 2;
const activeDownloads = new Set();

function parseRetryAfterMs(val) {
  if (!val) return 0;
  const s = String(val).trim();
  const sec = Number(s);
  if (Number.isFinite(sec) && sec > 0) return clamp(Math.round(sec * 1000), 1500, 15000);
  const dt = Date.parse(s);
  if (Number.isFinite(dt)) return clamp(dt - now(), 1500, 15000);
  return 0;
}

function throttleBackoffMs(attempt, retryAfterMs) {
  const jitter = Math.floor(Math.random() * 450);
  if (retryAfterMs > 0) return retryAfterMs + jitter;
  return Math.min(12000, 1500 * Math.pow(2, Math.max(0, attempt))) + jitter;
}

function sleepInterruptible(ms, it, gen) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    let poll = null;
    let tm = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (tm) clearTimeout(tm);
      if (poll) clearInterval(poll);
      resolve();
    };
    tm = setTimeout(finish, ms);
    if (it) {
      poll = setInterval(() => {
        if (it._paused || (gen !== undefined && it._gen !== gen)) finish();
      }, 100);
    }
  });
}

function isErrorLikeResponse(status, contentType, headText, bodyLen) {
  if (status >= 400 || (status > 0 && status < 200)) return true;
  const ct = String(contentType || '').toLowerCase();
  const h = String(headText || '').replace(/^\uFEFF/, '').trimStart();
  if (/^#EXTM3U/i.test(h) || /^<(?:[a-z0-9_]+:)?MPD\b/i.test(h)) return false;
  if (/text\/html|application\/json|application\/problem\+json|text\/plain/i.test(ct)) {
    if (!bodyLen || bodyLen < 65536) return true;
  }
  if (bodyLen > 0 && bodyLen < 4096 && /^(?:<!doctype|<html|\{"|rate limit|too many requests|access denied|forbidden|error)/i.test(h)) {
    return true;
  }
  return false;
}

function uid() { return crypto.randomBytes(8).toString('hex'); }
function now() { return Date.now(); }
function clamp(n, a, b) { return Math.max(a, Math.min(b, n)); }
function ensureDir(p) { fs.mkdirSync(p, { recursive: true }); }
function itemDir(id) { return path.join(ROOT, id); }
function metaPath(id) { return path.join(itemDir(id), 'meta.json'); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function isLoopbackUrl(u) { return /^https?:\/\/(?:127\.0\.0\.1|127\.0\.0\.2|localhost|\[::1\])(?::|\/|$)/i.test(String(u || '')); }
function safeName(s) {
  return String(s || 'SuperBox download').replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || 'SuperBox download';
}
function humanBytes(n) {
  n = Number(n) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / 1048576).toFixed(1) + ' MB';
  return (n / 1073741824).toFixed(2) + ' GB';
}
function mimeOf(p) { return MIME[path.extname(String(p || '')).toLowerCase()] || 'application/octet-stream'; }

function isSegmentUrl(url, type, size) {
  const u = String(url || '');
  const t = String(type || '').toLowerCase();
  const sz = Number(size) || 0;
  const pathOnly = u.split(/[?#]/)[0];

  if (/\.(?:m3u8|mpd)$/i.test(pathOnly) || /mpegurl|dash\+xml/i.test(t)) return false;

  if (/\/(?:seg|segment|chunk|frag|fragment)[-_./]?\d+\b/i.test(pathOnly)) return true;
  if (/\b(?:seg|chunk|frag)[-_]?\d+\.(?:m4s|ts|mp4|webm|m4f|cmfv|cmfa)/i.test(pathOnly)) return true;
  if (/(?:^|\/)init(?:[-_.]?\d+)?\.(?:mp4|m4s|cmf[va]?)$/i.test(pathOnly)) return true;
  if (/\.(?:m4s|m4f|cmfv|cmfa|f4s|vtt|srt)$/i.test(pathOnly)) return true;
  if (/\.ts$/i.test(pathOnly) && sz > 0 && sz < 15 * 1024 * 1024) return true;
  if (/video\/(?:iso\.segment|mp2t)/i.test(t) && (sz === 0 || sz < 15 * 1024 * 1024)) return true;
  if (sz > 0 && sz < MIN_SNIFF_BYTES) return true;
  return false;
}

function canonicalUrl(u) {
  try {
    const parsed = new URL(String(u || '').trim());
    parsed.hash = '';
    for (const p of ['_', '_t', 'cb', 'rnd', 'cachebust']) parsed.searchParams.delete(p);
    return parsed.toString();
  } catch (e) {
    return String(u || '').split('#')[0];
  }
}

function guessKind(url, type, headText) {
  const h = String(headText || '').replace(/^\uFEFF/, '').trimStart();
  if (/^#EXTM3U/i.test(h)) return 'hls';
  if (/^<(?:[a-z0-9_]+:)?MPD\b/i.test(h) || (/^<\?xml/i.test(h) && /<MPD\b/i.test(h))) return 'dash';

  const u = String(url || '').toLowerCase().split(/[?#]/)[0];
  const t = String(type || '').toLowerCase();
  if (/mpegurl|x-mpegurl|vnd\.apple\.mpegurl/i.test(t) || /\.m3u8$/.test(u)) return 'hls';
  if (/dash\+xml/i.test(t) || /\.mpd$/.test(u)) return 'dash';
  if (/^video\//.test(t) || /\.(?:mp4|m4v|webm|mov|mkv)$/.test(u)) return 'mp4';
  if (/^audio\//.test(t) || /\.(?:mp3|m4a|aac|flac|opus|ogg)$/.test(u)) return 'audio';
  return 'file';
}

function extFor(item) {
  if (item && item.kind === 'book') {
    const fmt = String(item.format || '').toLowerCase();
    if (fmt === 'epub' || /\.epub(?:[?#]|$)/i.test(String(item.url || ''))) return '.epub';
    if (fmt === 'html') return '.html';
    return '.pdf';
  }
  const ct = String((item && item.type) || '').toLowerCase();
  if (ct.includes('pdf')) return '.pdf';
  if (ct.includes('epub')) return '.epub';
  if (ct.includes('webm')) return '.webm';
  if (ct.includes('matroska') || ct.includes('mkv')) return '.mkv';
  if (ct.includes('quicktime')) return '.mov';
  if (ct.includes('audio/mpeg')) return '.mp3';
  if (ct.includes('audio/mp4')) return '.m4a';
  const m = String((item && (item.fileName || item.url)) || '').match(/\.(mp4|m4v|webm|mov|mkv|mp3|m4a|aac|flac|opus|ogg|pdf|epub)(?:[?#]|$)/i);
  if (m) return '.' + m[1].toLowerCase();
  return item && item.kind === 'audio' ? '.m4a' : '.mp4';
}

/* ------------------------------------------------------ network & multi-NIC */
function isVirtualOrLanName(name) {
  return /loopback|wsl|hyper-v|vethernet|docker|br-|veth|vmnet|vbox|virtual|tun\d*|tap\d*|wg\d*|utun|tailscale|zerotier|\bap\d+\b|^ap\d|^swlan|^wlan1$|^wlan\d*[-_]?ap|^v4-|^clat|ccmni|hotspot|wi-?fi direct|local area connection\*|bluetooth|npcap|cloudflare|warp/i.test(String(name || ''));
}

function isDisallowedIp(ip) {
  return /^(?:127\.|169\.254\.|0\.|192\.168\.50\.|192\.168\.43\.|192\.168\.49\.|192\.168\.137\.|192\.0\.0\.)/.test(String(ip || ''));
}

function tcpReachable(localAddress, host, port, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const sock = net.createConnection({ host, port, localAddress, timeout: timeoutMs });
    sock.setTimeout(timeoutMs, () => { try { sock.destroy(); } catch (e) {} done(false); });
    sock.on('connect', () => { try { sock.end(); sock.destroy(); } catch (e) {} done(true); });
    sock.on('error', () => { try { sock.destroy(); } catch (e) {} done(false); });
  });
}

async function probeInternetInterfaces(force) {
  const t = now();
  if (!force && t - state.ifaceCache.ts < 60000 && state.ifaceCache.list.length > 0) {
    return state.ifaceCache.list;
  }
  const nics = os.networkInterfaces();
  const candidates = [];
  for (const [name, addrs] of Object.entries(nics)) {
    if (!Array.isArray(addrs) || isVirtualOrLanName(name)) continue;
    for (const a of addrs) {
      if (!a || a.internal || a.family !== 'IPv4') continue;
      if (isDisallowedIp(a.address)) continue;
      candidates.push({ name, address: a.address });
    }
  }
  const verified = [];
  if (candidates.length > 1) {
    const checks = await Promise.all(candidates.map(async (c) => {
      const ok = await tcpReachable(c.address, '1.1.1.1', 443, 1200);
      return ok ? c : null;
    }));
    for (const v of checks) if (v) verified.push(v);
  } else if (candidates.length === 1) {
    verified.push(candidates[0]);
  }

  let undici = null;
  try { undici = require('undici'); } catch (e) {}
  if (undici && verified.length > 1) {
    for (const v of verified) {
      if (!state.ifaceCache.dispatchers.has(v.address)) {
        try {
          state.ifaceCache.dispatchers.set(v.address, new undici.Agent({
            connect: { localAddress: v.address, timeout: 15000 },
            pipelining: 1
          }));
        } catch (e) {}
      }
    }
  }
  state.ifaceCache.list = verified;
  state.ifaceCache.ts = now();
  return verified;
}

function hostKeyOf(u) {
  try { return new URL(u).hostname.toLowerCase(); } catch (e) { return ''; }
}

function buildWorkerLanes(targetUrl, forceDirect) {
  if (isLoopbackUrl(targetUrl)) return [{ kind: 'direct', label: 'loopback' }];
  const hk = hostKeyOf(targetUrl);
  const hs = hk ? hostState.get(hk) : null;
  const skipShield = !!forceDirect || (hs && hs.bypassShield);
  const out = [];
  const nics = state.ifaceCache.list || [];
  if (nics.length > 1) {
    for (const nic of nics) out.push({ kind: 'nic', address: nic.address, label: nic.name + ' (' + nic.address + ')' });
  } else {
    out.push({ kind: 'direct', label: (nics[0] && nics[0].name) || 'direct' });
  }
  if (!skipShield) {
    try {
      const vpn = require('./vpn');
      if (vpn && vpn.enabled) out.push({ kind: 'shield', label: 'shield' });
    } catch (e) {}
  }
  if (typeof global.__superboxChromiumFetch === 'function') {
    out.push({ kind: 'chromium', label: 'chromium' });
  }
  return out.length ? out : [{ kind: 'direct', label: 'direct' }];
}

function dispatcherFor(lane, targetUrl) {
  try {
    const undici = require('undici');
    const vpn = require('./vpn');
    if (!isLoopbackUrl(targetUrl)) {
      if (lane && lane.kind === 'shield' && vpn && vpn.agent) return undici.fetch.bind(undici);
      if (lane && lane.kind === 'nic' && lane.address && state.ifaceCache.dispatchers.has(lane.address)) {
        const d = state.ifaceCache.dispatchers.get(lane.address);
        return (u, init) => undici.fetch(u, Object.assign({}, init, { dispatcher: d }));
      }
      if (vpn && vpn.directAgent && vpn.directAgent()) {
        return (u, init) => undici.fetch(u, Object.assign({}, init, { dispatcher: vpn.directAgent() }));
      }
    }
  } catch (e) {}
  return fetch;
}

function normalizeHeaderBag(refOrBag, maybeBag) {
  const out = {};
  const addBag = (bag) => {
    if (!bag || typeof bag !== 'object') return;
    for (const k of Object.keys(bag)) {
      const lk = String(k || '').toLowerCase();
      const val = Array.isArray(bag[k]) ? bag[k][0] : bag[k];
      if (val == null || val === '') continue;
      if (lk === 'referer') out.Referer = String(val);
      else if (lk === 'origin') out.Origin = String(val);
      else if (lk === 'cookie') out.Cookie = String(val);
      else if (lk === 'user-agent' || lk === 'useragent') out['User-Agent'] = String(val);
      else if (lk === 'range' || lk === 'accept' || lk === 'accept-language') out[k] = String(val);
    }
  };
  if (typeof refOrBag === 'string' && refOrBag.trim()) out.Referer = refOrBag.trim();
  else if (refOrBag && typeof refOrBag === 'object') addBag(refOrBag);
  if (maybeBag && typeof maybeBag === 'object') addBag(maybeBag);
  if (out.Referer && !out.Origin) {
    try { out.Origin = new URL(out.Referer).origin; } catch (e) {}
  }
  return out;
}

async function req(url, opts, lane) {
  const o = opts || {};
  const norm = normalizeHeaderBag(o.referer || '', o.headers || o.extraHeaders);
  const initHeaders = Object.assign({
    'User-Agent': norm['User-Agent'] || UA,
    'Accept': '*/*',
    'Accept-Language': 'en-US,en;q=0.9',
    'Accept-Encoding': 'identity'
  }, o.headers || {}, norm);
  if (lane && lane.kind === 'chromium' && typeof global.__superboxChromiumFetch === 'function') {
    const out = await global.__superboxChromiumFetch(url, {
      method: o.method || 'GET',
      headers: initHeaders,
      range: initHeaders.Range || initHeaders.range || '',
      signal: o.signal,
      timeoutMs: o.timeoutMs || 18000
    });
    const res = out.res;
    try { Object.defineProperty(res, 'sbFinalUrl', { value: out.finalUrl || url, configurable: true }); } catch (e) {}
    return res;
  }
  const f = dispatcherFor(lane, url);
  const init = Object.assign({}, o, {
    headers: initHeaders,
    redirect: 'follow'
  });
  return f(url, init);
}

/* ---------------------------------------------------- stream probe & sniff */
async function readPrefix(res, limit) {
  if (!res || !res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < limit) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      chunks.push(Buffer.from(value));
      total += value.length;
    }
  } catch (e) {
  } finally {
    try { await reader.cancel(); } catch (e) {}
  }
  return Buffer.concat(chunks).subarray(0, limit);
}

async function inspectStream(url, ref, knownType, extraHeaders) {
  const lanesTry = buildWorkerLanes(url, false).slice();
  if (typeof global.__superboxChromiumFetch === 'function') {
    lanesTry.push({ kind: 'chromium', label: 'Chromium' });
  }
  let total = 0, type = String(knownType || ''), ranges = false, finalUrl = url, headText = '', status = 0;
  let retryAfterMs = 0, throttled = false;
  const reqHeaders = normalizeHeaderBag(ref, extraHeaders);
  for (let i = 0; i < lanesTry.length; i++) {
    const lane = lanesTry[i];
    for (let retry = 0; retry < 2; retry++) {
      try {
        const hdrs = Object.assign({ Range: 'bytes=0-511' }, reqHeaders);
        const r = await req(url, {
          method: 'GET',
          headers: hdrs,
          referer: hdrs.Referer,
          signal: AbortSignal.timeout(15000)
        }, lane);
        status = r.status;
        finalUrl = r.sbFinalUrl || r.url || url;
        const ct = r.headers.get('content-type') || '';
        const ra = parseRetryAfterMs(r.headers.get('retry-after'));
        if (ra > retryAfterMs) retryAfterMs = ra;
        const buf = await readPrefix(r, 512);
        const bodyPreview = buf.length ? buf.toString('utf8') : '';
        if (r.status === 429 || r.status === 503 || r.status === 403) {
          throttled = true;
          const hk = hostKeyOf(finalUrl);
          if (lane.kind === 'shield' && hk) {
            const cur = hostState.get(hk) || {};
            cur.bypassShield = true;
            hostState.set(hk, cur);
            break; // Immediately move to direct/Chromium lane
          }
          if (retry === 0 && r.status !== 403 && lane.kind !== 'chromium') {
            await sleep(throttleBackoffMs(0, ra || 1500));
            continue;
          }
          break;
        }
        if (r.status < 200 || r.status >= 400) break;
        if (isErrorLikeResponse(r.status, ct, bodyPreview, buf.length < 512 ? buf.length : Number(r.headers.get('content-length') || 0))) {
          break;
        }
        type = ct || type;
        headText = bodyPreview;
        const ar = String(r.headers.get('accept-ranges') || '');
        const cr = String(r.headers.get('content-range') || '');
        const m = cr.match(/\/(\d+)$/);
        if (m) { total = Number(m[1]) || 0; ranges = true; }
        if (!total) {
          const cl = Number(r.headers.get('content-length') || 0);
          if (cl > 0 && !(r.status === 200 && cl < 4096 && !/^#EXTM3U/i.test(headText.trimStart()))) {
            total = cl;
          }
        }
        if (/bytes/i.test(ar) || r.status === 206 || /bytes/i.test(cr)) ranges = true;
        if (!total && r.status === 200 && buf.length >= 4096) total = buf.length;
        return {
          url: finalUrl,
          kind: guessKind(finalUrl, type, headText),
          type,
          total,
          ranges,
          status,
          retryAfterMs,
          throttled: false,
          headText,
          isSegment: false
        };
      } catch (e) {
        if (retry === 0) continue;
      }
    }
  }
  const kind = (status >= 200 && status < 400) ? guessKind(finalUrl, type, headText) : guessKind(url, knownType, '');
  return {
    url: finalUrl,
    kind,
    type,
    total: 0,
    ranges: false,
    status,
    retryAfterMs,
    throttled,
    headText,
    isSegment: status >= 200 && status < 400 && kind !== 'hls' && kind !== 'dash' && isSegmentUrl(finalUrl, type, total)
  };
}

async function probeStreamForPicker(opts) {
  const o = opts || {};
  const url = String(o.url || '').trim();
  const extraHeaders = normalizeHeaderBag(o.ref || '', o.headers || o.extraHeaders);
  const ref = extraHeaders.Referer || '';
  if (!/^https?:\/\//i.test(url)) return { ok: false, error: 'A http(s) stream URL is required', variants: [] };
  const pr = await inspectStream(url, ref, o.kind || '', extraHeaders);
  const variants = [];
  let duration = 0;
  if (pr.kind === 'hls') {
    const preBody = String(pr.headText || '').replace(/^\uFEFF/, '');
    const isCompletePre = /#EXTM3U/i.test(preBody) && (preBody.length < 48000 || /#EXT-X-ENDLIST/i.test(preBody));
    const laneList = buildWorkerLanes(pr.url || url, false).slice();
    if (typeof global.__superboxChromiumFetch === 'function') {
      laneList.push({ kind: 'chromium', label: 'Chromium' });
    }
    if (isCompletePre && /#EXT-X-STREAM-INF/i.test(preBody)) {
      const resolvedUrl = pr.url || url;
      const master = parseMasterVariants(preBody, resolvedUrl);
      const audioNames = master.audios.map((a) => a.name).filter(Boolean);
      for (const v of master.variants) {
        variants.push({
          url: v.url, label: v.label, height: v.height || 0, bandwidth: v.bw || 0,
          format: 'HLS', kind: 'hls', size: 0, audio: audioNames[0] || '',
          resolution: (v.attrs && v.attrs.RESOLUTION) || ''
        });
      }
      if (master.variants.length) {
        for (let li = 0; li < laneList.length; li++) {
          try {
            const vr = await req(master.variants[0].url, { referer: ref || undefined, headers: extraHeaders, signal: AbortSignal.timeout(4000) }, laneList[li]);
            if (vr.ok) {
              const vBody = (await vr.text()).replace(/^\uFEFF/, '');
              duration = parseMediaPlaylist(vBody, vr.sbFinalUrl || master.variants[0].url).duration || 0;
              break;
            }
          } catch (e) {}
        }
      }
    } else {
      for (let li = 0; li < laneList.length; li++) {
        try {
          const r = await req(pr.url || url, { referer: ref || undefined, headers: extraHeaders, signal: AbortSignal.timeout(7000) }, laneList[li]);
          if (!r.ok) continue;
          const body = (await r.text()).replace(/^\uFEFF/, '');
          if (!/#EXTM3U/i.test(body)) continue;
          const resolvedUrl = r.sbFinalUrl || r.url || pr.url || url;
          if (/#EXT-X-STREAM-INF/i.test(body)) {
            const master = parseMasterVariants(body, resolvedUrl);
            const audioNames = master.audios.map((a) => a.name).filter(Boolean);
            for (const v of master.variants) {
              variants.push({
                url: v.url,
                label: v.label,
                height: v.height || 0,
                bandwidth: v.bw || 0,
                format: 'HLS',
                kind: 'hls',
                size: 0,
                audio: audioNames[0] || '',
                resolution: (v.attrs && v.attrs.RESOLUTION) || ''
              });
            }
            if (master.variants.length) {
              try {
                const vr = await req(master.variants[0].url, { referer: ref || undefined, headers: extraHeaders, signal: AbortSignal.timeout(4000) }, laneList[li]);
                if (vr.ok) {
                  const vBody = (await vr.text()).replace(/^\uFEFF/, '');
                  duration = parseMediaPlaylist(vBody, vr.sbFinalUrl || master.variants[0].url).duration || 0;
                }
              } catch (e) {}
            }
          } else {
            duration = parseMediaPlaylist(body, resolvedUrl).duration || 0;
            variants.push({
              url: resolvedUrl,
              label: 'Auto',
              height: 0,
              bandwidth: 0,
              format: 'HLS',
              kind: 'hls',
              size: 0,
              audio: ''
            });
          }
          break;
        } catch (e) {}
      }
    }
    if (duration > 0) {
      for (const v of variants) {
        if (v.bandwidth > 0 && !v.size) {
          v.size = Math.round((v.bandwidth / 8) * duration);
          v.sizeHuman = '~' + humanBytes(v.size);
        }
      }
    }
  } else if (pr.status >= 200 && pr.status < 400) {
    variants.push({
      url: pr.url || url,
      label: o.quality || 'Original',
      height: 0,
      bandwidth: 0,
      format: (pr.kind || 'mp4').toUpperCase(),
      kind: pr.kind === 'audio' ? 'audio' : 'mp4',
      size: pr.total || 0,
      sizeHuman: pr.total > 0 ? humanBytes(pr.total) : '',
      audio: ''
    });
  }
  return {
    ok: pr.status >= 200 && pr.status < 400,
    status: pr.status,
    throttled: !!pr.throttled,
    kind: pr.kind,
    url: pr.url || url,
    total: pr.total || 0,
    totalHuman: pr.total > 0 ? humanBytes(pr.total) : '',
    duration,
    headers: extraHeaders,
    variants
  };
}

let activeMediaContext = null;
function setActiveMedia(ctx) {
  if (!ctx || typeof ctx !== 'object' || !ctx.title) {
    activeMediaContext = null;
    return null;
  }
  activeMediaContext = {
    title: safeName(ctx.title),
    seriesTitle: ctx.seriesTitle ? safeName(ctx.seriesTitle) : '',
    mediaType: String(ctx.mediaType || ''),
    season: ctx.season !== undefined && ctx.season !== null && ctx.season !== '' ? Number(ctx.season) : undefined,
    episode: ctx.episode !== undefined && ctx.episode !== null && ctx.episode !== '' ? Number(ctx.episode) : undefined,
    poster: String(ctx.poster || '').slice(0, 500),
    providerId: String(ctx.providerId || '').slice(0, 80),
    adult: !!ctx.adult,
    ts: now()
  };
  return activeMediaContext;
}
function getActiveMedia() {
  if (activeMediaContext && (now() - activeMediaContext.ts) > 6 * 3600 * 1000) {
    activeMediaContext = null;
  }
  return activeMediaContext;
}

function sniff(url, opts) {
  const raw = String(url || '').trim();
  if (!/^https?:\/\//i.test(raw)) return null;
  if (isLoopbackUrl(raw) && !(opts && opts.allowLocal)) return null;
  const o = opts || {};
  const size = Number(o.size) || 0;
  const type = String(o.type || '');
  if (!o.force && isSegmentUrl(raw, type, size)) return null;

  const kind = (o.kind && o.kind !== 'file') ? String(o.kind) : guessKind(raw, type, o.headText || '');
  if (kind === 'file' && !o.force) return null;
  if (kind === 'mp4' && !o.force && size > 0 && size < MIN_SNIFF_BYTES) return null;

  const ctx = getActiveMedia();
  const rawTitle = (o.title && String(o.title).trim()) ? safeName(o.title) : (ctx && ctx.title ? ctx.title : '');
  if (!rawTitle || /^detected\s+stream$/i.test(rawTitle)) return null;
  const effTitle = rawTitle;
  const effPoster = o.poster || (ctx && ctx.poster) || '';
  const effSeriesTitle = o.seriesTitle || (ctx && ctx.seriesTitle) || '';
  const effSeason = o.season !== undefined ? Number(o.season) : (ctx ? ctx.season : undefined);
  const effEpisode = o.episode !== undefined ? Number(o.episode) : (ctx ? ctx.episode : undefined);
  const effHeaders = (o.headers && typeof o.headers === 'object') ? o.headers : undefined;

  const key = canonicalUrl(raw);
  const mediaGroupKey = (effSeriesTitle || effTitle).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() +
    ':' + (effSeason || 0) + ':' + (effEpisode || 0);
  const found = state.sniff.find((x) => {
    if (canonicalUrl(x.url) === key || x.url === key) return true;
    const xk = (x.seriesTitle || x.title || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() +
      ':' + (x.season || 0) + ':' + (x.episode || 0);
    return mediaGroupKey !== ':0:0' && xk === mediaGroupKey;
  });
  if (found) {
    if (kind === 'hls' || (!found.url && key)) {
      if (!(found.kind === 'hls' && kind !== 'hls')) found.url = key;
    }
    if (effTitle) found.title = effTitle;
    if (effPoster) found.poster = String(effPoster).slice(0, 500);
    if (effSeriesTitle) found.seriesTitle = safeName(effSeriesTitle);
    if (effSeason !== undefined) found.season = effSeason;
    if (effEpisode !== undefined) found.episode = effEpisode;
    if (effHeaders) found.headers = Object.assign({}, found.headers || {}, effHeaders);
    if (o.quality) found.quality = String(o.quality).slice(0, 32);
    if (Array.isArray(o.qualities) && o.qualities.length) found.qualities = o.qualities.slice(0, 8);
    if (size > 0) { found.size = size; found.sizeHuman = humanBytes(size); }
    found.lastSeen = now();
    return found;
  }

  const item = {
    id: uid(),
    url: key,
    kind,
    title: effTitle,
    seriesTitle: effSeriesTitle ? safeName(effSeriesTitle) : undefined,
    season: effSeason,
    episode: effEpisode,
    poster: String(effPoster).slice(0, 500),
    quality: String(o.quality || 'Auto').slice(0, 32),
    qualities: Array.isArray(o.qualities) ? o.qualities.slice(0, 8) : [],
    page: String(o.page || '').slice(0, 500),
    ref: String(o.ref || (effHeaders && effHeaders.referer) || '').slice(0, 500),
    headers: effHeaders,
    type,
    size,
    sizeHuman: size > 0 ? humanBytes(size) : '',
    adult: !!(o.adult || (ctx && ctx.adult)),
    ts: now(),
    lastSeen: now()
  };
  state.sniff.unshift(item);
  if (state.sniff.length > 60) state.sniff.length = 60;
  bus.emit('sniff', item);
  return item;
}
function sniffList() { return state.sniff.slice(0, 60); }
function sniffClear() { state.sniff = []; bus.emit('change'); }

/* --------------------------------------------------------- config & index */
function loadConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    if (raw && typeof raw === 'object') {
      state.config.slowMode = !!raw.slowMode;
      state.config.maxConnections = clamp(Number(raw.maxConnections) || 4, 2, 12);
    }
  } catch (e) {}
}
function getConfig() {
  hydrate();
  return Object.assign({}, state.config, { interfaces: (state.ifaceCache.list || []).map((x) => x.name + ' (' + x.address + ')') });
}
function setConfig(patch) {
  hydrate();
  if (!patch || typeof patch !== 'object') return getConfig();
  if (patch.slowMode !== undefined) state.config.slowMode = !!patch.slowMode;
  if (patch.maxConnections !== undefined) state.config.maxConnections = clamp(Number(patch.maxConnections) || 4, 2, 12);
  try {
    ensureDir(ROOT);
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(state.config, null, 2));
  } catch (e) {}
  bus.emit('change');
  return getConfig();
}

function writeAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  ensureDir(dir);
  const tmp = filePath + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, filePath);
}

let lastPersistAt = 0;
function persist(force) {
  const t = now();
  if (!force && t - lastPersistAt < 900) return;
  lastPersistAt = t;
  try {
    ensureDir(ROOT);
    const rows = [];
    for (const it of state.items.values()) {
      const copy = Object.assign({}, it);
      delete copy._ctls;
      delete copy._file;
      delete copy._gen;
      rows.push(copy);
    }
    writeAtomic(INDEX, JSON.stringify({ version: 2, items: rows }, null, 2));
  } catch (e) {}
}

function hydrate() {
  if (state.loaded) return;
  state.loaded = true;
  ensureDir(ROOT);
  loadConfig();
  let rows = [];
  try { rows = JSON.parse(fs.readFileSync(INDEX, 'utf8')).items || []; } catch (e) {}
  for (const it of rows) {
    if (!it || !it.id) continue;
    it.speed = 0;
    it.eta = 0;
    it.live = false;
    it.activeWorkers = 0;
    if (it.status === 'done') it.status = 'completed';
    if (it.status === 'downloading' || it.status === 'queued') {
      it.status = (it.received > 0 || (it.segmentsDone || 0) > 0) ? 'paused' : 'error';
      if (it.status === 'error') it.error = 'Interrupted before any bytes were saved';
    }
    if (it.status === 'completed') it.percent = 100;
    state.items.set(it.id, it);
  }
  persist(true);
}

function computePercent(it) {
  if (!it) return 0;
  if (it.status === 'completed' || it.status === 'done') return 100;
  if (it.kind === 'hls' && it.segments > 0) {
    return clamp(((it.segmentsDone || 0) / it.segments) * 100, 0, 99.9);
  }
  if (it.kind === 'reading' && it.segments > 0) {
    return clamp(((it.segmentsDone || 0) / it.segments) * 100, 0, 99.9);
  }
  if (it.total > 0) return clamp((it.received / it.total) * 100, 0, 99.9);
  return 0;
}

function publicItem(it) {
  if (!it) return null;
  const o = {};
  for (const k of ['id', 'title', 'url', 'kind', 'status', 'total', 'received', 'speed', 'eta',
    'createdAt', 'updatedAt', 'error', 'segments', 'segmentsDone', 'duration', 'size', 'live',
    'poster', 'localPoster', 'quality', 'qualities', 'variant', 'page', 'ref', 'adult',
    'activeWorkers', 'maxWorkers', 'interfaces', 'season', 'episode', 'seriesTitle',
    'source', 'readingSeriesId', 'chapterId', 'chapterTitle', 'infohash', 'magnet', 'fileName', 'pagesCount', 'author', 'format']) {
    if (it[k] !== undefined) o[k] = it[k];
  }
  o.totalHuman = humanBytes(it.total || (it.status === 'completed' ? it.received : 0));
  o.receivedHuman = humanBytes(it.received);
  o.percent = Number(computePercent(it).toFixed(1));
  const done = it.status === 'completed' || it.status === 'done';
  o.status = done ? 'completed' : it.status;
  o.playUrl = done
    ? (it.kind === 'reading'
      ? ('/offline/reading/' + it.id + '/manifest.json')
      : ('/offline/' + it.id + '/' + (it.kind === 'hls' ? 'index.m3u8' : 'media' + extFor(it))))
    : '';
  o.posterUrl = it.localPoster || it.poster || '';
  return o;
}

function list() {
  hydrate();
  return Array.from(state.items.values()).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).map(publicItem);
}
function get(id) { hydrate(); return state.items.get(String(id || '')); }

function update(it, patch, forceDisk) {
  Object.assign(it, patch || {});
  it.updatedAt = now();
  it.percent = computePercent(it);
  bus.emit('change', publicItem(it));
  persist(!!forceDisk);
}

function saveMeta(it) {
  try {
    const dir = itemDir(it.id);
    ensureDir(dir);
    const copy = Object.assign({}, it);
    delete copy._ctls;
    delete copy._file;
    delete copy._gen;
    writeAtomic(metaPath(it.id), JSON.stringify(copy, null, 2));
  } catch (e) {}
}

function targetConcurrency(it, defMin, defMax) {
  if (state.config.slowMode) return Math.min(3, defMax);
  const pref = Number(it && it.maxConnections) || state.config.maxConnections || defMax;
  return clamp(pref, defMin, defMax);
}

function abortError() {
  const e = new Error('paused');
  e.code = 'PAUSED';
  return e;
}

function registerAbort(it, externalSignal) {
  const ctl = new AbortController();
  it._ctls = it._ctls || new Set();
  it._ctls.add(ctl);
  let onExt = null;
  if (externalSignal) {
    if (externalSignal.aborted) { try { ctl.abort(); } catch (e) {} }
    else {
      onExt = () => { try { ctl.abort(); } catch (e) {} };
      externalSignal.addEventListener('abort', onExt, { once: true });
    }
  }
  const cleanup = () => {
    if (it._ctls) it._ctls.delete(ctl);
    if (externalSignal && onExt) externalSignal.removeEventListener('abort', onExt);
  };
  return { signal: ctl.signal, abort: () => { try { ctl.abort(); } catch (e) {} }, cleanup };
}

/* ----------------------------------------------------- Plexo parallel MP4 */
async function cachePoster(it) {
  if (!it.poster || it.localPoster || !/^https?:/i.test(it.poster)) return;
  try {
    const r = await req(it.poster, { referer: it.ref, headers: it.headers, signal: AbortSignal.timeout(10000) }, buildWorkerLanes(it.poster)[0]);
    if (!r.ok) return;
    const ct = String(r.headers.get('content-type') || '').toLowerCase();
    const ext = ct.includes('png') ? '.png' : ct.includes('webp') ? '.webp' : '.jpg';
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 512 && buf.length < 10 * 1024 * 1024) {
      await fsp.writeFile(path.join(itemDir(it.id), 'poster' + ext), buf);
      it.localPoster = '/offline/' + it.id + '/poster' + ext;
    }
  } catch (e) {}
}

let externalResolver = null;
function setStreamResolver(fn) {
  externalResolver = typeof fn === 'function' ? fn : null;
}

function markHostThrottle(url, lane, status, retryAfterMs, it) {
  const hk = hostKeyOf(url);
  if (!hk) return;
  const st = hostState.get(hk) || { bypassShield: false, until: 0, cap: 8 };
  if (lane && lane.kind === 'shield' && (status === 429 || status === 403 || status === 503)) {
    st.bypassShield = true;
    if (it) it._bypassShield = true;
  }
  const wait = retryAfterMs > 0 ? retryAfterMs : 1500;
  st.until = Math.max(st.until || 0, now() + wait);
  st.cap = Math.max(1, Math.floor((st.cap || 8) / 2));
  hostState.set(hk, st);
}

async function waitHostCooldown(url, it, gen) {
  const hk = hostKeyOf(url);
  if (!hk) return;
  const st = hostState.get(hk);
  if (st && st.until > now()) {
    await sleepInterruptible(Math.min(12000, st.until - now()), it, gen);
  }
}

async function maybeReResolve(it) {
  if (!externalResolver || !it || !it.meta || it._reResolvedOnce) return false;
  it._reResolvedOnce = true;
  try {
    const fresh = await externalResolver(it);
    if (fresh && fresh.url && /^https?:\/\//i.test(fresh.url)) {
      it.url = fresh.url;
      if (fresh.ref) it.ref = fresh.ref;
      if (fresh.headers && typeof fresh.headers === 'object') {
        it.headers = normalizeHeaderBag(fresh.ref || it.ref || '', fresh.headers);
      }
      if (fresh.kind) it.kind = fresh.kind;
      it._bypassShield = true;
      return true;
    }
  } catch (e) {}
  return false;
}

async function downloadSingleStream(it, file, gen) {
  const h = registerAbort(it);
  let lastTick = now(), lastBytes = 0;
  const ticker = setInterval(() => {
    const dt = (now() - lastTick) / 1000;
    if (dt >= 0.6) {
      it.speed = Math.max(0, (it.received - lastBytes) / dt);
      it.eta = it.speed > 1 && it.total > 0 ? Math.max(0, Math.round((it.total - it.received) / it.speed)) : 0;
      lastTick = now(); lastBytes = it.received;
      bus.emit('change', publicItem(it));
    }
  }, 700);
  it.activeWorkers = 1;
  it.maxWorkers = 1;
  let ws = null;
  try {
    let lastErr = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      if (it._paused || it._gen !== gen) throw abortError();
      const lanesList = buildWorkerLanes(it.url, !!it._bypassShield);
      const lane = lanesList[attempt % lanesList.length];
      await waitHostCooldown(it.url, it, gen);
      try {
        const r = await req(it.url, { referer: it.ref || undefined, headers: it.headers, signal: h.signal }, lane);
        const ct = String(r.headers.get('content-type') || '');
        const ra = parseRetryAfterMs(r.headers.get('retry-after'));
        if (r.status === 429 || r.status === 503 || r.status === 403) {
          try { await r.body && r.body.cancel && r.body.cancel(); } catch (e2) {}
          markHostThrottle(it.url, lane, r.status, ra, it);
          lastErr = new Error('HTTP ' + r.status);
          if (lane.kind === 'shield' && lanesList.some((x) => x.kind !== 'shield')) {
            continue; // Immediate direct fallback on next loop iteration
          }
          if (r.status === 403 || attempt >= 2) await maybeReResolve(it);
          await sleepInterruptible(throttleBackoffMs(attempt, ra), it, gen);
          continue;
        }
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const cl = Number(r.headers.get('content-length') || 0);
        if (/text\/html|application\/json|text\/plain/i.test(ct) && (!cl || cl < 65536)) {
          throw new Error('Upstream returned non-video response');
        }
        if (cl > 0 && cl < 4096) {
          const probeBuf = await readPrefix(r, cl);
          if (isErrorLikeResponse(r.status, ct, probeBuf.toString('utf8'), probeBuf.length)) {
            throw new Error('Upstream returned error body');
          }
          ws = fs.createWriteStream(file);
          await new Promise((resolve, reject) => ws.write(probeBuf, (err) => (err ? reject(err) : resolve())));
          it.received = probeBuf.length;
        } else {
          if (cl > 0) it.total = cl;
          else it.total = 0;
          it.received = 0;
          ws = fs.createWriteStream(file);
          const reader = r.body.getReader();
          while (true) {
            if (it._paused || it._gen !== gen) throw abortError();
            const { value, done } = await reader.read();
            if (done) break;
            if (value && value.length) {
              await new Promise((resolve, reject) => {
                ws.write(Buffer.from(value), (err) => (err ? reject(err) : resolve()));
              });
              it.received += value.length;
            }
          }
        }
        await new Promise((resolve, reject) => ws.end((err) => (err ? reject(err) : resolve())));
        if (!it.total || it.total < it.received) it.total = it.received;
        return;
      } catch (e) {
        if (ws) { try { ws.destroy(); } catch (e2) {} ws = null; }
        lastErr = e;
        if (it._paused || it._gen !== gen || (e && e.code === 'PAUSED')) throw abortError();
        if (attempt < 4) await sleepInterruptible(throttleBackoffMs(attempt, 0), it, gen);
      }
    }
    throw lastErr || new Error('Download failed');
  } finally {
    clearInterval(ticker);
    h.cleanup();
    it.activeWorkers = 0;
    if (ws) try { ws.destroy(); } catch (e) {}
  }
}

async function downloadMp4(it, gen) {
  const dir = itemDir(it.id);
  ensureDir(dir);
  const file = path.join(dir, 'media' + extFor(it));
  const total = Number(it.total) || 0;
  if (total <= 0 || !it.ranges || total < MIN_PARALLEL_BYTES) {
    await downloadSingleStream(it, file, gen);
    return;
  }

  const chunkSize = total >= LARGE_THRESHOLD ? LARGE_CHUNK : DEFAULT_CHUNK;
  const count = Math.ceil(total / chunkSize);
  if (!Array.isArray(it.chunks) || it.chunks.length !== count) {
    it.chunks = new Array(count).fill(false);
    it.received = 0;
  } else {
    let doneBytes = 0;
    for (let i = 0; i < count; i++) {
      if (it.chunks[i]) {
        const s = i * chunkSize;
        doneBytes += Math.min(total - s, chunkSize);
      }
    }
    it.received = doneBytes;
  }

  const fd = await fsp.open(file, fs.existsSync(file) ? 'r+' : 'w+');
  try {
    try { await fd.truncate(total); } catch (e) {}

    const laneList = buildWorkerLanes(it.url, !!it._bypassShield);
    it.interfaces = laneList.map((l) => l.label);
    const baseWorkers = clamp(targetConcurrency(it, 1, 12), 1, Math.max(1, count));
    const maxCeiling = clamp(state.config.slowMode ? 2 : Math.max(baseWorkers, 8), 1, Math.max(1, count));
    it.maxWorkers = maxCeiling;

    const pending = [];
    for (let i = 0; i < count; i++) if (!it.chunks[i]) pending.push(i);
    if (!pending.length) return;

    const inFlight = new Map();
    const commits = new Set();
    let curMaxWorkers = baseWorkers;
    let consecutiveOk = 0;

    let committedBytes = it.received || 0;
    it._chunkLive = new Map();
    let lastTick = now(), lastBytes = committedBytes;
    const ticker = setInterval(() => {
      let liveBytes = 0;
      if (it._chunkLive) {
        for (const n of it._chunkLive.values()) liveBytes += n;
      }
      it.received = Math.min(total, committedBytes + liveBytes);
      const dt = (now() - lastTick) / 1000;
      if (dt >= 0.4) {
        const speed = Math.max(0, (it.received - lastBytes) / dt);
        it.speed = speed;
        it.eta = speed > 1 ? Math.max(0, Math.round((total - it.received) / speed)) : 0;
        lastTick = now(); lastBytes = it.received;
        bus.emit('change', publicItem(it));
        persist(false);
      }
    }, 450);

    const fetchChunk = async (idx, lane, timeoutMs, raceCtl) => {
      const start = idx * chunkSize;
      const end = Math.min(total - 1, start + chunkSize - 1);
      const want = end - start + 1;
      const h = registerAbort(it, raceCtl ? raceCtl.signal : null);
      const timer = setTimeout(() => h.abort(), timeoutMs);
      try {
        const r = await req(it.url, {
          headers: Object.assign({}, it.headers || {}, { Range: 'bytes=' + start + '-' + end }),
          referer: it.ref || undefined,
          signal: h.signal
        }, lane);
        if (r.status === 200 && total > want && !it._rangesBroken) {
          it._rangesBroken = true;
          throw Object.assign(new Error('SERVER_IGNORED_RANGE'), { noRange: true });
        }
        if (r.status === 429 || r.status === 503 || r.status === 403) {
          const ra = parseRetryAfterMs(r.headers.get('retry-after'));
          try { await r.body && r.body.cancel && r.body.cancel(); } catch (e2) {}
          throw Object.assign(new Error('HTTP ' + r.status), { throttle: true, status: r.status, retryAfterMs: ra, lane });
        }
        if (!r.ok && r.status !== 206) throw new Error('HTTP ' + r.status);
        const reader = r.body && r.body.getReader ? r.body.getReader() : null;
        let buf;
        if (!reader) {
          buf = Buffer.from(await r.arrayBuffer());
        } else {
          const parts = [];
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value && value.length) {
              parts.push(Buffer.from(value));
              if (!it._chunkLive) it._chunkLive = new Map();
              it._chunkLive.set(idx, (it._chunkLive.get(idx) || 0) + value.length);
            }
          }
          buf = Buffer.concat(parts);
        }
        if (buf.length < want) throw new Error('short range ' + buf.length + '/' + want);
        return buf.length === want ? buf : buf.subarray(0, want);
      } finally {
        if (it._chunkLive) it._chunkLive.delete(idx);
        clearTimeout(timer);
        h.cleanup();
      }
    };

    try {
      let abortedForSingle = false;
      const worker = async (wid) => {
        while (!abortedForSingle) {
          if (it._paused || it._gen !== gen) throw abortError();
          let idx = null;
          let isRace = false;

          if (pending.length > 0) {
            idx = pending.shift();
          } else {
            const unfinished = [];
            for (const [k, map] of inFlight.entries()) {
              if (!commits.has(k) && !it.chunks[k] && map.size < 2) unfinished.push(k);
            }
            if (unfinished.length > 0 && unfinished.length <= TAIL_RACE_THRESHOLD) {
              idx = unfinished[wid % unfinished.length];
              isRace = true;
            }
          }
          if (idx === null) break;
          if (commits.has(idx) || it.chunks[idx]) {
            await sleep(15);
            continue;
          }

          if (wid >= curMaxWorkers && !isRace) {
            pending.unshift(idx);
            await sleepInterruptible(250, it, gen);
            continue;
          }

          const raceCtl = new AbortController();
          if (!inFlight.has(idx)) inFlight.set(idx, new Map());
          inFlight.get(idx).set(wid, raceCtl);
          it.activeWorkers = countInFlight(inFlight);

          let succeeded = false;
          let lastErr = null;
          for (let attempt = 0; attempt < 5; attempt++) {
            if (it._paused || it._gen !== gen || commits.has(idx)) break;
            const curLanes = buildWorkerLanes(it.url, !!it._bypassShield);
            const lane = curLanes[(idx + wid + attempt) % curLanes.length];
            await waitHostCooldown(it.url, it, gen);
            try {
              const buf = await fetchChunk(idx, lane, 35000 + attempt * 15000, raceCtl);
              if (it._paused || it._gen !== gen) throw abortError();
              if (!commits.has(idx)) {
                commits.add(idx);
                await fd.write(buf, 0, buf.length, idx * chunkSize);
                if (it._gen !== gen) throw abortError();
                if (!it.chunks[idx]) {
                  it.chunks[idx] = true;
                  committedBytes += buf.length;
                  it.received = Math.max(it.received || 0, committedBytes);
                }
                if (it._chunkLive) it._chunkLive.delete(idx);
                const racers = inFlight.get(idx);
                if (racers) {
                  for (const [otherWid, ctl] of racers.entries()) {
                    if (otherWid !== wid) { try { ctl.abort(); } catch (e) {} }
                  }
                }
                consecutiveOk++;
                if (consecutiveOk >= 8 && curMaxWorkers < maxCeiling) {
                  curMaxWorkers = Math.min(maxCeiling, curMaxWorkers + 1);
                  consecutiveOk = 0;
                }
                bus.emit('change', publicItem(it));
                persist(false);
              }
              succeeded = true;
              break;
            } catch (e) {
              lastErr = e;
              if (it._paused || it._gen !== gen || (e && e.code === 'PAUSED')) throw abortError();
              if (commits.has(idx)) { succeeded = true; break; }
              if (e && e.noRange) {
                abortedForSingle = true;
                throw e;
              }
              if (e && e.throttle) {
                markHostThrottle(it.url, e.lane || lane, e.status, e.retryAfterMs || 0, it);
                curMaxWorkers = Math.max(1, Math.floor(curMaxWorkers / 2));
                consecutiveOk = 0;
                if ((e.lane && e.lane.kind === 'shield') && curLanes.some((x) => x.kind !== 'shield')) {
                  continue;
                }
                if (e.status === 403 || attempt >= 2) await maybeReResolve(it);
                await sleepInterruptible(throttleBackoffMs(attempt, e.retryAfterMs || 0), it, gen);
                continue;
              }
              await sleepInterruptible(throttleBackoffMs(attempt, 0), it, gen);
            }
          }

          const racers = inFlight.get(idx);
          if (racers) {
            racers.delete(wid);
            if (!racers.size) inFlight.delete(idx);
          }
          it.activeWorkers = countInFlight(inFlight);

          if (!succeeded && !commits.has(idx) && !abortedForSingle && !(it._paused || it._gen !== gen)) {
            if (isRace) continue;
            throw lastErr || new Error('Chunk ' + idx + ' failed');
          }
        }
      };

      const poolSize = clamp(maxCeiling, 1, count);
      const workers = [];
      for (let w = 0; w < poolSize; w++) workers.push(worker(w));
      await Promise.all(workers);
    } catch (e) {
      if (e && e.noRange) {
        try { await fd.close(); } catch (e2) {}
        await downloadSingleStream(it, file, gen);
        return;
      }
      throw e;
    } finally {
      clearInterval(ticker);
      delete it._chunkLive;
      it.activeWorkers = 0;
      persist(true);
      saveMeta(it);
    }
  } finally {
    try { await fd.close(); } catch (e) {}
  }
}

function countInFlight(map) {
  let n = 0;
  for (const m of map.values()) n += m.size;
  return n;
}

/* ----------------------------------------------------- Plexo parallel HLS */
function resolveUrl(base, rel) {
  try { return new URL(rel, base).toString(); } catch (e) { return rel; }
}
function parseAttrs(line) {
  const out = {};
  const re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;
  let m;
  while ((m = re.exec(line))) out[m[1]] = m[3] !== undefined ? m[3] : m[2];
  return out;
}
async function fetchTextWithMeta(it, url, lane) {
  let lastErr = null;
  let curUrl = url;
  for (let attempt = 0; attempt < 4; attempt++) {
    const curLanes = buildWorkerLanes(curUrl, !!(it && it._bypassShield));
    const useLane = lane && attempt === 0 ? lane : curLanes[attempt % curLanes.length];
    const h = registerAbort(it);
    const timer = setTimeout(() => h.abort(), 20000);
    try {
      const r = await req(curUrl, { referer: it.ref, headers: it.headers, signal: h.signal }, useLane);
      if (r.status === 429 || r.status === 503 || r.status === 403 || r.status === 410) {
        const ra = parseRetryAfterMs(r.headers.get('retry-after'));
        markHostThrottle(curUrl, useLane, r.status, ra, it);
        lastErr = new Error('playlist HTTP ' + r.status);
        if ((r.status === 403 || r.status === 410) && it && !it._reResolvedOnce) {
          const prevItUrl = it.url;
          if (await maybeReResolve(it) && it.url && curUrl === prevItUrl) {
            curUrl = it.url;
          }
        }
        if (useLane.kind === 'shield' && curLanes.some((x) => x.kind !== 'shield')) continue;
        await sleepInterruptible(throttleBackoffMs(attempt, ra), it, it && it._gen);
        continue;
      }
      if (!r.ok) throw new Error('playlist HTTP ' + r.status);
      const text = await r.text();
      return { text, finalUrl: r.sbFinalUrl || r.url || curUrl };
    } catch (e) {
      lastErr = e;
      if (it && (it._paused || (e && e.code === 'PAUSED'))) throw abortError();
    } finally {
      clearTimeout(timer);
      h.cleanup();
    }
  }
  throw lastErr || new Error('playlist fetch failed');
}
async function fetchText(it, url, lane) {
  const res = await fetchTextWithMeta(it, url, lane);
  return res.text;
}
async function fetchBuf(it, url, lane, timeoutMs, raceCtl, extraRange, onChunk) {
  const h = registerAbort(it, raceCtl ? raceCtl.signal : null);
  const timer = setTimeout(() => h.abort(), timeoutMs || 35000);
  try {
    const hdrs = extraRange ? Object.assign({}, it.headers || {}, { Range: extraRange }) : it.headers;
    const r = await req(url, { referer: it.ref, headers: hdrs, signal: h.signal }, lane);
    if (r.status === 429 || r.status === 503 || r.status === 403 || r.status === 410) {
      const ra = parseRetryAfterMs(r.headers.get('retry-after'));
      try { await r.body && r.body.cancel && r.body.cancel(); } catch (e2) {}
      throw Object.assign(new Error('HTTP ' + r.status), { throttle: true, status: r.status, retryAfterMs: ra, lane });
    }
    if (!r.ok && r.status !== 206) throw new Error('HTTP ' + r.status);
    if (!r.body || !r.body.getReader) {
      const b = Buffer.from(await r.arrayBuffer());
      if (onChunk && b.length) onChunk(b.length);
      return b;
    }
    const reader = r.body.getReader();
    const parts = [];
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.length) {
        parts.push(Buffer.from(value));
        if (onChunk) onChunk(value.length);
      }
    }
    return Buffer.concat(parts);
  } finally {
    clearTimeout(timer);
    h.cleanup();
  }
}

function parseMasterVariants(body, masterUrl) {
  const lines = String(body || '').split(/\r?\n/);
  const variants = [];
  const audios = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (/^#EXT-X-MEDIA/i.test(line)) {
      const a = parseAttrs(line);
      if (/^AUDIO$/i.test(String(a.TYPE || '')) && a.URI) {
        audios.push({
          group: a['GROUP-ID'] || '',
          name: a.NAME || 'Audio',
          isDefault: /^YES$/i.test(String(a.DEFAULT || '')) || /^YES$/i.test(String(a.AUTOSELECT || '')),
          url: resolveUrl(masterUrl, a.URI)
        });
      }
      continue;
    }
    if (!/^#EXT-X-STREAM-INF/i.test(line)) continue;
    const attrs = parseAttrs(line);
    let j = i + 1;
    while (j < lines.length && (!lines[j].trim() || lines[j].trim().charAt(0) === '#')) j++;
    if (j >= lines.length) continue;
    const bw = Number(attrs.BANDWIDTH || attrs['AVERAGE-BANDWIDTH'] || 0);
    const res = String(attrs.RESOLUTION || '');
    const height = res ? Number(res.split('x')[1] || 0) : 0;
    const label = height ? (height + 'p') : (bw > 0 ? Math.round(bw / 1000) + 'k' : 'Auto');
    variants.push({
      bw,
      height,
      label,
      audioGroup: attrs.AUDIO || '',
      url: resolveUrl(masterUrl, lines[j].trim()),
      attrs
    });
  }
  variants.sort((a, b) => b.bw - a.bw);
  return { variants, audios };
}

function parseByteRangeSpec(rawSpec, nextCursor) {
  const m = /^(\d+)(?:@(\d+))?$/.exec(String(rawSpec || '').trim());
  if (!m) return { range: '', next: nextCursor || 0 };
  const len = Number(m[1]) || 0;
  const start = m[2] !== undefined ? Number(m[2]) : (nextCursor || 0);
  if (len <= 0) return { range: '', next: start };
  const end = start + len - 1;
  return { range: 'bytes=' + start + '-' + end, next: end + 1 };
}

function parseMediaPlaylist(body, base) {
  const lines = String(body || '').split(/\r?\n/);
  const segs = [];
  const durs = [];
  let key = null;
  let map = null;
  let seq = 0;
  let duration = 0;
  let endList = false;
  let pendingRange = '';
  let nextRangeOffset = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (/^#EXT-X-MEDIA-SEQUENCE/i.test(line)) {
      const v = Number(line.split(':')[1]);
      if (Number.isFinite(v)) seq = v;
      continue;
    }
    if (/^#EXT-X-KEY/i.test(line)) {
      const a = parseAttrs(line);
      key = String(a.METHOD || '').toUpperCase() === 'NONE' ? null : {
        method: String(a.METHOD || '').toUpperCase(),
        uri: a.URI ? resolveUrl(base, a.URI) : '',
        iv: a.IV || ''
      };
      continue;
    }
    if (/^#EXT-X-MAP/i.test(line)) {
      const a = parseAttrs(line);
      const mr = a.BYTERANGE ? parseByteRangeSpec(a.BYTERANGE, 0) : { range: '' };
      map = { uri: a.URI ? resolveUrl(base, a.URI) : '', byterange: a.BYTERANGE || '', range: mr.range || '' };
      continue;
    }
    if (/^#EXT-X-BYTERANGE/i.test(line)) {
      const br = parseByteRangeSpec(line.slice(line.indexOf(':') + 1), nextRangeOffset);
      pendingRange = br.range;
      nextRangeOffset = br.next;
      continue;
    }
    if (/^#EXTINF/i.test(line)) {
      const d = parseFloat(line.slice(line.indexOf(':') + 1));
      if (Number.isFinite(d)) duration += d;
      durs.push(line);
      continue;
    }
    if (/^#EXT-X-ENDLIST/i.test(line)) { endList = true; continue; }
    if (line.charAt(0) === '#') continue;
    segs.push({
      url: resolveUrl(base, line),
      key: key ? Object.assign({}, key) : null,
      seq: seq++,
      range: pendingRange || ''
    });
    pendingRange = '';
  }
  return { segs, durs, map, duration: Math.round(duration), endList };
}

async function downloadHls(it, gen) {
  const dir = itemDir(it.id);
  const segDir = path.join(dir, 'segments');
  ensureDir(segDir);
  const laneList = buildWorkerLanes(it.url);
  it.interfaces = laneList.map((l) => l.label);

  let playlistUrl = it.url;
  let plRes = await fetchTextWithMeta(it, playlistUrl, laneList[0]);
  playlistUrl = plRes.finalUrl || playlistUrl;
  let body = plRes.text.replace(/^\uFEFF/, '');
  if (!/#EXTM3U/i.test(body)) throw new Error('Not an HLS playlist');

  let audioPlaylistUrl = '';
  if (/#EXT-X-STREAM-INF/i.test(body)) {
    const { variants, audios } = parseMasterVariants(body, playlistUrl);
    if (variants.length) {
      it.qualities = Array.from(new Set(variants.map((v) => v.label)));
      const reqQ = String(it.quality || '').toLowerCase();
      const chosen = (reqQ && reqQ !== 'auto'
        ? variants.find((v) => v.label.toLowerCase() === reqQ)
        : null) || variants[0];
      playlistUrl = chosen.url;
      it.variant = chosen.attrs.RESOLUTION || chosen.label;
      it.quality = chosen.label;
      if (chosen.audioGroup && audios.length) {
        const matched = audios.filter((a) => a.group === chosen.audioGroup);
        const audioPick = matched.find((a) => a.isDefault) || matched[0];
        if (audioPick) audioPlaylistUrl = audioPick.url;
      }
      const vRes = await fetchTextWithMeta(it, playlistUrl, laneList[0]);
      playlistUrl = vRes.finalUrl || playlistUrl;
      body = vRes.text.replace(/^\uFEFF/, '');
    }
  }

  const parsed = parseMediaPlaylist(body, playlistUrl);
  if (!parsed.segs.length) throw new Error('The playlist has no segments');

  let audioParsed = null;
  if (audioPlaylistUrl) {
    try {
      const aRes = await fetchTextWithMeta(it, audioPlaylistUrl, laneList[0]);
      const aBody = aRes.text.replace(/^\uFEFF/, '');
      const ap = parseMediaPlaylist(aBody, aRes.finalUrl || audioPlaylistUrl);
      if (ap.segs.length) audioParsed = ap;
    } catch (e) {}
  }

  const jobs = [];
  const videoSegExt = parsed.map ? '.m4s' : '.ts';

  parsed.segs.forEach((s, i) => {
    jobs.push({
      jobIdx: i,
      segIdx: i,
      url: s.url,
      key: s.key,
      seq: s.seq,
      range: s.range || '',
      outPath: path.join(segDir, 'seg' + String(i).padStart(5, '0') + videoSegExt)
    });
  });

  const audioSegDir = path.join(dir, 'audio', 'segments');
  const audioSegExt = audioParsed && audioParsed.map ? '.m4s' : '.ts';
  if (audioParsed) {
    ensureDir(audioSegDir);
    audioParsed.segs.forEach((s, i) => {
      const j = parsed.segs.length + i;
      jobs.push({
        jobIdx: j,
        segIdx: i,
        url: s.url,
        key: s.key,
        seq: s.seq,
        range: s.range || '',
        outPath: path.join(audioSegDir, 'seg' + String(i).padStart(5, '0') + audioSegExt)
      });
    });
  }

  const totalJobs = jobs.length;
  it.duration = parsed.duration;
  it.segments = totalJobs;
  let committedBytes = 0;
  if (!Array.isArray(it.doneSegs) || it.doneSegs.length !== totalJobs) {
    it.doneSegs = new Array(totalJobs).fill(false);
    it.segmentsDone = 0;
    it.received = 0;
  } else {
    let doneCount = 0;
    for (let i = 0; i < totalJobs; i++) {
      if (it.doneSegs[i] && fs.existsSync(jobs[i].outPath)) {
        doneCount++;
        try { committedBytes += fs.statSync(jobs[i].outPath).size; } catch (e) {}
      } else {
        it.doneSegs[i] = false;
      }
    }
    it.segmentsDone = doneCount;
    it.received = committedBytes;
  }
  it.total = 0;
  update(it, { live: !parsed.endList }, true);

  const keyCache = new Map();
  const keyFor = async (k) => {
    if (!k || !k.uri) return null;
    if (keyCache.has(k.uri)) return keyCache.get(k.uri);
    const buf = await fetchBuf(it, k.uri, laneList[0], 15000);
    keyCache.set(k.uri, buf);
    return buf;
  };
  const decrypt = (buf, k, seqNo) => {
    if (!k || k.method !== 'AES-128') return buf;
    const keyBuf = keyCache.get(k.uri);
    if (!keyBuf) return buf;
    let iv;
    if (k.iv) {
      const hex = k.iv.replace(/^0x/i, '').padStart(32, '0');
      iv = Buffer.from(hex, 'hex');
    } else {
      iv = Buffer.alloc(16);
      iv.writeUInt32BE(seqNo >>> 0, 12);
    }
    try {
      const d = crypto.createDecipheriv('aes-128-cbc', keyBuf, iv);
      return Buffer.concat([d.update(buf), d.final()]);
    } catch (e) { return buf; }
  };

  if (parsed.map && parsed.map.uri) {
    const initFile = path.join(dir, 'init.mp4');
    if (!fs.existsSync(initFile)) {
      const buf = await fetchBuf(it, parsed.map.uri, laneList[0], 20000, null, parsed.map.range || '');
      await fsp.writeFile(initFile, buf);
      committedBytes += buf.length;
      it.received = committedBytes;
    } else {
      try { committedBytes += fs.statSync(initFile).size; } catch (e) {}
    }
  }
  if (audioParsed && audioParsed.map && audioParsed.map.uri) {
    const aInitFile = path.join(dir, 'audio', 'init.mp4');
    if (!fs.existsSync(aInitFile)) {
      const buf = await fetchBuf(it, audioParsed.map.uri, laneList[0], 20000, null, audioParsed.map.range || '');
      await fsp.writeFile(aInitFile, buf);
      committedBytes += buf.length;
      it.received = committedBytes;
    } else {
      try { committedBytes += fs.statSync(aInitFile).size; } catch (e) {}
    }
  }

  const pending = [];
  for (let i = 0; i < totalJobs; i++) if (!it.doneSegs[i]) pending.push(jobs[i]);

  if (pending.length > 0) {
    const baseWorkers = clamp(targetConcurrency(it, 1, 12), 1, totalJobs);
    const maxCeiling = clamp(state.config.slowMode ? 2 : Math.max(baseWorkers, 8), 1, totalJobs);
    it.maxWorkers = maxCeiling;
    const inFlight = new Map();
    const inFlightLive = new Map();
    const commits = new Set();
    let curMaxWorkers = baseWorkers;
    let consecutiveOk = 0;

    let lastTick = now(), lastBytes = it.received || 0;
    const ticker = setInterval(() => {
      let liveSeg = 0;
      for (const m of inFlightLive.values()) {
        let best = 0;
        for (const n of m.values()) if (n > best) best = n;
        liveSeg += best;
      }
      it.received = committedBytes + liveSeg;
      const dt = (now() - lastTick) / 1000;
      if (dt >= 0.4) {
        const speed = Math.max(0, (it.received - lastBytes) / dt);
        it.speed = speed;
        const remaining = Math.max(0, totalJobs - (it.segmentsDone || 0));
        const avgSeg = (it.received || 0) / Math.max(1, it.segmentsDone || 1);
        it.eta = speed > 1 ? Math.max(0, Math.round((remaining * avgSeg) / speed)) : 0;
        lastTick = now(); lastBytes = it.received;
        bus.emit('change', publicItem(it));
        persist(false);
      }
    }, 450);

    const worker = async (wid) => {
      while (true) {
        if (it._paused || it._gen !== gen) throw abortError();
        let job = null;
        let isRace = false;

        if (pending.length > 0) {
          job = pending.shift();
        } else {
          const unfinished = [];
          for (const [k, rec] of inFlight.entries()) {
            if (!commits.has(k) && !it.doneSegs[k] && rec.racers.size < 2) unfinished.push(rec.job);
          }
          if (unfinished.length > 0 && unfinished.length <= TAIL_RACE_THRESHOLD) {
            job = unfinished[wid % unfinished.length];
            isRace = true;
          }
        }
        if (!job) break;
        if (commits.has(job.jobIdx) || it.doneSegs[job.jobIdx]) {
          await sleep(15);
          continue;
        }

        if (wid >= curMaxWorkers && !isRace) {
          pending.unshift(job);
          await sleepInterruptible(250, it, gen);
          continue;
        }

        const jIdx = job.jobIdx;
        const raceCtl = new AbortController();
        if (!inFlight.has(jIdx)) inFlight.set(jIdx, { job, racers: new Map() });
        inFlight.get(jIdx).racers.set(wid, raceCtl);
        it.activeWorkers = Array.from(inFlight.values()).reduce((s, v) => s + v.racers.size, 0);

        let succeeded = false;
        let lastErr = null;
        for (let attempt = 0; attempt < 5; attempt++) {
          if (it._paused || it._gen !== gen || commits.has(jIdx)) break;
          const curLanes = buildWorkerLanes(job.url, !!it._bypassShield);
          const lane = curLanes[(jIdx + wid + attempt) % curLanes.length];
          await waitHostCooldown(job.url, it, gen);
          try {
            if (job.key) await keyFor(job.key);
            if (!inFlightLive.has(jIdx)) inFlightLive.set(jIdx, new Map());
            let buf = await fetchBuf(it, job.url, lane, 35000 + attempt * 15000, raceCtl, job.range || '', (delta) => {
              const m = inFlightLive.get(jIdx);
              if (m) m.set(wid, (m.get(wid) || 0) + delta);
            });
            buf = decrypt(buf, job.key, job.seq);
            if (it._paused || it._gen !== gen) throw abortError();
            if (!commits.has(jIdx)) {
              commits.add(jIdx);
              await fsp.writeFile(job.outPath, buf);
              if (it._gen !== gen) throw abortError();
              if (!it.doneSegs[jIdx]) {
                it.doneSegs[jIdx] = true;
                it.segmentsDone = (it.segmentsDone || 0) + 1;
                committedBytes += buf.length;
                it.received = committedBytes;
              }
              inFlightLive.delete(jIdx);
              const rec = inFlight.get(jIdx);
              if (rec) {
                for (const [otherWid, ctl] of rec.racers.entries()) {
                  if (otherWid !== wid) { try { ctl.abort(); } catch (e) {} }
                }
              }
              consecutiveOk++;
              if (consecutiveOk >= 8 && curMaxWorkers < maxCeiling) {
                curMaxWorkers = Math.min(maxCeiling, curMaxWorkers + 1);
                consecutiveOk = 0;
              }
              bus.emit('change', publicItem(it));
              persist(false);
            }
            succeeded = true;
            break;
          } catch (e) {
            lastErr = e;
            if (it._paused || it._gen !== gen || (e && e.code === 'PAUSED')) throw abortError();
            if (commits.has(jIdx)) { succeeded = true; break; }
            if (e && e.throttle) {
              markHostThrottle(job.url, e.lane || lane, e.status, e.retryAfterMs || 0, it);
              curMaxWorkers = Math.max(1, Math.floor(curMaxWorkers / 2));
              consecutiveOk = 0;
              if ((e.lane && e.lane.kind === 'shield') && curLanes.some((x) => x.kind !== 'shield')) {
                continue;
              }
              if (e.status === 403 || e.status === 410 || attempt >= 2) await maybeReResolve(it);
              await sleepInterruptible(throttleBackoffMs(attempt, e.retryAfterMs || 0), it, gen);
              continue;
            }
            await sleepInterruptible(throttleBackoffMs(attempt, 0), it, gen);
          }
        }

        const rec = inFlight.get(jIdx);
        if (rec) {
          rec.racers.delete(wid);
          if (!rec.racers.size) inFlight.delete(jIdx);
        }
        const liveMap = inFlightLive.get(jIdx);
        if (liveMap) {
          liveMap.delete(wid);
          if (!liveMap.size) inFlightLive.delete(jIdx);
        }
        it.activeWorkers = Array.from(inFlight.values()).reduce((s, v) => s + v.racers.size, 0);

        if (!succeeded && !commits.has(jIdx) && !(it._paused || it._gen !== gen)) {
          if (isRace) continue;
          throw lastErr || new Error('Segment ' + jIdx + ' failed');
        }
      }
    };

    try {
      const poolSize = clamp(maxCeiling, 1, totalJobs);
      const pool = [];
      for (let w = 0; w < poolSize; w++) pool.push(worker(w));
      await Promise.all(pool);
    } finally {
      clearInterval(ticker);
      delete it._chunkLive;
      it.activeWorkers = 0;
      persist(true);
      saveMeta(it);
    }
  }

  if (it._gen !== gen || it._paused) throw abortError();

  // Compute exact verified bytes on disk
  let exactBytes = 0;
  try {
    const initFile = path.join(dir, 'init.mp4');
    if (fs.existsSync(initFile)) exactBytes += fs.statSync(initFile).size;
  } catch (e) {}
  for (const job of jobs) {
    try { exactBytes += fs.statSync(job.outPath).size; } catch (e) {}
  }

  const buildMediaM3u8 = (p, segRelPrefix, segExt, initRel) => {
    const count = p.segs.length;
    const out = [
      '#EXTM3U',
      '#EXT-X-VERSION:' + (p.map ? '6' : '3'),
      '#EXT-X-PLAYLIST-TYPE:VOD',
      '#EXT-X-TARGETDURATION:' + Math.max(2, Math.ceil((p.duration || count * 4) / Math.max(1, count)))
    ];
    if (p.map) out.push('#EXT-X-MAP:URI="' + initRel + '"');
    for (let i = 0; i < count; i++) {
      out.push(p.durs[i] || '#EXTINF:4,');
      out.push(segRelPrefix + 'seg' + String(i).padStart(5, '0') + segExt);
    }
    out.push('#EXT-X-ENDLIST');
    return out.join('\n') + '\n';
  };

  if (audioParsed) {
    const aM3u8 = buildMediaM3u8(audioParsed, 'segments/', audioSegExt, 'init.mp4');
    await fsp.writeFile(path.join(dir, 'audio', 'index.m3u8'), aM3u8);
    const vM3u8 = buildMediaM3u8(parsed, 'segments/', videoSegExt, 'init.mp4');
    await fsp.writeFile(path.join(dir, 'video.m3u8'), vM3u8);
    const master = [
      '#EXTM3U',
      '#EXT-X-VERSION:6',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Default",DEFAULT=YES,AUTOSELECT=YES,URI="audio/index.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=4000000,AUDIO="aud"',
      'video.m3u8'
    ].join('\n') + '\n';
    await fsp.writeFile(path.join(dir, 'index.m3u8'), master);
    await fsp.writeFile(path.join(dir, 'playlist.m3u8'), master);
  } else {
    const vM3u8 = buildMediaM3u8(parsed, 'segments/', videoSegExt, 'init.mp4');
    await fsp.writeFile(path.join(dir, 'index.m3u8'), vM3u8);
    await fsp.writeFile(path.join(dir, 'playlist.m3u8'), vM3u8);
  }

  it.segmentsDone = totalJobs;
  it.received = Math.max(it.received || 0, exactBytes);
  it.total = it.received;
}

function pumpQueue() {
  if (activeDownloads.size >= MAX_CONCURRENT_DOWNLOADS) return;
  const queued = Array.from(state.items.values())
    .filter((x) => x && x.status === 'queued' && !x._paused && !activeDownloads.has(x.id))
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  for (const next of queued) {
    if (activeDownloads.size >= MAX_CONCURRENT_DOWNLOADS) break;
    activeDownloads.add(next.id);
    run(next).catch(() => {});
  }
}

/* ------------------------------------------------------------------ public */
async function start(opts) {
  hydrate();
  const url = String((opts && opts.url) || '').trim();
  if (!/^https?:\/\//i.test(url)) throw new Error('A http(s) stream URL is required');
  const canonical = canonicalUrl(url);
  const existing = Array.from(state.items.values()).find(
    (x) => canonicalUrl(x.url) === canonical && x.status !== 'error' && x.status !== 'cancelled' && x.status !== 'completed' && x.status !== 'done'
  );
  if (existing) return publicItem(existing);

  probeInternetInterfaces(false).catch(() => {});

  const explicitKind = String((opts && opts.kind) || '').toLowerCase();
  const normHeaders = normalizeHeaderBag((opts && opts.ref) || '', opts && opts.headers);
  let inspected = await inspectStream(url, normHeaders.Referer || '', explicitKind === 'mp4' ? 'video/mp4' : (explicitKind === 'hls' ? 'application/vnd.apple.mpegurl' : ''), normHeaders);
  let targetUrl = inspected.url || url;
  if ((inspected.throttled || inspected.status === 429 || inspected.status === 403) && opts && opts.meta && externalResolver) {
    const tmp = { url: targetUrl, ref: normHeaders.Referer || '', headers: normHeaders, meta: opts.meta, kind: explicitKind };
    const refreshed = await maybeReResolve(tmp);
    if (refreshed) {
      targetUrl = tmp.url;
      const mergedHdr = normalizeHeaderBag(tmp.ref || normHeaders.Referer || '', tmp.headers || normHeaders);
      inspected = await inspectStream(targetUrl, mergedHdr.Referer || '', explicitKind, mergedHdr);
      targetUrl = inspected.url || targetUrl;
    }
  }
  const resolvedKind = inspected.kind !== 'file' ? inspected.kind : (explicitKind && explicitKind !== 'file' ? explicitKind : guessKind(targetUrl, ''));
  if (resolvedKind === 'dash') throw new Error('DASH downloads are not supported yet - play it in SuperBox instead');

  const safeOptSize = Number(opts && opts.size) || 0;
  const initTotal = resolvedKind === 'hls' ? 0 : (inspected.total > 0 ? inspected.total : (safeOptSize >= 65536 ? safeOptSize : 0));

  const id = uid();
  const it = {
    id,
    title: safeName((opts && opts.title) || 'SuperBox download'),
    url: targetUrl,
    kind: resolvedKind === 'hls' ? 'hls' : (resolvedKind === 'audio' ? 'audio' : 'mp4'),
    type: inspected.type || '',
    ranges: !!inspected.ranges,
    status: 'queued',
    total: initTotal,
    received: 0,
    speed: 0,
    eta: 0,
    poster: String((opts && opts.poster) || '').slice(0, 500),
    localPoster: '',
    quality: String((opts && opts.quality) || 'Auto').slice(0, 32),
    qualities: Array.isArray(opts && opts.qualities) ? opts.qualities.slice(0, 8) : [],
    season: opts && opts.season !== undefined ? Number(opts.season) : undefined,
    episode: opts && opts.episode !== undefined ? Number(opts.episode) : undefined,
    seriesTitle: opts && opts.seriesTitle ? safeName(opts.seriesTitle) : undefined,
    meta: (opts && opts.meta && typeof opts.meta === 'object') ? opts.meta : undefined,
    adult: !!(opts && opts.adult),
    maxConnections: opts && opts.maxConnections ? clamp(Number(opts.maxConnections), 1, 12) : undefined,
    page: String((opts && opts.page) || ''),
    ref: String(normHeaders.Referer || (opts && opts.ref) || ''),
    headers: Object.keys(normHeaders).length ? normHeaders : undefined,
    activeWorkers: 0,
    maxWorkers: 0,
    createdAt: now(),
    updatedAt: now(),
    error: ''
  };
  state.items.set(id, it);
  persist(true);
  saveMeta(it);
  bus.emit('change', publicItem(it));
  pumpQueue();
  return publicItem(it);
}

function readingExtFromUrlOrCt(u, ct) {
  const sct = String(ct || '').toLowerCase();
  if (sct.includes('webp')) return '.webp';
  if (sct.includes('png')) return '.png';
  if (sct.includes('gif')) return '.gif';
  if (sct.includes('jpeg') || sct.includes('jpg')) return '.jpg';
  const m = String(u || '').split(/[?#]/)[0].match(/\.(jpg|jpeg|png|webp|gif)$/i);
  if (m) return '.' + (m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase());
  return '.jpg';
}

async function startReading(opts) {
  hydrate();
  const o = opts || {};
  const pages = Array.isArray(o.pages) ? o.pages.map((p) => String(p || '').trim()).filter((p) => /^https?:\/\//i.test(p)) : [];
  if (!pages.length) throw new Error('Reading download requires at least one page image URL');
  const seriesId = String(o.readingSeriesId || o.seriesId || '').slice(0, 120);
  const chapterId = String(o.chapterId || o.url || '').slice(0, 300);
  const adultFlag = !!o.adult;
  const existing = Array.from(state.items.values()).find(
    (x) => x.kind === 'reading' &&
      String(x.readingSeriesId || '') === seriesId &&
      String(x.chapterId || '') === chapterId &&
      !!x.adult === adultFlag &&
      x.status !== 'error' && x.status !== 'cancelled'
  );
  if (existing) return publicItem(existing);

  const normHeaders = normalizeHeaderBag(o.ref || '', o.headers);
  const id = uid();
  const seriesName = safeName(o.seriesTitle || o.title || 'Reading');
  const chapName = safeName(o.chapterTitle || (o.episode ? ('Chapter ' + o.episode) : 'Chapter'));
  const it = {
    id,
    title: safeName(o.title || (seriesName + ' · ' + chapName)),
    seriesTitle: seriesName,
    chapterTitle: chapName,
    source: String(o.source || 'reading').slice(0, 32),
    readingSeriesId: seriesId,
    chapterId: chapterId,
    url: chapterId || pages[0],
    kind: 'reading',
    status: 'queued',
    total: 0,
    received: 0,
    speed: 0,
    eta: 0,
    segments: pages.length,
    segmentsDone: 0,
    pages: pages,
    pagesCount: pages.length,
    poster: String(o.cover || o.poster || '').slice(0, 500),
    localPoster: '',
    quality: pages.length + ' pages',
    season: o.season != null ? Number(o.season) : 1,
    episode: o.episode != null ? Number(o.episode) : undefined,
    adult: adultFlag,
    ref: String(normHeaders.Referer || o.ref || ''),
    headers: Object.keys(normHeaders).length ? normHeaders : undefined,
    activeWorkers: 0,
    maxWorkers: 4,
    createdAt: now(),
    updatedAt: now(),
    error: ''
  };
  state.items.set(id, it);
  const dir = itemDir(id);
  ensureDir(dir);
  saveMeta(it);
  persist(true);
  bus.emit('change', publicItem(it));
  pumpQueue();
  return publicItem(it);
}

async function startBook(opts) {
  hydrate();
  const o = opts || {};
  const bookUrl = String(o.url || o.bookUrl || '').trim();
  if (!/^https?:\/\//i.test(bookUrl)) throw new Error('Book download requires a valid http(s) URL');
  const adultFlag = !!o.adult;
  const rawFmt = String(o.format || 'PDF').toLowerCase();
  const fmt = rawFmt === 'epub' ? 'epub' : (rawFmt === 'html' ? 'html' : 'pdf');
  const existing = Array.from(state.items.values()).find(
    (x) => x.kind === 'book' &&
      String(x.url || '') === bookUrl &&
      String(x.format || 'pdf') === fmt &&
      !!x.adult === adultFlag &&
      x.status !== 'error' && x.status !== 'cancelled'
  );
  if (existing) return publicItem(existing);

  const id = uid();
  const cleanTitle = safeName(o.title || 'Book');
  const it = {
    id,
    title: cleanTitle,
    author: o.author ? safeName(o.author) : '',
    source: String(o.source || 'oceanofpdf').slice(0, 32),
    url: bookUrl,
    kind: 'book',
    format: fmt,
    type: fmt === 'epub' ? 'application/epub+zip' : 'application/pdf',
    status: 'queued',
    total: 0,
    received: 0,
    speed: 0,
    eta: 0,
    poster: String(o.cover || o.poster || '').slice(0, 500),
    localPoster: '',
    quality: fmt.toUpperCase() + (o.source ? (' · ' + String(o.source)) : ''),
    adult: adultFlag,
    ref: String(o.ref || o.referer || bookUrl),
    activeWorkers: 0,
    maxWorkers: 1,
    createdAt: now(),
    updatedAt: now(),
    error: ''
  };
  state.items.set(id, it);
  const dir = itemDir(id);
  ensureDir(dir);
  saveMeta(it);
  persist(true);
  bus.emit('change', publicItem(it));
  pumpQueue();
  return publicItem(it);
}

async function downloadBook(it, gen) {
  const books = require('./books');
  if (it._paused || it._gen !== gen) throw Object.assign(new Error('Paused'), { code: 'PAUSED' });
  const got = await books.resolveAndFetchBook({
    source: it.source,
    url: it.url,
    format: it.format,
    title: it.title,
    adult: !!it.adult,
    allowFallback: true
  });
  if (it._paused || it._gen !== gen) throw Object.assign(new Error('Paused'), { code: 'PAUSED' });
  it.format = got.format || it.format || 'pdf';
  it.type = got.mime || (it.format === 'epub' ? 'application/epub+zip' : it.format === 'html' ? 'text/html; charset=utf-8' : 'application/pdf');
  it.quality = it.format.toUpperCase() + (it.source ? (' · ' + it.source) : '');
  const dir = itemDir(it.id);
  ensureDir(dir);
  const outPath = path.join(dir, 'media' + extFor(it));
  writeAtomic(outPath, got.buf);
  if (got.format === 'html' && Array.isArray(got.chapters)) {
    writeAtomic(path.join(dir, 'chapters.json'), JSON.stringify(got.chapters));
  }
  it.total = got.buf.length;
  it.received = got.buf.length;
}

async function startTorrentDownload(opts) {
  hydrate();
  const o = opts || {};
  const magnet = String(o.magnet || o.torrentUrl || o.url || '').trim();
  if (!magnet) throw new Error('A magnet URI or torrent link is required');
  let infohash = String(o.infohash || '').toLowerCase();
  if (!infohash) {
    const m = magnet.match(/btih:([a-f0-9]{40})/i);
    if (m) infohash = m[1].toLowerCase();
  }
  const adultFlag = !!o.adult;
  const existing = Array.from(state.items.values()).find(
    (x) => x.kind === 'torrent' &&
      ((infohash && x.infohash === infohash) || x.magnet === magnet) &&
      Number(x.season || 0) === Number(o.season || 0) &&
      Number(x.episode || 0) === Number(o.episode || 0) &&
      x.status !== 'error' && x.status !== 'cancelled'
  );
  if (existing) return publicItem(existing);

  const id = uid();
  const it = {
    id,
    title: safeName(o.title || 'Torrent Download'),
    seriesTitle: o.seriesTitle ? safeName(o.seriesTitle) : undefined,
    season: o.season != null ? Number(o.season) : undefined,
    episode: o.episode != null ? Number(o.episode) : undefined,
    url: magnet,
    magnet: magnet,
    infohash: infohash,
    fileIdx: o.fileIdx != null ? Number(o.fileIdx) : undefined,
    fileName: o.fileName ? String(o.fileName) : '',
    kind: 'torrent',
    status: 'queued',
    total: Number(o.size || 0) || 0,
    received: 0,
    speed: 0,
    eta: 0,
    poster: String(o.poster || '').slice(0, 500),
    localPoster: '',
    quality: String(o.quality || 'Torrent').slice(0, 32),
    adult: adultFlag,
    activeWorkers: 0,
    maxWorkers: 1,
    createdAt: now(),
    updatedAt: now(),
    error: ''
  };
  state.items.set(id, it);
  persist(true);
  saveMeta(it);
  bus.emit('change', publicItem(it));
  pumpQueue();
  return publicItem(it);
}

async function downloadReading(it, gen) {
  const dir = itemDir(it.id);
  ensureDir(dir);
  const pages = Array.isArray(it.pages) ? it.pages : [];
  if (!pages.length) throw new Error('No reading pages to download');

  const localNames = new Array(pages.length).fill('');
  let cursor = 0;
  let completed = 0;
  let bytesSoFar = 0;
  const startedAt = now();
  it._ctls = new Set();

  const fetchOnePage = async (idx) => {
    const target = pages[idx];
    for (let attempt = 0; attempt < 3; attempt++) {
      if (it._gen !== gen || it._paused) throw Object.assign(new Error('Paused'), { code: 'PAUSED' });
      const ctl = new AbortController();
      it._ctls.add(ctl);
      const tmo = setTimeout(() => { try { ctl.abort(); } catch (e) {} }, 25000);
      try {
        const res = await req(target, {
          referer: it.ref || '',
          headers: it.headers || undefined,
          signal: ctl.signal
        }, { kind: 'warp' });
        if (!res || !res.ok) throw new Error('HTTP ' + (res ? res.status : 'err'));
        const buf = Buffer.from(await res.arrayBuffer());
        if (!buf.length) throw new Error('Empty image');
        const ext = readingExtFromUrlOrCt(target, res.headers && res.headers.get && res.headers.get('content-type'));
        const fname = 'p' + String(idx + 1).padStart(4, '0') + ext;
        await fsp.writeFile(path.join(dir, fname), buf);
        localNames[idx] = fname;
        bytesSoFar += buf.length;
        return;
      } catch (err) {
        if (attempt >= 2 || it._paused || it._gen !== gen) return;
        await sleepInterruptible(600 * (attempt + 1), it, gen);
      } finally {
        clearTimeout(tmo);
        it._ctls.delete(ctl);
      }
    }
  };

  const worker = async () => {
    while (true) {
      if (it._gen !== gen || it._paused) return;
      const idx = cursor++;
      if (idx >= pages.length) return;
      await fetchOnePage(idx);
      completed++;
      const dtSec = Math.max(0.25, (now() - startedAt) / 1000);
      const spd = Math.round(bytesSoFar / dtSec);
      const estTotal = completed > 0 ? Math.max(bytesSoFar, Math.round((bytesSoFar / completed) * pages.length)) : 0;
      const eta = spd > 0 && estTotal > bytesSoFar ? Math.round((estTotal - bytesSoFar) / spd) : 0;
      update(it, {
        segments: pages.length,
        segmentsDone: completed,
        received: bytesSoFar,
        total: estTotal,
        speed: spd,
        eta: eta,
        activeWorkers: Math.min(4, Math.max(1, pages.length - completed))
      }, false);
    }
  };

  const pool = [];
  const conc = clamp(pages.length, 1, 4);
  for (let i = 0; i < conc; i++) pool.push(worker());
  await Promise.all(pool);
  if (it._gen !== gen || it._paused) throw Object.assign(new Error('Paused'), { code: 'PAUSED' });

  const okPages = localNames.filter(Boolean);
  if (!okPages.length) throw new Error('All reading pages failed to download');

  const manifest = {
    kind: 'reading',
    id: it.id,
    adult: !!it.adult,
    source: it.source || 'reading',
    readingSeriesId: it.readingSeriesId || '',
    chapterId: it.chapterId || '',
    title: it.title,
    seriesTitle: it.seriesTitle || it.title,
    chapterTitle: it.chapterTitle || '',
    cover: it.poster || it.localPoster || '',
    pages: okPages
  };
  await fsp.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  it.received = bytesSoFar;
  it.total = bytesSoFar;
  it.segments = okPages.length;
  it.segmentsDone = okPages.length;
  it.pagesCount = okPages.length;
}

async function downloadTorrent(it, gen) {
  const dir = itemDir(it.id);
  ensureDir(dir);
  // Check Debrid instant HTTP link first if configured
  try {
    const { resolveWithDebrid } = require('./torrent/debrid');
    const dRes = await resolveWithDebrid(it.magnet || it.url, it.infohash);
    if (dRes && dRes.ok && dRes.url) {
      it.url = dRes.url;
      if (dRes.fileName) it.fileName = dRes.fileName;
      const p = await inspectStream(it.url, '', '', undefined);
      it.total = p.total || Number(dRes.size || 0) || it.total;
      it.type = p.type || '';
      it.ranges = p.ranges;
      await downloadMp4(it, gen);
      return;
    }
  } catch (e) {}

  const { getClient, selectTargetFile } = require('./torrent/engine');
  const client = await getClient();
  const wtDir = path.join(dir, 'wt');
  ensureDir(wtDir);

  await new Promise((resolve, reject) => {
    let torrent = null;
    let settled = false;
    let pollTimer = 0;

    const cleanup = (destroyStore) => {
      if (pollTimer) { clearInterval(pollTimer); pollTimer = 0; }
      if (torrent) {
        const refT = torrent;
        torrent = null;
        try { refT.destroy({ destroyStore: !!destroyStore }, () => {}); } catch (e) {}
      }
    };
    it._ctls = new Set([{ abort: () => {
      if (!settled) {
        settled = true;
        cleanup(it.status === 'cancelled');
        reject(Object.assign(new Error('Paused'), { code: 'PAUSED' }));
      }
    } }]);

    try {
      torrent = client.add(it.magnet || it.url, { path: wtDir });
    } catch (err) {
      settled = true;
      return reject(err);
    }

    torrent.once('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup(false);
      reject(err || new Error('Torrent download failed'));
    });

    const onReady = () => {
      if (settled || !torrent) return;
      if (it._gen !== gen || it._paused) {
        settled = true;
        cleanup(false);
        return reject(Object.assign(new Error('Paused'), { code: 'PAUSED' }));
      }
      const target = selectTargetFile(torrent.files, { season: it.season, episode: it.episode, fileIdx: it.fileIdx });
      if (!target) {
        settled = true;
        cleanup(true);
        return reject(new Error('No video file in torrent'));
      }
      try { torrent.deselect(0, torrent.pieces.length - 1, false); } catch (e) {}
      try { target.select(); } catch (e) {}

      it.fileName = target.name || it.fileName || 'video.mp4';
      it.total = target.length || torrent.length || it.total;
      const ext = extFor(it);
      const outPath = path.join(dir, 'media' + ext);

      pollTimer = setInterval(async () => {
        if (settled || !torrent) return;
        if (it._gen !== gen || it._paused) {
          settled = true;
          cleanup(it.status === 'cancelled');
          return reject(Object.assign(new Error('Paused'), { code: 'PAUSED' }));
        }
        const dlBytes = Math.min(target.length || 0, target.downloaded || 0);
        const spd = Math.round(torrent.downloadSpeed || 0);
        const rem = Math.max(0, (target.length || 0) - dlBytes);
        const eta = spd > 0 ? Math.round(rem / spd) : 0;
        update(it, {
          received: dlBytes,
          total: target.length || it.total,
          speed: spd,
          eta: eta,
          activeWorkers: Math.max(1, torrent.numPeers || 0)
        }, false);

        if (target.done || (target.length > 0 && target.progress >= 1)) {
          settled = true;
          clearInterval(pollTimer);
          pollTimer = 0;
          try {
            const rs = target.createReadStream();
            const ws = fs.createWriteStream(outPath);
            await new Promise((resPipe, rejPipe) => {
              rs.on('error', rejPipe);
              ws.on('error', rejPipe);
              ws.on('finish', resPipe);
              rs.pipe(ws);
            });
            it.received = fs.statSync(outPath).size;
            it.total = it.received;
            cleanup(true);
            try { fs.rmSync(wtDir, { recursive: true, force: true }); } catch (e) {}
            resolve();
          } catch (copyErr) {
            cleanup(false);
            reject(copyErr);
          }
        }
      }, 600);
    };

    if (torrent.ready) onReady();
    else torrent.once('ready', onReady);
  });
}

async function run(it) {
  activeDownloads.add(it.id);
  const gen = (it._gen = (it._gen || 0) + 1);
  try {
    await probeInternetInterfaces(false).catch(() => {});
    update(it, { status: 'downloading', error: '' }, true);
    cachePoster(it).catch(() => {});
    if (it.kind === 'reading') {
      await downloadReading(it, gen);
    } else if (it.kind === 'book') {
      await downloadBook(it, gen);
    } else if (it.kind === 'torrent') {
      await downloadTorrent(it, gen);
    } else if (it.kind === 'hls') {
      await downloadHls(it, gen);
    } else {
      if (!it.total) {
        const p = await inspectStream(it.url, it.ref, it.type, it.headers);
        if (p.kind === 'hls') {
          it.kind = 'hls';
          await downloadHls(it, gen);
        } else {
          it.total = p.total;
          it.type = p.type || it.type;
          it.ranges = p.ranges;
          await downloadMp4(it, gen);
        }
      } else {
        await downloadMp4(it, gen);
      }
    }
    if (it._gen !== gen) return;
    await cachePoster(it).catch(() => {});
    if (!it.total && it.received > 0) it.total = it.received;
    update(it, { status: 'completed', speed: 0, eta: 0, activeWorkers: 0, percent: 100 }, true);
    saveMeta(it);
    bus.emit('done', publicItem(it));
  } catch (e) {
    if (it._gen !== gen) return;
    if (it._paused || (e && e.code === 'PAUSED')) {
      update(it, { status: 'paused', speed: 0, eta: 0, activeWorkers: 0 }, true);
      saveMeta(it);
      return;
    }
    update(it, {
      status: 'error',
      speed: 0,
      eta: 0,
      activeWorkers: 0,
      error: String((e && e.message) || e).slice(0, 300)
    }, true);
    saveMeta(it);
  } finally {
    activeDownloads.delete(it.id);
    pumpQueue();
  }
}

function pause(id) {
  const it = get(id);
  if (!it) return null;
  if (it.status !== 'downloading' && it.status !== 'queued') return publicItem(it);
  it._paused = true;
  it.activeWorkers = 0;
  activeDownloads.delete(it.id);
  try { if (it._ctls) for (const c of it._ctls) c.abort(); } catch (e) {}
  update(it, { status: 'paused', speed: 0, eta: 0, activeWorkers: 0 }, true);
  saveMeta(it);
  pumpQueue();
  return publicItem(it);
}
function resume(id) {
  const it = get(id);
  if (!it) return null;
  if (it.status === 'completed' || it.status === 'done') return publicItem(it);
  if (it.status === 'downloading') return publicItem(it);
  it._paused = false;
  it._reResolvedOnce = false;
  update(it, { status: 'queued', error: '' }, true);
  pumpQueue();
  return publicItem(it);
}
function pauseAll() {
  hydrate();
  const out = [];
  for (const it of state.items.values()) {
    if (it.status === 'downloading' || it.status === 'queued') out.push(pause(it.id));
  }
  return out;
}
function resumeAll() {
  hydrate();
  const out = [];
  for (const it of state.items.values()) {
    if (it.status === 'paused' || it.status === 'error') out.push(resume(it.id));
  }
  return out;
}
function cancel(id) {
  const it = get(id);
  if (!it) return null;
  it._paused = true;
  it.activeWorkers = 0;
  activeDownloads.delete(it.id);
  try { if (it._ctls) for (const c of it._ctls) c.abort(); } catch (e) {}
  it.status = 'cancelled';
  update(it, { speed: 0, eta: 0, activeWorkers: 0 }, true);
  saveMeta(it);
  pumpQueue();
  return publicItem(it);
}
function remove(id) {
  const it = get(id);
  if (!it) return false;
  it._paused = true;
  it.activeWorkers = 0;
  activeDownloads.delete(it.id);
  try { if (it._ctls) for (const c of it._ctls) c.abort(); } catch (e) {}
  state.items.delete(String(id));
  try { fs.rmSync(itemDir(id), { recursive: true, force: true }); } catch (e) {}
  persist(true);
  bus.emit('change', null);
  pumpQueue();
  return true;
}

/* ------------------------------------------------------------------ serving */
async function serve(req, res, pathname) {
  hydrate();
  const m = String(pathname || '').match(/^\/offline\/(?:reading\/)?([a-f0-9]{16})\/(.+)$/i);
  if (!m) return false;
  const it = state.items.get(m[1]);
  if (!it) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found'); return true; }
  const rel = decodeURIComponent(m[2]).replace(/\\/g, '/');
  if (rel.indexOf('..') >= 0) { res.writeHead(403); res.end('forbidden'); return true; }
  let file = null;
  if (/^poster\.(?:jpg|jpeg|png|webp)$/i.test(rel)) {
    file = path.join(itemDir(it.id), rel);
  } else if (it.kind === 'reading') {
    if (rel === 'manifest.json' || /^p\d{4}\.(?:jpg|jpeg|png|webp|gif)$/i.test(rel)) {
      file = path.join(itemDir(it.id), rel);
    } else {
      res.writeHead(404); res.end('not found'); return true;
    }
  } else if (it.kind === 'hls') {
    if (rel === 'index.m3u8' || rel === 'playlist.m3u8') {
      const idx = path.join(itemDir(it.id), 'index.m3u8');
      file = fs.existsSync(idx) ? idx : path.join(itemDir(it.id), 'playlist.m3u8');
    } else if (rel === 'video.m3u8' || rel === 'init.mp4' || rel === 'audio/index.m3u8' || rel === 'audio/init.mp4') {
      file = path.join(itemDir(it.id), rel);
    } else {
      const sm = rel.match(/^((?:audio\/)?segments\/seg\d{5}\.(?:ts|m4s))$/);
      if (!sm) { res.writeHead(404); res.end('not found'); return true; }
      file = path.join(itemDir(it.id), sm[1]);
    }
  } else {
    if (rel !== 'media' + extFor(it)) { res.writeHead(404); res.end('not found'); return true; }
    file = path.join(itemDir(it.id), rel);
  }

  let st;
  try { st = await fsp.stat(file); } catch (e) { res.writeHead(404); res.end('not found'); return true; }
  const total = st.size;
  const type = mimeOf(file);
  const range = req.headers.range;
  if (range) {
    const rm = String(range).match(/bytes=(\d*)-(\d*)/i);
    if (rm) {
      let start = rm[1] === '' ? total - Number(rm[2] || 0) : Number(rm[1]);
      let end = rm[1] === '' ? total - 1 : (rm[2] === '' ? total - 1 : Number(rm[2]));
      start = clamp(start, 0, Math.max(0, total - 1));
      end = clamp(end, start, total - 1);
      res.writeHead(206, {
        'Content-Type': type,
        'Content-Length': end - start + 1,
        'Content-Range': 'bytes ' + start + '-' + end + '/' + total,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*'
      });
      const s = fs.createReadStream(file, { start, end });
      s.on('error', () => { try { res.destroy(); } catch (e) {} });
      s.pipe(res);
      return true;
    }
  }
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': total,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*'
  });
  const s = fs.createReadStream(file);
  s.on('error', () => { try { res.destroy(); } catch (e) {} });
  s.pipe(res);
  return true;
}

function events(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    'Connection': 'keep-alive',
    'Access-Control-Allow-Origin': '*'
  });
  res.write('retry: 2000\n\n');
  const send = (name, data) => {
    try { res.write('event: ' + name + '\ndata: ' + JSON.stringify(data) + '\n\n'); } catch (e) {}
  };
  const onChange = (it) => send('change', it);
  const onSniff = (it) => send('sniff', it);
  const onDone = (it) => send('done', it);
  bus.on('change', onChange);
  bus.on('sniff', onSniff);
  bus.on('done', onDone);
  const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (e) {} }, 15000);
  req.on('close', () => {
    clearInterval(ping);
    bus.removeListener('change', onChange);
    bus.removeListener('sniff', onSniff);
    bus.removeListener('done', onDone);
  });
  return true;
}

hydrate();

module.exports = {
  start, startReading, startBook, startTorrentDownload, pause, resume, pauseAll, resumeAll, cancel, remove, list, get, publicItem,
  sniff, sniffList, sniffClear, setActiveMedia, getActiveMedia, normalizeHeaderBag,
  inspectStream, probeStreamForPicker, isSegmentUrl,
  isVirtualOrLanName, isDisallowedIp,
  getConfig, setConfig, probeInternetInterfaces, setStreamResolver,
  serve, events, bus, ROOT, humanBytes, guessKind, extFor
};
