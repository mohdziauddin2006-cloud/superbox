import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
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
        if (!/favicon|ERR_FAILED|net::ERR_ABORTED/i.test(txt)) consoleErrors.push(txt);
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

async function main() {
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-cdp-test-'));
  const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const fixtureSrv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': tinyPng.length });
    res.end(tinyPng);
  });
  await new Promise((r) => fixtureSrv.listen(0, '127.0.0.1', r));
  const testImgUrl = `http://127.0.0.1:${fixtureSrv.address().port}/test.png`;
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
        if (window.SuperBoxUI && document.querySelector('#content .card')) return true;
        await new Promise(r => setTimeout(r, 200));
      }
      throw new Error('Initial cards did not paint');
    })()`);

    for (const [w, h] of [[1440, 900], [1280, 720]]) {
      await cdp.call('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
      await sleep(180);
      console.log(`[CDP] Checking v2 shell layout at ${w}x${h}...`);
      const layout = await cdp.evalJs(`(() => {
        const rail = document.getElementById('sideRail');
        const railBtns = Array.from(document.querySelectorAll('#sideRail button[data-sec]')).map(b => b.textContent.trim());
        const railHas18 = rail ? rail.textContent.includes('18+') : true;
        const heroOnHome = document.querySelector('#content .hero');
        const topSearch = document.getElementById('globalSearchInput');
        const horizOverflow = document.documentElement.scrollWidth > window.innerWidth + 4;
        return {
          railOk: !!rail && railBtns.includes('Home') && railBtns.includes('Discover') && railBtns.includes('Torrents') && railBtns.includes('Live TV') && railBtns.includes('Reading') && railBtns.includes('Downloads'),
          railHas18,
          hasHeroOnHome: !!heroOnHome,
          hasTopSearch: !!topSearch,
          horizOverflow
        };
      })()`);
      assert.equal(layout.railOk, true, 'Left icon rail must expose Home/Discover/Torrents/Live TV/Reading/Downloads');
      assert.equal(layout.railHas18, false, 'Closed side rail must contain zero visible "18+" labels');
      assert.equal(layout.hasHeroOnHome, false, 'Home must have zero hero banner');
      assert.equal(layout.hasTopSearch, true, 'All-in-One Top Search must exist');
      assert.equal(layout.horizOverflow, false, `Horizontal overflow detected at ${w}x${h}`);
    }

    console.log('[CDP] Checking Split-Pane Detail & Unified Direct/Torrent Streams...');
    await cdp.evalJs(`(() => { window.SuperBoxUI.openDetail({ kind: 'tmdb', tmdb: 550, mt: 'movie', t: 'Fight Club' }); return true; })()`);
    let det = null;
    for (let i = 0; i < 40; i++) {
      det = await cdp.evalJs(`(() => ({
        split: !!document.querySelector('.detail-split-wrap .detail-left') && !!document.querySelector('.detail-glass-pane'),
        directStream: !!document.querySelector('.detail-glass-pane')?.textContent?.includes('SuperBox Fastest Direct Stream'),
        torrentHead: !!document.querySelector('.detail-glass-pane')?.textContent?.includes('Ranked Torrent Streams'),
        sec: document.body.getAttribute('data-sec'),
        contentHead: (document.getElementById('content')?.textContent || '').slice(0, 120)
      }))()`);
      if (det.split && det.directStream && det.torrentHead) break;
      await sleep(250);
    }
    if (!(det.split && det.directStream && det.torrentHead)) console.log('  Detail snapshot:', JSON.stringify(det));
    assert.ok(det.split && det.directStream && det.torrentHead, 'Detail view must render split pane with Direct & Ranked Torrent Streams');

    console.log('[CDP] Checking VPN Shield Drawer (#vpnChip + Settings Open Shield Drawer + Esc)...');
    await cdp.evalJs(`(() => { document.getElementById('vpnChip').click(); return true; })()`);
    await sleep(360);
    const vpnSnap1 = await cdp.evalJs(`(() => {
      const p = document.getElementById('vpnPanel');
      const card = p ? p.querySelector('.vpn-panel-card') : null;
      const list = document.getElementById('vpnServerList');
      const cs = p ? getComputedStyle(p) : null;
      const cardCs = card ? getComputedStyle(card) : null;
      const r = p ? p.getBoundingClientRect() : null;
      return {
        parentIsBody: p ? p.parentElement === document.body : false,
        hasOpen: p ? p.classList.contains('open') : false,
        hasHidden: p ? p.classList.contains('hidden') : true,
        opacity: cs ? cs.opacity : '0',
        visibility: cs ? cs.visibility : 'hidden',
        zIndex: cs ? Number(cs.zIndex) : 0,
        borderRadius: cs ? parseFloat(cs.borderTopLeftRadius) : 0,
        backdropFilter: cardCs ? (cardCs.backdropFilter || cardCs.webkitBackdropFilter || '') : '',
        width: r ? r.width : 0,
        left: r ? r.left : -1,
        rightInset: r ? (window.innerWidth - r.right) : -1,
        right: r ? r.right : 99999,
        innerWidth: window.innerWidth,
        listOverflowX: list ? (list.scrollWidth > list.clientWidth + 2) : true,
        servers: document.querySelectorAll('#vpnServerList .vpn-server').length
      };
    })()`);
    assert.equal(vpnSnap1.parentIsBody, true, '#vpnPanel must be mounted directly on document.body');
    assert.equal(vpnSnap1.hasOpen && !vpnSnap1.hasHidden, true, '#vpnPanel must open cleanly');
    assert.equal(vpnSnap1.opacity, '1', '#vpnPanel opacity must be 1');
    assert.equal(vpnSnap1.visibility, 'visible', '#vpnPanel visibility must be visible');
    assert.ok(vpnSnap1.zIndex >= 9510, `#vpnPanel z-index must be >= 9510, got ${vpnSnap1.zIndex}`);
    assert.ok(vpnSnap1.borderRadius >= 20, `#vpnPanel must have floating >=20px radius, got ${vpnSnap1.borderRadius}`);
    assert.ok(vpnSnap1.backdropFilter.includes('blur'), '#vpnPanel card must apply frosted backdrop blur');
    assert.ok(vpnSnap1.rightInset >= 10, `#vpnPanel must float inset from right edge, got ${vpnSnap1.rightInset}`);
    assert.equal(vpnSnap1.listOverflowX, false, '#vpnServerList must not clip horizontally');
    assert.ok(vpnSnap1.width >= 280 && vpnSnap1.left >= 0 && vpnSnap1.right <= vpnSnap1.innerWidth + 1, `VPN panel out of viewport: ${JSON.stringify(vpnSnap1)}`);
    assert.ok(vpnSnap1.servers >= 5, 'VPN country list must populate');
    await cdp.evalJs(`(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return true; })()`);
    await sleep(380);
    assert.equal(await cdp.evalJs(`!document.getElementById('vpnPanel').classList.contains('open')`), true, 'Escape must close #vpnPanel');

    console.log('[CDP] Checking Torrents Unified Name Search & Magnet Switching...');
    await cdp.evalJs(`(() => { window.SuperBoxUI.renderSection('torrents'); return true; })()`);
    await sleep(350);
    const torUi = await cdp.evalJs(`(() => ({
      dupSearch: document.querySelectorAll('.torrents-page .page-header-bar .sform').length,
      heroBar: !!document.querySelector('.torrents-page .torrent-hero-bar'),
      btnText: document.getElementById('torrentHeroBtn')?.textContent?.trim() || ''
    }))()`);
    assert.equal(torUi.dupSearch, 0, 'Duplicate top-right search box must be removed from Torrents header');
    assert.equal(torUi.heroBar, true, 'Unified .torrent-hero-bar must exist');
    assert.equal(torUi.btnText, 'Search Torrents');

    await cdp.evalJs(`(() => {
      const inp = document.getElementById('torrentHeroInput');
      inp.value = 'naruto';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('.torrent-hero-bar').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
      return true;
    })()`);
    let narutoOk = false;
    for (let i = 0; i < 80; i++) {
      const snap = await cdp.evalJs(`(() => ({
        playerHidden: document.getElementById('playerView').classList.contains('hidden'),
        cards: document.querySelectorAll('.torrents-page .torrent-list .stream-card').length,
        text: (document.querySelector('.torrents-page .torrent-list')?.textContent || '').toLowerCase()
      }))()`);
      if (snap.playerHidden && snap.cards >= 1 && snap.text.includes('naruto')) {
        narutoOk = true;
        break;
      }
      await sleep(250);
    }
    assert.ok(narutoOk, 'Searching "naruto" in unified Torrents bar must render Naruto torrent results without opening player');

    const magSwitch = await cdp.evalJs(`(() => {
      const inp = document.getElementById('torrentHeroInput');
      inp.value = 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      return document.getElementById('torrentHeroBtn')?.textContent?.trim() || '';
    })()`);
    assert.equal(magSwitch, 'Stream Magnet', 'Pasting magnet URI must switch button label to Stream Magnet');

    console.log('[CDP] Checking full-page Settings, Open Shield Drawer & Debrid secrecy...');
    await cdp.evalJs(`(() => { window.SuperBoxUI.openSettings(); return true; })()`);
    await sleep(250);
    const setCheck = await cdp.evalJs(`(() => ({
      twoCol: !!document.querySelector('.settings-page .settings-nav') && !!document.querySelector('.settings-page .settings-panel'),
      navSticky: getComputedStyle(document.querySelector('.settings-page .settings-nav')).position === 'sticky',
      tabs: document.querySelectorAll('.settings-nav-btn').length,
      playerTabWorks: (() => { document.querySelector('[data-set-tab="player"]').click(); return !!document.querySelector('.sub-preview-frame'); })(),
      torrentsTabWorks: (() => { document.querySelector('[data-set-tab="torrents"]').click(); return document.querySelectorAll('.settings-panel input[type="password"]').length >= 3; })()
    }))()`);
    if (!(setCheck.twoCol && setCheck.navSticky && setCheck.tabs === 7 && setCheck.playerTabWorks && setCheck.torrentsTabWorks)) {
      console.log('  setCheck failed:', JSON.stringify(setCheck));
    }
    assert.ok(setCheck.twoCol && setCheck.navSticky && setCheck.tabs === 7 && setCheck.playerTabWorks && setCheck.torrentsTabWorks);
    await cdp.evalJs(`(() => {
      document.querySelector('[data-set-tab="vpn"]').click();
      const btn = Array.from(document.querySelectorAll('.settings-panel button')).find(b => b.textContent.includes('Open Shield Drawer'));
      if (btn) btn.click();
      return true;
    })()`);
    await sleep(360);
    assert.equal(await cdp.evalJs(`document.getElementById('vpnPanel').classList.contains('open') && getComputedStyle(document.getElementById('vpnPanel')).opacity === '1'`), true, 'Settings Open Shield Drawer must open visible #vpnPanel');
    await cdp.evalJs(`(() => { document.getElementById('vpnPanelClose').click(); return true; })()`);
    await sleep(360);

    console.log('[CDP] Checking Player Unavailable overlay button contrast (zero blank white buttons)...');
    await cdp.evalJs(`(() => {
      window.SuperBoxUI.openDemoPlayer('Test Unavailable', 0);
      document.getElementById('pMsg').innerHTML = '<h2>Playback unavailable</h2><p>No working source responded.</p><div class="row2"><button class="primary" id="pmRetry" type="button">Try again</button><button class="ghost" id="pmSwitchSource" type="button">Switch Source</button><button class="ghost" id="pmBack" type="button">Close</button></div>';
      document.getElementById('pMsg').classList.remove('hidden');
      return true;
    })()`);
    await sleep(100);
    const pmButtons = await cdp.evalJs(`(() => Array.from(document.querySelectorAll('#pMsg button')).map(b => {
      const cs = getComputedStyle(b);
      return { id: b.id, text: b.textContent.trim(), color: cs.color, bg: cs.backgroundColor };
    }))()`);
    assert.ok(pmButtons.length >= 3, 'Playback unavailable overlay must show Try again, Switch Source, Close');
    assert.ok(pmButtons.every((b) => b.bg !== 'rgb(240, 240, 240)' && b.bg !== 'rgb(255, 255, 255)' && b.color !== b.bg), `Broken white button detected: ${JSON.stringify(pmButtons)}`);
    await cdp.evalJs(`(() => { document.getElementById('pClose').click(); return true; })()`);

    console.log('[CDP] Checking More Content Two-Step Vault (superbox@123 + 18+ Yes/No auto-relock)...');
    await cdp.evalJs(`(() => {
      document.querySelector('#sideRail button[data-sec="more-content"]').click();
      return true;
    })()`);
    await sleep(200);
    assert.equal(await cdp.evalJs(`!document.getElementById('vaultPassModal').classList.contains('hidden')`), true, 'Password gate must open first');

    await cdp.evalJs(`(() => {
      const inp = document.getElementById('vaultPassInput');
      inp.value = 'SUPERBOX@123';
      document.getElementById('vaultPassForm').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
      return true;
    })()`);
    await sleep(200);
    assert.equal(await cdp.evalJs(`!document.getElementById('ageGateModal').classList.contains('hidden')`), true, '18+ Yes/No modal must appear after password');

    await cdp.evalJs(`(() => { document.getElementById('ageGateConfirm').click(); return true; })()`);
    await sleep(300);
    assert.equal(await cdp.evalJs(`!!document.querySelector('.priv-hub-head')`), true, 'Private Hub must open after Yes confirmation');

    // Return to Home -> auto-relocks immediately
    await cdp.evalJs(`(() => { window.SuperBoxUI.renderSection('home'); return true; })()`);
    await sleep(200);
    await cdp.evalJs(`(() => { document.querySelector('#sideRail button[data-sec="more-content"]').click(); return true; })()`);
    await sleep(200);
    assert.equal(await cdp.evalJs(`!document.getElementById('vaultPassModal').classList.contains('hidden')`), true, 'Leaving private section must auto-relock More Content');
    await cdp.evalJs(`(() => { document.getElementById('vaultPassCancel').click(); return true; })()`);

    console.log('[CDP] Checking 2.5s PLAYit HUD auto-hide & One Piece 1-100 ladder...');
    await cdp.evalJs(`(async () => {
      window.SuperBoxUI.openDemoPlayer('One Piece', 250);
      const v = document.getElementById('pVideo');
      const cv = document.createElement('canvas');
      cv.width = 320; cv.height = 180;
      const ctx = cv.getContext('2d');
      ctx.fillStyle = '#111'; ctx.fillRect(0, 0, 320, 180);
      v.classList.remove('hidden');
      v.srcObject = cv.captureStream(15);
      await v.play();
      return { epTabs: document.querySelectorAll('#playerEpStrip .ep-range-tab').length, epCount: document.getElementById('pEp')?.options?.length || 0 };
    })()`);
    const epCheck = await cdp.evalJs(`({ epTabs: document.querySelectorAll('#playerEpStrip .ep-range-tab').length, epCount: document.getElementById('pEp')?.options?.length || 0 })`);
    assert.ok(epCheck.epTabs >= 3 && epCheck.epCount === 250, `Expected 1-100 range tabs for 250 eps, got ${JSON.stringify(epCheck)}`);
    const hudVisibleNow = await cdp.evalJs(`!document.getElementById('playerView').classList.contains('pi-hud-idle')`);
    assert.equal(hudVisibleNow, true, 'PLAYit HUD starts visible');
    await sleep(2900);
    const hudIdleAfter = await cdp.evalJs(`document.getElementById('playerView').classList.contains('pi-hud-idle')`);
    assert.equal(hudIdleAfter, true, 'PLAYit HUD must auto-hide after 2.5s idle while playing');
    await cdp.evalJs(`(() => { const v = document.getElementById('pVideo'); if (v) v.srcObject = null; document.getElementById('pClose').click(); return true; })()`);

    console.log('[CDP] Checking Universal Downloads (Reading, 18+ isolation, Live TV player hiding)...');
    const dlUni = await cdp.evalJs(`(async () => {
      const B = await window.SC.base();
      const postImg = ${JSON.stringify(testImgUrl)};
      const fam = await fetch(B + '/api/dl/reading', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Solo Test · Ch. 1',
          seriesTitle: 'Solo Test',
          source: 'md',
          readingSeriesId: 'test-fam-1',
          chapterId: 'ch-1',
          chapterTitle: 'Chapter 1',
          pages: [postImg],
          adult: false,
          episode: 1
        })
      }).then(r => r.json());
      const priv = await fetch(B + '/api/dl/reading', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Private Test · Ch. 1',
          seriesTitle: 'Private Test',
          source: 'hentai20',
          readingSeriesId: 'test-priv-1',
          chapterId: 'priv-ch-1',
          chapterTitle: 'Chapter 1',
          pages: [postImg],
          adult: true,
          episode: 1
        })
      }).then(r => r.json());
      await new Promise(r => setTimeout(r, 1200));
      const dlAll = await fetch(B + '/api/dl').then(r => r.json());

      // Family Reading Detail UI check
      window.SuperBoxUI.renderSection('reading');
      await new Promise(r => setTimeout(r, 250));
      window.READER.open({ source: 'md', id: 'test-md', title: 'Test Manga', chapters: [{ id: 'c1', chapter: '1', title: 'Start', lang: 'en', pages: 1 }] });
      await new Promise(r => setTimeout(r, 250));
      const hasReadDlBtn = !!document.querySelector('[data-rd-dl="1"]');
      const hasChapDlBtn = !!document.querySelector('[data-rd-dl-chap="c1"]');

      // Family Downloads hides adult=true
      window.SuperBoxUI.renderSection('downloads');
      await new Promise(r => setTimeout(r, 350));
      const famTxt = document.getElementById('viewDownloads')?.textContent || '';
      const famClean = famTxt.includes('Solo Test') && !famTxt.includes('Private Test') && !famTxt.includes('18+ Offline Vault');

      // Live TV hides #pDownload inside PLAYit; Video shows #pDownload
      window.SuperBoxUI.openDemoPlayer('Normal Movie', 0);
      const dlVisibleMovie = !document.getElementById('pDownload')?.classList.contains('hidden');
      document.getElementById('pClose').click();

      // Free Live TV server-side aggregated catalog check (>500 channels)
      const liveApi = await fetch(B + '/api/livetv/channels?limit=60').then(r => r.json());

      // Clicking a Live TV channel hides #pDownload inside PLAYit
      window.SuperBoxUI.renderSection('livetv');
      await new Promise(r => setTimeout(r, 450));
      const chEl = document.querySelector('#liveGrid .ch');
      let dlHiddenLive = false;
      if (chEl) {
        chEl.click();
        await new Promise(r => setTimeout(r, 250));
        dlHiddenLive = !!document.getElementById('pDownload')?.classList.contains('hidden');
        document.getElementById('pClose').click();
        await new Promise(r => setTimeout(r, 150));
      }

      // Unlocked More Content -> Private Downloads shows adult:true download
      window.SuperBoxUI.openAgeGate();
      await new Promise(r => setTimeout(r, 100));
      document.getElementById('ageGateConfirm').click();
      await new Promise(r => setTimeout(r, 200));
      window.SuperBoxUI.renderSection('private-downloads');
      await new Promise(r => setTimeout(r, 350));
      const privTxt = document.getElementById('viewPrivateDownloads')?.textContent || '';
      const privHasAdultDl = privTxt.includes('Private Test') && !privTxt.includes('Solo Test');
      window.SuperBoxUI.renderSection('home');

      return { famOk: fam.ok, privOk: priv.ok, hasReadDlBtn, hasChapDlBtn, famClean, privHasAdultDl, dlVisibleMovie, dlHiddenLive, liveTotal: liveApi.total, liveSourcesOk: liveApi.sourcesOk, liveCountries: (liveApi.countries || []).length, liveItemsLen: (liveApi.channels || []).length };
    })()`);
    console.log('  Universal Downloads & Live TV API:', JSON.stringify(dlUni));
    assert.equal(dlUni.famOk && dlUni.privOk, true, 'POST /api/dl/reading must succeed for both safe and 18+ items');
    assert.equal(dlUni.hasReadDlBtn && dlUni.hasChapDlBtn, true, 'Reading Detail must show Download button and per-chapter download icon');
    assert.equal(dlUni.famClean, true, 'Family Downloads must isolate adult:true items and hide 18+ toggles');
    assert.equal(dlUni.privHasAdultDl, true, 'Private Downloads inside More Content must display adult:true items cleanly');
    assert.equal(dlUni.dlVisibleMovie, true, 'PLAYit must show Download on regular video');
    assert.equal(dlUni.dlHiddenLive, true, 'PLAYit must hide Download on Live TV playback');
    assert.ok(dlUni.liveTotal > 500 && dlUni.liveSourcesOk >= 1 && dlUni.liveCountries >= 5, `Expected >500 aggregated Live TV channels, got ${JSON.stringify(dlUni)}`);

    console.log('[CDP] Checking Downloads, Reading Room & Live TV glass views at 1440x900 & 1280x720...');
    for (const [w, h] of [[1440, 900], [1280, 720]]) {
      await cdp.call('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
      await sleep(120);
      for (const sec of ['downloads', 'reading', 'livetv']) {
        await cdp.evalJs(`(() => { window.SuperBoxUI.renderSection(${JSON.stringify(sec)}); return true; })()`);
        await sleep(300);
        const snap = await cdp.evalJs(`(() => ({
          sec: ${JSON.stringify(sec)},
          overflowX: document.documentElement.scrollWidth > window.innerWidth + 4,
          hasLiveToolbar: ${JSON.stringify(sec)} === 'livetv' ? (!!document.querySelector('.live-toolbar .live-search-inp') && !!document.getElementById('liveCatPills')) : true,
          hasDownloadsHead: ${JSON.stringify(sec)} === 'downloads' ? !!document.querySelector('#viewDownloads .dl-headbar') : true,
          hasReadingWrap: ${JSON.stringify(sec)} === 'reading' ? !!document.querySelector('.rd-shell') : true
        }))()`);
        assert.equal(snap.overflowX, false, `Horizontal overflow on ${sec} at ${w}x${h}`);
        assert.equal(snap.hasLiveToolbar && snap.hasDownloadsHead && snap.hasReadingWrap, true, `View ${sec} did not render expected containers`);
      }
    }

    assert.equal(cdp.consoleErrors.length, 0, `Unexpected console/page errors: ${cdp.consoleErrors.join(' | ')}`);
    console.log('ALL CDP UX & REGRESSION CHECKS PASSED.');
  } finally {
    if (cdp) cdp.close();
    try { fixtureSrv.close(); } catch (e) {}
    try { proc.kill('SIGKILL'); } catch (e) {}
    try { fs.rmSync(ud, { recursive: true, force: true }); } catch (e) {}
  }
}

main().catch((err) => {
  console.error('CDP VERIFICATION FAILED:', err);
  process.exit(1);
});
