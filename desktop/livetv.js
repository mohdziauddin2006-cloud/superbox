'use strict';

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');

const CACHE_TTL_MS = 30 * 60 * 1000;
const SOURCE_TIMEOUT_MS = 14000;

let directAgent = null;
function getDirectDispatcher() {
  if (directAgent) return directAgent;
  try {
    const undici = require('undici');
    directAgent = new undici.Agent({ connect: { timeout: 10000 }, pipelining: 1 });
  } catch (e) {}
  return directAgent;
}

const SOURCES = [
  {
    id: 'freetv',
    name: 'Free-TV',
    priority: 1,
    timeoutMs: 8000,
    url: 'https://raw.githubusercontent.com/Free-TV/IPTV/master/playlist.m3u8'
  },
  {
    id: 'iptvorg',
    name: 'iptv-org',
    priority: 2,
    timeoutMs: 14000,
    url: 'https://iptv-org.github.io/iptv/index.m3u',
    fallbackUrl: 'https://iptv-org.github.io/iptv/index.country.m3u'
  },
  {
    id: 'shovo',
    name: 'Shovo',
    priority: 3,
    timeoutMs: 7000,
    url: 'https://shovo127.github.io/IPTV-By-Shovo/index.m3u'
  }
];

const NSFW_RE = /\b(?:xxx|nsfw|adult|18\+|erotic|porn|hentai|brazzers|playboy|penthouse|hustler|dorcel|camgirls?|livejasmin|strip|sex)\b/i;

const COUNTRY_CODE_MAP = {
  in: 'India', us: 'United States', usa: 'United States', uk: 'United Kingdom', gb: 'United Kingdom',
  ca: 'Canada', au: 'Australia', pk: 'Pakistan', bd: 'Bangladesh', np: 'Nepal',
  ae: 'UAE', uae: 'UAE', sa: 'Saudi Arabia', de: 'Germany', fr: 'France',
  es: 'Spain', it: 'Italy', br: 'Brazil', mx: 'Mexico', ar: 'Argentina',
  jp: 'Japan', kr: 'South Korea', cn: 'China', tw: 'Taiwan', hk: 'Hong Kong',
  sg: 'Singapore', my: 'Malaysia', id: 'Indonesia', th: 'Thailand', vn: 'Vietnam',
  ph: 'Philippines', ru: 'Russia', tr: 'Turkey', nl: 'Netherlands', se: 'Sweden',
  no: 'Norway', dk: 'Denmark', fi: 'Finland', pl: 'Poland', pt: 'Portugal',
  ie: 'Ireland', nz: 'New Zealand', za: 'South Africa', ng: 'Nigeria', eg: 'Egypt',
  int: 'International', global: 'International'
};

const KNOWN_COUNTRY_NAMES = new Set(Object.values(COUNTRY_CODE_MAP).map((x) => x.toLowerCase()));

function normalizeCountry(rawCountry, tvgId, groupTitle) {
  const candidates = [rawCountry, groupTitle];
  if (tvgId && /\.([a-z]{2,3})(?:@|$)/i.test(tvgId)) {
    candidates.push(RegExp.$1);
  }
  for (const c of candidates) {
    const s = String(c || '').split(';')[0].trim();
    if (!s) continue;
    const low = s.toLowerCase();
    if (COUNTRY_CODE_MAP[low]) return COUNTRY_CODE_MAP[low];
    if (KNOWN_COUNTRY_NAMES.has(low)) {
      return s.replace(/\b\w/g, (ch) => ch.toUpperCase());
    }
  }
  return 'International';
}

function normalizeCategory(groupTitle, name) {
  const txt = (String(groupTitle || '') + ' ' + String(name || '')).toLowerCase();
  if (/\b(news|cnn|bbc news|al jazeera|euronews|wion|ndtv|cnbc|bloomberg|weather|aaj tak)\b/.test(txt)) return 'News';
  if (/\b(sport|sports|cricket|football|soccer|tennis|racing|f1|nba|nfl|ufc|espn)\b/.test(txt)) return 'Sports';
  if (/\b(movie|movies|cinema|film|plex|pluto.*movies|hollywood|bollywood|thriller|action|drama)\b/.test(txt)) return 'Movies';
  if (/\b(kid|kids|children|cartoon|nick|disney|pbs kids|pogo|cn|cartoon network)\b/.test(txt)) return 'Kids';
  if (/\b(anim|anime|animation)\b/.test(txt)) return 'Animation';
  if (/\b(music|mtv|vevo|vh1|radio|jazz|hits|concert|beats)\b/.test(txt)) return 'Music';
  if (/\b(doc|documentary|history|discovery|nat geo|national geographic|wildlife|nature)\b/.test(txt)) return 'Documentary';
  if (/\b(science|tech|nasa|space)\b/.test(txt)) return 'Science';
  if (/\b(comedy|humor|laugh|standup|sitcom)\b/.test(txt)) return 'Comedy';
  if (/\b(edu|education|learning|university)\b/.test(txt)) return 'Education';
  if (/\b(entertain|lifestyle|food|cooking|travel|reality|tv)\b/.test(txt)) return 'Entertainment';
  return 'General';
}

