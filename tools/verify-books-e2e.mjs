import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DESKTOP_DIR = path.resolve('desktop');
const ELECTRON_BIN = path.join(DESKTOP_DIR, 'node_modules', 'electron', 'dist', 'electron.exe');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ADULT_LEAK_RE = /\b(?:erotica|porn\s*comics?|velamma|18\+|nsfw|hentai|smut|xxx|savita\s*bhabhi)\b/i;

async function waitForCdp(port, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (r.ok) {
        const list = await r.json();
        const page = list.find((t) => t && t.type === 'page' && t.webSocketDebuggerUrl);
        if (page) return page.webSocketDebuggerUrl;
      }
    } catch (e) {}
    await sleep(250);
  }
  throw new Error('CDP timeout');
}

function connectCdp(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    const pending = new Map();
    const consoleErrors = [];

    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)));
        else res(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params?.exceptionDetails;
        if (d?.url === 'node:electron/js2c/sandbox_bundle') return;
        consoleErrors.push(`${d?.text || 'Uncaught exception'}: ${d?.exception?.description || d?.exception?.value || JSON.stringify(d)}`);
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        const txt = (msg.params.args || []).map((a) => a.value || a.description || '').join(' ');
        if (!/favicon|ERR_FAILED|net::ERR_ABORTED|Failed to load resource/i.test(txt)) consoleErrors.push(txt);
      }
    });
    ws.addEventListener('open', async () => {
      const call = (method, params = {}) => new Promise((res, rej) => {
        const id = nextId++;
        pending.set(id, { res, rej });
        ws.send(JSON.stringify({ id, method, params }));
      });
      await call('Runtime.enable');
      await call('Page.enable');
      const evalJs = async (expression) => {
        const out = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
        if (out.exceptionDetails) throw new Error(out.exceptionDetails.exception?.description || 'Eval failed');
        return out.result?.value;
      };
      resolve({ call, evalJs, consoleErrors, close: () => { try { ws.close(); } catch (e) {} } });
    });
    ws.addEventListener('error', reject);
  });
}

async function verifyPdfJsCanvasInReader(cdp, label) {
  const tStart = Date.now();
  const res = await cdp.evalJs(`(async () => {
    let sawLoader = false;
    for (let i = 0; i < 60; i++) {
      if (document.getElementById('bookReaderLoading')) sawLoader = true;
      const err = document.getElementById('rdBookError');
      if (err) return { ok: false, error: err.textContent.trim() };
      const c = document.getElementById('bookReaderCanvas');
      const inp = document.getElementById('rdBookPageInput');
      if (c && inp && c.width > 300 && c.height > 400) {
        const ctx = c.getContext('2d');
        const sx = Math.min(c.width, 240);
        const sy = Math.min(c.height, 240);
        const data = ctx.getImageData(Math.floor((c.width - sx) / 2), Math.floor((c.height - sy) / 2), sx, sy).data;
        let minLum = 255, maxLum = 0;
        const uniq = new Set();
        for (let p = 0; p < data.length; p += 16) {
          const r = data[p], g = data[p + 1], b = data[p + 2];
          const lum = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
          if (lum < minLum) minLum = lum;
          if (lum > maxLum) maxLum = lum;
          uniq.add((r >> 4) + ',' + (g >> 4) + ',' + (b >> 4));
        }
        const total = parseInt(inp.getAttribute('max') || '1', 10) || 1;
        if (uniq.size >= 2 && (maxLum - minLum) >= 10) {
          return { ok: true, sawLoader, width: c.width, height: c.height, page: Number(inp.value), pageCount: total, uniqColors: uniq.size, lumSpread: maxLum - minLum };
        }
      }
      await new Promise(r => setTimeout(r, 250));
    }
    const stTxt = document.getElementById('rdBookStatusText')?.textContent || '';
    return { ok: false, error: 'Timed out waiting for PDF.js canvas render (last status: ' + stTxt + ')' };
  })()`);
  const elapsedMs = Date.now() - tStart;
  console.log(`  [${label}] PDF.js Canvas (${elapsedMs}ms):`, JSON.stringify(res));
  assert.equal(res.ok, true, `${label} PDF.js canvas must render real page pixels (no blank gray screen): ${res.error || ''}`);
  assert.ok(elapsedMs < 15000, `${label} must render Page 1 in < 15s (took ${elapsedMs}ms)`);
  assert.ok(res.width > 300 && res.height > 400, `${label} canvas dimensions must be > 300x400`);
  assert.ok(res.pageCount >= 1, `${label} pageCount must be >= 1`);

  if (res.pageCount >= 2) {
    const nextRes = await cdp.evalJs(`(async () => {
      const btn = document.getElementById('rdRNext');
      if (!btn || btn.disabled) return { ok: false, reason: 'Next button disabled' };
      btn.click();
      await new Promise(r => setTimeout(r, 450));
      const inp = document.getElementById('rdBookPageInput');
      return { ok: Number(inp && inp.value) === 2, pageNow: Number(inp && inp.value) };
    })()`);
    console.log(`  [${label}] Page step 1->2:`, JSON.stringify(nextRes));
    assert.equal(nextRes.ok, true, `${label} Next button must advance page 1 -> 2 cleanly`);
  }

  await cdp.evalJs(`(() => { const b = document.getElementById('rdRBack'); if (b) b.click(); return true; })()`);
  await sleep(200);
}

