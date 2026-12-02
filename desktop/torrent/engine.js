'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { normalizeInfohash, buildMagnet, extractHashFromMagnet } = require('./normalize');
const { resolveFfmpegPath, needsRemux, streamRemuxed } = require('./remux');
const { resolveWithDebrid } = require('./debrid');

const CACHE_ROOT = path.join(os.tmpdir(), 'superbox-torrent-cache');
const IDLE_CLEANUP_MS = 60 * 1000;
const VIDEO_FILE_RE = /\.(?:mp4|mkv|webm|m4v|avi|mov|flv|wmv|ts|m2ts|ogv)$/i;

const MIME_FOR_EXT = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.flv': 'video/x-flv',
  '.ts': 'video/mp2t',
  '.ogv': 'video/ogg'
};

let wtClient = null;
let wtClientPromise = null;
let cacheInitialized = false;
let localBasePort = 46901;

const sessionsByToken = new Map();
const sessionsByHash = new Map();

function setServerPort(port) {
  if (Number(port) > 0) localBasePort = Number(port);
}

function purgeRootOrphans() {
  if (cacheInitialized) return;
  cacheInitialized = true;
  try {
    if (fs.existsSync(CACHE_ROOT)) {
      for (const entry of fs.readdirSync(CACHE_ROOT)) {
        try { fs.rmSync(path.join(CACHE_ROOT, entry), { recursive: true, force: true }); } catch (e) {}
      }
    }
    fs.mkdirSync(CACHE_ROOT, { recursive: true });
  } catch (e) {}
}

async function getClient() {
  if (wtClient) return wtClient;
  if (wtClientPromise) return wtClientPromise;
  purgeRootOrphans();
  wtClientPromise = (async () => {
    const mod = await import('webtorrent');
    const WebTorrent = mod.default || mod;
    const client = new WebTorrent({ utp: false });
    client.on('error', (err) => {
      try {
        if (global.__superboxLog) global.__superboxLog('WARN', 'WebTorrent client error: ' + String(err && err.message || err));
      } catch (e) {}
    });
    wtClient = client;
    return client;
  })();
  return wtClientPromise;
}

function selectTargetFile(files, opts) {
  const o = opts || {};
  const list = Array.isArray(files) ? files : [];
  if (!list.length) return null;

  if (o.fileIdx != null && Number.isFinite(Number(o.fileIdx))) {
    const picked = list[Number(o.fileIdx)];
    if (picked) return picked;
  }

  const videos = list.filter((f) => f && VIDEO_FILE_RE.test(String(f.name || '')));
  const pool = videos.length ? videos : list;

  if (o.season != null && o.episode != null) {
    const s = Number(o.season);
    const e = Number(o.episode);
    const sPad = String(s).padStart(2, '0');
    const ePad = String(e).padStart(2, '0');
    const epRe = new RegExp(`(?:s0?${s}[._\\-\\s]*e0?${e}\\b|${s}x0?${e}\\b|s${sPad}e${ePad})`, 'i');
    const epMatches = pool.filter((f) => epRe.test(String(f.name || f.path || '')));
    if (epMatches.length) {
      return epMatches.sort((a, b) => (b.length || 0) - (a.length || 0))[0];
    }
  }

  return pool.slice().sort((a, b) => (b.length || 0) - (a.length || 0))[0] || null;
}

function mimeForFile(name) {
  const ext = path.extname(String(name || '')).toLowerCase();
  return MIME_FOR_EXT[ext] || 'video/mp4';
}

