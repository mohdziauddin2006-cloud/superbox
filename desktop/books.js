'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const CACHE_TTL_MS = 10 * 60 * 1000;
const FILE_CACHE_TTL_MS = 3 * 60 * 1000;
const SOURCE_TIMEOUT_MS = 9500;
const CF_SOURCE_TIMEOUT_MS = 4500;
const HARD_BROWSE_DEADLINE_MS = 11000;
const MIN_BOOK_BYTES = 8192;
const TEMP_BOOK_CACHE_DIR = path.join(os.tmpdir(), 'superbox-book-cache');
const MAX_TEMP_CACHE_BYTES = 300 * 1024 * 1024;
const prepareJobs = new Map();

const VERIFY_URLS = {
  pdfroom: 'https://pdfroom.com/',
  pdfdrive: 'https://pdfdrive.com.co/',
  oceanofpdf: 'https://oceanofpdf.com/',
  readanybook: 'https://lib.readanybook.com/en/'
};
function verifyUrlFor(id) {
  return VERIFY_URLS[String(id || '').toLowerCase()] || '';
}
function isCfGuardedUrl(url) {
  return /(?:^|\.)(?:oceanofpdf\.com|readanybook\.com)$/i.test((() => {
    try { return new URL(String(url || '')).hostname; } catch (e) { return ''; }
  })());
}

const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:136.0) Gecko/20100101 Firefox/136.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36'
];

const PROVIDERS = [
  { id: 'pdfroom', name: 'PDF Room', base: 'https://pdfroom.com' },
  { id: 'pdfdrive', name: 'PDF Drive', base: 'https://pdfdrive.com.co' },
  { id: 'oceanofpdf', name: 'OceanofPDF', base: 'https://oceanofpdf.com' },
  { id: 'readanybook', name: 'ReadAnyBook', base: 'https://lib.readanybook.com/en/' }
];

const PDFROOM_NORMAL_CATS = ['fiction', 'non-fiction', 'self-help', 'comics', 'manga'];
const PDFROOM_ADULT_CATS = [
  { id: 'porn-comics', path: '/category/porn-comics', label: 'Porn Comics' },
  { id: 'erotica', path: '/category/erotica', label: 'Erotica' },
  { id: 'velamma', path: '/category/velamma/new', label: 'Velamma' }
];

const BAD_EXT_RE = /\.(?:exe|bat|cmd|msi|scr|vbs|vbe|ps1|js|jse|wsf|com|pif|jar|dll|sys|lnk|hta)(?:[?#"]|$)/i;
const ZIP_EXEC_RE = /\.(?:exe|bat|cmd|msi|scr|vbs|vbe|ps1|jse|wsf|com|pif|jar|dll|sys|lnk|hta|sh|appimage|dmg|pkg|deb|rpm)$/i;
const NSFW_BOOK_RE = /(?:^|[^a-z0-9])(?:savita|savita[-_\s]*bhabhi|velamma|kirtu|miss[-_\s]*ritu|guddi|rosy|bhabhi|indian[-_\s]*porn|kamasutra|kama[-_\s]*sutra|erotica|erotic|smut|porn|porn[-_\s]*comics?|hentai|doujin|doujinshi|ecchi|xxx|nsfw|18\+|adult[-_\s]*only|bdsm|milf|incest|taboo|uncensored|playboy|penthouse|fetish|explicit[-_\s]*sex|sex[-_\s]*positions|sex[-_\s]*stories|naughty[-_\s]*or[-_\s]*nice|shamelessly|dark[-_\s]*erotica|incognitymous)(?:$|[^a-z0-9])/i;

const browseCache = new Map();
const detailCache = new Map();
const fileCache = new Map();
const hostFetchLocks = new Map();

function serializeByHost(url, fn) {
  let host = 'default';
  try { host = new URL(String(url || '')).hostname.replace(/^www\./i, '').toLowerCase() || 'default'; } catch (e) {}
  const prev = hostFetchLocks.get(host) || Promise.resolve();
  let release;
  const next = new Promise((resolve) => { release = resolve; });
  hostFetchLocks.set(host, prev.then(() => next, () => next));
  return prev.catch(() => {}).then(() => fn()).finally(() => {
    release();
    if (hostFetchLocks.get(host) === next) hostFetchLocks.delete(host);
  });
}

function extractSlug(rawUrl) {
  try {
    const p = decodeURIComponent(new URL(String(rawUrl || '')).pathname || '');
    return p.replace(/^\/+|\/+$/g, '');
  } catch (e) {
    return String(rawUrl || '');
  }
}

function pickUA(idx) {
  return USER_AGENTS[Math.abs(Number(idx) || 0) % USER_AGENTS.length];
}

function shield() {
  try { return require('./vpn'); } catch (e) { return null; }
}

let directAgent = null;
function getDispatcher(preferShield) {
  if (preferShield !== false) {
    const v = shield();
    if (v && typeof v.dispatcher === 'function') {
      try {
        const d = v.dispatcher();
        if (d) return d;
      } catch (e) {}
    }
  }
  if (!directAgent) {
    try {
      const undici = require('undici');
      directAgent = new undici.Agent({ connect: { timeout: 7500 }, pipelining: 1 });
    } catch (e) {}
  }
  return directAgent || undefined;
}

function decodeHtml(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16) || 32))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10) || 32));
}