function cacheFilePath() {
  try {
    if (process.env.SB_USER_DATA) {
      return path.join(path.resolve(process.env.SB_USER_DATA), 'livetv-cache.json');
    }
    const { app } = require('electron');
    if (app && typeof app.getPath === 'function') {
      return path.join(app.getPath('userData'), 'livetv-cache.json');
    }
  } catch (e) {}
  return path.join(os.tmpdir(), 'superbox-livetv-cache.json');
}

function parsePlaylist(txt, sourceMeta) {
  const out = [];
  if (!txt || typeof txt !== 'string') return out;
  const lines = txt.split(/\r?\n/);
  let cur = null;
  let extGrp = '';

  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i].trim();
    if (!ln) continue;
    if (ln.indexOf('#EXTINF') === 0) {
      const name = (ln.split(',').pop() || '').trim();
      const tvgId = (ln.match(/tvg-id="([^"]*)"/i) || [])[1] || '';
      const tvgName = (ln.match(/tvg-name="([^"]*)"/i) || [])[1] || '';
      const logo = (ln.match(/tvg-logo="([^"]*)"/i) || [])[1] || '';
      const group = (ln.match(/group-title="([^"]*)"/i) || [])[1] || extGrp || '';
      const rawCountry = (ln.match(/tvg-country="([^"]*)"/i) || [])[1] || '';
      cur = {
        name: name || tvgName || 'Channel',
        tvgId,
        logo,
        group,
        rawCountry,
        ua: '',
        ref: '',
        url: ''
      };
      extGrp = '';
      continue;
    }
    if (ln.indexOf('#EXTGRP:') === 0) {
      const g = ln.slice(8).trim();
      if (cur && !cur.group) cur.group = g;
      else extGrp = g;
      continue;
    }
    if (ln.charAt(0) === '#') {
      if (cur) {
        const m1 = /http-user-agent=(.+)$/i.exec(ln); if (m1) cur.ua = m1[1].trim();
        const m2 = /http-refer(?:r|er)=(.+)$/i.exec(ln); if (m2) cur.ref = m2[1].trim();
      }
      continue;
    }
    if (cur && /^https?:\/\//i.test(ln)) {
      const url = ln;
      const checkStr = `${cur.name} ${cur.group} ${cur.tvgId} ${url}`;
      if (!NSFW_RE.test(checkStr)) {
        const country = normalizeCountry(cur.rawCountry, cur.tvgId, cur.group);
        const category = normalizeCategory(cur.group, cur.name);
        const hd = /\b(hd|fhd|uhd|4k|1080p|720p)\b/i.test(cur.name) || sourceMeta.priority === 1;
        out.push({
          name: cur.name.replace(/\s*\((?:1080p|720p|480p|360p|Geo-blocked|Not 24\/7)\)\s*/gi, ' ').replace(/\s+/g, ' ').trim() || cur.name,
          logo: /^https?:\/\//i.test(cur.logo) ? cur.logo : '',
          country,
          category,
          group: cur.group || category,
          source: sourceMeta.name,
          priority: sourceMeta.priority,
          hd: !!hd,
          ua: cur.ua,
          ref: cur.ref,
          url
        });
      }
      cur = null;
    } else if (ln.charAt(0) !== '#') {
      cur = null;
    }
  }
  return out;
}

function normalizeStreamUrl(u) {
  try {
    const parsed = new URL(String(u || '').trim());
    parsed.hash = '';
    return parsed.toString();
  } catch (e) {
    return String(u || '').trim();
  }
}