function formatStatus(session) {
  if (!session) return { ok: false, state: 'missing' };
  const t = session.torrent;
  const f = session.file;
  const downloaded = f ? (f.downloaded || 0) : (t ? (t.downloaded || 0) : 0);
  const total = f ? (f.length || 0) : (t ? (t.length || 0) : 0);
  const progress = f ? (f.progress || 0) : (t ? (t.progress || 0) : 0);
  const pct = Math.min(100, Math.round(progress * 100));
  return {
    ok: true,
    token: session.token,
    infohash: session.infohash,
    title: session.title,
    mode: session.mode,
    provider: session.provider || (session.mode === 'debrid' ? 'Debrid' : 'WebTorrent'),
    state: session.state,
    error: session.error || '',
    fileName: f ? f.name : (session.fileName || ''),
    fileSize: total,
    downloadedBytes: downloaded,
    percent: session.mode === 'debrid' ? 100 : pct,
    progress: session.mode === 'debrid' ? 1 : Number(progress.toFixed(4)),
    downloadSpeed: t ? Math.round(t.downloadSpeed || 0) : 0,
    uploadSpeed: t ? Math.round(t.uploadSpeed || 0) : 0,
    peers: t ? (t.numPeers || 0) : 0,
    remuxed: !!session.remuxed,
    mimeType: session.mimeType || 'video/mp4',
    streamUrl: session.mode === 'debrid'
      ? session.debridUrl
      : `http://127.0.0.1:${localBasePort}/api/torrent/stream/${encodeURIComponent(session.token)}`
  };
}

function clearCleanupTimer(session) {
  if (session && session.cleanupTimer) {
    clearTimeout(session.cleanupTimer);
    session.cleanupTimer = null;
  }
}

function scheduleCleanup(session, delayMs) {
  if (!session || session.destroyed) return;
  clearCleanupTimer(session);
  const wait = delayMs != null ? delayMs : IDLE_CLEANUP_MS;
  session.cleanupTimer = setTimeout(() => {
    if (session.activeStreams > 0) return;
    if ((Date.now() - session.lastActivityAt) < wait - 250) {
      scheduleCleanup(session, wait);
      return;
    }
    stopSession(session);
  }, wait);
  if (session.cleanupTimer.unref) session.cleanupTimer.unref();
}

function touchSession(session) {
  if (!session) return;
  session.lastActivityAt = Date.now();
  clearCleanupTimer(session);
  if (session.activeStreams <= 0) scheduleCleanup(session, IDLE_CLEANUP_MS);
}

function stopSession(session) {
  if (!session || session.destroyed) return false;
  session.destroyed = true;
  clearCleanupTimer(session);
  sessionsByToken.delete(session.token);
  if (session.infohash && sessionsByHash.get(session.infohash) === session) {
    sessionsByHash.delete(session.infohash);
  }
  if (session.prebufTimer) {
    clearInterval(session.prebufTimer);
    session.prebufTimer = null;
  }
  if (session.prebufStream) {
    try { session.prebufStream.destroy(); } catch (e) {}
    session.prebufStream = null;
  }
  if (session.tailStream) {
    try { session.tailStream.destroy(); } catch (e) {}
    session.tailStream = null;
  }
  if (session.torrent) {
    try {
      session.torrent.destroy({ destroyStore: true }, () => {});
    } catch (e) {}
    session.torrent = null;
  }
  if (session.dir) {
    try { fs.rmSync(session.dir, { recursive: true, force: true }); } catch (e) {}
  }
  return true;
}

function stopByInfohash(infohashOrToken) {
  const key = String(infohashOrToken || '').trim().toLowerCase();
  if (!key) return false;
  const s1 = sessionsByHash.get(key) || sessionsByToken.get(infohashOrToken);
  if (!s1) return false;
  return stopSession(s1);
}

function destroyAll() {
  for (const s of Array.from(sessionsByToken.values())) {
    stopSession(s);
  }
  if (wtClient) {
    const c = wtClient;
    wtClient = null;
    wtClientPromise = null;
    try { c.destroy(() => {}); } catch (e) {}
  }
  try {
    if (fs.existsSync(CACHE_ROOT)) {
      fs.rmSync(CACHE_ROOT, { recursive: true, force: true });
    }
  } catch (e) {}
}

