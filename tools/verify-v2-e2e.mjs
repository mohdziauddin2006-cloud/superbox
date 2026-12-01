import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const remux = require('../desktop/torrent/remux.js');
const engine = require('../desktop/torrent/engine.js');

const DESKTOP_DIR = path.resolve('desktop');
const ELECTRON_BIN = path.join(DESKTOP_DIR, 'node_modules', 'electron', 'dist', 'electron.exe');

async function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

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
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        const txt = (msg.params.args || []).map((a) => a.value || a.description || '').join(' ');
        if (!/favicon|ERR_FAILED|net::ERR_ABORTED/i.test(txt)) errors.push(txt);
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
        if (out.exceptionDetails) {
          throw new Error(out.exceptionDetails.exception?.description || out.exceptionDetails.text || 'Eval failed');
        }
        return out.result?.value;
      };
      resolve({ ws, call, evalJs, errors, close: () => { try { ws.close(); } catch (e) {} } });
    });
    ws.addEventListener('error', reject);
  });
}

async function testFfmpegMkvToFmp4() {
  console.log('[E2E 1/3] Testing ffmpeg-static MKV -> fMP4 live remuxer...');
  const ffmpeg = remux.resolveFfmpegPath();
  assert.ok(ffmpeg && fs.existsSync(ffmpeg), 'ffmpeg-static executable missing');
  assert.equal(engine.IDLE_CLEANUP_MS, 60000, 'Idle cleanup TTL must be 60s');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-e2e-mkv-'));
  const mkvPath = path.join(tmpDir, 'sample.mkv');
  execFileSync(ffmpeg, [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=24',
    '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo',
    '-t', '2',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    mkvPath
  ]);
  assert.ok(fs.existsSync(mkvPath) && fs.statSync(mkvPath).size > 2000, 'Synthetic MKV created');

  const bufChunks = [];
  const fakeRes = new PassThrough();
  fakeRes.writeHead = () => {};
  fakeRes.headersSent = false;
  fakeRes.on('data', (c) => bufChunks.push(c));

  const ctl = new AbortController();
  const ok = remux.streamRemuxed({
    inputUrl: mkvPath,
    fileName: 'sample.mkv',
    res: fakeRes,
    signal: ctl.signal
  });
  assert.equal(ok, true, 'streamRemuxed should spawn cleanly');

  await new Promise((resolve) => {
    fakeRes.on('end', resolve);
    setTimeout(resolve, 6000);
  });
  const outBuf = Buffer.concat(bufChunks);
  assert.ok(outBuf.length > 2000, `Expected remuxed fMP4 bytes > 2000, got ${outBuf.length}`);
  assert.ok(outBuf.includes(Buffer.from('ftyp')), 'Remux output must contain ftyp box');
  assert.ok(outBuf.includes(Buffer.from('moof')), 'Remux output must contain fragmented moof box');
  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log(`  OK: MKV -> fMP4 remuxed ${outBuf.length} bytes with ftyp+moof atoms.`);
}