function escapeHtml(str) {
  return String(str == null ? '' : str).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

function stripTags(html) {
  return decodeHtml(String(html || '').replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function absUrl(raw, base) {
  if (!raw) return '';
  let s = decodeHtml(String(raw)).replace(/\\\//g, '/').trim();
  if (s.startsWith('//')) s = 'https:' + s;
  if (/^(?:data|javascript|mailto|tel|tg):/i.test(s)) return '';
  try { return new URL(s, base).href; } catch (e) { return ''; }
}

function isCfGate(html) {
  const s = String(html || '').slice(0, 5000);
  return /just a moment|cf-chl|verify you are human|performing security verification|challenge-platform\/h\/|attention required/i.test(s);
}

function isAdultEntry(item) {
  const rawSlug = (item && item.slug) || extractSlug(item && item.url);
  const hay = [
    item && item.title,
    rawSlug,
    String(rawSlug || '').replace(/[-_/]+/g, ' '),
    item && item.author,
    item && item.genre,
    item && item.desc,
    item && item.url,
    Array.isArray(item && item.tags) ? item.tags.join(' ') : ''
  ].filter(Boolean).join(' ');
  return NSFW_BOOK_RE.test(hay);
}

async function httpRequest(url, opts) {
  const o = opts || {};
  const headers = Object.assign({
    'User-Agent': o.ua || pickUA(Math.floor(Math.random() * USER_AGENTS.length)),
    'Accept': o.accept || 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9'
  }, o.headers || {});
  if (o.referer) headers.Referer = o.referer;

  const lanes = [true, false];
  let lastErr = null;
  for (let i = 0; i < lanes.length; i++) {
    const ctl = new AbortController();
    const timer = setTimeout(() => { try { ctl.abort(); } catch (e) {} }, o.timeoutMs || SOURCE_TIMEOUT_MS);
    try {
      const dispatcher = getDispatcher(lanes[i]);
      const init = {
        method: o.method || 'GET',
        headers,
        redirect: 'follow',
        signal: ctl.signal
      };
      if (o.body !== undefined) init.body = o.body;
      if (dispatcher) init.dispatcher = dispatcher;
      const res = await fetch(url, init);
      clearTimeout(timer);
      if (res.status === 403 || res.status === 503 || res.status === 522) {
        lastErr = Object.assign(new Error('HTTP ' + res.status), { status: res.status });
        continue;
      }
      return res;
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
    }
  }
  throw lastErr || new Error('Book request failed');
}

async function fetchBinaryViaSession(url, opts) {
  const o = opts || {};
  if (typeof global.__superboxBooksFetch === 'function') {
    const r = await global.__superboxBooksFetch(url, {
      method: o.method || 'GET',
      headers: o.headers,
      body: o.body,
      referer: o.referer,
      timeoutMs: o.timeoutMs || 35000
    });
    return r;
  }
  if (isCfGuardedUrl(url)) {
    throw Object.assign(new Error('Cloudflare-guarded host requires Chromium books session'), { blocked: true });
  }
  const res = await httpRequest(url, o);
  const buf = Buffer.from(await res.arrayBuffer());
  const hdrs = {};
  try { res.headers.forEach((v, k) => { hdrs[k.toLowerCase()] = v; }); } catch (e) {}
  return { ok: res.ok, status: res.status, url: res.url || url, headers: hdrs, buf };
}

async function fetchHtml(url, referer, opts) {
  return serializeByHost(url, async () => {
    const o = opts || {};
    const cfGuarded = isCfGuardedUrl(url);
    const effTimeout = o.timeoutMs || (cfGuarded ? CF_SOURCE_TIMEOUT_MS : SOURCE_TIMEOUT_MS);
    if (typeof global.__superboxBooksFetch === 'function' && !o.forceBrowser) {
      try {
        const r = await global.__superboxBooksFetch(url, {
          referer,
          timeoutMs: effTimeout,
          headers: { 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' }
        });
        if (r && r.ok && r.buf && r.buf.length > 200) {
          const txt = r.buf.toString('utf8');
          if (!isCfGate(txt)) return txt;
        }
      } catch (e) {}
    }

    /* NEVER mix Node fetch/undici with cf_clearance cookies on Cloudflare-guarded hosts. */
    if (!o.forceBrowser && !cfGuarded) {
      try {
        const res = await httpRequest(url, { referer, timeoutMs: effTimeout });
        if (res.ok) {
          const text = await res.text();
          if (!isCfGate(text) && text.length > 200) return text;
        }
      } catch (e) {}
    }

    if (typeof global.__superboxElectronFetchHtml === 'function') {
      const off = await global.__superboxElectronFetchHtml(url, {
        referer,
        timeoutMs: effTimeout,
        waitSelector: o.waitSelector,
        waitMs: o.waitMs,
        clickSelector: o.clickSelector
      });
      if (off && off.ok && off.html && !off.blocked && !isCfGate(off.html)) {
        return off.html;
      }
      if (off && off.blocked) {
        throw Object.assign(new Error('Cloudflare anti-bot challenge active'), { blocked: true });
      }
    } else if (!cfGuarded && typeof global.__superboxFetchHtml === 'function') {
      const off = await global.__superboxFetchHtml(url, { referer, timeoutMs: effTimeout });
      if (off && off.ok && off.html && !off.blocked && !isCfGate(off.html)) {
        return off.html;
      }
      if (off && off.blocked) {
        throw Object.assign(new Error('Cloudflare anti-bot challenge active'), { blocked: true });
      }
    }
    throw Object.assign(new Error(cfGuarded ? 'Cloudflare verification required' : 'Source returned HTTP 403 or unreachable'), { blocked: cfGuarded });
  });
}

function attrOf(tag, name) {
  const m = new RegExp('\\b' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i').exec(String(tag || ''));
  return m ? decodeHtml(m[1] || m[2] || m[3] || '').trim() : '';
}

function bestSrcsetUrl(srcset, base) {
  if (!srcset) return '';
  let best = '';
  let bestW = -1;
  String(srcset).split(',').forEach((part) => {
    const toks = part.trim().split(/\s+/);
    if (!toks[0]) return;
    const w = toks[1] ? (parseInt(toks[1], 10) || 0) : 0;
    const u = absUrl(toks[0], base);
    if (u && w >= bestW) {
      bestW = w;
      best = u;
    }
  });
  return best;
}

function firstImgSrc(block, base, preferHighRes) {
  const imgRe = /<img\b[^>]*>/gi;
  let m;
  while ((m = imgRe.exec(String(block || '')))) {
    const tag = m[0];
    const srcset = attrOf(tag, 'data-srcset') || attrOf(tag, 'srcset');
    const hi = preferHighRes ? bestSrcsetUrl(srcset, base) : '';
    const cand = hi || attrOf(tag, 'data-src') || attrOf(tag, 'data-lazy-src') || attrOf(tag, 'data-original') || attrOf(tag, 'src');
    const u = absUrl(cand, base);
    if (u && !/pixel|spacer|1x1|avatar|logo|icon|pdfroom3\.svg|blank\.gif/i.test(u)) return u;
  }
  return '';
}

/* ---------------------------------------------------------------- adapters */

function parsePdfRoomCards(html, base, limit) {
  const items = [];
  const seen = new Set();
  const cardRe = /<div class="flex flex-col md:flex-row">([\s\S]*?)(?=<div class="flex flex-col md:flex-row">|<nav role="navigation"|<footer|$)/gi;
  let m;
  while ((m = cardRe.exec(html)) && items.length < (limit || 30)) {
    const block = m[1];
    const lm = /<a\b[^>]*href="(https?:\/\/pdfroom\.com\/books\/[^"]+)"[^>]*title="([^"]*)"/i.exec(block)
      || /<a\b[^>]*href="([^"]*\/books\/[^"]+)"[^>]*>[\s\S]*?<h4[^>]*>([\s\S]*?)<\/h4>/i.exec(block)
      || /<a\b[^>]*href="([^"]*\/books\/[^"]+)"[^>]*>/i.exec(block);
    if (!lm) continue;
    const itemUrl = absUrl(lm[1], base);
    if (!itemUrl || seen.has(itemUrl)) continue;
    const h4M = /<h4[^>]*>([\s\S]*?)<\/h4>/i.exec(block);
    const title = stripTags(h4M ? h4M[1] : (lm[2] || ''));
    if (!title || title.length < 2) continue;
    seen.add(itemUrl);

    const cover = firstImgSrc(block, base, false);
    const tagMatches = [...block.matchAll(/category\/[^"]+">\s*\+?\s*([^<]+)<\/a>/gi)].map((x) => stripTags(x[1]));
    const metaM = /text-gray-(?:500|600|700|800|900)[^>]*>([\s\S]*?)<\/p>/i.exec(block);
    const meta = metaM ? stripTags(metaM[1]).replace(/\s*·\s*Submitted by.*$/i, '').replace(/\s*•\s*Submitted by.*$/i, '').trim() : tagMatches.slice(0, 3).join(' · ');

    items.push({
      id: Buffer.from(itemUrl).toString('base64url'),
      source: 'pdfroom',
      sourceName: 'PDF Room',
      title: title.slice(0, 140),
      slug: extractSlug(itemUrl),
      author: '',
      cover,
      url: itemUrl,
      format: 'PDF',
      formats: ['PDF'],
      tags: tagMatches,
      desc: stripTags(block).slice(0, 220),
      genre: meta || tagMatches.slice(0, 3).join(' · ') || 'PDF · PDF Room',
      ref: base + '/'
    });
  }
  return items;
}

async function browsePdfRoom(q, page, adult, category) {
  const p = Math.max(1, Number(page) || 1);
  const base = 'https://pdfroom.com';
  const cat = String(category || '').toLowerCase().trim();

  if (adult) {
    if (q) {
      const searchUrl = base + '/search?query=' + encodeURIComponent(q) + (p > 1 ? ('&page=' + p) : '');
      const html = await fetchHtml(searchUrl, base + '/');
      let list = parsePdfRoomCards(html, base, 30);
      const adultFiltered = list.filter((it) => isAdultEntry(it));
      if (adultFiltered.length >= 2) return adultFiltered;
      return list;
    }
    const targetCat = PDFROOM_ADULT_CATS.find((c) => c.id === cat || ('pdfroom-' + c.id) === cat);
    if (targetCat) {
      const html = await fetchHtml(base + targetCat.path + '?page=' + p, base + '/');
      return parsePdfRoomCards(html, base, 30).map((it) => Object.assign(it, {
        genre: targetCat.label + (it.genre ? (' · ' + it.genre) : ''),
        adult: true
      }));
    }
    const settled = await Promise.allSettled(
      PDFROOM_ADULT_CATS.map(async (c) => {
        const html = await fetchHtml(base + c.path + '?page=' + p, base + '/');
        return parsePdfRoomCards(html, base, 14).map((it) => Object.assign(it, {
          genre: c.label + (it.genre ? (' · ' + it.genre) : ''),
          adult: true
        }));
      })
    );
    const merged = [];
    const seen = new Set();
    const lists = settled.map((r) => (r.status === 'fulfilled' ? r.value : []));
    for (let i = 0; i < 14; i++) {
      for (let k = 0; k < lists.length; k++) {
        const it = lists[k][i];
        if (it && !seen.has(it.url)) {
          seen.add(it.url);
          merged.push(it);
        }
      }
    }
    return merged;
  }

  let url = base + '/';
  if (q) {
    url = base + '/search?query=' + encodeURIComponent(q) + (p > 1 ? ('&page=' + p) : '');
  } else if (PDFROOM_NORMAL_CATS.includes(cat)) {
    url = base + '/category/' + cat + '?page=' + p;
  } else if (p > 1) {
    const rotCat = PDFROOM_NORMAL_CATS[(p - 2) % PDFROOM_NORMAL_CATS.length];
    const catPage = Math.floor((p - 2) / PDFROOM_NORMAL_CATS.length) + 1;
    url = base + '/category/' + rotCat + '?page=' + catPage;
  }
  const html = await fetchHtml(url, base + '/');
  return parsePdfRoomCards(html, base, 30).filter((it) => !isAdultEntry(it));
}

async function detailPdfRoom(bookUrl) {
  const base = 'https://pdfroom.com';
  const html = await fetchHtml(bookUrl, base + '/', {
    clickSelector: 'button[data-adult-confirm], form[action*="adult"] button, button.adult-continue'
  });
  const title = stripTags((/<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html) || [])[1] || '').replace(/\s*\(PDF\)\s*$/i, '').trim() || 'Book';
  const author = stripTags((/<h2[^>]*class="[^"]*break-words[^"]*text-xs[^"]*"[^>]*>([\s\S]*?)<\/h2>/i.exec(html) || [])[1] || '');
  const imgM = /<img[^>]+src="(https:\/\/imgproxy\d*\.pdfroom\.com\/[^"]+)"/i.exec(html);
  const cover = imgM ? decodeHtml(imgM[1]) : firstImgSrc(html, base, false);
  const descM = /<meta\s+name="description"\s+content="([^"]+)"/i.exec(html);
  const desc = descM ? decodeHtml(descM[1]) : '';

  const files = [];
  const seenFiles = new Set();
  const addFile = (u, ref, method) => {
    if (!u || seenFiles.has(u) || BAD_EXT_RE.test(u)) return;
    seenFiles.add(u);
    files.push({ format: 'PDF', method: method || 'GET', url: u, referer: ref || bookUrl });
  };

  // 1. Reader embed hash carries the exact signed openpdfs.org PDF URL
  const readerRe = /edit\?mode=reader#source=([^"'&\s<>]+)/gi;
  let rm;
  while ((rm = readerRe.exec(html))) {
    try {
      const dec = decodeURIComponent(decodeHtml(rm[1]));
      if (/^https?:\/\//i.test(dec)) addFile(dec, 'https://app.pdfroom.com/', 'GET');
    } catch (e) {}
  }

  // 2. Direct openpdfs.org or .pdf links inside HTML
  const directRe = /https?:\/\/(?:f\.)?openpdfs\.org\/[^"'&\s<>]+\.pdf(?:\?[^"'&\s<>]*)?/gi;
  let dm;
  while ((dm = directRe.exec(decodeHtml(html)))) {
    addFile(dm[0], 'https://app.pdfroom.com/', 'GET');
  }

  // 3. Deterministic ID fallback from /books/<slug>/<bookId>
  const idM = /\/books\/[^/]+\/([A-Za-z0-9_-]{6,24})(?:[/?#]|$)/.exec(bookUrl);
  if (idM && idM[1]) {
    addFile('https://f.openpdfs.org/' + idM[1] + '.pdf', 'https://app.pdfroom.com/', 'GET');
  }

  // 4. Hidden Electron window click-capture fallback
  files.push({
    format: 'PDF',
    method: 'CAPTURE',
    url: bookUrl,
    referer: bookUrl,
    triggerJs: '(function(){try{var a=document.querySelector("a[href*=\\"/download\\"],a[href*=\\"openpdfs.org\\"],a[href*=\\"mode=reader\\"]");if(a)a.click();}catch(e){}})()'
  });

  return {
    source: 'pdfroom',
    sourceName: 'PDF Room',
    id: Buffer.from(bookUrl).toString('base64url'),
    url: bookUrl,
    title,
    author,
    cover,
    desc,
    format: 'PDF',
    formats: ['PDF'],
    files,
    ref: bookUrl
  };
}

function parsePdfDriveCards(html, base) {
  const baseRoot = base || 'https://pdfdrive.com.co';
  const items = [];
  const seen = new Set();
  const cardRe = /<div class="bav bav1">([\s\S]*?)(?=<div class="bav bav1">|<div class="paginador"|<footer|$)/gi;
  let m;
  while ((m = cardRe.exec(String(html || ''))) && items.length < 36) {
    const block = m[1];
    const lm = /<a\b[^>]*href="(https:\/\/pdfdrive\.com\.co\/[^"]+)"[^>]*title="([^"]*)"/i.exec(block)
      || /<a\b[^>]*href="([^"]+)"/i.exec(block);
    if (!lm) continue;
    const itemUrl = absUrl(lm[1], baseRoot);
    if (!itemUrl || seen.has(itemUrl) || /\/category\/|\/tag\//i.test(itemUrl)) continue;
    seen.add(itemUrl);
    const spanT = /<span class="title">([\s\S]*?)<\/span>/i.exec(block);
    const title = stripTags(spanT ? spanT[1] : (lm[2] || '')).replace(/\s+PDF$/i, '').trim();
    if (!title) continue;
    const cover = firstImgSrc(block, baseRoot, true);
    items.push({
      id: Buffer.from(itemUrl).toString('base64url'),
      source: 'pdfdrive',
      sourceName: 'PDF Drive',
      title,
      slug: extractSlug(itemUrl),
      author: '',
      cover,
      url: itemUrl,
      desc: stripTags(block).slice(0, 220),
      format: 'PDF',
      formats: ['PDF'],
      genre: 'PDF · PDF Drive',
      ref: baseRoot + '/'
    });
  }
  return items;
}

async function browsePdfDrive(q, page, adult) {
  const p = Math.max(1, Number(page) || 1);
  const base = 'https://pdfdrive.com.co';
  const queryText = q || (adult ? 'erotica romance' : '');
  let url = base + '/';
  if (queryText) {
    url = p === 1
      ? (base + '/?s=' + encodeURIComponent(queryText))
      : (base + '/page/' + p + '/?s=' + encodeURIComponent(queryText));
  } else if (p > 1) {
    url = base + '/page/' + p + '/';
  }
  const html = await fetchHtml(url, base + '/');
  return parsePdfDriveCards(html, base);
}

async function detailPdfDrive(bookUrl) {
  const base = 'https://pdfdrive.com.co';
  const html = await fetchHtml(bookUrl, base + '/');
  const title = stripTags((/<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html) || [])[1] || '').replace(/\s+PDF$/i, '').trim() || 'Book';
  const imgBox = html.match(/<div class="image-single">([\s\S]{0,1500})/i);
  const cover = firstImgSrc((imgBox && imgBox[1]) || html, base, true);
  const desc = stripTags((/<div class="entry">([\s\S]{0,2500})/i.exec(html) || [])[1] || '').slice(0, 500);
  const files = [];
  const seenFiles = new Set();
  const pushFile = (u, ref, method) => {
    if (!u || seenFiles.has(u) || BAD_EXT_RE.test(u) || /telegram|t\.me|asmonfernor|facebook|twitter|whatsapp/i.test(u)) return;
    seenFiles.add(u);
    files.push({ format: /\.epub/i.test(u) ? 'EPUB' : 'PDF', method: method || 'GET', url: u, referer: ref || bookUrl });
  };

  // Direct .pdf links embedded on book page itself
  const pagePdfRe = /href="(https?:\/\/[^"]+\.(?:pdf|epub)[^"]*)"/gi;
  let pm;
  while ((pm = pagePdfRe.exec(html))) {
    pushFile(absUrl(pm[1], base), bookUrl, 'GET');
  }

  const dlPageUrl = bookUrl.replace(/\?.*$/, '') + '?download=links&opt=1';
  try {
    const dlHtml = await fetchHtml(dlPageUrl, bookUrl);
    const listBox = (/id="list-downloadlinks"[\s\S]{0,2500}/i.exec(dlHtml) || [])[0] || '';
    const linkRe = /href="([^"]+)"/gi;
    let lm;
    while ((lm = linkRe.exec(listBox))) {
      pushFile(absUrl(lm[1], base), dlPageUrl, 'GET');
    }
    const directRe = /href="(https?:\/\/pdfdrive\.com\.co\/wp-content\/[^"]+\.(?:pdf|epub)[^"]*)"/gi;
    let dm;
    while ((dm = directRe.exec(dlHtml))) {
      pushFile(absUrl(dm[1], base), dlPageUrl, 'GET');
    }
  } catch (e) {}

  files.push({
    format: 'PDF',
    method: 'CAPTURE',
    url: dlPageUrl,
    referer: bookUrl,
    triggerJs: '(function(){try{var a=document.querySelector("#list-downloadlinks a, a.downloadAPK, a[href*=\\".pdf\\"]");if(a)a.click();}catch(e){}})()'
  });

  return {
    source: 'pdfdrive',
    sourceName: 'PDF Drive',
    id: Buffer.from(bookUrl).toString('base64url'),
    url: bookUrl,
    title,
    author: '',
    cover,
    desc,
    format: 'PDF',
    formats: ['PDF'],
    files,
    ref: bookUrl
  };
}

function parseOceanOfPdfCards(html, base) {
  const baseRoot = base || 'https://oceanofpdf.com';
  const items = [];
  const seen = new Set();
  const artRe = /<article\b[^>]*>([\s\S]*?)<\/article>/gi;
  let m;
  while ((m = artRe.exec(String(html || ''))) && items.length < 24) {
    const block = m[1];
    const linkM = /<h[1-4][^>]*class="[^"]*entry-title[^"]*"[^>]*>[\s\S]*?<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block)
      || /<a\b[^>]*rel="bookmark"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!linkM) continue;
    const itemUrl = absUrl(linkM[1], baseRoot);
    if (!itemUrl || seen.has(itemUrl)) continue;
    seen.add(itemUrl);
    const rawTitle = stripTags(linkM[2]).replace(/^\[(?:PDF|EPUB)[^\]]*\]\s*/i, '').trim();
    if (!rawTitle) continue;
    const cover = firstImgSrc(block, baseRoot, true);
    const fmts = /\bEPUB\b/i.test(block) ? ['PDF', 'EPUB'] : ['PDF'];
    const authM = /Author:\s*<[^>]*>([^<]+)</i.exec(block) || /by\s+<a[^>]*>([^<]+)</i.exec(block);
    items.push({
      id: Buffer.from(itemUrl).toString('base64url'),
      source: 'oceanofpdf',
      sourceName: 'OceanofPDF',
      title: rawTitle,
      slug: extractSlug(itemUrl),
      author: authM ? stripTags(authM[1]) : '',
      cover,
      url: itemUrl,
      desc: stripTags(block).slice(0, 220),
      format: fmts[0],
      formats: fmts,
      genre: 'Book · OceanofPDF',
      ref: baseRoot + '/'
    });
  }
  return items;
}