function startPrebuffer(session) {
  const f = session.file;
  if (!f || session.destroyed) return;

  const headBytes = Math.min(f.length, 3 * 1024 * 1024);
  const thresholdBytes = Math.min(f.length, 1024 * 1024);

  try {
    session.prebufStream = f.createReadStream({ start: 0, end: Math.max(0, headBytes - 1) });
    session.prebufStream.on('data', () => {
      if (session.destroyed) return;
      if (session.state === 'connecting') session.state = 'buffering';
      if ((f.downloaded || 0) >= thresholdBytes || (f.progress || 0) >= 0.02 || f.length <= 2 * 1024 * 1024) {
        session.state = 'playing';
      }
    });
    session.prebufStream.on('error', () => {});
  } catch (e) {}

  // Pre-warm trailing MP4 moov atom for non-faststart files
  if (/\.mp4$/i.test(f.name || '') && f.length > 4 * 1024 * 1024) {
    try {
      const tailStart = Math.max(0, f.length - 512 * 1024);
      session.tailStream = f.createReadStream({ start: tailStart, end: f.length - 1 });
      session.tailStream.on('data', () => {});
      session.tailStream.on('error', () => {});
    } catch (e) {}
  }

  session.prebufTimer = setInterval(() => {
    if (session.destroyed || !session.file) {
      clearInterval(session.prebufTimer);
      session.prebufTimer = null;
      return;
    }
    const dl = session.file.downloaded || 0;
    const prog = session.file.progress || 0;
    if (dl > 0 && session.state === 'connecting') session.state = 'buffering';
    if (dl >= thresholdBytes || prog >= 0.02 || (session.file.length > 0 && dl >= session.file.length)) {
      session.state = 'playing';
      clearInterval(session.prebufTimer);
      session.prebufTimer = null;
    }
  }, 250);
  if (session.prebufTimer.unref) session.prebufTimer.unref();
}