async function fetchPlaylistText(url, timeoutMs) {
  const ctl = new AbortController();
  const tm = setTimeout(() => { try { ctl.abort(); } catch (e) {} }, timeoutMs || SOURCE_TIMEOUT_MS);
  try {
    const disp = getDirectDispatcher();
    const opts = {
      signal: ctl.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'Accept': 'audio/x-mpegurl,application/vnd.apple.mpegurl,text/plain,*/*'
      }
    };
    if (disp) opts.dispatcher = disp;
    let r = null;
    try {
      r = await fetch(url, opts);
    } catch (eDirect) {
      // Fall back to global dispatcher (Shield VPN) if direct connection fails
      delete opts.dispatcher;
      r = await fetch(url, opts);
    }
    if (!r || !r.ok) throw new Error('HTTP ' + (r ? r.status : 'err'));
    return await r.text();
  } finally {
    clearTimeout(tm);
  }
}

const memState = {
  loadedDisk: false,
  at: 0,
  channels: [],
  countries: [],
  categories: [],
  sourcesOk: 0,
  sourcesTotal: SOURCES.length,
  inFlight: null
};

function buildFacets(channels) {
  const cMap = new Map();
  const catMap = new Map();
  for (const ch of channels) {
    cMap.set(ch.country, (cMap.get(ch.country) || 0) + 1);
    catMap.set(ch.category, (catMap.get(ch.category) || 0) + 1);
  }
  const preferredOrder = ['India', 'United States', 'United Kingdom', 'Canada', 'Australia', 'International', 'Pakistan', 'Bangladesh', 'UAE', 'Saudi Arabia'];
  const countries = Array.from(cMap.entries()).map(([name, count]) => ({ name, count }))
    .sort((a, b) => {
      const ia = preferredOrder.indexOf(a.name);
      const ib = preferredOrder.indexOf(b.name);
      if (ia >= 0 && ib >= 0) return ia - ib;
      if (ia >= 0) return -1;
      if (ib >= 0) return 1;
      return b.count - a.count || a.name.localeCompare(b.name);
    });
  const catOrder = ['News', 'Movies', 'Sports', 'Entertainment', 'Music', 'Kids', 'Animation', 'Documentary', 'Science', 'Comedy', 'Education', 'General'];
  const categories = Array.from(catMap.entries()).map(([name, count]) => ({ name, count }))
    .sort((a, b) => {
      const ia = catOrder.indexOf(a.name);
      const ib = catOrder.indexOf(b.name);
      if (ia >= 0 && ib >= 0) return ia - ib;
      if (ia >= 0) return -1;
      if (ib >= 0) return 1;
      return b.count - a.count;
    });
  memState.countries = countries;
  memState.categories = categories;
}

function loadDiskCacheOnce() {
  if (memState.loadedDisk) return;
  memState.loadedDisk = true;
  try {
    const file = cacheFilePath();
    if (!fs.existsSync(file)) return;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && Array.isArray(raw.channels) && raw.channels.length) {
      memState.channels = raw.channels;
      memState.at = Number(raw.at) || 0;
      memState.sourcesOk = Number(raw.sourcesOk) || 1;
      memState.sourcesTotal = Number(raw.sourcesTotal) || SOURCES.length;
      buildFacets(memState.channels);
    }
  } catch (e) {}
}

async function saveDiskCache() {
  try {
    const file = cacheFilePath();
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, JSON.stringify({
      at: memState.at,
      sourcesOk: memState.sourcesOk,
      sourcesTotal: memState.sourcesTotal,
      channels: memState.channels
    }));
  } catch (e) {}
}

function mergeDedupe(allItems) {
  // Prefer higher-priority source (lowest priority number = Free-TV curated HD = 1)
  allItems.sort((a, b) => (a.priority - b.priority) || (b.logo ? 1 : 0) - (a.logo ? 1 : 0));
  const seenUrls = new Set();
  const seenKeys = new Map();
  const merged = [];

  for (const ch of allItems) {
    const nu = normalizeStreamUrl(ch.url);
    if (!nu || seenUrls.has(nu)) continue;
    const key = ch.name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() + '|' + ch.country.toLowerCase();
    const prev = seenKeys.get(key);
    if (prev) {
      // Keep alternative stream only if higher priority wasn't already sufficient or preserve logo if missing
      if (!prev.logo && ch.logo) prev.logo = ch.logo;
      continue;
    }
    seenUrls.add(nu);
    const clean = {
      name: ch.name,
      logo: ch.logo,
      country: ch.country,
      category: ch.category,
      group: ch.group,
      source: ch.source,
      hd: ch.hd,
      ua: ch.ua || '',
      ref: ch.ref || '',
      url: ch.url
    };
    seenKeys.set(key, clean);
    merged.push(clean);
  }
  return merged;
}

