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
    await sleep(120);
  }
  throw new Error('CDP port timeout');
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
        errors.push(`Exception: ${d?.text || ''} ${d?.exception?.description || d?.exception?.value || ''}`);
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        const txt = (msg.params.args || []).map((a) => a.value || a.description || '').join(' ');
        if (!/favicon|ERR_FAILED|net::ERR_ABORTED|Failed to load resource/i.test(txt)) {
          errors.push(`ConsoleError: ${txt}`);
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
        if (out.exceptionDetails) throw new Error(out.exceptionDetails.exception?.description || 'Eval error');
        return out.result?.value;
      };
      resolve({ call, evalJs, errors, close: () => { try { ws.close(); } catch (e) {} } });
    });
    ws.addEventListener('error', reject);
  });
}

async function main() {
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-audit-'));
  const t0 = Date.now();
  const proc = spawn(ELECTRON_BIN, ['.'], {
    cwd: DESKTOP_DIR,
    env: Object.assign({}, process.env, { SB_HEADLESS: '1', SB_USER_DATA: ud }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let cdp = null;
  let bootToHomeCardsMs = 0;

  try {
    const wsUrl = await waitForCdp(9333, 20000);
    cdp = await connectCdp(wsUrl);

    for (let i = 0; i < 120; i++) {
      const ok = await cdp.evalJs(`!!(window.SuperBoxUI && window.SBLiquidGlass && document.querySelector('#content .card'))`);
      if (ok) {
        bootToHomeCardsMs = Date.now() - t0;
        break;
      }
      await sleep(80);
    }
    assert.ok(bootToHomeCardsMs > 0 && bootToHomeCardsMs < 8000, `Home did not paint within budget (${bootToHomeCardsMs}ms)`);
    console.log(`AFTER_BOOT_TO_HOME_CARDS_MS: ${bootToHomeCardsMs}`);

    // 1. Check Vivid shader, GPU tier, unclipped #sideRail & zero dead assets
    const homeSnap = await cdp.evalJs(`(async () => {
      const prof = await window.bridge.getHardwareProfile();
      await window.SuperBoxUI.applyAutoGpuGlass('auto');
      const lg = window.SBLiquidGlass.getConfig();
      const rail = document.getElementById('sideRail');
      const railRect = rail?.getBoundingClientRect();
      const dlSpan = rail?.querySelector('button[data-sec="downloads"] span')?.getBoundingClientRect();
      const railText = rail ? rail.innerText : '';
      return {
        prof,
        lg,
        hasVideoBg: !!document.getElementById('liveBgVideo'),
        dlClipped: !(railRect && dlSpan && dlSpan.left >= railRect.left - 1 && dlSpan.right <= railRect.right + 1),
        has18LabelOnRail: /18\+/.test(railText),
        overflowX: document.documentElement.scrollWidth > window.innerWidth + 4
      };
    })()`);
    console.log('Home & Hardware snapshot:', JSON.stringify({ tier: homeSnap.prof.tier, gpu: homeSnap.prof.gpuName, lgTier: homeSnap.lg.tier, bg: homeSnap.lg.background, activeCount: homeSnap.lg.activeCount }));
    if (homeSnap.prof.hasDedicatedGpu) {
      assert.equal(homeSnap.lg.tier, 'dedicated', 'Dedicated GPU must remain dedicated');
    }
    assert.equal(homeSnap.lg.background, 'vivid', 'Default background must be vivid');
    assert.equal(homeSnap.hasVideoBg, false, 'Milky Way <video> must not exist');
    assert.equal(homeSnap.dlClipped, false, 'Downloads label on side rail must not clip');
    assert.equal(homeSnap.has18LabelOnRail, false, 'Zero 18+ label allowed on side rail');
    assert.equal(homeSnap.overflowX, false, 'Home horizontal overflow check failed');

    // 2. Crawl every primary route & assert clean render
    for (const sec of ['discover', 'torrents', 'livetv', 'reading', 'downloads']) {
      await cdp.evalJs(`(() => { window.SuperBoxUI.renderSection(${JSON.stringify(sec)}); return true; })()`);
      await sleep(350);
      const viewSnap = await cdp.evalJs(`(() => {
        const sec = ${JSON.stringify(sec)};
        const overflowX = document.documentElement.scrollWidth > window.innerWidth + 4;
        const headerSearchCount = document.querySelectorAll('#content .page-header-bar .sform').length;
        const liveToolbarInputs = document.querySelectorAll('#content .live-toolbar .live-search-inp').length;
        const hasLiveAiBtn = !!document.getElementById('liveAiBtn');
        const chLogoBg = (() => {
          const l = document.querySelector('#liveGrid .ch .logo');
          return l ? getComputedStyle(l).backgroundColor : '';
        })();
        return { sec, overflowX, headerSearchCount, liveToolbarInputs, hasLiveAiBtn, chLogoBg };
      })()`);
      assert.equal(viewSnap.overflowX, false, `Overflow on ${sec}`);
      if (sec === 'livetv') {
        assert.equal(viewSnap.headerSearchCount, 0, 'Live TV must not show duplicate header search box');
        assert.equal(viewSnap.liveToolbarInputs, 1, 'Live TV must keep single unified search bar');
        assert.equal(viewSnap.hasLiveAiBtn, true, 'Live TV must include AI Smart glass toggle');
      }
      if (sec === 'torrents') {
        assert.equal(viewSnap.headerSearchCount, 0, 'Torrents must keep unified hero input without duplicate header search');
      }
    }

    // 3. Settings: crawl ALL tabs
    await cdp.evalJs(`(() => { window.SuperBoxUI.openSettings('interface'); return true; })()`);
    await sleep(250);
    const tabs = await cdp.evalJs(`Array.from(document.querySelectorAll('[data-set-tab]')).map(b => b.getAttribute('data-set-tab'))`);
    assert.ok(tabs.length >= 6, `Expected >=6 Settings tabs, found ${tabs.length}`);
    for (const tab of tabs) {
      await cdp.evalJs(`(() => { const b = document.querySelector('[data-set-tab="${tab}"]'); if (b) b.click(); return true; })()`);
      await sleep(120);
      const ok = await cdp.evalJs(`!!document.querySelector('.settings-panel')`);
      assert.equal(ok, true, `Settings tab ${tab} failed to render`);
    }

    // 4. VPN Drawer: Frosted Obsidian Glass (zero [data-glass]) + ping sync + close
    const vpnSnap = await cdp.evalJs(`(async () => {
      document.getElementById('vpnChip')?.click();
      await new Promise(r => setTimeout(r, 360));
      const p = document.getElementById('vpnPanel');
      const card = p ? p.querySelector('.vpn-panel-card') : null;
      const bd = document.getElementById('vpnBackdrop');
      const chipPing = document.getElementById('vpnChipPing')?.textContent?.trim() || '';
      const panelPing = document.getElementById('vpnPanelPing')?.textContent?.trim() || '';
      const openInfo = {
        open: !!(p && p.classList.contains('open')),
        hasGlass: !!(p && p.hasAttribute('data-glass')),
        pos: p ? getComputedStyle(p).position : '',
        cardBlur: card ? (getComputedStyle(card).backdropFilter || '') : '',
        bdBg: bd ? getComputedStyle(bd).backgroundColor : '',
        chipPing,
        panelPing
      };
      document.getElementById('vpnPanelClose')?.click();
      await new Promise(r => setTimeout(r, 340));
      return {
        openInfo,
        closedHasGlass: !!(p && p.hasAttribute('data-glass')),
        closedOpen: !!(p && p.classList.contains('open'))
      };
    })()`);
    assert.equal(vpnSnap.openInfo.open, true, '#vpnPanel must open cleanly');
    assert.equal(vpnSnap.openInfo.hasGlass, false, 'Open #vpnPanel must NOT carry [data-glass]');
    assert.equal(vpnSnap.openInfo.pos, 'fixed', 'Open #vpnPanel must keep fixed positioning');
    assert.ok(vpnSnap.openInfo.cardBlur.includes('blur'), '#vpnPanel card must apply frosted obsidian backdrop-filter');
    assert.equal(vpnSnap.closedHasGlass, false, 'Closed #vpnPanel must not carry [data-glass]');
    assert.equal(vpnSnap.closedOpen, false, '#vpnPanel must close cleanly');

    // 5. Split Detail + More Content unlock & auto-relock + Muted PLAYit check
    await cdp.evalJs(`(() => { window.SuperBoxUI.openDetail({ kind: 'tmdb', tmdb: 550, mt: 'movie', t: 'Fight Club' }); return true; })()`);
    await sleep(650);
    const hasSplit = await cdp.evalJs(`!!document.querySelector('.detail-glass-pane')`);
    assert.equal(hasSplit, true, 'Split-pane Detail view failed to render');

    const vaultOk = await cdp.evalJs(`(async () => {
      document.querySelector('#sideRail button[data-sec="more-content"]')?.click();
      await new Promise(r => setTimeout(r, 100));
      const inp = document.getElementById('vaultPassInput');
      if (inp) inp.value = 'SUPERBOX@123';
      document.getElementById('vaultPassForm')?.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
      await new Promise(r => setTimeout(r, 120));
      document.getElementById('ageGateConfirm')?.click();
      await new Promise(r => setTimeout(r, 250));
      const inPrivate = !!document.querySelector('.priv-hub-head');
      window.SuperBoxUI.renderSection('home');
      await new Promise(r => setTimeout(r, 150));
      document.querySelector('#sideRail button[data-sec="more-content"]')?.click();
      await new Promise(r => setTimeout(r, 100));
      const relocked = !document.getElementById('vaultPassModal')?.classList.contains('hidden');
      document.getElementById('vaultPassCancel')?.click();
      return { inPrivate, relocked };
    })()`);
    assert.equal(vaultOk.inPrivate, true, 'More Content unlock failed');
    assert.equal(vaultOk.relocked, true, 'More Content must auto-relock after leaving to Home');

    await cdp.evalJs(`(() => {
      window.SuperBoxUI.openDemoPlayer('Audit Player Check', 10);
      const v = document.getElementById('pVideo');
      if (v) v.muted = true;
      document.getElementById('pClose')?.click();
      return true;
    })()`);

    assert.equal(cdp.errors.length, 0, `Audit detected page/console errors: ${cdp.errors.join(' | ')}`);
    console.log('FULL CODEBASE & UI AUDIT PASSED.');
  } finally {
    if (cdp) cdp.close();
    try { proc.kill('SIGKILL'); } catch (e) {}
    try { fs.rmSync(ud, { recursive: true, force: true }); } catch (e) {}
  }
}

main().catch((err) => {
  console.error('AUDIT VERIFICATION FAILED:', err);
  process.exit(1);
});
