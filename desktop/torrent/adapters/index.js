'use strict';

const DEFAULT_TIMEOUT_MS = 8000;

const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:135.0) Gecko/20100101 Firefox/135.0'
];

let uaIdx = 0;
function nextUa() {
  const ua = USER_AGENTS[uaIdx % USER_AGENTS.length];
  uaIdx++;
  return ua;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function decodeXmlEntities(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      try { return String.fromCodePoint(parseInt(h, 16)); } catch (e) { return _; }
    })
    .replace(/&#(\d+);/g, (_, d) => {
      try { return String.fromCodePoint(parseInt(d, 10)); } catch (e) { return _; }
    })
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .trim();
}

function xmlTagValue(block, tagName) {
  const re = new RegExp(`<(?:[a-z0-9_-]+:)?${tagName}\\b[^>]*>([\\s\\S]*?)<\\/(?:[a-z0-9_-]+:)?${tagName}>`, 'i');
  const m = String(block || '').match(re);
  return m ? decodeXmlEntities(m[1]) : '';
}

/**
 * Shared HTTP client for torrent adapters:
 * - Strict 8-second overall timeout budget
 * - User-Agent rotation
 * - Bounded backoff on HTTP 429 / 503
 */
async function adapterFetch(url, opts) {
  const o = opts || {};
  const fetchImpl = o.fetchImpl || globalThis.fetch;
  const timeoutMs = Math.max(500, Math.min(15000, Number(o.timeoutMs) || DEFAULT_TIMEOUT_MS));
  const deadline = Date.now() + timeoutMs;
  const maxAttempts = o.retries != null ? o.retries : 2;
  let lastErr = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining <= 120) {
      throw lastErr || new Error('timeout');
    }
    const ctl = new AbortController();
    const timer = setTimeout(() => {
      try { ctl.abort(new Error('timeout')); } catch (e) {}
    }, remaining);

    try {
      const headers = Object.assign({
        'User-Agent': nextUa(),
        'Accept': o.accept || 'application/json, application/xml, text/xml, */*',
        'Accept-Language': 'en-US,en;q=0.9'
      }, o.headers || {});

      const res = await fetchImpl(url, {
        method: o.method || 'GET',
        headers,
        body: o.body,
        signal: ctl.signal
      });
      clearTimeout(timer);

      if ((res.status === 429 || res.status === 503) && attempt + 1 < maxAttempts) {
        const ra = Number(res.headers && res.headers.get && res.headers.get('retry-after')) || 0;
        const waitMs = Math.min(deadline - Date.now() - 250, Math.max(350, ra ? ra * 1000 : 450 * Math.pow(2, attempt)));
        if (waitMs > 120) {
          await sleep(waitMs);
          continue;
        }
      }

      if (!res.ok) {
        throw new Error('HTTP ' + res.status);
      }

      const text = await res.text();
      return text;
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      if (err && (err.name === 'AbortError' || /timeout/i.test(String(err.message || '')))) {
        throw err;
      }
      if (attempt + 1 < maxAttempts && (deadline - Date.now()) > 500) {
        await sleep(Math.min(350, deadline - Date.now() - 250));
        continue;
      }
      throw err;
    }
  }
  throw lastErr || new Error('adapter request failed');
}

async function adapterFetchJson(url, opts) {
  const txt = await adapterFetch(url, opts);
  const trimmed = String(txt || '').trim();
  if (!trimmed || trimmed.charAt(0) === '<') {
    throw new Error('non-JSON response');
  }
  return JSON.parse(trimmed);
}

function getAllAdapters() {
  return [
    require('./apibay'),
    require('./knaben'),
    require('./bitsearch'),
    require('./torrents-csv'),
    require('./yts'),
    require('./eztv'),
    require('./nyaa'),
    require('./torrentio'),
    require('./archive'),
    require('./torznab')
  ];
}

async function runAdapterWithTelemetry(adapter, q, ctx) {
  const t0 = Date.now();
  const timeoutMs = Math.max(500, Math.min(12000, Number(ctx && ctx.timeoutMs) || DEFAULT_TIMEOUT_MS));
  try {
    const work = Promise.resolve(adapter.search(q, Object.assign({}, ctx, { timeoutMs })));
    const items = await Promise.race([
      work,
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), timeoutMs + 150))
    ]);
    const list = Array.isArray(items) ? items : [];
    return {
      source: adapter.name,
      ok: true,
      count: list.length,
      ms: Date.now() - t0,
      items: list
    };
  } catch (err) {
    return {
      source: adapter.name,
      ok: false,
      count: 0,
      ms: Date.now() - t0,
      error: String((err && err.message) || err || 'failed').slice(0, 120),
      items: []
    };
  }
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  nextUa,
  decodeXmlEntities,
  xmlTagValue,
  adapterFetch,
  adapterFetchJson,
  getAllAdapters,
  runAdapterWithTelemetry
};