async function startPlay(opts) {
  const o = opts || {};
  let infohash = normalizeInfohash(o.infohash || '');
  let magnet = String(o.magnet || '').trim();
  const torrentUrl = String(o.torrentUrl || '').trim();

  if (!infohash && magnet) infohash = extractHashFromMagnet(magnet);
  if (!magnet && infohash) magnet = buildMagnet(infohash, o.title || 'SuperBox Stream');

  if (!magnet && !torrentUrl && !infohash) {
    throw new Error('infohash, magnet, or torrentUrl is required');
  }

  // Reuse existing live session if same infohash
  if (infohash && sessionsByHash.has(infohash)) {
    const existing = sessionsByHash.get(infohash);
    if (!existing.destroyed && existing.state !== 'error') {
      touchSession(existing);
      return formatStatus(existing);
    }
    stopSession(existing);
  }

  const token = crypto.randomBytes(10).toString('hex');

  // Optional Debrid fast path when configured
  if (o.preferDebrid !== false && magnet) {
    const deb = await resolveWithDebrid(magnet, { fileIdx: o.fileIdx });
    if (deb && deb.ok && deb.streamUrl) {
      const session = {
        token,
        infohash: infohash || token,
        title: o.title || deb.fileName || 'SuperBox Debrid',
        mode: 'debrid',
        provider: deb.provider,
        debridUrl: deb.streamUrl,
        fileName: deb.fileName,
        mimeType: deb.mimeType || 'video/mp4',
        remuxed: false,
        state: 'playing',
        activeStreams: 0,
        lastActivityAt: Date.now(),
        destroyed: false
      };
      sessionsByToken.set(token, session);
      if (infohash) sessionsByHash.set(infohash, session);
      scheduleCleanup(session, IDLE_CLEANUP_MS);
      return formatStatus(session);
    }
  }

  const client = await getClient();
  const sessionDir = path.join(CACHE_ROOT, `s-${token}`);
  fs.mkdirSync(sessionDir, { recursive: true });

  const session = {
    token,
    infohash: infohash || '',
    title: o.title || 'Torrent Stream',
    mode: 'p2p',
    provider: 'WebTorrent',
    dir: sessionDir,
    torrent: null,
    file: null,
    remuxed: false,
    mimeType: 'video/mp4',
    state: 'connecting',
    error: '',
    activeStreams: 0,
    lastActivityAt: Date.now(),
    cleanupTimer: null,
    prebufTimer: null,
    prebufStream: null,
    tailStream: null,
    destroyed: false
  };

  sessionsByToken.set(token, session);
  if (infohash) sessionsByHash.set(infohash, session);
  scheduleCleanup(session, IDLE_CLEANUP_MS);

  const sourceId = torrentUrl && !magnet ? torrentUrl : (magnet || torrentUrl);
  const addOpts = { path: sessionDir };

  const attachTorrent = (torrent) => {
    session.torrent = torrent;
    if (!session.infohash && torrent.infoHash) {
      session.infohash = torrent.infoHash.toLowerCase();
      sessionsByHash.set(session.infohash, session);
    }
    torrent.on('error', (err) => {
      session.state = 'error';
      session.error = String((err && err.message) || err || 'torrent error');
    });
    torrent.on('wire', () => {
      if (session.state === 'connecting' && torrent.metadata) session.state = 'buffering';
    });

    const onReady = () => {
      if (session.destroyed) return;
      if (!session.infohash && torrent.infoHash) {
        session.infohash = torrent.infoHash.toLowerCase();
        sessionsByHash.set(session.infohash, session);
      }
      const picked = selectTargetFile(torrent.files, {
        fileIdx: o.fileIdx,
        season: o.season,
        episode: o.episode
      });
      if (!picked) {
        session.state = 'error';
        session.error = 'No playable video file inside torrent';
        return;
      }
      session.file = picked;
      session.fileName = picked.name;
      const shouldRemux = needsRemux(picked.name) && Boolean(resolveFfmpegPath());
      session.remuxed = shouldRemux;
      session.mimeType = shouldRemux ? 'video/mp4' : mimeForFile(picked.name);
      session.state = 'buffering';

      try {
        torrent.files.forEach((f) => { if (f !== picked && typeof f.deselect === 'function') f.deselect(); });
        if (typeof picked.select === 'function') picked.select();
      } catch (e) {}

      startPrebuffer(session);
    };

    if (torrent.ready) onReady();
    else torrent.once('ready', onReady);
  };

  const addPeersFromMagnet = (torrent, mag) => {
    try {
      const m = String(mag || '');
      const re = /[?&]x\.pe=([^&]+)/gi;
      let hit;
      while ((hit = re.exec(m)) !== null) {
        const peer = decodeURIComponent(hit[1]).trim();
        if (peer && typeof torrent.addPeer === 'function') torrent.addPeer(peer);
      }
    } catch (e) {}
  };

  // Deduplicate if WebTorrent client already tracks this infohash
  const existingWt = infohash ? client.torrents.find((t) => t && t.infoHash && t.infoHash.toLowerCase() === infohash) : null;
  if (existingWt) {
    attachTorrent(existingWt);
    addPeersFromMagnet(existingWt, magnet);
  } else {
    const torrent = client.add(sourceId, addOpts);
    attachTorrent(torrent);
    addPeersFromMagnet(torrent, magnet);
  }

  // Wait briefly (up to 3.5s) for metadata so immediate callers receive fileName/remuxed info if peers are fast
  await new Promise((resolve) => {
    if (session.file || session.state === 'error' || session.destroyed) return resolve();
    const t = setTimeout(resolve, 2500);
    const poll = setInterval(() => {
      if (session.file || session.state === 'error' || session.destroyed) {
        clearTimeout(t);
        clearInterval(poll);
        resolve();
      }
    }, 100);
  });

  return formatStatus(session);
}

function getStatus(token) {
  const key = String(token || '').trim();
  const s = sessionsByToken.get(key) || sessionsByHash.get(key.toLowerCase());
  if (!s) return null;
  touchSession(s);
  return formatStatus(s);
}

