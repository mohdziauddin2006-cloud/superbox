'use strict';

const zlib = require('zlib');

const CACHE_TTL_MS = 10 * 60 * 1000;
const SOURCE_TIMEOUT_MS = 8000;
const HARD_BROWSE_DEADLINE_MS = 9000;
const MIN_BOOK_BYTES = 8192;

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
  { id: 'readanybook', name: 'ReadAnyBook', base: 'https://lib.readanybook.com' }
];

const BAD_EXT_RE = /\.(?:exe|bat|cmd|msi|scr|vbs|vbe|ps1|js|jse|wsf|com|pif|jar|dll|sys|lnk|hta)(?:[?#"]|$)/i;
const NSFW_BOOK_RE = /\b(?:erotica|erotic|nsfw|18\+|xxx|porn|hentai|smut|kamasutra|kama\s+sutra|bdsm|fetish|playboy|penthouse|adult\s+only|explicit\s+sex|sex\s+positions|naughty\s+or\s+nice|shamelessly|dark\s+erotica|sex\s+stories)\b/i;

const browseCache = new Map();
const detailCache = new Map();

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
  const s = String(html || '').slice(0, 4500);
  return /just a moment|cf-chl|verify you are human|challenge-platform\/h\/|attention required/i.test(s);
}

function isAdultEntry(item) {
  const hay = [
    item && item.title,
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
      if (res.status === 403 || res.status === 503) {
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

async function fetchHtml(url, referer) {
  try {
    const res = await httpRequest(url, { referer, timeoutMs: SOURCE_TIMEOUT_MS });
    if (res.ok) {
      const text = await res.text();
      if (!isCfGate(text)) return text;
    }
  } catch (e) {
    // Fall through to Electron native Chromium fetch when Node fetch is blocked
  }

  if (typeof global.__superboxFetchHtml === 'function') {
    const off = await global.__superboxFetchHtml(url, { referer, timeoutMs: SOURCE_TIMEOUT_MS });
    if (off && off.ok && off.html && !off.blocked && !isCfGate(off.html)) {
      return off.html;
    }
    if (off && off.blocked) {
      throw Object.assign(new Error('Cloudflare anti-bot challenge active'), { blocked: true });
    }
  }
  throw new Error('Source returned HTTP 403 or unreachable');
}

function attrOf(tag, name) {
  const m = new RegExp('\\b' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i').exec(String(tag || ''));
  return m ? decodeHtml(m[1] || m[2] || m[3] || '').trim() : '';
}

function firstImgSrc(block, base) {
  const imgRe = /<img\b[^>]*>/gi;
  let m;
  while ((m = imgRe.exec(String(block || '')))) {
    const tag = m[0];
    const cand = attrOf(tag, 'data-src') || attrOf(tag, 'data-lazy-src') || attrOf(tag, 'data-original') || attrOf(tag, 'src');
    const u = absUrl(cand, base);
    if (u && !/pixel|spacer|1x1|avatar|logo|icon|pdfroom3\.svg/i.test(u)) return u;
  }
  return '';
}

/* ---------------------------------------------------------------- adapters */

async function browsePdfRoom(q, page, adult) {
  const p = Math.max(1, Number(page) || 1);
  const base = 'https://pdfroom.com';
  const queryText = q || (adult ? 'erotica' : (p > 1 ? 'book' : ''));
  const url = queryText
    ? (base + '/search?query=' + encodeURIComponent(queryText) + (p > 1 ? ('&page=' + p) : ''))
    : (base + '/');
  const html = await fetchHtml(url, base + '/');
  const items = [];
  const seen = new Set();

  const cardRe = /<div class="flex flex-col md:flex-row">([\s\S]*?)(?=<div class="flex flex-col md:flex-row">|<nav role="navigation"|<footer|$)/gi;
  let m;
  while ((m = cardRe.exec(html)) && items.length < 24) {
    const block = m[1];
    const lm = /<a\b[^>]*href="(https:\/\/pdfroom\.com\/books\/[^"]+)"[^>]*title="([^"]*)"/i.exec(block)
      || /<a\b[^>]*href="([^"]*\/books\/[^"]+)"[^>]*>[\s\S]*?<h4[^>]*>([\s\S]*?)<\/h4>/i.exec(block);
    if (!lm) continue;
    const itemUrl = absUrl(lm[1], base);
    if (!itemUrl || seen.has(itemUrl)) continue;
    const h4M = /<h4[^>]*>([\s\S]*?)<\/h4>/i.exec(block);
    const title = stripTags(h4M ? h4M[1] : lm[2]);
    if (!title || title.length < 2) continue;
    seen.add(itemUrl);

    const cover = firstImgSrc(block, base);
    const tagMatches = [...block.matchAll(/category\/[^"]+">\s*\+?\s*([^<]+)<\/a>/gi)].map((x) => stripTags(x[1]));
    const metaM = /text-gray-500[^>]*>([\s\S]*?)<\/p>/i.exec(block);
    const meta = metaM ? stripTags(metaM[1]) : tagMatches.slice(0, 3).join(' · ');

    items.push({
      id: Buffer.from(itemUrl).toString('base64url'),
      source: 'pdfroom',
      sourceName: 'PDF Room',
      title: title.slice(0, 140),
      author: '',
      cover,
      url: itemUrl,
      format: 'PDF',
      formats: ['PDF'],
      tags: tagMatches,
      genre: meta || 'PDF · PDF Room',
      ref: base + '/'
    });
  }
  return items;
}

async function detailPdfRoom(bookUrl) {
  const base = 'https://pdfroom.com';
  const html = await fetchHtml(bookUrl, base + '/');
  const title = stripTags((/<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html) || [])[1] || '').replace(/\s*\(PDF\)\s*$/i, '') || 'Book';
  const author = stripTags((/<h2[^>]*class="[^"]*break-words[^"]*text-xs[^"]*"[^>]*>([\s\S]*?)<\/h2>/i.exec(html) || [])[1] || '');
  const imgM = /<img[^>]+src="(https:\/\/imgproxy\d*\.pdfroom\.com\/[^"]+)"/i.exec(html);
  const cover = imgM ? decodeHtml(imgM[1]) : firstImgSrc(html, base);
  const descM = /<meta\s+name="description"\s+content="([^"]+)"/i.exec(html);
  const desc = descM ? decodeHtml(descM[1]) : '';
  const files = [{ format: 'PDF', method: 'GET', url: bookUrl.replace(/\/$/, '') + '/download', resolveScript: true, referer: bookUrl }];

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

async function browsePdfDrive(q, page, adult) {
  const p = Math.max(1, Number(page) || 1);
  const base = 'https://pdfdrive.com.co';
  const queryText = q || (adult ? 'romance' : '');
  let url = base + '/';
  if (queryText) {
    url = p === 1
      ? (base + '/?s=' + encodeURIComponent(queryText))
      : (base + '/page/' + p + '/?s=' + encodeURIComponent(queryText));
  } else if (p > 1) {
    url = base + '/page/' + p + '/';
  }
  const html = await fetchHtml(url, base + '/');
  const items = [];
  const seen = new Set();
  const cardRe = /<div class="bav bav1">([\s\S]*?)<\/a>\s*<\/div>/gi;
  let m;
  while ((m = cardRe.exec(html)) && items.length < 36) {
    const block = m[1];
    const lm = /<a\b[^>]*href="(https:\/\/pdfdrive\.com\.co\/[^"]+)"[^>]*title="([^"]*)"/i.exec(block)
      || /<a\b[^>]*href="([^"]+)"/i.exec(block);
    if (!lm) continue;
    const itemUrl = absUrl(lm[1], base);
    if (!itemUrl || seen.has(itemUrl) || /\/category\//i.test(itemUrl)) continue;
    seen.add(itemUrl);
    const spanT = /<span class="title">([\s\S]*?)<\/span>/i.exec(block);
    const title = stripTags(spanT ? spanT[1] : (lm[2] || '')).replace(/\s+PDF$/i, '').trim();
    if (!title) continue;
    const cover = firstImgSrc(block, base);
    items.push({
      id: Buffer.from(itemUrl).toString('base64url'),
      source: 'pdfdrive',
      sourceName: 'PDF Drive',
      title,
      author: '',
      cover,
      url: itemUrl,
      format: 'PDF',
      formats: ['PDF'],
      genre: 'PDF · PDF Drive',
      ref: base + '/'
    });
  }
  return items;
}

async function detailPdfDrive(bookUrl) {
  const base = 'https://pdfdrive.com.co';
  const html = await fetchHtml(bookUrl, base + '/');
  const title = stripTags((/<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html) || [])[1] || '').replace(/\s+PDF$/i, '').trim() || 'Book';
  const imgBox = html.match(/<div class="image-single">([\s\S]{0,1200})/i);
  const cover = firstImgSrc((imgBox && imgBox[1]) || html, base);
  const desc = stripTags((/<div class="entry">([\s\S]{0,2500})/i.exec(html) || [])[1] || '').slice(0, 500);
  const files = [];
  const dlPageUrl = bookUrl.replace(/\?.*$/, '') + '?download=links&opt=1';
  try {
    const dlHtml = await fetchHtml(dlPageUrl, bookUrl);
    const listM = /id="list-downloadlinks"[\s\S]*?href="([^"]+)"/i.exec(dlHtml);
    if (listM) {
      const fu = absUrl(listM[1], base);
      if (fu && !BAD_EXT_RE.test(fu) && !/telegram|t\.me|asmonfernor/i.test(fu)) {
        files.push({ format: 'PDF', method: 'GET', url: fu, referer: dlPageUrl });
      }
    }
    const directRe = /href="(https:\/\/pdfdrive\.com\.co\/wp-content\/[^"]+\.(?:pdf|epub)[^"]*)"/gi;
    let dm;
    while ((dm = directRe.exec(dlHtml))) {
      const fu = absUrl(dm[1], base);
      if (fu && !BAD_EXT_RE.test(fu)) files.push({ format: /\.epub/i.test(fu) ? 'EPUB' : 'PDF', method: 'GET', url: fu, referer: dlPageUrl });
    }
  } catch (e) {}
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