async function main() {
  await testFfmpegMkvToFmp4();

  console.log('[E2E 2/3] Creating local seeded MP4 + launching muted headless SuperBox (SB_HEADLESS=1)...');
  const ffmpeg = remux.resolveFfmpegPath();
  const seedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-e2e-seed-'));
  const mp4Path = path.join(seedDir, 'SuperBox.Test.Clip.1080p.mp4');
  execFileSync(ffmpeg, [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc=size=480x270:rate=24',
    '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo',
    '-t', '5',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-movflags', '+faststart',
    mp4Path
  ]);

  const WebTorrent = (await import('../desktop/node_modules/webtorrent/index.js')).default;
  const seeder = new WebTorrent({ utp: false, dht: false, lsd: false });
  const seeded = await new Promise((resolve, reject) => {
    seeder.on('error', reject);
    seeder.seed(mp4Path, { name: 'SuperBox.Test.Clip.1080p.mp4' }, resolve);
  });
  const port = seeder.address().port;
  const localMagnet = `${seeded.magnetURI}&x.pe=127.0.0.1:${port}`;
  console.log(`  Seeded localhost infohash=${seeded.infoHash} on port ${port}`);

  const appUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-e2e-ud-'));
  const proc = spawn(ELECTRON_BIN, ['.'], {
    cwd: DESKTOP_DIR,
    env: Object.assign({}, process.env, { SB_HEADLESS: '1', SB_USER_DATA: appUserData }),
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let cdp = null;
  try {
    const wsUrl = await waitForCdp(9333, 20000);
    cdp = await connectCdp(wsUrl);

    const apiBase = await cdp.evalJs(`(async () => {
      for (let i = 0; i < 40; i++) {
        if (window.SC && window.SC.base && window.SuperBoxUI) return await window.SC.base();
        await new Promise(r => setTimeout(r, 150));
      }
      throw new Error('App did not boot');
    })()`);
    console.log(`  Headless app booted cleanly. API base=${apiBase}`);

    console.log('[E2E 3/3] Streaming seeded torrent in PLAYit muted (<=10s), verifying 206 range & DELETE purge...');
    const t0 = Date.now();
    await cdp.evalJs(`(() => {
      window.SuperBoxUI.playTorrent({ magnet: ${JSON.stringify(localMagnet)}, infohash: ${JSON.stringify(seeded.infoHash)}, title: 'E2E Seeded Stream' }, { title: 'E2E Seeded Stream' });
      return true;
    })()`);

    // Poll until video is playing and currentTime advances, max 10s
    let playOk = false;
    let streamUrl = '';
    while (Date.now() - t0 < 10000) {
      const snap = await cdp.evalJs(`(() => {
        const v = document.getElementById('pVideo');
        const p = document.getElementById('playerView');
        const st = document.getElementById('pTorrentStatus');
        const sm = document.getElementById('pTorrentStats');
        return {
          open: p ? !p.classList.contains('hidden') : false,
          src: v ? (v.currentSrc || v.src || '') : '',
          readyState: v ? v.readyState : 0,
          currentTime: v ? v.currentTime : 0,
          hudStatus: st ? st.textContent : '',
          hudStats: sm ? sm.textContent : ''
        };
      })()`);
      if (snap.src) streamUrl = snap.src;
      if (snap.open && snap.readyState >= 2 && snap.currentTime > 0.05) {
        playOk = true;
        console.log(`  Muted PLAYit playback verified in ${Date.now() - t0}ms (readyState=${snap.readyState}, t=${snap.currentTime.toFixed(2)}s)`);
        break;
      }
      if (!playOk && Date.now() - t0 > 9200) {
        console.log('  Last E2E snap:', JSON.stringify(snap));
      }
      await sleep(250);
    }
    assert.ok(playOk, 'PLAYit did not reach readyState >= 2 and currentTime > 0 within 10s');
    assert.ok(streamUrl.includes('/api/torrent/stream/'), `Expected /api/torrent/stream/ URL, got ${streamUrl}`);

    // Verify HTTP 206 byte range directly on live stream endpoint
    const r206 = await fetch(streamUrl, { headers: { Range: 'bytes=0-1023' } });
    assert.equal(r206.status, 206, `Expected HTTP 206 Partial Content, got ${r206.status}`);
    const rangeHdr = r206.headers.get('content-range') || '';
    assert.ok(/^bytes 0-1023\/\d+/.test(rangeHdr), `Expected valid Content-Range header, got "${rangeHdr}"`);
    await r206.arrayBuffer();
    console.log(`  Verified HTTP 206 Range response: ${rangeHdr}`);

    // Close player & verify immediate DELETE cleanup
    const closedSnap = await cdp.evalJs(`(() => {
      document.getElementById('pClose').click();
      return { hidden: document.getElementById('playerView').classList.contains('hidden') };
    })()`);
    assert.equal(closedSnap.hidden, true, '#pClose must close #playerView');

    let delJson = null;
    for (let i = 0; i < 15; i++) {
      const delCheck = await fetch(`${apiBase}/api/torrent/status/${encodeURIComponent(seeded.infoHash)}`);
      delJson = await delCheck.json();
      if (delJson.state === 'missing') break;
      await sleep(150);
    }
    assert.equal(delJson.state, 'missing', `Expected torrent session destroyed on close, got ${delJson.state}`);
    assert.equal(cdp.errors.length, 0, `Unexpected console/runtime errors: ${cdp.errors.join(' | ')}`);
    console.log('ALL E2E TORRENT STREAMING CHECKS PASSED.');
  } finally {
    if (cdp) cdp.close();
    try { proc.kill('SIGKILL'); } catch (e) {}
    try { await new Promise((r) => seeder.destroy(() => r())); } catch (e) {}
    try { fs.rmSync(seedDir, { recursive: true, force: true }); } catch (e) {}
    try { fs.rmSync(appUserData, { recursive: true, force: true }); } catch (e) {}
  }
}

main().catch((err) => {
  console.error('E2E VERIFICATION FAILED:', err);
  process.exit(1);
});
