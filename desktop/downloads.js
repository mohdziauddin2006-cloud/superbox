/* downloads.js - SuperBox offline engine (desktop).
 *
 * One manager for both stream sniffing and downloads:
 *   * MP4 / direct files: probe once, then fetch fixed-size byte ranges over
 *     several sockets. The TAIL chunk is raced across the Shield and the
 *     direct host connection first (that is where a non-faststart MP4 keeps
 *     its moov atom), then every other chunk is pulled in parallel. Completed
 *     ranges are recorded in meta.json, so pause/resume survives a restart.
 *   * HLS: master -> best variant -> media playlist. Every segment (and every
 *     AES-128 key) is downloaded in parallel, decrypted when needed, and the
 *     playlist is rewritten to local segment paths. The result plays from
 *     /offline/<id>/playlist.m3u8 with byte-range support and no network.
 *   * Sniffer: a bounded ring of media URLs observed by the proxy, the
 *     Electron session and the page bridge. Soul-style: the moment a stream
 *     is opened anywhere it becomes a downloadable row.
 *
 * Nothing here touches the renderer. srv2.js exposes the REST surface and
 * main.js mirrors observed media into the same ring.
 */
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { URL } = require('url');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const CHUNK = 4 * 1024 * 1024;
const PARALLEL = 6;
const SEG_PARALLEL = 5;

function dataRoot() {
  if (process.env.SB_DL_DIR) return process.env.SB_DL_DIR;
  try {
    const { app } = require('electron');
    if (app && app.getPath) return path.join(app.getPath('userData'), 'downloads');
  } catch (e) {}
  return path.join(process.env.APPDATA || path.join(os.homedir(), '.config'), 'SuperBox', 'downloads');
}
const ROOT = dataRoot();
const INDEX = path.join(ROOT, 'index.json');

const state = {
  items: new Map(),
  sniff: [],
  loaded: false
};
const bus = new EventEmitter();
bus.setMaxListeners(64);

/* ------------------------------------------------------------------ utils */
function uid() { return crypto.randomBytes(8).toString('hex'); }
function now() { return Date.now(); }
function clamp(n, a, b) { return Math.max(a, Math.min(b, n)); }
function safeName(s) {
  return String(s || 'SuperBox download').replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 90) || 'SuperBox download';
}
function humanBytes(n) {
  n = Number(n) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
  return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}