async function browseOceanOfPdf(q, page, adult) {
  const p = Math.max(1, Number(page) || 1);
  const base = 'https://oceanofpdf.com';
  const queryText = q || (adult ? 'erotica romance' : '');
  const url = queryText
    ? (base + '/page/' + p + '/?s=' + encodeURIComponent(queryText))
    : (p > 1 ? (base + '/recently-added/page/' + p + '/') : (base + '/'));
  const html = await fetchHtml(url, base + '/');
  return parseOceanOfPdfCards(html, base);
}

async function detailOceanOfPdf(bookUrl) {
  const base = 'https://oceanofpdf.com';
  const html = await fetchHtml(bookUrl, base + '/');
  const titleM = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html);
  const title = stripTags(titleM ? titleM[1] : '').replace(/^\[(?:PDF|EPUB)[^\]]*\]\s*/i, '').trim() || 'Book';
  const contentBlock = (html.match(/<div[^>]*class="[^"]*entry-content[^"]*"[\s\S]{0,6000}/i) || [])[0] || html;
  const cover = firstImgSrc(contentBlock, bookUrl, true);
  const desc = stripTags((/<div[^>]*class="[^"]*entry-content[^"]*"[^>]*>([\s\S]{0,3000})/i.exec(html) || [])[1] || '').slice(0, 500);
  const files = [];
  const formRe = /<form\b([^>]*)action="([^"]*Fetching_Resource\.php[^"]*)"[^>]*>([\s\S]*?)<\/form>/gi;
  let fm;
  while ((fm = formRe.exec(html))) {
    const actionUrl = absUrl(fm[2], bookUrl);
    const inputs = {};
    const inpRe = /<input\b[^>]*>/gi;
    let im;
    while ((im = inpRe.exec(fm[3]))) {
      const name = attrOf(im[0], 'name');
      const val = attrOf(im[0], 'value');
      if (name) inputs[name] = val;
    }
    const fmt = /\.epub/i.test(String(inputs.filename || inputs.file || '')) ? 'EPUB' : 'PDF';
    files.push({ format: fmt, method: 'POST', url: actionUrl, formFields: inputs, referer: bookUrl });
  }
  files.push({
    format: (files[0] && files[0].format) || 'PDF',
    method: 'CAPTURE',
    url: bookUrl,
    referer: bookUrl,
    triggerJs: '(function(){try{var f=document.querySelector("form[action*=\\"Fetching_Resource\\"]");if(f){var b=f.querySelector("input[type=submit],button");if(b)b.click();else f.submit();}}catch(e){}})()'
  });
  return {
    source: 'oceanofpdf',
    sourceName: 'OceanofPDF',
    id: Buffer.from(bookUrl).toString('base64url'),
    url: bookUrl,
    title,
    author: '',
    cover,
    desc,
    format: (files[0] && files[0].format) || 'PDF',
    formats: files.length ? Array.from(new Set(files.map((f) => f.format))) : ['PDF'],
    files,
    ref: bookUrl
  };
}