async function browseOceanOfPdf(q, page, adult) {
  const p = Math.max(1, Number(page) || 1);
  const base = 'https://oceanofpdf.com';
  const queryText = q || (adult ? 'erotica romance' : '');
  const url = queryText
    ? (base + '/page/' + p + '/?s=' + encodeURIComponent(queryText))
    : (p > 1 ? (base + '/recently-added/page/' + p + '/') : (base + '/'));
  const html = await fetchHtml(url, base + '/');
  const items = [];
  const seen = new Set();
  const artRe = /<article\b[^>]*>([\s\S]*?)<\/article>/gi;
  let m;
  while ((m = artRe.exec(html)) && items.length < 24) {
    const block = m[1];
    const linkM = /<h[1-4][^>]*class="[^"]*entry-title[^"]*"[^>]*>[\s\S]*?<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block)
      || /<a\b[^>]*rel="bookmark"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!linkM) continue;
    const itemUrl = absUrl(linkM[1], base);
    if (!itemUrl || seen.has(itemUrl)) continue;
    seen.add(itemUrl);
    const rawTitle = stripTags(linkM[2]).replace(/^\[(?:PDF|EPUB)[^\]]*\]\s*/i, '').trim();
    if (!rawTitle) continue;
    const cover = firstImgSrc(block, base);
    const fmts = /\bEPUB\b/i.test(block) ? ['PDF', 'EPUB'] : ['PDF'];
    items.push({
      id: Buffer.from(itemUrl).toString('base64url'),
      source: 'oceanofpdf',
      sourceName: 'OceanofPDF',
      title: rawTitle,
      author: '',
      cover,
      url: itemUrl,
      format: fmts[0],
      formats: fmts,
      genre: 'Book · OceanofPDF',
      ref: base + '/'
    });
  }
  return items;
}