function guessKind(url, type) {
  const u = String(url || '');
  const t = String(type || '').toLowerCase();
  if (/\.m3u8(?:[?#]|$)/i.test(u) || /mpegurl/.test(t)) return 'hls';
  if (/\.mpd(?:[?#]|$)/i.test(u) || /dash\+xml/.test(t)) return 'dash';
  if (/\.(?:mp4|m4v|webm|mov|mkv)(?:[?#]|$)/i.test(u) || /^video\//.test(t)) return 'mp4';
  if (/\.(?:mp3|m4a|aac|flac|opus|ogg)(?:[?#]|$)/i.test(u) || /^audio\//.test(t)) return 'audio';
  return 'file';
}
function extFor(item) {
  if (item.kind === 'hls') return '.m3u8';
  const m = String(item.url || '').match(/\.(mp4|m4v|webm|mov|mkv|mp3|m4a|aac|flac|opus|ogg)(?:[?#]|$)/i);
  if (m) return '.' + m[1].toLowerCase();
  return '.mp4';
}
function itemDir(id) { return path.join(ROOT, id); }
function metaPath(id) { return path.join(itemDir(id), 'meta.json'); }
function ensureDir(p) { fs.mkdirSync(p, { recursive: true }); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function lanes() {
  /* Two independent exits when the Shield is live: the tunnel and the host
     connection. A manual OFF is a single direct lane (honest routing). */
  const out = ['direct'];
  try {
    const vpn = require('./vpn');
    if (vpn && vpn.enabled) out.unshift('shield');
  } catch (e) {}
  return out;
}

function dispatcherFor(lane) {
  try {
    const undici = require('undici');
    const vpn = require('./vpn');
    if (lane === 'shield' && vpn && vpn.agent) return undici.fetch.bind(undici);
    if (lane === 'direct' && vpn && vpn.directAgent && vpn.directAgent()) {
      return function (u, init) {
        return undici.fetch(u, Object.assign({}, init, { dispatcher: vpn.directAgent() }));
      };
    }
  } catch (e) {}
  return fetch;
}

async function req(url, opts, lane) {
  const f = dispatcherFor(lane);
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

/* ------------------------------------------------------------------ sniff */
function sniff(url, opts) {
  const u = String(url || '');
  if (!/^https?:\/\//i.test(u)) return null;
  if (/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(u)) return null;
  const kind = guessKind(u, opts && opts.type);
  if (kind === 'file' && !(opts && opts.force)) return null;
  const key = u.split('#')[0];
  const found = state.sniff.find((x) => x.url === key);
  if (found) {
    if (opts && opts.title) found.title = String(opts.title).slice(0, 160);
    found.lastSeen = now();
    return found;
  }
  const item = {
    id: uid(),
    url: key,
    kind,
    title: String((opts && opts.title) || '').slice(0, 160) || 'Detected stream',
    page: String((opts && opts.page) || '').slice(0, 500),
    ref: String((opts && opts.ref) || '').slice(0, 500),
    type: String((opts && opts.type) || ''),
    size: Number((opts && opts.size) || 0) || 0,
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

/* ------------------------------------------------------------------ index */
function persist() {
  try {
    ensureDir(ROOT);
    const rows = [];
    for (const it of state.items.values()) {
      const copy = Object.assign({}, it);
      delete copy._ctl;
      delete copy._file;
      rows.push(copy);
    }
    fs.writeFileSync(INDEX, JSON.stringify({ version: 1, items: rows }, null, 2));
  } catch (e) {}
}
function hydrate() {
  if (state.loaded) return;
  state.loaded = true;
  ensureDir(ROOT);
  let rows = [];
  try { rows = JSON.parse(fs.readFileSync(INDEX, 'utf8')).items || []; } catch (e) {}
  for (const it of rows) {
    if (!it || !it.id) continue;
    it.speed = 0;
    it.eta = 0;
    it.live = false;
    if (it.status === 'downloading' || it.status === 'queued') {
      it.status = it.received > 0 ? 'paused' : 'error';
      if (it.status === 'error') it.error = 'Interrupted before any bytes were saved';
    }
    state.items.set(it.id, it);
  }
  persist();
}

function publicItem(it) {
  if (!it) return null;
  const o = {};
  for (const k of ['id', 'title', 'url', 'kind', 'status', 'total', 'received', 'speed', 'eta',
    'createdAt', 'updatedAt', 'error', 'segments', 'segmentsDone', 'files', 'playUrl', 'page',
    'ref', 'duration', 'size', 'live']) o[k] = it[k];
  o.totalHuman = humanBytes(it.total);
  o.receivedHuman = humanBytes(it.received);
  o.percent = it.total > 0 ? clamp((it.received / it.total) * 100, 0, 100) : (it.status === 'done' ? 100 : 0);
  o.playUrl = it.status === 'done' ? '/offline/' + it.id + '/' + (it.kind === 'hls' ? 'playlist.m3u8' : 'media' + extFor(it)) : '';
  return o;
}
function list() {
  hydrate();
  return Array.from(state.items.values()).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).map(publicItem);
}
function get(id) { hydrate(); return state.items.get(String(id || '')); }

function update(it, patch) {
  Object.assign(it, patch || {});
  it.updatedAt = now();
  if (it.total > 0) it.percent = clamp((it.received / it.total) * 100, 0, 100);
  bus.emit('change', publicItem(it));
  persist();
}

/* ------------------------------------------------------------------ probe */
async function probe(url, ref) {
  let total = 0, type = '', ranges = false, finalUrl = url;
  const lanesTry = lanes();
  for (let i = 0; i < lanesTry.length; i++) {
    try {
      const r = await req(url, {
        method: 'GET',
        headers: { Range: 'bytes=0-1' },
        referer: ref,
        signal: AbortSignal.timeout(15000)
      }, lanesTry[i]);
      finalUrl = r.url || url;
      type = r.headers.get('content-type') || '';
      const cr = r.headers.get('content-range') || '';
      const m = cr.match(/\/(\d+)$/);
      if (m) { total = Number(m[1]) || 0; ranges = true; }
      if (!total) {
        const cl = Number(r.headers.get('content-length') || 0);
        if (cl > 2) total = cl;
      }
      if (/accept-ranges/i.test(String(r.headers.get('accept-ranges') || '')) || /bytes/i.test(cr)) ranges = true;
      try { if (r.body) await r.body.cancel(); } catch (e) {}
      if (total > 0) break;
    } catch (e) {}
  }
  return { total, type, ranges, url: finalUrl };
}

/* ------------------------------------------------------------------ MP4 */
function abortError() {
  const e = new Error('paused');
  e.code = 'PAUSED';
  return e;
}

async function downloadMp4(it, gen) {
  const dir = itemDir(it.id);
  ensureDir(dir);
  const file = path.join(dir, 'media' + extFor(it));
  const fd = await fsp.open(file, fs.existsSync(file) ? 'r+' : 'w+');
  try {
    const total = Number(it.total) || 0;
    if (total <= 0) throw new Error('The server did not report a file size');
    const count = Math.ceil(total / CHUNK);
    if (!Array.isArray(it.chunks) || it.chunks.length !== count) {
      it.chunks = new Array(count).fill(false);
      if (it.received > 0) it.received = 0;
    }
    const laneList = lanes();
    let cursor = 0;
    let active = 0;
    let lastTick = now(), lastBytes = it.received || 0;

    const ticker = setInterval(() => {
      const dt = (now() - lastTick) / 1000;
      if (dt >= 0.8) {
        const speed = Math.max(0, (it.received - lastBytes) / dt);
        it.speed = speed;
        it.eta = speed > 1 ? Math.max(0, (it.total - it.received) / speed) : 0;
        lastTick = now(); lastBytes = it.received;
        bus.emit('change', publicItem(it));
      }
    }, 900);

    const fetchChunk = async (index, lane, signal) => {
      const start = index * CHUNK;
      const end = Math.min(total - 1, start + CHUNK - 1);
      const want = end - start + 1;
      const ctl = new AbortController();
      it._ctls = it._ctls || new Set();
      it._ctls.add(ctl);
      const onAbort = () => { try { ctl.abort(); } catch (e) {} };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      try {
        const r = await req(it.url, {
          headers: { Range: 'bytes=' + start + '-' + end },
          referer: it.ref || undefined,
          signal: ctl.signal
        }, lane);
        if (!r.ok && r.status !== 206) throw new Error('HTTP ' + r.status);
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length < want) {
          /* Some CDNs ignore Range and answer the whole file. Slice the window
             we actually asked for instead of writing the wrong offset. */
          if (buf.length > want) return buf.subarray(0, want);
          throw new Error('short range ' + buf.length + '/' + want);
        }
        return buf.length === want ? buf : buf.subarray(0, want);
      } finally {
        it._ctls.delete(ctl);
        if (signal) signal.removeEventListener('abort', onAbort);
      }
    };

    /* Tail-first racing: the last chunk carries the MP4 index for a lot of
       non-faststart encodes. Fetch it on both exits and keep the first one. */
    const tail = count - 1;
    if (!it.chunks[tail]) {
      const raceCtl = new AbortController();
      const racers = laneList.map((lane) => fetchChunk(tail, lane, raceCtl.signal));
      let tailBuf = null;
      try {
        tailBuf = await Promise.any(racers);
      } catch (e) {
        throw new Error('The tail of the file could not be fetched');
      } finally {
        try { raceCtl.abort(); } catch (e) {}
      }
      if (it._paused || it._gen !== gen) throw abortError();
      const tStart = tail * CHUNK;
      await fd.write(tailBuf, 0, tailBuf.length, tStart);
      if (it._gen !== gen) throw abortError();
      it.chunks[tail] = true;
      it.received += tailBuf.length;
      bus.emit('change', publicItem(it));
    }

    await new Promise((resolve, reject) => {
      let finished = false;
      const fail = (e) => {
        if (finished) return;
        finished = true;
        clearInterval(ticker);
        reject(e);
      };
      const done = () => {
        if (finished) return;
        finished = true;
        clearInterval(ticker);
        resolve();
      };
      const next = () => {
        if (finished) return;
        if (it._paused || it._gen !== gen) return fail(abortError());
        if (cursor >= count) {
          if (active === 0) done();
          return;
        }
        while (active < PARALLEL && cursor < count) {
          const idx = cursor++;
          if (it.chunks[idx]) continue;
          active++;
          const lane = laneList[idx % laneList.length];
          fetchChunk(idx, lane).then(async (buf) => {
            if (it._paused || it._gen !== gen) throw abortError();
            await fd.write(buf, 0, buf.length, idx * CHUNK);
            if (it._gen !== gen) throw abortError();
            it.chunks[idx] = true;
            it.received += buf.length;
            active--;
            bus.emit('change', publicItem(it));
            next();
          }).catch((e) => {
            if (it._gen !== gen) return;
            active--;
            /* One retry on the other lane before declaring the download dead. */
            if (!it._paused && !e._retried) {
              e._retried = true;
              const other = laneList[(idx + 1) % laneList.length];
              fetchChunk(idx, other).then(async (buf) => {
                if (it._paused || it._gen !== gen) throw abortError();
                await fd.write(buf, 0, buf.length, idx * CHUNK);
                if (it._gen !== gen) throw abortError();
                it.chunks[idx] = true;
                it.received += buf.length;
                bus.emit('change', publicItem(it));
                next();
              }).catch((e2) => { if (it._gen === gen) fail(e2); });
              return;
            }
            fail(e);
          });
        }
      };
      next();
    });
  } finally {
    try { await fd.close(); } catch (e) {}
    it._ctl = null;
  }
}

/* ------------------------------------------------------------------ HLS */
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
async function text(url, ref, lane) {
  const r = await req(url, { referer: ref, signal: AbortSignal.timeout(20000) }, lane);
  if (!r.ok) throw new Error('playlist HTTP ' + r.status);
  return await r.text();
}

async function downloadHls(it, gen) {
  const dir = itemDir(it.id);
  ensureDir(dir);
  const segDir = path.join(dir, 'segments');
  ensureDir(segDir);
  const laneList = lanes();
  let playlistUrl = it.url;
  let body = await text(playlistUrl, it.ref, laneList[0]);
  if (!/#EXTM3U/i.test(body)) throw new Error('Not an HLS playlist');

  /* Master playlist: pick the highest BANDWIDTH variant that is not audio-only. */
  if (/#EXT-X-STREAM-INF/i.test(body)) {
    const lines = body.split(/\r?\n/);
    let best = null;
    for (let i = 0; i < lines.length; i++) {
      if (!/^#EXT-X-STREAM-INF/i.test(lines[i])) continue;
      const attrs = parseAttrs(lines[i]);
      let j = i + 1;
      while (j < lines.length && (!lines[j] || lines[j].charAt(0) === '#')) j++;
      if (!lines[j]) continue;
      const bw = Number(attrs.BANDWIDTH || attrs['AVERAGE-BANDWIDTH'] || 0);
      const cand = { bw, url: resolveUrl(playlistUrl, lines[j].trim()), attrs };
      if (!best || cand.bw > best.bw) best = cand;
    }
    if (best) {
      playlistUrl = best.url;
      body = await text(playlistUrl, it.ref, laneList[0]);
      it.variant = best.attrs.RESOLUTION || '';
    }
  }

  const base = playlistUrl;
  const lines = body.split(/\r?\n/);
  const segs = [];
  let key = null;
  let map = null;
  let seq = 0;
  let duration = 0;
  let endList = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (/^#EXT-X-KEY/i.test(line)) {
      const a = parseAttrs(line);
      key = String(a.METHOD || '').toUpperCase() === 'NONE' ? null : {
        method: String(a.METHOD || '').toUpperCase(),
        uri: a.URI ? resolveUrl(base, a.URI) : '',
        iv: a.IV || '',
        format: a.KEYFORMAT || ''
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
      if (isFinite(d)) duration += d;
      continue;
    }
    if (/^#EXT-X-ENDLIST/i.test(line)) { endList = true; continue; }
    if (line.charAt(0) === '#') continue;
    segs.push({ url: resolveUrl(base, line), key: key ? Object.assign({}, key) : null, seq: seq++ });
  }
  if (!segs.length) throw new Error('The playlist has no segments');
  it.duration = Math.round(duration);
  it.segments = segs.length;
  if (!Array.isArray(it.doneSegs) || it.doneSegs.length !== segs.length) {
    it.doneSegs = new Array(segs.length).fill(false);
    it.segmentsDone = 0;
    it.received = 0;
  }
  it.total = 0;
  update(it, { live: !endList });

  /* Cache keys once. */
  const keyCache = new Map();
  const segExt = map ? '.m4s' : '.ts';
  const segName = (idx) => 'seg' + String(idx).padStart(5, '0') + segExt;
  const keyFor = async (k) => {
    if (!k || !k.uri) return null;
    if (keyCache.has(k.uri)) return keyCache.get(k.uri);
    const r = await req(k.uri, { referer: it.ref, signal: AbortSignal.timeout(15000) }, laneList[0]);
    if (!r.ok) throw new Error('key HTTP ' + r.status);
    const buf = Buffer.from(await r.arrayBuffer());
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

  /* fMP4 init segment is stored once; playlists reference it with EXT-X-MAP. */
  if (map && map.uri) {
    const initFile = path.join(dir, 'init.mp4');
    if (!fs.existsSync(initFile)) {
      const r = await req(map.uri, { referer: it.ref, signal: AbortSignal.timeout(20000) }, laneList[0]);
      if (!r.ok) throw new Error('init HTTP ' + r.status);
      const buf = Buffer.from(await r.arrayBuffer());
      await fsp.writeFile(initFile, buf);
      it.received += buf.length;
    }
  }

  const totalSegs = segs.length;
  let cursor = 0;
  let active = 0;
  let lastTick = now(), lastBytes = 0;
  const ticker = setInterval(() => {
    const dt = (now() - lastTick) / 1000;
    if (dt >= 0.8) {
      const speed = Math.max(0, (it.received - lastBytes) / dt);
      it.speed = speed;
      const remaining = Math.max(0, totalSegs - (it.segmentsDone || 0));
      it.eta = speed > 1 && it.received > 0 ? Math.round((remaining / Math.max(1, it.segmentsDone)) * (it.received / speed)) : 0;
      lastTick = now(); lastBytes = it.received;
      bus.emit('change', publicItem(it));
    }
  }, 900);

  await new Promise((resolve, reject) => {
    let finished = false;
    const fail = (e) => { if (finished) return; finished = true; clearInterval(ticker); reject(e); };
    const done = () => { if (finished) return; finished = true; clearInterval(ticker); resolve(); };
    const next = () => {
      if (finished) return;
      if (it._paused || it._gen !== gen) return fail(abortError());
      if (cursor >= totalSegs) { if (active === 0) done(); return; }
      while (active < SEG_PARALLEL && cursor < totalSegs) {
        const idx = cursor++;
        if (it.doneSegs && it.doneSegs[idx]) continue;
        active++;
        const seg = segs[idx];
        (async () => {
          if (seg.key) await keyFor(seg.key);
          const lane = laneList[idx % laneList.length];
          const r = await req(seg.url, { referer: it.ref, signal: AbortSignal.timeout(45000) }, lane);
          if (!r.ok) throw new Error('segment HTTP ' + r.status);
          let buf = Buffer.from(await r.arrayBuffer());
          buf = decrypt(buf, seg.key, seg.seq);
          if (it._paused || it._gen !== gen) throw abortError();
          await fsp.writeFile(path.join(segDir, segName(idx)), buf);
          if (it._gen !== gen) throw abortError();
          it.doneSegs = it.doneSegs || [];
          it.doneSegs[idx] = true;
          it.received += buf.length;
          it.segmentsDone = (it.segmentsDone || 0) + 1;
          active--;
          bus.emit('change', publicItem(it));
          next();
        })().catch((e) => {
          if (it._gen !== gen) return;
          active--;
          if (!it._paused && !e._retried) {
            e._retried = true;
            setTimeout(() => { cursor = Math.min(cursor, idx); next(); }, 700);
            return;
          }
          fail(e);
        });
      }
    };
    next();
  });

  /* Rewrite the playlist to local segments. The init map keeps its EXT-X-MAP
     tag (local path), encryption is stripped because segments are decrypted. */
  if (it._gen !== gen) throw abortError();
  const out = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-TARGETDURATION:' + Math.max(2, Math.ceil(duration / Math.max(1, totalSegs)))];
  if (map) out.push('#EXT-X-MAP:URI="init.mp4"');
  let durs = [];
  {
    const b2 = body.split(/\r?\n/);
    for (const l of b2) if (/^#EXTINF/i.test(l)) durs.push(l);
  }
  for (let i = 0; i < totalSegs; i++) {
    if (durs[i]) out.push(durs[i]);
    else out.push('#EXTINF:4,');
    out.push('segments/' + segName(i));
  }
  out.push('#EXT-X-ENDLIST');
  await fsp.writeFile(path.join(dir, 'playlist.m3u8'), out.join('\n'));
  it.segmentsDone = totalSegs;
}

/* ------------------------------------------------------------------ public */
async function start(opts) {
  hydrate();
  const url = String((opts && opts.url) || '').trim();
  if (!/^https?:\/\//i.test(url)) throw new Error('A http(s) stream URL is required');
  const existing = Array.from(state.items.values()).find((x) => x.url === url && x.status !== 'error' && x.status !== 'done');
  if (existing) return publicItem(existing);
  const kind = String((opts && opts.kind) || '') || guessKind(url, '');
  if (kind === 'dash') throw new Error('DASH downloads are not supported yet - play it in SuperBox instead');
  const id = uid();
  const it = {
    id,
    title: safeName((opts && opts.title) || 'SuperBox download'),
    url,
    kind: kind === 'hls' ? 'hls' : (kind === 'audio' ? 'audio' : 'mp4'),
    status: 'queued',
    total: Number((opts && opts.size) || 0) || 0,
    received: 0,
    speed: 0,
    eta: 0,
    page: String((opts && opts.page) || ''),
    ref: String((opts && opts.ref) || ''),
    createdAt: now(),
    updatedAt: now(),
    error: ''
  };
  state.items.set(id, it);
  persist();
  bus.emit('change', publicItem(it));
  run(it).catch(() => {});
  return publicItem(it);
}

async function run(it) {
  const gen = (it._gen = (it._gen || 0) + 1);
  try {
    update(it, { status: 'downloading', error: '' });
    if (it.kind === 'hls') {
      await downloadHls(it, gen);
    } else {
      if (!it.total) {
        const p = await probe(it.url, it.ref);
        it.total = p.total;
        it.type = p.type;
        it.ranges = p.ranges;
        if (!it.total) throw new Error('The server did not report a file size');
      }
      await downloadMp4(it, gen);
    }
    /* A pause/resume cycle starts a newer generation; the old run must never
       overwrite the new run's status or commit duplicate bytes. */
    if (it._gen !== gen) return;
    update(it, { status: 'done', speed: 0, eta: 0, percent: 100 });
    bus.emit('done', publicItem(it));
  } catch (e) {
    if (it._gen !== gen) return;
    if (it._paused || (e && e.code === 'PAUSED')) {
      update(it, { status: 'paused', speed: 0, eta: 0 });
      return;
    }
    update(it, { status: 'error', speed: 0, eta: 0, error: String((e && e.message) || e).slice(0, 300) });
  } finally {
    /* _paused stays set until resume() clears it: late responses from an
       aborted run must not be able to commit bytes after a pause. */
  }
}

function pause(id) {
  const it = get(id);
  if (!it) return null;
  if (it.status !== 'downloading' && it.status !== 'queued') return publicItem(it);
  it._paused = true;
  try { if (it._ctls) for (const c of it._ctls) c.abort(); } catch (e) {}
  update(it, { status: 'paused', speed: 0, eta: 0 });
  return publicItem(it);
}
function resume(id) {
  const it = get(id);
  if (!it) return null;
  if (it.status === 'done') return publicItem(it);
  if (it.status === 'downloading') return publicItem(it);
  it._paused = false;
  it.error = '';
  run(it).catch(() => {});
  return publicItem(it);
}
function cancel(id) {
  const it = get(id);
  if (!it) return null;
  it._paused = true;
  try { if (it._ctls) for (const c of it._ctls) c.abort(); } catch (e) {}
  it.status = 'cancelled';
  update(it, { speed: 0, eta: 0 });
  return publicItem(it);
}
function remove(id) {
  const it = get(id);
  if (!it) return false;
  it._paused = true;
  try { if (it._ctls) for (const c of it._ctls) c.abort(); } catch (e) {}
  state.items.delete(String(id));
  try { fs.rmSync(itemDir(id), { recursive: true, force: true }); } catch (e) {}
  persist();
  bus.emit('change', null);
  return true;
}

/* ------------------------------------------------------------------ serving */
const MIME = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska', '.ts': 'video/mp2t', '.m4s': 'video/iso.segment',
  '.m3u8': 'application/vnd.apple.mpegurl', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4',
  '.aac': 'audio/aac', '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.opus': 'audio/opus'
};
function mimeOf(p) { return MIME[path.extname(p).toLowerCase()] || 'application/octet-stream'; }

async function serve(req, res, pathname) {
  hydrate();
  const m = String(pathname || '').match(/^\/offline\/([a-f0-9]{16})\/(.+)$/i);
  if (!m) return false;
  const it = state.items.get(m[1]);
  if (!it) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found'); return true; }
  const rel = decodeURIComponent(m[2]).replace(/\\/g, '/');
  if (rel.indexOf('..') >= 0) { res.writeHead(403); res.end('forbidden'); return true; }
  let file;
  if (it.kind === 'hls') {
    if (rel === 'playlist.m3u8') file = path.join(itemDir(it.id), 'playlist.m3u8');
    else if (rel === 'init.mp4') file = path.join(itemDir(it.id), 'init.mp4');
    else {
      const sm = rel.match(/^segments\/(seg\d{5}\.(?:ts|m4s))$/);
      if (!sm) { res.writeHead(404); res.end('not found'); return true; }
      file = path.join(itemDir(it.id), 'segments', sm[1]);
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

/* ------------------------------------------------------------------ events */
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
  start, pause, resume, cancel, remove, list, get, publicItem,
  sniff, sniffList, sniffClear, serve, events, bus, ROOT,
  humanBytes, guessKind
};
