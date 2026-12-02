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
  const res = await cdp.evalJs(`(async () => {
    for (let i = 0; i < 160; i++) {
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
          return { ok: true, width: c.width, height: c.height, page: Number(inp.value), pageCount: total, uniqColors: uniq.size, lumSpread: maxLum - minLum };
        }
      }
      await new Promise(r => setTimeout(r, 300));
    }
    return { ok: false, error: 'Timed out waiting for PDF.js canvas render' };
  })()`);
  console.log(`  [${label}] PDF.js Canvas:`, JSON.stringify(res));
  assert.equal(res.ok, true, `${label} PDF.js canvas must render real page pixels (no blank gray screen): ${res.error || ''}`);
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

    console.log('[BOOKS-E2E] 1. Browse Gate across all 4 sources (adult=0) + PDF Room adult categories (adult=1)...');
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
        sourcesMeta: {
          readanybook: readanybook.sources,
          oceanofpdf: oceanofpdf.sources
        },
        normalItemsSample: (allNormal.items || []).concat(pdfroom.items || []),
        twistedBook: (twisted.items || [])[0] || (pdfroom.items || [])[0] || null,
        laws48Book: (laws48.items || [])[0] || (pdfdrive.items || [])[0] || null,
        adultSample: (adultVelamma.items || [])[0] || (adultPorn.items || [])[0] || (adultErotica.items || [])[0] || null
      };
    })()`);

    console.log('  Live Browse Counts:', JSON.stringify(browseReport.counts));
    console.log('  ReadAnyBook/OceanofPDF Source Meta:', JSON.stringify(browseReport.sourcesMeta));

    assert.ok(browseReport.counts.pdfroom >= 10, `PDF Room normal count must be >=10, got ${browseReport.counts.pdfroom}`);
    assert.ok(browseReport.counts.pdfdrive >= 10, `PDF Drive normal count must be >=10, got ${browseReport.counts.pdfdrive}`);
    assert.ok(browseReport.counts.allNormal >= 20, `All Books normal count must be >=20, got ${browseReport.counts.allNormal}`);
    assert.ok(browseReport.counts.adultPorn >= 5, `PDF Room porn-comics count must be >=5, got ${browseReport.counts.adultPorn}`);
    assert.ok(browseReport.counts.adultErotica >= 5, `PDF Room erotica count must be >=5, got ${browseReport.counts.adultErotica}`);
    assert.ok(browseReport.counts.adultVelamma >= 5, `PDF Room velamma count must be >=5, got ${browseReport.counts.adultVelamma}`);

    for (const it of browseReport.normalItemsSample) {
      const hay = [it.title, it.genre, it.url, (it.tags || []).join(' ')].join(' ');
      assert.equal(ADULT_LEAK_RE.test(hay), false, `Adult item leaked into normal books: ${hay}`);
    }
    assert.ok(browseReport.twistedBook, 'Must find a live PDF Room book');
    assert.ok(browseReport.laws48Book, 'Must find a live PDF Drive book');
    assert.ok(browseReport.adultSample, 'Must find a live PDF Room adult book');

    console.log('[BOOKS-E2E] 2. Native PDF.js Render Gate (PDF Room + PDF Drive)...');
    // Navigate to Reading -> Books & PDFs and open PDF Room book
    await cdp.evalJs(`(async () => {
      window.SuperBoxUI.renderSection('reading');
      await new Promise(r => setTimeout(r, 250));
      const b = document.querySelector('[data-rd-libmode="books"]');
      if (b) b.click();
      await new Promise(r => setTimeout(r, 250));
      window.READER.open(Object.assign({}, ${JSON.stringify(browseReport.twistedBook)}, { _isBook: true }));
      await new Promise(r => setTimeout(r, 350));
      const readBtn = document.querySelector('[data-rd-book-read]');
      if (!readBtn) throw new Error('Missing Read button on PDF Room detail');
      readBtn.click();
      return true;
    })()`);
    await verifyPdfJsCanvasInReader(cdp, 'PDF Room (' + browseReport.twistedBook.title + ')');

    // Open PDF Drive book (48 Laws of Power or first PDF Drive title)
    await cdp.evalJs(`(async () => {
      window.READER.open(Object.assign({}, ${JSON.stringify(browseReport.laws48Book)}, { _isBook: true }));
      await new Promise(r => setTimeout(r, 350));
      const readBtn = document.querySelector('[data-rd-book-read]');
      if (!readBtn) throw new Error('Missing Read button on PDF Drive detail');
      readBtn.click();
      return true;
    })()`);
    await verifyPdfJsCanvasInReader(cdp, 'PDF Drive (' + browseReport.laws48Book.title + ')');

    console.log('[BOOKS-E2E] 3. Verified Offline Download Gate (PDF Room + PDF Drive + Read Offline)...');
    const dlResult = await cdp.evalJs(`(async () => {
      const B = await window.SC.base();
      const postDl = (book, adult) => fetch(B + '/api/dl/book', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: book.title,
          url: book.url,
          source: book.source,
          format: 'pdf',
          cover: book.cover || '',
          adult: !!adult
        })
      }).then(r => r.json());

      const r1 = await postDl(${JSON.stringify(browseReport.twistedBook)}, false);
      const r2 = await postDl(${JSON.stringify(browseReport.laws48Book)}, false);
      const rAdult = await postDl(${JSON.stringify(browseReport.adultSample)}, true);
      if (!r1.ok || !r2.ok || !rAdult.ok) return { ok: false, r1, r2, rAdult };

      const ids = [r1.item.id, r2.item.id, rAdult.item.id];
      const deadline = Date.now() + 55000;
      let latest = [];
      while (Date.now() < deadline) {
        const listRes = await fetch(B + '/api/dl').then(r => r.json());
        const items = listRes.items || [];
        latest = ids.map(id => items.find(x => x.id === id)).filter(Boolean);
        if (latest.length === 3 && latest.every(x => x.status === 'completed' || x.status === 'error')) break;
        await new Promise(r => setTimeout(r, 500));
      }
      return { ok: true, items: latest };
    })()`);

    assert.equal(dlResult.ok, true, 'POST /api/dl/book must accept requests');
    assert.equal(dlResult.items.length, 3, 'All 3 book download items must appear in /api/dl');
    for (const it of dlResult.items) {
      console.log(`  Download [${it.source}] "${it.title}": status=${it.status} total=${it.total} error=${it.error || 'none'}`);
      assert.equal(it.status, 'completed', `Book download failed for ${it.title}: ${it.error}`);
      assert.ok(Number(it.total) >= 8192, `Downloaded book must be >= 8 KB, got ${it.total}`);
      const pdfFile = path.join(ud, 'downloads', it.id, 'media.pdf');
      assert.equal(fs.existsSync(pdfFile), true, `Offline file must exist at ${pdfFile}`);
      const head = fs.readFileSync(pdfFile).subarray(0, 8).toString('latin1');
      assert.equal(head.startsWith('%PDF-'), true, `Offline file ${pdfFile} must have %PDF- magic bytes (got ${head})`);
    }

    // Verify Downloads -> Reading shows Read Offline & opens offline PDF in PDF.js
    await cdp.evalJs(`(async () => {
      window.SuperBoxUI.renderSection('downloads');
      await new Promise(r => setTimeout(r, 400));
      const txt = document.getElementById('viewDownloads')?.textContent || '';
      if (!txt.includes(${JSON.stringify(browseReport.twistedBook.title.slice(0, 12))})) {
        throw new Error('Completed PDF Room book missing in family Downloads');
      }
      if (txt.includes(${JSON.stringify(browseReport.adultSample.title.slice(0, 12))})) {
        throw new Error('Adult book leaked into family Downloads!');
      }
      const btn = Array.from(document.querySelectorAll('#viewDownloads .dl-done-card button')).find(b => /Read Offline/i.test(b.textContent));
      if (!btn) throw new Error('Missing Read Offline button on downloaded book');
      btn.click();
      return true;
    })()`);
    await verifyPdfJsCanvasInReader(cdp, 'Offline Downloaded Book');

    console.log('[BOOKS-E2E] 4. Adult Isolation & 18+ Reading Books Sub-filters Gate...');
    const adultUi = await cdp.evalJs(`(async () => {
      document.querySelector('#sideRail button[data-sec="more-content"]').click();
      await new Promise(r => setTimeout(r, 200));
      document.getElementById('vaultPassInput').value = 'SUPERBOX@123';
      document.getElementById('vaultPassForm').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
      await new Promise(r => setTimeout(r, 200));
      document.getElementById('ageGateConfirm').click();
      await new Promise(r => setTimeout(r, 250));
      window.SuperBoxUI.renderSection('adult-reading');
      await new Promise(r => setTimeout(r, 250));
      const bMode = document.querySelector('[data-rd-libmode="books"]');
      if (!bMode) throw new Error('Missing Books & PDFs mode toggle inside 18+ Reading');
      bMode.click();
      await new Promise(r => setTimeout(r, 400));
      const subBtns = Array.from(document.querySelectorAll('[data-rd-book-src]')).map(b => b.textContent.trim());
      const velBtn = document.querySelector('[data-rd-book-src="pdfroom-velamma"]');
      if (velBtn) velBtn.click();
      for (let i = 0; i < 30; i++) {
        if (document.querySelectorAll('.rd-card[data-rd-open]').length >= 4) break;
        await new Promise(r => setTimeout(r, 300));
      }
      const velCards = document.querySelectorAll('.rd-card[data-rd-open]').length;

      // Verify Private Downloads shows adult book and hides family books
      window.SuperBoxUI.renderSection('private-downloads');
      await new Promise(r => setTimeout(r, 350));
      const privTxt = document.getElementById('viewPrivateDownloads')?.textContent || '';
      const hasAdultInPriv = privTxt.includes(${JSON.stringify(browseReport.adultSample.title.slice(0, 12))});
      const hasSafeInPriv = privTxt.includes(${JSON.stringify(browseReport.twistedBook.title.slice(0, 12))});

      // Auto-relock back to Home -> verify family Downloads still hides adult book
      window.SuperBoxUI.renderSection('home');
      await new Promise(r => setTimeout(r, 150));
      window.SuperBoxUI.renderSection('downloads');
      await new Promise(r => setTimeout(r, 300));
      const famTxtAfter = document.getElementById('viewDownloads')?.textContent || '';
      const hiddenAfterRelock = !famTxtAfter.includes(${JSON.stringify(browseReport.adultSample.title.slice(0, 12))});

      return { subBtns, velCards, hasAdultInPriv, hasSafeInPriv, hiddenAfterRelock };
    })()`);
    console.log('  Adult 18+ Reading & Isolation:', JSON.stringify(adultUi));
    assert.ok(adultUi.subBtns.includes('PDF Room: Porn Comics') && adultUi.subBtns.includes('PDF Room: Erotica') && adultUi.subBtns.includes('PDF Room: Velamma'), '18+ Books sub-filters must appear');
    assert.ok(adultUi.velCards >= 4, `Expected >=4 Velamma cards in 18+ Reading, got ${adultUi.velCards}`);
    assert.equal(adultUi.hasAdultInPriv, true, 'Adult book must appear in Private Downloads');
    assert.equal(adultUi.hasSafeInPriv, false, 'Safe book must not appear in Private Downloads');
    assert.equal(adultUi.hiddenAfterRelock, true, 'Adult book must remain hidden in family Downloads after relock');

    assert.equal(cdp.consoleErrors.length, 0, `Unexpected console/page errors: ${cdp.consoleErrors.join(' | ')}`);
    console.log('ALL LIVE BOOKS E2E CHECKS PASSED.');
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