async function detailOceanOfPdf(bookUrl) {
  const base = 'https://oceanofpdf.com';
  const html = await fetchHtml(bookUrl, base + '/');
  const titleM = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html);
  const title = stripTags(titleM ? titleM[1] : '').replace(/^\[(?:PDF|EPUB)[^\]]*\]\s*/i, '') || 'Book';
  const cover = firstImgSrc(html.match(/<div[^>]*class="[^"]*entry-content[^"]*"[\s\S]{0,6000}/i)?.[0] || html, bookUrl);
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

async function browseReadAnyBook(q, page, adult) {
  const p = Math.max(1, Number(page) || 1);
  const base = 'https://lib.readanybook.com';
  const queryText = q || (adult ? 'erotica' : '');
  const url = queryText
    ? (base + '/search?q=' + encodeURIComponent(queryText) + (p > 1 ? ('&page=' + p) : ''))
    : (base + (p > 1 ? ('/?page=' + p) : '/'));
  const html = await fetchHtml(url, base + '/');
  const items = [];
  const seen = new Set();
  const cardRe = /<(?:div|li|article)\b[^>]*class="[^"]*(?:book|item|preview|thumb)[^"]*"[^>]*>([\s\S]*?)<\/(?:div|li|article)>/gi;
  let m;
  while ((m = cardRe.exec(html)) && items.length < 24) {
    const block = m[1];
    const lm = /<a\b[^>]*href="([^"]*\/(?:ebook|book|read)[^"]*)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!lm) continue;
    const itemUrl = absUrl(lm[1], base);
    if (!itemUrl || seen.has(itemUrl)) continue;
    const title = stripTags(lm[2]) || attrOf(lm[0], 'title');
    if (!title || title.length < 2) continue;
    seen.add(itemUrl);
    items.push({
      id: Buffer.from(itemUrl).toString('base64url'),
      source: 'readanybook',
      sourceName: 'ReadAnyBook',
      title,
      author: '',
      cover: firstImgSrc(block, base),
      url: itemUrl,
      format: 'EPUB',
      formats: ['EPUB', 'PDF'],
      genre: 'Book · ReadAnyBook',
      ref: base + '/'
    });
  }
  return items;
}