async function refreshAll() {
  if (memState.inFlight) return memState.inFlight;
  memState.inFlight = (async () => {
    const combined = [];
    let okCount = 0;

    const tasks = SOURCES.map(async (src) => {
      const tmo = src.timeoutMs || SOURCE_TIMEOUT_MS;
      try {
        const txt = await fetchPlaylistText(src.url, tmo);
        const parsed = parsePlaylist(txt, src);
        if (parsed.length) {
          okCount++;
          combined.push(...parsed);
          memState.channels = mergeDedupe(combined.slice());
          memState.at = Date.now();
          memState.sourcesOk = okCount;
          memState.sourcesTotal = SOURCES.length;
          buildFacets(memState.channels);
          return { ok: true, count: parsed.length };
        }
      } catch (e) {}
      if (src.fallbackUrl) {
        try {
          const txt2 = await fetchPlaylistText(src.fallbackUrl, tmo);
          const parsed2 = parsePlaylist(txt2, src);
          if (parsed2.length) {
            okCount++;
            combined.push(...parsed2);
            memState.channels = mergeDedupe(combined.slice());
            memState.at = Date.now();
            memState.sourcesOk = okCount;
            memState.sourcesTotal = SOURCES.length;
            buildFacets(memState.channels);
            return { ok: true, count: parsed2.length };
          }
        } catch (e2) {}
      }
      return { ok: false, count: 0 };
    });

    await Promise.allSettled(tasks);
    if (combined.length) {
      memState.channels = mergeDedupe(combined);
      memState.at = Date.now();
      memState.sourcesOk = okCount;
      memState.sourcesTotal = SOURCES.length;
      buildFacets(memState.channels);
      saveDiskCache().catch(() => {});
    }
    return memState.channels;
  })().finally(() => {
    memState.inFlight = null;
  });
  return memState.inFlight;
}

async function queryChannels(params) {
  loadDiskCacheOnce();
  const p = params || {};
  const age = Date.now() - memState.at;
  const hadCache = memState.channels.length > 0;
  let usedCache = hadCache;

  if (!hadCache) {
    const refreshPromise = refreshAll();
    const fastWait = new Promise((resolve) => {
      const iv = setInterval(() => {
        if (memState.channels.length >= 60) {
          clearInterval(iv);
          resolve();
        }
      }, 120);
      setTimeout(() => { clearInterval(iv); resolve(); }, 2200);
    });
    await Promise.race([refreshPromise, fastWait]);
    refreshPromise.catch(() => {});
    usedCache = false;
  } else if (age > CACHE_TTL_MS) {
    refreshAll().catch(() => {});
  }

  const country = String(p.country || '').trim();
  const category = String(p.category || '').trim();
  const q = String(p.q || '').trim().toLowerCase();
  const page = Math.max(1, Number(p.page) || 1);
  const limit = Math.max(1, Math.min(120, Number(p.limit) || 60));

  const filtered = memState.channels.filter((ch) => {
    if (country && country.toLowerCase() !== 'all' && ch.country.toLowerCase() !== country.toLowerCase()) return false;
    if (category && category.toLowerCase() !== 'all' && ch.category.toLowerCase() !== category.toLowerCase()) return false;
    if (q && ch.name.toLowerCase().indexOf(q) < 0 && ch.country.toLowerCase().indexOf(q) < 0 && ch.category.toLowerCase().indexOf(q) < 0) return false;
    return true;
  });

  const start = (page - 1) * limit;
  const slice = filtered.slice(start, start + limit);

  return {
    ok: true,
    total: filtered.length,
    catalogTotal: memState.channels.length,
    page,
    limit,
    hasMore: start + slice.length < filtered.length,
    countries: memState.countries,
    categories: memState.categories,
    channels: slice,
    sourcesOk: memState.sourcesOk,
    sourcesTotal: memState.sourcesTotal,
    cached: usedCache
  };
}

module.exports = {
  SOURCES,
  parsePlaylist,
  queryChannels,
  refreshAll
};
