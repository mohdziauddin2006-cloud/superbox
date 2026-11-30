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
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp'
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
  config: { maxConnections: 10, slowMode: false },
  ifaceCache: { ts: 0, list: [], dispatchers: new Map() }
};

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
  const ct = String((item && item.type) || '').toLowerCase();
  if (ct.includes('webm')) return '.webm';
  if (ct.includes('matroska') || ct.includes('mkv')) return '.mkv';
  if (ct.includes('quicktime')) return '.mov';
  if (ct.includes('audio/mpeg')) return '.mp3';
  if (ct.includes('audio/mp4')) return '.m4a';
  const m = String((item && item.url) || '').match(/\.(mp4|m4v|webm|mov|mkv|mp3|m4a|aac|flac|opus|ogg)(?:[?#]|$)/i);
  if (m) return '.' + m[1].toLowerCase();
  return item && item.kind === 'audio' ? '.m4a' : '.mp4';
}

/* ------------------------------------------------------ network & multi-NIC */
function isVirtualOrLanName(name) {
  return /loopback|wsl|hyper-v|vethernet|docker|br-|veth|vmnet|vbox|virtual|tun|tap|wg\d|utun|tailscale|zerotier/i.test(String(name || ''));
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
      if (/^(?:127\.|169\.254\.|0\.)/.test(a.address)) continue;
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
  }
  if (!verified.length && candidates.length) verified.push(candidates[0]);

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

function buildWorkerLanes(targetUrl) {
  if (isLoopbackUrl(targetUrl)) return [{ kind: 'direct', label: 'loopback' }];
  const out = [];
  try {
    const vpn = require('./vpn');
    if (vpn && vpn.enabled) out.push({ kind: 'shield', label: 'shield' });
  } catch (e) {}
  const nics = state.ifaceCache.list || [];
  if (nics.length > 1) {
    for (const nic of nics) out.push({ kind: 'nic', address: nic.address, label: nic.name + ' (' + nic.address + ')' });
  } else {
    out.push({ kind: 'direct', label: (nics[0] && nics[0].name) || 'direct' });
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

async function req(url, opts, lane) {
  const f = dispatcherFor(lane, url);
  const init = Object.assign({
    headers: {
      'User-Agent': UA,
      'Accept': '*/*',
      'Accept-Language': 'en-US,en;q=0.9',
      'Accept-Encoding': 'identity'
    },
    redirect: 'follow'
  }, opts || {});
  init.headers = Object.assign({}, init.headers, (opts && opts.headers) || {});
  if (opts && opts.referer) init.headers.Referer = opts.referer;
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

async function inspectStream(url, ref, knownType) {
  const lanesTry = buildWorkerLanes(url);
  let total = 0, type = String(knownType || ''), ranges = false, finalUrl = url, headText = '', status = 0;
  for (let i = 0; i < lanesTry.length; i++) {
    try {
      const r = await req(url, {
        method: 'GET',
        headers: { Range: 'bytes=0-511' },
        referer: ref,
        signal: AbortSignal.timeout(15000)
      }, lanesTry[i]);
      status = r.status;
      finalUrl = r.url || url;
      type = r.headers.get('content-type') || type;
      const ar = String(r.headers.get('accept-ranges') || '');
      const cr = String(r.headers.get('content-range') || '');
      const m = cr.match(/\/(\d+)$/);
      if (m) { total = Number(m[1]) || 0; ranges = true; }
      if (!total) {
        const cl = Number(r.headers.get('content-length') || 0);
        if (cl > 0) total = cl;
      }
      if (/bytes/i.test(ar) || r.status === 206 || /bytes/i.test(cr)) ranges = true;
      const buf = await readPrefix(r, 512);
      if (buf.length) {
        headText = buf.toString('utf8');
        if (!total && r.status === 200 && buf.length < 512) total = buf.length;
      }
      if (r.ok || r.status === 206) break;
    } catch (e) {}
  }
  const kind = guessKind(finalUrl, type, headText);
  return {
    url: finalUrl,
    kind,
    type,
    total,
    ranges,
    status,
    headText,
    isSegment: kind !== 'hls' && kind !== 'dash' && isSegmentUrl(finalUrl, type, total)
  };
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

  const key = canonicalUrl(raw);
  const found = state.sniff.find((x) => canonicalUrl(x.url) === key || x.url === key);
  if (found) {
    if (o.title && String(o.title).trim()) found.title = safeName(o.title);
    if (o.poster) found.poster = String(o.poster).slice(0, 500);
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
    title: safeName(o.title || 'Detected stream'),
    poster: String(o.poster || '').slice(0, 500),
    quality: String(o.quality || 'Auto').slice(0, 32),
    qualities: Array.isArray(o.qualities) ? o.qualities.slice(0, 8) : [],
    page: String(o.page || '').slice(0, 500),
    ref: String(o.ref || '').slice(0, 500),
    type,
    size,
    sizeHuman: size > 0 ? humanBytes(size) : '',
    adult: !!o.adult,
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
      state.config.maxConnections = clamp(Number(raw.maxConnections) || 10, 2, 12);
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
  if (patch.maxConnections !== undefined) state.config.maxConnections = clamp(Number(patch.maxConnections) || 10, 2, 12);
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
  if (it.total > 0) return clamp((it.received / it.total) * 100, 0, 99.9);
  return 0;
}

function publicItem(it) {
  if (!it) return null;
  const o = {};
  for (const k of ['id', 'title', 'url', 'kind', 'status', 'total', 'received', 'speed', 'eta',
    'createdAt', 'updatedAt', 'error', 'segments', 'segmentsDone', 'duration', 'size', 'live',
    'poster', 'localPoster', 'quality', 'qualities', 'variant', 'page', 'ref', 'adult',
    'activeWorkers', 'maxWorkers', 'interfaces', 'season', 'episode', 'seriesTitle']) {
    if (it[k] !== undefined) o[k] = it[k];
  }
  o.totalHuman = humanBytes(it.total || (it.status === 'completed' ? it.received : 0));
  o.receivedHuman = humanBytes(it.received);
  o.percent = Number(computePercent(it).toFixed(1));
  const done = it.status === 'completed' || it.status === 'done';
  o.status = done ? 'completed' : it.status;
  o.playUrl = done ? '/offline/' + it.id + '/' + (it.kind === 'hls' ? 'index.m3u8' : 'media' + extFor(it)) : '';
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
    const r = await req(it.poster, { referer: it.ref, signal: AbortSignal.timeout(10000) }, buildWorkerLanes(it.poster)[0]);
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

async function downloadSingleStream(it, file, gen) {
  const lanesList = buildWorkerLanes(it.url);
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
  const ws = fs.createWriteStream(file);
  try {
    const r = await req(it.url, { referer: it.ref || undefined, signal: h.signal }, lanesList[0]);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const cl = Number(r.headers.get('content-length') || 0);
    if (cl > 0 && !it.total) it.total = cl;
    it.received = 0;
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
    await new Promise((resolve, reject) => ws.end((err) => (err ? reject(err) : resolve())));
    if (!it.total || it.total < it.received) it.total = it.received;
  } finally {
    clearInterval(ticker);
    h.cleanup();
    it.activeWorkers = 0;
    try { ws.destroy(); } catch (e) {}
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

    const laneList = buildWorkerLanes(it.url);
    it.interfaces = laneList.map((l) => l.label);
    const maxWorkers = clamp(targetConcurrency(it, 4, 12), 1, Math.max(1, count));
    it.maxWorkers = maxWorkers;

    const pending = [];
    for (let i = 0; i < count; i++) if (!it.chunks[i]) pending.push(i);
    if (!pending.length) return;

    // Fetch first and last chunks only to validate range compliance cleanly?
    // Even better: prioritize index 0 first if unfinished, or let Plexo workers drain dynamically + tail race!
    const inFlight = new Map(); // idx -> Map<workerTag, { abort }>
    const commits = new Set();
    let curMaxWorkers = maxWorkers;
    let consecutiveOk = 0;

    let lastTick = now(), lastBytes = it.received || 0;
    const ticker = setInterval(() => {
      const dt = (now() - lastTick) / 1000;
      if (dt >= 0.6) {
        const speed = Math.max(0, (it.received - lastBytes) / dt);
        it.speed = speed;
        it.eta = speed > 1 ? Math.max(0, Math.round((total - it.received) / speed)) : 0;
        lastTick = now(); lastBytes = it.received;
        bus.emit('change', publicItem(it));
        persist(false);
      }
    }, 700);

    const fetchChunk = async (idx, lane, timeoutMs, raceCtl) => {
      const start = idx * chunkSize;
      const end = Math.min(total - 1, start + chunkSize - 1);
      const want = end - start + 1;
      const h = registerAbort(it, raceCtl ? raceCtl.signal : null);
      const timer = setTimeout(() => h.abort(), timeoutMs);
      try {
        const r = await req(it.url, {
          headers: { Range: 'bytes=' + start + '-' + end },
          referer: it.ref || undefined,
          signal: h.signal
        }, lane);
        if (r.status === 200 && total > want && !it._rangesBroken) {
          it._rangesBroken = true;
          throw Object.assign(new Error('SERVER_IGNORED_RANGE'), { noRange: true });
        }
        if (r.status === 429 || r.status === 503) {
          throw Object.assign(new Error('HTTP ' + r.status), { throttle: true });
        }
        if (!r.ok && r.status !== 206) throw new Error('HTTP ' + r.status);
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length < want) throw new Error('short range ' + buf.length + '/' + want);
        return buf.length === want ? buf : buf.subarray(0, want);
      } finally {
        clearTimeout(timer);
        h.cleanup();
      }
    };

    try {
      let abortedForSingle = false;
      const worker = async (wid) => {
        let backoffMs = 200;
        while (!abortedForSingle) {
          if (it._paused || it._gen !== gen) throw abortError();
          let idx = null;
          let isRace = false;

          if (pending.length > 0) {
            idx = pending.shift();
          } else {
            // Tail-Chunk Racing: when <= TAIL_RACE_THRESHOLD chunks remain in flight, race lagging ones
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
            await sleep(250);
            continue;
          }

          const raceCtl = new AbortController();
          if (!inFlight.has(idx)) inFlight.set(idx, new Map());
          inFlight.get(idx).set(wid, raceCtl);
          it.activeWorkers = countInFlight(inFlight);

          let laneIdx = (idx + wid) % laneList.length;
          let succeeded = false;
          let lastErr = null;
          for (let attempt = 0; attempt < 3; attempt++) {
            if (it._paused || it._gen !== gen || commits.has(idx)) break;
            const lane = laneList[(laneIdx + attempt) % laneList.length];
            try {
              const buf = await fetchChunk(idx, lane, 35000 + attempt * 15000, raceCtl);
              if (it._paused || it._gen !== gen) throw abortError();
              if (!commits.has(idx)) {
                commits.add(idx);
                await fd.write(buf, 0, buf.length, idx * chunkSize);
                if (it._gen !== gen) throw abortError();
                if (!it.chunks[idx]) {
                  it.chunks[idx] = true;
                  it.received += buf.length;
                }
                // Abort any twin racers on this chunk
                const racers = inFlight.get(idx);
                if (racers) {
                  for (const [otherWid, ctl] of racers.entries()) {
                    if (otherWid !== wid) { try { ctl.abort(); } catch (e) {} }
                  }
                }
                consecutiveOk++;
                if (consecutiveOk >= 4 && curMaxWorkers < maxWorkers) {
                  curMaxWorkers = Math.min(maxWorkers, curMaxWorkers + 1);
                }
                bus.emit('change', publicItem(it));
                persist(false);
              }
              succeeded = true;
              backoffMs = 200;
              break;
            } catch (e) {
              lastErr = e;
              if (it._paused || it._gen !== gen) throw abortError();
              if (commits.has(idx)) { succeeded = true; break; }
              if (e && e.noRange) {
                abortedForSingle = true;
                throw e;
              }
              if (e && e.throttle) {
                curMaxWorkers = Math.max(2, Math.floor(curMaxWorkers / 2));
                consecutiveOk = 0;
              }
              await sleep(Math.min(4000, backoffMs));
              backoffMs *= 2;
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

      const poolSize = clamp(maxWorkers, 1, count);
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
async function fetchText(it, url, lane) {
  const h = registerAbort(it);
  const timer = setTimeout(() => h.abort(), 20000);
  try {
    const r = await req(url, { referer: it.ref, signal: h.signal }, lane);
    if (!r.ok) throw new Error('playlist HTTP ' + r.status);
    return await r.text();
  } finally {
    clearTimeout(timer);
    h.cleanup();
  }
}
async function fetchBuf(it, url, lane, timeoutMs, raceCtl) {
  const h = registerAbort(it, raceCtl ? raceCtl.signal : null);
  const timer = setTimeout(() => h.abort(), timeoutMs || 35000);
  try {
    const r = await req(url, { referer: it.ref, signal: h.signal }, lane);
    if (r.status === 429 || r.status === 503) throw Object.assign(new Error('HTTP ' + r.status), { throttle: true });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return Buffer.from(await r.arrayBuffer());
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

function parseMediaPlaylist(body, base) {
  const lines = String(body || '').split(/\r?\n/);
  const segs = [];
  const durs = [];
  let key = null;
  let map = null;
  let seq = 0;
  let duration = 0;
  let endList = false;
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
      map = { uri: a.URI ? resolveUrl(base, a.URI) : '', byterange: a.BYTERANGE || '' };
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
    segs.push({ url: resolveUrl(base, line), key: key ? Object.assign({}, key) : null, seq: seq++ });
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
  let body = await fetchText(it, playlistUrl, laneList[0]);
  body = body.replace(/^\uFEFF/, '');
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
      body = (await fetchText(it, playlistUrl, laneList[0])).replace(/^\uFEFF/, '');
    }
  }

  const parsed = parseMediaPlaylist(body, playlistUrl);
  if (!parsed.segs.length) throw new Error('The playlist has no segments');

  let audioParsed = null;
  if (audioPlaylistUrl) {
    try {
      const aBody = (await fetchText(it, audioPlaylistUrl, laneList[0])).replace(/^\uFEFF/, '');
      const ap = parseMediaPlaylist(aBody, audioPlaylistUrl);
      if (ap.segs.length) audioParsed = ap;
    } catch (e) {}
  }

  // Unified job list: video segments first, then optional audio segments cleanly mapped
  const jobs = [];
  const videoSegExt = parsed.map ? '.m4s' : '.ts';
  const segFile = (prefix, idx, ext) => path.join(prefix, 'seg' + String(idx).padStart(5, '0') + ext);

  parsed.segs.forEach((s, i) => {
    jobs.push({
      jobIdx: i,
      segIdx: i,
      url: s.url,
      key: s.key,
      seq: s.seq,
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
        outPath: path.join(audioSegDir, 'seg' + String(i).padStart(5, '0') + audioSegExt)
      });
    });
  }

  const totalJobs = jobs.length;
  it.duration = parsed.duration;
  it.segments = totalJobs;
  if (!Array.isArray(it.doneSegs) || it.doneSegs.length !== totalJobs) {
    it.doneSegs = new Array(totalJobs).fill(false);
    it.segmentsDone = 0;
    it.received = 0;
  } else {
    let doneCount = 0;
    for (let i = 0; i < totalJobs; i++) {
      if (it.doneSegs[i] && fs.existsSync(jobs[i].outPath)) doneCount++;
      else it.doneSegs[i] = false;
    }
    it.segmentsDone = doneCount;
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
      const buf = await fetchBuf(it, parsed.map.uri, laneList[0], 20000);
      await fsp.writeFile(initFile, buf);
      it.received += buf.length;
    }
  }
  if (audioParsed && audioParsed.map && audioParsed.map.uri) {
    const aInitFile = path.join(dir, 'audio', 'init.mp4');
    if (!fs.existsSync(aInitFile)) {
      const buf = await fetchBuf(it, audioParsed.map.uri, laneList[0], 20000);
      await fsp.writeFile(aInitFile, buf);
      it.received += buf.length;
    }
  }

  const pending = [];
  for (let i = 0; i < totalJobs; i++) if (!it.doneSegs[i]) pending.push(jobs[i]);

  if (pending.length > 0) {
    const maxWorkers = clamp(targetConcurrency(it, 6, 12), 1, totalJobs);
    it.maxWorkers = maxWorkers;
    const inFlight = new Map();
    const commits = new Set();
    let curMaxWorkers = maxWorkers;
    let consecutiveOk = 0;

    let lastTick = now(), lastBytes = it.received || 0;
    const ticker = setInterval(() => {
      const dt = (now() - lastTick) / 1000;
      if (dt >= 0.6) {
        const speed = Math.max(0, (it.received - lastBytes) / dt);
        it.speed = speed;
        const remaining = Math.max(0, totalJobs - (it.segmentsDone || 0));
        const avgSeg = (it.received || 0) / Math.max(1, it.segmentsDone || 1);
        it.eta = speed > 1 ? Math.max(0, Math.round((remaining * avgSeg) / speed)) : 0;
        lastTick = now(); lastBytes = it.received;
        bus.emit('change', publicItem(it));
        persist(false);
      }
    }, 700);

    const worker = async (wid) => {
      let backoffMs = 200;
      while (true) {
        if (it._paused || it._gen !== gen) throw abortError();
        let job = null;
        let isRace = false;

        if (pending.length > 0) {
          job = pending.shift();
        } else {
          // Tail-Segment Racing for slow stragglers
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
          await sleep(250);
          continue;
        }

        const jIdx = job.jobIdx;
        const raceCtl = new AbortController();
        if (!inFlight.has(jIdx)) inFlight.set(jIdx, { job, racers: new Map() });
        inFlight.get(jIdx).racers.set(wid, raceCtl);
        it.activeWorkers = Array.from(inFlight.values()).reduce((s, v) => s + v.racers.size, 0);

        let succeeded = false;
        let lastErr = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          if (it._paused || it._gen !== gen || commits.has(jIdx)) break;
          const lane = laneList[(jIdx + wid + attempt) % laneList.length];
          try {
            if (job.key) await keyFor(job.key);
            let buf = await fetchBuf(it, job.url, lane, 35000 + attempt * 15000, raceCtl);
            buf = decrypt(buf, job.key, job.seq);
            if (it._paused || it._gen !== gen) throw abortError();
            if (!commits.has(jIdx)) {
              commits.add(jIdx);
              await fsp.writeFile(job.outPath, buf);
              if (it._gen !== gen) throw abortError();
              if (!it.doneSegs[jIdx]) {
                it.doneSegs[jIdx] = true;
                it.segmentsDone = (it.segmentsDone || 0) + 1;
                it.received += buf.length;
              }
              const rec = inFlight.get(jIdx);
              if (rec) {
                for (const [otherWid, ctl] of rec.racers.entries()) {
                  if (otherWid !== wid) { try { ctl.abort(); } catch (e) {} }
                }
              }
              consecutiveOk++;
              if (consecutiveOk >= 4 && curMaxWorkers < maxWorkers) {
                curMaxWorkers = Math.min(maxWorkers, curMaxWorkers + 1);
              }
              bus.emit('change', publicItem(it));
              persist(false);
            }
            succeeded = true;
            backoffMs = 200;
            break;
          } catch (e) {
            lastErr = e;
            if (it._paused || it._gen !== gen) throw abortError();
            if (commits.has(jIdx)) { succeeded = true; break; }
            if (e && e.throttle) {
              curMaxWorkers = Math.max(2, Math.floor(curMaxWorkers / 2));
              consecutiveOk = 0;
            }
            await sleep(Math.min(4000, backoffMs));
            backoffMs *= 2;
          }
        }

        const rec = inFlight.get(jIdx);
        if (rec) {
          rec.racers.delete(wid);
          if (!rec.racers.size) inFlight.delete(jIdx);
        }
        it.activeWorkers = Array.from(inFlight.values()).reduce((s, v) => s + v.racers.size, 0);

        if (!succeeded && !commits.has(jIdx) && !(it._paused || it._gen !== gen)) {
          if (isRace) continue;
          throw lastErr || new Error('Segment ' + jIdx + ' failed');
        }
      }
    };

    try {
      const poolSize = clamp(maxWorkers, 1, totalJobs);
      const pool = [];
      for (let w = 0; w < poolSize; w++) pool.push(worker(w));
      await Promise.all(pool);
    } finally {
      clearInterval(ticker);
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

  // Trigger non-blocking NIC probe in background / quick refresh
  probeInternetInterfaces(false).catch(() => {});

  // Smart content & header inspection BEFORE queueing MP4 vs HLS
  const explicitKind = String((opts && opts.kind) || '').toLowerCase();
  const inspected = await inspectStream(url, (opts && opts.ref) || '', explicitKind === 'mp4' ? 'video/mp4' : (explicitKind === 'hls' ? 'application/vnd.apple.mpegurl' : ''));
  const resolvedKind = inspected.kind !== 'file' ? inspected.kind : (explicitKind && explicitKind !== 'file' ? explicitKind : guessKind(url, ''));
  if (resolvedKind === 'dash') throw new Error('DASH downloads are not supported yet - play it in SuperBox instead');

  const id = uid();
  const it = {
    id,
    title: safeName((opts && opts.title) || 'SuperBox download'),
    url: inspected.url || url,
    kind: resolvedKind === 'hls' ? 'hls' : (resolvedKind === 'audio' ? 'audio' : 'mp4'),
    type: inspected.type || '',
    ranges: !!inspected.ranges,
    status: 'queued',
    total: inspected.kind === 'hls' ? 0 : (Number(inspected.total || (opts && opts.size) || 0) || 0),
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
    adult: !!(opts && opts.adult),
    maxConnections: opts && opts.maxConnections ? clamp(Number(opts.maxConnections), 2, 12) : undefined,
    page: String((opts && opts.page) || ''),
    ref: String((opts && opts.ref) || ''),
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
  run(it).catch(() => {});
  return publicItem(it);
}

async function run(it) {
  const gen = (it._gen = (it._gen || 0) + 1);
  try {
    await probeInternetInterfaces(false).catch(() => {});
    update(it, { status: 'downloading', error: '' }, true);
    cachePoster(it).catch(() => {});
    if (it.kind === 'hls') {
      await downloadHls(it, gen);
    } else {
      if (!it.total) {
        const p = await inspectStream(it.url, it.ref, it.type);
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
  }
}

function pause(id) {
  const it = get(id);
  if (!it) return null;
  if (it.status !== 'downloading' && it.status !== 'queued') return publicItem(it);
  it._paused = true;
  it.activeWorkers = 0;
  try { if (it._ctls) for (const c of it._ctls) c.abort(); } catch (e) {}
  update(it, { status: 'paused', speed: 0, eta: 0, activeWorkers: 0 }, true);
  saveMeta(it);
  return publicItem(it);
}
function resume(id) {
  const it = get(id);
  if (!it) return null;
  if (it.status === 'completed' || it.status === 'done') return publicItem(it);
  if (it.status === 'downloading') return publicItem(it);
  it._paused = false;
  update(it, { status: 'queued', error: '' }, true);
  run(it).catch(() => {});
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
  try { if (it._ctls) for (const c of it._ctls) c.abort(); } catch (e) {}
  it.status = 'cancelled';
  update(it, { speed: 0, eta: 0, activeWorkers: 0 }, true);
  saveMeta(it);
  return publicItem(it);
}
function remove(id) {
  const it = get(id);
  if (!it) return false;
  it._paused = true;
  it.activeWorkers = 0;
  try { if (it._ctls) for (const c of it._ctls) c.abort(); } catch (e) {}
  state.items.delete(String(id));
  try { fs.rmSync(itemDir(id), { recursive: true, force: true }); } catch (e) {}
  persist(true);
  bus.emit('change', null);
  return true;
}

/* ------------------------------------------------------------------ serving */
async function serve(req, res, pathname) {
  hydrate();
  const m = String(pathname || '').match(/^\/offline\/([a-f0-9]{16})\/(.+)$/i);
  if (!m) return false;
  const it = state.items.get(m[1]);
  if (!it) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found'); return true; }
  const rel = decodeURIComponent(m[2]).replace(/\\/g, '/');
  if (rel.indexOf('..') >= 0) { res.writeHead(403); res.end('forbidden'); return true; }
  let file = null;
  if (/^poster\.(?:jpg|jpeg|png|webp)$/i.test(rel)) {
    file = path.join(itemDir(it.id), rel);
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
  start, pause, resume, pauseAll, resumeAll, cancel, remove, list, get, publicItem,
  sniff, sniffList, sniffClear, inspectStream, isSegmentUrl,
  getConfig, setConfig, probeInternetInterfaces,
  serve, events, bus, ROOT, humanBytes, guessKind
};
