'use strict';

const fs = require('fs');
const path = require('path');
const { getUserDataDir } = require('./config');

const TTL_MS = 10 * 60 * 1000;
const MAX_MEM = 150;
const MAX_DISK = 120;

const mem = new Map();
let diskLoaded = false;
let saveTimer = null;

function cacheFilePath() {
  return path.join(getUserDataDir(), 'torrent-search-cache.json');
}

function hydrateDisk() {
  if (diskLoaded) return;
  diskLoaded = true;
  try {
    const fp = cacheFilePath();
    if (!fs.existsSync(fp)) return;
    const raw = JSON.parse(fs.readFileSync(fp, 'utf8'));
    if (!raw || typeof raw !== 'object') return;
    const now = Date.now();
    for (const [k, v] of Object.entries(raw)) {
      if (v && Array.isArray(v.results) && (now - Number(v.at || 0)) <= TTL_MS) {
        mem.set(k, v);
      }
    }
  } catch (e) {}
}

function schedulePersist() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      const fp = cacheFilePath();
      fs.mkdirSync(path.dirname(fp), { recursive: true });
      const now = Date.now();
      const entries = [];
      for (const [k, v] of mem.entries()) {
        if ((now - Number(v.at || 0)) <= TTL_MS) entries.push([k, v]);
      }
      const trimmed = entries.slice(-MAX_DISK);
      const out = Object.fromEntries(trimmed);
      fs.writeFile(fp, JSON.stringify(out), 'utf8', () => {});
    } catch (e) {}
  }, 500);
  if (saveTimer.unref) saveTimer.unref();
}

function makeKey(params) {
  const p = params || {};
  return [
    String(p.q || '').trim().toLowerCase(),
    String(p.type || 'all').trim().toLowerCase(),
    String(p.imdbId || '').trim().toLowerCase(),
    p.season != null ? String(p.season) : '',
    p.episode != null ? String(p.episode) : ''
  ].join('|');
}

function get(params) {
  hydrateDisk();
  const key = makeKey(params);
  const hit = mem.get(key);
  if (!hit) return null;
  if ((Date.now() - Number(hit.at || 0)) > TTL_MS) {
    mem.delete(key);
    return null;
  }
  return hit;
}

function set(params, payload) {
  if (!payload || !Array.isArray(payload.results) || payload.results.length === 0) return;
  hydrateDisk();
  const key = makeKey(params);
  if (mem.size >= MAX_MEM) {
    const oldest = mem.keys().next().value;
    if (oldest) mem.delete(oldest);
  }
  mem.set(key, {
    at: Date.now(),
    results: payload.results,
    imdbId: payload.imdbId || '',
    sourcesOk: payload.sourcesOk || 0,
    sourcesTotal: payload.sourcesTotal || 0,
    partial: !!payload.partial,
    sourceStats: payload.sourceStats || []
  });
  schedulePersist();
}

function clear() {
  mem.clear();
  diskLoaded = true;
}

module.exports = {
  TTL_MS,
  makeKey,
  get,
  set,
  clear
};
