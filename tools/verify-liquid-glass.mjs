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
    await sleep(300);
  }
  throw new Error('CDP port did not become ready');
}

function connectCdp(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    const pending = new Map();
    const errors = [];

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
        errors.push(`${d?.text || 'Runtime exception'}: ${d?.exception?.description || d?.exception?.value || JSON.stringify(d)}`);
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
      await call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
      const evalJs = async (expression) => {
        const out = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
        if (out.exceptionDetails) throw new Error(out.exceptionDetails.exception?.description || 'Eval error');
        return out.result?.value;
      };
      resolve({ call, evalJs, errors, close: () => { try { ws.close(); } catch (e) {} } });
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

async function main() {
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-lg-test-'));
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
      for (let i = 0; i < 40; i++) {
        if (window.SBLiquidGlass && window.SuperBoxUI && document.querySelector('#content .card')) return true;
        await new Promise(r => setTimeout(r, 200));
      }
      throw new Error('Liquid Glass UI did not finish initial render');
    })()`);
    await sleep(300);

    console.log('[LG 1/5] Checking #sbLiquidGlassSvg sRGB filters & SDF displacement PNG maps...');
    const svgCheck = await cdp.evalJs(`(() => {
      window.SBLiquidGlass.refresh();
      const svg = document.getElementById('sbLiquidGlassSvg');
      if (!svg) return { ok: false, reason: 'missing svg' };
      const filters = Array.from(svg.querySelectorAll('filter'));
      const rail = document.getElementById('sideRail');
      const search = document.getElementById('globalSearchForm');
      const pbar = document.querySelector('.pbar');
      const railFilter = rail ? getComputedStyle(rail).backdropFilter : '';
      const searchFilter = search ? getComputedStyle(search).backdropFilter : '';
      const cardBf = Array.from(document.querySelectorAll('#content .card')).slice(0, 6).map(el => getComputedStyle(el).backdropFilter);
      const artBf = Array.from(document.querySelectorAll('#content .card .art')).slice(0, 6).map(el => getComputedStyle(el).backdropFilter);
      return {
        ok: true,
        filterCount: filters.length,
        allSrgb: filters.every(f => f.getAttribute('color-interpolation-filters') === 'sRGB'),
        allHavePng: filters.every(f => {
          const img = f.querySelector('feImage');
          const href = img ? (img.getAttribute('href') || '') : '';
          return href.startsWith('data:image/png;base64,') && f.querySelectorAll('feDisplacementMap').length === 3;
        }),
        railHasLgAttr: rail?.hasAttribute('data-liquid-glass'),
        searchHasLgAttr: search?.hasAttribute('data-liquid-glass'),
        pbarHasLgAttr: pbar?.hasAttribute('data-liquid-glass'),
        railFilter,
        searchFilter,
        cardBf,
        artBf
      };
    })()`);

    console.log('  svgCheck:', JSON.stringify({ filterCount: svgCheck.filterCount, railFilter: svgCheck.railFilter, searchFilter: svgCheck.searchFilter, glassMode: await cdp.evalJs("document.documentElement.getAttribute('data-glass-mode')"), railRect: await cdp.evalJs("document.getElementById('sideRail')?.getBoundingClientRect()") }));
    assert.equal(svgCheck.ok, true);
    assert.ok(svgCheck.filterCount >= 2, `Expected >= 2 visible SVG filters on Home (#sideRail + #globalSearchForm), got ${svgCheck.filterCount}`);
    assert.equal(svgCheck.allSrgb, true, 'All SVG filters must enforce color-interpolation-filters="sRGB"');
    assert.equal(svgCheck.allHavePng, true, 'All SVG filters must have base64 SDF PNG & 3 RGB feDisplacementMap passes');
    assert.ok(svgCheck.railHasLgAttr && svgCheck.searchHasLgAttr && svgCheck.pbarHasLgAttr);
    assert.ok(svgCheck.railFilter.includes('#sb-lg-'), `Expected #sideRail optical filter, got: ${svgCheck.railFilter}`);
    assert.ok(svgCheck.searchFilter.includes('#sb-lg-'), `Expected #globalSearchForm optical filter, got: ${svgCheck.searchFilter}`);
    assert.ok(svgCheck.cardBf.every((x) => x === 'none'), 'Poster cards must NEVER carry backdrop-filter blur/refraction');
    assert.ok(svgCheck.artBf.every((x) => x === 'none'), 'Poster artwork must NEVER carry backdrop-filter');

    console.log('[LG 2/5] Checking Liquid <-> Classic Frosted toggle & Settings Preview optics...');
    await cdp.evalJs(`(() => { window.SuperBoxUI.openSettings(); return true; })()`);
    await sleep(300);

    const opticalSnap = await cdp.evalJs(`(() => {
      window.SBLiquidGlass.setConfig({ mode: 'optical', refraction: 95, chromatic: 90 });
      window.SBLiquidGlass.refresh();
      const preview = document.querySelector('.lg-preview-card');
      const rail = document.getElementById('sideRail');
      const dispMaps = Array.from(document.querySelectorAll('#sbLiquidGlassSvg filter')).map(f =>
        Array.from(f.querySelectorAll('feDisplacementMap')).map(d => Number(d.getAttribute('scale')))
      );
      const gen = window.SBLiquidGlass.generateMaps(250, 110, 22, 18);
      return {
        previewExists: !!preview,
        previewHasLg: preview ? preview.hasAttribute('data-liquid-glass') : false,
        previewBf: preview ? getComputedStyle(preview).backdropFilter : '',
        railBf: rail ? getComputedStyle(rail).backdropFilter : '',
        glassModeAttr: document.documentElement.getAttribute('data-glass-mode'),
        dispMaps,
        dispUrlLen: gen && gen.dispUrl ? gen.dispUrl.length : 0,
        specUrlLen: gen && gen.specUrl ? gen.specUrl.length : 0
      };
    })()`);
    assert.equal(opticalSnap.previewExists && opticalSnap.previewHasLg, true, 'Settings preview card must have [data-liquid-glass]');
    assert.equal(opticalSnap.glassModeAttr, 'optical');
    assert.ok(opticalSnap.railBf.includes('#sb-lg-') && opticalSnap.previewBf.includes('#sb-lg-'));
    assert.ok(opticalSnap.dispMaps.some(m => m.length === 3 && m[0] > m[1] && m[1] > m[2]), 'RGB dispersion scales must diverge (R > G > B)');
    assert.ok(opticalSnap.dispUrlLen > 200 && opticalSnap.specUrlLen > 200);

    const frostedFilter = await cdp.evalJs(`(() => {
      window.SBLiquidGlass.setConfig({ mode: 'frosted' });
      return {
        mode: document.documentElement.getAttribute('data-glass-mode'),
        railBf: getComputedStyle(document.getElementById('sideRail')).backdropFilter,
        previewBf: getComputedStyle(document.querySelector('.lg-preview-card')).backdropFilter
      };
    })()`);
    assert.equal(frostedFilter.mode, 'frosted');
    assert.ok(!frostedFilter.railBf.includes('#sb-lg-') && frostedFilter.railBf.includes('blur('), `Frosted fallback expected blur(...), got ${frostedFilter.railBf}`);
    assert.ok(!frostedFilter.previewBf.includes('#sb-lg-') && frostedFilter.previewBf.includes('blur('));

    // Verify Slider Update changes SDF scale mathematically
    const sliderZero = await cdp.evalJs(`(() => {
      window.SBLiquidGlass.setConfig({ mode: 'optical', refraction: 0, chromatic: 0 });
      window.SBLiquidGlass.refresh();
      const firstFilter = document.querySelector('#sbLiquidGlassSvg filter');
      return Array.from(firstFilter.querySelectorAll('feDisplacementMap')).map(d => Number(d.getAttribute('scale')));
    })()`);
    assert.ok(sliderZero[0] < opticalSnap.dispMaps[0][0], 'Lower refraction slider must decrease SVG displacement scale');

    // Restore default optical mode
    await cdp.evalJs(`(() => { window.SBLiquidGlass.setConfig({ mode: 'optical', refraction: 65, chromatic: 55 }); })()`);

    console.log('[LG 3/5] Checking Detail Glass Pane & Modal Liquid Glass attributes...');
    await cdp.evalJs(`(() => { window.SuperBoxUI.openDetail({ kind: 'tmdb', tmdb: 550, mt: 'movie', t: 'Fight Club' }); return true; })()`);
    await sleep(1800);
    const detailCheck = await cdp.evalJs(`(() => {
      const p = document.querySelector('.detail-glass-pane');
      return {
        exists: !!p,
        attr: p ? p.hasAttribute('data-liquid-glass') : false,
        bf: p ? getComputedStyle(p).backdropFilter : ''
      };
    })()`);
    assert.ok(detailCheck.exists && detailCheck.attr, 'Detail pane must be tagged [data-liquid-glass]');
    assert.ok(detailCheck.bf.includes('#sb-lg-') || detailCheck.bf.includes('blur('));
    const detailFilters = await cdp.evalJs(`document.querySelectorAll('#sbLiquidGlassSvg filter').length`);
    assert.ok(detailFilters >= 3, `Expected >= 3 active SVG filters when Detail glass pane is visible, got ${detailFilters}`);

    console.log('[LG 4/5] Checking WCAG >= 4.5:1 contrast in Dark Obsidian & Light Frosted modes...');
    const parseRgba = (str) => {
      const m = String(str || '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
    };
    for (const theme of ['dark', 'light']) {
      await cdp.evalJs(`(() => { window.SuperBoxUI.setTheme(${JSON.stringify(theme)}); window.SuperBoxUI.renderSection('home'); return true; })()`);
      await sleep(250);
      const colors = await cdp.evalJs(`(() => {
        const bodyStyle = getComputedStyle(document.body);
        const railBtn = document.querySelector('#sideRail .rail-btn.active') || document.querySelector('#sideRail .rail-btn');
        const btnStyle = railBtn ? getComputedStyle(railBtn) : bodyStyle;
        const cardTitle = document.querySelector('.card .t');
        const ctStyle = cardTitle ? getComputedStyle(cardTitle) : bodyStyle;
        const searchInp = document.getElementById('globalSearchInput');
        const siStyle = searchInp ? getComputedStyle(searchInp) : bodyStyle;
        return {
          bodyBg: bodyStyle.backgroundColor,
          bodyFg: bodyStyle.color,
          railColor: btnStyle.color,
          cardTitleFg: ctStyle.color,
          searchFg: siStyle.color
        };
      })()`);
      const bgRef = theme === 'dark' ? [10, 11, 15] : [244, 246, 251];
      const crBody = contrastRatio(parseRgba(colors.bodyFg), bgRef);
      const crCard = contrastRatio(parseRgba(colors.cardTitleFg), bgRef);
      const crSearch = contrastRatio(parseRgba(colors.searchFg), bgRef);
      console.log(`  [${theme}] contrast body=${crBody.toFixed(2)}:1 card=${crCard.toFixed(2)}:1 search=${crSearch.toFixed(2)}:1`);
      assert.ok(crBody >= 4.5 && crCard >= 4.5 && crSearch >= 4.5, `WCAG >= 4.5:1 failed in ${theme} mode`);
    }

    console.log('[LG 5/5] Verifying zero runtime errors...');
    assert.equal(cdp.errors.length, 0, `Unexpected runtime errors: ${cdp.errors.join(' | ')}`);
    console.log('ALL LIQUID GLASS OPTICAL VERIFICATIONS PASSED.');
  } finally {
    if (cdp) cdp.close();
    try { proc.kill('SIGKILL'); } catch (e) {}
    try { fs.rmSync(ud, { recursive: true, force: true }); } catch (e) {}
  }
}

main().catch((err) => {
  console.error('LIQUID GLASS VERIFICATION FAILED:', err);
  process.exit(1);
});
