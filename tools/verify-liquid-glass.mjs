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

function parseRgb(str) {
  const m = String(str || '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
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
        if (window.LiquidGlass && window.SBLiquidGlass && window.SuperBoxUI && document.querySelector('#content .card')) return true;
        await new Promise(r => setTimeout(r, 200));
      }
      throw new Error('WebGL2 Liquid Glass UI did not finish initial render');
    })()`);
    await sleep(300);

    console.log('[LG 1/5] Checking WebGL2 canvas, zero Light/Dark toggles, and zero SVG filters...');
    const bootSnap = await cdp.evalJs(`(() => {
      const cv = document.querySelector('canvas.liquid-glass-canvas');
      const cs = cv ? getComputedStyle(cv) : null;
      const htmlBg = getComputedStyle(document.documentElement).backgroundColor;
      const bodyBg = getComputedStyle(document.body).backgroundColor;
      const glassNodes = Array.from(document.querySelectorAll('[data-glass]'));
      const nestedCount = glassNodes.filter(el => {
        let p = el.parentElement;
        while (p && p !== document.documentElement) {
          if (p.hasAttribute('data-glass')) return true;
          p = p.parentElement;
        }
        return false;
      }).length;
      return {
        hasCanvas: !!cv,
        canvasZ: cs ? cs.zIndex : '',
        canvasPos: cs ? cs.position : '',
        canvasW: cv ? cv.width : 0,
        canvasH: cv ? cv.height : 0,
        supported: !!(window.SBLiquidGlass && window.SBLiquidGlass.supported),
        hasOldSvg: !!document.getElementById('sbLiquidGlassSvg'),
        hasThemeToggle: !!document.getElementById('themeToggleBtn'),
        hasDataTheme: !!document.querySelector('[data-theme]'),
        hasLiveBgBtn: !!document.getElementById('liveBgBtn'),
        htmlBg,
        bodyBg,
        glassCount: glassNodes.length,
        nestedCount
      };
    })()`);
    assert.equal(bootSnap.hasCanvas, true, 'WebGL2 <canvas class="liquid-glass-canvas"> must exist');
    assert.equal(bootSnap.canvasPos, 'fixed');
    assert.ok(Number(bootSnap.canvasZ) <= 0, `WebGL2 canvas z-index must be <= 0, got ${bootSnap.canvasZ}`);
    assert.ok(bootSnap.canvasW > 0 && bootSnap.canvasH > 0, 'WebGL2 canvas must have non-zero buffer dimensions');
    assert.equal(bootSnap.supported, true, 'window.SBLiquidGlass.supported must be true');
    assert.equal(bootSnap.hasOldSvg, false, 'Old #sbLiquidGlassSvg must be removed completely');
    assert.equal(bootSnap.hasThemeToggle, false, 'Old #themeToggleBtn must be removed');
    assert.equal(bootSnap.hasDataTheme, false, 'Old [data-theme] attributes must be removed');
    assert.equal(bootSnap.hasLiveBgBtn, false, 'Manual #liveBgBtn backdrop switcher must be removed');
    assert.ok(bootSnap.glassCount >= 2 && bootSnap.glassCount <= 12, `[data-glass] count must be 2..12, got ${bootSnap.glassCount}`);
    assert.equal(bootSnap.nestedCount, 0, 'Zero nested [data-glass] elements allowed');

    console.log('[LG 2/5] Checking Auto-GPU hardware detection, Vivid shader & tier switching (dedicated -> igpu -> low)...');
    const hwCheck = await cdp.evalJs(`(async () => {
      const prof = await window.bridge.getHardwareProfile();
      const autoApplied = await window.SuperBoxUI.applyAutoGpuGlass('auto');
      await new Promise(r => setTimeout(r, 150));

      window.SBLiquidGlass.applyHardwareTier('dedicated', { gpuName: prof.gpuName, detectedTier: prof.tier });
      await new Promise(r => setTimeout(r, 200));
      const dedCfg = window.SBLiquidGlass.getConfig();
      const hasLeftoverVideo = !!document.getElementById('liveBgVideo');

      // Player open pauses WebGL2 RAF
      window.SuperBoxUI.openDemoPlayer('Pause Test', 0);
      await new Promise(r => setTimeout(r, 150));
      const whilePlay = window.SBLiquidGlass.getConfig();
      document.getElementById('pClose').click();
      await new Promise(r => setTimeout(r, 150));

      // Simulated iGPU tier -> throttled WebGL2 shader (frameIntervalMs >= 30, maxDpr === 1)
      window.SBLiquidGlass.applyHardwareTier('igpu');
      await new Promise(r => setTimeout(r, 150));
      const igpuCfg = window.SBLiquidGlass.getConfig();

      // Simulated Low tier -> WebGL2 disabled, CSS Silk-Mesh fallback
      window.SBLiquidGlass.applyHardwareTier('low');
      await new Promise(r => setTimeout(r, 120));
      const lowTierAttr = document.documentElement.getAttribute('data-glass-tier');
      const lowEngine = document.documentElement.getAttribute('data-glass-engine');

      // Restore detected auto tier + test VPN drawer frosted obsidian (zero [data-glass] bleed-through)
      await window.SuperBoxUI.applyAutoGpuGlass('auto');
      await new Promise(r => setTimeout(r, 150));
      window.SuperBoxUI.openVpnDrawer();
      await new Promise(r => setTimeout(r, 250));
      const vpnPanel = document.getElementById('vpnPanel');
      const vpnCard = vpnPanel ? vpnPanel.querySelector('.vpn-panel-card') : null;
      const vpnOpenHasGlass = !!(vpnPanel && vpnPanel.hasAttribute('data-glass'));
      const vpnOpenVisible = !!(vpnPanel && vpnPanel.classList.contains('open'));
      const vpnCardBlur = vpnCard ? (getComputedStyle(vpnCard).backdropFilter || '') : '';
      const vpnLg = window.SBLiquidGlass.getConfig();
      window.SuperBoxUI.closeVpnDrawer();
      await new Promise(r => setTimeout(r, 350));
      const vpnClosedHasGlass = !!(vpnPanel && vpnPanel.hasAttribute('data-glass'));
      return { prof, autoApplied, dedCfg, hasLeftoverVideo, whilePlay, igpuCfg, lowTierAttr, lowEngine, vpnOpenHasGlass, vpnOpenVisible, vpnCardBlur, vpnLg, vpnClosedHasGlass };
    })()`);
    console.log('  Hardware profile:', JSON.stringify(hwCheck.prof));
    assert.ok(hwCheck.prof && ['dedicated', 'igpu', 'low'].includes(hwCheck.prof.tier), 'Hardware tier must be valid');
    if (hwCheck.prof.hasDedicatedGpu) {
      assert.equal(hwCheck.autoApplied.tier, 'dedicated', 'Dedicated GPU must remain dedicated in auto mode');
    }
    assert.equal(hwCheck.hasLeftoverVideo, false, '#liveBgVideo must be removed');
    assert.equal(hwCheck.dedCfg.tier, 'dedicated');
    assert.equal(hwCheck.dedCfg.background, 'vivid');
    assert.equal(hwCheck.whilePlay.paused, true, 'WebGL2 loop must pause when player opens');
    assert.equal(hwCheck.igpuCfg.tier, 'igpu');
    assert.equal(hwCheck.igpuCfg.maxDpr, 1);
    assert.ok(hwCheck.igpuCfg.frameIntervalMs >= 30, 'iGPU tier must frame-throttle WebGL2');
    assert.equal(hwCheck.lowTierAttr, 'low');
    assert.equal(hwCheck.lowEngine, 'css');
    assert.equal(hwCheck.vpnOpenVisible, true, '#vpnPanel must open cleanly');
    assert.equal(hwCheck.vpnOpenHasGlass, false, 'Open #vpnPanel must NOT carry [data-glass] (uses CSS Frosted Obsidian Glass)');
    assert.ok(hwCheck.vpnCardBlur.includes('blur'), 'Open #vpnPanel card must apply frosted backdrop blur');
    assert.equal(hwCheck.vpnClosedHasGlass, false, 'Closed #vpnPanel must not carry [data-glass]');

    console.log('[LG 3/5] Checking Settings Hardware Badge, Override & Glass Lab persistence...');
    await cdp.evalJs(`(() => { window.SuperBoxUI.openSettings(); return true; })()`);
    await sleep(300);
    const labCheck = await cdp.evalJs(`(() => {
      const lab = document.getElementById('liveGlassLab');
      const hwBadge = document.getElementById('hwProfileBadge');
      const gpuSel = document.getElementById('gpuOverrideSel');
      const railDl = document.querySelector('#sideRail button[data-sec="downloads"] span');
      const railRect = document.getElementById('sideRail')?.getBoundingClientRect();
      const spanRect = railDl?.getBoundingClientRect();
      const dlNotClipped = !!(railRect && spanRect && spanRect.right <= railRect.right + 1 && spanRect.left >= railRect.left - 1);
      const cards = lab ? Array.from(lab.querySelectorAll('[data-glass]')) : [];
      const allGlass = Array.from(document.querySelectorAll('[data-glass]'));
      const nested = allGlass.filter(el => {
        let p = el.parentElement;
        while (p && p !== document.documentElement) {
          if (p.hasAttribute('data-glass')) return true;
          p = p.parentElement;
        }
        return false;
      }).length;
      const bendInp = lab ? lab.querySelector('input[data-glass-param="bend"]') : null;
      if (bendInp) {
        bendInp.value = '2.75';
        bendInp.dispatchEvent(new Event('input', { bubbles: true }));
      }
      const persistedBend = localStorage.getItem('sb.ui.liveGlass.bend');
      const cfgBend = window.LiquidGlass.getConfig().bend;
      const photoBtn = lab ? lab.querySelector('[data-glass-bg="photo"]') : null;
      if (photoBtn) photoBtn.click();
      const photoBg = window.LiquidGlass.getConfig().background;
      const resetBtn = document.getElementById('glassLabReset');
      if (resetBtn) resetBtn.click();
      const resetCfg = window.LiquidGlass.getConfig();
      return {
        hasLab: !!lab,
        hasHwBadge: !!(hwBadge && hwBadge.textContent.trim()),
        hasGpuSel: !!(gpuSel && gpuSel.options.length === 3),
        dlNotClipped,
        labCardCount: cards.length,
        allGlassCount: allGlass.length,
        nested,
        persistedBend,
        cfgBend,
        photoModeActive: photoBg.startsWith('data:image/png'),
        resetBend: resetCfg.bend
      };
    })()`);
    assert.equal(labCheck.hasLab, true, '#liveGlassLab must mount in Settings -> Interface');
    assert.equal(labCheck.hasHwBadge, true, 'Settings must show detected hardware badge');
    assert.equal(labCheck.hasGpuSel, true, 'Settings must offer Auto / Static / Low-Power override');
    assert.equal(labCheck.dlNotClipped, true, 'Side rail Downloads label must fit without horizontal clipping');
    assert.ok(labCheck.labCardCount >= 2, 'Glass Lab must provide draggable [data-glass] cards');
    assert.ok(labCheck.allGlassCount <= 12, `Settings [data-glass] count must be <= 12, got ${labCheck.allGlassCount}`);
    assert.equal(labCheck.nested, 0, 'Settings + Glass Lab must have ZERO nested [data-glass]');
    assert.equal(labCheck.persistedBend, '2.75');
    assert.equal(labCheck.cfgBend, 2.75);
    assert.equal(labCheck.photoModeActive, true, 'Glass Lab Photo selector must load texture into WebGL2');
    assert.equal(labCheck.resetBend, 1.4);

    console.log('[LG 4/5] Checking Detail Glass Pane live movie backdrop & WCAG >= 4.5:1 contrast across views...');
    await cdp.evalJs(`(() => { window.SuperBoxUI.openDetail({ kind: 'tmdb', tmdb: 550, mt: 'movie', t: 'Fight Club' }); return true; })()`);
    await sleep(1400);
    const detailSnap = await cdp.evalJs(`(() => {
      const pane = document.querySelector('.detail-glass-pane');
      const allGlass = Array.from(document.querySelectorAll('[data-glass]'));
      return {
        hasPane: !!pane,
        hasAttr: pane ? pane.hasAttribute('data-glass') : false,
        inlineBg: pane ? pane.style.background : '',
        paneCount: allGlass.length
      };
    })()`);
    assert.equal(detailSnap.hasPane && detailSnap.hasAttr, true, '.detail-glass-pane must carry [data-glass]');
    assert.equal(detailSnap.inlineBg, 'transparent', 'WebGL2 engine must keep [data-glass] background transparent');
    assert.ok(detailSnap.paneCount <= 12);

    const viewChecks = ['home', 'torrents', 'settings'];
    for (const sec of viewChecks) {
      await cdp.evalJs(`(() => { window.SuperBoxUI.renderSection(${JSON.stringify(sec)}); return true; })()`);
      await sleep(250);
      const colors = await cdp.evalJs(`(() => {
        const bodyStyle = getComputedStyle(document.body);
        const railBtn = document.querySelector('#sideRail .rail-btn.active') || document.querySelector('#sideRail .rail-btn');
        const btnStyle = railBtn ? getComputedStyle(railBtn) : bodyStyle;
        const searchInp = document.getElementById('globalSearchInput');
        const siStyle = searchInp ? getComputedStyle(searchInp) : bodyStyle;
        return {
          bodyFg: bodyStyle.color,
          railFg: btnStyle.color,
          searchFg: siStyle.color
        };
      })()`);
      const bgRef = [14, 17, 26];
      const crBody = contrastRatio(parseRgb(colors.bodyFg), bgRef);
      const crSearch = contrastRatio(parseRgb(colors.searchFg), bgRef);
      console.log(`  [${sec}] contrast body=${crBody.toFixed(2)}:1 search=${crSearch.toFixed(2)}:1`);
      assert.ok(crBody >= 4.5 && crSearch >= 4.5, `WCAG >= 4.5:1 failed on ${sec}`);
    }

    console.log('[LG 5/5] Verifying zero runtime errors...');
    assert.equal(cdp.errors.length, 0, `Unexpected runtime errors: ${cdp.errors.join(' | ')}`);
    console.log('ALL WEBGL2 LIQUID GLASS VERIFICATIONS PASSED.');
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
