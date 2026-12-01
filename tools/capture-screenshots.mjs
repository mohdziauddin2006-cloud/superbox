import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = process.cwd();
const OUT_DIR = path.join(ROOT, 'assets', 'screenshots');
const ELECTRON = path.join(ROOT, 'desktop', 'node_modules', '.bin', 'electron.cmd');
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

fs.mkdirSync(OUT_DIR, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pngDimensions(buf) {
  if (!buf || buf.length < 24 || buf.toString('ascii', 1, 4) !== 'PNG') {
    throw new Error('Invalid PNG header');
  }
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), bytes: buf.length };
}

async function waitForJson(url, timeoutMs = 25000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const r = await fetch(url);
      if (r.ok) {
        const j = await r.json();
        if (Array.isArray(j) && j.length) return j;
      }
    } catch {}
    await sleep(300);
  }
  throw new Error('CDP timeout on ' + url);
}

async function connectCdp(port, urlMatch) {
  const list = await waitForJson(`http://127.0.0.1:${port}/json/list`, 25000);
  const page = (urlMatch && list.find((t) => t.type === 'page' && urlMatch.test(t.url || '')))
    || list.find((t) => t.type === 'page' && !/devtools/i.test(t.url || ''))
    || list[0];
  if (!page || !page.webSocketDebuggerUrl) throw new Error('No CDP target on port ' + port);
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  let fetchIntercept = null;
  ws.addEventListener('message', async (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
    }
    if (msg.method === 'Fetch.requestPaused' && fetchIntercept) {
      try {
        await fetchIntercept(msg.params);
      } catch {
        try { await call('Fetch.continueRequest', { requestId: msg.params.requestId }); } catch {}
      }
    }
  });
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const mid = ++id;
    pending.set(mid, { resolve, reject });
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  function setFetchHandler(fn) { fetchIntercept = fn; }
  await call('Runtime.enable');
  await call('Page.enable');
  async function evalAsync(expr) {
    const r = await call('Runtime.evaluate', { expression: `(async()=>{${expr}})()`, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'Eval failed');
    }
    return r.result.value;
  }
  async function snap(name, clip) {
    const params = { format: 'png', fromSurface: true };
    if (clip) params.clip = clip;
    const res = await call('Page.captureScreenshot', params);
    const outPath = path.join(OUT_DIR, name);
    const buf = Buffer.from(res.data, 'base64');
    fs.writeFileSync(outPath, buf);
    const meta = pngDimensions(buf);
    if (meta.bytes < 40 * 1024) {
      throw new Error(`Screenshot ${name} looks blank (${meta.bytes} bytes)`);
    }
    console.log(`CAPTURED ${name}: ${meta.width}x${meta.height} (${(meta.bytes / 1024).toFixed(1)} KB)`);
    return outPath;
  }
  return { ws, call, setFetchHandler, evalAsync, snap };
}

let elecProc = null;
let phoneChrome = null;
let tvChrome = null;
let androidSrv = null;