function parseReadAnyBookCards(html, base) {
  const items = [];
  const seen = new Set();
  const cardRe = /<(?:div|li|article)\b[^>]*class="[^"]*(?:book|item|preview|thumb|card)[^"]*"[^>]*>([\s\S]*?)<\/(?:div|li|article)>/gi;
  let m;
  while ((m = cardRe.exec(html)) && items.length < 30) {
    const block = m[1];
    const lm = /<a\b[^>]*href="([^"]*(?:\/ebook|\/book|\/read|\/en\/)[^"]*)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!lm) continue;
    const itemUrl = absUrl(lm[1], base);
    if (!itemUrl || seen.has(itemUrl) || /\/(?:login|register|genre|category|author)\/?$/i.test(itemUrl)) continue;
    const hT = /<h[1-5][^>]*>([\s\S]*?)<\/h[1-5]>/i.exec(block) || /class="[^"]*title[^"]*"[^>]*>([\s\S]*?)<\//i.exec(block);
    const title = stripTags(hT ? hT[1] : (attrOf(lm[0], 'title') || lm[2]));
    if (!title || title.length < 2) continue;
    seen.add(itemUrl);
    const authM = /class="[^"]*author[^"]*"[^>]*>([\s\S]*?)<\//i.exec(block);
    items.push({
      id: Buffer.from(itemUrl).toString('base64url'),
      source: 'readanybook',
      sourceName: 'ReadAnyBook',
      title: title.slice(0, 140),
      slug: extractSlug(itemUrl),
      author: authM ? stripTags(authM[1]) : '',
      cover: firstImgSrc(block, base, true),
      url: itemUrl,
      desc: stripTags(block).slice(0, 220),
      format: 'EPUB',
      formats: ['EPUB', 'PDF', 'HTML'],
      genre: 'Book · ReadAnyBook',
      ref: base
    });
  }
  return items;
}

async function browseReadAnyBook(q, page, adult) {
  const p = Math.max(1, Number(page) || 1);
  const queryText = q || (adult ? 'erotica' : '');
  const targets = queryText
    ? [
        { base: 'https://lib.readanybook.com/en/', url: 'https://lib.readanybook.com/en/search?q=' + encodeURIComponent(queryText) + (p > 1 ? ('&page=' + p) : '') },
        { base: 'https://www.readanybook.com/en/', url: 'https://www.readanybook.com/en/search?q=' + encodeURIComponent(queryText) + (p > 1 ? ('&page=' + p) : '') }
      ]
    : [
        { base: 'https://lib.readanybook.com/en/', url: 'https://lib.readanybook.com/en/' + (p > 1 ? ('?page=' + p) : '') },
        { base: 'https://www.readanybook.com/en/', url: 'https://www.readanybook.com/en/' + (p > 1 ? ('?page=' + p) : '') }
      ];

  /* Probe mirrors sequentially to avoid triggering concurrent Cloudflare Turnstiles. */
  let lastErr = null;
  let blockedErr = null;
  for (const t of targets) {
    try {
      const html = await fetchHtml(t.url, t.base, { timeoutMs: CF_SOURCE_TIMEOUT_MS });
      const list = parseReadAnyBookCards(html, new URL(t.base).origin);
      if (list.length) return list;
      lastErr = new Error('ReadAnyBook returned 0 cards');
    } catch (err) {
      if (err && err.blocked && !blockedErr) blockedErr = err;
      if (!lastErr) lastErr = err;
    }
  }
  if (blockedErr) throw blockedErr;
  if (lastErr) throw lastErr;
  return [];
}

function extractReadAnyBookChapters(html, pageUrl) {
  const cleanHtml = String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<(?:nav|header|footer|aside|form)[\s\S]*?<\/(?:nav|header|footer|aside|form)>/gi, '');
  const hM = /<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/i.exec(cleanHtml);
  const mainM = /<(?:article|main)\b[^>]*>([\s\S]*?)<\/(?:article|main)>/i.exec(cleanHtml)
    || /<div\b[^>]*class="[^"]*(?:reader|chapter|content|text-box|book-text|page-text)[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(cleanHtml);
  const rawSection = mainM ? mainM[1] : cleanHtml;
  const paragraphs = [...rawSection.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
    .map((m) => stripTags(m[1]))
    .filter((t) => t.length >= 25 && !/sign in|create account|login|cookie policy/i.test(t));
  if (paragraphs.length < 2) return [];
  const chapters = [];
  const chunkSize = 18;
  for (let i = 0; i < paragraphs.length; i += chunkSize) {
    chapters.push({
      no: chapters.length + 1,
      title: (chapters.length === 0 && hM ? stripTags(hM[1]) : '') || ('Section ' + (chapters.length + 1)),
      text: paragraphs.slice(i, i + chunkSize).join('\n\n')
    });
  }
  return chapters;
}

function buildHtmlBookBundle(title, author, chapters) {
  const safeTitle = escapeHtml(title || 'Book');
  const safeAuthor = escapeHtml(author || 'ReadAnyBook');
  const body = (chapters || []).map((c) => {
    const paras = String(c.text || '').split(/\n{2,}/).filter(Boolean).map((p) => '<p>' + escapeHtml(p) + '</p>').join('\n');
    return '<section data-chapter="' + Number(c.no || 1) + '"><h2>' + escapeHtml(c.title || 'Chapter') + '</h2>\n' + paras + '</section>';
  }).join('\n');
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>' + safeTitle + '</title></head><body><h1>' + safeTitle + '</h1><p class="author">' + safeAuthor + '</p>' + body + '</body></html>';
}

async function detailReadAnyBook(bookUrl) {
  const origin = (() => { try { return new URL(bookUrl).origin; } catch (e) { return 'https://lib.readanybook.com'; } })();
  const html = await fetchHtml(bookUrl, origin + '/en/');
  const title = stripTags((/<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html) || [])[1] || '') || 'Book';
  const authM = /class="[^"]*author[^"]*"[^>]*>([\s\S]*?)<\//i.exec(html);
  const author = authM ? stripTags(authM[1]) : '';
  const cover = firstImgSrc(html, origin, true);
  const desc = stripTags((/<div[^>]*class="[^"]*(?:desc|summary|synopsis|about)[^"]*"[^>]*>([\s\S]{0,2500})/i.exec(html) || [])[1] || '').slice(0, 500);
  const files = [];
  const seen = new Set();
  const linkRe = /<a\b[^>]*href="([^"]*(?:\.pdf|\.epub|\/download\/[^"]*|\/read\/[^"]*))"[^>]*>([\s\S]*?)<\/a>/gi;
  let lm;
  while ((lm = linkRe.exec(html))) {
    const fu = absUrl(lm[1], bookUrl);
    if (!fu || seen.has(fu) || BAD_EXT_RE.test(fu)) continue;
    seen.add(fu);
    const fmt = /\.epub/i.test(fu + ' ' + lm[2]) ? 'EPUB' : /\.pdf/i.test(fu + ' ' + lm[2]) ? 'PDF' : 'HTML';
    files.push({ format: fmt, method: 'GET', url: fu, referer: bookUrl });
  }
  if (!files.some((f) => f.format === 'HTML')) {
    files.push({ format: 'HTML', method: 'SCRAPE', url: bookUrl, referer: bookUrl });
  }
  return {
    source: 'readanybook',
    sourceName: 'ReadAnyBook',
    id: Buffer.from(bookUrl).toString('base64url'),
    url: bookUrl,
    title,
    author,
    cover,
    desc,
    format: (files[0] && files[0].format) || 'EPUB',
    formats: files.length ? Array.from(new Set(files.map((f) => f.format))) : ['EPUB', 'HTML'],
    files,
    ref: bookUrl
  };
}

const ADAPTER_MAP = {
  pdfroom: { browse: browsePdfRoom, detail: detailPdfRoom },
  pdfdrive: { browse: browsePdfDrive, detail: detailPdfDrive },
  oceanofpdf: { browse: browseOceanOfPdf, detail: detailOceanOfPdf },
  readanybook: { browse: browseReadAnyBook, detail: detailReadAnyBook }
};

function resolveSourceAndCategory(rawSource, rawCategory) {
  let src = String(rawSource || 'all').toLowerCase().trim() || 'all';
  let cat = String(rawCategory || '').toLowerCase().trim();
  if (src === 'pdfroom-porn' || src === 'porn-comics') { src = 'pdfroom'; cat = 'porn-comics'; }
  else if (src === 'pdfroom-erotica' || src === 'erotica') { src = 'pdfroom'; cat = 'erotica'; }
  else if (src === 'pdfroom-velamma' || src === 'velamma') { src = 'pdfroom'; cat = 'velamma'; }
  return { src, cat };
}

