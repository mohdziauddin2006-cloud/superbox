/* Streaming providers routinely serve from expired / self-signed /
   incomplete-chain hosts. Node's fetch must accept them or extraction dies
   with a certificate-verification crash before any bytes are read. This is
   intentionally the FIRST statement in the file: it has to be set before any
   TLS socket is created. */
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

/* Some ISP resolvers hijack well-known API hosts (seen live: api.themoviedb.org
   resolved to a blackhole IP while 1.1.1.1 answers the real CloudFront set).
   Public DNS is attempted first for every backend fetch; after repeated public
   failures (locked-down networks that block outbound Port 53) the wrapper
   stands down permanently and the OS resolver handles everything again. */
(function hardenedDns() {
  try {
    const dns = require('dns');
    const baseLookup = dns.lookup;
    const pub4 = dns.promises.resolve4.bind(dns.promises);
    const pub6 = dns.promises.resolve6.bind(dns.promises);
    let fails = 0, off = false;
    try { dns.setServers(['1.1.1.1', '8.8.8.8', '1.0.0.1']); } catch (e) { return; }
    dns.lookup = function (host, opts, cb) {
      if (typeof opts === 'function') { cb = opts; opts = {}; }
      if (off) return baseLookup.call(dns, host, opts, cb);
      const all = !!(opts && opts.all);
      pub4(host).then(function (a4) {
        if (!a4 || !a4.length) throw new Error('no A');
        fails = 0;
        const list = a4.map(function (a) { return { address: a, family: 4 }; });
        if (all) return cb(null, list);
        cb(null, list[0].address, 4);
      }).catch(function () {
        pub6(host).then(function (a6) {
          if (!a6 || !a6.length) throw new Error('no AAAA');
          fails = 0;
          const list = a6.map(function (a) { return { address: a, family: 6 }; });
          if (all) return cb(null, list);
          cb(null, list[0].address, 6);
        }).catch(function () {
          if (++fails >= 4) off = true;
          baseLookup.call(dns, host, opts, cb);
        });
      });
    };
  } catch (e) {}
})();

// srv2.js - SuperBox local proxy + extractor (ports 46901-46903)
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { Readable } = require('stream');
const { URL } = require('url');
const tmdbClient = require('./tmdb-client');
const aiRecommend = require('./ai-recommend');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const PORTS = [46901, 46902, 46903];
let LIVE_PORT = PORTS[0];
let ALT_OK = false;

/* Injected into every /page-proxied streaming source. Runs INSIDE the player
   iframe and adds what the renderer cannot reach cross-origin: silent popup/ad
   blocking, same-domain link routing, overlay sweep, scroll-to-player and a
   clean fullscreen trigger. */
const ENHANCER = `(function(){
  if (window.__zaiEnhancer) return; window.__zaiEnhancer = 1;
  var AD = /(doubleclick|googlesyndication|googleadservices|adservice|exoclick|juicyads|trafficjunky|popads|propellerads|adsterra|hilltopads|popcash|clickadu|realsrv|magsrv|tsyndicate|onclickads|mgid|outbrain|taboola|adnxs|criteo|pubmatic|rubiconproject|openx|smartadserver|adform|amazon-adsystem|admaven|adspyglass|adcash|adroll|clckd|afu\\.php|wwdme|adtng)/i;
  var ADCLS = /(^|[^a-z])(ad|ads|advert|advertisement|popup|popunder|overlay|banner|sponsor|preroll|interstitial)([^a-z]|$)/i;
  window.open = function(){ return null; };
  function pick(){ return document.querySelector('video') || document.querySelector('iframe[allowfullscreen]') || document.querySelector('iframe[src]'); }
  function enterFullscreen(){
    try{
      var el = pick();
      if(el){ try{ el.scrollIntoView({block:'center',behavior:'smooth'}); }catch(e){ el.scrollIntoView(); } }
      if(document.fullscreenElement){ if(document.exitFullscreen) document.exitFullscreen(); }
      else if(document.documentElement.requestFullscreen) document.documentElement.requestFullscreen();
      return true;
    }catch(e){ return false; }
  }
  window.__appEnterFullscreen = enterFullscreen;
  function sweep(){
    try{
      var n = document.querySelectorAll('div,ins,iframe,a,section');
      for(var i=0;i<n.length;i++){
        var e = n[i];
        if(e.__zaiAd) continue;
        var cls = (e.className && e.className.toString) ? e.className.toString() : '';
        var id = e.id || '';
        var src = e.getAttribute ? (e.getAttribute('src')||'') : '';
        if(/^https?:/i.test(src) && AD.test(src)){ e.style.display='none'; e.__zaiAd=1; continue; }
        var marker = id + ' ' + cls;
        if(marker && ADCLS.test(marker)){ e.style.display='none'; e.__zaiAd=1; }
      }
    }catch(e){}
  }
  document.addEventListener('click',function(e){
    var a = e.target && e.target.closest ? e.target.closest('a[target="_blank"]') : null;
    if(!a) return;
    var h = a.getAttribute('href') || '';
    if(!h) return;
    e.preventDefault(); e.stopPropagation();
    var abs; try{ abs = new URL(h, location.href); }catch(x){ return; }
    if(AD.test(abs.href)) return;
    if(abs.host === location.host){ location.href = abs.href; }
  },true);
  function button(){
    if(document.getElementById('__zaiFsBt')) return;
    var b = document.createElement('div'); b.id = '__zaiFsBt'; b.textContent = '\\u26F6'; b.title = 'Fullscreen';
    b.style.cssText = 'position:fixed;right:14px;bottom:14px;z-index:2147483647;width:38px;height:38px;border-radius:50%;background:rgba(10,10,16,.8);color:#fff;font:18px/38px system-ui;text-align:center;cursor:pointer;border:1px solid rgba(255,255,255,.25);opacity:.35;transition:opacity .2s';
    b.onmouseenter = function(){ b.style.opacity = '1'; }; b.onmouseleave = function(){ b.style.opacity = '.35'; };
    b.onclick = function(ev){ try{ ev.preventDefault(); ev.stopPropagation(); }catch(e){} enterFullscreen(); };
    (document.body || document.documentElement).appendChild(b);
  }
  function nudge(){
    try{
      var v = document.querySelector('video');
      if(v){
        if(v.paused){ var p = v.play(); if(p && p.catch) p.catch(function(){}); }
        if(!v.paused) return true;
      }
      var b = document.querySelector('.vjs-big-play-button,.jw-display-icon-container,[class*="big-play"],[class*="play-btn"],[class*="playButton"],.play-button,.play_button,#play,.btn-play,.p-pulse,button[aria-label*="lay" i]');
      if(b && !b.__zaiClicked){ b.__zaiClicked = 1; b.click(); }
    }catch(e){}
    return false;
  }
  var nt=0, nv=setInterval(function(){ nt++; if(nudge() || nt>22) clearInterval(nv); },700);
  /* Dead-content watchdog: a player page that never gets a <video> playing
     and shows "We couldnt find that"/"not found" text tells the app so, and
     the app silently rotates to the next provider. Never fires while any
     video is actually playing. */
  var DT=0, dv=setInterval(function(){
    DT++;
    try{
      var pv = document.querySelector('video');
      if(pv && !pv.paused && pv.currentTime > 0.5){ return; }
      var tx = (document.body && document.body.innerText || '').slice(0, 2500);
      if(tx && /we\\s*could\\s*n['\\u2019]?t\\s*find\\s*that|couldn['\\u2019]?t\\s*find\\s*that|media\\s+not\\s+found|not\\s+found\\s+in\\s+our|no\\s+(playable|streaming)\\s+(source|stream|server)|stream\\s+not\\s+found|video\\s+not\\s+found|source\\s+(not\\s+found|unavailable)/i.test(tx)){
        clearInterval(dv);
        try{ if(window.parent && window.parent !== window) window.parent.postMessage({__zaiDead:1},'*'); }catch(e){}
      }
      /* A Cloudflare / anti-bot screen or a denied-access page left sitting
         without any video running is dead weight too - report it so the app
         rotates silently instead of leaving a verification screen up. */
      if(DT>15 && tx && /just\\s*a\\s*moment|checking\\s+your\\s+browser|verify\\s+you\\s+are\\s+human|verifying\\s+that\\s+you\\s+are\\s+not\\s+a\\s+robot|access\\s+denied|enable\\s+javascript\\s+and\\s+cookies|attention\\s+required|ddos\\s+protection/i.test(tx)){
        clearInterval(dv);
        try{ if(window.parent && window.parent !== window) window.parent.postMessage({__zaiDead:1},'*'); }catch(e){}
      }
    }catch(e){}
    if(DT>20) clearInterval(dv);
  },800);
  /* Media reporter: while this page's own <video> actually runs, report its
     state to the app every second (the frame is cross-origin to the app, so
     this is the only live progress signal). "null" says nothing is running. */
  var MR=0, mr=setInterval(function(){
    MR++;
    try{
      var v = document.querySelector('video');
      var d = (v && !v.paused && v.currentTime > 0.2)
        ? { rs: v.readyState, ct: Math.round((v.currentTime||0)*100)/100, paused: !!v.paused, w: v.videoWidth||0 }
        : null;
      if(window.parent && window.parent !== window) window.parent.postMessage({__zaiMedia:d},'*');
    }catch(e){}
    if(MR>600) clearInterval(mr);
  },1000);
  window.addEventListener('load',function(){ sweep(); button(); nudge(); setTimeout(sweep,1500); setTimeout(sweep,4000); });
  setInterval(sweep, 2500);
  var t=0, iv=setInterval(function(){ t++; if(pick()){ clearInterval(iv); button(); setTimeout(sweep,600); } if(t>25) clearInterval(iv); },500);
})();`;

// Baked-in TMDB v3 key (same one the renderer falls back to).
const TMDB_KEY = '3104601db7b49ab8140edd482412445a';

const AD_RE = /(doubleclick|googlesyndication|googleadservices|adservice|exoclick|juicyads|trafficjunky|popads|propellerads|adsterra|hilltopads|popcash|clickadu|realsrv|magsrv|tsyndicate|onclickads|mgid|outbrain|taboola|adnxs|criteo|pubmatic|rubiconproject|openx|smartadserver|adform|amazon-adsystem|admaven|adspyglass|adcash|adroll|clckd|afu\.php|wwdme|adtng)/i;
/* Cloudflare challenge pages are never shown to a user: a page/grab that
   comes back as a challenge is either treated as a failed provider (rotated
   silently) or replaced with a black auto-close page. NOTE: the bare string
   "challenge-platform" also appears on NORMAL pages (the benign
   /cdn-cgi/challenge-platform/scripts/jsd/main.js bot-detection snippet), so
   only the orchestrated challenge path counts. */
const CF_RE = /just a moment|checking your browser|enable javascript and cookies|cf-chl|__cf_chl|cf_chl_opt|attention required|verify you are human|performing security verification|verifies you are not a bot|security service to protect|ddos protection|challenge-platform\/h\//i;
function isCfChallenge(status, body) {
  const b = String(body || '').slice(0, 4000);
  if (!b) return status === 403 || status === 503;
  if (CF_RE.test(b)) return true;
  if ((status === 403 || status === 503) && /cloudflare|<title>\s*(403|503|error)/i.test(b)) return true;
  return false;
}
/* Served through /page or /mv when the upstream is a blocked/challenge page:
   a black frame that tells the app "this source is dead" so it rotates to the
   next provider without ever painting a verification screen. */
const CF_DEAD_PAGE = '<!doctype html><html><head><meta charset="utf-8"><style>html,body{background:#000;margin:0;height:100%}</style></head><body><script>(function(){function s(){try{if(window.parent&&window.parent!==window)window.parent.postMessage({__zaiDead:1},"*");}catch(e){}}s();setTimeout(s,400);setTimeout(s,1600);})();</scr' + 'ipt></body></html>';

/* ---------------------------------------------------------------------------
   DIRECT SOURCE-TO-APP NATIVE STREAM EXTRACTION (pure functions).
   --------------------------------------------------------------------------- */

/* Custom library sources. Cards that carry one of these hosts are ALWAYS
   resolved here on the backend - they never fall back to a server scanner. */
const CUSTOM_SRC_RE = /(katmoviehd|kdramasmaza|xmaal|zmaal|animixplay|hentaicity|hentai\.tv|nhplayer|1hanime|huangguodrama)/i;

/* Never surfaced to the player: advertising, popup, tracker and widget frames. */
const JUNK_FRAME_RE = /(doubleclick|googlesyndication|googleadservices|google-analytics|googletagmanager|facebook|twitter\.com\/intent|platform\.twitter|amazon-adsystem|adnxs|histats|yandex|vk\.com\/share|addthis|sharethis|disqus|outbrain|taboola|mgid|zergnet|criteo|pubmatic|rubicon|openx|smartadserver|teads|triplelift|sharethrough|smaato|inmobi|loopme)/i;