function serveRangeStream(session, req, res) {
  const file = session.file;
  const total = file.length;
  const mime = mimeForFile(file.name);
  const rangeHeader = req.headers.range;

  let start = 0;
  let end = total - 1;
  let isRange = false;

  if (rangeHeader) {
    const m = /^bytes=(\d+)-(\d*)$/i.exec(String(rangeHeader).trim());
    if (m) {
      isRange = true;
      start = Math.min(total - 1, Math.max(0, Number(m[1]) || 0));
      end = m[2] ? Math.min(total - 1, Number(m[2])) : total - 1;
      if (end < start) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` });
        return res.end();
      }
    }
  }

  const chunkSize = (end - start) + 1;
  const headers = {
    'Content-Type': mime,
    'Accept-Ranges': 'bytes',
    'Content-Length': String(chunkSize),
    'Cache-Control': 'no-store',
    'Content-Disposition': 'inline'
  };
  if (isRange) {
    headers['Content-Range'] = `bytes ${start}-${end}/${total}`;
  }

  res.writeHead(isRange ? 206 : 200, headers);
  if (req.method === 'HEAD') return res.end();

  session.activeStreams++;
  clearCleanupTimer(session);

  const rs = file.createReadStream({ start, end });
  let closed = false;
  const finish = () => {
    if (closed) return;
    closed = true;
    session.activeStreams = Math.max(0, session.activeStreams - 1);
    session.lastActivityAt = Date.now();
    if (session.activeStreams === 0) scheduleCleanup(session, IDLE_CLEANUP_MS);
    try { rs.destroy(); } catch (e) {}
  };

  rs.on('error', finish);
  res.on('close', finish);
  res.on('finish', finish);
  rs.pipe(res);
}

async function serveStream(token, req, res, opts) {
  const o = opts || {};
  const session = sessionsByToken.get(String(token || ''));
  if (!session || session.destroyed) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    return res.end('{"ok":false,"error":"stream session not found"}');
  }

  touchSession(session);

  // Wait up to 12s for torrent metadata if stream requested immediately
  if (!session.file && session.mode === 'p2p' && session.state !== 'error') {
    await new Promise((resolve) => {
      const tm = setTimeout(resolve, 12000);
      const poll = setInterval(() => {
        if (session.file || session.state === 'error' || session.destroyed || res.writableEnded) {
          clearTimeout(tm);
          clearInterval(poll);
          resolve();
        }
      }, 150);
    });
  }

  if (!session.file || session.destroyed || session.state === 'error') {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: false, error: session.error || 'metadata timeout' }));
  }

  if (!o.forceRaw && session.remuxed && req.method !== 'HEAD') {
    session.activeStreams++;
    clearCleanupTimer(session);
    const ctl = new AbortController();
    let done = false;
    const release = () => {
      if (done) return;
      done = true;
      session.activeStreams = Math.max(0, session.activeStreams - 1);
      session.lastActivityAt = Date.now();
      if (session.activeStreams === 0) scheduleCleanup(session, IDLE_CLEANUP_MS);
    };
    res.once('close', () => { try { ctl.abort(); } catch (e) {} release(); });
    res.once('finish', release);

    const rawInputUrl = `http://127.0.0.1:${localBasePort}/api/torrent/raw/${encodeURIComponent(session.token)}`;
    const ok = streamRemuxed({
      inputUrl: rawInputUrl,
      file: session.file,
      fileName: session.file.name,
      res,
      signal: ctl.signal
    });
    if (ok) return;
    release();
  }

  serveRangeStream(session, req, res);
}

module.exports = {
  CACHE_ROOT,
  IDLE_CLEANUP_MS,
  setServerPort,
  getClient,
  selectTargetFile,
  startPlay,
  getStatus,
  serveStream,
  stopByInfohash,
  destroyAll,
  _sessionsByToken: sessionsByToken,
  _sessionsByHash: sessionsByHash
};