async function browse(opts) {
  const o = opts || {};
  const mapped = resolveSourceAndCategory(o.source, o.category);
  const src = mapped.src;
  const category = mapped.cat;
  const q = String(o.q || '').trim();
  const page = Math.max(1, Number(o.page) || 1);
  const adult = String(o.adult || '0') === '1' || o.adult === true;

  if (q && !adult && NSFW_BOOK_RE.test(q)) {
    return { ok: true, source: src, category, q, page, adult: false, hasMore: false, items: [], sources: [] };
  }

  const key = src + '|' + category + '|' + q.toLowerCase() + '|' + page + '|' + (adult ? '1' : '0');
  const cached = browseCache.get(key);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return cached.data;
  }

  const targetList = src === 'all'
    ? (adult ? ['pdfroom', 'oceanofpdf', 'readanybook'] : PROVIDERS.map((p) => p.id))
    : (ADAPTER_MAP[src] ? [src] : ['pdfroom']);
  const resultsById = new Map();
  let dlTimer = null;

  const jobs = Promise.allSettled(targetList.map(async (id) => {
    try {
      const list = await ADAPTER_MAP[id].browse(q, page, adult, id === 'pdfroom' ? category : '');
      resultsById.set(id, { id, ok: true, count: list.length, items: list });
    } catch (err) {
      resultsById.set(id, {
        id,
        ok: false,
        blocked: !!(err && err.blocked),
        count: 0,
        error: err ? String(err.message || err) : 'unavailable',
        items: []
      });
    }
  }));

  await Promise.race([
    jobs,
    new Promise((resolve) => { dlTimer = setTimeout(resolve, HARD_BROWSE_DEADLINE_MS); })
  ]);
  if (dlTimer) clearTimeout(dlTimer);

  const listsById = [];
  const sources = [];
  for (const id of targetList) {
    const entry = resultsById.get(id);
    if (entry) {
      sources.push({
        id: entry.id,
        ok: entry.ok,
        blocked: !!entry.blocked,
        verifyUrl: entry.blocked ? verifyUrlFor(entry.id) : '',
        count: entry.count,
        error: entry.error || ''
      });
      if (Array.isArray(entry.items) && entry.items.length) listsById.push(entry.items);
    } else {
      const vUrl = verifyUrlFor(id);
      sources.push({ id, ok: false, blocked: !!vUrl, verifyUrl: vUrl, count: 0, error: 'timeout' });
    }
  }

  // Round-robin interleave across reachable sources in "All Books" so no single source dominates row 1
  const rawItems = [];
  const maxLen = listsById.reduce((mx, arr) => Math.max(mx, arr.length), 0);
  for (let i = 0; i < maxLen; i++) {
    for (let k = 0; k < listsById.length; k++) {
      if (listsById[k][i]) rawItems.push(listsById[k][i]);
    }
  }

  const seenUrls = new Set();
  const items = [];
  for (const it of rawItems) {
    if (!it || !it.url || seenUrls.has(it.url)) continue;
    const nsfw = isAdultEntry(it);
    if (!adult && nsfw) continue;
    seenUrls.add(it.url);
    items.push(Object.assign({}, it, { adult: !!adult }));
  }

  const blockedEntry = sources.find((s) => s.blocked && s.verifyUrl);
  const hasMore = items.length >= 6;
  const data = {
    ok: true,
    source: src,
    category,
    q,
    page,
    adult,
    hasMore,
    blocked: !!(src !== 'all' && blockedEntry),
    verifyUrl: (src !== 'all' && blockedEntry) ? blockedEntry.verifyUrl : '',
    items,
    sources
  };
  if (items.length > 0) browseCache.set(key, { ts: Date.now(), data });
  return data;
}

function clearCache(sourceId) {
  const s = String(sourceId || '').toLowerCase().trim();
  if (!s) {
    browseCache.clear();
    detailCache.clear();
    return;
  }
  for (const k of Array.from(browseCache.keys())) {
    if (k.startsWith(s + '|') || k.startsWith('all|')) browseCache.delete(k);
  }
  for (const k of Array.from(detailCache.keys())) {
    if (k.startsWith(s + '|')) detailCache.delete(k);
  }
}

function parseCardsForSource(src, html, pageUrl) {
  const s = String(src || '').toLowerCase();
  const origin = (() => {
    try { return new URL(String(pageUrl || '')).origin; } catch (e) { return ''; }
  })();
  if (s === 'pdfroom') return parsePdfRoomCards(html, origin || 'https://pdfroom.com', 30);
  if (s === 'pdfdrive') return parsePdfDriveCards(html, origin || 'https://pdfdrive.com.co');
  if (s === 'oceanofpdf') return parseOceanOfPdfCards(html, origin || 'https://oceanofpdf.com');
  if (s === 'readanybook') return parseReadAnyBookCards(html, origin || 'https://lib.readanybook.com');
  return [];
}

function ingestVerifiedHtml(sourceId, html, pageUrl, opts) {
  const o = opts || {};
  const mapped = resolveSourceAndCategory(sourceId, o.category);
  const src = mapped.src === 'all' ? 'oceanofpdf' : mapped.src;
  const adult = String(o.adult || '0') === '1' || o.adult === true;
  if (!html || typeof html !== 'string') {
    return { ok: false, source: src, category: mapped.cat, items: [], count: 0 };
  }
  const parsed = parseCardsForSource(src, html, pageUrl);
  const items = [];
  const seen = new Set();
  for (const it of parsed) {
    if (!it || !it.url || seen.has(it.url)) continue;
    const nsfw = isAdultEntry(it);
    if (!adult && nsfw) continue;
    seen.add(it.url);
    items.push(Object.assign({}, it, { adult: !!adult }));
  }
  if (items.length > 0) {
    const payload = {
      ok: true,
      source: src,
      category: mapped.cat,
      q: '',
      page: 1,
      adult,
      hasMore: items.length >= 6,
      blocked: false,
      verifyUrl: '',
      items,
      sources: [{ id: src, ok: true, blocked: false, verifyUrl: '', count: items.length, error: '' }]
    };
    const key = src + '|' + mapped.cat + '||1|' + (adult ? '1' : '0');
    browseCache.set(key, { ts: Date.now(), data: payload });
    if (mapped.cat) {
      browseCache.set(src + '|||1|' + (adult ? '1' : '0'), { ts: Date.now(), data: Object.assign({}, payload, { category: '' }) });
    }
  } else {
    clearCache(src);
  }
  return { ok: true, source: src, category: mapped.cat, adult, items, count: items.length };
}

async function detail(opts) {
  const o = opts || {};
  const mapped = resolveSourceAndCategory(o.source, o.category);
  const src = mapped.src === 'all' ? 'pdfroom' : mapped.src;
  const bookUrl = String(o.url || '').trim();
  const adult = String(o.adult || '0') === '1' || o.adult === true;
  if (!/^https?:\/\//i.test(bookUrl)) throw new Error('Book URL is required');
  if (!adult && (NSFW_BOOK_RE.test(bookUrl) || NSFW_BOOK_RE.test(extractSlug(bookUrl)))) {
    throw Object.assign(new Error('Restricted title'), { restricted: true });
  }
  const key = src + '|' + bookUrl;
  const cached = detailCache.get(key);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    if (!adult && isAdultEntry(cached.data)) throw Object.assign(new Error('Restricted title'), { restricted: true });
    return cached.data;
  }

  const adapter = ADAPTER_MAP[src] || ADAPTER_MAP.pdfroom;
  const data = await adapter.detail(bookUrl);
  detailCache.set(key, { ts: Date.now(), data });
  if (!adult && isAdultEntry(data)) {
    throw Object.assign(new Error('Restricted title'), { restricted: true });
  }
  return data;
}

/* Pure Node zlib ZIP + EPUB XHTML chapter extractor */
function readZipEntries(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  let eocdOff = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 65558); i--) {
    if (b.readUInt32LE(i) === 0x06054b50) { eocdOff = i; break; }
  }
  if (eocdOff < 0) return new Map();
  const cdSize = b.readUInt32LE(eocdOff + 12);
  const cdOff = b.readUInt32LE(eocdOff + 16);
  const map = new Map();
  let off = cdOff;
  const end = Math.min(b.length, cdOff + cdSize);
  while (off + 46 <= end && b.readUInt32LE(off) === 0x02014b50) {
    const method = b.readUInt16LE(off + 10);
    const compSize = b.readUInt32LE(off + 20);
    const nameLen = b.readUInt16LE(off + 28);
    const extraLen = b.readUInt16LE(off + 30);
    const commLen = b.readUInt16LE(off + 32);
    const localOff = b.readUInt32LE(off + 42);
    const name = b.subarray(off + 46, off + 46 + nameLen).toString('utf8');
    map.set(name, { method, compSize, localOff });
    off += 46 + nameLen + extraLen + commLen;
  }
  const readEntry = (name) => {
    const e = map.get(name);
    if (!e || e.localOff + 30 > b.length || b.readUInt32LE(e.localOff) !== 0x04034b50) return null;
    const ln = b.readUInt16LE(e.localOff + 26);
    const le = b.readUInt16LE(e.localOff + 28);
    const start = e.localOff + 30 + ln + le;
    const raw = b.subarray(start, Math.min(b.length, start + e.compSize));
    if (e.method === 0) return raw;
    if (e.method === 8) return zlib.inflateRawSync(raw);
    return null;
  };
  return { names: Array.from(map.keys()), read: readEntry };
}