try {
  // ------------------------------------------------------------------ 1. Desktop Shots via SB_HEADLESS=1 Electron CDP
  elecProc = spawn('cmd.exe', ['/c', ELECTRON, '.'], {
    cwd: path.join(ROOT, 'desktop'),
    env: Object.assign({}, process.env, { SB_HEADLESS: '1' }),
    stdio: 'ignore',
    windowsHide: true
  });

  const cdp = await connectCdp(9333, /index\.html/i);
  await cdp.call('Emulation.setDeviceMetricsOverride', {
    width: 1440, height: 900, deviceScaleFactor: 1, mobile: false
  });

  // Wait for family-safe Home hero + cards + posters ready
  const desktopBase = await cdp.evalAsync(`
    const t0 = Date.now();
    while (Date.now() - t0 < 28000) {
      const cards = Array.from(document.querySelectorAll('#content .card'));
      const imgs = cards.slice(0, 14).map(c => c.querySelector('img')).filter(Boolean);
      const ready = imgs.filter(im => im.complete && im.naturalWidth > 20).length;
      const hero = document.querySelector('#content .hero-stage img, #content .hero-slide img, #content .hero');
      if (window.SuperBoxUI && window.SC && cards.length >= 12 && ready >= 8 && hero) break;
      await new Promise(r => setTimeout(r, 300));
    }
    if (!window.SuperBoxUI) throw new Error('Desktop UI did not boot');
    // Force dark theme cleanly and wait images settle
    window.SuperBoxUI.setTheme('dark');
    document.getElementById('content').scrollTop = 0;
    await new Promise(r => setTimeout(r, 700));
    const posters = Array.from(document.querySelectorAll('#content .card img.poster')).slice(0, 8).map(im => ({
      src: im.currentSrc || im.src,
      title: im.alt || 'Featured Title'
    })).filter(x => x.src);
    return {
      base: await window.SC.base(),
      theme: document.documentElement.getAttribute('data-theme'),
      sec: document.body.getAttribute('data-sec'),
      cards: document.querySelectorAll('#content .card').length,
      posters
    };
  `);
  console.log('DESKTOP_READY:', JSON.stringify({ sec: desktopBase.sec, cards: desktopBase.cards, posters: desktopBase.posters.length }));
  if (desktopBase.sec !== 'home') throw new Error('Desktop did not stay on family-safe Home');

  await cdp.snap('desktop-home-dark.png');

  // Switch to Light frosted-porcelain theme
  await cdp.evalAsync(`
    window.SuperBoxUI.setTheme('light');
    document.getElementById('content').scrollTop = 0;
    await new Promise(r => setTimeout(r, 700));
    return document.documentElement.getAttribute('data-theme');
  `);
  await cdp.snap('desktop-home-light.png');

  // Switch back to Dark for Player + Downloads shots
  await cdp.evalAsync(`
    window.SuperBoxUI.setTheme('dark');
    await new Promise(r => setTimeout(r, 500));
  `);

  // Desktop Player shot (muted <= 10s real video readyState >= 2 + PLAYit HUD visible)
  const playerReady = await cdp.evalAsync(`
    const samplePoster = (${JSON.stringify(desktopBase.posters[0] || {})}).src || '';
    window.SuperBoxUI.openDemoPlayer('One Piece \u00B7 S1E1 — Romance Dawn', 120, samplePoster);
    const v = document.getElementById('pVideo');
    const bg = document.getElementById('pBackdrop');
    if (bg && samplePoster) bg.style.backgroundImage = 'url("' + samplePoster.replace(/"/g, '%22') + '")';
    document.getElementById('pMsg')?.classList.add('hidden');
    v.classList.remove('hidden');
    v.muted = true;
    v.src = 'https://filesamples.com/samples/video/mp4/sample_640x360.mp4';
    v.play().catch(() => {});
    const t0 = Date.now();
    while (Date.now() - t0 < 10000) {
      if (v.readyState >= 2 && v.currentTime > 0.5 && v.videoWidth > 0) break;
      await new Promise(r => setTimeout(r, 200));
    }
    if (v.readyState < 2) throw new Error('Player video failed within 10s (readyState=' + v.readyState + ')');
    try { v.pause(); } catch {}
    document.getElementById('pControls')?.classList.remove('hidden');
    if (window.SBPlayit && window.SBPlayit.showHud) window.SBPlayit.showHud();
    await new Promise(r => setTimeout(r, 450));
    return { readyState: v.readyState, time: v.currentTime, vw: v.videoWidth, vh: v.videoHeight };
  `);
  console.log('DESKTOP_PLAYER_READY:', JSON.stringify(playerReady));
  await cdp.snap('desktop-player.png');

  await cdp.evalAsync(`
    document.getElementById('pClose')?.click();
    await new Promise(r => setTimeout(r, 400));
  `);

  // Desktop Downloads shot (populated via CDP Fetch interception on /api/dl so offline UI renders real items cleanly)
  const pList = desktopBase.posters || [];
  const pUrl = (i) => (pList[i] && pList[i].src) || '';
  const pName = (i, fb) => (pList[i] && pList[i].title) || fb;
  const mockDlPayload = {
    ok: true,
    items: [
      {
        id: 'demo-active-1',
        title: 'One Piece \u00B7 S1E12 — East Blue',
        seriesTitle: 'One Piece',
        season: 1,
        episode: 12,
        quality: '1080p Full HD',
        kind: 'mp4',
        status: 'downloading',
        percent: 62,
        received: 458 * 1024 * 1024,
        total: 740 * 1024 * 1024,
        speed: 9.2 * 1024 * 1024,
        eta: 31,
        poster: pUrl(0),
        adult: false
      },
      {
        id: 'demo-done-s1',
        title: 'One Piece \u00B7 S1E1',
        seriesTitle: 'One Piece',
        season: 1,
        episode: 1,
        quality: '1080p',
        kind: 'mp4',
        status: 'completed',
        received: 612 * 1024 * 1024,
        total: 612 * 1024 * 1024,
        poster: pUrl(1) || pUrl(0),
        playUrl: '/offline/demo1.mp4',
        adult: false
      },
      {
        id: 'demo-done-s2',
        title: 'One Piece \u00B7 S1E2',
        seriesTitle: 'One Piece',
        season: 1,
        episode: 2,
        quality: '1080p',
        kind: 'mp4',
        status: 'completed',
        received: 589 * 1024 * 1024,
        total: 589 * 1024 * 1024,
        poster: pUrl(1) || pUrl(0),
        playUrl: '/offline/demo2.mp4',
        adult: false
      },
      {
        id: 'demo-movie-1',
        title: pName(2, 'The Hunger Games'),
        quality: '4K Ultra HD',
        kind: 'mp4',
        status: 'completed',
        received: 2.1 * 1024 * 1024 * 1024,
        total: 2.1 * 1024 * 1024 * 1024,
        poster: pUrl(2),
        playUrl: '/offline/movie1.mp4',
        adult: false
      },
      {
        id: 'demo-movie-2',
        title: pName(4, 'Spider-Man'),
        quality: '1080p',
        kind: 'mp4',
        status: 'completed',
        received: 1.45 * 1024 * 1024 * 1024,
        total: 1.45 * 1024 * 1024 * 1024,
        poster: pUrl(4) || pUrl(3),
        playUrl: '/offline/movie2.mp4',
        adult: false
      }
    ],
    config: { slowMode: false, maxConnections: 8 }
  };
  await cdp.call('Fetch.enable', { patterns: [{ urlPattern: '*127.0.0.1*/api/dl' }, { urlPattern: '*127.0.0.1*/api/sniff' }] });
  cdp.setFetchHandler(async (params) => {
    const url = (params.request && params.request.url) || '';
    const bodyObj = /\/api\/sniff/.test(url) ? { ok: true, items: [] } : mockDlPayload;
    await cdp.call('Fetch.fulfillRequest', {
      requestId: params.requestId,
      responseCode: 200,
      responseHeaders: [
        { name: 'Content-Type', value: 'application/json; charset=utf-8' },
        { name: 'Access-Control-Allow-Origin', value: '*' }
      ],
      body: Buffer.from(JSON.stringify(bodyObj), 'utf8').toString('base64')
    });
  });

  const dlCardCount = await cdp.evalAsync(`
    window.SuperBoxUI.renderSection('downloads');
    const t0 = Date.now();
    while (Date.now() - t0 < 8000) {
      if (document.querySelectorAll('#viewDownloads .dl-item-card, #viewDownloads .dl-done-card, #viewDownloads .dl-folder-card').length >= 3) break;
      await new Promise(r => setTimeout(r, 150));
    }
    const imgs = Array.from(document.querySelectorAll('#viewDownloads img'));
    const tImg = Date.now();
    while (Date.now() - tImg < 8000) {
      if (imgs.length && imgs.every(im => im.complete && im.naturalWidth > 20)) break;
      await new Promise(r => setTimeout(r, 200));
    }
    await new Promise(r => setTimeout(r, 400));
    return document.querySelectorAll('#viewDownloads .dl-item-card, #viewDownloads .dl-done-card, #viewDownloads .dl-folder-card').length;
  `);
  console.log('DESKTOP_DOWNLOADS_CARDS:', dlCardCount);
  if (dlCardCount < 3) throw new Error('Desktop downloads screenshot rendered too few cards: ' + dlCardCount);
  await cdp.snap('desktop-downloads.png');
  cdp.setFetchHandler(null);
  try { await cdp.call('Fetch.disable'); } catch {}

  // ------------------------------------------------------------------ 2. Android Phone & TV Shots via Headless Chrome CDP
  const androidRoot = path.join(ROOT, 'android', 'assets');
  const mimes = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png'
  };
  let imgActive = 0;
  const imgQueue = [];
  function runImgTask(fn) {
    return new Promise((resolve) => {
      const start = () => {
        imgActive++;
        Promise.resolve().then(fn).finally(() => {
          imgActive--;
          if (imgQueue.length) imgQueue.shift()();
        }).then(resolve);
      };
      if (imgActive < 8) start();
      else imgQueue.push(start);
    });
  }

  androidSrv = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const proxyMap = {
      '/api/home': '/mb/home',
      '/api/trending': '/mb/trending',
      '/api/detail': '/mb/detail',
      '/api/play': '/mb/play',
      '/api/rec': '/mb/rec'
    };
    if (proxyMap[u.pathname] || u.pathname.startsWith('/tmdb/3/') || u.pathname === '/img' || u.pathname === '/page') {
      let target = desktopBase.base + (proxyMap[u.pathname] || u.pathname);
      const sp = new URLSearchParams(u.search);
      sp.delete('t');
      if (u.pathname === '/img' && sp.has('u') && !sp.has('url')) {
        sp.set('url', sp.get('u'));
        sp.delete('u');
      }
      const qs = sp.toString();
      if (qs) target += '?' + qs;
      if (u.pathname === '/img') {
        const origImg = sp.get('url') || '';
        return runImgTask(async () => {
          const imgAttempts = [
            target,
            target,
            origImg,
            origImg ? ('https://images.weserv.nl/?url=' + encodeURIComponent(origImg.replace(/^https?:\/\//i, ''))) : ''
          ].filter(Boolean);
          for (const candidate of imgAttempts) {
            try {
              const up = await fetch(candidate, { headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://movieboxph.org/' } });
              if (!up.ok) { await sleep(150); continue; }
              const buf = Buffer.from(await up.arrayBuffer());
              if (buf.length < 300) continue;
              res.writeHead(200, {
                'Content-Type': up.headers.get('content-type') || 'image/jpeg',
                'Cache-Control': 'public, max-age=300'
              });
              return res.end(buf);
            } catch {}
          }
          res.writeHead(404);
          return res.end('img unavailable');
        });
      }
      try {
        const up = await fetch(target);
        const buf = Buffer.from(await up.arrayBuffer());
        if (u.pathname === '/api/home' && up.ok) {
          try {
            const parsed = JSON.parse(buf.toString('utf8'));
            const ops = parsed && parsed.data && parsed.data.operatingList;
            if (Array.isArray(ops)) {
              /* Put full poster movie/series carousels ahead of short vertical reels so initial viewport is packed with rich cinema posters. */
              const rankOp = (o) => /short/i.test(String(o && o.title || '')) ? 2 : 0;
              parsed.data.operatingList = ops.slice().sort((a, b) => rankOp(a) - rankOp(b));
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
              return res.end(JSON.stringify(parsed));
            }
          } catch {}
        }
        res.writeHead(up.status, {
          'Content-Type': up.headers.get('content-type') || 'application/octet-stream',
          'Cache-Control': 'public, max-age=300'
        });
        return res.end(buf);
      } catch {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end('{"code":0,"data":{"operatingList":[]}}');
      }
    }
    if (u.pathname === '/api/dl' || u.pathname === '/api/sniff' || u.pathname === '/api/vpn/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (u.pathname === '/api/vpn/status') {
        return res.end(JSON.stringify({ ok: true, connected: true, running: true, mode: 'shield', country: 'US', egress: 'Shield · US' }));
      }
      return res.end(JSON.stringify({ ok: true, items: [], config: {} }));
    }
    const rel = u.pathname === '/' ? 'index.html' : u.pathname.replace(/^\/+/, '');
    const fp = path.join(androidRoot, rel);
    if (!fp.startsWith(androidRoot) || !fs.existsSync(fp)) {
      res.writeHead(404);
      return res.end('not found');
    }
    let body = fs.readFileSync(fp);
    if (rel === 'index.html') body = body.toString('utf8').replace('__SB_TOKEN_VALUE__', 'shot-token');
    res.writeHead(200, { 'Content-Type': mimes[path.extname(fp)] || 'application/octet-stream' });
    res.end(body);
  });
  await new Promise((r) => androidSrv.listen(0, '127.0.0.1', r));
  const aPort = androidSrv.address().port;

  async function captureAndroid(port, isTv, width, height, dpr, fileName) {
    const proc = spawn(CHROME, [
      '--headless=new',
      '--disable-gpu',
      '--mute-audio',
      `--window-size=${width},${height}`,
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${path.join(os.tmpdir(), `sb-shot-${port}-${Date.now()}`)}`,
      'about:blank'
    ], { stdio: 'ignore', windowsHide: true });
    try {
      const aCdp = await connectCdp(port);
      await aCdp.call('Emulation.setDeviceMetricsOverride', {
        width, height, deviceScaleFactor: dpr, mobile: !isTv, hasTouch: !isTv
      });
      await aCdp.call('Page.addScriptToEvaluateOnNewDocument', {
        source: `
          window.SBAndroid = {
            isTv: () => ${isTv ? 'true' : 'false'},
            isVpnConnected: () => true,
            getVpnStatus: () => JSON.stringify({ ok: true, running: true, mode: 'shield', country: 'US', label: 'Shield ON' }),
            getDeviceName: () => '${isTv ? 'Android TV' : 'Pixel'}'
          };
          localStorage.setItem('sb.theme', 'dark');
        `
      });
      await aCdp.call('Page.navigate', { url: `http://127.0.0.1:${aPort}/` });
      const st = await aCdp.evalAsync(`
        const t0 = Date.now();
        function visibleCards() {
          return Array.from(document.querySelectorAll('#view .card')).filter(c => {
            const r = c.getBoundingClientRect();
            return r.width > 0 && r.bottom > 0 && r.top < window.innerHeight + 60 && r.right > 0 && r.left < window.innerWidth + 40;
          });
        }
        function forceEagerVisible() {
          document.querySelectorAll('#view .hero-bg-img').forEach(im => {
            try { im.loading = 'eager'; } catch {}
          });
          visibleCards().forEach(c => {
            const im = c.querySelector('img');
            if (im) try { im.loading = 'eager'; } catch {}
          });
        }
        while (Date.now() - t0 < 30000) {
          document.getElementById('boot')?.classList.add('hidden');
          forceEagerVisible();
          const vis = visibleCards();
          const visImgs = vis.map(c => c.querySelector('img')).filter(Boolean);
          const visLoaded = visImgs.filter(im => im.complete && im.naturalWidth > 20).length;
          const activeHero = document.querySelector('#view .hero-slide.active');
          const activeHeroImg = activeHero && activeHero.querySelector('.hero-bg-img');
          const heroLoaded = !!(activeHeroImg && activeHeroImg.complete && activeHeroImg.naturalWidth > 20);
          if (!heroLoaded) {
            const loadedSlideIdx = Array.from(document.querySelectorAll('#view .hero-slide')).findIndex(sl => {
              const im = sl.querySelector('.hero-bg-img');
              return im && im.complete && im.naturalWidth > 20;
            });
            if (loadedSlideIdx >= 0) {
              document.querySelectorAll('#view [data-hero-dot]')[loadedSlideIdx]?.click();
            }
          }
          if (vis.length >= 3 && visLoaded >= vis.length && heroLoaded) break;
          await new Promise(r => setTimeout(r, 350));
        }
        document.getElementById('boot')?.classList.add('hidden');
        if (${isTv ? 'true' : 'false'}) {
          document.documentElement.classList.add('tv-mode');
          const firstFocus = document.querySelector('#view .hero-slide.active .btn-primary, #view .hero .btn-primary, #view .card');
          if (firstFocus) {
            try {
              firstFocus.focus({ preventScroll: true });
              firstFocus.style.outline = '3px solid #ffc105';
              firstFocus.style.outlineOffset = '4px';
            } catch {}
          }
        }
        window.scrollTo(0, 0);
        await new Promise(r => setTimeout(r, 800));
        const visAfter = visibleCards();
        const loadedAfter = visAfter.filter(c => { const im = c.querySelector('img'); return im && im.complete && im.naturalWidth > 20; }).length;
        const heroOk = !!(document.querySelector('#view .hero-slide.active .hero-bg-img')?.naturalWidth > 20);
        if (loadedAfter < 3 || !heroOk) {
          throw new Error('Mobile/TV artwork incomplete: loaded=' + loadedAfter + '/' + visAfter.length + ' heroOk=' + heroOk);
        }
        return {
          tvClass: document.documentElement.classList.contains('tv-mode'),
          visCards: visAfter.length,
          visLoaded: loadedAfter,
          heroLoaded: heroOk
        };
      `);
      console.log(`ANDROID_${isTv ? 'TV' : 'MOBILE'}_READY:`, JSON.stringify(st));
      await aCdp.snap(fileName);
    } finally {
      try { spawn('taskkill', ['/F', '/T', '/PID', String(proc.pid)], { stdio: 'ignore' }); } catch {}
    }
  }

  await captureAndroid(9337, false, 390, 844, 2, 'mobile-home.png');
  await captureAndroid(9338, true, 1920, 1080, 1, 'tv-home.png');
  console.log('PHASE3_ALL_SCREENSHOTS_OK');
} finally {
  if (elecProc) {
    try { spawn('taskkill', ['/F', '/T', '/PID', String(elecProc.pid)], { stdio: 'ignore' }); } catch {}
  }
  if (androidSrv) try { androidSrv.close(); } catch {}
}