async function main() {
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-books-e2e-'));
  const proc = spawn(ELECTRON_BIN, ['.'], {
    cwd: DESKTOP_DIR,
    env: Object.assign({}, process.env, { SB_HEADLESS: '1', SB_USER_DATA: ud }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let cdp = null;

  try {
    const wsUrl = await waitForCdp(9333, 25000);
    cdp = await connectCdp(wsUrl);

    await cdp.evalJs(`(async () => {
      for (let i = 0; i < 45; i++) {
        if (window.SuperBoxUI && window.READER && window.SC) return true;
        await new Promise(r => setTimeout(r, 200));
      }
      throw new Error('App did not initialize');
    })()`);

    console.log('[BOOKS-E2E] 0. Verifying persist:sb-books fingerprint hardening...');
    const sessInfo = await cdp.evalJs(`(async () => {
      const B = await window.SC.base();
      return fetch(B + '/api/books/session-info?probe=1', { cache: 'no-store' }).then(r => r.json());
    })()`);
    console.log('  persist:sb-books info:', JSON.stringify(sessInfo));
    assert.equal(sessInfo.ok, true, 'Session info endpoint must succeed');
    assert.equal(sessInfo.hasElectronInUa, false, 'persist:sb-books User-Agent must NOT contain Electron');
    assert.equal(/electron/i.test(String(sessInfo.ua || '')), false, 'Navigator UA inside persist:sb-books must NOT contain Electron');
    assert.equal(sessInfo.webdriverVal, 'undefined', 'navigator.webdriver inside persist:sb-books must be undefined');
    assert.equal(sessInfo.hasChrome, true, 'window.chrome must exist inside persist:sb-books');

    console.log('[BOOKS-E2E] 1. Browse Gate across all 4 sources + Cloudflare verify endpoint contract...');
    const browseReport = await cdp.evalJs(`(async () => {
      const B = await window.SC.base();
      const get = (u) => fetch(B + u, { cache: 'no-store' }).then(r => r.json());
      const [pdfroom, pdfdrive, readanybook, oceanofpdf, allNormal, adultPorn, adultErotica, adultVelamma] = await Promise.all([
        get('/api/books/browse?source=pdfroom&page=1&adult=0'),
        get('/api/books/browse?source=pdfdrive&page=1&adult=0'),
        get('/api/books/browse?source=readanybook&page=1&adult=0'),
        get('/api/books/browse?source=oceanofpdf&page=1&adult=0'),
        get('/api/books/browse?source=all&page=1&adult=0'),
        get('/api/books/browse?source=pdfroom&category=porn-comics&page=1&adult=1'),
        get('/api/books/browse?source=pdfroom&category=erotica&page=1&adult=1'),
        get('/api/books/browse?source=pdfroom&category=velamma&page=1&adult=1')
      ]);
      const twisted = await get('/api/books/browse?source=pdfroom&q=twisted+love&page=1&adult=0');
      const laws48 = await get('/api/books/browse?source=pdfdrive&q=48+laws+of+power&page=1&adult=0');
      const verifyOcean = await fetch(B + '/api/books/verify?source=oceanofpdf', { method: 'POST' }).then(r => r.json());
      const verifyRab = await fetch(B + '/api/books/verify?source=readanybook', { method: 'POST' }).then(r => r.json());
      return {
        counts: {
          pdfroom: (pdfroom.items || []).length,
          pdfdrive: (pdfdrive.items || []).length,
          readanybook: (readanybook.items || []).length,
          oceanofpdf: (oceanofpdf.items || []).length,
          allNormal: (allNormal.items || []).length,
          adultPorn: (adultPorn.items || []).length,
          adultErotica: (adultErotica.items || []).length,
          adultVelamma: (adultVelamma.items || []).length
        },
        readanybookMeta: { blocked: readanybook.blocked, verifyUrl: readanybook.verifyUrl, sources: readanybook.sources },
        oceanofpdfMeta: { blocked: oceanofpdf.blocked, verifyUrl: oceanofpdf.verifyUrl, sources: oceanofpdf.sources },
        verifyOcean,
        verifyRab,
        normalItemsSample: (allNormal.items || []).concat(pdfroom.items || []),
        twistedBook: (twisted.items || [])[0] || (pdfroom.items || [])[0] || null,
        laws48Book: (laws48.items || [])[0] || (pdfdrive.items || [])[0] || null,
        adultSample: (adultVelamma.items || [])[0] || (adultPorn.items || [])[0] || (adultErotica.items || [])[0] || null
      };
    })()`);

    console.log('  Live Browse Counts:', JSON.stringify(browseReport.counts));
    console.log('  Verify contracts:', JSON.stringify({ ocean: browseReport.verifyOcean, rab: browseReport.verifyRab }));

    assert.ok(browseReport.counts.pdfroom >= 10, `PDF Room normal count must be >=10, got ${browseReport.counts.pdfroom}`);
    assert.ok(browseReport.counts.pdfdrive >= 10, `PDF Drive normal count must be >=10, got ${browseReport.counts.pdfdrive}`);
    assert.ok(browseReport.counts.allNormal >= 20, `All Books normal count must be >=20, got ${browseReport.counts.allNormal}`);
    assert.ok(browseReport.counts.adultPorn >= 5 && browseReport.counts.adultErotica >= 5 && browseReport.counts.adultVelamma >= 5, 'PDF Room adult categories must load');
    if (browseReport.counts.oceanofpdf === 0) {
      assert.equal(browseReport.oceanofpdfMeta.blocked, true, 'Blocked OceanofPDF must report blocked: true');
      assert.ok(String(browseReport.oceanofpdfMeta.verifyUrl).includes('oceanofpdf.com'), 'Blocked OceanofPDF must return verifyUrl');
    }
    if (browseReport.counts.readanybook === 0) {
      assert.equal(browseReport.readanybookMeta.blocked, true, 'Blocked ReadAnyBook must report blocked: true');
      assert.ok(String(browseReport.readanybookMeta.verifyUrl).includes('readanybook.com'), 'Blocked ReadAnyBook must return verifyUrl');
    }
    assert.equal(browseReport.verifyOcean.ok, true, 'POST /api/books/verify?source=oceanofpdf must respond cleanly');
    assert.equal(browseReport.verifyRab.ok, true, 'POST /api/books/verify?source=readanybook must respond cleanly');

    for (const it of browseReport.normalItemsSample) {
      const hay = [it.title, it.genre, it.url, (it.tags || []).join(' ')].join(' ');
      assert.equal(ADULT_LEAK_RE.test(hay), false, `Adult item leaked into normal books: ${hay}`);
    }
    assert.ok(browseReport.twistedBook && browseReport.laws48Book && browseReport.adultSample, 'Must find sample books');

    console.log('[BOOKS-E2E] 2. Progressive /api/books/prepare + /api/books/status + HTTP 206 /api/books/stream Gate...');
    const streamGate = await cdp.evalJs(`(async () => {
      const B = await window.SC.base();
      const b = ${JSON.stringify(browseReport.twistedBook)};
      let prep = await fetch(B + '/api/books/prepare', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: b.source, url: b.url, title: b.title, format: 'pdf' })
      }).then(r => r.json());
      if (!prep.ok) return { ok: false, error: prep.error || 'prepare failed' };
      const stages = [prep.stage];
      const deadline = Date.now() + 30000;
      while (!prep.ready && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 200));
        prep = await fetch(B + '/api/books/status/' + encodeURIComponent(prep.jobId), { cache: 'no-store' }).then(r => r.json());
        if (stages[stages.length - 1] !== prep.stage) stages.push(prep.stage);
        if (prep.stage === 'error') return { ok: false, error: prep.error };
      }
      if (!prep.ready) return { ok: false, error: 'prepare timeout' };
      const rangeRes = await fetch(B + prep.streamUrl, { headers: { Range: 'bytes=0-1023' } });
      const buf = new Uint8Array(await rangeRes.arrayBuffer());
      const head = String.fromCharCode.apply(null, Array.from(buf.slice(0, 8)));
      return {
        ok: true,
        stages,
        bytes: prep.bytes,
        streamUrl: prep.streamUrl,
        status206: rangeRes.status,
        acceptRanges: rangeRes.headers.get('accept-ranges'),
        contentRange: rangeRes.headers.get('content-range'),
        len: buf.length,
        head
      };
    })()`);
    console.log('  HTTP 206 Streaming Gate:', JSON.stringify(streamGate));
    assert.equal(streamGate.ok, true, `Stream prepare gate failed: ${streamGate.error || ''}`);
    assert.equal(streamGate.status206, 206, 'GET /api/books/stream/:id with Range must return HTTP 206');
    assert.equal(streamGate.acceptRanges, 'bytes', 'Stream must advertise Accept-Ranges: bytes');
    assert.ok(/^bytes 0-1023\/\d+$/.test(String(streamGate.contentRange || '')), `Invalid Content-Range: ${streamGate.contentRange}`);
    assert.equal(streamGate.head.startsWith('%PDF-'), true, `Range slice must start with %PDF-, got ${streamGate.head}`);

    console.log('[BOOKS-E2E] 3. Native Progressive PDF.js UI Render Gate (PDF Room + PDF Drive)...');
    await cdp.evalJs(`(async () => {
      window.SuperBoxUI.renderSection('reading');
      await new Promise(r => setTimeout(r, 250));
      const b = document.querySelector('[data-rd-libmode="books"]');
      if (b) b.click();
      await new Promise(r => setTimeout(r, 250));
      window.READER.open(Object.assign({}, ${JSON.stringify(browseReport.twistedBook)}, { _isBook: true }));
      await new Promise(r => setTimeout(r, 300));
      document.querySelector('[data-rd-book-read]').click();
      return true;
    })()`);
    await verifyPdfJsCanvasInReader(cdp, 'PDF Room (' + browseReport.twistedBook.title + ')');

    await cdp.evalJs(`(async () => {
      window.READER.open(Object.assign({}, ${JSON.stringify(browseReport.laws48Book)}, { _isBook: true }));
      await new Promise(r => setTimeout(r, 300));
      document.querySelector('[data-rd-book-read]').click();
      return true;
    })()`);
    await verifyPdfJsCanvasInReader(cdp, 'PDF Drive (' + browseReport.laws48Book.title + ')');

    console.log('[BOOKS-E2E] 4. Verified Offline Download + Adult Isolation Gate...');
    const dlResult = await cdp.evalJs(`(async () => {
      const B = await window.SC.base();
      const postDl = (book, adult) => fetch(B + '/api/dl/book', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: book.title, url: book.url, source: book.source, format: 'pdf', cover: book.cover || '', adult: !!adult
        })
      }).then(r => r.json());
      const r1 = await postDl(${JSON.stringify(browseReport.twistedBook)}, false);
      const rAdult = await postDl(${JSON.stringify(browseReport.adultSample)}, true);
      const ids = [r1.item.id, rAdult.item.id];
      const deadline = Date.now() + 45000;
      let latest = [];
      while (Date.now() < deadline) {
        const items = (await fetch(B + '/api/dl').then(r => r.json())).items || [];
        latest = ids.map(id => items.find(x => x.id === id)).filter(Boolean);
        if (latest.length === 2 && latest.every(x => x.status === 'completed' || x.status === 'error')) break;
        await new Promise(r => setTimeout(r, 400));
      }
      return { ok: true, items: latest };
    })()`);
    assert.equal(dlResult.items.length, 2);
    for (const it of dlResult.items) {
      assert.equal(it.status, 'completed', `Offline download failed: ${it.error}`);
      assert.ok(Number(it.total) >= 8192);
    }

    assert.equal(cdp.consoleErrors.length, 0, `Unexpected console/page errors: ${cdp.consoleErrors.join(' | ')}`);
    console.log('ALL HARDENED BOOKS E2E CHECKS PASSED.');
  } finally {
    if (cdp) cdp.close();
    try { proc.kill('SIGKILL'); } catch (e) {}
    try { fs.rmSync(ud, { recursive: true, force: true }); } catch (e) {}
  }
}

main().catch((err) => {
  console.error('BOOKS E2E FAILED:', err);
  process.exit(1);
});
