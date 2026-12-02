import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DESKTOP_DIR = path.resolve('desktop');
const ELECTRON_BIN = path.join(DESKTOP_DIR, 'node_modules', 'electron', 'dist', 'electron.exe');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForCdp(port, timeoutMs = 15000) {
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
    await sleep(200);
  }
  throw new Error('CDP timeout');
}

function connectCdp(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    const pending = new Map();
    const consoleErrors = [];
    const pageErrors = [];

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
        pageErrors.push(`${d?.text || 'Uncaught exception'}: ${d?.exception?.description || d?.exception?.value || JSON.stringify(d)}`);
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        const txt = (msg.params.args || []).map((a) => a.value || a.description || '').join(' ');
        if (!/favicon|ERR_FAILED|net::ERR_ABORTED|Failed to load resource/i.test(txt)) {
          consoleErrors.push(txt);
        }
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
      resolve({ call, evalJs, consoleErrors, pageErrors, close: () => { try { ws.close(); } catch (e) {} } });
    });
    ws.addEventListener('error', reject);
  });
}

function relLum(rgb) {
  const toLin = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLin(rgb[0]) + 0.7152 * toLin(rgb[1]) + 0.0722 * toLin(rgb[2]);
}

function contrastRatio(fg, bg) {
  const l1 = relLum(fg);
  const l2 = relLum(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function parseRgb(str) {
  const m = String(str || '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
}

async function assertGlassRectsMatchDom(cdp, label) {
  const snap = await cdp.evalJs(`(() => {
    const ALLOW_SEL = '#sideRail, #globalSearchForm, .detail-glass-pane';
    const rects = window.SBLiquidGlass && window.SBLiquidGlass.debugRects ? window.SBLiquidGlass.debugRects() : [];
    const issues = [];
    const seenEls = new Set();
    const glassNodes = Array.from(document.querySelectorAll('[data-glass]'));
    for (const n of glassNodes) {
      if (!n.matches(ALLOW_SEL)) {
        issues.push('Forbidden non-allowlist [data-glass] element: ' + (n.id || n.className || n.tagName));
      }
    }
    for (const r of rects) {
      const candidates = glassNodes.filter(el => {
        if (r.id && el.id === r.id) return true;
        if (!r.id && typeof el.className === 'string' && el.className === r.className) return true;
        return false;
      });
      const el = candidates.find(c => {
        if (seenEls.has(c)) return false;
        const br = c.getBoundingClientRect();
        return Math.abs(br.left - r.left) <= 2 && Math.abs(br.top - r.top) <= 2 &&
               Math.abs(br.width - r.width) <= 2 && Math.abs(br.height - r.height) <= 2;
      }) || candidates[0];
      if (!el) {
        issues.push('No matching DOM element for rect ' + JSON.stringify(r));
        continue;
      }
      seenEls.add(el);
      if (!el.isConnected) issues.push('Detached rect: ' + (r.id || r.className));
      if (!el.matches(ALLOW_SEL)) issues.push('Rect outside strict allowlist: ' + (r.id || r.className));
      if (el.closest('.hidden, [hidden], [aria-hidden="true"], #liveGlassLab')) {
        issues.push('Forbidden/hidden ancestor for rect: ' + (r.id || r.className));
      }
      let p = el.parentElement;
      while (p) {
        if (p.hasAttribute('data-glass')) { issues.push('Nested [data-glass] rect: ' + (r.id || r.className)); break; }
        p = p.parentElement;
      }
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) <= 0.08) {
        issues.push('Invisible rect: ' + (r.id || r.className));
      }
      const br = el.getBoundingClientRect();
      const dx = Math.max(
        Math.abs(br.left - r.left),
        Math.abs(br.top - r.top),
        Math.abs(br.width - r.width),
        Math.abs(br.height - r.height)
      );
      if (dx > 1.5) issues.push('Rect delta > 1.5px (' + dx.toFixed(2) + 'px) on ' + (r.id || r.className));
    }
    return { count: rects.length, issues };
  })()`);
  assert.equal(snap.issues.length, 0, `[${label}] Ghost/stale glass rect issues: ${snap.issues.join(' | ')}`);
  assert.ok(snap.count >= 2 && snap.count <= 3, `[${label}] Active glass rect count must be 2..3, got ${snap.count}`);
}

async function main() {
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-geom-test-'));
  const proc = spawn(ELECTRON_BIN, ['.'], {
    cwd: DESKTOP_DIR,
    env: Object.assign({}, process.env, { SB_HEADLESS: '1', SB_USER_DATA: ud }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let cdp = null;

  try {
    const wsUrl = await waitForCdp(9333, 20000);
    cdp = await connectCdp(wsUrl);

    await cdp.evalJs(`(async () => {
      for (let i = 0; i < 45; i++) {
        if (window.SuperBoxUI && window.SBLiquidGlass && document.querySelector('#content .card')) return true;
        await new Promise(r => setTimeout(r, 200));
      }
      throw new Error('Initial Home cards did not paint');
    })()`);
    await sleep(300);

    const viewports = [
      [1440, 900],
      [1366, 768],
      [1280, 720]
    ];

    const dpr = Number(process.env.SB_DPR) || 1;
    for (const [vw, vh] of viewports) {
      console.log(`[GEOM] Checking ${vw}x${vh} (dpr=${dpr})...`);
      await cdp.call('Emulation.setDeviceMetricsOverride', { width: vw, height: vh, deviceScaleFactor: dpr, mobile: false });
      await sleep(220);

      // Home route
      await cdp.evalJs(`(() => { window.SuperBoxUI.renderSection('home'); return true; })()`);
      await sleep(300);
      await assertGlassRectsMatchDom(cdp, `home@${vw}x${vh}`);

      const homeGeom = await cdp.evalJs(`(() => {
        const rail = document.getElementById('sideRail');
        const spans = Array.from(rail.querySelectorAll('.rail-btn span'));
        const clippedLabels = spans.filter(s => s.scrollWidth > s.clientWidth + 1).map(s => s.textContent.trim());
        const brandR = document.getElementById('brandBtn').getBoundingClientRect();
        const topbarR = document.getElementById('topbar').getBoundingClientRect();
        const brandCenterY = brandR.top + brandR.height / 2;
        const topbarCenterY = topbarR.top + topbarR.height / 2;
        const searchR = document.getElementById('globalSearchForm').getBoundingClientRect();
        const searchCenterX = searchR.left + searchR.width / 2;
        const topbarCenterX = topbarR.left + topbarR.width / 2;
        const cards = Array.from(document.querySelectorAll('#content .row-scroll .card')).slice(0, 12);
        const heights = cards.map(c => c.getBoundingClientRect().height);
        const minH = heights.length ? Math.min(...heights) : 0;
        const maxH = heights.length ? Math.max(...heights) : 0;
        const rowScroll = document.querySelector('#content .row-scroll');
        const sbWidth = rowScroll ? getComputedStyle(rowScroll).scrollbarWidth : '';
        const horizOverflow = document.documentElement.scrollWidth > window.innerWidth + 1;
        return {
          clippedLabels,
          brandTopbarDeltaY: Math.abs(brandCenterY - topbarCenterY),
          searchCenterDeltaX: Math.abs(searchCenterX - topbarCenterX),
          cardHeightDelta: maxH - minH,
          sbWidth,
          horizOverflow
        };
      })()`);
      assert.equal(homeGeom.clippedLabels.length, 0, `Clipped rail labels at ${vw}x${vh}: ${homeGeom.clippedLabels.join(', ')}`);
      assert.ok(homeGeom.brandTopbarDeltaY <= 2.5, `Brand centerline vs topbar delta ${homeGeom.brandTopbarDeltaY}px > 2.5px at ${vw}x${vh}`);
      assert.ok(homeGeom.searchCenterDeltaX <= 4, `#globalSearchForm off-center by ${homeGeom.searchCenterDeltaX}px at ${vw}x${vh}`);
      assert.ok(homeGeom.cardHeightDelta <= 2, `Home card height delta ${homeGeom.cardHeightDelta}px > 2px at ${vw}x${vh}`);
      assert.equal(homeGeom.sbWidth, 'none', `Home row-scroll scrollbar must be hidden (got ${homeGeom.sbWidth})`);
      assert.equal(homeGeom.horizOverflow, false, `Horizontal page overflow on Home at ${vw}x${vh}`);

      // Routes + Glass rect integrity + overflow
      for (const sec of ['discover', 'torrents', 'livetv', 'reading', 'downloads']) {
        await cdp.evalJs(`(() => { window.SuperBoxUI.renderSection(${JSON.stringify(sec)}); return true; })()`);
        await sleep(320);
        await assertGlassRectsMatchDom(cdp, `${sec}@${vw}x${vh}`);
        const secCheck = await cdp.evalJs(`(() => {
          const sec = ${JSON.stringify(sec)};
          const overflowX = document.documentElement.scrollWidth > window.innerWidth + 1;
          let extra = {};
          if (sec === 'reading') {
            const firstCover = document.querySelector('#rdBody .rd-cover');
            const r = firstCover ? firstCover.getBoundingClientRect() : null;
            extra.firstCoverTop = r ? r.top : 9999;
            extra.coverW = r ? r.width : 0;
            extra.coverH = r ? r.height : 0;
            extra.hasBookSwitch = document.querySelectorAll('[data-rd-libmode]').length === 2;
            extra.limitY = window.innerHeight * 0.65;
          }
          if (sec === 'downloads') {
            const h1 = document.querySelector('#viewDownloads .dl-headbar h1');
            const gear = document.querySelector('#viewDownloads .dl-gear-btn');
            if (h1 && gear) {
              const hr = h1.getBoundingClientRect();
              const gr = gear.getBoundingClientRect();
              extra.dlDeltaY = Math.abs((hr.top + hr.height / 2) - (gr.top + gr.height / 2));
            }
          }
          return { overflowX, extra };
        })()`);
        assert.equal(secCheck.overflowX, false, `Horizontal overflow on ${sec} at ${vw}x${vh}`);
        if (sec === 'reading') {
          assert.ok(secCheck.extra.firstCoverTop < secCheck.extra.limitY, `Reading first card below 65% fold at ${vw}x${vh}: top=${secCheck.extra.firstCoverTop} limit=${secCheck.extra.limitY}`);
          assert.ok(secCheck.extra.coverW >= 140 && secCheck.extra.coverH >= 200, `Reading cover collapsed (${secCheck.extra.coverW}x${secCheck.extra.coverH}) at ${vw}x${vh}`);
          assert.equal(secCheck.extra.hasBookSwitch, true, 'Reading must render Manga & Comics / Books & PDFs switcher');
        }
        if (sec === 'downloads' && secCheck.extra.dlDeltaY != null) {
          assert.ok(secCheck.extra.dlDeltaY <= 8, `Downloads Settings button misaligned with heading by ${secCheck.extra.dlDeltaY}px`);
        }
      }

      // Settings all 7 tabs + .settings-nav dead gap <= 32px
      await cdp.evalJs(`(() => { window.SuperBoxUI.openSettings('interface'); return true; })()`);
      await sleep(280);
      const setTabs = await cdp.evalJs(`Array.from(document.querySelectorAll('.settings-nav-btn')).map(b => b.getAttribute('data-set-tab'))`);
      assert.equal(setTabs.length, 7, 'Settings must expose 7 tabs');
      for (const tab of setTabs) {
        await cdp.evalJs(`(() => { document.querySelector('[data-set-tab="${tab}"]')?.click(); return true; })()`);
        await sleep(160);
        await assertGlassRectsMatchDom(cdp, `settings:${tab}@${vw}x${vh}`);
        const navSnap = await cdp.evalJs(`(() => {
          const nav = document.querySelector('.settings-nav');
          const btns = Array.from(nav ? nav.querySelectorAll('.settings-nav-btn') : []);
          const last = btns[btns.length - 1];
          const nr = nav.getBoundingClientRect();
          const lr = last.getBoundingClientRect();
          return {
            deadBottomGap: nr.bottom - lr.bottom,
            overflowX: document.documentElement.scrollWidth > window.innerWidth + 1
          };
        })()`);
        assert.ok(navSnap.deadBottomGap <= 32, `Settings nav dead bottom gap ${navSnap.deadBottomGap}px > 32px on tab ${tab} at ${vw}x${vh}`);
        assert.equal(navSnap.overflowX, false, `Horizontal overflow on Settings:${tab} at ${vw}x${vh}`);
      }

      // Detail view + scroll tracking <= 2px + #vpnPanel frosted contrast
      await cdp.evalJs(`(() => { window.SuperBoxUI.openDetail({ kind: 'tmdb', tmdb: 550, mt: 'movie', t: 'Fight Club' }); return true; })()`);
      await sleep(500);
      await assertGlassRectsMatchDom(cdp, `detail@${vw}x${vh}`);

      await cdp.evalJs(`(() => { const c = document.getElementById('content'); if (c) c.scrollTop = 120; return true; })()`);
      await sleep(120);
      await assertGlassRectsMatchDom(cdp, `detail-scrolled@${vw}x${vh}`);

      await cdp.evalJs(`(() => { document.getElementById('vpnChip').click(); return true; })()`);
      await sleep(320);
      await assertGlassRectsMatchDom(cdp, `vpn-open@${vw}x${vh}`);
      const vpnCheck = await cdp.evalJs(`(() => {
        const p = document.getElementById('vpnPanel');
        const card = p ? p.querySelector('.vpn-panel-card') : null;
        const h3 = card ? card.querySelector('h3') : null;
        const cardCs = card ? getComputedStyle(card) : null;
        const h3Cs = h3 ? getComputedStyle(h3) : null;
        return {
          hasDataGlass: !!(p && p.hasAttribute('data-glass')),
          isOpen: !!(p && p.classList.contains('open')),
          backdropFilter: cardCs ? (cardCs.backdropFilter || cardCs.webkitBackdropFilter || '') : '',
          bg: cardCs ? cardCs.backgroundColor : '',
          fg: h3Cs ? h3Cs.color : ''
        };
      })()`);
      assert.equal(vpnCheck.isOpen, true, '#vpnPanel must open');
      assert.equal(vpnCheck.hasDataGlass, false, '#vpnPanel must NOT have data-glass');
      assert.ok(vpnCheck.backdropFilter.includes('blur'), '#vpnPanel card must have CSS backdrop-filter blur');
      const crVpn = contrastRatio(parseRgb(vpnCheck.fg), [16, 20, 34]);
      assert.ok(crVpn >= 4.5, `#vpnPanel text contrast ${crVpn.toFixed(2)}:1 < 4.5:1`);

      await cdp.evalJs(`(() => { document.getElementById('vpnPanelClose').click(); return true; })()`);
      await sleep(320);
      await assertGlassRectsMatchDom(cdp, `vpn-closed@${vw}x${vh}`);
    }

    // break-ui worst-case stress check & instant Home return (< 100ms, zero flash)
    console.log('[GEOM] Checking instant cached Home return & break-ui worst-case stress check...');
    const homeRetMs = await cdp.evalJs(`(() => {
      const t0 = performance.now();
      window.SuperBoxUI.renderSection('home');
      const card = document.querySelector('#content .row-scroll .card');
      return { ms: performance.now() - t0, hasCard: !!card };
    })()`);
    assert.equal(homeRetMs.hasCard, true, 'Instant Home return must render real cards immediately');
    assert.ok(homeRetMs.ms < 100, `Cached Home return took ${homeRetMs.ms.toFixed(1)}ms >= 100ms`);
    await sleep(200);
    const breakCheck = await cdp.evalJs(`(() => {
      const strip = document.querySelector('#content .row-scroll');
      const baseCard = strip ? strip.querySelector('.card') : null;
      if (!strip || !baseCard) return { ok: false, reason: 'no base card' };
      const clone1 = baseCard.cloneNode(true);
      clone1.querySelector('.t').textContent = 'Aleksandra Wisniewska-Kowalczyk Supercalifragilisticexpialidocious Unbroken Title Without Spaces Or Breaks 2026 Director Cut';
      clone1.querySelector('.s').textContent = '2026 · ★ 9.9 · 1,284 min · Extremely Long Metadata String';
      const clone2 = baseCard.cloneNode(true);
      clone2.querySelector('.t').textContent = 'J';
      clone2.querySelector('.s').textContent = '\u00A0';
      const img2 = clone2.querySelector('img');
      if (img2) { img2.src = 'http://127.0.0.1:1/missing.jpg'; }
      strip.prepend(clone2);
      strip.prepend(clone1);
      const cards = Array.from(strip.querySelectorAll('.card')).slice(0, 6);
      const hs = cards.map(c => c.getBoundingClientRect().height);
      const t1 = clone1.querySelector('.t');
      return {
        ok: true,
        heightDelta: Math.max(...hs) - Math.min(...hs),
        truncated: t1.scrollWidth > t1.clientWidth,
        titleHeight: t1.getBoundingClientRect().height,
        overflowX: document.documentElement.scrollWidth > window.innerWidth + 1
      };
    })()`);
    assert.equal(breakCheck.ok, true);
    assert.ok(breakCheck.heightDelta <= 2, `break-ui card height delta ${breakCheck.heightDelta}px > 2px`);
    assert.equal(breakCheck.truncated, true, 'break-ui ultra-long title must truncate cleanly on 1 line');
    assert.ok(breakCheck.titleHeight <= 20, `break-ui title wrapped vertically: ${breakCheck.titleHeight}px`);
    assert.equal(breakCheck.overflowX, false, 'break-ui caused horizontal page overflow');

    // WebGL2 pause while #playerView is open
    console.log('[GEOM] Checking WebGL2 auto-pause on #playerView open...');
    const playerPause = await cdp.evalJs(`(async () => {
      window.SuperBoxUI.openDemoPlayer('Player Pause Check', 0);
      await new Promise(r => setTimeout(r, 150));
      const whileOpen = window.SBLiquidGlass.getConfig().paused;
      document.getElementById('pClose').click();
      await new Promise(r => setTimeout(r, 150));
      const afterClose = window.SBLiquidGlass.getConfig().paused;
      return { whileOpen, afterClose };
    })()`);
    assert.equal(playerPause.whileOpen, true, 'WebGL2 must pause while #playerView is open');
    assert.equal(playerPause.afterClose, false, 'WebGL2 must resume when #playerView closes');

    assert.equal(cdp.pageErrors.length, 0, `Uncaught pageErrors: ${cdp.pageErrors.join(' | ')}`);
    assert.equal(cdp.consoleErrors.length, 0, `App console.errors: ${cdp.consoleErrors.join(' | ')}`);
    console.log('ALL V2 GEOMETRY, GHOST-GLASS & BREAK-UI VERIFICATIONS PASSED.');
  } finally {
    if (cdp) cdp.close();
    try { proc.kill('SIGKILL'); } catch (e) {}
    try { fs.rmSync(ud, { recursive: true, force: true }); } catch (e) {}
  }
}

main().catch((err) => {
  console.error('GEOMETRY VERIFICATION FAILED:', err);
  process.exit(1);
});