const MEDIA_EXT_RE = /\.(?:mp4|m3u8|webm|m4v|mpd)(?:[?#\/]|$)/i;

/* Only these services are DRM-walled (no scrapable stream): resolving the
   title on TMDB is the only useful answer for them, and ONLY for them. */
const DRM_RE = /(mxplayer|hotstar|primevideo|amazon\.|minitv|sonyliv|zee5|jiocinema|netflix|disneyplus)/i;

function absUrl(u, base){
  if (!u) return '';
  /* HTML-encoded query separators: &amp; and the numeric &#038; (xmaal/CDN
     pages write signed URLs that way). Left undecoded, the '#' starts a URL
     fragment and the signature params vanish -> guaranteed 403. */
  let s = String(u).replace(/\\\//g, '/').replace(/\\u002F/gi, '/').replace(/&amp;/g, '&').replace(/&#0*38;/gi, '&').trim();
  if (s.charAt(0) === '/' && s.charAt(1) === '/') s = 'https:' + s;
  if (/^(?:data|blob|about|javascript|mailto|tel):/i.test(s)) return '';
  try { return new URL(s, base || undefined).href; } catch (e) { return ''; }
}

/* Find the raw stream (or the single cleanest player iframe) inside a fetched
   page. A real <video>/<source> tag or an escaped JSON "file":"x.m3u8" always
   wins over a generic iframe, so an ad iframe can never shadow the media. */
function findMedia(html, base){
  /* Several embed pages JSON-escape EVERY slash ("https:\/\/host\/x.mp4",
     "\u002F"). Normalizing first lets all the plain regexes below match
     instead of silently yielding nothing. */
  html = String(html).replace(/\\\//g, '/').replace(/\\u002F/gi, '/');
  const cands = [];
  const push = function (u) {
    const a = absUrl(u, base);
    /* The Eporner hotlink "not available" clip and friends are never media.
       KVS tubes (rule34video) also advertise a silent `_preview.mp4` on every
       card; it is a few seconds long and must never become the episode. */
    if (a && MEDIA_EXT_RE.test(a) && cands.indexOf(a) < 0 && !AD_RE.test(a) &&
        !EP_STUB_RE.test(a) && !/(?:^|[\/_.-])preview(?:[\/_.-]|\.(?:mp4|webm))/i.test(a)) cands.push(a);
  };
  let m;
  const tagRe = /<(?:video|source|audio)[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi;
  while ((m = tagRe.exec(html))) push(m[1]);
  const jsonRe = /["'](?:file|src|source|url|contentUrl|hls|playlist|videoUrl|video_url|video_alt_url\d*|stream|stream_url|mp4|m3u8|sd|hd)["']\s*:\s*["']([^"']{6,700})["']/gi;
  while ((m = jsonRe.exec(html))) push(m[1]);
  /* KVS players sign each twin as ".../4726177_720p.mp4/?v-acctoken=..." -
     a slash BEFORE the query. Without it the regex stopped at ".mp4" and the
     player was handed an unsigned URL that always answered 403. */
  const bareEsc = /https?:(?:\\\/|\/){2}[^"'\s<>\\]+?\.(?:mp4|m3u8|webm|m4v)(?:\/)?(?:\?[^"'\s<>\\]*)?/gi;
  while ((m = bareEsc.exec(html))) push(m[0]);
  const bare = /https?:\/\/[^"'\s<>\\]+?\.(?:mp4|m3u8|webm|m4v)(?:\/)?(?:\?[^"'\s<>\\]*)?/gi;
  while ((m = bare.exec(html))) push(m[0]);
  const dataRe = /data-(?:src|file|video|video-src|stream|hls|mp4|url)\s*=\s*["']([^"']+)["']/gi;
  while ((m = dataRe.exec(html))) push(m[1]);

  const hls = cands.filter(function (u) { return /\.m3u8/i.test(u); })[0];
  if (hls) return { type: 'hls', file: hls };
  /* Candidate order is significant: a <source>/<video> tag URL is what the
     site's own player uses (and plays in Chromium with the Referer rewrite).
     Signed JSON-LD twins (xmaal/boldmaal) carry a 1h S3 signature that is
     usually ALREADY EXPIRED in the served page - never prefer them.
     KVS players (rule34video & friends) list 360p/480p/720p twins in one
     flashvars blob and the page order is worst-first, so a plain "first mp4"
     handed the player a 360p file. When resolution markers exist, the highest
     one wins; unlabelled candidates keep their original order. */
  const mp4s = cands.filter(function (u) { return /\.(?:mp4|webm|m4v)/i.test(u); });
  const qualityOf = function (u) {
    const s = String(u);
    /* "720p" anywhere, else a KVS "_720.mp4" style twin. A bare 3-4 digit
       path segment is NOT a resolution (years like /2024/ are common). */
    const q = s.match(/(?:^|[\/_.-])(\d{3,4})p(?:[\/_.-]|$)/i) ||
              s.match(/(?:^|[\/_.-])(360|480|540|720|1080|1440|2160)(?:[\/_.-]|$)/i);
    if (!q) return 0;
    const n = Number(q[1]);
    return n >= 240 && n <= 4320 ? n : 0;
  };
  let bestMp4 = mp4s[0], bestQ = 0;
  mp4s.forEach(function (u) {
    const q = qualityOf(u);
    if (q > bestQ) { bestQ = q; bestMp4 = u; }
  });
  if (bestMp4 && bestQ >= 480) return { type: 'direct', file: bestMp4 };
  if (mp4s[0]) return { type: 'direct', file: mp4s[0] };

  /* No raw media: isolate the exact player iframe, stripping site chrome,
     navigation and every tracker frame that surrounds it. */
  let best = '';
  const ifr = html.match(/<iframe[^>]+src=["']([^"']+)["']/gi) || [];
  for (let i = 0; i < ifr.length; i++) {
    const sm = ifr[i].match(/src=["']([^"']+)["']/i);
    if (!sm) continue;
    const a = absUrl(sm[1], base);
    if (!a || AD_RE.test(a) || JUNK_FRAME_RE.test(a)) continue;
    if (/(embed|player|video|watch|stream|iframe)/i.test(a)) return { type: 'embed', embed: a };
    if (!best) best = a;
  }
  if (best) return { type: 'embed', embed: best };
  return null;
}

/* Huangguo Drama: every /en/video/<id>/ page embeds the first episode as a
   plain MP4 (JSON-LD contentUrl and the player's data-media-backup-src).
   Return that file directly - the full site (games, novels, ads, chrome)
   never enters a player frame. */
/* The Huangguo video page ships its COMPLETE episode list inside the Next.js
   flight payload ("episodeList":[{n,title,video}, ...]). Reading it is the only
   way to guarantee the picker always starts at Episode 1 and includes every
   AVAILABLE episode: the rendered grid omits the landing page (Episode 1) on
   episode pages, and the page's own player only exposes the current file.
   Returns null when the page carries no list at all; an array (possibly empty)
   when it does - so a page whose episodes are all paid/locked can never fall
   back to a trailer. Entries without a playable URL are dropped. */
function hgEpisodes(html) {
  const raw = String(html || '');
  if (raw.indexOf('episodeList') < 0) return null;
  let flight = '';
  const re = /self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g;
  let m;
  while ((m = re.exec(raw))) {
    try { flight += JSON.parse(m[1]); } catch (e) {}
  }
  if (!flight) return null;
  const text = flight.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  const at = text.indexOf('"episodeList"');
  if (at < 0) return null;
  const start = text.indexOf('[', at);
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false, end = -1;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === '[') depth++;
    else if (c === ']') { depth--; if (!depth) { end = i; break; } }
  }
  if (end < 0) return null;
  let arr = null;
  try { arr = JSON.parse(text.slice(start, end + 1)); } catch (e) { return null; }
  if (!Array.isArray(arr)) return null;
  const out = [], seen = {};
  arr.forEach(function (x) {
    if (!x) return;
    const n = Number(x.n) || 0;
    const url = absUrl(String(x.video || ''), 'https://huangguodrama.ai/');
    if (!(n >= 1) || !url || !/^https?:/i.test(url) || !/\.(?:mp4|m3u8)(?:\?|#|$)/i.test(url)) return;
    if (seen[n]) return;
    seen[n] = 1;
    const title = String(x.title || ('Episode ' + n))
      .replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"')
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').slice(0, 180);
    out.push({ n: n, s: 0, url: url, t: title, d: 1 });
  });
  out.sort(function (a, b) { return a.n - b.n; });
  return out;
}

function hgResolve(html, pageUrl) {
  /* A free, full-length AI drama page carries the whole episode list: use it
     as the ladder (direct MP4 per episode) and start on the episode this page
     represents - the landing page is Episode 1, '/ep-5/' resolves Episode 5. */
  const listed = hgEpisodes(html);
  if (listed) {
    if (!listed.length) return null;
    let cur = null;
    try {
      const pu = new URL(pageUrl);
      cur = epNumOf(pu.pathname + pu.search);
    } catch (e) {}
    const pick = (cur && listed.filter(function (x) { return x.n === cur.n; })[0]) || listed[0];
    listed.forEach(function (x) { x.cur = (x === pick) ? 1 : 0; });
    return { type: 'direct', file: pick.url, source: 'huangguodrama', eps: listed };
  }
  const t = String(html || '').replace(/\\\//g, '/').replace(/\\u002F/gi, '/');
  /* The page carries an episode list but it produced no playable entry: this
     is a paid/locked/showcase page. Never fall through to the page's promo
     MP4 - a trailer is not an episode. */
  if (String(html || '').indexOf('episodeList') >= 0) return null;
  const pool = [];
  const add = function (u) {
    const a = absUrl(u, pageUrl);
    if (!a || !/\.mp4(?:[?#\/]|$)/i.test(a) || AD_RE.test(a)) return;
    if (pool.indexOf(a) < 0) pool.push(a);
  };
  let m;
  const tagRe = /<(?:video|source)[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi;
  while ((m = tagRe.exec(t))) add(m[1]);
  const dataRe = /data-(?:media-backup-src|src|file|video-src)\s*=\s*["']([^"']+)["']/gi;
  while ((m = dataRe.exec(t))) add(m[1]);
  const jsonRe = /["'](?:contentUrl|contentURL|videoUrl|video_url|video_alt_url\d*|file|src|url)["']\s*:\s*["']([^"']{8,900})["']/gi;
  while ((m = jsonRe.exec(t))) add(m[1]);
  const bare = /https?:\/\/[^"'\s<>\\]+?\.mp4(?:\/)?(?:\?[^"'\s<>\\]*)?/gi;
  while ((m = bare.exec(t))) add(m[0]);
  if (!pool.length) return null;
  const ep = pool.filter(function (u) { return /drama-episodes|\/episodes?\//i.test(u); })[0];
  return { type: 'direct', file: ep || pool[0], source: 'huangguodrama' };
}

/* ---------------------------------------------------------------------------
   Local image cache. Reading pages, posters and chapter pages are fetched once
   and stored on disk, so a re-opened chapter paints instantly and works on a
   flaky tunnel. Only image bytes are cached; the provider Referer still rides
   every miss so hotlink-protected CDNs behave exactly like the browser. */
const IMG_CACHE_DIR = process.env.SB_IMG_CACHE ||
  path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'SuperBox', 'imgcache');
const IMG_CACHE_MAX_FILES = 1600;
const IMG_CACHE_MAX_BYTES = 280 * 1024 * 1024;
let imgCacheReady = false;
let imgCacheWrites = 0;
function imgCacheKey(url) {
  return crypto.createHash('sha1').update(String(url)).digest('hex');
}
function imgCacheEnsure() {
  if (imgCacheReady) return true;
  try { fs.mkdirSync(IMG_CACHE_DIR, { recursive: true }); imgCacheReady = true; } catch (e) {}
  return imgCacheReady;
}
function imgCacheRead(url) {
  if (!imgCacheEnsure()) return null;
  const key = imgCacheKey(url);
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(IMG_CACHE_DIR, key + '.json'), 'utf8'));
    const buf = fs.readFileSync(path.join(IMG_CACHE_DIR, key + '.bin'));
    if (!buf || buf.length < 64) return null;
    return { buf: buf, mime: /^image\//i.test(meta.mime || '') ? meta.mime : 'image/jpeg' };
  } catch (e) { return null; }
}
function imgCachePrune() {
  try {
    const names = fs.readdirSync(IMG_CACHE_DIR).filter(function (n) { return /\.bin$/i.test(n); });
    if (names.length <= IMG_CACHE_MAX_FILES) return;
    const rows = names.map(function (n) {
      try { const st = fs.statSync(path.join(IMG_CACHE_DIR, n)); return { n: n, t: st.mtimeMs, s: st.size }; }
      catch (e) { return null; }
    }).filter(Boolean).sort(function (a, b) { return a.t - b.t; });
    let total = rows.reduce(function (n, r) { return n + r.s; }, 0);
    let count = rows.length;
    for (let i = 0; i < rows.length && (count > IMG_CACHE_MAX_FILES || total > IMG_CACHE_MAX_BYTES); i++) {
      try {
        fs.unlinkSync(path.join(IMG_CACHE_DIR, rows[i].n));
        fs.unlinkSync(path.join(IMG_CACHE_DIR, rows[i].n.replace(/\.bin$/i, '.json')));
      } catch (e) {}
      count--; total -= rows[i].s;
    }
  } catch (e) {}
}
function imgCacheWrite(url, mime, buf) {
  if (!imgCacheEnsure() || !buf || buf.length < 64) return;
  const key = imgCacheKey(url);
  try {
    const bin = path.join(IMG_CACHE_DIR, key + '.bin');
    const tmp = bin + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, bin);
    fs.writeFileSync(path.join(IMG_CACHE_DIR, key + '.json'),
      JSON.stringify({ mime: mime || 'image/jpeg', size: buf.length, at: Date.now() }));
    if (++imgCacheWrites % 25 === 0) imgCachePrune();
  } catch (e) {}
}
function reqBody(req, maxBytes, ms) {
  return new Promise(function (resolve, reject) {
    var chunks = [], total = 0, done = false;
    var timer = setTimeout(function () {
      if (done) return;
      done = true;
      try { req.destroy(); } catch (e) {}
      reject(new Error('request body timeout'));
    }, ms || 12000);
    function finish(err, buf) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) reject(err); else resolve(buf);
    }
    req.on('data', function (c) {
      if (done) return;
      total += c.length;
      if (total > (maxBytes || 1024 * 1024)) {
        finish(new Error('request body too large'));
        try { req.destroy(); } catch (e) {}
        return;
      }
      chunks.push(c);
    });
    req.on('end', function () { finish(null, Buffer.concat(chunks)); });
    req.on('error', function (e) { finish(e); });
  });
}
async function bodyBuffer(r, maxBytes, ms) {
  if (!r || !r.body) return null;
  let timer = 0;
  try {
    const buf = await Promise.race([
      r.arrayBuffer().then(function (a) { return Buffer.from(a); }),
      new Promise(function (_z, reject) {
        timer = setTimeout(function () { reject(new Error('image body timeout')); }, ms || 25000);
      })
    ]);
    if (timer) clearTimeout(timer);
    if (!buf || !buf.length || buf.length > (maxBytes || 24 * 1024 * 1024)) return null;
    return buf;
  } catch (e) {
    if (timer) clearTimeout(timer);
    try { if (r.body && r.body.cancel) r.body.cancel().catch(function () {}); } catch (e2) {}
    return null;
  }
}

/* ---------------------------------------------------------------------------
   YouTube (Innertube search + public Invidious/Piped stream resolution).
   The YouTube player endpoint is currently bot-gated; these public mirrors
   still expose real progressive MP4 URLs. Search never needs an API key.
   --------------------------------------------------------------------------- */
const YT_KEY = 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8';
const YT_CLIENT = { clientName: 'WEB', clientVersion: '2.20260101.00.00', hl: 'en', gl: 'US' };
const YT_STREAM_CACHE = new Map();
const YT_SEARCH_CACHE = new Map();
const YT_INVIDIOUS = [
  'https://invidious.f5.si',
  'https://invidious.private.coffee',
  'https://invidious.privacyredirect.com',
  'https://inv.nadeko.net',
  'https://yewtu.be'
];
const YT_PIPED = [
  'https://api.piped.private.coffee',
  'https://pipedapi.kavin.rocks',
  'https://pipedapi.adminforge.de'
];

async function fetchJSONUrl(u, ms, headers) {
  const run = async (fn) => {
    const ctl = new AbortController();
    const tm = setTimeout(function () { ctl.abort(); }, ms || 8000);
    try {
      const r = await fn(u, { headers: Object.assign({ 'User-Agent': UA, 'Accept': 'application/json' }, headers || {}), signal: ctl.signal, redirect: 'follow' });
      if (!r.ok) return null;
      const body = await r.text();
      if (!body || body.trim().charAt(0) === '<') return null;
      return JSON.parse(body);
    } catch (e) {
      return null;
    } finally {
      clearTimeout(tm);
    }
  };
  return (await run(fetch)) || (await run(directFetch));
}

async function ytInnertube(endpoint, body, ms) {
  const ctl = new AbortController();
  const tm = setTimeout(function () { ctl.abort(); }, ms || 12000);
  try {
    const r = await fetch('https://www.youtube.com/youtubei/v1/' + endpoint + '?key=' + YT_KEY + '&prettyPrint=false', {
      method: 'POST',
      headers: {
        'User-Agent': UA,
        'Content-Type': 'application/json',
        'Accept-Language': 'en-US,en;q=0.9',
        'X-YouTube-Client-Name': '1',
        'X-YouTube-Client-Version': YT_CLIENT.clientVersion
      },
      body: JSON.stringify(body),
      signal: ctl.signal
    });
    if (!r.ok) return null;
    return await r.json();
  } catch (e) {
    return null;
  } finally {
    clearTimeout(tm);
  }
}

function ytText(o) {
  if (!o) return '';
  if (o.simpleText) return String(o.simpleText);
  if (Array.isArray(o.runs)) return o.runs.map(function (x) { return x.text || ''; }).join('');
  return '';
}

function ytVideos(root) {
  const out = [], seen = {};
  const walk = function (o) {
    if (!o || typeof o !== 'object') return;
    if (o.videoRenderer && o.videoRenderer.videoId && !seen[o.videoRenderer.videoId]) {
      const v = o.videoRenderer;
      seen[v.videoId] = 1;
      out.push({
        id: v.videoId,
        title: ytText(v.title),
        duration: ytText(v.lengthText),
        views: ytText(v.viewCountText),
        channel: ytText(v.ownerText)
      });
    }
    if (Array.isArray(o)) { for (let i = 0; i < o.length; i++) walk(o[i]); return; }
    for (const k in o) {
      if (k !== 'videoRenderer' && Object.prototype.hasOwnProperty.call(o, k)) walk(o[k]);
    }
  };
  walk(root);
  return out;
}

function ytProxy(u, ref) {
  return 'http://127.0.0.1:' + LIVE_PORT + '/raw?url=' + encodeURIComponent(u) + '&ref=' + encodeURIComponent(ref || 'https://www.youtube.com/');
}

async function ytSearch(q, limit) {
  const term = String(q || '').trim();
  if (!term) return [];
  const ck = term.toLowerCase() + ':' + (limit || 30);
  const hit = YT_SEARCH_CACHE.get(ck);
  if (hit && Date.now() - hit.t < 180000) return hit.items;
  const j = await ytInnertube('search', { context: { client: YT_CLIENT }, query: term }, 14000);
  const items = ytVideos(j).slice(0, limit || 30);
  if (items.length) YT_SEARCH_CACHE.set(ck, { t: Date.now(), items: items });
  if (YT_SEARCH_CACHE.size > 60) { const now = Date.now(); for (const [k, v] of YT_SEARCH_CACHE) { if (now - v.t > 300000) YT_SEARCH_CACHE.delete(k); } }
  return items;
}

async function ytTrending(limit) {
  const j = await ytInnertube('browse', { context: { client: YT_CLIENT }, browseId: 'FEtrending' }, 14000);
  let items = ytVideos(j);
  if (items.length < 10) {
    const more = await ytSearch('trending music gaming movie trailers', limit || 30);
    const seen = new Set(items.map(function (x) { return x.id; }));
    more.forEach(function (x) { if (!seen.has(x.id)) { seen.add(x.id); items.push(x); } });
  }
  return items.slice(0, limit || 30);
}

function ytFirst(items) {
  return new Promise(function (resolve) {
    let left = items.length, done = false;
    if (!left) return resolve(null);
    items.forEach(function (p) {
      Promise.resolve(p).then(function (v) {
        if (!done && v && v.url) { done = true; resolve(v); }
        if (--left === 0 && !done) resolve(null);
      }, function () {
        if (--left === 0 && !done) resolve(null);
      });
    });
  });
}

async function ytStream(id) {
  const vid = String(id || '').trim();
  if (!/^[A-Za-z0-9_-]{6,20}$/.test(vid)) return { ok: false, error: 'bad id' };
  const hit = YT_STREAM_CACHE.get(vid);
  if (hit && Date.now() - hit.t < 420000) return hit.v;

  /* Race every public resolver in parallel. Sequential fallbacks made a single
     slow mirror delay the player for 10s+; first clean progressive MP4 wins. */
  const tasks = [];
  YT_PIPED.forEach(function (h) {
    tasks.push((async function () {
      const j = await fetchJSONUrl(h + '/streams/' + encodeURIComponent(vid), 8000);
      if (!j) return null;
      const vids = (j.videoStreams || []).filter(function (v) {
        return v && v.url && /video\/mp4/i.test(v.mimeType || v.mime || '') && v.videoOnly === false;
      });
      const best = vids.filter(function (v) { return /360p|480p|720p/i.test(v.quality || ''); })[0] || vids[0];
      if (best && best.url) return { ok: true, type: 'direct', url: best.url, proxy: ytProxy(best.url, 'https://piped.video/'), source: 'piped', title: j.title || '' };
      if (j.hls) return { ok: true, type: 'hls', url: j.hls, proxy: 'http://127.0.0.1:' + LIVE_PORT + '/hls?url=' + encodeURIComponent(j.hls) + '&ref=' + encodeURIComponent('https://piped.video/'), source: 'piped-hls', title: j.title || '' };
      return null;
    })());
  });
  YT_INVIDIOUS.forEach(function (h) {
    tasks.push((async function () {
      const j = await fetchJSONUrl(h + '/api/v1/videos/' + encodeURIComponent(vid), 8000);
      if (!j) return null;
      const fs = (j.formatStreams || []).filter(function (v) { return v && v.url && /video\/mp4/i.test(v.type || ''); });
      const best = fs.filter(function (v) { return /360p|480p|720p/i.test(v.qualityLabel || ''); })[0] || fs[0];
      if (best && best.url) return { ok: true, type: 'direct', url: best.url, proxy: ytProxy(best.url, 'https://www.youtube.com/'), source: 'invidious', title: j.title || '' };
      if (j.hlsUrl) return { ok: true, type: 'hls', url: j.hlsUrl, proxy: 'http://127.0.0.1:' + LIVE_PORT + '/hls?url=' + encodeURIComponent(j.hlsUrl) + '&ref=' + encodeURIComponent('https://www.youtube.com/'), source: 'invidious-hls', title: j.title || '' };
      return null;
    })());
  });
  let out = await ytFirst(tasks);
  if (!out) {
    const embed = 'http://127.0.0.1:' + LIVE_PORT + '/yt-embed?id=' + encodeURIComponent(vid);
    out = { ok: true, type: 'embed', url: embed, source: 'youtube-embed' };
  }
  YT_STREAM_CACHE.set(vid, { t: Date.now(), v: out });
  if (YT_STREAM_CACHE.size > 80) { const now = Date.now(); for (const [k, v] of YT_STREAM_CACHE) { if (now - v.t > 600000) YT_STREAM_CACHE.delete(k); } }
  return out;
}

/* KatMovieHD (fmovie theme): movie pages expose a `var Servers = {...}` blob
   holding the TMDB/IMDB ids; series pages expose data-load-embed buttons with
   season/episode. Both are routed into the app's TMDB provider pool, where a
   real stream is guaranteed to surface. */
function katRoute(html, title) {
  const t = String(html || '');
  const m = t.match(/var\s+Servers\s*=\s*(\{[\s\S]{20,2400}?\});/);
  if (m) {
    try {
      const S = JSON.parse(m[1]);
      if (S && (S.id || S.imdb_id)) {
        return { ok: true, type: 'tmdb', tmdb: String(S.id || ''), imdb: String(S.imdb_id || ''), mt: 'movie', season: 1, episode: 1, title: title || '', source: 'katmoviehd' };
      }
    } catch (e) {}
  }
  const s = t.match(/data-load-embed=["'](\d+)["']/i);
  if (s) {
    const se = (t.match(/data-load-season=["'](\d+)["']/i) || [])[1] || 1;
    const ep = (t.match(/data-load-episode=["'](\d+)["']/i) || [])[1] || 1;
    return { ok: true, type: 'tmdb', tmdb: s[1], imdb: '', mt: 'tv', season: Number(se) || 1, episode: Number(ep) || 1, title: title || '', source: 'katmoviehd' };
  }
  return null;
}

/* Eporner: the page markup only exposes a dead gvideo URL. The live streams
   sit behind /xhr/video/<vid>?hash=<t>, where <t> is the page's 32-hex hash
   with each 8-char chunk re-encoded to base36 and concatenated - exactly what
   their own player JS computes.
   SESSION CONTINUITY: the watch page also hands out Set-Cookie headers, and
   the signed MP4 CDN answers anything without that exact session with a stub
   clip ("only available on Eporner"). Cookies are captured here and replayed
   on EVERY byte-range request by the local /ep twin below. */
const EP_SESS = new Map(); // vid -> { cookie, file, t }
/* /extract answers cost several upstream hops. A successful raw-stream answer
   (HLS/direct) is safe to reuse for a few minutes even when the signed URL's
   query ages: the local /ep twin re-signs Eporner, and every other answer is
   revalidated by the player's own fail -> re-extract path. */
const EXTRACT_CACHE = new Map(); // targetUrl|title -> { t, body }
const EXTRACT_TTL = 4 * 60 * 1000;
const EP_STUB_RE = /(?:static\.eporner\.com\/na\.mp4|\/na\.mp4|(?:^|[\/_.-])(?:stub|dummy|placeholder|not[_-]?available)(?:[\/_.-]|$))/i;

/* True while an Eporner session entry is fresh enough to replay. */
function epSession(vid) {
  const s = EP_SESS.get(String(vid || ''));
  return (s && Date.now() - s.t < 1800000) ? s : null;
}

/* A response that is NOT the real signed video: the static "not available"
   stub redirect, a hard denial, or a WAF/HTML page. Those must never reach the
   native player - the session is refreshed and the request replayed instead. */
function epIsStubResponse(r) {
  if (!r) return true;
  try {
    if (r.status === 403 || r.status === 410 || r.status === 451) return true;
    if (EP_STUB_RE.test(String(r.url || ''))) return true;
    const ct = String(r.headers.get('content-type') || '');
    if (ct && !/^(?:video|audio)\//i.test(ct) && !/octet-stream|mp4|mpegurl|dash/i.test(ct)) return true;
  } catch (e) { return false; }
  return false;
}

/* Fresh sign for one Eporner video: re-enters the exact /xhr/video path with a
   NEW session, so the local /ep twin always has a live cookie + signed URL. */
async function epSessionRefresh(vid) {
  try {
    /* force=true: the normal cache path would hand back the very signed URL
       that just failed, so the refresh MUST perform a fresh handshake. */
    const got = await epornerSources('https://www.eporner.com/embed/' + encodeURIComponent(String(vid || '')) + '/', '', true);
    return (got && got.file) ? got.file : '';
  } catch (e) { return ''; }
}

function epCookieMerge(prev, setCookies) {
  const jar = new Map();
  String(prev || '').split(';').forEach(function (p2) {
    const kv = p2.trim();
    if (!kv) return;
    const i = kv.indexOf('=');
    if (i > 0) jar.set(kv.slice(0, i), kv.slice(i + 1));
  });
  (setCookies || []).forEach(function (sc) {
    const first = String(sc || '').split(';')[0].trim();
    if (!first) return;
    const i = first.indexOf('=');
    if (i > 0) jar.set(first.slice(0, i), first.slice(i + 1));
  });
  return Array.from(jar.entries()).map(function (e2) { return e2[0] + '=' + e2[1]; }).join('; ');
}

async function epFetch(url, referer, cookies, ms, ajax) {
  const ctl = new AbortController();
  const tm = setTimeout(function () { ctl.abort(); }, ms || 6000);
  const h = {
    'User-Agent': UA,
    'Accept': ajax ? 'application/json, text/javascript, */*; q=0.01' : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    'Referer': referer || 'https://www.eporner.com/'
  };
  if (ajax) h['X-Requested-With'] = 'XMLHttpRequest';
  if (cookies) h['Cookie'] = cookies;
  try {
    const r = await fetch(url, { headers: h, redirect: 'follow', signal: ctl.signal });
    let sc = [];
    try {
      sc = (typeof r.headers.getSetCookie === 'function') ? r.headers.getSetCookie()
         : [r.headers.get('set-cookie')].filter(Boolean);
    } catch (e2) { sc = []; }
    const body = await r.text();
    return { ok: r.ok, status: r.status, body: body, setCookies: sc };
  } catch (e2) {
    return { ok: false, status: 0, body: '', setCookies: [] };
  } finally {
    clearTimeout(tm);
  }
}

async function epornerSources(pageUrl, html, force) {
  try {
    const vidM = pageUrl.match(/\/embed\/([A-Za-z0-9]+)/i) || pageUrl.match(/video-([A-Za-z0-9]+)/i) ||
                 String(html || '').match(/EP\.video\.player\.vid\s*=\s*'([^']+)'/);
    const vid = vidM && vidM[1];
    if (!vid) return null;
    /* The client aborts /extract at 13s. Bound all retries under that cap so a
       stalled mirror cannot eat the whole click window. */
    const epDeadline = Date.now() + 9000;
    const epBudget = function (cap) { return Math.max(1200, Math.min(cap, epDeadline - Date.now())); };

    /* 1. Session continuity: the watch page is what sets the cookies the
          signed stream CDN checks. A recent session is reused when present,
          and a still-valid signed file is returned without ANY network hop -
          replaying the same episode is instant. */
    const prev = EP_SESS.get(vid);
    if (!force && prev && prev.file && Date.now() - prev.t < 15 * 60 * 1000) {
      return {
        type: prev.type || (/\.m3u8(?:\?|#|$)/i.test(prev.file) ? 'hls' : 'direct'),
        file: prev.file, epv: vid, ref: 'https://www.eporner.com/', source: 'eporner-cache'
      };
    }
    let cookie = (prev && Date.now() - prev.t < 1800000) ? (prev.cookie || '') : '';
    let md5 = html ? ((html.match(/EP\.video\.player\.hash\s*=\s*'([0-9a-f]{32})'/i) || [])[1] || '') : '';
    if (!md5) {
      /* The card links straight to /embed/<vid>/. Fetching the watch page as
         well used to add a needless 5.5s stall before the embed was even
         tried; when the target IS the embed page only that page is fetched.
         For a watch-page target both are fetched in parallel. */
      const isEmbed = /\/embed\//i.test(String(pageUrl || ''));
      const embedP = epFetch('https://www.eporner.com/embed/' + vid + '/', 'https://www.eporner.com/', cookie, epBudget(4200));
      const watchP = isEmbed ? Promise.resolve(null)
        : epFetch('https://www.eporner.com/video-' + vid + '/', 'https://www.eporner.com/', cookie, epBudget(4200));
      const pair = await Promise.all([watchP, embedP]);
      const w = pair[0], er = pair[1];
      if (w && w.setCookies && w.setCookies.length) cookie = epCookieMerge(cookie, w.setCookies);
      if (er && er.setCookies && er.setCookies.length) cookie = epCookieMerge(cookie, er.setCookies);
      md5 = (String((er && er.body) || '').match(/EP\.video\.player\.hash\s*=\s*'([0-9a-f]{32})'/i) || [])[1] ||
            (String((w && w.body) || '').match(/EP\.video\.player\.hash\s*=\s*'([0-9a-f]{32})'/i) || [])[1] || '';
      if (!md5 && !html && w && w.ok && w.body) html = w.body;
    }

    /* 2. One more embed attempt only when the parallel fetch was squashed. */
    if (!md5 && Date.now() < epDeadline - 1000) {
      const r = await epFetch('https://www.eporner.com/embed/' + vid + '/?_=' + Date.now(), 'https://www.eporner.com/', cookie, epBudget(3800));
      if (r && r.setCookies && r.setCookies.length) cookie = epCookieMerge(cookie, r.setCookies);
      md5 = (String(r && r.body || '').match(/EP\.video\.player\.hash\s*=\s*'([0-9a-f]{32})'/i) || [])[1] || '';
    }
    if (!md5 && Date.now() < epDeadline - 2500) {
      try {
        const ar = await epFetch('https://www.eporner.com/api/v2/video/id/?id=' + encodeURIComponent(vid) + '&format=json', 'https://www.eporner.com/', cookie, epBudget(4000), true);
        if (ar && ar.setCookies && ar.setCookies.length) cookie = epCookieMerge(cookie, ar.setCookies);
        let aj = null;
        try { aj = ar && ar.ok ? JSON.parse(ar.body) : null; } catch (e2) {}
        if (aj && aj.url && Date.now() < epDeadline - 1200) {
          const pr = await epFetch(aj.url, 'https://www.eporner.com/', cookie, epBudget(4000));
          if (pr && pr.setCookies && pr.setCookies.length) cookie = epCookieMerge(cookie, pr.setCookies);
          md5 = (String(pr && pr.body || '').match(/EP\.video\.player\.hash\s*=\s*'([0-9a-f]{32})'/i) || [])[1] || '';
        }
      } catch (e2) {}
    }
    if (!md5) return null;
    if (cookie) {
      EP_SESS.set(vid, { cookie: cookie, t: Date.now() });
      if (EP_SESS.size > 120) { const now = Date.now(); for (const [k, v2] of EP_SESS) { if (now - v2.t > 1800000) EP_SESS.delete(k); } }
    }

    /* 3. The player's own XHR: base36 hash, AJAX headers, session cookie. */
    const tk = [0, 1, 2, 3].map(function (i) { return parseInt(md5.substr(i * 8, 8), 16).toString(36); }).join('');
    const xUrl = 'https://www.eporner.com/xhr/video/' + vid + '?hash=' + tk +
      '&domain=www.eporner.com&pixelRatio=1&playerWidth=0&playerHeight=0&fallback=false&embed=true' +
      '&supportedFormats=hls,dash,h265,vp9,av1,mp4&_=' + Date.now();
    let j = null;
    for (let attempt = 0; !j && attempt < 2 && Date.now() < epDeadline; attempt++) {
      const xr = await epFetch(xUrl + (attempt ? '&r=' + Date.now() : ''), 'https://www.eporner.com/', cookie, epBudget(4500), true);
      if (xr && xr.setCookies && xr.setCookies.length) { cookie = epCookieMerge(cookie, xr.setCookies); EP_SESS.set(vid, { cookie: cookie, t: Date.now() }); }
      if (xr && xr.ok) {
        try {
          const parsed = JSON.parse(xr.body);
          if (parsed && parsed.available !== false && parsed.sources) j = parsed;
        } catch (e2) {}
      }
      if (!j) await new Promise((r2) => setTimeout(r2, 250));
    }
    if (!j) return null;

    /* 4. Dummy / stub URLs are never surfaced - a stub means the CDN wants a
          session we do not have, which the /ep twin now always carries. */
    const mp4 = j.sources.mp4 || {};
    let pick = '';
    const order = ['720p HD', '720p', '480p', '360p', '1080p HD', '1080p', '240p'];
    for (let i = 0; i < order.length; i++) {
      const v = mp4[order[i]];
      if (v && v.src && !EP_STUB_RE.test(v.src)) { pick = v.src; break; }
    }
    if (!pick) { for (const k in mp4) { const v = mp4[k]; if (v && v.src && !EP_STUB_RE.test(v.src)) { pick = v.src; break; } } }
    if (pick) {
      /* The live session (cookie + its current signed file) is kept so the
         local /ep twin can replay BOTH on every byte-range request - and can
         re-sign once when the CDN decides the signature aged out. */
      EP_SESS.set(vid, { cookie: cookie, file: pick, type: 'direct', t: Date.now() });
      return { type: 'direct', file: pick, epv: vid, ref: 'https://www.eporner.com/', source: 'eporner-xhr' };
    }
    const hls = j.sources.hls || {};
    const hv = hls['auto'] || hls[Object.keys(hls)[0]];
    if (hv && hv.src && !EP_STUB_RE.test(hv.src)) {
      EP_SESS.set(vid, { cookie: cookie, file: hv.src, type: 'hls', t: Date.now() });
      return { type: 'hls', file: hv.src, ref: 'https://www.eporner.com/', source: 'eporner-xhr' };
    }
    return null;
  } catch (e) { return null; }
}

/* Dean Edwards packer unpacker - several providers hide the real stream URL
   inside an eval(function(p,a,c,k,e,d)) blob; unpack it back to plain JS. */
function unpackEval(t) {
  const m = String(t || '').match(/eval\(function\(p,a,c,k,e,d\)[\s\S]{0,120}?\}\('([\s\S]*?)',\s*(\d+),\s*(\d+),\s*'([\s\S]*?)'\.split\('\|'\)/);
  if (!m) return '';
  let p = m[1].replace(/\\'/g, "'").replace(/\\\\/g, '\\');
  const a = parseInt(m[2], 10) || 36, c = parseInt(m[3], 10) || 0, k = m[4].split('|');
  let i = c;
  while (i--) {
    if (k[i]) { try { p = p.replace(new RegExp('\\b' + i.toString(a) + '\\b', 'g'), k[i]); } catch (e) {} }
  }
  return p;
}

/* ---------------- JAV catalogue + stream resolver (123av.com) ----------------
   123av serves clean SSR catalogue pages (no challenge) and real HLS streams,
   so the whole JAV lane is resolved server-side here: catalogue rows answer in
   one bounded fetch and a video page turns into a native .m3u8 the app's own
   player can seek. */
const JAV_BASE = 'https://123av.com';
const JAV_ROWS = {
  new:        { path: '/en/new',               badge: 'JAV-NEW' },
  hot:        { path: '/en/hot',               badge: 'JAV-HOT' },
  recent:     { path: '/en/recent',            badge: 'JAV-REC' },
  today:      { path: '/en/all?sort=today',    badge: 'JAV-TRD' },
  week:       { path: '/en/all?sort=week',     badge: 'JAV-WK' },
  top:        { path: '/en/all?sort=month',    badge: 'JAV-TOP' },
  uncensored: { path: '/en/uncensored',        badge: 'JAV-UNC' },
  leaked:     { path: '/en/uncensored-leaked', badge: 'LEAK' },
  fc2:        { path: '/en/makers/fc2',        badge: 'FC2' }
};
function javText(s) {
  return String(s || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
    .replace(/&mdash;/g, '\u2014').replace(/&hellip;/g, '\u2026')
    .replace(/\s+/g, ' ').trim();
}
/* 123av cards are two anchors per video (thumbnail + title). The title anchor
   carries .card__link; the thumbnail anchor carries .card__img + .card__dur.
   Both share /en/v/<slug>, so the maps are joined by href - no fragile
   container regex. */
function javParse(html) {
  const titles = new Map();
  const tRe = /<a[^>]+class=["'][^"']*card__link[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = tRe.exec(String(html || '')))) {
    if (/^\/en\/v\//.test(m[1])) titles.set(m[1], javText(m[2]));
  }
  const out = [], seen = new Set();
  const cRe = /<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  while ((m = cRe.exec(String(html || '')))) {
    const href = m[1], inner = m[2];
    if (!/^\/en\/v\//.test(href) || seen.has(href)) continue;
    const im = inner.match(/<img[^>]+class=["'][^"']*card__img[^"']*["'][^>]*src=["']([^"']+)["']/i);
    if (!im) continue;
    const t = javText(titles.get(href) || '');
    if (!t || t.length < 2) continue;
    const dur = javText((inner.match(/<span[^>]+class=["'][^"']*card__dur[^"']*["'][^>]*>([^<]+)</i) || [])[1] || '');
    seen.add(href);
    out.push({
      t: t.slice(0, 110), poster: im[1], page: JAV_BASE + href, dur: dur, kind: 'jav',
      /* Every 123av video page is a one-part series: the universal picker
         opens first and Episode 1 waits for an explicit click - it never
         autoplays just because the payload currently lists one part. */
      isSeries: true, type: 'tv', ep: 1, parts: 1
    });
    if (out.length >= 40) break;
  }
  return out;
}
async function javFeed(rowId, q) {
  const term = String(q || '').trim();
  const row = JAV_ROWS[rowId] || JAV_ROWS.new;
  if (term) {
    const r = await grab(JAV_BASE + '/en/search?keyword=' + encodeURIComponent(term), JAV_BASE + '/', undefined, undefined, 12000);
    const items = javParse(await r.text());
    items.forEach(function (it) { it.badge = 'RES'; });
    return items;
  }
  /* SSR pages carry 12 cards; a second page doubles the row for one extra
     bounded fetch (the two run in parallel). */
  const paths = [row.path];
  if (row.path === '/en/new' || row.path === '/en/recent' || row.path.indexOf('/en/all') === 0) {
    paths.push(row.path + (row.path.indexOf('?') >= 0 ? '&page=2' : '?page=2'));
  }
  const pages = await Promise.all(paths.map(async function (p) {
    try {
      const r = await grab(JAV_BASE + p, JAV_BASE + '/', undefined, undefined, 12000);
      return javParse(await r.text());
    } catch (e) { return []; }
  }));
  const out = [], seen = new Set();
  pages.forEach(function (items) {
    (items || []).forEach(function (it) {
      if (seen.has(it.page) || out.length >= 40) return;
      seen.add(it.page);
      it.badge = row.badge;
      out.push(it);
    });
  });
  return out;
}
/* The video page embeds its episode list as x-data="player(JSON.parse('...'))".
   That payload is a JS string literal wrapping JSON, so it must be decoded
   with a real escape pass (\\u0022 -> \", \\/ -> /) before JSON.parse; the
   first episode's plyr embed URL then answers the signed HLS via /stream. */
function javJsString(src) {
  return String(src).replace(/\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g, function (mm, g) {
    if (g.charAt(0) === 'u' || g.charAt(0) === 'x') return String.fromCharCode(parseInt(g.slice(1), 16));
    if (g === 'n') return '\n';
    if (g === 'r') return '\r';
    if (g === 't') return '\t';
    return g;
  });
}
function javEmbedUrl(html) {
  const m = String(html || '').match(/player\(JSON\.parse\('([\s\S]*?)'\)/);
  if (!m) return '';
  try {
    const arr = JSON.parse(javJsString(m[1]));
    for (const e2 of (arr || [])) {
      if (e2 && e2.url && /\/e\//i.test(String(e2.url))) return String(e2.url);
    }
  } catch (e) {}
  return '';
}
/* Every playable part the video page exposes. 123av currently ships exactly
   one entry per page, but the payload is an array, so a future multi-part page
   is read correctly too. Episode 1 is ALWAYS present: the video page itself is
   the first part, even when its own player payload omits it. */
function javPageEps(html, pageUrl) {
  const out = [], seen = {};
  const m = String(html || '').match(/player\(JSON\.parse\('([\s\S]*?)'\)/);
  if (m) {
    try {
      const arr = JSON.parse(javJsString(m[1]));
      (arr || []).forEach(function (e2, i) {
        const raw = String((e2 && e2.url) || '');
        const em = raw.match(/\/e\/([a-z0-9_]+)/i);
        const n = Number(e2 && (e2.number || e2.n)) || (i + 1);
        if (!em || n < 1 || n > 999 || seen[n]) return;
        seen[n] = 1;
        const host = (function () { try { return new URL(raw, pageUrl).origin; } catch (e) { return 'https://sadie-shop.site'; } })();
        out.push({ n: n, s: 0, url: host + '/e/' + em[1], t: String((e2 && (e2.name || e2.title)) || ('Episode ' + n)).slice(0, 120), d: 0 });
      });
    } catch (e) {}
  }
  /* The page URL is the canonical Episode 1 link: its own /extract branch
     resolves the signed HLS from the same player payload. */
  if (String(html || '').length && pageUrl) {
    if (!out.some(function (x) { return x.n === 1; })) {
      out.unshift({ n: 1, s: 0, url: String(pageUrl), t: 'Episode 1', d: 0 });
    }
  }
  out.sort(function (a, b) { return (a.s - b.s) || (a.n - b.n); });
  return out.slice(0, 200);
}
async function javEmbedStream(embed) {
  const idm = String(embed || '').match(/\/e\/([a-z0-9_]+)/i);
  if (!idm) return null;
  const r = await grab('https://sadie-shop.site/stream?id=' + idm[1], embed, undefined, undefined, 12000);
  const body = await r.text();
  let j = null;
  try { j = JSON.parse(body); } catch (e) { return null; }
  const f = j && j.media && j.media.stream;
  if (!f || !/\.(?:m3u8|mp4)(?:[?#]|$)/i.test(f)) return null;
  return { type: /\.m3u8/i.test(f) ? 'hls' : 'direct', file: f, ref: 'https://sadie-shop.site/', source: '123av' };
}
async function javStream(html) {
  return javEmbedStream(javEmbedUrl(html));
}

/* TMDB id resolution used only when a page exposes no stream at all (DRM
   sources such as MX Player / Amazon miniTV). preferTv biases K-drama/Chinese
   drama pages (which are series) and prefers an EXACT title match. */
async function tmdbByTitle(rawTitle, preferTv){
  const cleanTitle = (rawTitle || '').replace(/\b(download|watch|online|hindi|dubbed|dual audio|720p|1080p|season\s*\d+|s\d+|episodes?\s*\d+.*)\b/gi, '').replace(/[-_:]/g, ' ').trim();
  if (!cleanTitle) return null;
  const want = cleanTitle.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const asks = preferTv ? ['tv', 'multi'] : ['multi'];
  for (let a = 0; a < asks.length; a++) {
    try {
      const r = await tmdbJson('https://api.themoviedb.org/3/search/' + asks[a] + '?api_key=' + TMDB_KEY + '&query=' + encodeURIComponent(cleanTitle), 9000);
      if (!r || !r.ok) continue;
      const j = JSON.parse(r.body.toString('utf8'));
      const pool = ((j && j.results) || []).filter(function (x) {
        if (!x || x.adult) return false;
        if (asks[a] === 'tv') return true;
        return x.media_type === 'tv' || x.media_type === 'movie';
      });
      const norm = function (s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); };
      const first = pool.find(function (x) { return norm(x.name || x.title) === want; }) || pool[0];
      if (!first) continue;
      return { tmdb: first.id, type: first.media_type || (asks[a] === 'tv' ? 'tv' : 'movie'), title: first.title || first.name || rawTitle,
               year: (first.release_date || first.first_air_date || '').slice(0, 4),
               poster: first.poster_path ? ('https://image.tmdb.org/t/p/w342' + first.poster_path) : '' };
    } catch (e) {}
  }
  return null;
}

/* Promise list -> first result carrying a `.file`, or null when all miss.
   Late answers are dropped; the losing resolvers finish harmlessly. */
function firstNonNull(ps) {
  return new Promise(function (resolve) {
    let done = 0;
    const total = ps.length;
    if (!total) { resolve(null); return; }
    ps.forEach(function (p) {
      Promise.resolve(p).then(function (v) {
        if (v && v.file) resolve(v);
        else if (++done === total) resolve(null);
      }, function () { if (++done === total) resolve(null); });
    });
  });
}

/* The real title of a library page: JSON-LD keywords first, then the slug. */
function kdTitleFrom(html, url, rawTitle) {
  let title = '';
  const kw = String(html || '').match(/"keywords"\s*:\s*"([^"]{3,90})"/i);
  if (kw) title = kw[1].replace(/&amp;/g, '&').trim();
  if (!title) {
    try {
      const seg = (new URL(url).pathname.replace(/\/+$/, '').split('/').pop() || '');
      const stop = /^(dubbed|hindi|urdu|in|drama|dramas|korean|chinese|taiwanese|turkish|thai|japanese|philippines|spanish|english|eng|sub|online|watch|hd|free)$/i;
      const parts = seg.split('-').filter(Boolean);
      while (parts.length && stop.test(parts[parts.length - 1])) parts.pop();
      if (parts.length >= 2) title = parts.join(' ');
    } catch (e) {}
  }
  if (!title) title = String(rawTitle || '');
  return title;
}

/* Same title on HindiDrama: search, pick the closest slug and resolve its
   watch page through the standard host race. This is the reliable native
   mirror for titles whose kdramasmaza file mirrors are dead or x265-only. */
async function hindidramaFallback(title) {
  const t = String(title || '').trim();
  if (!t || !/[a-z]{3}/i.test(t)) return null;
  try {
    const s = await grab('https://hindidrama.net/search.php?search=' + encodeURIComponent(t), 'https://hindidrama.net/', undefined, undefined, 10000);
    if (!s || !s.ok) return null;
    const sh = await s.text();
    const links = [];
    const re = /["']((?:https?:\/\/hindidrama\.net)?\/hindi-dubbed-online\/watch-[^"']+)["']/gi;
    let m;
    while ((m = re.exec(sh))) {
      const u = /^https?:/i.test(m[1]) ? m[1] : 'https://hindidrama.net' + m[1];
      if (links.indexOf(u) < 0) links.push(u);
    }
    if (!links.length) return null;
    const words = t.toLowerCase().split(/[^a-z0-9]+/).filter(function (w) { return w.length > 3; });
    const score = function (u) { const s2 = u.toLowerCase(); let n = 0; words.forEach(function (w) { if (s2.indexOf(w) >= 0) n++; }); return n; };
    links.sort(function (a, b) { return score(b) - score(a); });
    for (let i = 0; i < links.length && i < 3; i++) {
      if (!words.length || score(links[i]) === 0) break;
      const p = await grab(links[i], 'https://hindidrama.net/', undefined, undefined, 10000);
      if (!p || !p.ok) continue;
      const hd = await hdResolve(links[i], await p.text());
      if (hd && hd.file) { hd.title = t; return hd; }
    }
  } catch (e) {}
  return null;
}

/* Shared title cache around the HindiDrama chain: the staggered provider
   race asks for the SAME title from up to three candidates at once - the
   search runs once and every racer awaits the same promise. Results (and
   misses) live for five minutes. */
const HINDI_TITLE = new Map();
function hindidramaCached(title) {
  const key = String(title || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  if (!key) return Promise.resolve(null);
  const hit = HINDI_TITLE.get(key);
  if (hit) {
    if (hit.p) return hit.p;
    if (Date.now() - hit.t < 300000) return Promise.resolve(hit.v);
  }
  const p = hindidramaFallback(title).then(function (v) {
    HINDI_TITLE.set(key, { t: Date.now(), v: v || null });
    return v;
  }).catch(function () { HINDI_TITLE.delete(key); return null; });
  HINDI_TITLE.set(key, { t: Date.now(), p: p });
  if (HINDI_TITLE.size > 80) { const now = Date.now(); for (const [k2, v2] of HINDI_TITLE) { if (now - v2.t > 300000) HINDI_TITLE.delete(k2); } }
  return p;
}

/* KDramasMaza: the drama page links to its own "All Episodes" archive on
   kdramasmaza.com.pk, which lists the episode file hosts per episode
   (Dyarlinks -> real StreamTape MP4, HubCloud -> file mirrors...). That chain
   races the same title on HindiDrama - whichever yields a live native stream
   first wins. Only when both miss does the TMDB provider race answer (never
   the raw site page). */
async function kdRoute(html, url, rawTitle) {
  const t0 = Date.now();
  const left = function () { return 11000 - (Date.now() - t0); };
  const title = kdTitleFrom(html, url, rawTitle);
  const jobs = [];
  /* A) kdramasmaza's own file mirrors. */
  jobs.push((async function () {
    try {
      const t = String(html || '');
      let arch = (t.match(/https?:\/\/kdramasmaza\.com\.pk\/archives\/\d+/i) || [])[0] || '';
      if (!arch) { const m = t.match(/["'](https?:\/\/[^"']*\/archives\/\d+[^"']*)["']/i); if (m) arch = m[1]; }
      if (!arch) return null;
      const ar = await grab(arch, url, undefined, undefined, Math.max(6000, Math.min(12000, left())));
      if (!ar || !ar.ok) return null;
      const ah = await ar.text();
      const found = [];
      const re = /https?:\/\/[^"'\s<>]*?(dyarlinks\.[a-z]+\/file\/[A-Za-z0-9]+|hubcloud\.[a-z.]+\/drive\/[A-Za-z0-9]+|gdflix\.[a-z]+\/file\/[A-Za-z0-9]+|new1\.drivehub\.dad\/file\/[0-9]+)/gi;
      let m;
      while ((m = re.exec(ah))) {
        /* The regex captures host+path; rebuild an absolute URL. */
        const full = 'https://' + m[1];
        if (found.indexOf(full) < 0) found.push(full);
      }
      const rank = function (u) { return /dyarlinks\./i.test(u) ? 0 : (/hubcloud\./i.test(u) ? 1 : (/drivehub\./i.test(u) ? 2 : 3)); };
      found.sort(function (a, b) { return rank(a) - rank(b); });
      const seen = {};
      for (let i = 0; i < found.length && i < 6; i++) {
        if (left() < 8000) break;
        const u = found[i];
        let host = '';
        try { host = new URL(u).hostname; } catch (e) {}
        if (seen[host]) continue;
        seen[host] = 1;
        const media = await streamHostResolve(u);
        if (media && media.file) { media.title = rawTitle || ''; return media; }
      }
    } catch (e) {}
    return null;
  })());
  /* B) The same title on HindiDrama. */
  jobs.push(hindidramaFallback(title));
  const first = await firstNonNull(jobs);
  if (first) return Object.assign({ ok: true }, first);
  /* C) Last resort: TMDB provider race (still never the raw site page). */
  if (!title || !/[a-z]{3}/i.test(title)) return null;
  const t2 = await tmdbByTitle(title, true);
  if (!t2) return null;
  return { ok: true, type: 'tmdb', tmdb: String(t2.tmdb), imdb: '', mt: t2.type === 'movie' ? 'movie' : 'tv',
           season: 1, episode: 1, title: t2.title || rawTitle || '', source: 'kdramasmaza' };
}

/* HindiDrama (K-Drama tab): watch pages carry an episode strip whose
   data-src points at the site's own /embed/tvshow_srv server-switcher page.
   That switcher is NEVER mounted (it paints a Change-Server button). We read
   its server table and resolve a real stream instead: Streamtape's decoy-token
   page -> 302 tapecontent.mp4, or the vidhide/morencius eval-packed HLS.
   Both resolve HERE, so the app only ever receives mp4/m3u8. */
function hdServers(embedHtml) {
  const out = [], seen = {};
  const re = /case\s*(\d+)\s*:\s*(?:src|url)\s*=\s*["']([^"']+)["']/gi;
  let m;
  while ((m = re.exec(embedHtml))) {
    const u = m[2].replace(/&amp;/g, '&').trim();
    if (!u || seen[u]) continue;
    seen[u] = 1;
    out.push({ id: Number(m[1]) || 0, url: u });
  }
  if (!out.length) {
    const rx = /https?:\/\/[^"'\s<>]*\/(?:e|embed|v)\/[A-Za-z0-9_-]+/g;
    while ((m = rx.exec(embedHtml))) {
      if (seen[m[0]]) continue;
      seen[m[0]] = 1;
      out.push({ id: 0, url: m[0] });
    }
  }
  return out;
}

/* Streamtape hides decoy tokens; only one of them answers with the 302 to the
   tapecontent CDN. Try each until a Location appears. NOTE: the page answers a
   FOREIGN referer (hindidrama etc.) with a connection reset - only the site's
   own origin works, so that is what we send. */
async function hdStreamtape(stpUrl) {
  const deadline = Date.now() + 9000;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const ms = Math.max(3500, Math.min(6000, deadline - Date.now()));
      const r = await grab(stpUrl, 'https://streamtape.com/', undefined, undefined, ms);
      if (r && r.ok) {
        const html = await r.text();
        const id = (html.match(/get_video\?id=([A-Za-z0-9]+)/) || [])[1];
        const expires = (html.match(/[?&]expires=(\d+)/) || [])[1] || '';
        const ip = (html.match(/[?&]ip=([A-Za-z0-9]+)/) || [])[1] || '';
        const toks = Array.from(new Set((html.match(/token=([A-Za-z0-9]{8,30})/g) || []).map((s) => s.slice(6))));
        if (id && toks.length) {
          /* Only one decoy token answers; it is usually the last one. Probe
             all four in parallel instead of walking a shrinking budget. */
          const locs = await Promise.all(toks.map(async (tk) => {
            try {
              const q = 'https://streamtape.com/get_video?id=' + id + '&expires=' + expires + '&ip=' + ip + '&token=' + tk;
              const g = await fetch(q, {
                headers: { 'User-Agent': UA, Referer: 'https://streamtape.com/' },
                redirect: 'manual', signal: AbortSignal.timeout(10000)
              });
              return g.headers.get('location') || '';
            } catch (e) { return ''; }
          }));
          const loc = locs.find((x) => x && /tapecontent|streamtape/i.test(x));
          if (loc) {
            const fixed = loc.replace(/^\/\//, 'https://');
            try {
              const pr = await fetch(fixed, {
                headers: { 'User-Agent': UA, Referer: 'https://streamtape.com/', Range: 'bytes=0-63' },
                redirect: 'follow', signal: AbortSignal.timeout(6000)
              });
              const pct = String(pr.headers.get('content-type') || '');
              try { if (pr.body) pr.body.cancel(); } catch (e) {}
              if (pr.status >= 200 && pr.status < 400 && !/json|html|text/i.test(pct)) return fixed;
            } catch (e) {}
          }
        }
      }
    } catch (e) {}
    if (Date.now() > deadline - 8000) break;
  }
  return '';
}

/* morencius = vidhide: the player config is eval-packed; unpacking it yields
   the signed HLS playlist. The CDN regularly serves a playlist URL that is
   already dead (or stalls), so the URL is PROBED before it may win a race -
   a broken Vidhide answer must never shadow a working StreamTape/Vidara. */
async function hdVidhide(embedUrl) {
  const ref = 'https://morencius.com/';
  try {
    const r = await grab(embedUrl, ref, undefined, undefined, 10000);
    if (!r || !r.ok) return '';
    const un = unpackEval(await r.text());
    const m = (un || '').match(/https?:\/\/[^"'\s<>\\]+?\.m3u8[^"'\s<>\\]*/i);
    if (!m) return '';
    const file = m[0].replace(/&amp;/g, '&');
    try {
      const p = await fetch(file, { headers: { 'User-Agent': UA, 'Referer': ref, 'Accept': '*/*' }, signal: AbortSignal.timeout(8000) });
      if (!p.ok) return '';
      const body = await p.text();
      if (!/#EXTM3U/i.test(body)) return '';
    } catch (e) { return ''; }
    return file;
  } catch (e) {}
  return '';
}

/* Any other file host: most use the same packed player template, so scan the
   page (after unpacking) for a real HLS/MP4 URL before giving up. One fast
   retry absorbs a transient CDN hiccup; the referer follows the actual embed
   page instead of being hardwired to hindidrama. */
async function hdGeneric(embedUrl, referer) {
  const ref = referer || 'https://hindidrama.net/';
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await grab(embedUrl, ref, undefined, undefined, 10000);
      if (!r || !r.ok) return null;
      const raw = await r.text();
      const src = unpackEval(raw) || raw;
      const m3 = src.match(/https?:\/\/[^"'\s<>\\]+?\.m3u8[^"'\s<>\\]*/i);
      if (m3) return { type: 'hls', file: m3[0].replace(/&amp;/g, '&') };
      const mp = src.match(/https?:\/\/[^"'\s<>\\]+?\.(?:mp4|webm)[^"'\s<>\\]*/i);
      if (mp) return { type: 'direct', file: mp[0].replace(/&amp;/g, '&') };
      if (r.ok) break;
    } catch (e) {}
  }
  return null;
}

/* Vidara player: the embed page holds only a filecode; the real HLS playlist
   comes from its own /api/stream endpoint (POST filecode+device+codecs). */
async function vidaraStream(embedUrl) {
  const m = String(embedUrl || '').match(/vidara\.[a-z]+\/e\/([A-Za-z0-9]+)/i);
  if (!m) return null;
  try {
    const r = await fetch('https://vidara.to/api/stream', {
      method: 'POST',
      headers: {
        'User-Agent': UA, 'Referer': embedUrl, 'Origin': 'https://vidara.to',
        'Content-Type': 'application/json', 'Accept': 'application/json'
      },
      body: JSON.stringify({ filecode: m[1], device: 'web', codecs: ['av1', 'h265'] }),
      signal: AbortSignal.timeout(10000)
    });
    if (!r.ok) return null;
    const j = await r.json();
    if (j && j.streaming_url) {
      /* The API carries the title's real subtitle set: keep it so the player
         can offer captions instead of pretending the stream has none. The
         set is ordered Hindi -> English -> original, matching the app-wide
         track priority, so the first CC press always lands on Hindi. */
      const sRank = function (lang) {
        const s = String(lang || '');
        if (/(^|[^a-z])(hi|hin|hindi)([^a-z]|$)/i.test(s)) return 0;
        if (/(^|[^a-z])(en|eng|english)([^a-z]|$)/i.test(s)) return 1;
        return 2;
      };
      const subs = (Array.isArray(j.subtitles) ? j.subtitles : [])
        .filter(function (s) { return s && s.file_path && s.status !== 0; })
        .map(function (s) { return { lang: String(s.language || 'Subtitle'), url: String(s.file_path).replace(/\\\//g, '/') }; })
        .sort(function (a, b) { return sRank(a.lang) - sRank(b.lang); });
      return { type: 'hls', file: String(j.streaming_url).replace(/\\\//g, '/'), ref: 'https://vidara.to/', source: 'vidara-api', subs: subs.length ? subs : null };
    }
  } catch (e) {}
  return null;
}

/* Dyarlinks pages: the file page carries a /play/<id> button whose player
   config is a plain `var S = [{name,type,src}]` array - StreamTape embed or a
   direct video URL (PixelDrain). Both resolve natively here. */
function parseSourcesArray(html) {
  const m = String(html || '').match(/\[\s*\{\s*"name"[\s\S]{2,6000}?\}\s*\]/);
  if (!m) return [];
  try { const a = JSON.parse(m[0]); return Array.isArray(a) ? a : []; } catch (e) { return []; }
}

async function dyarlinksResolve(fileUrl) {
  try {
    const r = await grab(fileUrl, 'https://dyarlinks.net/', undefined, undefined, 10000);
    if (!r || !r.ok) return null;
    const html = await r.text();
    let play = (html.match(/data-go=["']([^"']+)["']/i) || [])[1] || '';
    if (!play) { const m = html.match(/https?:\/\/dyarlinks\.[a-z]+\/play\/[A-Za-z0-9_-]+/i); if (m) play = m[0]; }
    if (!play) return null;
    if (play.charAt(0) === '/') play = 'https://dyarlinks.net' + play;
    const r2 = await grab(play, fileUrl, undefined, undefined, 10000);
    if (!r2 || !r2.ok) return null;
    const ph = await r2.text();
    const list = parseSourcesArray(ph);
    const stp = list.find(function (x) { return x && x.type === 'embed' && /streamtape/i.test(x.src || ''); });
    if (stp) {
      const f = await hdStreamtape(absUrl(stp.src, play));
      if (f) return { type: 'direct', file: f, ref: 'https://streamtape.com/', source: 'dyarlinks-streamtape' };
    }
    const vid = list.find(function (x) { return x && x.type === 'video' && x.src; });
    if (vid) {
      const u = absUrl(vid.src, play);
      if (u) return { type: 'direct', file: u, ref: 'https://dyarlinks.net/', source: 'dyarlinks-video' };
    }
    const em = list.find(function (x) { return x && x.type === 'embed' && x.src; });
    if (em) {
      const g = await hdGeneric(absUrl(em.src, play), play);
      if (g) return Object.assign({}, g, { ref: 'https://dyarlinks.net/', source: 'dyarlinks-host' });
    }
    const src = unpackEval(ph) || ph;
    const m3 = src.match(/https?:\/\/[^"'\s<>\\]+?\.(?:m3u8|mp4|webm)[^"'\s<>\\]*/i);
    if (m3) return { type: /\.m3u8/i.test(m3[0]) ? 'hls' : 'direct', file: m3[0].replace(/&amp;/g, '&'), ref: 'https://dyarlinks.net/', source: 'dyarlinks-page' };
  } catch (e) {}
  return null;
}

/* HubCloud drive pages: the generated download page (hubcloud.php with a
   token) exposes PixelDrain / FSL file URLs directly. */
async function hubcloudResolve(driveUrl) {
  try {
    const r = await grab(driveUrl, 'https://hubcloud.ist/', undefined, undefined, 10000);
    if (!r || !r.ok) return null;
    const html = await r.text();
    const m = html.match(/https?:\/\/[^"'\s<>]+hubcloud\.php\?[^"'\s<>"']+/i);
    if (!m) return null;
    const r2 = await grab(m[0].replace(/&amp;/g, '&'), driveUrl, undefined, undefined, 10000);
    if (!r2 || !r2.ok) return null;
    const h2 = await r2.text();
    const px = h2.match(/https?:\/\/pixeldrain\.[a-z]{2,5}\/u\/([A-Za-z0-9]+)/i);
    if (px) return { type: 'direct', file: 'https://pixeldrain.com/api/file/' + px[1], ref: 'https://pixeldrain.com/', source: 'hubcloud-pixeldrain' };
    const dl = h2.match(/https?:\/\/[^"'\s<>]+?\.(?:mp4|webm|mkv)(?:\?[^"'\s<>]*)?/i);
    if (dl) return { type: 'direct', file: dl[0].replace(/&amp;/g, '&'), ref: 'https://hubcloud.ist/', source: 'hubcloud-file' };
  } catch (e) {}
  return null;
}

/* File-host dispatcher shared by every custom-library path. */
function streamHostResolve(u) {
  if (/dyarlinks\./i.test(u)) return dyarlinksResolve(u);
  if (/hubcloud\./i.test(u)) return hubcloudResolve(u);
  if (/vidara\.[a-z]+\/e\//i.test(u)) return vidaraStream(u);
  if (/streamtape\./i.test(u)) return hdStreamtape(u).then(function (f) { return f ? { type: 'direct', file: f, ref: 'https://streamtape.com/', source: 'streamtape' } : null; });
  return Promise.resolve(null);
}

/* Episode strip of a HindiDrama watch page: every "-eNN" sibling link is a
   playable next episode. The landing page itself plays the first episode, so
   "next" is the first episode strictly after the current one. */
function hdNextEpisode(watchUrl, html) {
  try {
    if (!html) return '';
    const cur = String(watchUrl).match(/watch-([a-z0-9]+(?:-[a-z0-9]+)*?)(?:-s(\d+))?(?:-e(\d+))?\/?$/i);
    if (!cur) return '';
    const re = new RegExp('watch-' + cur[1] + (cur[2] ? '-s' + cur[2] : '') + '-e(\\d+)', 'gi');
    const eps = [];
    let m; while ((m = re.exec(html))) eps.push(Number(m[1]));
    if (!eps.length) return '';
    eps.sort(function (a, b) { return a - b; });
    const curEp = cur[3] ? Number(cur[3]) : eps[0];
    const nxt = eps.find(function (n) { return n > curEp; });
    if (!nxt) return '';
    const pad = String(nxt).length >= 2 ? String(nxt) : '0' + nxt;
    return 'https://hindidrama.net/hindi-dubbed-online/watch-' + cur[1] + (cur[2] ? '-s' + cur[2] : '') + '-e' + pad;
  } catch (e) { return ''; }
}

async function hdResolve(watchUrl, pageHtml) {
  const t0 = Date.now();
  const left = () => 30000 - (Date.now() - t0);
  let embed = '';
  let pageHTML = pageHtml || '';
  if (/\/embed\/tvshow_srv/i.test(watchUrl)) embed = watchUrl;
  else {
    let html = pageHTML;
    if (!html) {
      try {
        const r = await grab(watchUrl, undefined, undefined, undefined, 10000);
        if (r && r.ok) { html = await r.text(); pageHTML = html; }
      } catch (e) {}
    }
    const m = html.match(/data-src=["']([^"']*\/embed\/tvshow_srv[^"']*)["']/i) ||
              html.match(/<iframe[^>]+src=["']([^"']*\/embed\/tvshow_srv[^"']*)["']/i);
    if (m) embed = m[1].replace(/&amp;/g, '&');
  }
  if (!embed) return null;
  if (/^\/\//.test(embed)) embed = 'https:' + embed;
  else if (!/^https?:/i.test(embed)) { try { embed = new URL(embed, 'https://hindidrama.net').href; } catch (e) { return null; } }
  let servers = [];
  try {
    const r2 = await grab(embed, 'https://hindidrama.net/', undefined, undefined, Math.max(6000, Math.min(12000, left())));
    if (r2 && r2.ok) servers = hdServers(await r2.text());
  } catch (e) {}
  if (!servers.length) return null;
  const pick = (re) => servers.find((s) => re.test(s.url));
  const withNext = function (o) { if (o && o.ok) { const n = hdNextEpisode(watchUrl, pageHTML); if (n) o.next = n; } return o; };

  /* Every host resolves in parallel and the FIRST live stream wins: a slow or
     dead host can never hold the others back, and the click stays well inside
     the client's /extract cap. Streamtape is still preferred when it answers
     quickly (progressive MP4); Vidara's API is the fast common winner. */
  const stp = pick(/streamtape\./i);
  const vh = pick(/morencius|vidhide/i);
  const vr = pick(/vidara\.[a-z]+\/e\//i);
  const cands = [];
  if (stp) cands.push(hdStreamtape(stp.url).then(function (f) { return f ? { type: 'direct', file: f, ref: 'https://streamtape.com/', source: 'hindidrama-streamtape' } : null; }).catch(function () { return null; }));
  if (vh) cands.push(hdVidhide(vh.url).then(function (f) { return f ? { type: 'hls', file: f, ref: 'https://morencius.com/', source: 'hindidrama-vidhide' } : null; }).catch(function () { return null; }));
  if (vr) cands.push(vidaraStream(vr.url).then(function (m) { return m && m.file ? Object.assign({}, m, { source: 'hindidrama-vidara' }) : null; }).catch(function () { return null; }));
  const first = await firstNonNull(cands);
  if (first) return withNext(Object.assign({ ok: true }, first));
  /* luluvido / lulustream and friends: same eval-packed player template. */
  const lulu = pick(/lulu(?:vido|stream)/i);
  if (lulu) {
    const g = await hdGeneric(lulu.url, embed);
    if (g) return withNext({ ok: true, type: g.type, file: g.file, source: 'hindidrama-host' });
  }
  /* Every remaining server: known file hosts resolve through their own API
     first, then one bounded packed-player scan. NO third-party player page is
     ever mounted as a fallback - a miss fails cleanly instead. */
  for (const s of servers) {
    if (left() < 8000) break;
    if (/streamtape|morencius|vidhide|lulu(?:vido|stream)|vidara\.[a-z]+\/e\//i.test(s.url)) continue;
    const hn = await streamHostResolve(s.url);
    if (hn && hn.file) return withNext(Object.assign({ ok: true }, hn, { source: 'hindidrama-' + (hn.source || 'host') }));
    const g = await hdGeneric(s.url, embed);
    if (g) return withNext({ ok: true, type: g.type, file: g.file, source: 'hindidrama-host' });
  }
  return null;
}

/* ---------------------------------------------------------------------------
   SERIES EPISODE DATA - one payload feeds the player's Season/Episode
   selectors and its Prev Ep / Next Ep buttons for EVERY episodic source.
   --------------------------------------------------------------------------- */

/* Normalize every known episode/season token inside a URL path+query:
   '-s1-e5', 's01e05', '1x05', '_ep2', 'episode-3', 'part-2', '?ep=4' all
   collapse to a placeholder, so links that differ ONLY in the episode number
   are provably siblings of the SAME series (page 2 of a list, links to other
   shows, or anything else, can never be mistaken for an episode). */
function epNormPath(p) {
  return String(p || '').toLowerCase().replace(/\/+$/, '')
    .replace(/(^|[^a-z0-9])s(?:eason)?[._-]?(\d{1,2})[._-]?e(?:p(?:isode)?)?[._-]?(\d{1,4})(?=$|[^a-z0-9])/g, '$1s$2e#')
    .replace(/(^|[^a-z0-9])(\d{1,2})[._-]?x[._-]?(\d{1,4})(?=$|[^a-z0-9])/g, '$1s$2e#')
    .replace(/(^|[^a-z0-9])(episodes?|eps?|e|parts?|pts?|vol(?:ume)?s?|chapters?|chaps?)[._-]?(\d{1,4})(?=$|[^a-z0-9])/g, '$1$2#')
    .replace(/([?&](?:episode|ep|e|part|pt|vol|volume|chapter|chap)=)\d{1,4}/g, '$1#')
    /* Cosmetic query noise that rides ALONG with the episode token
       ('?ep=3&x=1', '?ep=3#t=30') never forks an episode into a stranger:
       the placeholder compares equal to the bare '-ep' form of its siblings. */
    .replace(/#(?:&[\s\S]*|#[\s\S]*)?$/g, '#');
}

/* The episode (and season) number carried by a URL path+query, or null. */
function epNumOf(p) {
  const t = String(p || '').toLowerCase();
  let m = t.match(/(?:^|[^a-z0-9])s(?:eason)?[._-]?(\d{1,2})[._-]?e(?:p(?:isode)?)?[._-]?(\d{1,4})(?=$|[^a-z0-9])/);
  if (m) return { s: Number(m[1]) || 0, n: Number(m[2]) || 0 };
  m = t.match(/(?:^|[^a-z0-9])(\d{1,2})[._-]?x[._-]?(\d{1,4})(?=$|[^a-z0-9])/);
  if (m) return { s: Number(m[1]) || 0, n: Number(m[2]) || 0 };
  m = t.match(/(?:^|[^a-z0-9])(?:episodes?|eps?|e|parts?|pts?|vol(?:ume)?s?|chapters?|chaps?)[._-]?(\d{1,4})(?=$|[^a-z0-9]|$)/);
  if (m) return { s: 0, n: Number(m[1]) || 0 };
  m = t.match(/[?&](?:episode|ep|e|part|pt|vol|volume|chapter|chap)=(\d{1,4})(?:&|#|$)/);
  if (m) return { s: 0, n: Number(m[1]) || 0 };
  return null;
}

/* The show a URL belongs to: its normalized shape with every episode
   placeholder (and trailing separators) removed. Two episodes of the SAME
   series share one stem; another show or a list page never does. */
function epStem(norm) {
  return String(norm || '').split('#').join('').replace(/[-_./]+$/, '');
}

/* Two page URLs that only differ in scheme/noise are the same page. */
function normPageKey(u) {
  try {
    const x = new URL(u);
    return (x.hostname.replace(/^www\./i, '') + x.pathname).replace(/\/+$/, '').toLowerCase();
  } catch (e) { return ''; }
}

/* Full sibling-episode ladder of a fetched page, sorted by season then
   episode. TWO page shapes are recognized, covering every provider the app
   ships (web series, standard series, anime, K-drama, hentai, adult web
   series, AI drama...):
     A) the current URL IS an episode page -> every same-host link with the
        same normalized episode shape (path or '?ep=' query) is a sibling;
     B) the current URL IS a series landing page -> same-host episode links
        whose normalized shape extends the landing path by one short token
        (the show's own episode list) form the ladder.
   Anything else (page 2 of a list, links to other shows, category links) is
   never mistaken for an episode. */
const EP_MAX = 2000;
function findEpisodeLinks(html, pageUrl) {
  const out = [], seen = {}, baseSeen = {};
  let curHost = '', curPath = '', curQuery = '';
  try {
    const cu = new URL(pageUrl);
    curHost = cu.hostname.replace(/^www\./i, '');
    curPath = cu.pathname;
    curQuery = cu.search || '';
  } catch (e) { return out; }
  const curFull = curPath + curQuery;
  const curNorm = epNormPath(curFull);
  const curNum = epNumOf(curFull);
  const curIsEp = curNorm.indexOf('#') >= 0 || !!curNum;
  const curStem = epStem(curNorm);
  const identity = function (num) { return String(num.s) + '|' + String(num.n); };
  const add = function (url, num) {
    const key = identity(num);
    if (seen[key]) return;
    seen[key] = 1;
    out.push({ n: num.n, s: num.s, url: String(url).replace(/#.*$/, ''), t: '' });
  };
  const re = /<a\s+[^>]*href=["']([^"']+)["'][^>]*>/gi;
  let m;
  while ((m = re.exec(String(html)))) {
    const href = String(m[1] || '').replace(/&amp;/g, '&').trim();
    if (!href || href.charAt(0) === '#' || /^(?:javascript|mailto|tel|data):/i.test(href)) continue;
    const a = absUrl(href, pageUrl);
    if (!a) continue;
    let h2 = '', p2 = '', q2 = '';
    try {
      const tu = new URL(a);
      h2 = tu.hostname.replace(/^www\./i, '');
      p2 = tu.pathname;
      q2 = tu.search || '';
    } catch (e) { continue; }
    if (h2 !== curHost) continue;
    const full2 = p2 + q2;
    const num = epNumOf(full2);
    const norm2 = epNormPath(full2);
    if (!num || num.n < 1 || num.n > 9999 || norm2.indexOf('#') < 0) {
      /* Tokenless link: on an EPISODE page the show's landing page IS Episode 1
         ("/video/123/" beside "/video/123/ep-5/", or "/show/" beside
         "/show/?ep=5"). The rendered grids omit that link from the numbered
         siblings, which is exactly how Episode 1 used to disappear. Collect the
         closest parent and add it after the scan when no Episode 1 exists. */
      if (curIsEp && curStem) {
        const stem2 = epStem(norm2);
        if (!stem2) continue;
        const boundary = curStem.charAt(stem2.length);
        const isParent = curStem.indexOf(stem2) === 0 &&
          (boundary === '' || boundary === '/' || boundary === '-' || boundary === '_' || boundary === '.' || boundary === '?') &&
          (curStem.length - stem2.length) <= 48;
        const clean = String(a).replace(/#.*$/, '');
        if (isParent && clean !== String(pageUrl).replace(/#.*$/, '')) {
          const k2 = clean.toLowerCase().replace(/\/+$/, '');
          if (!baseSeen[k2] || baseSeen[k2].stem < stem2.length) baseSeen[k2] = { url: a, stem: stem2.length };
        }
      }
      continue;
    }
    let ok = false;
    if (curIsEp) {
      ok = (norm2 === curNorm);
    } else if (curStem) {
      const stem2 = epStem(norm2);
      ok = (stem2 === curStem) ||
           (curStem.length >= 4 && stem2.indexOf(curStem) === 0 && (stem2.length - curStem.length) <= 48);
    }
    if (!ok) continue;
    /* Dedupe on the episode IDENTITY (season + number), not the raw href: the
       same episode linked twice with cosmetic query strings enters once. */
    add(a, num);
    if (out.length >= EP_MAX) break;
  }
  /* The current page belongs in its own ladder even when it does not link to
     itself (many watch pages omit the self link) - without it the selector
     would open on the wrong episode. */
  if (curIsEp && curNum && curNum.n >= 1) add(pageUrl, curNum);
  /* A non-tokenised series LANDING page that already links a numbered ladder
     is Episode 1: the grids commonly list '/<show>-2/', '/<show>-3/' ... but
     omit the show root itself. Without this the selector started at Episode 2
     and Episode 1 could not be reached. */
  if (!curIsEp && curStem && out.length && !out.some(function (x) { return x.n === 1; })) {
    add(pageUrl, { s: 0, n: 1 });
  }
  /* Episode 1 is never optional: a ladder that lacks it while the page links
     its show root gets the root as Episode 1 (the landing page plays it). */
  if (curIsEp && !out.some(function (x) { return x.n === 1; })) {
    const cands = Object.keys(baseSeen).map(function (k) { return baseSeen[k]; })
      .sort(function (a, b) { return b.stem - a.stem; });
    if (cands.length) add(cands[0].url, { s: 0, n: 1 });
  }
  out.sort(function (x, y) { return (x.s - y.s) || (x.n - y.n); });
  return out.slice(0, EP_MAX);
}

/* ---------------------------------------------------------------------------
   MULTI-PART pages (the Desi web-series providers the Web Series tab shows).
   Their cards are badged with the part count ("8 Videos" / "2 Videos") and the
   page itself holds the parts in one of FOUR provable shapes:
     A) sibling episode links  - the URL carries an episode token; the SAME
        rule findEpisodeLinks() applies (it runs first and keeps its numbers);
     B) titled part links      - no token in the URL, but the LINK TEXT names a
        numbered part ("Episode 3", "Part 2", "Video 8") and the target lives
        inside the page's own series folder;
     C) numbered folder parts  - '/show/1', '/show/2', ... with bare-number link
        text, consecutive from 1 inside ONE folder (a parts grid can do that,
        pagination cannot);
     D) direct media parts     - the page itself holds several media files.
        Accepted only when every URL is numbered or the page declares the count,
        so a player + trailer pair never becomes a playlist.
   Only same-host, non-junk links qualify, and only when at least TWO parts
   exist: a normal single-video page never grows a fake playlist.
   --------------------------------------------------------------------------- */
const PART_QUERY_NOISE_RE = /[?&](?:paged?|page|p|start|offset|sort|order|filter|tab|view)=/i;
const PART_LINK_JUNK_RE = /(facebook|twitter|instagram|telegram|whatsapp|pinterest|reddit|linkedin|youtube\.com\/(?:channel|user)|wp-login|wp-admin|\/feed|\/page\/\d+|\/paged?\/|\/tag\/|\/author\/|\/comment|\.(?:css|js|json|png|jpg|jpeg|gif|svg|webp|ico)(?:[?#]|$))/i;
const PART_TEXT_RE = /(?:^|[^0-9a-z])(?:episodes?|eps?|parts?|pts?|videos?|vids?|vol(?:ume)?s?|chapters?|chaps?)[._\- ]?(\d{1,4})(?=[^0-9]|$)/i;
const PART_TEXT_TAIL_RE = /^\s*(\d{1,4})\s*(?:videos?|vids?|episodes?|eps?|parts?|pts?)\s*$/i;
const PARTS_BADGE_RE = /(?:^|[^0-9a-z])(\d{1,3})\s*(?:videos?|vids?|episodes?|eps|parts?|pts)(?=[^0-9a-z]|$)/i;

/* "8 Videos" / "2 Episodes" / "5 Parts" printed on a page IS a part count. */
function partsCountOf(txt) {
  const m = String(txt || '').match(PARTS_BADGE_RE);
  if (!m) return 0;
  const n = Number(m[1]) || 0;
  return (n >= 2 && n <= 500) ? n : 0;
}
/* The part number carried by a LINK TEXT - only ever applied to links that
   provably live inside the page's own series folder, so prose or a card badge
   can never invent an episode. */
function partNumOfText(txt) {
  const s = String(txt || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s || s.length > 160) return null;
  let m = s.match(/(?:^|[^0-9a-z])s(?:eason)?[._\- ]?(\d{1,2})[._\- ]?e(?:p(?:isode)?)?[._\- ]?(\d{1,4})(?=$|[^0-9])/i);
  if (m) return { s: Number(m[1]) || 0, n: Number(m[2]) || 0 };
  m = s.match(PART_TEXT_RE) || s.match(PART_TEXT_TAIL_RE);
  if (m) return { s: 0, n: Number(m[1]) || 0 };
  return null;
}
/* The folder a URL lives in, with a trailing part number stripped. */
function folderBase(p) {
  return String(p || '').replace(/\/+$/, '').replace(/[._\-]?\d{1,4}$/, '').replace(/[-_./]+$/, '').toLowerCase();
}
/* The LAST path segment (the slug) of a URL path. The Desi web-series providers
   keep the series INDEX under /series/<slug>/ while every part lives one level
   down at /<slug>/?ep=N - the slug is what ties the two together. */
function leafOf(p) {
  const segs = String(p || '').toLowerCase().split(/[?#]/)[0].split('/').filter(Boolean);
  return segs.length ? segs[segs.length - 1] : '';
}

function findPartLinks(html, pageUrl) {
  const anchors = [], folder = [], medias = [], slugLinks = [], out = [];
  const seenA = {}, seenF = {}, seenM = {};
  let curHost = '', curPath = '', curQuery = '';
  try {
    const cu = new URL(pageUrl);
    curHost = cu.hostname.replace(/^www\./i, '');
    curPath = cu.pathname;
    curQuery = cu.search || '';
  } catch (e) { return out; }
  const src = String(html || '').replace(/\\\//g, '/').replace(/\\u002F/gi, '/');
  const curFull = curPath + curQuery;
  const curNorm = epNormPath(curFull);
  const curNum = epNumOf(curFull);
  const curIsEp = curNorm.indexOf('#') >= 0 || !!curNum;
  const curStem = epStem(curNorm);
  const curLeaf = leafOf(curPath);
  const curBase = folderBase(curPath);
  const curPathKey = curPath.replace(/\/+$/, '').toLowerCase();
  const keyOf = function (u) { return String(u || '').replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase(); };
  /* Does this link provably belong to the SAME show as the page?
     1) the classic rule: the normalized shapes agree, or the link extends the
        page's own stem by one short token, or
     2) the slug rule: '/series/aadhi-gharwali/' indexes the parts of
        '/aadhi-gharwali/?ep=N' - same show, different folder.
     A number is still REQUIRED before either rule runs, so prose, cards and
     related-show links can never invent a part. */
  const sibling = function (norm2, path2) {
    const stem2 = epStem(norm2);
    if (stem2 === curStem) return true;
    if (curStem.length >= 4 && stem2.indexOf(curStem) === 0 && (stem2.length - curStem.length) <= 48) return true;
    const leaf2 = leafOf(path2);
    if (!curLeaf || curLeaf.length < 3 || !leaf2) return false;
    return leaf2 === curLeaf || leaf2.indexOf(curLeaf + '-') === 0 ||
           leaf2.indexOf(curLeaf + '_') === 0 || leaf2.indexOf(curLeaf + '.') === 0;
  };
  /* Parts are identified by their NUMBER (the same rule findEpisodeLinks
     uses): the raw href repeats on these pages (thumbnail link + title link),
     while a path-only key would collapse the query-token ladder
     ('?ep=2' vs '?ep=3') into a single entry. */
  const add = function (seen2, list, url, num, title, direct) {
    const u = String(url).replace(/#.*$/, '');
    if (!u) return;
    const n0 = Number(num && num.n) || 0, s0 = Number(num && num.s) || 0;
    let t0 = String(title || '').trim();
    /* A thumbnail anchor wraps the whole card, so its "text" is the RUN TIME
       ("21:37") - never a title. The title link (h2) is what names the part. */
    if (/^\d{1,3}:\d{2}(?::\d{2})?$/.test(t0)) t0 = '';
    const k = n0 ? (s0 + '|' + n0) : ('u|' + keyOf(u));
    const ex = seen2[k];
    if (ex) {
      const named = function (x) { return /(?:episode|ep|part|pt|video|vid|vol(?:ume)?)\s*\d{1,4}/i.test(String(x || '')); };
      if (t0 && (!ex.t || (!named(ex.t) && named(t0)))) ex.t = t0.slice(0, 120);
      if (direct && !ex.d) ex.d = 1;
      return;
    }
    const obj = { n: n0, s: s0, url: u, t: t0.slice(0, 120), d: direct ? 1 : 0 };
    seen2[k] = obj;
    list.push(obj);
  };
  const re = /<a\s+([^>]*)>([\s\S]{0,600}?)<\/a>/gi;
  let m;
  while ((m = re.exec(src))) {
    const attrs = m[1], inner = m[2];
    const hm = attrs.match(/href\s*=\s*["']([^"']+)["']/i);
    if (!hm) continue;
    const href = String(hm[1]).replace(/&amp;/g, '&').replace(/&#0*38;/gi, '&').trim();
    if (!href || href.charAt(0) === '#' || /^(?:javascript|mailto|tel|data):/i.test(href)) continue;
    const a = absUrl(href, pageUrl);
    if (!a || PART_LINK_JUNK_RE.test(a) || AD_RE.test(a)) continue;
    let h2 = '', p2 = '', q2 = '';
    try {
      const tu = new URL(a);
      h2 = tu.hostname.replace(/^www\./i, '');
      p2 = tu.pathname;
      q2 = tu.search || '';
    } catch (e) { continue; }
    if (h2 !== curHost) continue;
    const title = String(inner).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
    const full2 = p2 + q2;
    const num = epNumOf(full2);
    const norm2 = epNormPath(full2);
    if (num && norm2.indexOf('#') >= 0) {
      /* (A) token sibling: the findEpisodeLinks rule, carrying a title. */
      if (norm2 === curNorm || sibling(norm2, p2)) add(seenA, anchors, a, num, title, 0);
      continue;
    }
    if (PART_QUERY_NOISE_RE.test(q2)) continue;
    /* (B) titled part link: the number comes from the LINK TEXT, so the target
       must provably belong to this page's own series (shape or slug rule). */
    const tnum = partNumOfText(title);
    if (tnum && tnum.n >= 1 && sibling(norm2, p2)) { add(seenA, anchors, a, tnum, title, 0); continue; }
    /* (E) the show's own page: same slug, no number token anywhere. On the
       series INDEX ('/series/<slug>/') that link IS the first part - the one
       the site's own first card points at ('/<slug>/' plays episode 1). It is
       recorded, not counted: the ladder adopts it only when nothing numbered
       as part 1 exists. */
    if (!curIsEp && curLeaf.length >= 3 && leafOf(p2) === curLeaf && p2.replace(/\/+$/, '').toLowerCase() !== curPathKey) {
      slugLinks.push({ url: a, t: title });
      continue;
    }
    /* (C) bare-number part inside the page's own folder. */
    const bare = title.match(/^\s*(\d{1,3})\s*$/);
    if (bare && curBase && curBase.length >= 3 && folderBase(p2) === curBase && p2.replace(/\/+$/, '').toLowerCase() !== curPathKey) {
      add(seenF, folder, a, { s: 0, n: Number(bare[1]) || 0 }, title, 0);
    }
  }
  /* (D) the page's own media files (all parts on ONE page). */
  const pool = [];
  const pushMedia = function (u) {
    const a = absUrl(u, pageUrl);
    if (!a || !MEDIA_EXT_RE.test(a) || AD_RE.test(a) || EP_STUB_RE.test(a)) return;
    if (pool.indexOf(a) < 0) pool.push(a);
  };
  const tagRe = /<(?:video|source|audio)[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi;
  while ((m = tagRe.exec(src))) pushMedia(m[1]);
  const jsonRe = /["'](?:file|src|source|url|contentUrl|hls|playlist|videoUrl|video_url|video_alt_url\d*|stream|stream_url|mp4|m3u8|sd|hd)["']\s*:\s*["']([^"']{6,700})["']/gi;
  while ((m = jsonRe.exec(src))) pushMedia(m[1]);
  const dataRe = /data-(?:src|file|video|video-src|stream|hls|mp4|url)\s*=\s*["']([^"']+)["']/gi;
  while ((m = dataRe.exec(src))) pushMedia(m[1]);
  const bare2 = /https?:\/\/[^"'\s<>\\]+?\.(?:mp4|webm|m4v|m3u8)(?:\/)?(?:\?[^"'\s<>\\]*)?/gi;
  while ((m = bare2.exec(src))) pushMedia(m[0]);
  const uniqM = [], mseen = {};
  pool.forEach(function (u) {
    const k = keyOf(u);
    if (!k || mseen[k]) return;
    mseen[k] = 1;
    const mn = epNumOf(u) || partNumOfText(u);
    uniqM.push({ url: u, n: Number(mn && mn.n) || 0, s: Number(mn && mn.s) || 0 });
  });
  const pageCount = partsCountOf(src.slice(0, 4000)) ||
                    partsCountOf((src.match(/<h1[^>]*>([\s\S]{0,200}?)<\/h1>/i) || [])[1] || '') ||
                    partsCountOf((src.match(/<title[^>]*>([\s\S]{0,200}?)<\/title>/i) || [])[1] || '');
  const numbered = uniqM.length > 1 && uniqM.every(function (x) { return x.n >= 1; });
  if (uniqM.length > 1 && (numbered || pageCount >= 2)) {
    uniqM.forEach(function (x, i) {
      add(seenM, medias, x.url, { s: x.s || 0, n: x.n || (i + 1) }, 'Part ' + (x.n || (i + 1)), 1);
    });
  }
  const finish = function (list) {
    const s2 = list.slice(0, EP_MAX);
    s2.sort(function (x, y) { return (x.s - y.s) || (x.n - y.n); });
    s2.forEach(function (x, i) { if (!x.n) x.n = i + 1; });
    return s2;
  };
  if (anchors.length) {
    /* The show's own '/<slug>/' link IS episode 1 on these series indexes:
       adopt it even when the page lists a single numbered part (a "2 Videos"
       series has exactly one '?ep=2' link) - that still yields the full
       two-part ladder instead of nothing. */
    if (slugLinks.length && !anchors.some(function (x) { return x.n === 1; })) {
      slugLinks.forEach(function (s3) { add(seenA, anchors, s3.url, { s: 0, n: 1 }, s3.t, 0); });
    }
    if (anchors.length > 1) {
      if (curIsEp && curNum && curNum.n >= 1) add(seenA, anchors, pageUrl, curNum, '', 0);
      else if (!anchors.some(function (x) { return x.n === 1; }) && !curNum) {
        /* No numbered part 1 and no '/<slug>/' link: the page itself is 1. */
        add(seenA, anchors, pageUrl, { s: 0, n: 1 }, '', 0);
      }
      return finish(anchors);
    }
  }
  if (folder.length > 1) {
    /* Consecutive from 1, no gaps: that is a parts grid, not pagination. */
    const nums = folder.map(function (x) { return x.n; }).sort(function (x, y) { return x - y; });
    const consecutive = nums.every(function (v, i) { return v === i + 1; });
    if (consecutive) {
      if (curIsEp && curNum && curNum.n >= 1 && folderBase(curPath) === curBase) add(seenF, folder, pageUrl, curNum, '', 0);
      return finish(folder);
    }
  }
  if (medias.length > 1) return finish(medias);
  return out;
}

/* The page's ladder from EVERY evidence source: the token ladder
   (findEpisodeLinks) plus the titled/numbered/media parts (findPartLinks).
   Entries that both shapes know enter ONCE, with the missing fields (title,
   part number, direct flag) filled in from the other source. */
function mergeLadders(primary, secondary) {
  const out = [], seen = {};
  const add = function (x) {
    if (!x || !x.url) return;
    /* Identity carries the part NUMBER: query-token ladders ('?ep=2' vs
       '?ep=3') share a path key, so a path-only key would merge them. */
    const k = (normPageKey(x.url) || String(x.url)) + '|' + (Number(x.n) || 0) + '|' + (Number(x.s) || 0);
    const ex = seen[k];
    if (ex) {
      if (!ex.t && x.t) ex.t = x.t;
      if (!ex.n && x.n) { ex.n = x.n; if (!ex.s) ex.s = x.s || 0; }
      if (x.d && !ex.d) ex.d = x.d;
      return;
    }
    seen[k] = x;
    out.push(x);
  };
  (primary || []).forEach(add);
  (secondary || []).forEach(add);
  out.sort(function (x, y) { return ((x.s || 0) - (y.s || 0)) || ((x.n || 0) - (y.n || 0)); });
  return out.slice(0, EP_MAX);
}

/* Full season/episode map for a TMDB show: /eps?tmdb=<id>. Every season and
   every episode in ONE payload - no per-episode round trips while browsing. */
const EPS_CACHE = new Map();
const EPS_SEASON_CACHE = new Map();
const EPS_INFLIGHT = new Map();
const AI_EPS_CACHE = new Map();
const JAV_EPS_CACHE = new Map();
function pruneEpsCacheMap(map, ttl) {
  if (map.size <= 160) return;
  const now = Date.now();
  for (const [k2, v2] of map) {
    if (now - v2.t > ttl) map.delete(k2);
  }
  while (map.size > 160) {
    const oldest = map.keys().next().value;
    if (!oldest) break;
    map.delete(oldest);
  }
}
async function tmdbEpisodes(id, seasonOpt) {
  const key = String(id || '').trim();
  if (!key) return null;
  const se = (seasonOpt !== '' && seasonOpt != null && isFinite(Number(seasonOpt))) ? Number(seasonOpt) : null;
  const fullHit = EPS_CACHE.get(key);
  if (fullHit && Date.now() - fullHit.t < 900000) return fullHit.v;
  if (se != null) {
    const sKey = 'tmdb:' + key + ':s' + se;
    const sHit = EPS_SEASON_CACHE.get(sKey);
    if (sHit && Date.now() - sHit.t < 900000) return sHit.v;
    if (EPS_INFLIGHT.has(sKey)) return EPS_INFLIGHT.get(sKey);
    const work = (async function () {
      try {
        const sv = await tmdbClient.fetchSeasonEpisodes(key, se, TMDB_KEY, { timeoutMs: 8500 });
        if (sv && sv.ok) {
          EPS_SEASON_CACHE.set(sKey, { t: Date.now(), v: sv });
          pruneEpsCacheMap(EPS_SEASON_CACHE, 900000);
          return sv;
        }
      } catch (e) {}
      return null;
    })().finally(function () { EPS_INFLIGHT.delete(sKey); });
    EPS_INFLIGHT.set(sKey, work);
    const fast = await work;
    if (fast && fast.ok) return fast;
  }
  const allKey = 'tmdb:' + key + ':all';
  if (EPS_INFLIGHT.has(allKey)) return EPS_INFLIGHT.get(allKey);
  const fullWork = (async function () {
    const v = await tmdbClient.fetchAllEpisodes(key, TMDB_KEY, {
      timeoutMs: 6500,
      prioritySeason: se
    });
    if (v && Array.isArray(v.seasons) && v.seasons.some(function (s) { return s.eps && s.eps.length; })) {
      EPS_CACHE.set(key, { t: Date.now(), v: v });
      v.seasons.forEach(function (sn) {
        if (sn && Array.isArray(sn.eps) && sn.eps.length) {
          EPS_SEASON_CACHE.set('tmdb:' + key + ':s' + sn.n, {
            t: Date.now(),
            v: { ok: true, id: key, name: v.name || '', seasons: [sn], totalEpisodes: v.totalEpisodes || sn.eps.length }
          });
        }
      });
      pruneEpsCacheMap(EPS_CACHE, 900000);
      pruneEpsCacheMap(EPS_SEASON_CACHE, 900000);
    }
    return v;
  })().finally(function () { EPS_INFLIGHT.delete(allKey); });
  EPS_INFLIGHT.set(allKey, fullWork);
  return fullWork;
}

/* Rule34 backend feed with a STRICT server-side dedupe: every post is keyed
   by its id (fallback: normalized media URL) inside a Set - the same post can
   never be returned twice, no matter how the upstream feed repeats it. */
function normMediaUrl(u) {
  return String(u || '').trim().toLowerCase().replace(/[?#].*$/, '').replace(/\/+$/, '');
}
async function r34Feed(tags) {
  const srcs = [
    { u: 'https://xbooru.com/index.php?page=dapi&s=post&q=index&json=1&limit=40&tags=', page: 'https://xbooru.com/index.php?page=post&s=view&id=' },
    { u: 'https://api.rule34.xxx/index.php?page=dapi&s=post&q=index&json=1&limit=40&tags=', page: 'https://rule34.xxx/index.php?page=post&s=view&id=' }
  ];
  const wanted = String(tags || 'animated').trim() || 'animated';
  const attempts = [wanted];
  if (wanted !== 'mp4') attempts.push('mp4');
  /* Both upstream feeds are requested CONCURRENTLY. The previous sequential
     source loop waited out a slow/down first host before even trying the
     second one, which made the 18+ vault feel stuck. Promise.all keeps the
     same strict dedupe while cutting the worst-case wait in half. */
  const readSource = async function (src, si) {
    for (let a = 0; a < attempts.length; a++) {
      try {
        const r = await grab(src.u + encodeURIComponent(attempts[a]), undefined, undefined, undefined, 12000);
        if (!r || !r.ok) continue;
        const txt = await r.text();
        if (!txt || txt.trim().charAt(0) === '<') continue;   /* captcha / challenge page */
        let j = null;
        try { j = JSON.parse(txt); } catch (e) { continue; }
        const list = Array.isArray(j) ? j : ((j && j.post) || []);
        const seen = new Set(), out = [];
        for (let i = 0; i < list.length && out.length < 40; i++) {
          const p = list[i] || {};
          const f = String(p.file_url || p.file_url_hd || '');
          if (!/\.(mp4|webm)(\?|#|$)/i.test(f)) continue;
          const ukey = 'u:' + normMediaUrl(f);
          const key = p.id ? ('id:' + String(p.id)) : ukey;
          if (seen.has(key) || seen.has(ukey)) continue;
          seen.add(key); seen.add(ukey);
          let pre = p.preview_url || p.sample_url || '';
          if (pre && /sample\.(mp4|webm)/i.test(pre)) pre = p.preview_url || '';
          out.push({
            id: String(p.id || ''), file: f,
            preview: /\.(jpe?g|png|gif|webp)(\?|#|$)/i.test(pre) ? pre : '',
            page: src.page + (p.id || '')
          });
        }
        if (out.length) return { ok: true, source: si ? 'rule34.xxx' : 'xbooru', posts: out };
      } catch (e) {}
    }
    return null;
  };
  const results = await Promise.all(srcs.map(function (src, si) { return readSource(src, si); }));
  for (let i = 0; i < results.length; i++) {
    if (results[i] && results[i].posts && results[i].posts.length) return results[i];
  }
  return { ok: false, posts: [] };
}

function sendJSON(res, code, obj) {
  try {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(obj));
  } catch (e) {}
}
function hdr(res){
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
}
/* Cloudflare clearance cookies for scraper hosts - pushed from the app's
   real browser session so Node grabs are not served a challenge. */
const COOKJAR = new Map();
function cookFor(host) {
  for (const k of COOKJAR.keys()) { if (host === k || host.endsWith('.' + k)) return COOKJAR.get(k); }
  return '';
}

/* Moviebox's signed media CDN answers Cloudflare WARP egress with 427
   Forbidden, while the same URL plays from the host connection. Keep the
   catalogue/API behind the Shield but fetch only this media host directly.
   Chromium gets the same exception through the session proxy bypass list in
   main.js, so the direct <video> path and the /raw fallback agree.

   MangaDex's API also refuses WARP egress with "Bot challenge not passed"
   while the same request succeeds from the host connection. Its catalogue,
   feed and cover hosts therefore ride the direct agent too. */
const MEDIA_DIRECT_RE = /(^|\.)(?:hakunaymatata\.com|aoneroom\.com|flixcdn\.cyou|fcxmb\.com|goldenkite\.top|mintblade\.top|vidprime\.top|vidfast\.pro|vidfast\.vc|vidlink\.pro|videasy\.net|videasy\.to|vidsrc\.pm|vidsrc\.to|vidsrc\.mov|vidsrc\.cc|vixsrc\.to|embedwave\.cc|vidcore\.org|archive\.org|googlevideo\.com|boldmaal\.com|huangguo\.chat|huangguodrama\.ai|1hanime\.com)$/i;
const API_DIRECT_RE = /(^|\.)mangadex\.org$/i;
let directAgent = null;
function isMediaDirect(url) {
  try {
    const h = new URL(url).hostname;
    return MEDIA_DIRECT_RE.test(h) || API_DIRECT_RE.test(h);
  } catch (e) { return false; }
}
function directFetch(url, init) {
  try {
    const undici = require('undici');
    directAgent = directAgent || new undici.Agent({ connect: { timeout: 20000 } });
    return undici.fetch(url, Object.assign({}, init, { dispatcher: directAgent }));
  } catch (e) {
    return fetch(url, init);
  }
}

/* A dropped TLS socket must never escape as an unhandled rejection. undici
   reports those as `TypeError: terminated`, `UND_ERR_SOCKET`, `ECONNRESET`
   and friends. Classify them once so every fetch layer can retry quietly. */
function isTransientNetError(e) {
  var code = String((e && e.code) || '');
  var msg = String((e && e.message) || e || '');
  return /terminated|UND_ERR|ECONNRESET|ECONNABORTED|EPIPE|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ENOTFOUND|socket hang up|other side closed|aborted|TLS|SSL|network|fetch failed/i
    .test(code + ' ' + msg);
}
function netSleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
/* Generic fetch wrapper: bounded retries on a reset socket. The caller's own
   AbortSignal wins, so an intentional renderer cancel is never retried. */
async function robustFetch(url, init, retries) {
  var max = retries == null ? 2 : retries;
  var last = null;
  for (var i = 0; i <= max; i++) {
    try {
      return await fetch(url, init);
    } catch (e) {
      last = e;
      var sig = init && init.signal;
      if (sig && sig.aborted) throw e;
      if (i >= max || !isTransientNetError(e)) throw e;
      await netSleep(250 + i * 500);
    }
  }
  throw last;
}
/* Stream a fetch body to an HTTP response without ever letting a socket
   reset become an uncaught `error` event on either side. A browser that
   closes a media seek halfway is completely normal. */
function pipeBody(r, res) {
  if (!r || !r.body) { try { res.end(); } catch (e) {} return; }
  var src = null;
  try { src = Readable.fromWeb(r.body); } catch (e) { try { res.end(); } catch (e2) {} return; }
  var dead = false;
  var kill = function () {
    if (dead) return;
    dead = true;
    try { src.destroy(); } catch (e) {}
    try { if (r.body && r.body.cancel) r.body.cancel().catch(function () {}); } catch (e) {}
  };
  res.on('close', kill);
  res.on('error', kill);
  src.on('error', function (e) {
    try { if (global.__superboxLog) global.__superboxLog('WARN', 'stream closed: ' + String((e && e.message) || e).slice(0, 180)); } catch (e2) {}
    try { res.destroy(); } catch (e2) {}
  });
  try { src.pipe(res); } catch (e) { kill(); try { res.end(); } catch (e2) {} }
}

const PROXY_HDR_MAP = new Map();
let PROXY_HDR_SEQ = 0;
function registerProxyHeaders(hdrs) {
  if (!hdrs || typeof hdrs !== 'object') return '';
  const bag = {};
  if (hdrs.referer || hdrs.Referer) bag.referer = String(hdrs.referer || hdrs.Referer);
  if (hdrs.origin || hdrs.Origin) bag.origin = String(hdrs.origin || hdrs.Origin);
  if (hdrs.cookie || hdrs.Cookie) bag.cookie = String(hdrs.cookie || hdrs.Cookie);
  if (hdrs.userAgent || hdrs['user-agent'] || hdrs['User-Agent']) {
    bag.userAgent = String(hdrs.userAgent || hdrs['user-agent'] || hdrs['User-Agent']);
  }
  if (!Object.keys(bag).length) return '';
  const keyStr = JSON.stringify(bag);
  const now = Date.now();
  for (const [id, ent] of PROXY_HDR_MAP) {
    if (now - ent.t > 1800000) PROXY_HDR_MAP.delete(id);
    else if (ent.key === keyStr) { ent.t = now; return id; }
  }
  while (PROXY_HDR_MAP.size >= 400) {
    PROXY_HDR_MAP.delete(PROXY_HDR_MAP.keys().next().value);
  }
  const hid = 'h' + (++PROXY_HDR_SEQ).toString(36) + '_' + now.toString(36);
  PROXY_HDR_MAP.set(hid, Object.assign({ key: keyStr, t: now }, bag));
  return hid;
}
function getProxyHeaders(hid) {
  if (!hid) return null;
  const ent = PROXY_HDR_MAP.get(String(hid));
  if (!ent) return null;
  if (Date.now() - ent.t > 1800000) { PROXY_HDR_MAP.delete(String(hid)); return null; }
  return ent;
}

async function grab(url, referer, range, ua, ms, externalSignal, extraOrigin, extraCookie){
  const budget = ms || 12000;
  /* MangaDex's API turns a browser UA away with a bot-challenge redirect
     ("if this isn't a browser, don't send a browser UA"), which left the
     Reading room empty. Its API wants an honest client identifier; every
     other upstream keeps the browser string it expects. */
  let grabHost = '';
  try { grabHost = new URL(url).hostname.toLowerCase(); } catch (e) {}
  const h = {
    'User-Agent': grabHost === 'api.mangadex.org' ? 'SuperBox/1.3 (+https://github.com/mohdziauddin2006-cloud/superbox)' : (ua || UA),
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    'Cache-Control': 'no-cache'
  };
  try {
    const o = new URL(url).origin;
    h.Referer = referer || (o + '/');
    if (extraOrigin) h.Origin = String(extraOrigin);
    /* Do not synthesize Origin on plain GETs unless caller passed an explicit CORS Origin. */
    const ck = extraCookie ? String(extraCookie) : cookFor(new URL(url).hostname);
    if (ck) h['Cookie'] = ck;
  } catch (e) {}
  if (range) h.Range = range;

  /* Every attempt gets a FRESH AbortController. Reusing an already-aborted
     signal was what made the old retry silently fail. Two retries are
     attempted for socket resets only; a real timeout or caller cancel is
     reported immediately. */
  let r = null;
  const doFetch = isMediaDirect(url) ? directFetch : fetch;
  try { if (global.__superboxLog) global.__superboxLog('GRAB', (doFetch === directFetch ? 'direct ' : 'proxy ') + String(url).slice(0, 120)); } catch (e) {}
  async function open() {
    let lastErr = null;
    for (let attempt = 0; attempt <= 2; attempt++) {
      const ctl = new AbortController();
      const timer = setTimeout(function () { try { ctl.abort(); } catch (e) {} }, budget);
      /* On final retry, if primary Shield fetch failed or timed out, bypass cleanly to directFetch. */
      const fn = (attempt === 2 && doFetch !== directFetch) ? directFetch : doFetch;
      try {
        const sig = externalSignal ? AbortSignal.any([ctl.signal, externalSignal]) : ctl.signal;
        const resp = await fn(url, { headers: h, redirect: 'follow', signal: sig });
        clearTimeout(timer);
        if (fn !== directFetch && (resp.status === 502 || resp.status === 504)) {
          try { if (resp.body) resp.body.cancel(); } catch (e) {}
          const dResp = await directFetch(url, { headers: h, redirect: 'follow', signal: sig });
          try { if (global.__superboxLog) global.__superboxLog('GRAB', 'direct-fb ' + dResp.status + ' ' + String(url).slice(0, 100)); } catch (e) {}
          return dResp;
        }
        try { if (global.__superboxLog) global.__superboxLog('GRAB', 'ok ' + resp.status + ' ' + String(url).slice(0, 100)); } catch (e) {}
        return resp;
      } catch (e) {
        clearTimeout(timer);
        lastErr = e;
        try { if (global.__superboxLog) global.__superboxLog('GRAB', 'err ' + String((e && e.message) || e).slice(0, 140) + ' ' + String(url).slice(0, 100)); } catch (e2) {}
        if (externalSignal && externalSignal.aborted) throw e;
        if (attempt >= 2 || (!isTransientNetError(e) && doFetch === directFetch)) throw e;
        try { if (global.__superboxLog) global.__superboxLog('WARN', 'fetch retry ' + (attempt + 1) + '/2: ' + String((e && e.message) || e).slice(0, 140)); } catch (e2) {}
        await netSleep(250 + attempt * 400);
      }
    }
    throw lastErr || new Error('network error');
  }
  r = await open();

  /* A server can answer the headers and then stall the body forever. Keep
     every buffered read inside its own hard budget: on timeout the stream is
     cancelled so the fetch cannot pin the process, and the caller sees a
     clean rejection instead of an infinite "Loading..." row. A reset during
     the body is retried from scratch (up to twice), which is what makes the
     `terminated` class of failures invisible to the user. */
  const budget2 = Math.max(4000, budget);
  /* Keep the response's OWN reader methods: overriding r.text/r.json below
     would otherwise make the wrapper call itself and recurse until the stack
     dies ("Maximum call stack size exceeded"). */
  let rawRead = null;
  function bindRaw() {
    rawRead = {
      text: r.text.bind(r),
      arrayBuffer: r.arrayBuffer.bind(r),
      json: r.json.bind(r)
    };
  }
  bindRaw();
  function readOnce(kind) {
    return new Promise(function (resolve, reject) {
      let done = false;
      const bt = setTimeout(function () {
        if (done) return;
        done = true;
        try { r.body.cancel(); } catch (e) {}
        reject(new Error('body timeout'));
      }, budget2);
      rawRead[kind]().then(function (v) {
        if (done) return;
        done = true; clearTimeout(bt); resolve(v);
      }, function (e) {
        if (done) return;
        done = true; clearTimeout(bt); reject(e);
      });
    });
  }
  function wrappedRead(kind) {
    return async function () {
      let tries = 0;
      for (;;) {
        try { return await readOnce(kind); }
        catch (e) {
          if (tries >= 2 || !isTransientNetError(e)) throw e;
          tries++;
          try { if (r.body) await r.body.cancel(); } catch (e2) {}
          try { if (global.__superboxLog) global.__superboxLog('WARN', 'body retry ' + tries + '/2: ' + String((e && e.message) || e).slice(0, 140)); } catch (e2) {}
          r = await open();
          bindRaw();
        }
      }
    };
  }
  if (r.body) {
    r.text = wrappedRead('text');
    r.arrayBuffer = wrappedRead('arrayBuffer');
    r.json = wrappedRead('json');
    /* A streaming consumer may cancel the body; that rejection is expected. */
    try { if (r.body && r.body.cancel && !r.body.__sbQuiet) { r.body.__sbQuiet = 1; } } catch (e) {}
  }
  return r;
}

/* Provider media CDNs throttle a single connection hard (roughly 60-120 KB/s on
   a normal line) and its MP4 index (`moov`) can be 8-9 MB. Chromium asks for
   `bytes=0-`, so a one-connection proxy would need 1.5 minutes before the
   first frame. The helpers below split one logical range into independent
   sub-ranges, download them concurrently, then hand the bytes back in order.
   The player sees a normal 206; the index simply arrives 5-8x sooner. */
const MEDIA_STREAM_WINDOW = 12 * 1024 * 1024;
const MEDIA_SIZE_CACHE = new Map();
function rangeTotalFromCR(cr) {
  const m = /\/(\d+)\s*$/.exec(String(cr || ''));
  return m ? Number(m[1]) : 0;
}
async function probeMediaSize(url, ref, ua) {
  const key = (function () { try { return new URL(url).pathname; } catch (e) { return url; } })();
  if (MEDIA_SIZE_CACHE.has(key)) return MEDIA_SIZE_CACHE.get(key);
  let total = 0;
  try {
    const r = await grab(url, ref, 'bytes=0-1', ua, 15000);
    total = rangeTotalFromCR(r.headers.get('content-range'));
    try { if (r.body) await r.body.cancel(); } catch (e) {}
  } catch (e) {}
  if (total > 0) MEDIA_SIZE_CACHE.set(key, total);
  return total;
}
async function mediaRangeBuffer(url, ref, start, end, ua) {
  for (let i = 0; i < 3; i++) {
    let r = null;
    try { r = await grab(url, ref, 'bytes=' + start + '-' + end, ua, 60000); } catch (e) { r = null; }
    if (r && r.status === 206 && r.body) {
      try {
        const b = Buffer.from(await r.arrayBuffer());
        if (b.length) return b;
      } catch (e) {}
    }
    try { if (r && r.body) await r.body.cancel(); } catch (e) {}
  }
  return null;
}
/* Chromium re-asks for overlapping ranges while it parses the incoming index.
   Without sharing, each ask would start another 8-connection window, compete
   with the first one and hit the CDN's throttle. One in-flight window per
   12 MB bucket is kept here; every overlapping request reads the same slices. */
const MEDIA_WINDOWS = new Map();
function mediaWindowKey(url, start) {
  let p = url;
  try { const x = new URL(url); p = x.host + x.pathname; } catch (e) {}
  return p + '|' + Math.floor(start / MEDIA_STREAM_WINDOW);
}
function mediaWindowGet(url, ref, start, total, ua) {
  const key = mediaWindowKey(url, start);
  const have = MEDIA_WINDOWS.get(key);
  if (have) return have;
  const bstart = Math.floor(start / MEDIA_STREAM_WINDOW) * MEDIA_STREAM_WINDOW;
  const bend = Math.min(total - 1, bstart + MEDIA_STREAM_WINDOW - 1);
  const len = bend - bstart + 1;
  const parts = [];
  if (len <= 384 * 1024) {
    parts.push([bstart, bend]);
  } else {
    /* A small first slice lets Chromium see the container header immediately;
       the remaining slices are big enough to amortize per-request overhead. */
    const first = Math.min(512 * 1024, len);
    parts.push([bstart, bstart + first - 1]);
    let pos = bstart + first;
    const rest = 8;
    const per = Math.ceil((bend - pos + 1) / rest);
    while (pos <= bend) { parts.push([pos, Math.min(bend, pos + per - 1)]); pos += per; }
  }
  const win = {
    start: bstart, end: bend, total, t: Date.now(),
    parts: parts.map(function (p) {
      const part = { start: p[0], end: p[1], buf: null };
      part.promise = mediaRangeBuffer(url, ref, part.start, part.end, ua).then(function (b) {
        part.buf = b; return b;
      });
      return part;
    })
  };
  MEDIA_WINDOWS.set(key, win);
  for (const [k, v] of MEDIA_WINDOWS) {
    if (Date.now() - v.t > 120000) MEDIA_WINDOWS.delete(k);
  }
  while (MEDIA_WINDOWS.size > 5) MEDIA_WINDOWS.delete(MEDIA_WINDOWS.keys().next().value);
  return win;
}
async function mediaStreamWindow(res, url, ref, start, reqEnd, total, ua) {
  const win = mediaWindowGet(url, ref, start, total, ua);
  const end = Math.min((reqEnd == null ? win.end : reqEnd), win.end);
  if (end < start) return false;
  /* Await the first slice that covers the request before committing headers:
     a total CDN refusal can still fall back to the single-stream proxy. */
  const first = win.parts.find(function (p) { return p.end >= start && p.start <= end; });
  if (!first) return false;
  const fb = await first.promise;
  if (!fb) return false;
  res.writeHead(206, {
    'Content-Type': 'video/mp4',
    'Accept-Ranges': 'bytes',
    'Content-Range': 'bytes ' + start + '-' + end + '/' + total,
    'Content-Length': String(end - start + 1),
    'Cache-Control': 'public, max-age=3600',
    'Content-Disposition': 'inline'
  });
  try {
    if (res.destroyed) return true;
    for (let i = 0; i < win.parts.length; i++) {
      const p = win.parts[i];
      if (p.end < start || p.start > end) continue;
      const b = (p === first) ? fb : await p.promise;
      if (!b) { try { res.destroy(); } catch (e) {} return true; }
      const a = Math.max(start, p.start) - p.start;
      const z = Math.min(end, p.end) - p.start + 1;
      if (a >= b.length) continue;
      const slice = (a === 0 && z >= b.length) ? b : b.subarray(a, Math.min(z, b.length));
      if (!res.write(slice)) await new Promise(function (r2) { res.once('drain', r2); });
      if (res.destroyed) return true;
    }
    res.end();
  } catch (e) { try { res.destroy(); } catch (e2) {} }
  return true;
}

/* Direct-CDN window: the Moviebox media host throttles each socket to roughly
   100 KB/s, so a single range is useless for startup. Fetch the requested
   window as a small header slice plus parallel siblings, then replay in order.
   Unlike the generic window cache this is per-request and never reused: signed
   URLs expire, and a failed set of slices must not wedge the next attempt. */
const DIRECT_WINDOW = 6 * 1024 * 1024;
const DIRECT_FIRST = 256 * 1024;
const DIRECT_PARTS = 8;
async function directRangeBuffer(url, ref, start, end, ua, signal) {
  const want = end - start + 1;
  for (let i = 0; i < 3; i++) {
    if (signal && signal.aborted) return null;
    let r = null;
    try { r = await grab(url, ref, 'bytes=' + start + '-' + end, ua, 30000, signal); } catch (e) { r = null; }
    if (r && r.status === 206 && r.body) {
      try {
        const b = Buffer.from(await r.arrayBuffer());
        if (b.length === want) return b;
      } catch (e) {}
    }
    try { if (r && r.body) await r.body.cancel(); } catch (e) {}
  }
  return null;
}
async function mediaDirectWindow(res, url, ref, start, total, ua, cap, wantEnd) {
  const maxWin = Math.min(cap || DIRECT_WINDOW, DIRECT_WINDOW);
  const bstart = Math.max(0, start);
  const capEnd = bstart + maxWin - 1;
  const bend = Math.min(total - 1, wantEnd != null ? Math.min(wantEnd, capEnd) : capEnd);
  const len = bend - bstart + 1;
  if (len <= 0) return false;
  const parts = [];
  if (len <= 512 * 1024) {
    parts.push([bstart, bend]);
  } else {
    const first = Math.min(DIRECT_FIRST, len);
    parts.push([bstart, bstart + first - 1]);
    let pos = bstart + first;
    const per = Math.ceil((bend - pos + 1) / DIRECT_PARTS);
    while (pos <= bend) { parts.push([pos, Math.min(bend, pos + per - 1)]); pos += per; }
  }
  const ac = new AbortController();
  let closed = false;
  const onClose = function () { closed = true; try { ac.abort(); } catch (e) {} };
  res.once('close', onClose);
  const jobs = parts.map(function (p) {
    const job = { start: p[0], end: p[1], buf: null };
    job.promise = directRangeBuffer(url, ref, p[0], p[1], ua, ac.signal).then(function (b) {
      job.buf = b; return b;
    });
    return job;
  });
  const firstBuf = await jobs[0].promise;
  if (!firstBuf || closed || res.destroyed) {
    try { ac.abort(); } catch (e) {}
    res.removeListener('close', onClose);
    return false;
  }
  res.writeHead(206, {
    'Content-Type': 'video/mp4',
    'Accept-Ranges': 'bytes',
    'Content-Range': 'bytes ' + bstart + '-' + bend + '/' + total,
    'Content-Length': String(len),
    'Cache-Control': 'public, max-age=3600',
    'Content-Disposition': 'inline'
  });
  let ok = true;
  try {
    for (let i = 0; i < jobs.length; i++) {
      if (closed || res.destroyed) { ok = false; break; }
      const job = jobs[i];
      const b = i === 0 ? firstBuf : await job.promise;
      if (!b || !b.length) { ok = false; break; }
      const off = Math.max(bstart, job.start) - job.start;
      const slice = off === 0 ? b : b.subarray(off);
      if (!res.write(slice)) await new Promise(function (r2) { res.once('drain', r2); });
    }
    if (ok) res.end();
    else { try { res.destroy(); } catch (e) {} }
  } catch (e) { try { res.destroy(); } catch (e2) {} }
  if (!ok) { try { ac.abort(); } catch (e) {} }
  res.removeListener('close', onClose);
  return true;
}

/* api.themoviedb.org is a repeat DNS-hijack victim: some ISP resolvers hand
   back a blackhole address while public DNS answers the real CloudFront set.
   Node's fetch does not consistently honour a patched dns.lookup (the Electron
   main process keeps its own connector), so TMDB requests resolve explicitly
   through public DNS and connect with that lookup supplied to https. */
const TMDB_DNS = { t: 0, ips: [] };
async function tmdbIps() {
  if (TMDB_DNS.ips.length && Date.now() - TMDB_DNS.t < 300000) return TMDB_DNS.ips;
  const ips = await require('dns').promises.resolve4('api.themoviedb.org').catch(function () { return []; });
  if (ips.length) { TMDB_DNS.t = Date.now(); TMDB_DNS.ips = ips; }
  return ips;
}
async function tmdbJson(rawUrl, ms) {
  const opts = typeof ms === 'object' && ms !== null
    ? ms
    : { timeoutMs: Math.min(Number(ms) || 3800, 4500), retries: 2, allowFallback: false };
  return tmdbClient.tmdbJson(rawUrl, opts);
}

// 10-second in-memory response cache
const CACHE_TTL = 10000;
const memCache = new Map();
function getCached(key) {
  const c = memCache.get(key);
  if (!c) return null;
  if (Date.now() - c.time > CACHE_TTL) { memCache.delete(key); return null; }
  return c;
}
function setCached(key, status, headers, body) {
  if (memCache.size > 250) {
    const now = Date.now();
    for (const [k, v] of memCache.entries()) { if (now - v.time > CACHE_TTL) memCache.delete(k); }
  }
  memCache.set(key, { time: Date.now(), status, headers, body });
}

/* Long-lived catalog cache. The generic cache above is intentionally short
   (stream responses must expire quickly); catalogue JSON/HTML and adult feeds
   are safe to keep for 10-15 minutes, so revisiting Home/Movies/Series/Web
   Series/18+ paints from memory instead of re-scraping upstream. */
const CATALOG_TTL = 15 * 60 * 1000;
const CATALOG_PAGE_TTL = 10 * 60 * 1000;
const catalogCache = new Map();
function isCatalogPath(path) {
  return path === '/tmdb' || path.indexOf('/tmdb/') === 0 ||
    path === '/eps' || path === '/api/episodes' || path === '/r34' || path === '/jav' || path === '/jav/eps' || path === '/ai/eps' || path === '/page';
}
function catalogTtl(path) {
  return path === '/page' ? CATALOG_PAGE_TTL : CATALOG_TTL;
}
function getCatalogCached(key) {
  const c = catalogCache.get(key);
  if (!c) return null;
  if (Date.now() - c.time > c.ttl) { catalogCache.delete(key); return null; }
  return c;
}
function setCatalogCached(key, status, headers, body, ttl) {
  if (catalogCache.size > 320) {
    const now = Date.now();
    for (const [k, v] of catalogCache.entries()) { if (now - v.time > v.ttl) catalogCache.delete(k); }
    if (catalogCache.size > 320) {
      let drop = catalogCache.size - 280;
      for (const k of catalogCache.keys()) { catalogCache.delete(k); if (--drop <= 0) break; }
    }
  }
  catalogCache.set(key, { time: Date.now(), ttl: ttl || CATALOG_TTL, status, headers, body });
}

/* Hard catalogue budget: a route must always answer, even when an upstream
   promise never settles. The losing promise is left to finish harmlessly. */
function within(ms, work, fallback) {
  return new Promise(function (resolve) {
    let done = false;
    const timer = setTimeout(function () {
      if (done) return;
      done = true;
      resolve(fallback);
    }, ms);
    Promise.resolve().then(work).then(function (v) {
      if (done) return;
      done = true; clearTimeout(timer); resolve(v);
    }, function () {
      if (done) return;
      done = true; clearTimeout(timer); resolve(fallback);
    });
  });
}

/* ===========================================================================
   SUPERBOX SHIELD CONTROL
   The embedded usque/WARP core lives in vpn.js and is owned by the Electron
   main process. These routes are the only control plane the renderer and the
   shared source modules ever touch. Loaded lazily so the scraper backend can
   still run under plain Node during smoke tests.
   =========================================================================== */
/* ===========================================================================
   SPOTLIGHT CATALOGUE + PLAY RESOLVER
   SuperBox's web client talks to its own BFF. Two details matter:
     1. Every request carries an X-Client-Token built from the current unix
        second plus MD5(reversed seconds).
     2. /subject/play only answers with streams when the Referer is the
        title's own detail page. A bare root referer returns an empty list.
   Running those calls through the local backend keeps the app renderer free
   of CORS problems and keeps the signed stream URLs off the file:// origin.
   =========================================================================== */
const MB_API = 'https://h5-api.aoneroom.com/wefeed-h5api-bff';
const MB_HOME_CACHE = { t: 0, body: '' };
const MB_DETAIL_CACHE = new Map();
const MB_PLAY_CACHE = new Map();

function mbToken() {
  const ts = Math.floor(Date.now() / 1000);
  const rev = String(ts).split('').reverse().join('');
  return ts + ',' + crypto.createHash('md5').update(rev).digest('hex');
}
function mbHeaders(ref) {
  return {
    'Accept': 'application/json, text/plain, */*',
    'Content-Type': 'application/json',
    'Origin': 'https://movieboxph.org',
    'Referer': ref || 'https://movieboxph.org/',
    'X-Client-Info': JSON.stringify({ timezone: 'Asia/Calcutta' }),
    'X-Request-Lang': 'en',
    'X-Client-Token': mbToken(),
    'User-Agent': UA
  };
}
function mbDetailUrl(dp) {
  return 'https://movieboxph.org/movies/' + String(dp || '').replace(/^\/+/, '');
}
async function mbGet(pathAndQuery, ref) {
  const r = await fetch(MB_API + pathAndQuery, {
    headers: mbHeaders(ref),
    redirect: 'follow',
    signal: AbortSignal.timeout(20000)
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) {}
  if (!json) throw new Error('SuperBox API returned HTTP ' + r.status);
  return json;
}
function mbCacheGet(map, key) {
  const hit = map.get(key);
  if (!hit) return null;
  if (Date.now() - hit.t > hit.ttl) { map.delete(key); return null; }
  return hit.body;
}
function mbCacheSet(map, key, body, ttl) {
  map.set(key, { t: Date.now(), ttl: ttl || 600000, body: body });
  if (map.size > 80) {
    const now = Date.now();
    for (const [k, v] of map) { if (now - v.t > v.ttl) map.delete(k); }
  }
}
async function mbHomeBody() {
  if (MB_HOME_CACHE.body && Date.now() - MB_HOME_CACHE.t < 600000) return MB_HOME_CACHE.body;
  const json = await mbGet('/home');
  if (json && json.data) {
    MB_HOME_CACHE.t = Date.now();
    MB_HOME_CACHE.body = JSON.stringify(json);
    return MB_HOME_CACHE.body;
  }
  throw new Error((json && json.message) || 'SuperBox home failed');
}
/* Detail is fetched by both the detail page and the play resolver (the play
   payload stays lean and carries no audio-track list). One cache serves both. */
async function mbDetailJson(sid, dp) {
  const key = sid + ':' + dp;
  const body = mbCacheGet(MB_DETAIL_CACHE, key);
  if (body) { try { return JSON.parse(body); } catch (e) {} }
  const json = await mbGet('/detail?subjectId=' + encodeURIComponent(sid) +
    '&detailPath=' + encodeURIComponent(dp) + '&se=0', mbDetailUrl(dp));
  if (json && json.data && json.data.subject) mbCacheSet(MB_DETAIL_CACHE, key, JSON.stringify(json), 600000);
  return json;
}
function mbHeight(x) {
  const raw = String((x && (x.resolutions || x.resolution || x.height)) || '').split(',')[0];
  const n = parseInt(raw, 10);
  return isFinite(n) ? n : 0;
}
function mbPlayable(d) {
  d = d || {};
  let n = 0;
  (d.streams || []).forEach(function (x) { if (x && x.url && !x.vipLocked) n++; });
  (d.hls || []).forEach(function (x) { if (typeof x === 'string' ? x : (x && x.url && !x.vipLocked)) n++; });
  (d.dash || []).forEach(function (x) { if (typeof x === 'string' ? x : (x && x.url && !x.vipLocked)) n++; });
  return n;
}
/* SuperBox Android presents `streams` as the quality ladder and `dubs` as the
   audio menu. The web payload carries both (streams on /play, dubs on
   /detail), so they are merged into one normalized shape here. */
function mbNormalizePlay(json, detail, sid, dp, se, ep) {
  const d = (json && json.data) || {};
  const sub = (detail && detail.data && detail.data.subject) || {};
  const qualities = [];
  const pushQ = function (x, fallbackFormat) {
    if (!x) return;
    if (typeof x === 'string') {
      qualities.push({ id: x, url: x, height: 0, format: /\.m3u8/i.test(x) ? 'HLS' : 'MP4', size: 0, duration: 0, vipLocked: false });
      return;
    }
    if (!x.url || x.vipLocked) return;
    const f = String(x.format || fallbackFormat || (String(x.url).indexOf('.m3u8') >= 0 ? 'HLS' : 'MP4')).toUpperCase();
    qualities.push({
      id: String(x.id || x.streamId || x.url),
      url: String(x.url),
      height: mbHeight(x),
      format: f,
      size: Number(x.size) || 0,
      duration: Number(x.duration) || Number(d.videoDuration) || 0,
      codec: x.codecName || '',
      vipLocked: false
    });
  };
  (d.streams || []).forEach(function (x) { pushQ(x, 'MP4'); });
  (d.hls || []).forEach(function (x) { pushQ(x, 'HLS'); });
  (d.dash || []).forEach(function (x) { pushQ(x, 'DASH'); });
  qualities.sort(function (a, b) { return (b.height || 0) - (a.height || 0); });
  const audio = [];
  (sub.dubs || []).forEach(function (a) {
    if (!a || !a.subjectId) return;
    audio.push({
      subjectId: String(a.subjectId),
      detailPath: a.detailPath || dp,
      lanName: a.lanName || a.language || 'Audio',
      lanCode: a.lanCode || '',
      original: !!a.original,
      type: Number(a.type) || 0,
      current: String(a.subjectId) === String(sid)
    });
  });
  if (!audio.length) {
    audio.push({ subjectId: String(sid), detailPath: dp, lanName: 'Original Audio', lanCode: '', original: true, type: 0, current: true });
  } else if (!audio.some(function (a) { return a.current; })) {
    audio.unshift({ subjectId: String(sid), detailPath: dp, lanName: sub.lanName || 'Original Audio', lanCode: '', original: true, type: 0, current: true });
  }
  const subtitleLangs = String(sub.subtitles || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean);
  return {
    subjectId: String(sid),
    detailPath: dp,
    title: sub.title || '',
    se: Number(se) || 0,
    ep: Number(ep) || 0,
    durations: Number(d.videoDuration) || (qualities[0] && qualities[0].duration) || 0,
    qualities: qualities,
    audio: audio,
    subtitleLangs: subtitleLangs,
    subtitleTracks: [],
    hasResource: d.hasResource !== false,
    maxResolution: (d.playConfig && d.playConfig.maxResolution) || 0
  };
}

function shield() {
  try { return require('./vpn'); } catch (e) { return null; }
}

const SESSION_STREAM_TTL = 20 * 60 * 1000;
const SESSION_STREAM_CACHE = new Map();
const TMDB_DL_PROVIDERS = [
  { id: 'vidsrc_pm', name: 'VidSrc.pm', m: 'https://vidsrc.pm/embed/movie/{id}', t: 'https://vidsrc.pm/embed/tv/{id}/{s}/{e}' },
  { id: 'vidfast', name: 'VidFast', m: 'https://vidfast.pro/movie/{id}', t: 'https://vidfast.pro/tv/{id}/{s}/{e}' },
  { id: 'vidlink', name: 'VidLink', m: 'https://vidlink.pro/movie/{id}', t: 'https://vidlink.pro/tv/{id}/{s}/{e}' },
  { id: 'videasy', name: 'Videasy', m: 'https://player.videasy.net/movie/{id}', t: 'https://player.videasy.net/tv/{id}/{s}/{e}' },
  { id: 'vidcore', name: 'VidCore', m: 'https://vidcore.org/embed/movie/{id}', t: 'https://vidcore.org/embed/tv/{id}/{s}/{e}' },
  { id: 'embedwave', name: 'EmbedWave', m: 'https://embedwave.cc/embed/movie/{id}', t: 'https://embedwave.cc/embed/tv/{id}/{s}/{e}' },
  { id: 'vidsrc_to', name: 'VidSrc.to', m: 'https://vidsrc.to/embed/movie/{id}', t: 'https://vidsrc.to/embed/tv/{id}/{s}/{e}' },
  { id: 'vixsrc', name: 'VixSrc', m: 'https://vixsrc.to/movie/{id}', t: 'https://vixsrc.to/tv/{id}/{s}/{e}' }
];

function normStreamKeyPart(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}
function buildStreamCacheKeys(meta) {
  const m = meta || {};
  const item = (m.item && typeof m.item === 'object') ? m.item : m;
  const se = Number(m.season != null ? m.season : (item.season != null ? item.season : (m.se || 0))) || 0;
  const ep = Number(m.episode != null ? m.episode : (item.episode != null ? item.episode : (m.ep || 0))) || 0;
  const keys = [];
  const tmdbId = Number(m.tmdb || item.tmdb || 0) || 0;
  const mt = String(m.mt || item.mt || (se > 0 || ep > 0 ? 'tv' : 'movie')).toLowerCase() === 'tv' ? 'tv' : 'movie';
  if (tmdbId > 0) keys.push('tmdb:' + tmdbId + ':' + mt + ':' + se + ':' + ep);
  const alId = Number(m.al || m.alId || item.al || item.alId || 0) || 0;
  if (alId > 0) keys.push('al:' + alId + ':' + se + ':' + ep);
  const sid = String(m.subjectId || item.subjectId || (item.mb && item.mb.subjectId) || '').trim();
  if (sid) keys.push('mb:' + sid + ':' + se + ':' + ep);
  const pg = String(m.pageUrl || m.page || item.u || '').trim();
  if (/^https?:/i.test(pg)) keys.push('page:' + (normPageKey(pg) || pg) + ':' + se + ':' + ep);
  const title = normStreamKeyPart(m.seriesTitle || m.title || item.t || item.title || '');
  if (title) keys.push('title:' + title + ':' + se + ':' + ep);
  return keys;
}
function recordSessionStream(payload) {
  if (!payload || !payload.url || !/^https?:/i.test(String(payload.url))) return null;
  const keys = buildStreamCacheKeys(payload);
  if (!keys.length) return null;
  const entry = {
    url: String(payload.url),
    masterUrl: String(payload.masterUrl || payload.url),
    kind: String(payload.kind || (/\.m3u8/i.test(payload.url) ? 'hls' : 'mp4')),
    ref: String(payload.ref || (payload.headers && payload.headers.referer) || ''),
    headers: payload.headers && typeof payload.headers === 'object' ? Object.assign({}, payload.headers) : {},
    variants: Array.isArray(payload.variants) ? payload.variants.slice(0, 12) : [],
    quality: String(payload.quality || ''),
    source: String(payload.source || 'session-cache'),
    ts: Date.now()
  };
  keys.forEach(function (k) { SESSION_STREAM_CACHE.set(k, entry); });
  if (SESSION_STREAM_CACHE.size > 300) {
    const cutoff = Date.now() - SESSION_STREAM_TTL;
    for (const [k, v] of SESSION_STREAM_CACHE) {
      if (v.ts < cutoff) SESSION_STREAM_CACHE.delete(k);
    }
  }
  return entry;
}
function lookupSessionStream(params) {
  const keys = buildStreamCacheKeys(params);
  const now = Date.now();
  for (let i = 0; i < keys.length; i++) {
    const hit = SESSION_STREAM_CACHE.get(keys[i]);
    if (hit) {
      if (now - hit.ts > SESSION_STREAM_TTL) {
        SESSION_STREAM_CACHE.delete(keys[i]);
        continue;
      }
      return hit;
    }
  }
  return null;
}

function selectPreferredVariant(variants, preferredQuality) {
  const list = Array.isArray(variants) ? variants.filter(function (v) { return v && v.url; }) : [];
  if (!list.length) return null;
  const wantH = Number(String(preferredQuality || '').replace(/[^\d]/g, '')) || 0;
  const sorted = list.slice().sort(function (a, b) {
    return (Number(b.height) || 0) - (Number(a.height) || 0) || (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0);
  });
  if (!wantH) return sorted[0];
  const exact = sorted.find(function (v) { return Number(v.height) === wantH; });
  if (exact) return exact;
  const le = sorted.find(function (v) { return Number(v.height) > 0 && Number(v.height) <= wantH; });
  return le || sorted[0];
}

async function resolveTmdbIdForMeta(item, title, season, episode) {
  const it = item || {};
  const existing = Number(it.tmdb || 0) || 0;
  const isAl = it.src === 'al' || !!(it.al || it.alId);
  if (existing > 0 && !isAl) {
    const mt = (it.mt === 'tv' || it.mt === 'movie') ? it.mt : ((it.seasons || Number(season) > 0 || Number(episode) > 0) ? 'tv' : 'movie');
    return { id: existing, mt: mt };
  }
  const candidates = [title, it.t, it.title, it.en, it.romaji]
    .map(function (s) {
      return String(s || '')
        .replace(/\s*(?:·|-)\s*S\d+E\d+.*$/i, '')
        .replace(/\s+S\d+E\d+\b.*$/i, '')
        .replace(/\s*(?:·|-)\s*(?:Episode|Ep|E)\s*\d+.*$/i, '')
        .replace(/\s*\(\d{4}\)\s*$/, '')
        .trim();
    })
    .filter(function (s, idx, arr) { return s.length > 0 && arr.indexOf(s) === idx; });
  const wantTv = it.mt === 'tv' || Number(season) > 0 || Number(episode) > 0 || isAl || Number(it.episodes) > 1;
  for (let i = 0; i < candidates.length; i++) {
    try {
      const hit = await tmdbByTitle(candidates[i], wantTv);
      if (hit && hit.tmdb) {
        return { id: Number(hit.tmdb), mt: hit.type === 'tv' ? 'tv' : 'movie' };
      }
    } catch (e) {}
  }
  return null;
}

async function raceOffscreenEmbeds(urls, opts) {
  if (typeof global.__superboxEmbedExtract !== 'function' || !Array.isArray(urls) || !urls.length) return null;
  const o = opts || {};
  const pairTimeout = Number(o.timeoutMs) || 6500;
  const concur = Math.max(1, Math.min(4, Number(o.concurrency) || 4));
  const extSignal = o.signal || null;
  for (let i = 0; i < urls.length; i += concur) {
    if (extSignal && extSignal.aborted) return null;
    const batch = urls.slice(i, i + concur);
    const ac = new AbortController();
    const onExtAbort = function () { try { ac.abort(); } catch (e) {} };
    if (extSignal) extSignal.addEventListener('abort', onExtAbort, { once: true });
    const res = await new Promise(function (resolve) {
      let pending = batch.length;
      let settled = false;
      batch.forEach(function (entry) {
        const u = typeof entry === 'string' ? entry : entry.url;
        const name = typeof entry === 'string' ? '' : (entry.name || '');
        Promise.resolve().then(function () {
          return global.__superboxEmbedExtract(u, { referer: u, timeoutMs: pairTimeout, signal: ac.signal });
        }).then(function (out) {
          pending--;
          if (!settled && out && out.url && /^https?:/i.test(out.url)) {
            settled = true;
            try { ac.abort(); } catch (e) {}
            resolve(Object.assign({}, out, { embedUrl: u, providerName: name }));
            return;
          }
          if (!settled && pending <= 0) resolve(null);
        }).catch(function () {
          pending--;
          if (!settled && pending <= 0) resolve(null);
        });
      });
    });
    if (extSignal) extSignal.removeEventListener('abort', onExtAbort);
    if (res && res.url) return res;
  }
  return null;
}

/**
 * Shared stream resolver for Detail Download, Batch Episode Download, Player Download,
 * and mid-download re-resolution. Mirrors Playback extraction order plus hidden
 * offscreen embed capture and master HLS variant parsing.
 */
async function resolveDownloadableSource(params) {
  const p = params || {};
  const item = (p.item && typeof p.item === 'object') ? p.item : {};
  const season = Number(p.season != null ? p.season : (item.season != null ? item.season : (p.se || 0))) || 0;
  const episode = Number(p.episode != null ? p.episode : (item.episode != null ? item.episode : (p.ep || 0))) || 0;
  const preferredQuality = String(p.preferredQuality || p.quality || '').trim();
  const title = String(p.title || item.t || item.title || '').trim();
  const pageUrl = String(p.pageUrl || p.page || item.u || '').trim();
  const directCandidate = String(p.streamUrl || p.url || item.directUrl || '').trim();
  const poster = String(p.poster || item.img || item.poster || '').trim();
  const allowHiddenEmbed = p.allowHiddenEmbed !== false;
  const exUrls = new Set((Array.isArray(p.excludeUrls) ? p.excludeUrls : []).map(function (x) { return String(x || '').trim(); }).filter(Boolean));
  const exProvs = new Set((Array.isArray(p.excludeProviders) ? p.excludeProviders : []).map(function (x) { return String(x || '').toLowerCase().trim(); }).filter(Boolean));

  const finalize = async function (raw) {
    if (!raw || !raw.url || !/^https?:/i.test(raw.url)) return null;
    if (/\.vfm(?:[?#]|$)|\/_protection\//i.test(String(raw.url))) return null;
    if (exUrls.has(String(raw.url).trim())) return null;
    if (raw.source && exProvs.has(String(raw.source).toLowerCase().trim())) return null;
    const hdrs = Object.assign({}, raw.headers || {});
    if (raw.ref && !hdrs.referer) hdrs.referer = raw.ref;
    if (hdrs.referer && !hdrs.origin) {
      try { hdrs.origin = new URL(hdrs.referer).origin; } catch (e) {}
    }
    let variants = Array.isArray(raw.variants) ? raw.variants.slice() : [];
    let duration = Number(raw.duration) || 0;
    let total = Number(raw.size) || 0;
    let kind = String(raw.kind || (/\.m3u8(\?|#|$)/i.test(raw.url) ? 'hls' : (/\.mpd(\?|#|$)/i.test(raw.url) ? 'dash' : 'mp4')));
    if (kind === 'dash' || kind === 'file') return null;
    if (!variants.length && dl() && typeof dl().probeStreamForPicker === 'function') {
      try {
        const pr = await dl().probeStreamForPicker({
          url: raw.url,
          ref: hdrs.referer || raw.ref || '',
          headers: hdrs,
          kind: kind,
          quality: preferredQuality
        });
        if (pr && pr.ok) {
          if (pr.kind === 'file' || pr.kind === 'dash') return null;
          kind = pr.kind || kind;
          if (Array.isArray(pr.variants) && pr.variants.length) variants = pr.variants;
          if (pr.duration > 0) duration = pr.duration;
          if (pr.total > 0 && !total) total = pr.total;
        }
      } catch (e) {}
    }
    if (kind !== 'hls' && total > 0 && total < (256 * 1024)) return null;
    const picked = selectPreferredVariant(variants, preferredQuality);
    if (picked && (picked.kind === 'file' || picked.format === 'FILE')) return null;
    const chosenUrl = (picked && picked.url) ? picked.url : raw.url;
    const chosenLabel = (picked && picked.label) ? picked.label : (preferredQuality || 'Auto');
    const chosenKind = (picked && picked.kind) ? picked.kind : kind;
    const hid = registerProxyHeaders(hdrs);
    const qualities = variants.length
      ? variants.map(function (v) { return v.label || (v.height ? v.height + 'p' : 'Auto'); }).filter(Boolean)
      : [chosenLabel || 'Auto'];
    const out = {
      ok: true,
      url: chosenUrl,
      masterUrl: raw.url,
      kind: chosenKind === 'hls' ? 'hls' : (chosenKind === 'audio' ? 'audio' : 'mp4'),
      ref: hdrs.referer || raw.ref || '',
      headers: hdrs,
      hid: hid,
      quality: chosenLabel,
      qualities: qualities,
      variants: variants,
      duration: duration,
      size: (picked && picked.size) || total || 0,
      source: raw.source || 'resolver',
      title: title,
      seriesTitle: (season > 0 || episode > 0) ? (p.seriesTitle || item.seriesTitle || title) : '',
      season: season > 0 ? season : undefined,
      episode: episode > 0 ? episode : undefined,
      poster: poster
    };
    recordSessionStream({
      item: item, tmdb: p.tmdb || item.tmdb, mt: p.mt || item.mt, al: p.al || item.al,
      subjectId: p.subjectId || item.subjectId, season: season, episode: episode,
      pageUrl: pageUrl, title: title, poster: poster,
      url: out.masterUrl, masterUrl: out.masterUrl, kind: out.kind, ref: out.ref,
      headers: out.headers, variants: out.variants, quality: out.quality, source: out.source
    });
    return out;
  };

  /* Step 1: Reuse already verified stream from the active playback session cache. */
  if (!p.skipCache) {
    const cached = lookupSessionStream({
      item: item, tmdb: p.tmdb || item.tmdb, mt: p.mt || item.mt, al: p.al || item.al,
      subjectId: p.subjectId || item.subjectId, season: season, episode: episode,
      pageUrl: pageUrl, title: title
    });
    if (cached && cached.url) {
      const done = await finalize(cached);
      if (done) return done;
    }
  }

  /* Step 2a: Direct stream URL passed explicitly or on item metadata. */
  if (/^https?:\/\//i.test(directCandidate) && !isDirectBadUrl(directCandidate)) {
    const done = await finalize({
      url: directCandidate,
      kind: /\.m3u8(\?|#|$)/i.test(directCandidate) ? 'hls' : 'mp4',
      ref: pageUrl || '',
      headers: p.headers,
      source: 'direct'
    });
    if (done) return done;
  }

  /* Step 2a-arc: Archive.org identifier resolution. */
  const arcId = String(p.arc || item.arc || '').trim();
  if (arcId) {
    try {
      const ar = await grab('https://archive.org/metadata/' + encodeURIComponent(arcId), 'https://archive.org/', undefined, undefined, 10000);
      if (ar && ar.ok) {
        const aj = await ar.json();
        const files = (aj && Array.isArray(aj.files)) ? aj.files : [];
        const mp4 = files.filter(function (f) {
          return f && f.name && /\.(?:mp4|m4v)$/i.test(f.name) && !/thumb|sample/i.test(f.name);
        }).sort(function (a, b) { return (Number(b.size) || 0) - (Number(a.size) || 0); })[0];
        if (mp4) {
          const done = await finalize({
            url: 'https://archive.org/download/' + encodeURIComponent(arcId) + '/' + encodeURIComponent(mp4.name),
            kind: 'mp4',
            ref: 'https://archive.org/',
            size: Number(mp4.size) || 0,
            source: 'archive'
          });
          if (done) return done;
        }
      }
    } catch (e) {}
  }

  /* Step 2b: YouTube stream resolver. */
  const ytId = String(item.ytId || (item.src === 'yt' ? (item.u || item.id || '') : '') || '').trim();
  if (ytId && /^[A-Za-z0-9_-]{8,15}$/.test(ytId)) {
    try {
      const yt = await ytStream(ytId);
      const list = (yt && Array.isArray(yt.formats)) ? yt.formats : [];
      if (list.length) {
        const picked = selectPreferredVariant(list.map(function (f) {
          return {
            url: f.url,
            label: f.label || (f.height ? (f.height + 'p') : 'MP4'),
            height: Number(f.height) || 0,
            bandwidth: Number(f.bitrate) || 0,
            format: 'MP4',
            kind: 'mp4',
            size: Number(f.size) || 0
          };
        }), preferredQuality);
        if (picked && picked.url) {
          const done = await finalize({ url: picked.url, kind: 'mp4', ref: 'https://www.youtube.com/', source: 'youtube' });
          if (done) return done;
        }
      }
    } catch (e) {}
  }

  /* Step 2c: MovieBox native stream extractor (with cached title lookup fallback). */
  let sid = String(p.subjectId || item.subjectId || (item.mb && item.mb.subjectId) || '').trim();
  let dp = String(p.detailPath || item.detailPath || (item.mb && item.mb.detailPath) || '').trim();
  if ((!sid || !dp) && title && !exProvs.has('moviebox')) {
    try {
      const cleanT = String(title)
        .replace(/\s*(?:·|-)\s*S\d+E\d+.*$/i, '')
        .replace(/\s*(?:·|-)\s*(?:Episode|Ep|E)\s*\d+.*$/i, '')
        .replace(/\s*\(\d{4}\)\s*$/, '')
        .trim();
      const targetNorm = normStreamKeyPart(cleanT);
      if (targetNorm.length >= 3) {
        const mbPool = [];
        try {
          const homeTxt = await within(2500, mbHomeBody, '');
          if (homeTxt) {
            JSON.parse(homeTxt, function (_k, v) {
              if (v && typeof v === 'object' && v.subjectId && v.detailPath && v.title) mbPool.push(v);
              return v;
            });
          }
        } catch (e) {}
        const wantTv = item.mt === 'tv' || season > 0 || episode > 0;
        const cleanMb = function (s2) {
          return normStreamKeyPart(String(s2 || '').replace(/\[[^\]]+\]/g, ' ').replace(/\([^)]*\)/g, ' '));
        };
        const matchSub = mbPool.find(function (s) {
          if (normStreamKeyPart(s.title) !== targetNorm && cleanMb(s.title) !== targetNorm) return false;
          const st = Number(s.subjectType) || 0;
          return wantTv ? st !== 1 : true;
        });
        if (matchSub) {
          sid = String(matchSub.subjectId);
          dp = String(matchSub.detailPath);
        }
      }
    } catch (e) {}
  }
  if (sid && dp && !exProvs.has('moviebox')) {
    try {
      const ref = mbDetailUrl(dp);
      const se = season > 0 ? season : 0;
      const ep = episode > 0 ? episode : 0;
      let j = await mbGet('/subject/play?subjectId=' + encodeURIComponent(sid) +
        '&detailPath=' + encodeURIComponent(dp) + '&se=' + encodeURIComponent(se) + '&ep=' + encodeURIComponent(ep), ref);
      if (!mbPlayable((j && j.data) || {})) {
        const alt = (se === 0 && ep === 0) ? [1, 1] : [0, 0];
        try {
          const j2 = await mbGet('/subject/play?subjectId=' + encodeURIComponent(sid) +
            '&detailPath=' + encodeURIComponent(dp) + '&se=' + encodeURIComponent(alt[0]) + '&ep=' + encodeURIComponent(alt[1]), ref);
          if (mbPlayable((j2 && j2.data) || {})) j = j2;
        } catch (e) {}
      }
      const sb = mbNormalizePlay(j, null, sid, dp, se, ep);
      const qs = (sb && sb.qualities) || [];
      if (qs.length) {
        const variants = qs.filter(function (q) { return q && q.url; }).map(function (q) {
          const u = /^\/\//.test(q.url) ? 'https:' + q.url : q.url;
          const isHls = /hls/i.test(q.format || '') || /\.m3u8/i.test(u);
          return {
            url: u,
            label: q.height ? (q.height + 'p') : (q.format || 'Original'),
            height: q.height || 0,
            bandwidth: 0,
            format: q.format || (isHls ? 'HLS' : 'MP4'),
            kind: isHls ? 'hls' : 'mp4',
            size: Number(q.size) || 0,
            duration: Number(q.duration) || 0
          };
        });
        const best = selectPreferredVariant(variants, preferredQuality) || variants[0];
        if (best && best.url) {
          const done = await finalize({ url: best.url, kind: best.kind, ref: ref, variants: variants, duration: best.duration || 0, source: 'moviebox' });
          if (done) return done;
        }
      }
    } catch (e) {}
  }

  /* Step 2d: Custom / Archive / Vault / Episodic Page URL extractor + offscreen embed fallback. */
  let routedTmdb = null;
  if (/^https?:\/\//i.test(pageUrl)) {
    const ext = await extractStreamForUrl(pageUrl, title, {
      useHiddenWindow: allowHiddenEmbed,
      season: season,
      episode: episode,
      referer: pageUrl,
      embedTimeoutMs: 12000
    });
    if (ext && ext.file) {
      const done = await finalize({
        url: ext.file,
        kind: ext.type === 'hls' ? 'hls' : 'mp4',
        ref: ext.ref || pageUrl,
        headers: ext.headers,
        source: ext.source || 'page-extract'
      });
      if (done) return done;
    } else if (ext && ext.type === 'tmdb' && ext.tmdb) {
      routedTmdb = { id: Number(ext.tmdb) || 0, mt: ext.mt === 'tv' ? 'tv' : 'movie' };
    }
  }

  /* Step 3: Normalize AniList / title items into TMDB ID and run Play's provider ladder
     (static extract + parallel hidden muted offscreen BrowserWindow capture). */
  const tmdbResolved = routedTmdb && routedTmdb.id > 0 ? routedTmdb : await resolveTmdbIdForMeta(item, title, season, episode);
  if (tmdbResolved && tmdbResolved.id > 0) {
    const isTv = tmdbResolved.mt === 'tv';
    const se = season > 0 ? season : 1;
    const ep = episode > 0 ? episode : 1;
    const excluded = new Set((Array.isArray(p.excludeProviders) ? p.excludeProviders : []).map(function (x) {
      return String(x || '').toLowerCase().trim();
    }));
    const providerUrls = TMDB_DL_PROVIDERS.filter(function (pr) {
      return !excluded.has(String(pr.name || '').toLowerCase()) && !excluded.has(String(pr.id || '').toLowerCase());
    }).map(function (pr) {
      const tpl = isTv ? pr.t : pr.m;
      return {
        name: pr.name,
        url: tpl.replace('{id}', String(tmdbResolved.id)).replace('{s}', String(se)).replace('{e}', String(ep))
      };
    });
    if (allowHiddenEmbed && typeof global.__superboxEmbedExtract === 'function') {
      const hit = await raceOffscreenEmbeds(providerUrls, { timeoutMs: 6500, concurrency: 4, signal: p.signal || null });
      if (hit && hit.url) {
        const done = await finalize({
          url: hit.url,
          kind: hit.kind || (/\.m3u8/i.test(hit.url) ? 'hls' : 'mp4'),
          ref: (hit.headers && hit.headers.referer) || hit.embedUrl,
          headers: hit.headers,
          source: 'offscreen:' + (hit.providerName || 'embed'),
          providerName: hit.providerName || ''
        });
        if (done) {
          done.providerName = hit.providerName || '';
          return done;
        }
      }
    }
  }

  /* Step 4: Static HindiDrama fallback when title is available. */
  if (title && /[a-z]{3}/i.test(title)) {
    try {
      const hb = await within(5000, function () { return hindidramaCached(title); }, null);
      if (hb && hb.file) {
        const done = await finalize({ url: hb.file, kind: hb.type === 'hls' ? 'hls' : 'mp4', ref: hb.ref || '', source: 'hindidrama' });
        if (done) return done;
      }
    } catch (e) {}
  }

  return null;
}

async function resolvePlayableStreams(itemOrParams, season, episode) {
  if (itemOrParams && (itemOrParams.item || itemOrParams.allowHiddenEmbed !== undefined || itemOrParams.pageUrl)) {
    return resolveDownloadableSource(itemOrParams);
  }
  return resolveDownloadableSource({
    item: itemOrParams || {},
    season: season,
    episode: episode,
    allowHiddenEmbed: true
  });
}

function isDirectBadUrl(u) {
  return /\.(?:html?|php|aspx?|jsp)(?:[?#]|$)/i.test(String(u || ''));
}

/* Offline downloads + Soul-style media sniffer (shared engine for the UI). */
let downloads = null;
try {
  downloads = require('./downloads');
  if (downloads && typeof downloads.setStreamResolver === 'function') {
    downloads.setStreamResolver(async function (it) {
      const m = (it && it.meta) || {};
      const resolved = await resolveDownloadableSource({
        item: Object.assign({}, m, { t: it.title || m.title || '', u: m.page || m.u || '' }),
        season: m.se != null ? m.se : (it.season || 0),
        episode: m.ep != null ? m.ep : (it.episode || 0),
        preferredQuality: it.quality || '',
        pageUrl: m.page || '',
        skipCache: true,
        allowHiddenEmbed: true
      });
      if (resolved && resolved.url) {
        return { url: resolved.url, ref: resolved.ref || '', headers: resolved.headers, kind: resolved.kind };
      }
      return null;
    });
  }
} catch (e) {
  try { if (global.__superboxLog) global.__superboxLog('ERROR', 'downloads module: ' + e.message); } catch (e2) {}
}
function dl() { return downloads; }

/**
 * Core page/embed extractor shared between `/extract` (Playback) and
 * `resolveDownloadableSource` (Download). Handles direct media, Eporner, JAV,
 * Dailymotion, file hosts, Huangguo, KatMovieHD, KDramasMaza, HindiDrama,
 * episode ladders, and optional hidden muted offscreen BrowserWindow capture.
 */
async function extractStreamForUrl(targetUrl, rawTitle, opts) {
  opts = opts || {};
  targetUrl = String(targetUrl || '').trim();
  rawTitle = String(rawTitle || '').trim();
  const reqSe = Number(opts.season) || 0;
  const reqEp = Number(opts.episode) || 0;

  if (/\.(mp4|webm|m4v)(\?|#|$)/i.test(targetUrl)) return { type: 'direct', file: targetUrl };
  if (/\.m3u8(\?|#|$)/i.test(targetUrl)) return { type: 'hls', file: targetUrl };

  let epHostEarly = '';
  try { epHostEarly = new URL(targetUrl).hostname; } catch (e) {}
  if (/^(?:www\.)?eporner\.com$/i.test(epHostEarly)) {
    const ep = await epornerSources(targetUrl, '');
    return ep || { ok: false, error: 'eporner-session', page: targetUrl };
  }
  if (/^https?:\/\/(?:[\w-]+\.)*sadie-shop\.site\/e\/[a-z0-9_]+/i.test(targetUrl)) {
    const jv = await javEmbedStream(targetUrl);
    return jv || { ok: false, error: 'jav-session', page: targetUrl };
  }
  const mDm = targetUrl.match(/dailymotion\.com\/(?:embed\/)?video\/([a-zA-Z0-9]+)/i);
  if (mDm) {
    const dmEmbed = 'https://www.dailymotion.com/embed/video/' + mDm[1];
    if (opts.useHiddenWindow && typeof global.__superboxEmbedExtract === 'function') {
      const dmWin = await global.__superboxEmbedExtract(dmEmbed, { referer: targetUrl, timeoutMs: opts.embedTimeoutMs || 12000 });
      if (dmWin && dmWin.url) {
        return { type: dmWin.kind === 'hls' ? 'hls' : 'direct', file: dmWin.url, ref: (dmWin.headers && dmWin.headers.referer) || dmEmbed, headers: dmWin.headers, source: 'offscreen-dailymotion' };
      }
    }
    return { type: 'embed', embed: dmEmbed, source: 'dailymotion', isolated: true };
  }
  try {
    const h0 = new URL(targetUrl).hostname;
    if (/^(?:www\.)?(?:streamtape\.(?:com|net)|dyarlinks\.[a-z]+)$/i.test(h0) ||
        /hubcloud\./i.test(h0) || /vidara\.[a-z]+\/e\//i.test(targetUrl)) {
      const hn = await streamHostResolve(targetUrl);
      if (hn && hn.file) return hn;
    }
  } catch (e) {}

  const isCustom = CUSTOM_SRC_RE.test(targetUrl);
  let html = '', cfBlocked = false;
  if (targetUrl) {
    const tFetch = Date.now();
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await grab(targetUrl, opts.referer || undefined, undefined, undefined, 10000);
        if (r) {
          html = await r.text();
          if (isCfChallenge(r.status, html) || ((r.status === 403 || r.status === 503) && !html)) { cfBlocked = true; html = ''; }
        }
      } catch (_) {}
      if (html || cfBlocked || Date.now() - tFetch > 10000) break;
      await new Promise((r2) => setTimeout(r2, 350));
    }
  }

  let media = html ? findMedia(html, targetUrl) : null;
  let pageEps = [];
  if (html) { try { pageEps = findEpisodeLinks(html, targetUrl); } catch (e) {} }
  let partEps = [];
  if (html) { try { partEps = findPartLinks(html, targetUrl); } catch (e) {} }
  if (partEps.length > 1) pageEps = mergeLadders(pageEps, partEps);

  let epHost = '';
  try { epHost = new URL(targetUrl).hostname; } catch (e) {}

  if (/^(?:www\.)?123av\.com$/i.test(epHost) && html) {
    const jv = await javStream(html);
    return jv || { ok: false, error: 'jav-session', page: targetUrl };
  }
  if (/^(?:www\.)?huangguodrama\.(?:ai|com)$/i.test(epHost)) {
    const hg = hgResolve(html, targetUrl);
    return hg || { ok: false, error: 'ai-session', page: targetUrl };
  }
  if (/^(?:www\.)?katmoviehd\.[a-z]+$/i.test(epHost) && html) {
    const kk = katRoute(html, rawTitle);
    if (kk) return kk;
  }
  if (/^(?:www\.)?kdramasmaza\.[a-z.]+$/i.test(epHost) && html) {
    const kd = await kdRoute(html, targetUrl, rawTitle);
    if (kd) { if (kd.file && pageEps.length > 1) kd.eps = pageEps; return kd; }
  }
  if (/^(?:www\.)?hindidrama\.[a-z.]+$/i.test(epHost)) {
    const hd = await hdResolve(targetUrl, html);
    if (hd) { if (pageEps.length > 1) hd.eps = pageEps; return hd; }
    if (!media && rawTitle && /[a-z]{3}/i.test(rawTitle)) {
      const tHd = await tmdbByTitle(rawTitle, true);
      if (tHd && tHd.tmdb) {
        return { ok: true, type: 'tmdb', tmdb: String(tHd.tmdb), imdb: '', mt: tHd.type === 'movie' ? 'movie' : 'tv', season: 1, episode: 1, title: tHd.title || rawTitle, source: 'hindidrama-tmdb' };
      }
    }
  }

  if ((!media || media.type === 'embed') && rawTitle && /[a-z]{3}/i.test(rawTitle) &&
      /^(?:www\.)?(?:vidfast\.pro|vidsrc\.(?:pm|cc|to|mov|xyz|net)|vidlink\.pro|(?:player\.)?videasy\.net|embedwave\.cc|vidcore\.org|2embed\.(?:cc|to|si)|vixsrc\.to|multiembed\.mov)$/i.test(epHost)) {
    try {
      const hb = await hindidramaCached(rawTitle);
      if (hb && hb.file) return hb;
    } catch (e) {}
  }

  /* Match a specific requested episode from series index / sibling ladder when resolving downloads. */
  if (reqEp > 0 && pageEps.length > 0 && !opts._epFollowed) {
    const matchEp = pageEps.find(function (x) {
      return x && x.url && Number(x.n) === reqEp && (!reqSe || !x.s || Number(x.s) === reqSe);
    }) || pageEps[reqEp - 1];
    if (matchEp && matchEp.url) {
      if (matchEp.d || MEDIA_EXT_RE.test(matchEp.url)) {
        return {
          type: /\.m3u8(?:[?#]|$)/i.test(matchEp.url) ? 'hls' : 'direct',
          file: matchEp.url,
          ref: targetUrl,
          eps: pageEps.length > 1 ? pageEps : null
        };
      }
      if (normPageKey(matchEp.url) !== normPageKey(targetUrl)) {
        const sub = await extractStreamForUrl(matchEp.url, rawTitle, Object.assign({}, opts, {
          _epFollowed: true,
          referer: targetUrl
        }));
        if (sub && sub.file) {
          if (pageEps.length > 1 && !sub.eps) sub.eps = pageEps;
          return sub;
        }
      }
    }
  }

  if (media && media.type === 'embed' && isCustom && media.embed && media.embed !== targetUrl) {
    try {
      const hn = await streamHostResolve(media.embed);
      if (hn && hn.file) media = hn;
      else {
        const r2 = await grab(media.embed, targetUrl, undefined, undefined, 12000);
        if (r2 && r2.ok) {
          const raw2 = await r2.text();
          const deep = findMedia(unpackEval(raw2) || raw2, media.embed);
          if (deep && deep.type !== 'embed') media = deep;
          else if (deep && deep.embed) {
            const hn2 = await streamHostResolve(deep.embed);
            media = (hn2 && hn2.file) ? hn2 : deep;
          }
        }
      }
    } catch (_) {}
  }

  if ((!media || media.type === 'embed') && pageEps.length > 1 && targetUrl) {
    const first = pageEps[0];
    if (first && first.url && normPageKey(first.url) !== normPageKey(targetUrl)) {
      try {
        if (first.d || MEDIA_EXT_RE.test(first.url)) {
          media = { type: /\.m3u8(?:[?#]|$)/i.test(first.url) ? 'hls' : 'direct', file: first.url };
        } else {
          const pr = await grab(first.url, targetUrl, undefined, undefined, 15000);
          if (pr && pr.status === 200) {
            const phtml = await pr.text();
            const pm = findMedia(phtml, first.url);
            if (pm && (pm.type !== 'embed' || pm.embed)) media = pm;
          }
        }
      } catch (e) {}
    }
  }

  /* When resolving a download and only an embed or JS player page is available,
     capture the real stream via the hidden muted offscreen BrowserWindow. */
  if ((!media || media.type === 'embed') && opts.useHiddenWindow && typeof global.__superboxEmbedExtract === 'function' && /^https?:/i.test(targetUrl)) {
    const probeTarget = (media && media.type === 'embed' && media.embed) ? media.embed : targetUrl;
    const winRes = await global.__superboxEmbedExtract(probeTarget, {
      referer: opts.referer || targetUrl,
      timeoutMs: opts.embedTimeoutMs || 12000,
      signal: opts.signal
    });
    if (winRes && winRes.url) {
      return {
        type: winRes.kind === 'hls' ? 'hls' : 'direct',
        file: winRes.url,
        ref: (winRes.headers && winRes.headers.referer) || probeTarget,
        headers: winRes.headers,
        source: 'offscreen-embed',
        eps: pageEps.length > 1 ? pageEps : null
      };
    }
  }

  if (media && media.type === 'embed') {
    return { type: 'embed', embed: media.embed, isolated: true, source: isCustom ? 'custom-embed' : 'embed', eps: pageEps.length > 1 ? pageEps : null };
  }
  if (media) {
    return { type: media.type, file: media.file, source: isCustom ? 'custom-stream' : 'page-stream', eps: pageEps.length > 1 ? pageEps : null };
  }

  if (/animixplay\.[a-z]+/i.test(epHost) && !media) {
    const cleanAn = (rawTitle || ((html.match(/<title[^>]*>([^<]+)<\/title>/i) || [])[1] || ''))
      .replace(/animixplay|watch|online|free|episode\s*\d+|subbed|dubbed/gi, ' ')
      .replace(/[-|:]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (cleanAn && /[a-z]{2}/i.test(cleanAn)) {
      const tAn = await tmdbByTitle(cleanAn, true);
      if (tAn && tAn.tmdb) {
        return { ok: true, type: 'tmdb', tmdb: String(tAn.tmdb), imdb: '', mt: tAn.type === 'movie' ? 'movie' : 'tv', season: 1, episode: reqEp > 0 ? reqEp : 1, title: tAn.title || cleanAn, source: 'animix-tmdb' };
      }
    }
  }

  if (DRM_RE.test(targetUrl)) {
    const t2 = await tmdbByTitle(rawTitle);
    if (t2) return Object.assign({}, t2);
  }

  if (cfBlocked) return { ok: false, cf: true, error: 'cloudflare', page: targetUrl, isolated: '' };
  return {
    ok: false,
    error: 'No clean stream found',
    page: targetUrl,
    eps: pageEps.length > 1 ? pageEps : null,
    isolated: targetUrl ? ('http://' + (ALT_OK ? '127.0.0.2' : '127.0.0.1') + ':' + LIVE_PORT + '/page?url=' + encodeURIComponent(targetUrl) + '&hide=1') : ''
  };
}

async function handle(req, res){
  hdr(res);
  const u = new URL(req.url, 'http://127.0.0.1');
  const path = u.pathname;
  const t = u.searchParams.get('url') || u.searchParams.get('u');
  const pRef = u.searchParams.get('ref') || '';
  const pUA = u.searchParams.get('ua') || '';
  if (req.method === 'OPTIONS'){ res.writeHead(204); return res.end(); }

  /* Offline library: /offline/<id>/<file> with real 206 support. */
  if (path.startsWith('/offline/')) {
    if (dl() && await dl().serve(req, res, path)) return;
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('offline item not found');
  }

  /* Downloads + sniffer API. */
  if (path.startsWith('/api/dl') || path.startsWith('/api/sniff')) {
    if (!dl()) return sendJSON(res, 503, { ok: false, error: 'download engine unavailable' });
    try {
      if (path === '/api/dl/events') { dl().events(req, res); return; }
      if (path === '/api/dl' && req.method === 'GET') {
        return sendJSON(res, 200, { ok: true, items: dl().list(), root: dl().ROOT, config: dl().getConfig() });
      }
      if (path === '/api/dl/config' && req.method === 'GET') {
        return sendJSON(res, 200, { ok: true, config: dl().getConfig() });
      }
      if (path === '/api/dl/config' && req.method === 'POST') {
        const raw = await reqBody(req, 64 * 1024, 5000);
        let p = {}; try { p = JSON.parse(raw.toString('utf8') || '{}'); } catch (e) {}
        return sendJSON(res, 200, { ok: true, config: dl().setConfig(p) });
      }
      if (path === '/api/dl/pause-all' && req.method === 'POST') {
        return sendJSON(res, 200, { ok: true, items: dl().pauseAll() });
      }
      if (path === '/api/dl/resume-all' && req.method === 'POST') {
        return sendJSON(res, 200, { ok: true, items: dl().resumeAll() });
      }
      if (path === '/api/dl/start' && req.method === 'POST') {
        const raw = await reqBody(req, 256 * 1024, 8000);
        let p = {};
        try { p = JSON.parse(raw.toString('utf8') || '{}'); } catch (e) { return sendJSON(res, 400, { ok: false, error: 'bad json' }); }
        const item = await dl().start(p);
        return sendJSON(res, 200, { ok: true, item });
      }
      if (path === '/api/dl/reading' && req.method === 'POST') {
        const raw = await reqBody(req, 1024 * 1024, 10000);
        let p = {};
        try { p = JSON.parse(raw.toString('utf8') || '{}'); } catch (e) { return sendJSON(res, 400, { ok: false, error: 'bad json' }); }
        const item = await dl().startReading(p);
        return sendJSON(res, 200, { ok: true, item });
      }
      if (path === '/api/dl/book' && req.method === 'POST') {
        const raw = await reqBody(req, 256 * 1024, 8000);
        let p = {};
        try { p = JSON.parse(raw.toString('utf8') || '{}'); } catch (e) { return sendJSON(res, 400, { ok: false, error: 'bad json' }); }
        const item = await dl().startBook(p);
        return sendJSON(res, 200, { ok: true, item });
      }
      if (path === '/api/dl/torrent' && req.method === 'POST') {
        const raw = await reqBody(req, 256 * 1024, 8000);
        let p = {};
        try { p = JSON.parse(raw.toString('utf8') || '{}'); } catch (e) { return sendJSON(res, 400, { ok: false, error: 'bad json' }); }
        const item = await dl().startTorrentDownload(p);
        return sendJSON(res, 200, { ok: true, item });
      }
      if (path === '/api/dl/probe' && req.method === 'POST') {
        const raw = await reqBody(req, 128 * 1024, 8000);
        let p = {}; try { p = JSON.parse(raw.toString('utf8') || '{}'); } catch (e) {}
        return sendJSON(res, 200, await dl().probeStreamForPicker(p));
      }
      if (path === '/api/dl/resolve' && req.method === 'POST') {
        const raw = await reqBody(req, 256 * 1024, 8000);
        let p = {}; try { p = JSON.parse(raw.toString('utf8') || '{}'); } catch (e) {}
        const resolveCtl = new AbortController();
        const onAbortClose = function () { if (!res.writableEnded) { try { resolveCtl.abort(); } catch (e) {} } };
        req.on('close', onAbortClose);
        res.on('close', onAbortClose);
        let resolved = null;
        try {
          resolved = await resolveDownloadableSource(Object.assign({}, p, { signal: resolveCtl.signal }));
        } finally {
          req.removeListener('close', onAbortClose);
          res.removeListener('close', onAbortClose);
        }
        if (res.writableEnded || res.destroyed) return;
        if (!resolved || !resolved.url) {
          return sendJSON(res, 200, { ok: false, error: 'No downloadable source found' });
        }
        return sendJSON(res, 200, resolved);
      }
      if (path === '/api/dl/cache-stream' && req.method === 'POST') {
        const raw = await reqBody(req, 256 * 1024, 8000);
        let p = {}; try { p = JSON.parse(raw.toString('utf8') || '{}'); } catch (e) {}
        const saved = recordSessionStream(p);
        if (dl() && typeof dl().setActiveMedia === 'function' && p && (p.title || p.seriesTitle)) {
          dl().setActiveMedia(p);
        }
        return sendJSON(res, 200, { ok: !!saved });
      }
      if (path === '/api/dl/active-media' && req.method === 'POST') {
        const raw = await reqBody(req, 64 * 1024, 5000);
        let p = {}; try { p = JSON.parse(raw.toString('utf8') || '{}'); } catch (e) {}
        const active = (dl() && typeof dl().setActiveMedia === 'function') ? dl().setActiveMedia(p && p.clear ? null : p) : null;
        return sendJSON(res, 200, { ok: true, active: active });
      }
      if (path === '/api/dl/pause' && req.method === 'POST') {
        const raw = await reqBody(req, 64 * 1024, 5000);
        let p = {}; try { p = JSON.parse(raw.toString('utf8') || '{}'); } catch (e) {}
        return sendJSON(res, 200, { ok: true, item: dl().pause(p.id) });
      }
      if (path === '/api/dl/resume' && req.method === 'POST') {
        const raw = await reqBody(req, 64 * 1024, 5000);
        let p = {}; try { p = JSON.parse(raw.toString('utf8') || '{}'); } catch (e) {}
        return sendJSON(res, 200, { ok: true, item: dl().resume(p.id) });
      }
      if (path === '/api/dl/cancel' && req.method === 'POST') {
        const raw = await reqBody(req, 64 * 1024, 5000);
        let p = {}; try { p = JSON.parse(raw.toString('utf8') || '{}'); } catch (e) {}
        return sendJSON(res, 200, { ok: true, item: dl().cancel(p.id) });
      }
      if (path === '/api/dl/delete' && req.method === 'POST') {
        const raw = await reqBody(req, 64 * 1024, 5000);
        let p = {}; try { p = JSON.parse(raw.toString('utf8') || '{}'); } catch (e) {}
        return sendJSON(res, 200, { ok: !!dl().remove(p.id) });
      }
      if (path === '/api/sniff' && req.method === 'GET') {
        return sendJSON(res, 200, { ok: true, items: dl().sniffList() });
      }
      if (path === '/api/sniff/add' && req.method === 'POST') {
        const raw = await reqBody(req, 128 * 1024, 5000);
        let p = {}; try { p = JSON.parse(raw.toString('utf8') || '{}'); } catch (e) {}
        return sendJSON(res, 200, { ok: true, item: dl().sniff(p.url, p) });
      }
      if (path === '/api/sniff/clear' && req.method === 'POST') {
        dl().sniffClear();
        return sendJSON(res, 200, { ok: true });
      }
      return sendJSON(res, 404, { ok: false, error: 'unknown download route' });
    } catch (e) {
      return sendJSON(res, 500, { ok: false, error: String((e && e.message) || e) });
    }
  }

  /* Books & PDFs aggregator (OceanofPDF, ReadAnyBook, PDF Drive, PDF Room). */
  if (path === '/api/books/browse' && req.method === 'GET') {
    try {
      const books = require('./books');
      const out = await books.browse({
        source: u.searchParams.get('source') || 'all',
        category: u.searchParams.get('category') || '',
        q: u.searchParams.get('q') || '',
        page: u.searchParams.get('page') || 1,
        adult: u.searchParams.get('adult') || '0'
      });
      return sendJSON(res, 200, out);
    } catch (e) {
      return sendJSON(res, 500, { ok: false, error: String((e && e.message) || e), items: [] });
    }
  }
  if (path === '/api/books/detail' && req.method === 'GET') {
    try {
      const books = require('./books');
      const out = await books.detail({
        source: u.searchParams.get('source') || 'pdfroom',
        url: u.searchParams.get('url') || '',
        adult: u.searchParams.get('adult') || '0'
      });
      return sendJSON(res, 200, Object.assign({ ok: true }, out));
    } catch (e) {
      return sendJSON(res, (e && e.restricted) ? 403 : 500, { ok: false, error: String((e && e.message) || e) });
    }
  }
  if (path === '/api/books/file' && req.method === 'GET') {
    try {
      const books = require('./books');
      const got = await books.resolveAndFetchBook({
        source: u.searchParams.get('source') || 'pdfroom',
        url: u.searchParams.get('url') || '',
        format: u.searchParams.get('format') || 'pdf',
        title: u.searchParams.get('title') || '',
        adult: u.searchParams.get('adult') === '1',
        allowFallback: u.searchParams.get('fallback') === '1'
      });
      if (got.format === 'html' && Array.isArray(got.chapters) && u.searchParams.get('download') !== '1') {
        return sendJSON(res, 200, { ok: true, format: 'html', title: got.title, chapters: got.chapters });
      }
      const dlMode = u.searchParams.get('download') === '1';
      const safeSlug = String(got.title || 'book').replace(/[^a-z0-9._-]+/gi, '_') + '.' + (got.format || 'pdf');
      res.writeHead(200, {
        'Content-Type': got.mime || 'application/pdf',
        'Content-Length': got.buf.length,
        'Content-Disposition': (dlMode ? 'attachment' : 'inline') + '; filename="' + safeSlug + '"',
        'X-Book-Format': String(got.format || 'pdf'),
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*'
      });
      return res.end(got.buf);
    } catch (e) {
      return sendJSON(res, 422, { ok: false, error: String((e && e.message) || e) });
    }
  }
  if (path === '/api/books/verify' && req.method === 'POST') {
    try {
      const books = require('./books');
      let p = {};
      try {
        const raw = await reqBody(req, 32 * 1024, 5000);
        p = JSON.parse(raw.toString('utf8') || '{}');
      } catch (e) {}
      const src = String(u.searchParams.get('source') || p.source || 'oceanofpdf').toLowerCase().trim();
      const adult = (u.searchParams.get('adult') || String(p.adult || '0')) === '1' ? '1' : '0';
      const verifyUrl = books.verifyUrlFor(src);
      if (typeof global.__superboxVerifyBookSource !== 'function') {
        return sendJSON(res, 200, { ok: false, verified: false, source: src, verifyUrl, error: 'Verification window unavailable' });
      }
      const out = await global.__superboxVerifyBookSource(src);
      const reply = Object.assign({ source: src, verifyUrl }, out || {});
      delete reply.html;
      if (out && out.cookies) {
        try {
          const ckHost = new URL(out.finalUrl || verifyUrl).hostname.toLowerCase();
          COOKJAR.set(ckHost, String(out.cookies));
        } catch (e) {}
      }
      if (out && out.verified && out.html) {
        const ingested = books.ingestVerifiedHtml(src, out.html, out.finalUrl || verifyUrl, { adult });
        reply.items = ingested.items || [];
        reply.count = ingested.count || 0;
      } else if (out && out.verified) {
        books.clearCache(src);
      }
      return sendJSON(res, 200, reply);
    } catch (e) {
      return sendJSON(res, 500, { ok: false, error: String((e && e.message) || e) });
    }
  }
  if (path === '/api/books/session-info' && req.method === 'GET') {
    try {
      if (typeof global.__superboxBooksSessionInfo !== 'function') {
        return sendJSON(res, 200, { ok: false, error: 'Books session info unavailable' });
      }
      const info = await global.__superboxBooksSessionInfo(u.searchParams.get('probe') === '1');
      return sendJSON(res, 200, Object.assign({ ok: true }, info || {}));
    } catch (e) {
      return sendJSON(res, 500, { ok: false, error: String((e && e.message) || e) });
    }
  }
  if (path === '/api/books/prepare' && req.method === 'POST') {
    try {
      const books = require('./books');
      const raw = await reqBody(req, 128 * 1024, 8000);
      let p = {};
      try { p = JSON.parse(raw.toString('utf8') || '{}'); } catch (e) {}
      const out = await books.prepareBook({
        source: p.source || u.searchParams.get('source') || 'pdfroom',
        url: p.url || u.searchParams.get('url') || '',
        title: p.title || '',
        format: p.format || 'pdf',
        adult: !!p.adult
      });
      return sendJSON(res, 200, out);
    } catch (e) {
      return sendJSON(res, 400, { ok: false, error: String((e && e.message) || e) });
    }
  }
  if (path.startsWith('/api/books/status/') && req.method === 'GET') {
    try {
      const books = require('./books');
      const jobId = path.slice('/api/books/status/'.length);
      const st = books.getBookJobStatus(jobId);
      if (!st) return sendJSON(res, 404, { ok: false, error: 'Book prepare job not found' });
      return sendJSON(res, 200, st);
    } catch (e) {
      return sendJSON(res, 500, { ok: false, error: String((e && e.message) || e) });
    }
  }
  if (path.startsWith('/api/books/stream/') && (req.method === 'GET' || req.method === 'HEAD')) {
    try {
      const books = require('./books');
      const fsMod = require('fs');
      const streamId = path.slice('/api/books/stream/'.length);
      const info = books.getCachedFileInfo(streamId);
      if (!info || (!info.filePath && !info.remoteUrl)) {
        return sendJSON(res, 404, { ok: false, error: 'Cached book stream not found' });
      }
      const mimeType = info.mimeType || 'application/pdf';
      const range = req.headers.range;

      if (info.filePath) {
        const st = fsMod.statSync(info.filePath);
        const total = st.size;
        if (range) {
          const rm = String(range).match(/bytes=(\d*)-(\d*)/i);
          if (rm) {
            let start = rm[1] === '' ? Math.max(0, total - Number(rm[2] || 0)) : Number(rm[1]);
            let end = rm[1] === '' ? total - 1 : (rm[2] === '' ? total - 1 : Number(rm[2]));
            start = Math.max(0, Math.min(total - 1, start));
            end = Math.max(start, Math.min(total - 1, end));
            res.writeHead(206, {
              'Content-Type': mimeType,
              'Content-Length': (end - start) + 1,
              'Content-Range': 'bytes ' + start + '-' + end + '/' + total,
              'Accept-Ranges': 'bytes',
              'Cache-Control': 'no-store',
              'Access-Control-Allow-Origin': '*',
              'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, Content-Type'
            });
            if (req.method === 'HEAD') return res.end();
            const rs = fsMod.createReadStream(info.filePath, { start, end });
            rs.on('error', () => { try { res.destroy(); } catch (e) {} });
            rs.pipe(res);
            return;
          }
        }
        res.writeHead(200, {
          'Content-Type': mimeType,
          'Content-Length': total,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store',
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, Content-Type'
        });
        if (req.method === 'HEAD') return res.end();
        const rs = fsMod.createReadStream(info.filePath);
        rs.on('error', () => { try { res.destroy(); } catch (e) {} });
        rs.pipe(res);
        return;
      }

      // Remote HTTP 206 byte-range proxy for large PDFs (> 6 MB)
      const total = Number(info.bytes) || 0;
      if (req.method === 'HEAD') {
        res.writeHead(200, {
          'Content-Type': mimeType,
          'Content-Length': total,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store',
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, Content-Type'
        });
        return res.end();
      }
      if (range && total > 0 && typeof global.__superboxBooksFetch === 'function') {
        const rm = String(range).match(/bytes=(\d*)-(\d*)/i);
        if (rm) {
          let start = rm[1] === '' ? Math.max(0, total - Number(rm[2] || 0)) : Number(rm[1]);
          let end = rm[1] === '' ? total - 1 : (rm[2] === '' ? Math.min(total - 1, start + 524287) : Number(rm[2]));
          start = Math.max(0, Math.min(total - 1, start));
          end = Math.max(start, Math.min(total - 1, end));
          const got = await global.__superboxBooksFetch(info.remoteUrl, {
            referer: info.referer || info.remoteUrl,
            headers: { 'Range': 'bytes=' + start + '-' + end },
            timeoutMs: 25000
          });
          if (!got || !got.ok || !got.buf) return sendJSON(res, 502, { ok: false, error: 'Upstream range failed' });
          const outBuf = got.status === 206 ? got.buf : got.buf.subarray(start, end + 1);
          const actualEnd = start + outBuf.length - 1;
          res.writeHead(206, {
            'Content-Type': mimeType,
            'Content-Length': outBuf.length,
            'Content-Range': 'bytes ' + start + '-' + actualEnd + '/' + total,
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'no-store',
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, Content-Type'
          });
          return res.end(outBuf);
        }
      }
      if (typeof global.__superboxBooksOpenStream === 'function') {
        const ac = new AbortController();
        const onClose = () => { try { ac.abort(); } catch (e) {} };
        req.on('close', onClose);
        const up = await global.__superboxBooksOpenStream(info.remoteUrl, { referer: info.referer || info.remoteUrl, signal: ac.signal });
        if (!up || !up.ok || !up.body) return sendJSON(res, 502, { ok: false, error: 'Upstream stream failed' });
        res.writeHead(200, {
          'Content-Type': mimeType,
          'Content-Length': total || Number(up.headers['content-length'] || 0) || 0,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store',
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, Content-Type'
        });
        const reader = up.body.getReader();
        try {
          while (!res.writableEnded && !res.destroyed) {
            const ch = await reader.read();
            if (ch.done) break;
            if (!res.write(Buffer.from(ch.value))) {
              await new Promise((r) => res.once('drain', r));
            }
          }
        } catch (e) {} finally {
          req.removeListener('close', onClose);
          try { await reader.cancel(); } catch (e) {}
          if (!res.writableEnded) res.end();
        }
        return;
      }
      return sendJSON(res, 502, { ok: false, error: 'Stream helper unavailable' });
    } catch (e) {
      return sendJSON(res, 500, { ok: false, error: String((e && e.message) || e) });
    }
  }
  if (path === '/api/books/epub' && req.method === 'GET') {
    try {
      const books = require('./books');
      const offlineId = String(u.searchParams.get('offlineId') || '').replace(/[^a-f0-9]/gi, '');
      const cacheId = String(u.searchParams.get('cacheId') || '').replace(/[^a-f0-9]/gi, '');
      let buf = null, title = 'EPUB Book', chapters = [];
      if (offlineId) {
        const it = dl().get(offlineId);
        if (!it || it.kind !== 'book') return sendJSON(res, 404, { ok: false, error: 'Offline book not found' });
        const fsp = require('fs').promises;
        const pth = require('path');
        const chapJsonPath = pth.join(dl().ROOT, it.id, 'chapters.json');
        title = it.title || title;
        try {
          const rawChap = await fsp.readFile(chapJsonPath, 'utf8');
          const parsed = JSON.parse(rawChap);
          if (Array.isArray(parsed) && parsed.length) chapters = parsed;
        } catch (e) {}
        if (!chapters.length) {
          const ext = dl().extFor(it);
          const fpath = pth.join(dl().ROOT, it.id, 'media' + (ext === '.epub' ? '.epub' : ext === '.html' ? '.html' : '.pdf'));
          buf = await fsp.readFile(fpath);
        }
      } else if (cacheId) {
        const cInfo = books.getCachedFileInfo(cacheId);
        if (!cInfo) return sendJSON(res, 404, { ok: false, error: 'Cached EPUB not found' });
        title = cInfo.title || title;
        if (cInfo.chaptersPath) {
          const parsed = JSON.parse(await require('fs').promises.readFile(cInfo.chaptersPath, 'utf8'));
          if (Array.isArray(parsed)) chapters = parsed;
        } else if (cInfo.filePath) {
          buf = await require('fs').promises.readFile(cInfo.filePath);
        }
      } else {
        const got = await books.resolveAndFetchBook({
          source: u.searchParams.get('source') || 'oceanofpdf',
          url: u.searchParams.get('url') || '',
          format: u.searchParams.get('format') || 'epub',
          title: u.searchParams.get('title') || '',
          adult: u.searchParams.get('adult') === '1'
        });
        buf = got.buf;
        title = got.title || title;
        if (got.format === 'html' && Array.isArray(got.chapters)) chapters = got.chapters;
      }
      if (!chapters.length && buf) {
        chapters = books.parseEpubChapters(buf);
      }
      return sendJSON(res, 200, { ok: chapters.length > 0, title, chapters });
    } catch (e) {
      return sendJSON(res, 422, { ok: false, error: String((e && e.message) || e), chapters: [] });
    }
  }

  /* Aggregated multi-source Free Public Live TV API (paginated, family-filtered). */
  if (path === '/api/livetv/channels' && req.method === 'GET') {
    try {
      const livetv = require('./livetv');
      const out = await livetv.queryChannels({
        country: u.searchParams.get('country') || '',
        category: u.searchParams.get('category') || '',
        q: u.searchParams.get('q') || '',
        page: u.searchParams.get('page') || 1,
        limit: u.searchParams.get('limit') || 60
      });
      return sendJSON(res, 200, out);
    } catch (e) {
      return sendJSON(res, 500, { ok: false, error: String((e && e.message) || e), channels: [] });
    }
  }

  if (path === '/ping'){ res.writeHead(200, {'Content-Type':'application/json','Cache-Control':'no-store'}); return res.end(JSON.stringify({ ok: true, alt: ALT_OK ? ('127.0.0.2:' + LIVE_PORT) : '' })); }
  /* Session cookie sync: the real browser pushes clearance cookies here so
     Node-side grabs of challenge-protected hosts look like the same client. */
  if (path === '/ck' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 262144) req.destroy(); });
    req.on('end', () => {
      try {
        const j = JSON.parse(body || '{}');
        if (j && j.host && j.cookie) COOKJAR.set(String(j.host).toLowerCase(), String(j.cookie));
      } catch (e) {}
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end('{"ok":true}');
    });
    return;
  }
  if (path === '/enhance.js'){ res.writeHead(200, {'Content-Type':'text/javascript; charset=utf-8','Cache-Control':'no-cache'}); return res.end(ENHANCER); }

  /* ---- SuperBox Shield control plane ------------------------------------
     status: current tunnel + real egress country
     ensure: bring the tunnel up (optionally pinned to a region)
     switch: reconnect through a different regional endpoint profile
     reconnect: hard restart of the local proxy process */
  if (path === '/vpn/status' || path === '/vpn/switch' || path === '/vpn/reconnect' ||
      path === '/vpn/ensure' || path === '/vpn/off' || path === '/vpn/on' || path === '/vpn/ping') {
    const v = shield();
    const send = function (code, obj) {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    if (!v) return send(503, { ok: false, state: 'unavailable', error: 'Shield core is not running in this process' });
    try {
      const region = u.searchParams.get('region') || u.searchParams.get('r') || '';
      if (path === '/vpn/off') return send(200, await v.manualOff());
      if (path === '/vpn/on') return send(200, await v.manualOn(region || v.preferred || 'auto'));
      if (path === '/vpn/ping') {
        const p = await v.pingNow();
        return send(200, Object.assign({}, p, { status: v.status() }));
      }
      if (path === '/vpn/switch') return send(200, await v.switchRegion(region || 'auto'));
      if (path === '/vpn/reconnect') {
        const keep = region || v.region || 'auto';
        v.stopSync();
        return send(200, await v.start(keep));
      }
      if (path === '/vpn/ensure') return send(200, await v.ensure(region || 'auto'));
      return send(200, v.status());
    } catch (e) {
      let st = null;
      try { st = v.status(); } catch (e2) {}
      return send(500, { ok: false, state: 'error', error: String((e && e.message) || e), status: st });
    }
  }

  /* ---- Local ONNX / TF-IDF AI Recommendation Service --------------------
     Strictly partitioned ('safe' vs 'isolated') semantic similarity engine. */
  if (path === '/api/ai/status' || path === '/api/ai/index' || path === '/api/ai/similar' || path === '/api/ai/search' || path === '/api/ai/abort' || path === '/api/ai/release') {
    const sendAi = function (code, obj) {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    try {
      if (path === '/api/ai/status') return sendAi(200, aiRecommend.status());
      if (path === '/api/ai/abort') return sendAi(200, { ok: true, gen: aiRecommend.abortActive() });
      if (path === '/api/ai/release') return sendAi(200, Object.assign({ ok: true }, aiRecommend.releaseIdleMemory(true)));
      if (path === '/api/ai/index' && req.method === 'POST') {
        const raw = await reqBody(req, 512 * 1024, 8000);
        let parsed = {};
        try { parsed = JSON.parse(raw.toString('utf8') || '{}'); } catch (e) { return sendAi(400, { ok: false, error: 'invalid json' }); }
        const stNow = aiRecommend.status();
        if (stNow && stNow.onDemand && !parsed.userAction) {
          return sendAi(200, { ok: true, skipped: true, onDemand: true });
        }
        const items = Array.isArray(parsed.items) ? parsed.items.slice(0, stNow && stNow.onDemand ? 48 : 400) : [];
        const partition = parsed.partition === 'isolated' ? 'isolated' : 'safe';
        const out = await aiRecommend.indexItems(items, partition);
        return sendAi(200, Object.assign({ ok: true }, out));
      }
      if (path === '/api/ai/similar') {
        let seed = {};
        let partition = 'safe';
        let limit = 16;
        let candidates = null;
        if (req.method === 'POST') {
          const raw = await reqBody(req, 512 * 1024, 8000);
          let parsed = {};
          try { parsed = JSON.parse(raw.toString('utf8') || '{}'); } catch (e) { return sendAi(400, { ok: false, error: 'invalid json' }); }
          seed = parsed.seed && typeof parsed.seed === 'object' ? parsed.seed : {};
          partition = parsed.partition === 'isolated' ? 'isolated' : 'safe';
          limit = Math.max(4, Math.min(24, Number(parsed.limit) || 16));
          if (Array.isArray(parsed.candidates)) candidates = parsed.candidates.slice(0, 300);
        } else {
          partition = u.searchParams.get('partition') === 'isolated' ? 'isolated' : 'safe';
          limit = Math.max(4, Math.min(24, Number(u.searchParams.get('limit')) || 16));
          seed = {
            t: u.searchParams.get('title') || '',
            overview: u.searchParams.get('overview') || '',
            genres: (u.searchParams.get('genres') || '').split(',').filter(Boolean),
            tags: (u.searchParams.get('tags') || '').split(',').filter(Boolean),
            cast: (u.searchParams.get('cast') || '').split(',').filter(Boolean),
            tmdb: u.searchParams.get('tmdb') || undefined,
            mt: u.searchParams.get('mt') || undefined
          };
        }
        const out = await aiRecommend.querySimilar(seed, { partition: partition, limit: limit, candidates: candidates });
        return sendAi(200, out);
      }
      if (path === '/api/ai/search') {
        let query = '';
        let partition = 'safe';
        let scope = '';
        let limit = 24;
        let candidates = null;
        if (req.method === 'POST') {
          const raw = await reqBody(req, 768 * 1024, 9000);
          let parsed = {};
          try { parsed = JSON.parse(raw.toString('utf8') || '{}'); } catch (e) { return sendAi(400, { ok: false, error: 'invalid json' }); }
          query = String(parsed.query || '').slice(0, 240);
          partition = parsed.partition === 'isolated' ? 'isolated' : 'safe';
          scope = String(parsed.scope || '').slice(0, 24);
          limit = Math.max(4, Math.min(40, Number(parsed.limit) || 24));
          if (Array.isArray(parsed.candidates)) candidates = parsed.candidates.slice(0, 300);
        } else {
          query = u.searchParams.get('q') || '';
          partition = u.searchParams.get('partition') === 'isolated' ? 'isolated' : 'safe';
          scope = u.searchParams.get('scope') || '';
          limit = Math.max(4, Math.min(40, Number(u.searchParams.get('limit')) || 24));
        }
        const out = await aiRecommend.queryText(query, { partition: partition, scope: scope, limit: limit, candidates: candidates });
        return sendAi(200, out);
      }
      return sendAi(405, { ok: false, error: 'method not allowed' });
    } catch (e) {
      return sendAi(500, { ok: false, error: String((e && e.message) || e).slice(0, 120) });
    }
  }

  /* Catalogue cache hit: Home/Movies/Series/Web Series/18+ rows, episode
     maps and proxied catalogue pages are returned before any upstream
     request is made. */
  if (req.method === 'GET' && isCatalogPath(path)) {
    const hit = getCatalogCached(req.url);
    if (hit) {
      res.writeHead(hit.status, Object.assign({}, hit.headers, { 'X-Catalog-Cache': 'HIT' }));
      return res.end(hit.body);
    }
  }

  /* Server-side Multi-Source Torrent Search, Streaming, Remux & Debrid API */
  if (path.startsWith('/api/torrent/') || path === '/api/settings/torrents') {
    const tCfg = require('./torrent/config');
    const tSearch = require('./torrent/search');
    const tEng = require('./torrent/engine');
    tEng.setServerPort(LIVE_PORT);

    try {
      if (path === '/api/settings/torrents' && req.method === 'GET') {
        return sendJSON(res, 200, Object.assign({ ok: true }, tCfg.getPublicSummary()));
      }
      if (path === '/api/settings/torrents' && req.method === 'POST') {
        const raw = await reqBody(req, 64 * 1024, 5000);
        let p = {}; try { p = JSON.parse(raw.toString('utf8') || '{}'); } catch (e) {}
        return sendJSON(res, 200, Object.assign({ ok: true }, tCfg.updateConfig(p)));
      }
      if (path === '/api/torrent/search' && req.method === 'GET') {
        const out = await tSearch.searchTorrents({
          q: u.searchParams.get('q') || '',
          type: u.searchParams.get('type') || 'all',
          year: u.searchParams.get('year') || '',
          imdbId: u.searchParams.get('imdbId') || '',
          tmdbId: u.searchParams.get('tmdbId') || '',
          season: u.searchParams.get('season'),
          episode: u.searchParams.get('episode'),
          sort: u.searchParams.get('sort') || 'seeders',
          source: u.searchParams.get('source') || '',
          bypassCache: u.searchParams.get('fresh') === '1'
        });
        return sendJSON(res, 200, out);
      }
      if (path === '/api/torrent/play' && req.method === 'POST') {
        const raw = await reqBody(req, 128 * 1024, 8000);
        let p = {}; try { p = JSON.parse(raw.toString('utf8') || '{}'); } catch (e) {}
        const st = await tEng.startPlay(p);
        return sendJSON(res, 200, st);
      }
      if (path.startsWith('/api/torrent/play/')) {
        const hashOrTok = decodeURIComponent(path.slice('/api/torrent/play/'.length));
        if (req.method === 'DELETE') {
          const stopped = tEng.stopByInfohash(hashOrTok);
          return sendJSON(res, 200, { ok: true, stopped });
        }
        if (req.method === 'GET') {
          const st = await tEng.startPlay({
            infohash: hashOrTok,
            magnet: u.searchParams.get('magnet') || '',
            torrentUrl: u.searchParams.get('torrentUrl') || '',
            fileIdx: u.searchParams.get('fileIdx') != null ? Number(u.searchParams.get('fileIdx')) : null,
            season: u.searchParams.get('season') != null ? Number(u.searchParams.get('season')) : null,
            episode: u.searchParams.get('episode') != null ? Number(u.searchParams.get('episode')) : null,
            title: u.searchParams.get('title') || ''
          });
          return sendJSON(res, 200, st);
        }
      }
      if (path.startsWith('/api/torrent/status/') && req.method === 'GET') {
        const tok = decodeURIComponent(path.slice('/api/torrent/status/'.length));
        const wantsSse = u.searchParams.get('sse') === '1' || /text\/event-stream/i.test(String(req.headers.accept || ''));
        if (wantsSse) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive'
          });
          let closed = false;
          const push = () => {
            if (closed || res.writableEnded) return;
            const st = tEng.getStatus(tok) || { ok: false, state: 'missing' };
            res.write(`data: ${JSON.stringify(st)}\n\n`);
            if (!st.ok || st.state === 'error' || st.state === 'missing') {
              clearInterval(iv);
              try { res.end(); } catch (e) {}
            }
          };
          const iv = setInterval(push, 600);
          res.on('close', () => { closed = true; clearInterval(iv); });
          push();
          return;
        }
        const st = tEng.getStatus(tok);
        if (!st) return sendJSON(res, 404, { ok: false, state: 'missing' });
        return sendJSON(res, 200, st);
      }
      if (path.startsWith('/api/torrent/stream/') && (req.method === 'GET' || req.method === 'HEAD')) {
        const tok = decodeURIComponent(path.slice('/api/torrent/stream/'.length));
        return await tEng.serveStream(tok, req, res, { forceRaw: false });
      }
      if (path.startsWith('/api/torrent/raw/') && (req.method === 'GET' || req.method === 'HEAD')) {
        const tok = decodeURIComponent(path.slice('/api/torrent/raw/'.length));
        return await tEng.serveStream(tok, req, res, { forceRaw: true });
      }
      return sendJSON(res, 404, { ok: false, error: 'unknown torrent route' });
    } catch (e) {
      return sendJSON(res, 500, { ok: false, error: String((e && e.message) || e) });
    }
  }

  /* Reachability gate: server-side fetch used to test candidate player URLs
     BEFORE Chromium ever touches them. Dead domains, DNS failures and bad
     certificates are dropped here in Node - the app window never requests
     them, so the terminal stays free of ERR_NAME_NOT_RESOLVED / ERR_CERT_*. */
  if (path === '/probe') {
    const t0 = Date.now();
    const jout = function (o) { res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
    if (!t) return jout({ reach: false, err: 'no url' });
    try {
      const r = await grab(t, undefined, undefined, undefined, 10000);
      const buf = Buffer.from(await r.arrayBuffer());
      return jout({ reach: true, status: r.status, size: buf.length, ms: Date.now() - t0 });
    } catch (e) {
      return jout({ reach: false, status: 0, size: 0, err: String((e && e.message) || e).slice(0, 120) });
    }
  }

  if (path === '/server' || path === '/srv' || path === '/format') {
    const tmdbId = u.searchParams.get('tmdb') || u.searchParams.get('id') || '';
    const imdbId = u.searchParams.get('imdb') || '';
    const s = u.searchParams.get('season') || u.searchParams.get('s') || '1';
    const e = u.searchParams.get('episode') || u.searchParams.get('e') || '1';
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ tmdb: tmdbId, imdb: imdbId, season: Number(s), episode: Number(e), s1e1: 's' + s + 'e' + e, format: 'season=' + s + '&episode=' + e }));
  }

  /* Tube search / trending / clean stream resolution. */
  if (path === '/yt/search') {
    const q = u.searchParams.get('q') || '';
    const limit = Math.max(1, Math.min(50, Number(u.searchParams.get('limit')) || 30));
    try {
      const items = await ytSearch(q, limit);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ ok: true, items: items }));
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ ok: false, items: [], error: String((e && e.message) || e).slice(0, 120) }));
    }
  }
  if (path === '/yt/trending') {
    const limit = Math.max(1, Math.min(50, Number(u.searchParams.get('limit')) || 30));
    try {
      const items = await ytTrending(limit);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ ok: true, items: items }));
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ ok: false, items: [], error: String((e && e.message) || e).slice(0, 120) }));
    }
  }
  if (path === '/yt/stream') {
    const id = u.searchParams.get('id') || '';
    try {
      const st = await ytStream(id);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify(st));
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ ok: false, error: String((e && e.message) || e).slice(0, 120) }));
    }
  }

  /* Full or active-season episode map for a TMDB show (/eps or /api/episodes) -
     cached per (provider, id, season) so 1000+ ep & multi-season shows load fast. */
  if (path === '/eps' || path === '/api/episodes') {
    const id = u.searchParams.get('tmdb') || u.searchParams.get('id') || '';
    const se = u.searchParams.get('se') || u.searchParams.get('season');
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    if (!id) return res.end('{"ok":false,"seasons":[]}');
    try {
      const v = await within(20000, function () { return tmdbEpisodes(id, se); }, null);
      const body = JSON.stringify(v || { ok: false, seasons: [] });
      if (v && v.ok !== false) {
        setCatalogCached(req.url, 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, body, CATALOG_TTL);
      }
      if (se != null && !EPS_CACHE.has(String(id).trim())) {
        setTimeout(function () { tmdbEpisodes(id, null).catch(function () {}); }, 25).unref();
      }
      return res.end(body);
    } catch (e) {
      return res.end('{"ok":false,"seasons":[]}');
    }
  }

  /* Huangguo AI-drama episode map: the video page's flight payload lists every
     AVAILABLE episode with its direct MP4. The picker reads this BEFORE any
     playback, so Episode 1 and every later episode are on screen while the
     universal "series never autoplay" rule is enforced. */
  if (path === '/ai/eps') {
    const pg = u.searchParams.get('url') || '';
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    if (!/^https?:\/\//i.test(pg)) return res.end('{"ok":false,"episodes":[]}');
    const hit = AI_EPS_CACHE.get(pg);
    if (hit && Date.now() - hit.t < 600000) return res.end(hit.body);
    const out = await within(18000, async function () {
      const r = await grab(pg, undefined, undefined, undefined, 15000);
      const html = r && r.ok ? await r.text() : '';
      const eps = (hgEpisodes(html) || []).map(function (x) {
        return { ep: x.n, title: x.t, url: x.url, direct: true };
      });
      return { ok: eps.length > 0, episodes: eps };
    }, { ok: false, episodes: [] });
    try {
      const body = JSON.stringify(out);
      if (out && out.episodes && out.episodes.length) {
        AI_EPS_CACHE.set(pg, { t: Date.now(), body: body });
        setCatalogCached(req.url, 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, body, CATALOG_TTL);
        if (AI_EPS_CACHE.size > 60) {
          const now = Date.now();
          for (const [k, v] of AI_EPS_CACHE) { if (now - v.t > 600000) AI_EPS_CACHE.delete(k); }
        }
      }
      return res.end(body);
    } catch (e) { return res.end('{"ok":false,"episodes":[]}'); }
  }

  /* JAV catalogue feed (123av SSR rows / search). Answers in ONE bounded
     upstream fetch, so the 18+ JAV rows can never sit on "Loading..." again;
     the JSON is catalogue-cached for the vault's revisit window. */
  if (path === '/jav') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    const items = await within(16000, function () {
      return javFeed(u.searchParams.get('row') || 'new', u.searchParams.get('q') || '');
    }, []);
    try {
      const body = JSON.stringify({ ok: Array.isArray(items), items: items || [] });
      setCatalogCached(req.url, 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, body, items && items.length ? CATALOG_TTL : 60 * 1000);
      return res.end(body);
    } catch (e) {
      return res.end('{"ok":false,"items":[]}');
    }
  }

  /* JAV episode map: 123av's player payload, plus the guaranteed Episode 1
     (the video page itself). The picker reads this BEFORE playback, so even a
     one-part JAV video waits for an explicit episode click. */
  if (path === '/jav/eps') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    const pg = u.searchParams.get('url') || '';
    if (!/^https?:\/\/(?:www\.)?123av\.com\/en\/v\//i.test(pg)) return res.end('{"ok":false,"episodes":[]}');
    const hit = JAV_EPS_CACHE.get(pg);
    if (hit && Date.now() - hit.t < 600000) return res.end(hit.body);
    const out = await within(14000, async function () {
      const r = await grab(pg, JAV_BASE + '/', undefined, undefined, 12000);
      const html = r && r.ok ? await r.text() : '';
      if (!html) return { ok: false, episodes: [] };
      const eps = javPageEps(html, pg).map(function (x) {
        return { ep: x.n, title: x.t || ('Episode ' + x.n), url: x.url, direct: false };
      });
      return { ok: eps.length > 0, episodes: eps };
    }, { ok: false, episodes: [] });
    const body = JSON.stringify(out);
    if (out && out.episodes && out.episodes.length) {
      JAV_EPS_CACHE.set(pg, { t: Date.now(), body: body });
      setCatalogCached(req.url, 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, body, CATALOG_TTL);
      if (JAV_EPS_CACHE.size > 60) {
        const now = Date.now();
        for (const [k, v] of JAV_EPS_CACHE) { if (now - v.t > 600000) JAV_EPS_CACHE.delete(k); }
      }
    }
    return res.end(body);
  }

  /* Rule34 post feed (server-side, strictly deduped by post id / normalized
     media URL) - the animated vault rows read this before touching the DOM. */
  if (path === '/r34') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    try {
      const feed = await within(15000, function () {
        return r34Feed(u.searchParams.get('tags') || 'animated');
      }, { ok: false, posts: [] });
      const body = JSON.stringify(feed || { ok: false, posts: [] });
      if (feed && feed.ok && feed.posts && feed.posts.length) {
        setCatalogCached(req.url, 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, body, CATALOG_PAGE_TTL);
      }
      return res.end(body);
    } catch (e) { return res.end('{"ok":false,"posts":[]}'); }
  }

  /* ---- SuperBox catalogue / resolver -------------------------------------- */
  if (path === '/mb/home') {
    try {
      const body = await mbHomeBody();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=600' });
      return res.end(body);
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ code: 500, message: String((e && e.message) || e), data: null }));
    }
  }

  if (path === '/mb/trending') {
    const page = Math.max(1, Number(u.searchParams.get('page')) || 1);
    const perPage = Math.max(1, Math.min(60, Number(u.searchParams.get('perPage')) || 24));
    const tabId = u.searchParams.get('tabId') || '0';
    const key = 'tr:' + page + ':' + perPage + ':' + tabId;
    try {
      let body = mbCacheGet(MB_DETAIL_CACHE, key);
      if (!body) {
        const json = await mbGet('/subject/trending?page=' + page + '&perPage=' + perPage + '&tabId=' + encodeURIComponent(tabId));
        body = JSON.stringify(json);
        if (json && json.data) mbCacheSet(MB_DETAIL_CACHE, key, body, 300000);
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(body);
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ code: 500, message: String((e && e.message) || e), data: { subjectList: [] } }));
    }
  }

  if (path === '/mb/detail') {
    const sid = u.searchParams.get('subjectId') || '';
    const dp = u.searchParams.get('detailPath') || '';
    if (!sid || !dp) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end('{"code":400,"message":"missing subjectId/detailPath","data":null}');
    }
    const key = sid + ':' + dp;
    try {
      let body = mbCacheGet(MB_DETAIL_CACHE, key);
      if (!body) {
        const json = await mbDetailJson(sid, dp);
        body = JSON.stringify(json);
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(body);
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ code: 500, message: String((e && e.message) || e), data: null }));
    }
  }

  /* The play endpoint is the one that actually spends a signed CDN token. It
     answers only when the Referer is the subject's own detail page, so that
     referer is reconstructed here rather than trusted from the query. */
  if (path === '/mb/play') {
    const sid = u.searchParams.get('subjectId') || '';
    const dp = u.searchParams.get('detailPath') || '';
    const se = u.searchParams.get('se') || '0';
    const ep = u.searchParams.get('ep') || '0';
    if (!sid || !dp) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end('{"code":400,"message":"missing subjectId/detailPath","data":null}');
    }
    const key = sid + ':' + dp + ':' + se + ':' + ep;
    try {
      let body = mbCacheGet(MB_PLAY_CACHE, key);
      let json = null;
      if (body) {
        try { json = JSON.parse(body); } catch (e) {}
      }
      if (!json) {
        const fetchPlay = function (se2, ep2) {
          return mbGet('/subject/play?subjectId=' + encodeURIComponent(sid) +
            '&detailPath=' + encodeURIComponent(dp) + '&se=' + encodeURIComponent(se2) + '&ep=' + encodeURIComponent(ep2),
            mbDetailUrl(dp));
        };
        json = await fetchPlay(se, ep);
        /* A handful of catalogue rows carry the wrong se/ep base (0 for a
           series, 1 for a film). Only an EMPTY ladder triggers the alternate
           call - a real episode is never silently substituted. */
        if (!mbPlayable((json && json.data) || {})) {
          const alt = (String(se) === '0' && String(ep) === '0') ? [1, 1] : [0, 0];
          try {
            const j2 = await fetchPlay(alt[0], alt[1]);
            if (mbPlayable((j2 && j2.data) || {})) json = j2;
          } catch (e) {}
        }
        if (mbPlayable((json && json.data) || {})) mbCacheSet(MB_PLAY_CACHE, key, JSON.stringify(json), 45000);
      }
      let detail = null;
      try { detail = await mbDetailJson(sid, dp); } catch (e) {}
      json = json || { code: 500, message: 'play failed', data: null };
      json.sb = mbNormalizePlay(json, detail, sid, dp, se, ep);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify(json));
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ code: 500, message: String((e && e.message) || e), data: null }));
    }
  }

  if (path === '/mb/rec') {
    const sid = u.searchParams.get('subjectId') || '';
    const page = Math.max(1, Number(u.searchParams.get('page')) || 1);
    const perPage = Math.max(1, Math.min(40, Number(u.searchParams.get('perPage')) || 20));
    if (!sid) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end('{"code":400,"data":{"items":[]}}');
    }
    try {
      const json = await mbGet('/subject/detail-rec?subjectId=' + encodeURIComponent(sid) + '&page=' + page + '&perPage=' + perPage);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify(json));
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ code: 500, data: { items: [] } }));
    }
  }

  if (req.method === 'GET' && !req.headers.range) {
    const cached = getCached(req.url);
    if (cached) {
      res.writeHead(cached.status, Object.assign({}, cached.headers, { 'X-Cache': 'HIT' }));
      return res.end(cached.body);
    }
  }

  /* TMDB proxy - the renderer calls /tmdb/3/<endpoint>. The baked key is
     injected so callers need not send one. */
  if (path === '/tmdb' || path.indexOf('/tmdb/') === 0){
    const rest = path.slice('/tmdb'.length) + (u.search || '');
    let tgt;
    try { tgt = new URL('https://api.themoviedb.org' + (rest.charAt(0) === '/' ? rest : '/' + rest)); }
    catch (e) { res.writeHead(400, {'Content-Type':'application/json; charset=utf-8'}); return res.end('{"error":"bad tmdb path"}'); }
    if (!tgt.searchParams.get('api_key')) tgt.searchParams.set('api_key', TMDB_KEY);
    try {
      /* Non-blocking TMDB proxy: short AbortController timeout + disk cache +
         retry-with-backoff + graceful fallback so TMDB outages never block UI. */
      const isSeasonReq = /\/season\/\d+/i.test(tgt.pathname);
      const r = await tmdbClient.tmdbJson(tgt.href, { timeoutMs: isSeasonReq ? 8500 : 4200, retries: 2, allowFallback: true });
      const body = r.body;
      const cType = (r.headers && r.headers['content-type']) || 'application/json; charset=utf-8';
      const hdrs = {
        'Content-Type': cType,
        'X-Upstream-Status': String(r.status),
        'X-TMDB-Cache': (r.headers && r.headers['x-tmdb-cache']) || (r.cached ? 'HIT' : 'MISS')
      };
      if (r.fallback) hdrs['X-TMDB-Fallback'] = '1';
      if (r.status === 200 && !r.fallback) {
        setCached(req.url, r.status, hdrs, body);
        setCatalogCached(req.url, r.status, hdrs, body, CATALOG_TTL);
      }
      res.writeHead(r.status || 200, hdrs);
      return res.end(body);
    } catch (e) {
      const fb = tmdbClient.fallbackPayloadFor(tgt.href);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'X-TMDB-Fallback': '1' });
      return res.end(JSON.stringify(fb));
    }
  }

  /* Clean media extractor: resolves direct streams (.mp4/.m3u8/.webm) or an
     isolated player iframe URL - NEVER returns an ad-filled raw webpage. */
  if (path === '/extract') {
    const rawUrl = u.searchParams.get('url') || '';
    const rawTitle = u.searchParams.get('title') || '';
    let targetUrl = rawUrl;
    try { if (!/^https?:\/\//i.test(targetUrl)) targetUrl = decodeURIComponent(targetUrl); } catch (_) {}

    const jsonOut = function (o) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      try {
        if (o && o.ok !== false && (o.type === 'direct' || o.type === 'hls') && (o.file || o.play)) {
          EXTRACT_CACHE.set(cacheKey, { t: Date.now(), body: JSON.stringify(o) });
          if (EXTRACT_CACHE.size > 240) {
            const now = Date.now();
            for (const [k, v] of EXTRACT_CACHE) { if (now - v.t > EXTRACT_TTL) EXTRACT_CACHE.delete(k); }
            while (EXTRACT_CACHE.size > 240) EXTRACT_CACHE.delete(EXTRACT_CACHE.keys().next().value);
          }
        }
      } catch (e) {}
      return res.end(JSON.stringify(o));
    };
    const cacheKey = String(targetUrl || '') + '\n' + String(rawTitle || '');
    const cachedEx = EXTRACT_CACHE.get(cacheKey);
    if (cachedEx && Date.now() - cachedEx.t < EXTRACT_TTL) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Extract-Cache': 'HIT' });
      return res.end(cachedEx.body);
    }
    /* Attach a ready-to-play local proxy twin so the native <video> never
       fights upstream Referer / CORS / mixed-content rules. */
    const emit = function (o) {
      o.ok = o.ok !== false;
      if ((o.type === 'direct' || o.type === 'hls') && o.file) {
        o.file = String(o.file).replace(/\\\//g, '/');
        /* NEVER hand the player a stub/dummy clip (Eporner's "only available on
           Eporner" warning, placeholder files...). A stream that failed its
           session check fails loudly so the client re-extracts instead of
           showing a warning video. */
        if (EP_STUB_RE.test(o.file)) {
          delete o.file; delete o.play;
          o.ok = false;
          o.error = o.error || 'stub-stream';
          return jsonOut(o);
        }
        if (o.epv) {
          /* Eporner: the signed CDN only serves the real file to a request
             carrying the captured session cookie + eporner referer, so the
             stream is routed through the local /ep twin (206-capable) which
             replays both headers on EVERY byte-range request. */
          const epVid = String(o.epv);
          delete o.epv;
          o.file = 'http://127.0.0.1:' + LIVE_PORT + '/ep?vid=' + encodeURIComponent(epVid) + '&url=' + encodeURIComponent(o.file);
          o.native = true;
        } else if (/tapecontent\.net/i.test(o.file)) {
          o.play = 'http://127.0.0.1:' + LIVE_PORT + '/raw?url=' +
                   encodeURIComponent(o.file) + '&ref=' + encodeURIComponent('https://streamtape.com/') + '&ua=' + encodeURIComponent(UA);
        }
        else {
          /* A resolver can pin the exact upstream referer its CDN expects
             (Vidara/PixelDrain/StreamTape); otherwise the source page origin
             is the best generic guess. */
          let ref = String(o.ref || '');
          if (!ref) { try { ref = new URL(targetUrl).origin + '/'; } catch (e) {} }
          const exHdrs = Object.assign({}, o.headers || {});
          if (ref && !exHdrs.referer) exHdrs.referer = ref;
          if (!exHdrs.userAgent) exHdrs.userAgent = UA;
          const hid = registerProxyHeaders(exHdrs);
          o.play = 'http://127.0.0.1:' + LIVE_PORT + (o.type === 'hls' ? '/hls?url=' : '/raw?url=') +
                   encodeURIComponent(o.file) + '&ref=' + encodeURIComponent(ref) +
                   (exHdrs.origin ? '&origin=' + encodeURIComponent(exHdrs.origin) : '') +
                   '&ua=' + encodeURIComponent(exHdrs.userAgent) +
                   (hid ? '&hid=' + encodeURIComponent(hid) : '');
          if (hid) o.hid = hid;
          if (Object.keys(exHdrs).length) o.headers = exHdrs;
        }
        delete o.ref;
      }
      if (o.type === 'embed' && o.embed) o.embed = String(o.embed).replace(/\\\//g, '/');
      /* Sibling-episode ladder of the source page (series selector + Prev/Next
         in the player). Sanitized and capped here so the client always gets a
         clean, ordered array of playable page URLs. */
      if (Array.isArray(o.eps) && o.eps.length > 1) {
        o.eps = o.eps
          .filter(function (x) { return x && /^https?:/i.test(String(x.url || '')); })
          .slice(0, 2000)
          .map(function (x) { return { n: Number(x.n) || 0, s: Number(x.s) || 0, url: String(x.url), t: String(x.t || ''), d: x.d ? 1 : 0, cur: x.cur ? 1 : 0 }; });
        if (o.eps.length < 2) delete o.eps;
      } else { delete o.eps; }
      /* A page whose strip answered only as a single "next" link (no full
         ladder) still gets a two-step selector: the current page plus that
         next episode, instead of a lonesome Next button. */
      if (!Array.isArray(o.eps) && typeof o.next === 'string' && /^https?:/i.test(o.next) && targetUrl && /^https?:/i.test(targetUrl)) {
        const ck = normPageKey(targetUrl);
        if (ck && ck !== normPageKey(o.next)) {
          o.eps = [{ n: 1, s: 0, url: targetUrl, t: '' }, { n: 2, s: 0, url: o.next, t: '' }];
        }
      }
      /* The EXPLICIT episodes array the Web Series frontend binds to its
         Season/Episode selector: [{ ep, title, url }, ...]. `direct:true` tells
         the player the URL already IS the stream, so it plays it instead of
         resolving it like a page. Built from the same ladder, so the two
         shapes can never disagree. */
      if (Array.isArray(o.eps) && o.eps.length > 1) {
        o.episodes = o.eps.map(function (x, i) {
          const n = Number(x.n) || (i + 1);
          return {
            ep: n,
            title: String(x.t || ('Episode ' + n)),
            url: String(x.url),
            direct: !!x.d || /\.(?:mp4|webm|m4v|m3u8)(?:[?#]|$)/i.test(String(x.url))
          };
        });
      } else { delete o.episodes; }
      /* Caption files ride the same local twin: the CDN never sees a foreign
         origin and the text tracks keep loading on every title. */
      if (Array.isArray(o.subs) && o.subs.length) {
        o.subs = o.subs.filter(function (s) { return s && s.url; }).map(function (s) {
          return { lang: String(s.lang || 'Subtitle'),
                   url: 'http://127.0.0.1:' + LIVE_PORT + '/raw?url=' + encodeURIComponent(s.url) +
                        '&ref=' + encodeURIComponent('https://vidara.to/') + '&ua=' + encodeURIComponent(UA) };
        });
      } else { delete o.subs; }
      if (typeof o.next !== 'string' || !/^https?:/i.test(o.next)) delete o.next;
      return jsonOut(o);
    };

    /* Extract using the unified shared extractor (playback /extract leaves
       heavy offscreen windows for explicit download resolution). */
    const out = await extractStreamForUrl(targetUrl, rawTitle, { useHiddenWindow: false });
    return emit(out || { ok: false, error: 'No clean stream found', page: targetUrl });
  }

  if (path === '/yt-embed') {
    const vid = String(u.searchParams.get('id') || '').replace(/[^\w-]/g, '');
    if (!vid) { res.writeHead(400, { 'Content-Type': 'text/plain' }); return res.end('missing id'); }
    const origin = 'http://127.0.0.1:' + LIVE_PORT;
    const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>SuperBox Tube</title>' +
      '<style>html,body{margin:0;padding:0;height:100%;background:#000;overflow:hidden}#f{position:fixed;inset:0;width:100%;height:100%;border:0;background:#000}</style>' +
      '</head><body><iframe id="f" allow="autoplay *; encrypted-media *; picture-in-picture *; fullscreen *" allowfullscreen referrerpolicy="strict-origin-when-cross-origin" ' +
      'src="https://www.youtube.com/embed/' + encodeURIComponent(vid) + '?autoplay=1&playsinline=1&rel=0&modestbranding=1&iv_load_policy=3&enablejsapi=1&origin=' + encodeURIComponent(origin) + '"></iframe>' +
      '<script>var f=document.getElementById("f");function kick(){try{f.contentWindow.postMessage(JSON.stringify({event:"listening",id:1,channel:"widget"}),"*");f.contentWindow.postMessage(JSON.stringify({event:"command",func:"playVideo",args:[]}),"*");}catch(e){}}f.addEventListener("load",function(){kick();setTimeout(kick,700);setTimeout(kick,1800);});</script>' +
      '</body></html>';
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    return res.end(html);
  }

  if (!t && path !== '/reading/net'){ res.writeHead(400); return res.end('missing url'); }
  let url = t; try { if (!/^https?:\/\//i.test(url)) url = decodeURIComponent(url); } catch (e) {}
  let autoRef = '';
  try {
    const hh = new URL(url).hostname;
    if (/(^|\.)huangguo(?:drama)?\.(?:ai|com|chat)$/i.test(hh)) autoRef = 'https://huangguodrama.ai/';
    else if (/(^|\.)googlevideo\.com$/i.test(hh)) autoRef = 'https://www.youtube.com/';
    else if (/(^|\.)mangadex\.(?:org|network)$/i.test(hh)) autoRef = 'https://mangadex.org/';
    else if (/(^|\.)(?:pstatic\.net|webtoons\.com|naver\.com)$/i.test(hh)) autoRef = 'https://www.webtoons.com/';
    else if (/(^|\.)tapas\.io$/i.test(hh)) autoRef = 'https://tapas.io/';
    else if (/(^|\.)nhentai\.net$/i.test(hh)) autoRef = 'https://nhentai.net/';
    else if (/(^|\.)hentai20\.io$/i.test(hh) || /(^|\.)hentai1\.io$/i.test(hh)) autoRef = 'https://hentai20.io/';
    else if (/(^|\.)oceanofpdf\.com$/i.test(hh)) autoRef = 'https://oceanofpdf.com/';
    else if (/(^|\.)readanybook\.com$/i.test(hh)) autoRef = 'https://www.readanybook.com/';
    else if (/(^|\.)pdfdrive\.(?:com|to|com\.co)$/i.test(hh)) autoRef = 'https://pdfdrive.com.co/';
    else if (/(^|\.)pdfroom\.com$/i.test(hh)) autoRef = 'https://pdfroom.com/';
  } catch (e) {}
  try {
    if (path === '/img'){
      /* A missing hotlink-protected poster is cosmetic. Return a transparent
         1x1 with HTTP 200 instead of leaking the upstream 403/404 into the
         renderer console (and into Chromium's terminal log). */
      const blank = function () {
        const px = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
        res.writeHead(200, {'Content-Type':'image/gif', 'Content-Length':px.length, 'Cache-Control':'no-store'});
        res.end(px);
      };
      if (!/^https?:/i.test(url)) return blank();
      const cached = imgCacheRead(url);
      if (cached) {
        res.writeHead(200, {
          'Content-Type': cached.mime,
          'Content-Length': cached.buf.length,
          'Cache-Control': 'public, max-age=604800',
          'Access-Control-Allow-Origin': '*',
          'X-SB-Img': 'hit'
        });
        return res.end(cached.buf);
      }
      /* nhentai rotates thumbnails and pages across t1-t7 / i1-i7 and may
         serve .webp, .jpg or .png for the same gallery. Try the exact URL
         first, then the mirror hosts and formats before giving up. */
      const nhImageVariants = function (raw) {
        try {
          const u = new URL(raw);
          const m = /^([ti])(\d?)\.nhentai\.net$/i.exec(u.hostname.toLowerCase());
          if (!m) return [raw];
          const base = m[1].toLowerCase();
          const hosts = ['https://' + base + '.nhentai.net'];
          for (let i = 1; i <= 7; i++) hosts.push('https://' + base + i + '.nhentai.net');
          const em = /\.(webp|jpe?g|png)$/i.exec(u.pathname);
          const stem = em ? u.pathname.slice(0, em.index) : u.pathname;
          const first = em ? em[0].toLowerCase() : '';
          const out = hosts.map(function (h) { return h + u.pathname; });
          ['.webp', '.jpg', '.png'].forEach(function (x) {
            if (x === first) return;
            hosts.slice(0, 3).forEach(function (h) { out.push(h + stem + x); });
          });
          return out;
        } catch (e) { return [raw]; }
      };
      let ct = '', buf = null;
      const origUrl = url;
      const variants = /nhentai\.net$/i.test((function () { try { return new URL(url).hostname; } catch (e) { return ''; } })())
        ? nhImageVariants(url) : [url];
      const imgDeadline = Date.now() + 14000;
      for (let vi = 0; vi < variants.length; vi++) {
        if (vi > 0 && Date.now() > imgDeadline) break;
        let r = null;
        try { r = await grab(variants[vi], pRef || autoRef || undefined, undefined, pUA || undefined, 9000); } catch (e) {}
        const c = r ? String(r.headers.get('content-type') || '') : '';
        if (!r || r.status >= 400 || !r.body || !/^image\//i.test(c)) continue;
        buf = await bodyBuffer(r, 24 * 1024 * 1024, 25000);
        if (buf) { ct = c; url = variants[vi]; break; }
      }
      if (!buf) return blank();
      imgCacheWrite(url, ct, buf);
      /* Cache under the requested URL too, so the next view of this cover
         does not walk the mirror/format matrix again. */
      if (url !== origUrl) imgCacheWrite(origUrl, ct, buf);
      res.writeHead(200, {
        'Content-Type': ct || 'image/jpeg',
        'Content-Length': buf.length,
        'Cache-Control': 'public, max-age=604800',
        'Access-Control-Allow-Origin': '*',
        'X-SB-Img': 'miss'
      });
      return res.end(buf);
    }
    if (path === '/raw'){
      /* Chromium opens a media file with an OPEN-ENDED range (`bytes=0-`).
         If that is passed upstream untouched, the CDN answers with one
         endless 700 MB/4 GB stream and a non-faststart MP4 never gets its
         `moov` atom: the player sits on a black frame forever. Two fixes are
         stacked here:
           1. every answer is capped to a finite window, so the demuxer can
              jump to the index and to any seek point;
           2. the window is fetched by 8 parallel connections and replayed in
              order - the CDN throttles a single socket to ~60-120 KB/s, so
              the 8-9 MB index arrives in seconds instead of minutes. */
      const hdrTok = getProxyHeaders(u.searchParams.get('hid') || '');
      const ref = pRef || (hdrTok && hdrTok.referer) || autoRef || undefined;
      const effUA = pUA || (hdrTok && hdrTok.userAgent) || undefined;
      const pOrigin = u.searchParams.get('origin') || (hdrTok && hdrTok.origin) || '';
      const pCookie = u.searchParams.get('ck') || (hdrTok && hdrTok.cookie) || '';
      const isFmp4Hint = u.searchParams.get('fmp4') === '1';
      let range = req.headers.range;
      let start = 0, wantEnd = null, isRange = false;
      try {
        const mm = /^bytes=(\d+)-(\d*)$/i.exec(String(range || ''));
        if (mm) {
          isRange = true;
          start = Number(mm[1]) || 0;
          wantEnd = mm[2] ? Number(mm[2]) : null;
        }
      } catch (e) {}
      const CHUNK = Math.max(65536, Math.min(8 * 1024 * 1024, Number(u.searchParams.get('chunk')) || (2 * 1024 * 1024)));
      const isSeg = u.searchParams.get('seg') === '1';
      const explicitSmallRange = isRange && wantEnd != null && (wantEnd - start + 1) <= (1024 * 1024);
      if (!isSeg && !explicitSmallRange && isMediaDirect(url)) {
        const cap = DIRECT_WINDOW;
        let dtotal = Number(u.searchParams.get('size')) || 0;
        if (!dtotal) dtotal = await probeMediaSize(url, ref, effUA);
        if (dtotal > 0) {
          const ddone = await mediaDirectWindow(res, url, ref, start, dtotal, effUA, cap, wantEnd);
          if (ddone) return;
        }
        let sendRange = req.headers.range;
        if (isRange) {
          if (wantEnd == null || wantEnd - start + 1 > cap) sendRange = 'bytes=' + start + '-' + (start + cap - 1);
        } else {
          sendRange = 'bytes=0-' + (cap - 1);
        }
        const rd = await grab(url, ref, sendRange, effUA, undefined, undefined, pOrigin || undefined, pCookie || undefined);
        const hd = {
          'Content-Type': rd.headers.get('content-type') || 'video/mp4',
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'public, max-age=3600',
          'Content-Disposition': 'inline'
        };
        const dcr = rd.headers.get('content-range'); if (dcr) hd['Content-Range'] = dcr;
        const dcl = rd.headers.get('content-length'); if (dcl) hd['Content-Length'] = dcl;
        res.writeHead(rd.status, hd);
        if (!rd.body) return res.end();
        return pipeBody(rd, res);
      }
      if (!isSeg && !explicitSmallRange) {
        let total = Number(u.searchParams.get('size')) || 0;
        if (!total) total = await probeMediaSize(url, ref, effUA);
        if (total > 0) {
          const end = Math.min(total - 1,
            (wantEnd != null && wantEnd - start + 1 <= MEDIA_STREAM_WINDOW) ? wantEnd : start + MEDIA_STREAM_WINDOW - 1);
          if (end - start + 1 >= 2 * 1024 * 1024) {
            const done = await mediaStreamWindow(res, url, ref, start, end, total, effUA);
            if (done) return;
          }
          range = 'bytes=' + start + '-' + end;
        } else if (isRange) {
          if (wantEnd == null || wantEnd - start + 1 > CHUNK) range = 'bytes=' + start + '-' + (start + CHUNK - 1);
        }
      }
      let r = null;
      const segAbort = new AbortController();
      res.once('close', function () { try { segAbort.abort(); } catch (e) {} });
      if (isSeg && typeof global.__superboxChromiumFetch === 'function') {
        try {
          const cf = await global.__superboxChromiumFetch(url, {
            referer: ref || undefined,
            origin: pOrigin || undefined,
            cookie: pCookie || undefined,
            userAgent: effUA || undefined,
            range: range || undefined,
            timeoutMs: 16000,
            signal: segAbort.signal
          });
          if (cf && cf.res && cf.res.status < 500) r = cf.res;
        } catch (e) {}
      }
      if (!r || r.status === 403 || r.status === 429 || r.status >= 500) {
        try {
          const gr = await grab(url, ref, range, effUA, isSeg ? 16000 : undefined, segAbort.signal, pOrigin || undefined, pCookie || undefined);
          if (gr && (!r || gr.status < 400)) r = gr;
        } catch (e) {}
      }
      if ((!r || r.status === 403 || r.status === 429 || r.status >= 500) && !isSeg && typeof global.__superboxChromiumFetch === 'function') {
        try {
          const cf = await global.__superboxChromiumFetch(url, {
            referer: ref || undefined,
            origin: pOrigin || undefined,
            cookie: pCookie || undefined,
            userAgent: effUA || undefined,
            range: range || undefined,
            timeoutMs: 18000,
            signal: segAbort.signal
          });
          if (cf && cf.res) r = cf.res;
        } catch (e) {}
      }
      if (isSeg && (!r || r.status === 429 || r.status === 502 || r.status === 503 || r.status === 504) && !segAbort.signal.aborted) {
        await netSleep(350);
        if (!segAbort.signal.aborted) {
          try {
            const gr2 = await grab(url, ref, range, effUA, 12000, segAbort.signal, pOrigin || undefined, pCookie || undefined);
            if (gr2 && gr2.status < 500) r = gr2;
          } catch (e) {}
        }
      }
      if (!r) { res.writeHead(502); return res.end('stream fetch failed'); }
      let rawCt = r.headers.get('content-type') || 'video/mp4';
      if (isSeg && /^(?:image\/|text\/|application\/octet-stream)/i.test(rawCt)) {
        rawCt = (isFmp4Hint || /\.(?:m4s|mp4|m4a|cmf[av])(?:[?#]|$)/i.test(url)) ? 'video/mp4' : 'video/mp2t';
      }
      const h = {'Content-Type': rawCt, 'Accept-Ranges':'bytes', 'Cache-Control':'public, max-age=3600', 'Content-Disposition':'inline'};
      const cr = r.headers.get('content-range'); if (cr) h['Content-Range'] = cr;
      const cl = r.headers.get('content-length'); if (cl) h['Content-Length'] = cl;
      res.writeHead(r.status, h);
      if (!r.body) return res.end();
      return pipeBody(r, res);
    }
    /* Eporner stream twin: every byte-range request replays the captured
       session cookie + the eporner referer, so the signed CDN serves the
       REAL video (206 responses pass straight through) instead of its
       "only available on Eporner" stub. A stub/denied answer triggers ONE
       silent re-sign (fresh cookie + fresh signature) and the same range is
       replayed before anything reaches the player. */
    if (path === '/ep') {
      const vid = u.searchParams.get('vid') || '';
      let sess = epSession(vid);
      let cookie = (sess && sess.cookie) || '';
      let target = url;
      const epHdr = function (range) {
        const h = {
          'User-Agent': UA,
          'Accept': '*/*',
          'Accept-Language': 'en-US,en;q=0.9',
          'Referer': 'https://www.eporner.com/',
          'Origin': 'https://www.eporner.com'
        };
        if (cookie) h['Cookie'] = cookie;
        if (range) h['Range'] = String(range);
        return h;
      };
      /* Every CDN byte-range request is bounded. The old code had NO timeout
         on this fetch: a socket the CDN silently dropped kept the browser's
         media request (and the UI spinner) waiting indefinitely. */
      const epTwinFetch = async function (target2, range) {
        const ctl = new AbortController();
        const tm = setTimeout(function () { try { ctl.abort(); } catch (e) {} }, 9000);
        try {
          return await fetch(target2, { headers: epHdr(range), redirect: 'follow', signal: ctl.signal });
        } catch (e) { return null; } finally { clearTimeout(tm); }
      };
      let r = await epTwinFetch(target, req.headers.range);
      if (!r || epIsStubResponse(r)) {
        try { if (r && r.body) r.body.cancel(); } catch (e) {}
        const freshFile = await epSessionRefresh(vid);
        sess = epSession(vid);
        cookie = (sess && sess.cookie) || cookie;
        if (freshFile && freshFile !== target) target = freshFile;
        r = await epTwinFetch(target, req.headers.range);
      }
      if (!r) {
        /* The cached /extract answer handed the player a URL whose CDN socket
           is dead. Drop it so the player's silent re-extract performs a REAL
           handshake instead of replaying the same dead signature. */
        try {
          const needle = 'vid=' + encodeURIComponent(vid);
          for (const [k, v2] of EXTRACT_CACHE) { if (String(v2.body).indexOf(needle) >= 0) EXTRACT_CACHE.delete(k); }
        } catch (e) {}
        EP_SESS.delete(String(vid || ''));
        res.writeHead(502); return res.end();
      }
      /* The stub itself is never streamed: a clean 502 lets the native player
         fail fast, so the app re-extracts instead of showing the warning clip. */
      if (EP_STUB_RE.test(String(r.url || '')) || r.status === 403 || r.status === 410 || r.status === 451) {
        try { if (r.body) r.body.cancel(); } catch (e) {}
        try {
          const needle = 'vid=' + encodeURIComponent(vid);
          for (const [k, v2] of EXTRACT_CACHE) { if (String(v2.body).indexOf(needle) >= 0) EXTRACT_CACHE.delete(k); }
        } catch (e) {}
        res.writeHead(502, { 'Content-Type': 'text/plain' });
        return res.end('eporner stub');
      }
      const out = {
        'Content-Type': r.headers.get('content-type') || 'video/mp4',
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store'
      };
      const cr2 = r.headers.get('content-range'); if (cr2) out['Content-Range'] = cr2;
      const cl2 = r.headers.get('content-length'); if (cl2) out['Content-Length'] = cl2;
      res.writeHead(r.status === 206 ? 206 : (r.status === 200 ? 200 : (r.status || 502)), out);
      if (!r.body) return res.end();
      return pipeBody(r, res);
    }
    if (path === '/hls'){
      const hdrTok = getProxyHeaders(u.searchParams.get('hid') || '');
      const effRef = pRef || (hdrTok && hdrTok.referer) || autoRef || '';
      const pOrigin = u.searchParams.get('origin') || (hdrTok && hdrTok.origin) || '';
      const pCookie = u.searchParams.get('ck') || (hdrTok && hdrTok.cookie) || '';
      const effUA = pUA || (hdrTok && hdrTok.userAgent) || '';
      let r = null, finalHlsUrl = url;
      if ((effRef || pOrigin || pCookie) && typeof global.__superboxChromiumFetch === 'function') {
        try {
          const cf = await global.__superboxChromiumFetch(url, {
            referer: effRef || undefined,
            origin: pOrigin || undefined,
            cookie: pCookie || undefined,
            userAgent: effUA || undefined,
            timeoutMs: 6000
          });
          if (cf && cf.res && cf.res.ok) { r = cf.res; finalHlsUrl = cf.finalUrl || url; }
        } catch (e) {}
      }
      if (!r || !r.ok) {
        try {
          r = await grab(url, effRef || undefined, undefined, effUA || undefined, 16000, undefined, pOrigin || undefined, pCookie || undefined);
          if (r && r.url) finalHlsUrl = r.url;
        } catch (e) {}
      }
      if ((!r || !r.ok) && typeof global.__superboxChromiumFetch === 'function') {
        try {
          const cf = await global.__superboxChromiumFetch(url, {
            referer: effRef || undefined,
            origin: pOrigin || undefined,
            cookie: pCookie || undefined,
            userAgent: effUA || undefined,
            timeoutMs: 18000
          });
          if (cf && cf.res) { r = cf.res; finalHlsUrl = cf.finalUrl || url; }
        } catch (e) {}
      }
      if (!r || !r.ok) { res.writeHead(r ? r.status : 502); return res.end('hls unavailable'); }
      let t = Buffer.from(await r.arrayBuffer()).toString('utf8').replace(/^\uFEFF/, '');
      if (t.indexOf('#EXTM3U') < 0) { const mm = t.match(/https?:\/\/[^"'\s\\]+\.m3u8[^"'\s\\]*/i); if (mm) { try { const r2 = await grab(mm[0], effRef || undefined, undefined, effUA || undefined, 12000, undefined, pOrigin || undefined, pCookie || undefined); const t2 = Buffer.from(await r2.arrayBuffer()).toString('utf8').replace(/^\uFEFF/, ''); if (t2.indexOf('#EXTM3U') >= 0) { t = t2; finalHlsUrl = (r2 && r2.url) || mm[0]; } } catch (e) {} } }
      if (t.indexOf('#EXTM3U') < 0) { res.writeHead(502); return res.end('invalid hls manifest'); }
      const ab = function (u2) { try { return new URL(u2, finalHlsUrl).href; } catch (e) { return u2; } };
      const hasFmp4Map = /#EXT-X-MAP\b/i.test(t);
      const hid = registerProxyHeaders({ referer: effRef, origin: pOrigin, cookie: pCookie, userAgent: effUA });
      const qs = (hid ? '&hid=' + encodeURIComponent(hid) :
        ((effRef ? '&ref=' + encodeURIComponent(effRef) : '') +
         (pOrigin ? '&origin=' + encodeURIComponent(pOrigin) : '') +
         (effUA ? '&ua=' + encodeURIComponent(effUA) : ''))) +
        (hasFmp4Map ? '&fmp4=1' : '');
      const needsSegProxy = !!(effRef || pOrigin || pCookie || effUA || hasFmp4Map);
      const proxyLine = function (u2, forceRaw, forceHls) {
        const a = ab(u2);
        if (!/^https?:/i.test(a) || a.indexOf('127.0.0.1:' + LIVE_PORT) === 0) return a;
        if (forceHls || /\.m3u8(\?|#|$)/i.test(a)) return 'http://127.0.0.1:' + LIVE_PORT + '/hls?url=' + encodeURIComponent(a) + (hid ? '&hid=' + encodeURIComponent(hid) : qs);
        if (!forceRaw && !needsSegProxy) return a;
        return 'http://127.0.0.1:' + LIVE_PORT + '/raw?url=' + encodeURIComponent(a) + '&seg=1' + qs;
      };
      let nextIsPlaylist = false;
      t = t.split(/\r?\n/).map(function (ln) {
        const s = ln.trim();
        if (!s) return ln;
        if (s.charAt(0) === '#') {
          if (/^#EXT-X-STREAM-INF\b/i.test(s)) nextIsPlaylist = true;
          const isKeyOrMap = /^#EXT-X-(?:KEY|MAP)\b/i.test(s);
          const isTagPlaylist = /^#EXT-X-(?:MEDIA|I-FRAME-STREAM-INF)\b/i.test(s);
          return ln.replace(/URI="([^"]+)"/g, function (_m, u2) {
            return 'URI="' + proxyLine(u2, isKeyOrMap, !isKeyOrMap && isTagPlaylist) + '"';
          });
        }
        const isPl = nextIsPlaylist;
        nextIsPlaylist = false;
        return proxyLine(s, needsSegProxy, isPl);
      }).join('\n');
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-cache' });
      return res.end(t);
    }
    /* /mv - fetch a page and re-serve it framable. X-Frame-Options / CSP
       headers are deliberately NOT set here: the app page lives on a
       different 127.0.0.1 port, and SAMEORIGIN blocked every iframe
       (ERR_BLOCKED_BY_RESPONSE) in the previous build. */
    if (path === '/mv'){
      const r = await grab(url, pRef || undefined, undefined, pUA || undefined);
      let html = Buffer.from(await r.arrayBuffer()).toString('utf8');
      if (isCfChallenge(r.status, html)) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }); return res.end(CF_DEAD_PAGE); }
      html = html.replace(/<meta[^>]+http-equiv=["']?Content-Security-Policy["']?[^>]*>/gi, '');
      let origin = ''; try { origin = new URL(url).origin + '/'; } catch (e) {}
      if (/<head[^>]*>/i.test(html)) html = html.replace(/<head([^>]*)>/i, '<head$1><base href="' + origin + '">');
      else html = '<base href="' + origin + '">' + html;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return res.end(html);
    }
    /* Native Reading room: a small, host-allowlisted JSON proxy. Some reading
       providers expose an API that answers Node but needs a precise
       Authorization/device header; the browser renderer cannot call it
       cross-origin. Only reading hosts may be reached, cookies/forwarded
       headers are stripped, and every fetch is bounded. */
    if (path === '/reading/net' && req.method === 'POST') {
      let body = null;
      try { body = await reqBody(req, 2 * 1024 * 1024, 12000); }
      catch (e) { return sendJSON(res, 413, { ok: false, error: String(e.message || e) }); }
      let p = {};
      try { p = JSON.parse(String(body || '{}')); } catch (e) { return sendJSON(res, 400, { ok: false, error: 'bad json' }); }
      const netUrl = String(p.url || '');
      const rr = require('./reading-render.js');
      if (!rr.allowed(netUrl)) return sendJSON(res, 403, { ok: false, error: 'host not allowed' });
      const method = String(p.method || 'GET').toUpperCase();
      if (method !== 'GET' && method !== 'POST') return sendJSON(res, 400, { ok: false, error: 'method not allowed' });
      const h = {
        'User-Agent': (function () {
          try { return new URL(netUrl).hostname.toLowerCase() === 'api.mangadex.org' ? 'SuperBox/1.3 (+https://github.com/mohdziauddin2006-cloud/superbox)' : UA; }
          catch (e) { return UA; }
        })(),
        'Accept': 'application/json,text/plain;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Cache-Control': 'no-cache'
      };
      if (p.headers && typeof p.headers === 'object') {
        Object.keys(p.headers).forEach(function (k) {
          if (!/^(accept|accept-language|authorization|auth|os|user-agent|content-type|x-[a-z0-9-]{1,60})$/i.test(k)) return;
          const v = String(p.headers[k] || '');
          if (v && v.length < 4096 && !/[\r\n]/.test(v)) h[k] = v;
        });
      }
      try {
        const nh = new URL(netUrl).hostname.toLowerCase();
        const siteOrigin = /toonsutra\.com$/.test(nh) ? 'https://www.toonsutra.com'
          : /allanime\.day$/.test(nh) ? 'https://allmanga.to'
            : /(^|\.)tapas\.io$/.test(nh) ? 'https://tapas.io'
              : new URL(netUrl).origin;
        h.Referer = siteOrigin + '/';
        if (p.headers && p.headers.origin) h.Origin = String(p.headers.origin);
        else h.Origin = siteOrigin;
      } catch (e) {}
      const ctl = new AbortController();
      const tm = setTimeout(function () { try { ctl.abort(); } catch (e) {} }, 24000);
      let r = null;
      try {
        const netInit = {
          method: method, headers: h, signal: ctl.signal,
          body: method === 'POST' ? String(p.body || '') : undefined,
          redirect: 'follow'
        };
        /* MangaDex refuses WARP egress with a bot challenge; its hosts ride
           the direct agent even while the Shield is on. */
        if (isMediaDirect(netUrl)) {
          const undici = require('undici');
          directAgent = directAgent || new undici.Agent({ connect: { timeout: 20000 } });
          netInit.dispatcher = directAgent;
        }
        r = await robustFetch(netUrl, netInit, 1);
        const buf = await bodyBuffer(r, 8 * 1024 * 1024, 22000);
        if (!buf) throw new Error('empty response');
        clearTimeout(tm);
        return sendJSON(res, 200, {
          ok: r.status >= 200 && r.status < 300,
          status: r.status, url: r.url,
          contentType: r.headers.get('content-type') || '',
          body: buf.toString('utf8')
        });
      } catch (e) {
        clearTimeout(tm);
        return sendJSON(res, 502, { ok: false, error: String((e && e.message) || e).slice(0, 240) });
      }
    }
    /* Capture signed XHR bodies from a page loaded by the app's hidden window.
       `match` is a plain expression supplied by reading.js and is bounded; the
       target host is checked by reading-render before a window is created. */
    if (path === '/reading/capture' && req.method === 'GET') {
      let target = String(u.searchParams.get('url') || '');
      const raw = String(u.searchParams.get('match') || '');
      if (!raw || raw.length > 220) return sendJSON(res, 400, { ok: false, error: 'bad matcher' });
      let re = null;
      try { re = new RegExp(raw, 'i'); } catch (e) { return sendJSON(res, 400, { ok: false, error: 'bad matcher' }); }
      const want = Math.max(1, Math.min(8, Number(u.searchParams.get('want')) || 1));
      let out;
      try {
        out = await require('./reading-render.js').capture(target, {
          match: re, want: want, cap: Number(u.searchParams.get('cap')) || 24000
        });
      } catch (e) {
        out = { ok: false, error: String((e && e.message) || e), bodies: [] };
      }
      return sendJSON(res, out && out.ok ? 200 : 502, out);
    }
    /* Native Reading room: render a JS-built catalogue/detail/chapter page in
       a hidden, muted window and hand the rendered DOM back to reading.js.
       This is the app's own Chromium (not an external browser), so the reader
       stays fully in-app while bot-gated providers still work. */
    if (path === '/render' || path === '/reading/render') {
      const kind = String(u.searchParams.get('kind') || 'catalog');
      let out;
      try {
        out = await require('./reading-render.js').render(url, { kind: kind });
      } catch (e) {
        out = { ok: false, error: String((e && e.message) || e) };
      }
      res.writeHead(out && out.ok ? 200 : 502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify(out));
    }
    if (path === '/page'){
      /* Catalogue APIs answer with big list payloads: MangaDex's 24-title
         collection is roughly 450 KB and WARP throughput varies. The old fixed
         16 s ceiling cut the body off mid-transfer, so the Reading room painted
         "source unavailable" even though the tunnel was healthy. Catalogue
         hosts get a wider budget; ordinary pages stay snappy. */
      let pageHost = '';
      try { pageHost = new URL(url).hostname.toLowerCase(); } catch (e) {}
      const pageBudget = /(^|\.)mangadex\.org$/.test(pageHost) ? 42000 : 16000;
      /* A superseded filter change aborts its request in the renderer. Stop the
         upstream transfer too, otherwise a stale 450 KB download keeps the
         tunnel busy while the new filter waits. */
      const pageCtl = new AbortController();
      const onGone = function () { if (!res.writableEnded) { try { pageCtl.abort(); } catch (e) {} } };
      res.on('close', onGone);
      const got = await within(pageBudget, async function () {
        const r = await grab(url, pRef || undefined, undefined, pUA || undefined,
          pageBudget, pageCtl.signal);
        let ab;
        try { ab = await r.arrayBuffer(); }
        catch (e) {
          try { if (global.__superboxLog) global.__superboxLog('PAGE', 'body err ' + String(e && e.message || e).slice(0, 120)); } catch (e2) {}
          throw e;
        }
        try { if (global.__superboxLog) global.__superboxLog('PAGE', 'body ' + ab.byteLength + ' ' + String(url).slice(0, 90)); } catch (e2) {}
        return {
          status: r.status,
          ctype: r.headers.get('content-type') || '',
          html: Buffer.from(ab).toString('utf8')
        };
      }, null);
      res.removeListener('close', onGone);
      if (!got) {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('PROXY_ERROR: timeout');
      }
      const ctype = got.ctype;
      let html = got.html;
      /* Cloudflare challenge: never paint it - serve the black dead page. */
      if (/text\/html|application\/xhtml/i.test(ctype) && isCfChallenge(got.status, html)) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        return res.end(CF_DEAD_PAGE);
      }
      /* Non-HTML (JSON APIs such as archive.org advancedsearch): pass through
         untouched so library fetchers can parse it. Catalogue APIs are safe
         to keep for the long TTL; these are list payloads, not stream URLs. */
      if (!/text\/html|application\/xhtml/i.test(ctype)) {
        const hdrs = { 'Content-Type': ctype || 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' };
        if (got.status >= 200 && got.status < 300) {
          setCatalogCached(req.url, 200, hdrs, html, CATALOG_TTL);
        }
        res.writeHead(200, hdrs);
        return res.end(html);
      }
      let origin = ''; try { origin = new URL(url).origin + '/'; } catch (e) {}
      html = html.replace(/<meta[^>]+http-equiv=["']?Content-Security-Policy["']?[^>]*>/gi, '');
      if (u.searchParams.get('hide') === '1') {
        const hideCss = '<style>header,nav,.navbar,.sidebar,#sidebar,footer,.footer,.app-header,.header-container,.nav-container{display:none!important}html,body{margin:0;padding:0;background:#000;overflow:hidden}iframe,video{position:fixed!important;inset:0!important;width:100vw!important;height:100vh!important;border:0!important;z-index:2147483000!important}</style>';
        if (/<\/head>/i.test(html)) html = html.replace(/<\/head>/i, hideCss + '</head>');
        else html = hideCss + html;
      }
      if (/<head[^>]*>/i.test(html)) html = html.replace(/<head([^>]*)>/i, '<head$1><base href="' + origin + '">');
      else html = '<base href="' + origin + '">' + html;
      const tag = '<script src="http://127.0.0.1:' + LIVE_PORT + '/enhance.js"></scr' + 'ipt>';
      if (/<\/body>/i.test(html)) html = html.replace(/<\/body>/i, tag + '</body>');
      else html += tag;
      const hdrs = {'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-cache'};
      /* Never cache hide=1 player pages: their inline tokens can expire.
         Ordinary catalog/list HTML is safe for 10 minutes. */
      if (got.status >= 200 && got.status < 300 && u.searchParams.get('hide') !== '1') {
        setCatalogCached(req.url, 200, hdrs, html, CATALOG_PAGE_TTL);
      }
      res.writeHead(200, hdrs);
      return res.end(html);
    }
    const r = await grab(url, pRef || undefined, undefined, pUA || undefined);
    const body = Buffer.from(await r.arrayBuffer());
    res.writeHead(200, {'Content-Type': r.headers.get('content-type') || 'text/plain; charset=utf-8', 'X-Upstream-Status': String(r.status)});
    return res.end(body);
  } catch (e) {
    res.writeHead(200, {'Content-Type':'text/plain; charset=utf-8'});
    return res.end('PROXY_ERROR: ' + (e && e.message ? e.message : String(e)));
  }
}

function start(i){
  if (i >= PORTS.length) return;
  const onReq = (req, res) => { handle(req, res).catch(e => { try { res.end('ERR ' + e.message); } catch (_) {} }); };
  const s = http.createServer(onReq);
  const note = (lvl, msg) => { try { if (global.__superboxLog) global.__superboxLog(lvl, msg); } catch (_) {} };
  s.on('listening', () => { note('INFO', 'srv2 listening on 127.0.0.1:' + PORTS[i]); });
  s.on('error', e => {
    note('ERROR', 'srv2 bind ' + PORTS[i] + ' failed: ' + (e && e.code ? e.code : String(e)));
    if (e.code === 'EADDRINUSE') start(i + 1);
  });
  s.listen(PORTS[i], '127.0.0.1', () => {
    LIVE_PORT = PORTS[i];
    try { require('./torrent/engine').setServerPort(LIVE_PORT); } catch (e) {}
    setTimeout(() => {
      try { require('./livetv').queryChannels({ limit: 1 }).catch(() => {}); } catch (e) {}
    }, 1200);
    /* Iron-wall embed isolation: ALSO listen on the 127.0.0.2 loopback alias.
       Chromium treats it as a different site, so proxied provider/player pages
       run in their own renderer process - a hung or crashing player page can
       never freeze the app UI or kill its watchdog timers. */
    try {
      const s2 = http.createServer(onReq);
      s2.on('error', (e) => { ALT_OK = false; note('WARN', 'srv2 alt bind failed: ' + (e && e.code ? e.code : String(e))); });
      s2.listen(PORTS[i], '127.0.0.2', () => { ALT_OK = true; });
    } catch (e) { ALT_OK = false; }
  });
}
let START_ERROR = null;
try { start(0); } catch (e) {
  START_ERROR = e;
  try { console.error('[srv2] listener start failed:', e && e.stack ? e.stack : e); } catch (_) {}
}
/* Hooks for the local verification harness (main.js ignores the value; a
   plain `true` would hide the internals the tests need to inspect). */
module.exports = {
  EP_SESS, EP_STUB_RE, findEpisodeLinks, epornerSources, epIsStubResponse,
  epNormPath, epNumOf, epStem, normPageKey, hgEpisodes, hgResolve,
  findPartLinks, mergeLadders, partNumOfText, folderBase, partsCountOf,
  resolveDownloadableSource, resolvePlayableStreams, recordSessionStream, extractStreamForUrl,
  torrentEngine: function () { try { return require('./torrent/engine'); } catch (e) { return null; } },
  LIVE_PORT: function () { return LIVE_PORT; },
  START_ERROR: function () { return START_ERROR; }
};