function validateFileBufferHeader(buf, url, contentType, contentDisposition) {
  const rawName = String(contentDisposition || '') + ' ' + String(url || '');
  if (BAD_EXT_RE.test(rawName)) {
    return { ok: false, reason: 'Blocked executable file extension' };
  }
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  if (!b.length) return { ok: false, reason: 'Empty file payload' };

  let start = 0;
  while (start < Math.min(16, b.length) && (b[start] === 0x20 || b[start] === 0x09 || b[start] === 0x0a || b[start] === 0x0d || b[start] === 0xef || b[start] === 0xbb || b[start] === 0xbf)) {
    start++;
  }
  const slice = b.subarray(start, Math.min(b.length, start + 64));
  const headStr = slice.toString('latin1');
  if (headStr.startsWith('%PDF-')) {
    return { ok: true, format: 'pdf', mime: 'application/pdf' };
  }
  if (b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04) {
    const zip = readZipEntries(b);
    if (zip && Array.isArray(zip.names)) {
      const badEntry = zip.names.find((n) => ZIP_EXEC_RE.test(String(n || '').trim()));
      if (badEntry) {
        return { ok: false, reason: 'Blocked executable entry inside archive: ' + badEntry };
      }
    }
    return { ok: true, format: 'epub', mime: 'application/epub+zip' };
  }
  const lower = headStr.toLowerCase().trimStart();
  if (/^(?:<!doctype|<html|\{"|rate limit|error)/i.test(lower) || /text\/html/i.test(String(contentType || ''))) {
    return { ok: false, reason: 'Upstream returned HTML/text instead of a valid PDF or EPUB' };
  }
  return { ok: false, reason: 'Invalid book magic header (expected PDF or EPUB)' };
}

function getCachedFile(cacheKey) {
  const hit = fileCache.get(cacheKey);
  if (!hit) return null;
  if (Date.now() - hit.ts > FILE_CACHE_TTL_MS) {
    fileCache.delete(cacheKey);
    return null;
  }
  return hit.data;
}

function setCachedFile(cacheKey, data) {
  if (!data || !data.buf) return;
  if (fileCache.size >= 3) {
    const oldest = fileCache.keys().next().value;
    if (oldest) fileCache.delete(oldest);
  }
  fileCache.set(cacheKey, { ts: Date.now(), data });
}

async function resolveAndFetchBook(opts) {
  const o = opts || {};
  const mapped = resolveSourceAndCategory(o.source, o.category);
  const src = mapped.src === 'all' ? 'pdfroom' : mapped.src;
  const targetUrl = String(o.url || '').trim();
  const wantFmt = String(o.format || '').toUpperCase();
  if (!/^https?:\/\//i.test(targetUrl)) throw new Error('Book URL is required');

  const cacheKey = src + '|' + wantFmt + '|' + targetUrl;
  const cached = getCachedFile(cacheKey);
  if (cached) return cached;

  const candidates = [];
  if (/\.(?:pdf|epub)(?:[?#]|$)/i.test(targetUrl) || /Fetching_Resource\.php|openpdfs\.org/i.test(targetUrl)) {
    candidates.push({ url: targetUrl, method: 'GET', format: /\.epub/i.test(targetUrl) ? 'EPUB' : 'PDF', referer: targetUrl });
  }
  let info = null;
  try {
    info = await detail({ source: src, url: targetUrl });
    if (info && Array.isArray(info.files)) {
      const sorted = info.files.slice().sort((a, b) => {
        if (!wantFmt) return 0;
        return (a.format === wantFmt ? 0 : 1) - (b.format === wantFmt ? 0 : 1);
      });
      sorted.forEach((f) => candidates.push(f));
    }
  } catch (e) {}

  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    if (!c || !c.url || BAD_EXT_RE.test(c.url)) continue;
    try {
      if (c.method === 'CAPTURE') {
        if (typeof global.__superboxElectronCaptureFile !== 'function') continue;
        const cap = await global.__superboxElectronCaptureFile(c.url, {
          referer: c.referer || targetUrl,
          triggerJs: c.triggerJs,
          timeoutMs: 32000
        });
        if (!cap || !cap.ok || !cap.buffer || cap.buffer.length < MIN_BOOK_BYTES) continue;
        const check = validateFileBufferHeader(cap.buffer, cap.directUrl || c.url, cap.mimeType, cap.fileName);
        if (!check.ok) continue;
        const out = {
          ok: true,
          buf: cap.buffer,
          format: check.format,
          mime: check.mime,
          url: cap.directUrl || c.url,
          title: (info && info.title) || o.title || 'Book'
        };
        setCachedFile(cacheKey, out);
        return out;
      }

      if (c.method === 'SCRAPE' && src === 'readanybook') {
        const html = await fetchHtml(c.url, c.referer || targetUrl);
        const chapters = extractReadAnyBookChapters(html, c.url);
        if (chapters.length) {
          const title = (info && info.title) || o.title || 'Book';
          const author = (info && info.author) || o.author || 'ReadAnyBook';
          const bundleHtml = buildHtmlBookBundle(title, author, chapters);
          const out = {
            ok: true,
            buf: Buffer.from(bundleHtml, 'utf8'),
            format: 'html',
            mime: 'text/html; charset=utf-8',
            chapters,
            url: c.url,
            title
          };
          setCachedFile(cacheKey, out);
          return out;
        }
        continue;
      }

      const reqOpts = {
        method: c.method || 'GET',
        referer: c.referer || targetUrl,
        timeoutMs: 45000,
        headers: { 'Accept': 'application/pdf,application/epub+zip,application/octet-stream,*/*' }
      };
      if (c.method === 'POST' && c.formFields) {
        reqOpts.body = new URLSearchParams(c.formFields).toString();
        reqOpts.headers['Content-Type'] = 'application/x-www-form-urlencoded';
      }
      const res = await fetchBinaryViaSession(c.url, reqOpts);
      if (res && res.ok && res.buf && res.buf.length >= MIN_BOOK_BYTES) {
        const ct = (res.headers && res.headers['content-type']) || '';
        const cd = (res.headers && res.headers['content-disposition']) || '';
        const check = validateFileBufferHeader(res.buf, res.url || c.url, ct, cd);
        if (check.ok) {
          const out = {
            ok: true,
            buf: res.buf,
            format: check.format,
            mime: check.mime,
            url: res.url || c.url,
            title: (info && info.title) || o.title || 'Book'
          };
          setCachedFile(cacheKey, out);
          return out;
        }
        // If PDF Drive / ReadAnyBook link returned an HTML landing page, try capturing via offscreen browser
        if (/text\/html/i.test(ct) && typeof global.__superboxElectronCaptureFile === 'function') {
          const cap = await global.__superboxElectronCaptureFile(res.url || c.url, {
            referer: c.referer || targetUrl,
            triggerJs: '(function(){try{var a=document.querySelector("a.downloadAPK,a[href*=\\".pdf\\"],a[href*=\\".epub\\"],a[download],button[id*=\\"download\\"]");if(a)a.click();}catch(e){}})()',
            timeoutMs: 28000
          });
          if (cap && cap.ok && cap.buffer && cap.buffer.length >= MIN_BOOK_BYTES) {
            const c2 = validateFileBufferHeader(cap.buffer, cap.directUrl || c.url, cap.mimeType, cap.fileName);
            if (c2.ok) {
              const out = {
                ok: true,
                buf: cap.buffer,
                format: c2.format,
                mime: c2.mime,
                url: cap.directUrl || c.url,
                title: (info && info.title) || o.title || 'Book'
              };
              setCachedFile(cacheKey, out);
              return out;
            }
          }
        }
      }
    } catch (e) {}
  }

  // Optional cross-source fallback if requested (e.g., when OceanofPDF is unreachable)
  if (o.allowFallback && (o.title || (info && info.title))) {
    const titleQ = String(o.title || (info && info.title) || '').trim();
    if (titleQ) {
      for (const altId of ['pdfroom', 'pdfdrive']) {
        if (altId === src) continue;
        try {
          const br = await browse({ source: altId, q: titleQ, page: 1, adult: !!o.adult });
          const first = br && Array.isArray(br.items) ? br.items[0] : null;
          if (first && first.url) {
            return await resolveAndFetchBook({ source: altId, url: first.url, format: o.format, title: first.title, allowFallback: false });
          }
        } catch (e) {}
      }
    }
  }

  throw new Error('Could not retrieve a verified PDF or EPUB file (size >= 8 KB) from ' + src);
}

function parseEpubChapters(buf) {
  const zip = readZipEntries(buf);
  if (!zip || !zip.names || !zip.names.length) return [];
  const readText = (p) => {
    const d = zip.read(p);
    return d ? d.toString('utf8') : '';
  };
  const contXml = readText('META-INF/container.xml');
  const rootM = /full-path="([^"]+)"/i.exec(contXml);
  const opfPath = rootM ? rootM[1] : (zip.names.find((n) => /\.opf$/i.test(n)) || '');
  const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
  const opf = opfPath ? readText(opfPath) : '';

  const manifest = {};
  const itemRe = /<item\b([^>]*)>/gi;
  let im;
  while ((im = itemRe.exec(opf))) {
    const id = attrOf(im[1], 'id');
    const href = attrOf(im[1], 'href');
    if (id && href) manifest[id] = decodeURIComponent(href);
  }
  const spineHrefs = [];
  const spRe = /<itemref\b([^>]*)>/gi;
  let sm;
  while ((sm = spRe.exec(opf))) {
    const idref = attrOf(sm[1], 'idref');
    if (idref && manifest[idref]) spineHrefs.push(opfDir + manifest[idref]);
  }
  const targets = spineHrefs.length ? spineHrefs : zip.names.filter((n) => /\.(?:x?html?)$/i.test(n));
  const chapters = [];
  for (let i = 0; i < targets.length && chapters.length < 180; i++) {
    const xhtml = readText(targets[i]);
    if (!xhtml) continue;
    const hM = /<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/i.exec(xhtml) || /<title[^>]*>([\s\S]*?)<\/title>/i.exec(xhtml);
    const bodyM = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(xhtml);
    const rawBody = (bodyM ? bodyM[1] : xhtml)
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<\/(?:p|div|h[1-6]|li|blockquote)>/gi, '\n\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, '');
    const text = decodeHtml(rawBody).replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    if (text.length < 10) continue;
    chapters.push({
      no: chapters.length + 1,
      title: (hM && stripTags(hM[1])) || ('Chapter ' + (chapters.length + 1)),
      text
    });
  }
  return chapters;
}

function makeBookCacheId(src, fmt, url) {
  return crypto.createHash('sha1').update(String(src || '') + '|' + String(fmt || '').toLowerCase() + '|' + String(url || '')).digest('hex').slice(0, 16);
}

function ensureTempCacheDir() {
  fs.mkdirSync(TEMP_BOOK_CACHE_DIR, { recursive: true });
}

function pruneTempCache() {
  try {
    ensureTempCacheDir();
    const names = fs.readdirSync(TEMP_BOOK_CACHE_DIR);
    const entries = [];
    let total = 0;
    for (const n of names) {
      if (n.endsWith('.part')) continue;
      const fp = path.join(TEMP_BOOK_CACHE_DIR, n);
      try {
        const st = fs.statSync(fp);
        if (!st.isFile()) continue;
        total += st.size;
        entries.push({ name: n, fp, size: st.size, mtime: st.mtimeMs });
      } catch (e) {}
    }
    if (total <= MAX_TEMP_CACHE_BYTES) return;
    entries.sort((a, b) => a.mtime - b.mtime);
    for (const e of entries) {
      if (total <= MAX_TEMP_CACHE_BYTES) break;
      try {
        fs.unlinkSync(e.fp);
        total -= e.size;
      } catch (err) {}
    }
  } catch (e) {}
}

function getCachedFileInfo(id) {
  const safeId = String(id || '').replace(/[^a-f0-9]/gi, '');
  if (!safeId) return null;
  ensureTempCacheDir();
  const metaPath = path.join(TEMP_BOOK_CACHE_DIR, safeId + '.meta.json');
  let meta = null;
  try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch (e) {}
  for (const ext of ['pdf', 'epub']) {
    const fp = path.join(TEMP_BOOK_CACHE_DIR, safeId + '.' + ext);
    try {
      const st = fs.statSync(fp);
      if (st.isFile() && st.size >= MIN_BOOK_BYTES) {
        const fd = fs.openSync(fp, 'r');
        const head = Buffer.alloc(64);
        fs.readSync(fd, head, 0, 64, 0);
        fs.closeSync(fd);
        const magic = validateFileBufferHeader(head, fp, '', '');
        if (magic.ok) {
          try { const now = new Date(); fs.utimesSync(fp, now, now); } catch (e) {}
          return {
            ok: true,
            id: safeId,
            filePath: fp,
            bytes: st.size,
            format: magic.format,
            mimeType: magic.mime,
            title: (meta && meta.title) || 'Book'
          };
        }
      }
    } catch (e) {}
  }
  const chapFp = path.join(TEMP_BOOK_CACHE_DIR, safeId + '.chapters.json');
  try {
    if (fs.existsSync(chapFp)) {
      return {
        ok: true,
        id: safeId,
        chaptersPath: chapFp,
        format: 'html',
        mimeType: 'text/html; charset=utf-8',
        title: (meta && meta.title) || 'Book'
      };
    }
  } catch (e) {}
  const remoteFp = path.join(TEMP_BOOK_CACHE_DIR, safeId + '.remote.json');
  try {
    if (fs.existsSync(remoteFp)) {
      const rm = JSON.parse(fs.readFileSync(remoteFp, 'utf8'));
      if (rm && rm.remoteUrl && rm.totalBytes >= MIN_BOOK_BYTES) {
        return {
          ok: true,
          id: safeId,
          remoteUrl: rm.remoteUrl,
          referer: rm.referer || rm.remoteUrl,
          bytes: rm.totalBytes,
          format: rm.format || 'pdf',
          mimeType: rm.mimeType || 'application/pdf',
          title: rm.title || 'Book'
        };
      }
    }
  } catch (e) {}
  return null;
}

function publicJob(job) {
  if (!job) return null;
  return {
    ok: true,
    ready: job.stage === 'ready',
    jobId: job.id,
    id: job.id,
    stage: job.stage,
    receivedBytes: job.receivedBytes || 0,
    totalBytes: job.totalBytes || 0,
    percent: job.percent || 0,
    bytes: job.bytes || job.receivedBytes || 0,
    format: job.format || 'pdf',
    mimeType: job.mimeType || 'application/pdf',
    streamUrl: job.streamUrl || ('/api/books/stream/' + job.id),
    chaptersUrl: job.chaptersUrl || '',
    title: job.title || 'Book',
    error: job.error || ''
  };
}

function getBookJobStatus(jobId) {
  const safeId = String(jobId || '').replace(/[^a-f0-9]/gi, '');
  if (!safeId) return null;
  const cached = getCachedFileInfo(safeId);
  if (cached) {
    return {
      ok: true,
      ready: true,
      jobId: safeId,
      id: safeId,
      stage: 'ready',
      receivedBytes: cached.bytes || 0,
      totalBytes: cached.bytes || 0,
      percent: 100,
      bytes: cached.bytes || 0,
      format: cached.format,
      mimeType: cached.mimeType,
      streamUrl: '/api/books/stream/' + safeId,
      chaptersUrl: cached.chaptersPath ? ('/api/books/epub?cacheId=' + safeId) : '',
      title: cached.title || 'Book',
      error: ''
    };
  }
  const job = prepareJobs.get(safeId);
  return job ? publicJob(job) : null;
}

async function runPrepareJob(job, opts) {
  const src = opts.source;
  const targetUrl = opts.url;
  const wantFmt = String(opts.format || 'pdf').toUpperCase();
  const candidates = [];
  if (/\.(?:pdf|epub)(?:[?#]|$)/i.test(targetUrl) || /Fetching_Resource\.php|openpdfs\.org/i.test(targetUrl)) {
    candidates.push({ url: targetUrl, method: 'GET', format: /\.epub/i.test(targetUrl) ? 'EPUB' : 'PDF', referer: targetUrl });
  }

  let info = null;
  try {
    info = await Promise.race([
      detail({ source: src, url: targetUrl }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('Link resolution timed out (15s)')), 15000))
    ]);
    if (info && info.title) job.title = info.title;
    if (info && Array.isArray(info.files)) {
      const sorted = info.files.slice().sort((a, b) => {
        if (!wantFmt) return 0;
        return (a.format === wantFmt ? 0 : 1) - (b.format === wantFmt ? 0 : 1);
      });
      sorted.forEach((f) => candidates.push(f));
    }
  } catch (e) {}

  ensureTempCacheDir();
  const partPath = path.join(TEMP_BOOK_CACHE_DIR, job.id + '.part');
  let lastErr = '';

  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    if (!c || !c.url || BAD_EXT_RE.test(c.url)) continue;
    try { fs.unlinkSync(partPath); } catch (e) {}
    try {
      if (c.method === 'SCRAPE' && src === 'readanybook') {
        const html = await fetchHtml(c.url, c.referer || targetUrl, { timeoutMs: 12000 });
        const chapters = extractReadAnyBookChapters(html, c.url);
        if (chapters.length) {
          const chapPath = path.join(TEMP_BOOK_CACHE_DIR, job.id + '.chapters.json');
          const metaPath = path.join(TEMP_BOOK_CACHE_DIR, job.id + '.meta.json');
          fs.writeFileSync(chapPath, JSON.stringify(chapters));
          fs.writeFileSync(metaPath, JSON.stringify({ id: job.id, format: 'html', mimeType: 'text/html; charset=utf-8', title: job.title, url: targetUrl, ts: Date.now() }));
          job.format = 'html';
          job.mimeType = 'text/html; charset=utf-8';
          job.chaptersUrl = '/api/books/epub?cacheId=' + job.id;
          job.percent = 100;
          job.stage = 'ready';
          pruneTempCache();
          return;
        }
        continue;
      }

      if (c.method === 'CAPTURE') {
        if (typeof global.__superboxElectronCaptureFile !== 'function') continue;
        job.stage = 'resolving';
        const cap = await global.__superboxElectronCaptureFile(c.url, {
          referer: c.referer || targetUrl,
          triggerJs: c.triggerJs,
          timeoutMs: 15000
        });
        if (!cap || !cap.ok || !cap.buffer || cap.buffer.length < MIN_BOOK_BYTES) continue;
        const check = validateFileBufferHeader(cap.buffer, cap.directUrl || c.url, cap.mimeType, cap.fileName);
        if (!check.ok) continue;
        const finalPath = path.join(TEMP_BOOK_CACHE_DIR, job.id + '.' + check.format);
        const metaPath = path.join(TEMP_BOOK_CACHE_DIR, job.id + '.meta.json');
        fs.writeFileSync(finalPath, cap.buffer);
        fs.writeFileSync(metaPath, JSON.stringify({ id: job.id, format: check.format, mimeType: check.mime, bytes: cap.buffer.length, title: job.title, url: targetUrl, ts: Date.now() }));
        job.format = check.format;
        job.mimeType = check.mime;
        job.bytes = cap.buffer.length;
        job.receivedBytes = cap.buffer.length;
        job.totalBytes = cap.buffer.length;
        job.percent = 100;
        job.stage = 'ready';
        pruneTempCache();
        return;
      }

      job.stage = 'downloading';
      job.receivedBytes = 0;
      job.totalBytes = 0;
      job.percent = 0;

      // Fast HTTP 206 range probe for large GET PDFs (> 6 MB) so Page 1 streams in < 3s
      if ((c.method || 'GET') === 'GET' && typeof global.__superboxBooksFetch === 'function') {
        try {
          const probe = await global.__superboxBooksFetch(c.url, {
            method: 'GET',
            referer: c.referer || targetUrl,
            headers: { 'Range': 'bytes=0-1023', 'Accept': 'application/pdf,*/*' },
            timeoutMs: 9000
          });
          if (probe && probe.status === 206 && probe.buf && probe.buf.length >= 16) {
            const cr = String((probe.headers && probe.headers['content-range']) || '');
            const crM = /\/(\d+)$/.exec(cr);
            const fullBytes = crM ? (Number(crM[1]) || 0) : 0;
            const checkHead = validateFileBufferHeader(probe.buf, probe.url || c.url, probe.headers && probe.headers['content-type'], '');
            if (checkHead.ok && checkHead.format === 'pdf' && fullBytes > 6 * 1024 * 1024) {
              const remoteFp = path.join(TEMP_BOOK_CACHE_DIR, job.id + '.remote.json');
              fs.writeFileSync(remoteFp, JSON.stringify({
                id: job.id,
                remoteUrl: probe.url || c.url,
                referer: c.referer || targetUrl,
                totalBytes: fullBytes,
                format: 'pdf',
                mimeType: 'application/pdf',
                title: job.title,
                ts: Date.now()
              }));
              job.format = 'pdf';
              job.mimeType = 'application/pdf';
              job.bytes = fullBytes;
              job.receivedBytes = fullBytes;
              job.totalBytes = fullBytes;
              job.percent = 100;
              job.stage = 'ready';
              return;
            }
          }
        } catch (e) {}
      }

      if (typeof global.__superboxBooksStream === 'function') {
        const hdrs = { 'Accept': 'application/pdf,application/epub+zip,application/octet-stream,*/*' };
        let body;
        if (c.method === 'POST' && c.formFields) {
          body = new URLSearchParams(c.formFields).toString();
          hdrs['Content-Type'] = 'application/x-www-form-urlencoded';
        }
        const sr = await global.__superboxBooksStream(c.url, partPath, {
          method: c.method || 'GET',
          referer: c.referer || targetUrl,
          headers: hdrs,
          body,
          timeoutMs: 90000,
          stallMs: 12000,
          onProgress: (rec, tot) => {
            job.stage = 'downloading';
            job.receivedBytes = rec || 0;
            job.totalBytes = tot || 0;
            job.percent = tot > 0 ? Math.min(99, Math.round((rec / tot) * 100)) : 0;
          }
        });
        if (sr && sr.ok) {
          const bufHead = Buffer.alloc(64);
          const fd = fs.openSync(partPath, 'r');
          fs.readSync(fd, bufHead, 0, 64, 0);
          fs.closeSync(fd);
          const check = validateFileBufferHeader(bufHead, sr.url || c.url, sr.ct, sr.cd);
          if (check.ok) {
            const finalPath = path.join(TEMP_BOOK_CACHE_DIR, job.id + '.' + check.format);
            const metaPath = path.join(TEMP_BOOK_CACHE_DIR, job.id + '.meta.json');
            try { fs.unlinkSync(finalPath); } catch (e) {}
            fs.renameSync(partPath, finalPath);
            fs.writeFileSync(metaPath, JSON.stringify({ id: job.id, format: check.format, mimeType: check.mime, bytes: sr.bytes, title: job.title, url: targetUrl, ts: Date.now() }));
            job.format = check.format;
            job.mimeType = check.mime;
            job.bytes = sr.bytes;
            job.receivedBytes = sr.bytes;
            job.totalBytes = sr.bytes;
            job.percent = 100;
            job.stage = 'ready';
            pruneTempCache();
            return;
          }
        }
        if (sr && sr.isHtml && typeof global.__superboxElectronCaptureFile === 'function') {
          job.stage = 'resolving';
          const cap = await global.__superboxElectronCaptureFile(sr.url || c.url, {
            referer: c.referer || targetUrl,
            triggerJs: '(function(){try{var a=document.querySelector("a.downloadAPK,a[href*=\\".pdf\\"],a[href*=\\".epub\\"],a[download],button[id*=\\"download\\"]");if(a)a.click();}catch(e){}})()',
            timeoutMs: 15000
          });
          if (cap && cap.ok && cap.buffer && cap.buffer.length >= MIN_BOOK_BYTES) {
            const c2 = validateFileBufferHeader(cap.buffer, cap.directUrl || c.url, cap.mimeType, cap.fileName);
            if (c2.ok) {
              const finalPath = path.join(TEMP_BOOK_CACHE_DIR, job.id + '.' + c2.format);
              const metaPath = path.join(TEMP_BOOK_CACHE_DIR, job.id + '.meta.json');
              fs.writeFileSync(finalPath, cap.buffer);
              fs.writeFileSync(metaPath, JSON.stringify({ id: job.id, format: c2.format, mimeType: c2.mime, bytes: cap.buffer.length, title: job.title, url: targetUrl, ts: Date.now() }));
              job.format = c2.format;
              job.mimeType = c2.mime;
              job.bytes = cap.buffer.length;
              job.receivedBytes = cap.buffer.length;
              job.totalBytes = cap.buffer.length;
              job.percent = 100;
              job.stage = 'ready';
              pruneTempCache();
              return;
            }
          }
        }
      } else {
        const res = await fetchBinaryViaSession(c.url, {
          method: c.method || 'GET',
          referer: c.referer || targetUrl,
          timeoutMs: 45000,
          headers: { 'Accept': 'application/pdf,application/epub+zip,application/octet-stream,*/*' }
        });
        if (res && res.ok && res.buf && res.buf.length >= MIN_BOOK_BYTES) {
          const ct = (res.headers && res.headers['content-type']) || '';
          const cd = (res.headers && res.headers['content-disposition']) || '';
          const check = validateFileBufferHeader(res.buf, res.url || c.url, ct, cd);
          if (check.ok) {
            const finalPath = path.join(TEMP_BOOK_CACHE_DIR, job.id + '.' + check.format);
            const metaPath = path.join(TEMP_BOOK_CACHE_DIR, job.id + '.meta.json');
            fs.writeFileSync(finalPath, res.buf);
            fs.writeFileSync(metaPath, JSON.stringify({ id: job.id, format: check.format, mimeType: check.mime, bytes: res.buf.length, title: job.title, url: targetUrl, ts: Date.now() }));
            job.format = check.format;
            job.mimeType = check.mime;
            job.bytes = res.buf.length;
            job.receivedBytes = res.buf.length;
            job.totalBytes = res.buf.length;
            job.percent = 100;
            job.stage = 'ready';
            pruneTempCache();
            return;
          }
        }
      }
    } catch (e) {
      lastErr = String((e && e.message) || e);
      try { fs.unlinkSync(partPath); } catch (e2) {}
    }
  }

  job.stage = 'error';
  job.error = lastErr || ('Could not retrieve a verified PDF or EPUB file (size >= 8 KB) from ' + src);
}

async function prepareBook(opts) {
  const o = opts || {};
  const mapped = resolveSourceAndCategory(o.source, o.category);
  const src = mapped.src === 'all' ? 'pdfroom' : mapped.src;
  const targetUrl = String(o.url || '').trim();
  const wantFmt = String(o.format || 'pdf').toLowerCase();
  if (!/^https?:\/\//i.test(targetUrl)) throw new Error('Book URL is required');

  // 1. Check permanent offline downloads first
  try {
    const dl = require('./downloads');
    const items = dl.list();
    const hit = items.find((x) => x.kind === 'book' && x.status === 'completed' && String(x.url || '') === targetUrl && x.playUrl);
    if (hit) {
      const fp = path.join(dl.ROOT, hit.id, 'media' + dl.extFor(hit));
      if (fs.existsSync(fp)) {
        const st = fs.statSync(fp);
        if (st.size >= MIN_BOOK_BYTES) {
          return {
            ok: true,
            ready: true,
            jobId: hit.id,
            id: hit.id,
            stage: 'ready',
            streamUrl: hit.playUrl,
            mimeType: hit.format === 'epub' ? 'application/epub+zip' : 'application/pdf',
            format: hit.format || 'pdf',
            bytes: st.size,
            receivedBytes: st.size,
            totalBytes: st.size,
            percent: 100,
            title: hit.title || o.title || 'Book',
            cached: 'offline'
          };
        }
      }
    }
  } catch (e) {}

  const jobId = makeBookCacheId(src, wantFmt, targetUrl);
  // 2. Check temp reader cache
  const cached = getCachedFileInfo(jobId);
  if (cached) {
    return {
      ok: true,
      ready: true,
      jobId,
      id: jobId,
      stage: 'ready',
      streamUrl: '/api/books/stream/' + jobId,
      chaptersUrl: cached.chaptersPath ? ('/api/books/epub?cacheId=' + jobId) : '',
      mimeType: cached.mimeType,
      format: cached.format,
      bytes: cached.bytes || 0,
      receivedBytes: cached.bytes || 0,
      totalBytes: cached.bytes || 0,
      percent: 100,
      title: cached.title || o.title || 'Book',
      cached: 'temp'
    };
  }

  // 3. Reuse active prepare job if already running
  const existing = prepareJobs.get(jobId);
  if (existing && (existing.stage === 'resolving' || existing.stage === 'downloading')) {
    return publicJob(existing);
  }

  // Prune stale finished jobs from memory
  const nowTs = Date.now();
  for (const [k, v] of prepareJobs.entries()) {
    if ((v.stage === 'ready' || v.stage === 'error') && nowTs - v.createdAt > 5 * 60 * 1000) {
      prepareJobs.delete(k);
    }
  }

  const job = {
    id: jobId,
    stage: 'resolving',
    receivedBytes: 0,
    totalBytes: 0,
    percent: 0,
    bytes: 0,
    format: wantFmt === 'epub' ? 'epub' : 'pdf',
    mimeType: wantFmt === 'epub' ? 'application/epub+zip' : 'application/pdf',
    streamUrl: '/api/books/stream/' + jobId,
    chaptersUrl: '',
    title: String(o.title || 'Book'),
    error: '',
    createdAt: nowTs
  };
  prepareJobs.set(jobId, job);
  runPrepareJob(job, { source: src, url: targetUrl, format: wantFmt, title: job.title }).catch((err) => {
    job.stage = 'error';
    job.error = String((err && err.message) || err);
  });
  return publicJob(job);
}

module.exports = {
  PROVIDERS,
  PDFROOM_NORMAL_CATS,
  PDFROOM_ADULT_CATS,
  MIN_BOOK_BYTES,
  NSFW_BOOK_RE,
  extractSlug,
  verifyUrlFor,
  clearCache,
  browse,
  detail,
  ingestVerifiedHtml,
  isAdultEntry,
  validateFileBufferHeader,
  resolveAndFetchBook,
  prepareBook,
  getBookJobStatus,
  getCachedFileInfo,
  parseEpubChapters
};