async function detailReadAnyBook(bookUrl) {
  const base = 'https://lib.readanybook.com';
  const html = await fetchHtml(bookUrl, base + '/');
  const title = stripTags((/<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html) || [])[1] || '') || 'Book';
  const cover = firstImgSrc(html, base);
  const desc = stripTags((/<div[^>]*class="[^"]*(?:desc|summary|synopsis|about)[^"]*"[^>]*>([\s\S]{0,2500})/i.exec(html) || [])[1] || '').slice(0, 500);
  const files = [];
  const linkRe = /<a\b[^>]*href="([^"]*(?:\.pdf|\.epub|\/download\/[^"]*|\/read\/[^"]*))"[^>]*>([\s\S]*?)<\/a>/gi;
  let lm;
  while ((lm = linkRe.exec(html))) {
    const fu = absUrl(lm[1], bookUrl);
    if (!fu || BAD_EXT_RE.test(fu)) continue;
    const fmt = /\.epub/i.test(fu + ' ' + lm[2]) ? 'EPUB' : /\.pdf/i.test(fu) ? 'PDF' : 'HTML';
    files.push({ format: fmt, method: 'GET', url: fu, referer: bookUrl });
  }
  return {
    source: 'readanybook',
    sourceName: 'ReadAnyBook',
    id: Buffer.from(bookUrl).toString('base64url'),
    url: bookUrl,
    title,
    author: '',
    cover,
    desc,
    format: (files[0] && files[0].format) || 'EPUB',
    formats: files.length ? Array.from(new Set(files.map((f) => f.format))) : ['EPUB'],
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

async function browse(opts) {
  const o = opts || {};
  const src = String(o.source || 'all').toLowerCase().trim() || 'all';
  const q = String(o.q || '').trim();
  const page = Math.max(1, Number(o.page) || 1);
  const adult = String(o.adult || '0') === '1' || o.adult === true;

  if (q && !adult && NSFW_BOOK_RE.test(q)) {
    return { ok: true, source: src, q, page, adult: false, hasMore: false, items: [], sources: [] };
  }

  const key = src + '|' + q.toLowerCase() + '|' + page + '|' + (adult ? '1' : '0');
  const cached = browseCache.get(key);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return cached.data;
  }

  const targetList = src === 'all' ? PROVIDERS.map((p) => p.id) : (ADAPTER_MAP[src] ? [src] : ['pdfroom']);
  const resultsById = new Map();
  let dlTimer = null;

  const jobs = Promise.allSettled(targetList.map(async (id) => {
    try {
      const list = await ADAPTER_MAP[id].browse(q, page, adult);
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

  const rawItems = [];
  const sources = [];
  for (const id of targetList) {
    const entry = resultsById.get(id);
    if (entry) {
      sources.push({ id: entry.id, ok: entry.ok, blocked: !!entry.blocked, count: entry.count, error: entry.error || '' });
      if (Array.isArray(entry.items)) {
        for (const it of entry.items) rawItems.push(it);
      }
    } else {
      sources.push({ id, ok: false, blocked: false, count: 0, error: 'timeout' });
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

  const hasMore = items.length >= 8;
  const data = { ok: true, source: src, q, page, adult, hasMore, items, sources };
  if (items.length > 0) browseCache.set(key, { ts: Date.now(), data });
  return data;
}

async function detail(opts) {
  const o = opts || {};
  const src = String(o.source || 'pdfroom').toLowerCase().trim();
  const bookUrl = String(o.url || '').trim();
  if (!/^https?:\/\//i.test(bookUrl)) throw new Error('Book URL is required');
  const key = src + '|' + bookUrl;
  const cached = detailCache.get(key);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) return cached.data;

  const adapter = ADAPTER_MAP[src] || ADAPTER_MAP.pdfroom;
  const data = await adapter.detail(bookUrl);
  detailCache.set(key, { ts: Date.now(), data });
  return data;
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
    return { ok: true, format: 'epub', mime: 'application/epub+zip' };
  }
  const lower = headStr.toLowerCase().trimStart();
  if (/^(?:<!doctype|<html|\{"|rate limit|error)/i.test(lower) || /text\/html/i.test(String(contentType || ''))) {
    return { ok: false, reason: 'Upstream returned HTML/text instead of a valid PDF or EPUB' };
  }
  return { ok: false, reason: 'Invalid book magic header (expected PDF or EPUB)' };
}

async function resolveAndFetchBook(opts) {
  const o = opts || {};
  const src = String(o.source || 'pdfroom').toLowerCase().trim();
  const targetUrl = String(o.url || '').trim();
  const wantFmt = String(o.format || '').toUpperCase();
  if (!/^https?:\/\//i.test(targetUrl)) throw new Error('Book URL is required');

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
      if (c.resolveScript) {
        const dlPage = await fetchHtml(c.url, c.referer || targetUrl);
        const mPdf = /fetch\(\s*["'](https?:\\?\/\\?\/[^"']+\.pdf[^"']*)["']/i.exec(dlPage)
          || /href=["'](https?:\/\/[^"']+\.pdf[^"']*)["']/i.exec(dlPage);
        if (mPdf && mPdf[1]) {
          c.url = absUrl(mPdf[1], c.url);
        } else {
          continue;
        }
      }
      const reqOpts = {
        method: c.method || 'GET',
        referer: c.referer || targetUrl,
        timeoutMs: 22000,
        accept: 'application/pdf,application/epub+zip,application/octet-stream,*/*'
      };
      if (c.method === 'POST' && c.formFields) {
        reqOpts.body = new URLSearchParams(c.formFields).toString();
        reqOpts.headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
      }
      const res = await httpRequest(c.url, reqOpts);
      if (!res.ok) continue;
      const ab = await res.arrayBuffer();
      const buf = Buffer.from(ab);
      if (buf.length < MIN_BOOK_BYTES) continue;
      const ct = res.headers.get('content-type') || '';
      const cd = res.headers.get('content-disposition') || '';
      const check = validateFileBufferHeader(buf, c.url, ct, cd);
      if (!check.ok) continue;
      return {
        ok: true,
        buf,
        format: check.format,
        mime: check.mime,
        url: c.url,
        title: (info && info.title) || o.title || 'Book'
      };
    } catch (e) {}
  }
  throw new Error('Could not retrieve a verified PDF or EPUB file (size >= 8 KB) from ' + src);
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

module.exports = {
  PROVIDERS,
  MIN_BOOK_BYTES,
  browse,
  detail,
  isAdultEntry,
  validateFileBufferHeader,
  resolveAndFetchBook,
  parseEpubChapters
};
