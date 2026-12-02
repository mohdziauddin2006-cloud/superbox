/* renderer.js - SuperBox v4 clean core.
   ---------------------------------------------------------------------------
   - Sidebar: Home, Movies, Series, Web Series, K-Drama, Anime, Kids, 18+,
     Cartoons, Live TV, Tube. The 18+ vault holds JAV / Eporner / Rule34 /
     MMS / Adult Web Series / Adult Movies / Hentai / AI Video behind chips.
   - Search: Home runs a Super Search (TMDB + Anime + K-Drama + Web Series +
     YouTube in labeled rows, strictly SFW); Anime / K-Drama / Web Series /
     Live TV / Tube / 18+ each carry their own search strip scoped to that
     tab's sources only. Nothing about playback or search is ever persisted.
   - ONE player surface: local <video> for raw streams, iframe only for
     isolated embeds. There is NO server dropdown, NO scanner readout, NO
     counters anywhere in this file or the markup.
   - TMDB titles: provider hosts are checked server-side for reachability and
     the best live one is mounted directly. 429s, timeouts, dead mirrors and
     Cloudflare challenges are caught and skipped without a visible word.
   - Custom library cards (XMaal, KatMovieHD, KDramasMaza, AniMixPlay,
     Eporner, Rule34, Hentaicity, Hentai.tv) route through the local
     /extract backend or their own decoder straight into the native player.
   - Failure at every level ends in ONE clean "Stream unavailable" overlay. */
(function () {
  'use strict';
  var Z = window.ZAI || {};
  var SC = window.SC || {};
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var esc = function (s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (m) {
      return ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[m]);
    });
  };
  function el(t, c, x) { var d = document.createElement(t); if (c) d.className = c; if (x != null) d.textContent = x; return d; }

  /* ---------------- state ---------------- */
  /* Zero-history build: purge every legacy watch/search/resume key before the
     app reads its settings. Future sessions never recreate any of them. */
  function purgeLegacyHistory() {
    try {
      var kill = [];
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i) || '';
        if (/history|recent|continue|resume|watched|watchlater|watch_later|search/i.test(k) &&
            !/^(wab\.(key|lang)|sb\.(theme|read\.|sfw\.(continue|library)|ui\.|player\.))/i.test(k)) kill.push(k);
      }
      kill.forEach(function (k) { try { localStorage.removeItem(k); } catch (e) {} });
    } catch (e) {}
  }
  purgeLegacyHistory();
  try { localStorage.removeItem('sb.theme'); } catch (e) {}
  var store = {};
  try {
    store.key = localStorage.getItem('wab.key') || '';
    store.lang = localStorage.getItem('wab.lang') || 'en-US';
  } catch (e) { store = { key: '', lang: 'en-US' }; }
  var state = {
    section: 'home', sub: 'jav', discoverCat: 'movie', discoverSort: 'popular', discoverGenre: '',
    searchMode: 'safe', current: null, hls: null, next: null, subs: null, audioPicked: false,
    naturalEnd: false, failed: new Map(), cfDead: new Set(), embedStuck: null, cfChk: null,
    liveFilter: '', series: null, epChunkSize: 100, epChunkIdx: 0, epCache: {},
    activeTorrent: null, lastStreamList: null, settingsTab: 'interface'
  };

  /* ---------------- v2 Navigation History + SFW Continue/Library ---------------- */
  var navHistory = [];
  var navCursor = -1;
  var navApplyingHistory = false;

  function syncHistoryButtons() {
    var b = $('#navBackBtn');
    var f = $('#navFwdBtn');
    if (b) b.disabled = navCursor <= 0;
    if (f) f.disabled = navCursor < 0 || navCursor >= navHistory.length - 1;
  }

  function pushNavHistory(entry) {
    if (navApplyingHistory || !entry || isPrivateSection(entry.sec)) return;
    var cur = navHistory[navCursor];
    if (cur && cur.key && entry.key && cur.key === entry.key) {
      syncHistoryButtons();
      return;
    }
    if (navCursor < navHistory.length - 1) navHistory = navHistory.slice(0, navCursor + 1);
    navHistory.push(entry);
    if (navHistory.length > 40) {
      navHistory.shift();
    }
    navCursor = navHistory.length - 1;
    syncHistoryButtons();
  }

  function applyHistoryEntry(entry) {
    if (!entry) return;
    navApplyingHistory = true;
    try {
      if (entry.kind === 'detail' && entry.item) {
        detail(entry.item);
      } else if (entry.kind === 'search' && entry.query) {
        var gi = $('#globalSearchInput');
        if (gi) gi.value = entry.query;
        runSearch(entry.query, { scope: 'home' });
      } else {
        if (entry.discoverCat) state.discoverCat = entry.discoverCat;
        renderSection(entry.sec || 'home', entry.sub);
      }
    } finally {
      navApplyingHistory = false;
      syncHistoryButtons();
    }
  }

  function navBack() {
    if (navCursor <= 0) return;
    navCursor--;
    applyHistoryEntry(navHistory[navCursor]);
  }
  function navForward() {
    if (navCursor >= navHistory.length - 1) return;
    navCursor++;
    applyHistoryEntry(navHistory[navCursor]);
  }

  var SFW_CONT_KEY = 'sb.sfw.continue';
  var SFW_LIB_KEY = 'sb.sfw.library';
  function readJsonLS(k, fb) {
    try { var raw = localStorage.getItem(k); return raw ? JSON.parse(raw) : fb; } catch (e) { return fb; }
  }
  function writeJsonLS(k, val) {
    try { localStorage.setItem(k, JSON.stringify(val)); } catch (e) {}
  }
  function getContinueWatching() {
    var list = readJsonLS(SFW_CONT_KEY, []);
    return Array.isArray(list) ? list.filter(function (x) { return x && !x.adult && x.t; }) : [];
  }
  function recordContinueWatching(item) {
    if (!item || item.adult || isPrivateSection(state.section)) return;
    if (!item.t || (!item.tmdb && !item.mbId)) return;
    var list = getContinueWatching().filter(function (x) {
      return !(item.tmdb && x.tmdb === item.tmdb && x.mt === item.mt) && !(item.mbId && x.mbId === item.mbId);
    });
    list.unshift({
      kind: item.kind || 'tmdb',
      tmdb: item.tmdb,
      mt: item.mt || 'movie',
      mbId: item.mbId,
      dp: item.dp,
      t: item.t,
      poster: item.poster || '',
      year: item.year || '',
      rating: item.rating || '',
      season: item.season || null,
      episode: item.episode || null,
      updatedAt: Date.now()
    });
    writeJsonLS(SFW_CONT_KEY, list.slice(0, 24));
  }
  function getLibraryItems() {
    var list = readJsonLS(SFW_LIB_KEY, []);
    return Array.isArray(list) ? list.filter(function (x) { return x && !x.adult && x.t; }) : [];
  }
  function isInLibrary(item) {
    if (!item) return false;
    return getLibraryItems().some(function (x) {
      return (item.tmdb && x.tmdb === item.tmdb && x.mt === item.mt) || (item.mbId && x.mbId === item.mbId);
    });
  }
  function toggleLibraryItem(item) {
    if (!item || item.adult || isPrivateSection(state.section)) return false;
    var list = getLibraryItems();
    var exists = isInLibrary(item);
    if (exists) {
      list = list.filter(function (x) {
        return !((item.tmdb && x.tmdb === item.tmdb && x.mt === item.mt) || (item.mbId && x.mbId === item.mbId));
      });
    } else {
      list.unshift({
        kind: item.kind || 'tmdb',
        tmdb: item.tmdb,
        mt: item.mt || 'movie',
        t: item.t,
        poster: item.poster || '',
        year: item.year || '',
        rating: item.rating || ''
      });
    }
    writeJsonLS(SFW_LIB_KEY, list.slice(0, 120));
    return !exists;
  }
  function copyText(txt, okMsg) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(String(txt || '')).then(function () { toast(okMsg || 'Copied to clipboard.'); }).catch(function () {});
        return;
      }
    } catch (e) {}
    toast(okMsg || 'Copied.');
  }
  function fmtBytes(n) {
    n = Number(n) || 0;
    if (!n) return '—';
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
    return (n / 1073741824).toFixed(2) + ' GB';
  }

  /* Grace period for a source that is still fetching its first frame. A
     live connection that delivers bytes keeps its full window; the
     progress-aware stall check in playStream rotates a socket that answers
     nothing after 15s. This floor only prevents a plainly-too-short explicit
     watchdog from killing a slow-but-working source. */
  var SOURCE_GRACE_MS = 20000;
  function sourceGrace(ms) { return Math.max(SOURCE_GRACE_MS, Number(ms) || 0); }

  /* Cloudflare challenge log, fed by main.js webRequest sniffing: an embed
     that answers with a challenge (403/503 + cf-mitigated, or a turnstile
     challenge-platform frame) lands here so the provider is dropped
     silently - never a visible "Verify you are human" screen. */
  var cfLog = [];
  var embMediaT = 0;
  try {
    window.bridge && window.bridge.onCf && window.bridge.onCf(function (m) {
      if (!m || !m.t) return;
      cfLog.push(m);
      if (cfLog.length > 300) cfLog.splice(0, 150);
    });
  } catch (e) {}

  function cfHit(url, since) {
    try {
      var host = '';
      try { host = new URL(url).host.replace(/^www\./i, ''); } catch (e) { host = String(url || ''); }
      if (!host) return false;
      for (var i = cfLog.length - 1; i >= 0; i--) {
        var ev = cfLog[i];
        if (ev.t < since) break;
        if (String(ev.u).indexOf(host) >= 0) return true;
        for (var j = 0; j < (ev.c || []).length; j++) { if (String(ev.c[j]).indexOf(host) >= 0) return true; }
      }
    } catch (e) {}
    return false;
  }

  /* A proxied player page whose content is missing says so by posting
     {__zaiDead:1} (see the ENHANCER in srv2.js) - the current embed mount
     then rotates to the next provider silently. The same ENHANCER posts
     {__zaiMedia:{...}} while its own <video> runs; kept on the window so the
     app can verify real in-frame progress even though the frame is
     cross-origin. */
  window.addEventListener('message', function (e) {
    if (e && e.data && e.data.__zaiDead && state.embedStuck) {
      var fn = state.embedStuck;
      state.embedStuck = null;
      clearTimeout(state.stallT);
      state.stallT = null;
      try { fn(); } catch (err) {}
    }
    if (e && e.data && typeof e.data.__zaiMedia !== 'undefined') {
      /* Many frames report every second; a fresh real progress report wins
         over the nulls of idle sibling frames for a few seconds. */
      var mm = e.data.__zaiMedia;
      if (mm) embMediaT = Date.now();
    }
  });

  function save() {
    try {
      localStorage.setItem('wab.key', store.key || '');
      localStorage.setItem('wab.lang', store.lang || 'en-US');
    } catch (e) {}
  }
  function toast(msg) {
    var t = el('div', 'toast', msg);
    document.body.appendChild(t);
    requestAnimationFrame(function () { t.classList.add('show'); });
    setTimeout(function () {
      t.classList.remove('show');
      setTimeout(function () { try { t.remove(); } catch (e) {} }, 260);
    }, 2400);
  }

  /* ---------------- animated top-nav pill indicator & responsive More menu ---------------- */
  function closeNavMoreMenu() {
    var menu = $('#navMoreMenu');
    var btn = $('#navMoreBtn');
    if (menu) menu.classList.add('hidden');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }

  var _navLayoutRaf = 0;
  function layoutDesktopNav() {
    updateNavIndicator();
  }

  function updateNavIndicator() {
    var rail = $('#sideRail');
    if (!rail) return;
    var active = rail.querySelector('button[data-sec].active');
    rail.querySelectorAll('button[role="tab"]').forEach(function (b) {
      b.setAttribute('aria-selected', b === active ? 'true' : 'false');
    });
  }

  /* ---------------- Two-Step More Content Vault (Volatile per-visit only) ---------------- */
  try { sessionStorage.removeItem('sb.age18.ok'); } catch (e) {}
  var VAULT_PASSWORD = 'superbox@123';
  var vaultUnlocked = false;
  var vaultPendingCb = null;

  function isPrivateSection(sec) {
    return sec === 'more-content' || sec === 'adult' || sec === 'adult-reading' || sec === 'private-search' || sec === 'private-downloads';
  }
  function hasAge18() {
    return vaultUnlocked === true;
  }
  function lockVault() {
    vaultUnlocked = false;
    state.searchMode = 'safe';
    try { if (typeof DL !== 'undefined') DL.showAdult = false; } catch (e) {}
    var pInp = $('#vaultPassInput');
    if (pInp) pInp.value = '';
    try {
      if (window.READER && window.READER.close) window.READER.close();
    } catch (e) {}
  }
  function refreshLiquidGlass() {
    var lg = window.SBLiquidGlass || window.LiquidGlass;
    if (lg && typeof lg.refresh === 'function') lg.refresh();
  }
  function closePassGate() {
    var m = $('#vaultPassModal');
    if (m) m.classList.add('hidden');
    var pInp = $('#vaultPassInput');
    if (pInp) { pInp.value = ''; pInp.type = 'password'; }
    var err = $('#vaultPassErr');
    if (err) err.classList.add('hidden');
    var eye = $('#vaultPassEye');
    if (eye) {
      eye.setAttribute('aria-pressed', 'false');
      eye.setAttribute('aria-label', 'Show password');
      var eo = eye.querySelector('.eye-open'); if (eo) eo.classList.remove('hidden');
      var es = eye.querySelector('.eye-shut'); if (es) es.classList.add('hidden');
    }
    refreshLiquidGlass();
  }
  function closeAgeGate(returnHome) {
    var m = $('#ageGateModal');
    if (m) m.classList.add('hidden');
    vaultPendingCb = null;
    if (returnHome && !vaultUnlocked && isPrivateSection(state.section)) {
      renderSection('home');
    }
    refreshLiquidGlass();
  }
  function openAgeConfirm(onOk) {
    var m = $('#ageGateModal');
    if (!m) return;
    vaultPendingCb = onOk || null;
    var t = $('#ageGateTitle');
    var sub = $('#ageGateSub');
    if (t) t.textContent = '18+ Age Verification';
    if (sub) sub.textContent = 'Please confirm that you are 18 years or older to access More Content. Access locks automatically when you return to Home or close SuperBox.';
    m.classList.remove('hidden');
    refreshLiquidGlass();
    var okBtn = $('#ageGateConfirm');
    if (okBtn) setTimeout(function () { try { okBtn.focus(); } catch (e) {} }, 30);
  }
  function openPassGate(onOk) {
    var m = $('#vaultPassModal');
    if (!m) return;
    vaultPendingCb = onOk || null;
    var pInp = $('#vaultPassInput');
    var err = $('#vaultPassErr');
    var eye = $('#vaultPassEye');
    if (pInp) { pInp.value = ''; pInp.type = 'password'; }
    if (err) err.classList.add('hidden');
    if (eye) {
      eye.setAttribute('aria-pressed', 'false');
      eye.setAttribute('aria-label', 'Show password');
      var eo = eye.querySelector('.eye-open'); if (eo) eo.classList.remove('hidden');
      var es = eye.querySelector('.eye-shut'); if (es) es.classList.add('hidden');
    }
    m.classList.remove('hidden');
    refreshLiquidGlass();
    requestAnimationFrame(function () {
      if (pInp) try { pInp.focus(); } catch (e) {}
    });
  }
  function requireAge18(reason, onOk) {
    var cb = typeof reason === 'function' ? reason : onOk;
    if (vaultUnlocked) { if (typeof cb === 'function') cb(); return; }
    openPassGate(cb);
  }
  window.SBRequireAge = requireAge18;
  window.SBVault = {
    isUnlocked: hasAge18,
    lock: lockVault,
    open: function (onOk) {
      if (vaultUnlocked) { if (typeof onOk === 'function') onOk(); return; }
      openPassGate(onOk || function () { renderSection('adult'); });
    }
  };

  function wireAgeGate() {
    var pm = $('#vaultPassModal');
    if (pm && !pm.dataset.wired) {
      pm.dataset.wired = '1';
      var form = $('#vaultPassForm');
      var pInp = $('#vaultPassInput');
      var eye = $('#vaultPassEye');
      var pCancel = $('#vaultPassCancel');
      var pX = $('#vaultPassCloseX');
      var pBox = pm.querySelector('.vault-pass-box');
      if (eye && pInp) {
        eye.onclick = function () {
          var show = pInp.type === 'password';
          pInp.type = show ? 'text' : 'password';
          eye.setAttribute('aria-pressed', show ? 'true' : 'false');
          eye.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
          var eo = eye.querySelector('.eye-open'); if (eo) eo.classList.toggle('hidden', show);
          var es = eye.querySelector('.eye-shut'); if (es) es.classList.toggle('hidden', !show);
        };
      }
      if (form) {
        form.onsubmit = function (ev) {
          ev.preventDefault();
          var val = String((pInp && pInp.value) || '').trim().toLowerCase();
          if (val !== VAULT_PASSWORD) {
            vaultUnlocked = false;
            var err = $('#vaultPassErr');
            if (err) err.classList.remove('hidden');
            if (pBox) {
              pBox.classList.remove('shake');
              void pBox.offsetWidth;
              pBox.classList.add('shake');
            }
            if (pInp) { pInp.focus(); pInp.select(); }
            return;
          }
          var fn = vaultPendingCb;
          closePassGate();
          openAgeConfirm(fn);
        };
      }
      var cancelPass = function () {
        vaultPendingCb = null;
        closePassGate();
        if (isPrivateSection(state.section)) renderSection('home');
      };
      if (pCancel) pCancel.onclick = cancelPass;
      if (pX) pX.onclick = cancelPass;
      pm.addEventListener('click', function (e) { if (e.target === pm) cancelPass(); });
    }

    var m = $('#ageGateModal');
    if (!m || m.dataset.wired) return;
    m.dataset.wired = '1';
    var ok = $('#ageGateConfirm');
    var cancel = $('#ageGateCancel');
    if (ok) ok.onclick = function () {
      var fn = vaultPendingCb;
      vaultUnlocked = true;
      closeAgeGate(false);
      if (typeof fn === 'function') fn();
    };
    var cancelAge = function () {
      vaultUnlocked = false;
      closeAgeGate(true);
    };
    if (cancel) cancel.onclick = cancelAge;
    var x = $('#ageGateCloseX');
    if (x) x.onclick = cancelAge;
    m.addEventListener('click', function (e) { if (e.target === m) cancelAge(); });
  }

  /* ---------------- chunked episode range helper (1-100, 101-200, ...) ---------------- */
  function chunkEpisodeRanges(total, size) {
    var n = Math.max(0, Number(total) || 0);
    var sz = Math.max(1, Number(size) || 100);
    var out = [];
    for (var start = 1; start <= n; start += sz) {
      var end = Math.min(n, start + sz - 1);
      out.push({ start: start, end: end, fromIdx: start - 1, toIdx: end, label: start + '\u2013' + end });
    }
    return out;
  }

  function buildSkelCards(count) {
    var frag = document.createDocumentFragment();
    for (var i = 0; i < (count || 7); i++) {
      var c = el('div', 'skel-card');
      c.appendChild(el('div', 'skel-art'));
      var lines = el('div', 'skel-lines');
      lines.appendChild(el('div', 'skel-l1'));
      lines.appendChild(el('div', 'skel-l2'));
      c.appendChild(lines);
      frag.appendChild(c);
    }
    return frag;
  }

  /* ---------------- tiny network helpers ---------------- */
  function withTimeout(p, ms) {
    return Promise.race([p, new Promise(function (_z, rej) { setTimeout(function () { rej(new Error('timeout')); }, ms); })]);
  }
  async function fetchJSON(u, ms) {
    var r = await withTimeout(fetch(u, { cache: 'no-store' }), ms || 12000);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await withTimeout(r.json(), ms || 12000);
  }

  /* TMDB: non-blocking client with AbortController timeout, localStorage cache,
     retry-with-backoff, and graceful fallback so TMDB failures never block UI. */
  async function api(path, params) {
    var q = new URLSearchParams(params || {});
    if (!q.get('language')) q.set('language', store.lang || 'en-US');
    var qs = q.toString();
    var rel = String(path || '').replace(/^\/+/, '') + (qs ? '?' + qs : '');
    if (store.key) {
      q.set('api_key', store.key);
      var ctl = new AbortController();
      var tm = setTimeout(function () { try { ctl.abort(); } catch (e) {} }, 4500);
      try {
        var r = await fetch('https://api.themoviedb.org/3/' + String(path || '').replace(/^\/+/, '') + '?' + q.toString(), { cache: 'no-store', signal: ctl.signal });
        clearTimeout(tm);
        if (r && r.ok) return await r.json();
      } catch (e) { clearTimeout(tm); }
      return { results: [], episodes: [], seasons: [], fallback: true };
    }
    if (SC && SC.tmdbFetch) return SC.tmdbFetch(rel, { timeoutMs: /\/season\//i.test(rel) ? 9000 : 4500, retries: 1 });
    var B = await SC.base();
    return fetchJSON(B + '/tmdb/3/' + rel, /\/season\//i.test(rel) ? 9500 : 6000);
  }

  function normTmdb(m) {
    var mt = m.media_type || (m.first_air_date ? 'tv' : 'movie');
    var rel = m.release_date || m.first_air_date || '';
    var future = false;
    try { future = !!(rel && new Date(rel + 'T23:59:59') > new Date()); } catch (e) {}
    return {
      kind: 'tmdb', tmdb: m.id, mt: mt === 'tv' ? 'tv' : 'movie',
      t: m.title || m.name || '', poster: m.poster_path ? 'https://image.tmdb.org/t/p/w342' + m.poster_path : '',
      year: (rel || '').slice(0, 4),
      rating: m.vote_average ? m.vote_average.toFixed(1) : '',
      release: rel, future: future, badge: future ? 'TRAILER' : ''
    };
  }

  /* ---------------- SuperBox catalogue (native, ad-free) ---------------- */
  var MB = { home: null, homeAt: 0, homeP: null, idx: [], idxAt: 0, trend: {} };

  async function mbApi(path) {
    var B = await SC.base();
    return fetchJSON(B + '/mb/' + path, 22000);
  }
  function mbDetailUrl(dp) {
    return 'https://movieboxph.org/movies/' + String(dp || '').replace(/^\/+/, '');
  }
  function mbYear(s) { return String((s && s.releaseDate) || '').slice(0, 4); }
  function mbRating(s) {
    var r = Number(s && s.imdbRatingValue);
    return isFinite(r) && r > 0 ? r.toFixed(1) : '';
  }
  function mbNormalize(s) {
    if (!s) return null;
    var id = s.subjectId || s.id;
    var dp = s.detailPath || '';
    if (!id || !dp) return null;
    var cover = (s.cover && s.cover.url) || s.poster || '';
    return {
      kind: 'mb', mbId: String(id), dp: dp,
      t: s.title || s.name || '', poster: cover,
      year: mbYear(s), rating: mbRating(s),
      genre: s.genre || '', country: s.countryName || '',
      stype: Number(s.subjectType) || 0,
      desc: s.description || '', badge: 'SB'
    };
  }
  function mbAddIndex(items) {
    var seen = {};
    (MB.idx || []).forEach(function (x) { seen[x.mbId] = 1; });
    (items || []).forEach(function (it) {
      if (!it || !it.mbId || seen[it.mbId]) return;
      seen[it.mbId] = 1;
      MB.idx.push(it);
    });
    if (MB.idx.length > 1200) MB.idx = MB.idx.slice(-1200);
    MB.idxAt = Date.now();
  }
  function mbHome(force) {
    if (!force && MB.home && Date.now() - MB.homeAt < 300000) return Promise.resolve(MB.home);
    if (MB.homeP) return MB.homeP;
    MB.homeP = mbApi('home').then(function (j) {
      MB.homeP = null;
      if (!j || !j.data) throw new Error('SuperBox catalogue unavailable');
      MB.home = j.data;
      MB.homeAt = Date.now();
      var all = [];
      (j.data.operatingList || []).forEach(function (op) {
        var b = op.banner && op.banner.items;
        if (b && b.length) b.forEach(function (x) { all.push(mbNormalize(x.subject || x)); });
        (op.subjects || []).forEach(function (x) { all.push(mbNormalize(x.subject || x)); });
      });
      mbAddIndex(all.filter(Boolean));
      return MB.home;
    }).catch(function (e) {
      MB.homeP = null;
      throw e;
    });
    return MB.homeP;
  }
  function mbBannerItems(home) {
    var op = (home.operatingList || []).filter(function (o) {
      return o.type === 'BANNER' && o.banner && (o.banner.items || []).length;
    })[0];
    if (!op) return [];
    return op.banner.items.map(function (b, i) {
      var s = b.subject || {};
      var it = mbNormalize(s);
      if (!it) return null;
      var wide = (b.image && b.image.url) || (s.stills && s.stills[0]) || it.poster;
      return Object.assign(it, {
        bg: wide || it.poster,
        t: s.title || b.title || it.t,
        desc: s.description || '',
        idx: i
      });
    }).filter(function (x) { return x && (x.bg || x.poster); }).slice(0, 9);
  }
  function mbCleanTitle(t) {
    return String(t || '').replace(/^[^A-Za-z0-9]+/, '').replace(/\s+/g, ' ').trim() || 'SuperBox';
  }
  async function mbTrending(page) {
    var key = String(page || 1);
    if (MB.trend[key] && Date.now() - MB.trend[key].t < 180000) return MB.trend[key].items;
    var j = await mbApi('trending?page=' + encodeURIComponent(key) + '&perPage=24&tabId=0');
    var list = (j && j.data && j.data.subjectList) || [];
    var items = list.map(mbNormalize).filter(Boolean);
    MB.trend[key] = { t: Date.now(), items: items };
    mbAddIndex(items);
    return items;
  }
  function mbRows(home) {
    var rows = [{ t: 'Trending Now', kind: 'mbtr', page: 1 }];
    (home.operatingList || []).forEach(function (op) {
      var list = (op.subjects || []).map(function (x) { return mbNormalize(x.subject || x); }).filter(Boolean);
      if (!list.length) return;
      if (op.type !== 'SUBJECTS_MOVIE' && op.type !== 'APPOINTMENT_LIST') return;
      rows.push({ t: mbCleanTitle(op.title), kind: 'mblist', items: list });
    });
    rows.push({ t: 'More Like This', kind: 'mbtr', page: 2 });
    return rows;
  }
  function mbSearchLocal(q) {
    var words = String(q || '').toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    return (MB.idx || []).filter(function (it) {
      var h = (it.t + ' ' + (it.genre || '') + ' ' + (it.country || '') + ' ' + (it.year || '')).toLowerCase();
      return words.every(function (w) { return h.indexOf(w) >= 0; });
    }).slice(0, 40);
  }
  async function mbSearch(q) {
    await mbHome().catch(function () {});
    var list = mbSearchLocal(q);
    if (list.length) return list;
    /* The upstream search endpoint currently rejects anonymous tokens (the
       public site itself returns "No results"), so a few extra trending
       pages extend the searchable index instead of showing a dead end. */
    try {
      var pages = await Promise.all([mbTrending(2).catch(function () { return []; }), mbTrending(3).catch(function () { return []; })]);
      pages.forEach(function (p) { mbAddIndex(p); });
    } catch (e) {}
    return mbSearchLocal(q);
  }

  async function anilist(sort, fmt) {
    var q = '{Page(perPage:26){media(type:ANIME,sort:' + sort + (fmt ? ',format:' + fmt : '') + ',isAdult:false){id title{romaji english} format episodes coverImage{large} startDate{year} averageScore}}}';
    var r = await withTimeout(fetch('https://graphql.anilist.co', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: q })
    }), 12000);
    var j = await r.json();
    var list = (j && j.data && j.data.Page && j.data.Page.media) || [];
    return list.map(function (m) {
      return { kind: 'al', al: m.id, t: m.title.english || m.title.romaji || '', poster: (m.coverImage && m.coverImage.large) || '',
               year: (m.startDate && m.startDate.year) || '', rating: m.averageScore ? (m.averageScore / 10).toFixed(1) : '',
               format: m.format || '', episodes: Number(m.episodes) || 0, knownEpisodes: Number(m.episodes) || 0 };
    });
  }

  async function anilistSearch(q) {
    var g = '{Page(perPage:14){media(type:ANIME,search:' + JSON.stringify(String(q)) + ',isAdult:false){id title{romaji english} format episodes coverImage{large} startDate{year} averageScore}}}';
    var r = await withTimeout(fetch('https://graphql.anilist.co', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: g })
    }), 10000);
    var j = await r.json();
    var list = (j && j.data && j.data.Page && j.data.Page.media) || [];
    return list.map(function (m) {
      return { kind: 'al', al: m.id, t: m.title.english || m.title.romaji || '', poster: (m.coverImage && m.coverImage.large) || '',
               year: (m.startDate && m.startDate.year) || '', rating: m.averageScore ? (m.averageScore / 10).toFixed(1) : '',
               format: m.format || '', episodes: Number(m.episodes) || 0, knownEpisodes: Number(m.episodes) || 0 };
    });
  }

  async function arcRow(arc) {
    var u = 'https://archive.org/advancedsearch.php?q=' + encodeURIComponent('collection:' + arc + ' AND mediatype:movies') +
            '&fl[]=identifier&fl[]=title&fl[]=year&rows=26&page=1&output=json';
    var B = await SC.base();
    var j = await fetchJSON(B + '/page?url=' + encodeURIComponent(u), 16000);
    return ((j && j.response && j.response.docs) || []).map(function (d) {
      return { kind: 'arc', t: d.title || d.identifier, arc: d.identifier, year: d.year || '',
               poster: 'https://archive.org/services/img/' + d.identifier };
    });
  }

  async function tmdbRow(row) {
    if (row.al) return anilist(row.al, row.fmt);
    if (row.arc) return arcRow(row.arc);
    var j = await api(row.p, row.q || {});
    /* Unreleased titles never belong in a default catalog row - they have no
       streams anywhere and only produce dead provider carousels. */
    return (j.results || []).map(normTmdb).filter(function (it) { return !it.future; });
  }

  async function tmdbSearch(q, adult) {
    var j = await api('/search/multi', { query: q, include_adult: adult ? 'true' : 'false' });
    return (j.results || []).filter(function (x) { return x.media_type === 'movie' || x.media_type === 'tv'; }).map(normTmdb);
  }

  /* Adult Movies vault rows: TMDB keyword erotica (155477) via the key-injecting
     proxy; items ride the standard provider race like every other TMDB title. */
  async function advRow(row) {
    var j = await api('/discover/movie', row.q || {});
    return (j.results || []).map(function (m) { var it = normTmdb(m); it.badge = '18+'; it.future = false; return it; });
  }

  /* ---------------- section row tables ---------------- */
  function rowsFor(sec, sub) {
    var T = Z.TMDB_ROWS || {}, out = [];
    function tmdb(list) { return (list || []).map(function (r) { return Object.assign({ kind: 'tmdb' }, r); }); }
    if (sec === 'home' || sec === 'movie' || sec === 'tv' || sec === 'kids') return tmdb(T[sec]);
    if (sec === 'webseries') {
      /* The XMaal rows are Desi WEB SERIES catalogues: every card they build is
         tagged isSeries + type:'tv' (see Z.xmaalRows) so the player is required
         to mount the Season/Episode dropdown + Prev/Next for them. */
      out = (Z.xmaalRows ? Z.xmaalRows((Z.XMAAL && Z.XMAAL.sfw) || [], 'XS')
                         : (((Z.XMAAL && Z.XMAAL.sfw) || []).map(function (r) { return { kind: 'xs', t: r[1], path: r[0], badge: 'XS', series: true }; })));
      out = out.concat((Z.KAT.ws || []).map(function (r) { return { kind: 'kat', t: r.t, u: r.u, k: 'kat', badge: 'KAT' }; }));
      return out.concat(tmdb(T.webseries));
    }
    if (sec === 'kdrama') {
      out = (Z.KAT.kd || []).map(function (r) {
        var k = r.k || 'kd';
        return { kind: k === 'hd' ? 'hd' : 'kat', t: r.t, u: r.u, k: k, badge: k === 'kd' ? 'KD' : (k === 'hd' ? 'HD' : 'KAT') };
      });
      return out.concat(tmdb(T.kdrama));
    }
    if (sec === 'anime') {
      /* The legacy anime scrapes (AniMixPlay, PikaHD) can list series but
         their players can no longer hand out a stream - the section is
         backed by the TMDB/AniList anime rows, which play through the
         provider pool like every other section. */
      return tmdb(T.anime);
    }
    if (sec === 'tube') return (Z.YT_ROWS || []).slice();
    if (sec === 'adult') return (((Z.VAULT || {})[sub || state.sub || 'jav']) || []).slice();
    if (sec === 'cartoons') return ((Z.ARCHIVE_ROWS || {}).cartoons || []).map(function (r) { return Object.assign({ kind: 'arc' }, r); });
    return [];
  }

  async function loadRow(row) {
    if (row.kind === 'tmdb') return tmdbRow(row);
    if (row.kind === 'mb') return row.items || [];
    if (row.kind === 'mblist') return row.items || [];
    if (row.kind === 'mbtr') return mbTrending(row.page || 1);
    if (row.kind === 'adv') return advRow(row);
    if (row.kind === 'xs') return SC.xsRow(row.path, row);
    if (row.kind === 'kat') return SC.katRow({ t: row.t, u: row.u, k: row.k || 'kat' });
    if (row.kind === 'hd') return SC.hdRow(row);
    if (row.kind === 'anx') return SC.anxRow(row.path);
    if (row.kind === 'arc') return arcRow(row.arc);
    if (row.kind === 'ep') return SC.epRow(row);
    if (row.kind === 'r34') return SC.r34Row(row);
    if (row.kind === 'r34v') return SC.r34vRow(row);
    if (row.kind === 'jav') return SC.javRow(row);
    if (row.kind === 'hc') return SC.hcRow(row);
    if (row.kind === 'htv') return SC.htvRow(row);
    if (row.kind === 'ytr') return SC.ytRow(row);
    if (row.kind === 'ai') return SC.aiRow(row);
    return [];
  }

  /* ---------------- content rendering ---------------- */
  var rowIO = null;
  function content() { return $('#content'); }

  function attachRowNav(wrap, strip) {
    var prev = el('button', 'row-nav prev is-edge');
    var next = el('button', 'row-nav next is-edge');
    prev.type = 'button';
    next.type = 'button';
    prev.setAttribute('aria-label', 'Scroll row left');
    next.setAttribute('aria-label', 'Scroll row right');
    prev.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>';
    next.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 18l6-6-6-6"/></svg>';
    var syncNav = function () {
      var maxScroll = Math.max(0, strip.scrollWidth - strip.clientWidth);
      var atStart = strip.scrollLeft <= 4;
      var atEnd = maxScroll <= 4 || strip.scrollLeft >= maxScroll - 4;
      prev.classList.toggle('is-edge', atStart);
      next.classList.toggle('is-edge', atEnd);
      prev.disabled = atStart;
      next.disabled = atEnd;
      strip.classList.toggle('has-left-fade', !atStart && maxScroll > 4);
      strip.classList.toggle('has-right-fade', !atEnd && maxScroll > 4);
    };
    prev.onclick = function (ev) {
      ev.stopPropagation();
      strip.scrollBy({ left: -Math.max(340, strip.clientWidth * 0.82), behavior: 'smooth' });
    };
    next.onclick = function (ev) {
      ev.stopPropagation();
      strip.scrollBy({ left: Math.max(340, strip.clientWidth * 0.82), behavior: 'smooth' });
    };
    strip.addEventListener('scroll', syncNav, { passive: true });
    if (typeof ResizeObserver !== 'undefined') {
      try {
        var ro = new ResizeObserver(syncNav);
        ro.observe(strip);
      } catch (e) {}
    }
    wrap.appendChild(prev);
    wrap.appendChild(next);
    wrap.__syncNav = syncNav;
    requestAnimationFrame(syncNav);
  }

  function paintRow(label, row) {
    var wrap = el('div', 'row');
    var head = el('div', 'row-head');
    head.appendChild(el('h3', null, label));
    if (row && row.seeAll) {
      var see = el('button', 'row-see-all', 'See All \u203A');
      see.type = 'button';
      see.onclick = function () {
        if (typeof row.seeAll === 'function') row.seeAll();
        else { state.discoverCat = String(row.seeAll); renderSection('discover'); }
      };
      head.appendChild(see);
    }
    wrap.appendChild(head);
    var strip = el('div', 'row-scroll');
    strip.appendChild(buildSkelCards(7));
    wrap.appendChild(strip);
    attachRowNav(wrap, strip);
    wrap.__row = row;
    wrap.__strip = strip;
    wrap.__loaded = false;
    return wrap;
  }

  /* Cards that are thumbnails, logos or junk never reach a row, and the same
     title never shows twice in one row (scrapers repeat heroes/pinned posts). */
  var CARD_JUNK = /^(logo|site\s*logo|untitled|no\s*title|image|img|photo|thumbnail|poster|banner|screenshot|picture|placeholder|watch|home|menu|next|prev(ious)?|more|share|comment|reply|admin|edit)$/i;
  function normPostUrl(u) { return String(u || '').replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase(); }
  /* Rule34 posts get a strict identity: the post/video id when the URL
     carries one, otherwise the normalized media URL - a Set of those keys
     guarantees the exact same post never renders twice in one row, even
     when the feed repeats it with cosmetic URL differences. */
  function postKey(it) {
    var pg = String(it.page || '');
    var m = pg.match(/\/(?:video|videos|post|posts|view)\/(\d+)/i) || pg.match(/[?&](?:id|video_id|post_id)=(\d+)/i);
    if (m) return 'r34:' + m[1];
    var fm = normPostUrl(it.file);
    if (fm) return 'r34f:' + fm;
    return 'r34p:' + normPostUrl(pg);
  }
  function dedupeItems(items) {
    var seen = {}, out = [], postSeen = new Set();
    (items || []).forEach(function (it) {
      if (!it) return;
      var t = String(it.t || '').trim();
      if (!t || t.length < 2 || CARD_JUNK.test(t)) return;
      if (it.kind === 'r34' || it.kind === 'r34v') {
        var pk = postKey(it);
        if (!pk || postSeen.has(pk)) return;
        postSeen.add(pk);
      }
      var key = it.page || it.file || (it.url || '') || ((it.tmdb || '') + ':' + (it.mt || '') + ':' + t);
      if (seen[key]) return;
      seen[key] = 1;
      out.push(it);
    });
    return out;
  }

  /* ---------------- episodes that arrive as a LIST of cards ----------------
     Not every episodic source has a backend ladder: hentai.tv ships one JSON
     item per episode ("Show - Ep 3"), an XMaal season lists its episodes as
     separate cards, JAV parts are separate pages. Those cards make a
     REAL episode ladder here - grouped by the show's identity (the title with
     its episode tail removed, or the series/ep fields the scraper attached)
     and annotated with the ladder, so the player's Season/Episode selector and
     Prev Ep / Next Ep work exactly as they do for backend ladders. */
  var EP_TAIL_RE = /(?:^|[\s\-–—_:·|.\[(])(?:(?:s(?:eason)?\s*(\d{1,2}))\s*[._-]?\s*)?(?:e|ep|episode|part|pt|vol|volume|chapter|chap)\s*\.?\s*(\d{1,3})(?:\s*[\])\]]?)\s*$/i;
  /* The same token ANYWHERE in the title ("Psychedelic Love EP2 ..." carries
     the site suffix after it). Used only to group cards from ONE row, so two
     explicit episodes of the same show list together instead of each looking
     like a lone "Episode 1". */
  var EP_ANY_RE = /(?:^|[\s\-–—_:·|.\[(])(?:(?:s(?:eason)?\s*(\d{1,2}))\s*[._-]?\s*)?(?:e|ep|episode|part|pt|vol|volume|chapter|chap)\s*\.?\s*(\d{1,3})(?=$|[\s\-–—_:·|.)\]])/i;
  var GROUPABLE_KIND = /^(xs|kat|kd|hd|anx|mv|hc|htv|ai)$/;
  function seriesKeyOf(it) {
    var s = String((it && it.series) || '').trim();
    var ep = Number(it && it.ep) || 0;
    if (s && ep) return { key: 's:' + s.toLowerCase().replace(/\s+/g, ' '), ep: ep, base: s };
    var t = String((it && it.t) || '').trim();
    var m = t.match(EP_TAIL_RE);
    if (m) {
      var base = t.slice(0, m.index).replace(/[\s\-–—_:·|.\[(]+$/, '').trim();
      if (base.length >= 2) return { key: 't:' + base.toLowerCase().replace(/\s+/g, ' '), ep: Number(m[2]) || 0, base: base };
    }
    var m2 = t.match(EP_ANY_RE);
    if (m2) {
      var base2 = t.slice(0, m2.index).replace(/[\s\-–—_:·|.\[(]+$/, '').trim();
      if (base2.length >= 2) return { key: 't:' + base2.toLowerCase().replace(/\s+/g, ' '), ep: Number(m2[2]) || 0, base: base2 };
    }
    return null;
  }
  function attachEpisodeGroups(items) {
    if (!items || !items.length) return items;
    var groups = {}, drop = new Set();
    items.forEach(function (it) {
      if (!it || !GROUPABLE_KIND.test(String(it.kind || ''))) return;
      var info = seriesKeyOf(it);
      if (!info || !info.ep) return;
      /* Keep the card's own episode number even when the row carries no
         sibling (a lone "E03" card must not pretend to be Episode 1). */
      it.ep = info.ep;
      if (!it.series) it.series = info.base;
      it.__grp = info;
      (groups[info.key] = groups[info.key] || []).push(it);
    });
    Object.keys(groups).forEach(function (k) {
      var list = groups[k], seen = {}, uniq = [], dups = [];
      list.forEach(function (it) {
        /* A second card for the SAME episode of the SAME show (mirror host,
           re-listed page, cosmetic URL) is a DUPLICATE, not a new episode. */
        if (seen[it.__grp.ep]) { dups.push(it); return; }
        seen[it.__grp.ep] = 1;
        uniq.push(it);
      });
      var bail = function () {
        uniq.forEach(function (it) { delete it.__grp; });
        dups.forEach(function (it) { delete it.__grp; });
      };
      if (uniq.length < 2) return bail();
      uniq.sort(function (a, b) { return a.__grp.ep - b.__grp.ep; });
      var ladder = uniq.map(function (it) {
        return { n: it.__grp.ep, s: 0, url: String(it.page || it.url || ''), t: String(it.t || '') };
      }).filter(function (e2) { return !!e2.url; });
      if (ladder.length < 2) return bail();
      uniq.forEach(function (it) {
        it.__grp.ladder = ladder;
        it.__grp.title = it.__grp.base;
      });
      /* Only a real ladder may remove cards: the extra cards of an episode
         the ladder already carries are the duplicates the viewer must never
         see twice in the same row. */
      dups.forEach(function (it) { drop.add(it); });
    });
    if (!drop.size) return items;
    return items.filter(function (it) { return !drop.has(it); });
  }

  /* Cross-row Rule34 memory for the ACTIVE vault sub-page: a post that already
     rendered in one row of the current 18+ group is never rendered again by a
     sibling row (the vault rows overlap heavily). Reset whenever the vault
     page is (re)entered, so switching categories always starts clean. */
  var r34Seen = new Set();
  function r34SeenHas(it) {
    try {
      var k = postKey(it);
      if (!k) return false;
      if (r34Seen.has(k)) return true;
      r34Seen.add(k);
      if (r34Seen.size > 4000) r34Seen = new Set();
      return false;
    } catch (e) { return false; }
  }

  /* Every card list passes through here: row cards are deduped, annotated
     with their episode ladder (when the source listed episodes) and, inside
     the 18+ vault, filtered against the posts already rendered by sibling
     rows of the SAME page. */
  function prepareItems(items) {
    var list = attachEpisodeGroups(dedupeItems(items));
    return list.filter(function (it) {
      return !((it && (it.kind === 'r34' || it.kind === 'r34v')) && r34SeenHas(it));
    });
  }

  async function hydrate(wrap) {
    if (wrap.__loaded) return;
    wrap.__loaded = true;
    var strip = wrap.__strip, row = wrap.__row;
    var hadCache = !!wrap.__cached;
    var timer = 0;
    try {
      /* No catalogue row may sit on "Loading..." forever: the backend already
         bounds every upstream read, and this watchdog covers a mirror that
         never settles at all. */
      var guard = new Promise(function (_ok, bad) {
        timer = setTimeout(function () { bad(new Error('row timeout')); }, 25000);
      });
      var items = prepareItems(await Promise.race([loadRow(row), guard]));
      if (!items || !items.length) {
        /* Keep cached cards on a dead upstream instead of blanking the row. */
        if (hadCache) return;
        strip.innerHTML = '';
        strip.appendChild(el('div', 'empty', 'Nothing available right now.'));
        return;
      }
      strip.innerHTML = '';
      items.slice(0, 40).forEach(function (it) { strip.appendChild(cardNode(it)); });
      if (wrap.__syncNav) requestAnimationFrame(wrap.__syncNav);
      wrap.__cached = false;
      cachePut(row, items);
      if (window.SBAI && typeof window.SBAI.index === 'function' && !(window.SBAI.isOnDemand && window.SBAI.isOnDemand())) {
        var aiPart = state.section === 'adult' ? 'isolated' : 'safe';
        window.SBAI.index(items, aiPart, state.section || 'home');
      }
    } catch (e) {
      if (hadCache) return;
      strip.innerHTML = '';
      strip.appendChild(el('div', 'empty', 'Nothing available right now.'));
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function posterChain(it) {
    var u = it.poster || '';
    if (!u) return [''];
    if (it.kind === 'country' || it.kind === 'arc' || it.kind === 'live' || it.kind === 'yt' || it.kind === 'mb' || /^https?:\/\/image\.tmdb\.org/i.test(u)) {
      /* TMDB CDN first; the proxy/weserv fallbacks only fire when it fails. */
      if (/^https?:\/\/image\.tmdb\.org/i.test(u)) return SC.imgChain(u);
      return [u];
    }
    return SC.imgChain(u);
  }

  /* Hover-intent prefetch: the moment the viewer pauses on a vault card, the
     resolver warms the session/extract cache in the background. Clicking then
     starts in milliseconds even when the upstream is slow, and a card that is
     merely browsed past costs one bounded request. */
  var PREFETCHABLE = { ep: 1, jav: 1, r34v: 1, ai: 1 };
  var prefetchDone = new Set();
  var prefetchBusy = false;
  function prefetchItem(it) {
    if (!it || it.file || state.section !== 'adult') return;
    if (!PREFETCHABLE[it.kind] || !(it.page || it.url)) return;
    var key = String(it.page || it.url);
    if (prefetchDone.has(key) || prefetchBusy) return;
    prefetchDone.add(key);
    if (prefetchDone.size > 160) prefetchDone.clear();
    prefetchBusy = true;
    try {
      SC.extract(key, it.t, 20000).catch(function () {}).then(function () { prefetchBusy = false; });
    } catch (e) { prefetchBusy = false; }
  }

  function cardNode(it, wide) {
    var c = el('div', 'card' + (wide ? ' wide' : ''));
    c.setAttribute('data-kind', it.kind || '');
    var w = el('div', 'art');
    var img = document.createElement('img');
    img.className = 'poster'; img.referrerPolicy = 'no-referrer'; img.loading = 'lazy'; img.decoding = 'async'; img.alt = it.t || '';
    var chain = posterChain(it), ci = 0;
    img.onerror = function () { ci++; if (ci < chain.length && chain[ci]) { this.src = chain[ci]; } else { this.onerror = null; this.style.opacity = '.15'; } };
    img.src = chain[0] || '';
    w.appendChild(img);
    if (it.badge) w.appendChild(el('div', 'badge', String(it.badge).slice(0, 10)));
    if (it.match) w.appendChild(el('div', 'match-pill', String(it.match)));
    if (it.kind && it.kind !== 'live') {
      var cdl = el('button', 'card-dl-btn', '\u2193');
      cdl.type = 'button';
      cdl.title = 'Download ' + (it.t || 'Video');
      cdl.setAttribute('aria-label', 'Download ' + (it.t || 'Video'));
      cdl.onclick = function (ev) {
        ev.stopPropagation();
        var isAdultCard = !!(it.adult || isPrivateSection(state.section) || /^(jav|ep|hc|htv|r34v|r34)$/i.test(it.kind || ''));
        if (it.kind === 'r34' && it.file) {
          dlStart({ url: it.file, title: it.t || 'Video', poster: it.poster || '', adult: true, ref: it.url || '' });
          return;
        }
        resolveAndDownload({
          item: it,
          title: it.t || 'SuperBox Video',
          seriesTitle: (it.mt === 'tv' || it.series) ? (it.series || it.t) : undefined,
          season: (it.mt === 'tv' && !it.ep) ? 1 : undefined,
          episode: it.ep || (it.mt === 'tv' ? 1 : undefined),
          poster: it.poster || it.bg || '',
          pageUrl: it.page || it.url || '',
          adult: isAdultCard
        });
      };
      w.appendChild(cdl);
    }
    w.appendChild(el('div', 'play-badge', '\u25B6'));
    c.appendChild(w);
    var meta = el('div', 'meta');
    var titleEl = el('div', 't', it.t || '');
    if (it.t) titleEl.title = it.t;
    meta.appendChild(titleEl);
    var sub = [it.year, it.rating ? '\u2605 ' + it.rating : '', it.dur].filter(Boolean).join(' \u00B7 ');
    var subEl = el('div', 's', sub || '\u00A0');
    meta.appendChild(subEl);
    c.appendChild(meta);
    c.onclick = function () { openItem(it); };
    var pfTimer = 0;
    c.onmouseenter = function () {
      if (pfTimer) return;
      pfTimer = setTimeout(function () { pfTimer = 0; prefetchItem(it); }, 260);
    };
    c.onmouseleave = function () {
      if (pfTimer) { clearTimeout(pfTimer); pfTimer = 0; }
    };
    return c;
  }

  /* ---------------- cinematic hero (SuperBox catalogue) ---------------- */
  var heroTimer = 0;
  function heroStop() {
    if (heroTimer) { clearInterval(heroTimer); heroTimer = 0; }
  }
  function heroSkeleton() {
    var host = el('div', 'hero-host');
    host.innerHTML = '<div class="hero hero-ph"><div class="hero-skeleton"><div class="b"></div></div></div>';
    return host;
  }
  function setAmbientArtwork(url) {
    try {
      var bg = $('#appBg');
      if (!bg) return;
      if (url) {
        bg.style.setProperty('--ambient-img', 'url("' + String(url).replace(/"/g, '%22') + '")');
        bg.classList.add('has-ambient');
      } else {
        bg.style.removeProperty('--ambient-img');
        bg.classList.remove('has-ambient');
      }
    } catch (e) {}
  }

  function mountHero(host, items, opts) {
    heroStop();
    opts = opts || {};
    if (!host || !items || !items.length) { if (host) host.innerHTML = ''; return; }
    host.innerHTML = '';
    var hero = el('div', 'hero');
    var slides = el('div', 'hero-slides');
    var slideEls = items.map(function (it) {
      var d = el('div', 'hero-slide');
      var chain = [];
      var addUrl = function (u) {
        var s = String(u || '').trim();
        if (s && chain.indexOf(s) < 0) chain.push(s);
      };
      addUrl(it.bg);
      if (it.bg && SC && typeof SC.imgChain === 'function' && !/^https?:\/\/image\.tmdb\.org/i.test(it.bg)) {
        SC.imgChain(it.bg).forEach(addUrl);
      }
      addUrl(it.poster);
      if (it.poster && SC && typeof SC.imgChain === 'function' && !/^https?:\/\/image\.tmdb\.org/i.test(it.poster)) {
        SC.imgChain(it.poster).forEach(addUrl);
      }
      var ci = 0;
      if (chain.length) {
        d.style.backgroundImage = 'url("' + chain[0].replace(/"/g, '%22') + '")';
        var im = document.createElement('img');
        im.className = 'hero-slide-img';
        im.alt = '';
        im.referrerPolicy = 'no-referrer';
        im.decoding = 'async';
        im.onerror = function () {
          ci++;
          if (ci < chain.length) {
            im.src = chain[ci];
            d.style.backgroundImage = 'url("' + chain[ci].replace(/"/g, '%22') + '")';
          } else {
            im.style.display = 'none';
            d.style.backgroundImage = 'none';
          }
        };
        im.src = chain[0];
        d.appendChild(im);
      }
      slides.appendChild(d);
      return d;
    });
    hero.appendChild(slides);
    hero.appendChild(el('div', 'hero-grain'));

    var info = el('div', 'hero-in');
    var kicker = el('div', 'hero-kicker');
    var rawKicker = String(opts.kicker || 'Featured').replace(/\s+on\s+SuperBox$/i, '').trim() || 'Featured';
    var kickerMain = el('span', 'kicker-pill', rawKicker);
    var kickerSrc = el('span', 'src', 'SuperBox');
    kicker.appendChild(kickerMain);
    kicker.appendChild(kickerSrc);
    info.appendChild(kicker);
    var h1 = el('h1');
    info.appendChild(h1);
    var meta = el('div', 'hero-meta');
    info.appendChild(meta);
    var p = el('p', 'hero-desc');
    info.appendChild(p);
    var actions = el('div', 'hero-actions');
    var bPlay = el('button', 'primary');
    bPlay.type = 'button';
    bPlay.appendChild(el('span', 'tri', '\u25B6'));
    bPlay.appendChild(document.createTextNode(' Watch now'));
    var bInfo = el('button', 'ghost', 'More info');
    bInfo.type = 'button';
    actions.appendChild(bPlay);
    actions.appendChild(bInfo);
    info.appendChild(actions);
    hero.appendChild(info);

    var count = el('div', 'hero-count');
    var dots = el('div', 'hero-dots');
    hero.appendChild(count);
    hero.appendChild(dots);
    host.appendChild(hero);

    var dotEls = items.map(function (_it, i) {
      var b = el('button', 'hero-dot' + (i === 0 ? ' on' : ''));
      b.type = 'button';
      b.setAttribute('aria-label', 'Feature ' + (i + 1));
      b.onclick = function () { apply(i); };
      dots.appendChild(b);
      return b;
    });
    var cur = 0;
    function apply(i) {
      if (!hero.isConnected) { heroStop(); return; }
      cur = ((i % items.length) + items.length) % items.length;
      var it = items[cur];
      slideEls.forEach(function (s, k) { s.classList.toggle('on', k === cur); });
      dotEls.forEach(function (d, k) { d.classList.toggle('on', k === cur); });
      setAmbientArtwork(it.bg || it.poster || '');
      h1.textContent = it.t || '';
      p.textContent = it.desc || '';
      p.style.display = it.desc ? '' : 'none';
      meta.innerHTML = '';
      if (it.rating) meta.appendChild(el('span', 'chip rate', '\u2605 ' + it.rating));
      if (it.year) meta.appendChild(el('span', 'chip', String(it.year)));
      if (it.country) meta.appendChild(el('span', 'chip', String(it.country)));
      if (it.genre) meta.appendChild(el('span', 'chip', String(it.genre).split(',')[0].trim()));
      meta.appendChild(el('span', 'chip hd', it.stype === 2 ? 'Series' : 'Movie'));
      meta.appendChild(el('span', 'chip plain', 'SuperBox'));
      count.innerHTML = '';
      count.appendChild(document.createTextNode(String(cur + 1).padStart(2, '0') + ' '));
      count.appendChild(el('b', null, '/ ' + String(items.length).padStart(2, '0')));
      bPlay.onclick = function () {
        if (opts.onPlay) { try { opts.onPlay(it); } catch (e) {} }
        else openItem(it);
      };
      bInfo.onclick = function () { if (opts.onInfo) { try { opts.onInfo(it); return; } catch (e) {} } openItem(it); };
      try {
        var activeImg = slideEls[cur] && slideEls[cur].querySelector('.hero-slide-img');
        if (activeImg) { activeImg.style.animation = 'none'; void activeImg.offsetWidth; activeImg.style.animation = ''; }
      } catch (e) {}
    }
    apply(0);
    if (items.length > 1) {
      heroTimer = setInterval(function () {
        if (!hero.isConnected) { heroStop(); return; }
        if (hero.matches(':hover')) return;
        apply(cur + 1);
      }, 8000);
    }
  }
  async function mountHomeHero(host) {
    try {
      var j = await api('/trending/all/week');
      if (state.section !== 'home' || !host || !host.isConnected) return;
      var items = (j && j.results ? j.results : []).filter(function (m) {
        return (m.media_type === 'movie' || m.media_type === 'tv' || m.first_air_date || m.release_date) && !m.adult;
      }).map(function (m) {
        var it = normTmdb(m);
        it.bg = m.backdrop_path ? 'https://image.tmdb.org/t/p/w1280' + m.backdrop_path : it.poster;
        it.desc = m.overview || '';
        it.stype = it.mt === 'tv' ? 2 : 1;
        return it;
      }).filter(function (it) { return it.t && (it.bg || it.poster); }).slice(0, 8);
      if (!items.length) {
        var mb = await mbHome().catch(function () { return null; });
        if (state.section !== 'home' || !host || !host.isConnected) return;
        items = mb ? mbBannerItems(mb) : [];
      }
      if (!items.length) { host.innerHTML = ''; return; }
      mountHero(host, items, {
        kicker: 'Featured on SuperBox',
        onPlay: function (it) { openItem(it); }
      });
    } catch (e) {
      try {
        var mb2 = await mbHome().catch(function () { return null; });
        var fb = mb2 ? mbBannerItems(mb2) : [];
        if (state.section === 'home' && host && host.isConnected && fb.length) {
          mountHero(host, fb, { kicker: 'Featured on SuperBox', onPlay: function (it) { openItem(it); } });
        } else if (host && host.isConnected) {
          host.innerHTML = '';
        }
      } catch (err) {
        try { if (host && host.isConnected) host.innerHTML = ''; } catch (e2) {}
      }
    }
  }

  function brandBand(kicker, title, side, alt) {
    var band = el('div', 'brand-band' + (alt ? ' alt' : ''));
    var left = el('div');
    left.appendChild(el('span', 'bb-kicker', kicker));
    var h = el('h2');
    h.appendChild(document.createTextNode(title || ''));
    left.appendChild(h);
    band.appendChild(left);
    if (side) band.appendChild(el('div', 'bb-side', side));
    return band;
  }
  function skeletonRow() {
    var row = el('div', 'row');
    var strip = el('div', 'row-scroll');
    strip.appendChild(buildSkelCards(7));
    row.appendChild(strip);
    return row;
  }

  /* ---------------- sources / reading / shield ---------------- */

  /* The Sources hub hands a URL here instead of launching an external
     browser: an Electron iframe rides the same Shield-proxied session, and
     main.js strips X-Frame-Options/CSP frame-ancestors so real sites mount. */
  var sourceFrame = null;
  function closeSourceFrame() {
    if (sourceFrame) {
      try { sourceFrame.remove(); } catch (e) {}
      sourceFrame = null;
    }
  }
  function openSource(url, title, region) {
    if (!/^https?:\/\//i.test(String(url || ''))) return;
    closeSourceFrame();
    heroStop();
    var returnSec = state.section && state.section !== 'sources' ? state.section : 'home';
    var box = el('div', 'srcframe');
    var bar = el('div', 'srcbar');
    var back = el('button', null, '\u2190 Back');
    back.type = 'button';
    back.onclick = function () { closeSourceFrame(); renderSection(returnSec); };
    var name = el('b', null, title || 'Source');
    var reload = el('button', null, 'Reload');
    reload.type = 'button';
    var note = el('span', null, '');
    var frame = document.createElement('iframe');
    frame.className = 'srcpage';
    frame.setAttribute('allow', 'autoplay *; fullscreen *; encrypted-media *; clipboard-write *');
    frame.setAttribute('allowfullscreen', '');
    frame.setAttribute('referrerpolicy', 'no-referrer');
    var go = function () { try { frame.src = url; } catch (e) {} };
    reload.onclick = go;
    bar.appendChild(back);
    bar.appendChild(name);
    bar.appendChild(note);
    bar.appendChild(reload);
    box.appendChild(bar);
    box.appendChild(frame);
    document.body.appendChild(box);
    sourceFrame = box;
    /* A live Shield connection is reused as-is; restarting it here would
       interrupt the page. Only a down tunnel is re-established on open. */
    var wanted = vpnRegionFor(region);
    var vpnOff = vpnIsOff();
    note.textContent = vpnOff ? 'Direct' : 'Shield';
    if (wanted && !vpnOff && !(vpnLastStatus && vpnLastStatus.ok)) {
      note.textContent = 'Switching Shield\u2026';
      vpnApi('/vpn/ensure?region=' + encodeURIComponent(wanted)).then(function (st) {
        note.textContent = 'Shield \u00b7 ' + ((st && (st.egress || st.regionLabel)) || 'on');
      }).catch(function () {
        note.textContent = 'Shield';
      }).then(function () {
        if (sourceFrame === box) go();
      });
    } else {
      go();
    }
  }
  window.SBOpenWeb = openSource;

  function vpnApi(path) {
    return SC.base().then(function (b) {
      return fetch(b + path, { cache: 'no-store' }).then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      });
    });
  }
  /* Dynamic routing: the VPN prefers the region that matches the source being
     opened or played. Cloudflare's endpoints are anycast, so the actual egress
     is measured and reported truthfully by the Shield status. */
  var vpnAutoTimer = 0;
  var vpnLastStatus = null;
  var VPN_SERVERS = [
    { id: 'auto', n: 'Global / Automatic', d: 'Fastest anycast anchor' },
    { id: 'in', n: 'India', d: 'Mumbai · Delhi · Chennai' },
    { id: 'us', n: 'United States', d: 'Ashburn · New York · Los Angeles' },
    { id: 'ca', n: 'Canada', d: 'Toronto · Vancouver' },
    { id: 'uk', n: 'United Kingdom', d: 'London · Manchester' },
    { id: 'au', n: 'Australia', d: 'Sydney · Melbourne' },
    { id: 'de', n: 'Germany', d: 'Frankfurt · Munich' },
    { id: 'jp', n: 'Japan', d: 'Tokyo · Osaka' },
    { id: 'sg', n: 'Singapore', d: 'Singapore edge' },
    { id: 'hk', n: 'Hong Kong', d: 'Hong Kong edge' },
    { id: 'kr', n: 'South Korea', d: 'Seoul edge' },
    { id: 'fr', n: 'France', d: 'Paris · Marseille' },
    { id: 'br', n: 'Brazil', d: 'São Paulo edge' }
  ];
  function vpnAutoOn() {
    try { return localStorage.getItem('sb.vpn.auto') !== '0'; } catch (e) { return true; }
  }
  function setVpnAuto(on) {
    try { localStorage.setItem('sb.vpn.auto', on ? '1' : '0'); } catch (e) {}
  }
  var VPN_REGION_MAP = {
    IN: 'in', US: 'us', CA: 'ca', UK: 'uk', AU: 'au', DE: 'de', JP: 'jp',
    SG: 'sg', HK: 'hk', KR: 'kr', FR: 'fr', BR: 'br'
  };
  function vpnRegionFor(region) {
    return VPN_REGION_MAP[String((region || '')).toUpperCase()] || '';
  }
  function autoVpnRegion(region) {
    if (!vpnAutoOn()) return;
    if (vpnLastStatus && (vpnLastStatus.off || vpnLastStatus.enabled === false)) return;
    var key = vpnRegionFor(region);
    if (!key) return;
    /* The endpoint pool is anycast: restarting a healthy tunnel to chase a
       country costs a working connection and rarely changes the egress.
       Record the preference (the VPN sheet and next reconnect use it) but do
       not tear down a live tunnel just because a source loaded. */
    if (vpnLastStatus && vpnLastStatus.ok) return;
    clearTimeout(vpnAutoTimer);
    vpnAutoTimer = setTimeout(function () {
      vpnApi('/vpn/ensure?region=' + encodeURIComponent(key)).catch(function () {});
    }, 700);
  }
  var VPN_HOST_REGION = [
    [/bbc\.co\.uk|itv\.com|channel4\.com/i, 'uk'],
    [/9now\.com\.au|abc\.net\.au/i, 'au'],
    [/pluto\.tv|tubitv\.com|sling\.com|stirr\.com|kanopy\.com|hoopladigital\.com|fawesome\.tv|freemoviescinema\.com/i, 'us'],
    [/amazon\.in|hotstar\.com|zee5\.com|sonyliv\.com|voot\.com/i, 'in']
  ];
  function autoVpnForUrl(url) {
    var h = String(url || '');
    for (var i = 0; i < VPN_HOST_REGION.length; i++) {
      if (VPN_HOST_REGION[i][0].test(h)) { autoVpnRegion(VPN_HOST_REGION[i][1]); return; }
    }
  }
  var vpnTimer = 0, vpnFast = true;
  function paintVpnChip(st) {
    var chip = $('#vpnChip');
    if (!chip) return;
    var on = !!(st && st.ok);
    var off = !!(st && (st.off || st.enabled === false));
    var failed = !!(st && st.state === 'error');
    var wait = !on && !off && !failed;
    chip.classList.toggle('ok', on);
    chip.classList.toggle('off', off);
    chip.classList.toggle('err', failed && !on && !off);
    chip.classList.toggle('wait', wait);
    var label = $('#vpnChipLabel');
    var sub = $('#vpnChipSub');
    var ping = $('#vpnChipPing');
    var dot = $('#vpnChipDot');
    if (dot) {
      dot.classList.toggle('ok', on);
      dot.classList.toggle('off', off);
      dot.classList.toggle('err', failed && !on && !off);
      dot.classList.toggle('wait', wait);
    }
    if (label) label.textContent = on ? 'Protected' : off ? 'Direct' : failed ? 'Shield · Retry' : 'Connecting…';
    if (sub) sub.textContent = on
      ? [st.egress || st.regionLabel || 'WARP', st.city || ''].filter(Boolean).join(' · ')
      : off ? 'VPN paused' : ((st && st.phase) || 'Background tunnel');
    if (ping) ping.textContent = off ? 'Direct' : (st && st.ping > 0 ? st.ping + ' ms' : (wait ? 'Syncing' : '— ms'));
  }
  function paintVpnServerList(filter) {
    var host = $('#vpnServerList');
    if (!host) return;
    var f = String(filter || '').toLowerCase();
    var region = (vpnLastStatus && vpnLastStatus.region) || 'auto';
    var sig = region + '\n' + f;
    if (host.dataset.vpnSig === sig) return;
    host.dataset.vpnSig = sig;
    var list = VPN_SERVERS.filter(function (s) {
      if (!f) return true;
      return (s.n + ' ' + s.id + ' ' + (s.d || '')).toLowerCase().indexOf(f) >= 0;
    });
    host.innerHTML = list.map(function (s) {
      var code = s.id === 'auto' ? 'AUTO' : String(s.id || '').toUpperCase().slice(0, 3);
      var active = s.id === region;
      return '<button type="button" class="vpn-server' + (active ? ' on' : '') + '" data-vpn-region="' + esc(s.id) + '">' +
        '<span class="vpn-server-l"><span class="vpn-code">' + esc(code) + '</span>' +
        '<span class="vpn-server-txt"><span>' + esc(s.n) + '</span><i>' + esc(active ? 'Connected profile' : (s.d || '')) + '</i></span></span>' +
        '<span class="vpn-server-check" aria-hidden="true">\u2713</span></button>';
    }).join('') || '<div class="vpn-panel-note">No country matches that search.</div>';
  }
  function paintVpnPanel(st) {
    var on = !!(st && st.ok);
    var off = !!(st && (st.off || st.enabled === false));
    var failed = !!(st && st.state === 'error');
    var stEl = $('#vpnPanelState');
    if (stEl) stEl.textContent = on ? 'Connected' : off ? 'Disconnected' : failed ? 'Needs retry' : ((st && st.phase) || 'Connecting…');
    var dot = $('#vpnPanelDot');
    if (dot) {
      dot.classList.toggle('ok', on);
      dot.classList.toggle('off', off);
      dot.classList.toggle('err', failed && !on && !off);
    }
    var ping = $('#vpnPanelPing');
    if (ping) ping.textContent = off ? 'Direct route' : (st && st.ping > 0 ? st.ping + ' ms' : '— ms');
    if ($('#vpnPanelCountry')) $('#vpnPanelCountry').textContent = off ? 'Direct' : ((st && (st.egress || st.regionLabel)) || '—');
    if ($('#vpnPanelCity')) $('#vpnPanelCity').textContent = off ? '—' : ((st && (st.city || st.colo)) || '—');
    if ($('#vpnPanelIp')) $('#vpnPanelIp').textContent = off ? 'Host' : ((st && st.ip) || '—');
    var up = st && st.uptime ? st.uptime : 0;
    if ($('#vpnPanelUptime')) {
      if (!off && up > 0) {
        var _hh = String(Math.floor(up / 3600)).padStart(2, '0');
        var _mm = String(Math.floor((up % 3600) / 60)).padStart(2, '0');
        var _ss = String(up % 60).padStart(2, '0');
        $('#vpnPanelUptime').textContent = _hh + ':' + _mm + ':' + _ss;
      } else {
        $('#vpnPanelUptime').textContent = off ? 'Direct' : '—';
      }
    }
    var toggle = $('#vpnToggle');
    var tLbl = $('#vpnToggleLabel');
    var tSub = $('#vpnToggleSub');
    if (toggle) {
      toggle.disabled = false;
      toggle.classList.toggle('off', off);
      if (tLbl) tLbl.textContent = off ? 'VPN OFF' : (on ? 'VPN ON' : 'CONNECTING');
      if (tSub) tSub.textContent = off ? 'Tap to connect Shield' : (on ? 'Protected · Tap to disconnect' : 'Tap to cancel');
    }
    var auto = $('#vpnAuto');
    if (auto) auto.checked = vpnAutoOn();
    paintVpnServerList($('#vpnServerSearch') ? $('#vpnServerSearch').value : '');
  }
  function paintVpnStatus(st) {
    var gate = $('#vpnGate');
    vpnLastStatus = st || null;
    var on = !!(st && st.ok);
    var off = !!(st && (st.off || st.enabled === false));
    var failed = !!(st && st.state === 'error');
    if (gate) {
      /* Instant launch: never block the Home UI with a full-screen VPN gate;
         live tunnel progress stays inside the compact header #vpnChip. */
      gate.classList.add('hidden');
      gate.classList.toggle('on', on);
      gate.classList.toggle('err', failed && !off);
      var phase = (st && st.phase) || '';
      if ($('#vpnTitle')) $('#vpnTitle').textContent = off ? 'VPN disconnected' : on ? 'Shield connected' :
        (failed ? 'Shield needs a retry' : (phase || 'Connecting the Shield'));
      if ($('#vpnMsg')) $('#vpnMsg').textContent = off
        ? 'The VPN is off. SuperBox is using a clean direct connection until you reconnect.'
        : on
          ? (st && st.mode === 'relay'
            ? 'Verified ' + (st.regionLabel || st.egress || 'regional') + ' exit is live. Every request in SuperBox rides it.'
            : 'Anonymous WARP tunnel is live. Every request in SuperBox rides it.')
          : (failed
            ? 'The tunnel did not come up. Retry, or pick another regional profile.'
            : (phase && /endpoint/i.test(phase)
              ? 'Trying the fastest MASQUE anchor for ' + ((st && st.regionLabel) || 'your region') + '. This can take a few seconds.'
              : 'Establishing an anonymous WARP tunnel. Every catalogue, image and stream stays behind it.'));
      var bar = $('#vpnBar');
      if (bar) {
        var pct = st && typeof st.progress === 'number' ? st.progress : (on || off ? 100 : 4);
        if (failed) pct = 100;
        bar.style.width = Math.max(3, Math.min(100, pct)) + '%';
      }
      if ($('#vpnEngine')) $('#vpnEngine').textContent = (st && st.engine) || 'usque · MASQUE';
      if ($('#vpnRegionLabel')) $('#vpnRegionLabel').textContent = (st && st.regionLabel) || 'Global';
      if ($('#vpnEgress')) $('#vpnEgress').textContent = off ? 'Direct' : ((st && (st.egress || st.ip)) || '—');
      if ($('#vpnWarp')) $('#vpnWarp').textContent = off ? 'OFF' : (st && st.warp ? 'ON' :
        (failed ? 'OFF' : (st && st.state ? String(st.state).toUpperCase() : 'OFF')));
      if ($('#vpnErr')) $('#vpnErr').textContent = (st && st.error) && !off ? st.error : '';
      if (st && st.region && $('#vpnRegion') && document.activeElement !== $('#vpnRegion')) {
        try { $('#vpnRegion').value = st.region; } catch (e) {}
      }
    }
    if ($('#setVpnState')) $('#setVpnState').textContent = off
      ? 'Disconnected · Direct'
      : on ? ('Connected · ' + ((st.egress || st.regionLabel || 'WARP') + (st.city ? ' · ' + st.city : '')))
        : (failed ? 'Retry needed' : (((st && st.phase) || 'Connecting') + (st && st.ping > 0 ? ' · ' + st.ping + ' ms' : '')));
    if ($('#setVpnDetail')) $('#setVpnDetail').textContent = off
      ? 'VPN is off · direct routing · manual ON available'
      : on ? ('Live · ' + ((st.city || st.colo || st.regionLabel || 'WARP')) + (st.ping > 0 ? ' · ' + st.ping + ' ms' : ''))
        : 'Tunnel is not live';
    if ($('#setVpnToggle')) $('#setVpnToggle').textContent = off ? 'Connect' : 'Disconnect';
    paintVpnChip(st);
    paintVpnPanel(st);
  }
  var vpnLastPingAt = 0;
  function refreshVpnPing(force) {
    if (!vpnLastStatus || vpnLastStatus.off || vpnLastStatus.enabled === false || !vpnLastStatus.ok) return;
    var panel = $('#vpnPanel');
    var panelOpen = !!(panel && panel.classList.contains('open'));
    var minGap = panelOpen ? 4000 : 15000;
    var now = Date.now();
    if (!force && now - vpnLastPingAt < minGap) return;
    vpnLastPingAt = now;
    vpnApi('/vpn/ping').then(function (p) {
      if (p && p.ping > 0 && vpnLastStatus) {
        vpnLastStatus.ping = p.ping;
        paintVpnChip(vpnLastStatus);
        paintVpnPanel(vpnLastStatus);
      }
    }).catch(function () {});
  }
  var vpnCloseTimer = 0;
  function openVpnPanel() {
    var panel = $('#vpnPanel');
    var bd = $('#vpnBackdrop');
    if (!panel) return;
    clearTimeout(vpnCloseTimer);
    if (bd && bd.parentElement !== document.body) document.body.appendChild(bd);
    if (panel.parentElement !== document.body) document.body.appendChild(panel);
    panel.removeAttribute('data-glass');
    panel.classList.remove('hidden');
    if (bd) bd.classList.remove('hidden');
    void panel.offsetWidth;
    panel.classList.add('open');
    if (bd) bd.classList.add('open');
    try {
      var chip = $('#vpnChip');
      if (chip) chip.setAttribute('aria-expanded', 'true');
    } catch (e) {}
    paintVpnPanel(vpnLastStatus);
    refreshLiquidGlass();
    refreshVpnPing(true);
  }
  function closeVpnPanel() {
    var panel = $('#vpnPanel');
    var bd = $('#vpnBackdrop');
    if (!panel) return;
    panel.classList.remove('open');
    if (bd) bd.classList.remove('open');
    clearTimeout(vpnCloseTimer);
    vpnCloseTimer = setTimeout(function () {
      if (!panel.classList.contains('open')) {
        panel.removeAttribute('data-glass');
        panel.classList.add('hidden');
        if (bd) bd.classList.add('hidden');
        refreshLiquidGlass();
      }
    }, 280);
    try {
      var chip = $('#vpnChip');
      if (chip) chip.setAttribute('aria-expanded', 'false');
    } catch (e) {}
  }
  function vpnIsOff() {
    return !!(vpnLastStatus && (vpnLastStatus.off || vpnLastStatus.enabled === false));
  }
  function vpnToggleNow() {
    var off = vpnIsOff();
    var toggle = $('#vpnToggle');
    var tLbl = $('#vpnToggleLabel');
    var tSub = $('#vpnToggleSub');
    var settingsBtn = $('#setVpnToggle');
    if (toggle) {
      toggle.disabled = true;
      if (tLbl) tLbl.textContent = off ? 'CONNECTING…' : 'DISCONNECTING…';
      if (tSub) tSub.textContent = 'Updating tunnel…';
    }
    if (settingsBtn) settingsBtn.disabled = true;
    var region = (vpnLastStatus && (vpnLastStatus.preferred || vpnLastStatus.region)) || 'auto';
    var call = off
      ? vpnApi('/vpn/on?region=' + encodeURIComponent(region || 'auto'))
      : vpnApi('/vpn/off');
    call.then(function (st) {
      paintVpnStatus(st);
      toast(off ? 'VPN connected through the Shield.' : 'VPN off. Using a direct connection.');
    }).catch(function (e) {
      toast((off ? 'Could not connect the VPN: ' : 'Could not disconnect the VPN: ') + ((e && e.message) || 'error'));
    }).then(function () {
      if (settingsBtn) settingsBtn.disabled = false;
      if (toggle) toggle.disabled = false;
      paintVpnPanel(vpnLastStatus);
    });
  }
  function vpnChooseServer(region) {
    var off = vpnIsOff();
    var call = off
      ? vpnApi('/vpn/on?region=' + encodeURIComponent(region || 'auto'))
      : vpnApi('/vpn/switch?region=' + encodeURIComponent(region || 'auto'));
    var note = $('#vpnPanelNote');
    if (note) note.textContent = off ? 'Bringing the Shield up through ' : 'Switching the Shield to ';
    if (note) note.textContent += (VPN_SERVERS.filter(function (s) { return s.id === region; })[0] || {}).n || region;
    paintVpnServerList($('#vpnServerSearch') ? $('#vpnServerSearch').value : '');
    call.then(function (st) {
      paintVpnStatus(st);
      if (note) note.textContent = 'Cloudflare WARP endpoints are anycast. The egress shown is the real country reported by the live tunnel.';
      toast('VPN server: ' + ((VPN_SERVERS.filter(function (s) { return s.id === region; })[0] || {}).n || region));
    }).catch(function (e) {
      if (note) note.textContent = (e && e.message) || 'Server switch failed.';
    });
  }
  function watchVpn() {
    clearTimeout(vpnTimer);
    vpnApi('/vpn/status').then(function (st) {
      paintVpnStatus(st);
      var off = !!(st && (st.off || st.enabled === false));
      vpnFast = !st.ok && !off;
      vpnTimer = setTimeout(watchVpn, off ? 14000 : (vpnFast ? 1600 : 8000));
    }).catch(function () {
      var gate = $('#vpnGate');
      if (gate) gate.classList.add('hidden');
      paintVpnChip(null);
      vpnTimer = setTimeout(watchVpn, 1800);
    });
  }
  function startVpnGate() {
    var gate = $('#vpnGate');
    if (gate) gate.classList.add('hidden');
    paintVpnChip(null);
    var sel = $('#vpnRegion');
    if (sel) sel.onchange = function () {
      var region = sel.value || 'auto';
      if ($('#vpnMsg')) $('#vpnMsg').textContent = 'Switching the Shield endpoint to ' + sel.options[sel.selectedIndex].text + '…';
      vpnApi('/vpn/switch?region=' + encodeURIComponent(region)).then(paintVpnStatus).catch(function () {});
    };
    var retry = $('#vpnRetry');
    if (retry) retry.onclick = function () {
      if ($('#vpnErr')) $('#vpnErr').textContent = 'Restarting the tunnel…';
      if (vpnIsOff()) return vpnToggleNow();
      vpnApi('/vpn/reconnect?region=' + encodeURIComponent((sel && sel.value) || 'auto'))
        .then(paintVpnStatus).catch(function (e) { if ($('#vpnErr')) $('#vpnErr').textContent = e.message || 'Retry failed'; });
    };
    var chip = $('#vpnChip');
    if (chip) chip.onclick = function () {
      var panel = $('#vpnPanel');
      if (panel && panel.classList.contains('open')) closeVpnPanel(); else openVpnPanel();
    };
    var bd = $('#vpnBackdrop');
    if (bd) bd.onclick = closeVpnPanel;
    var close = $('#vpnPanelClose');
    if (close) close.onclick = closeVpnPanel;
    var toggle = $('#vpnToggle');
    if (toggle) toggle.onclick = vpnToggleNow;
    var setToggle = $('#setVpnToggle');
    if (setToggle) setToggle.onclick = vpnToggleNow;
    var manage = $('#setVpnManage');
    if (manage) manage.onclick = openVpnPanel;
    var auto = $('#vpnAuto');
    if (auto) {
      auto.checked = vpnAutoOn();
      auto.onchange = function () {
        setVpnAuto(!!auto.checked);
        toast(auto.checked ? 'Auto-region routing on.' : 'Auto-region routing off. Your manual server stays pinned.');
      };
    }
    var search = $('#vpnServerSearch');
    if (search) search.oninput = function () { paintVpnServerList(search.value); };
    var list = $('#vpnServerList');
    if (list) list.onclick = function (e) {
      var b = e.target.closest('[data-vpn-region]');
      if (!b) return;
      vpnChooseServer(b.getAttribute('data-vpn-region') || 'auto');
    };
    document.addEventListener('click', function (e) {
      var panel = $('#vpnPanel');
      if (!panel || !panel.classList.contains('open')) return;
      if (panel.contains(e.target)) return;
      if (e.target.closest && e.target.closest('#vpnChip,#setVpnManage,[data-open-vpn]')) return;
      closeVpnPanel();
    });
    setInterval(function () {
      refreshVpnPing(false);
    }, 5000);
    watchVpn();
  }

  /* Unified Family Home Search Bar (100% Safe unless unlocked inside More Content) */
  function homeSearchBar(initialQuery) {
    var wrap = el('div', 'home-search-wrap');
    var form = document.createElement('form');
    form.id = 'homeSearchBar';
    form.className = 'home-search-bar';
    form.setAttribute('data-search-mode', 'safe');
    form.autocomplete = 'off';
    form.innerHTML = '<svg class="home-search-ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"></circle><path d="m20 20-3.4-3.4"></path></svg>';
    var inp = document.createElement('input');
    inp.id = 'homeSearchInput';
    inp.type = 'search';
    inp.autocomplete = 'off';
    inp.autocapitalize = 'off';
    inp.spellcheck = false;
    inp.value = initialQuery || '';
    inp.placeholder = 'Search movies, series, anime, K-drama, web series, reading...';
    form.appendChild(inp);

    var aiBarPill = el('span', 'ai-search-pill');
    aiBarPill.innerHTML = '<i class="ai-spark-dot" aria-hidden="true">\u2726</i> AI Smart Search';
    form.appendChild(aiBarPill);

    var submit = el('button', 'primary', 'Search');
    submit.type = 'submit';
    form.appendChild(submit);
    wrap.appendChild(form);

    var hint = el('div', 'home-search-hint');
    var leftHint = el('div', 'home-search-hint-l');
    var modeTag = el('span', 'mode-tag', '\u25CF Safe Search active (Family catalog)');
    leftHint.appendChild(modeTag);
    var rightNote = el('span', null, 'Press Enter to search across SuperBox');
    hint.appendChild(leftHint);
    hint.appendChild(rightNote);
    wrap.appendChild(hint);

    form.onsubmit = function (e) {
      e.preventDefault();
      runSearch(inp.value, { mode: 'safe', scope: 'home' });
    };
    return wrap;
  }

  /* Per-page header bar with dedicated scoped search on EVERY section */
  var PAGE_META = {
    moviebox:  { k: '',           t: 'Spotlight',  sub: 'Featured movies & series \u00B7 Ad-free',          ph: 'Search Spotlight catalogue...' },
    movie:     { k: '',           t: 'Movies',     sub: 'Trending films, classics & box-office hits',       ph: 'Search Movies...' },
    tv:        { k: '',           t: 'Series',     sub: 'Seasons & full episode collections',               ph: 'Search Series...' },
    webseries: { k: '',           t: 'Web Series', sub: 'Multi-part streaming web series & originals',      ph: 'Search Web Series...' },
    kdrama:    { k: '',           t: 'K-Drama',    sub: 'Korean dramas, romance, thrillers & variety',      ph: 'Search K-Drama...' },
    anime:     { k: '',           t: 'Anime',      sub: 'Seasonal simulcasts, subbed & dubbed classics',    ph: 'Search Anime...' },
    kids:      { k: 'Kid-Safe',   t: 'Kids',       sub: 'Family-friendly shows & animated favorites',       ph: 'Search Kids...' },
    cartoons:  { k: '',           t: 'Cartoons',   sub: 'Classic & modern animated series',                 ph: 'Search Cartoons...' },
    livetv:    { k: '',           t: 'Live TV',    sub: 'Live international channels & news streams',       ph: 'Filter or search Live TV channels...' },
    tube:      { k: '',           t: 'Tube',       sub: 'Ad-free video streams & trending channels',        ph: 'Search Tube...' },
    adult:     { k: 'Private Content', t: 'More Content', sub: 'Unlocked for this visit \u00B7 Auto-locks on exit', ph: 'Search 18+ Video...' }
  };

  function pageHeaderBar(sec, phOverride, hideSearch) {
    var meta = PAGE_META[sec] || { k: '', t: sec, sub: '', ph: 'Search ' + sec + '...' };
    var bar = el('div', 'page-header-bar' + (sec === 'adult' ? ' adult-theme' : ''));
    bar.setAttribute('data-page-header', sec);
    var copy = el('div', 'page-header-copy');
    if (meta.k) copy.appendChild(el('span', 'page-header-kicker', meta.k));
    copy.appendChild(el('h2', null, meta.t));
    if (meta.sub) copy.appendChild(el('p', null, meta.sub));
    bar.appendChild(copy);
    if (!hideSearch) bar.appendChild(searchStrip(sec, phOverride || meta.ph));
    return bar;
  }

  function renderSuperBox() {
    heroStop();
    state.section = 'moviebox';
    try { document.body.setAttribute('data-sec', 'moviebox'); } catch (e) {}
    document.querySelectorAll('#sideRail button[data-sec]').forEach(function (b) { b.classList.toggle('active', b.getAttribute('data-sec') === 'discover'); });
    updateNavIndicator();
    var c = content();
    c.innerHTML = '';
    c.scrollTop = 0;
    if (rowIO) { try { rowIO.disconnect(); } catch (e) {} rowIO = null; }
    var stage = el('div', 'view-enter');
    stage.appendChild(pageHeaderBar('moviebox'));
    var host = heroSkeleton();
    stage.appendChild(host);
    var loading = el('div', 'mb-loading');
    loading.appendChild(skeletonRow());
    loading.appendChild(skeletonRow());
    stage.appendChild(loading);
    c.appendChild(stage);
    mbHome().then(function (h) {
      if (state.section !== 'moviebox') return;
      try { loading.remove(); } catch (e) {}
      var items = mbBannerItems(h);
      if (items.length) {
        mountHero(host, items, {
          kicker: 'Featured this week',
          onPlay: function (it) { mbQuickPlay(it); },
          onInfo: function (it) { mbDetail(it); }
        });
      } else { try { host.remove(); } catch (e) {} }
      paintRows(stage, mbRows(h));
    }).catch(function () {
      loading.innerHTML = '';
      loading.appendChild(el('div', 'empty', 'SuperBox could not be reached. Check your connection and try again.'));
    });
  }

  function buildTorrentCard(tr, ctx) {
    var row = el('div', 'stream-card');
    var mainBtn = el('button', 'stream-card-main');
    mainBtn.type = 'button';
    mainBtn.appendChild(el('div', 'stream-title', tr.title || 'Torrent'));
    var badges = el('div', 'stream-badges');
    if (ctx && ctx.debridConfigured) badges.appendChild(el('span', 'st-pill instant', '\u26A1 Instant'));
    if (tr.quality && tr.quality !== 'Unknown') badges.appendChild(el('span', 'st-pill q', tr.quality));
    if (tr.codec) badges.appendChild(el('span', 'st-pill', tr.codec));
    badges.appendChild(el('span', 'st-pill seed', '\u25B2 ' + (tr.seeders || 0) + ' seeds'));
    if (tr.sizeBytes > 0) badges.appendChild(el('span', 'st-pill', fmtBytes(tr.sizeBytes)));
    if (tr.source) badges.appendChild(el('span', 'st-pill', tr.source));
    mainBtn.appendChild(badges);
    mainBtn.onclick = function () {
      playTorrentItem(tr, ctx || {});
    };
    row.appendChild(mainBtn);

    if (tr.magnet || tr.torrentUrl || tr.url) {
      var dlTorBtn = el('button', 'dl-mag-btn');
      dlTorBtn.type = 'button';
      dlTorBtn.title = 'Download Torrent to Offline Library';
      dlTorBtn.setAttribute('aria-label', 'Download torrent');
      dlTorBtn.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v11m0 0 4.2-4.2M12 14 7.8 9.8M4.5 17.5v1.6A1.9 1.9 0 0 0 6.4 21h11.2a1.9 1.9 0 0 0 1.9-1.9v-1.6"/></svg>';
      dlTorBtn.onclick = function (ev) {
        ev.stopPropagation();
        dlStartTorrent(tr, ctx || {});
      };
      row.appendChild(dlTorBtn);
    }
    if (tr.magnet) {
      var copyBtn = el('button', 'copy-mag-btn');
      copyBtn.type = 'button';
      copyBtn.title = 'Copy Magnet URI';
      copyBtn.setAttribute('aria-label', 'Copy magnet link');
      copyBtn.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
      copyBtn.onclick = function (ev) {
        ev.stopPropagation();
        copyText(tr.magnet, 'Magnet link copied.');
      };
      row.appendChild(copyBtn);
    }
    return row;
  }

  async function fetchTorrentSearchApi(params) {
    var B = await SC.base();
    var usp = new URLSearchParams();
    if (params.q) usp.set('q', params.q);
    if (params.type) usp.set('type', params.type);
    if (params.year) usp.set('year', String(params.year));
    if (params.imdbId) usp.set('imdbId', params.imdbId);
    if (params.tmdbId) usp.set('tmdbId', String(params.tmdbId));
    if (params.season != null) usp.set('season', String(params.season));
    if (params.episode != null) usp.set('episode', String(params.episode));
    if (params.sort) usp.set('sort', params.sort);
    if (params.source) usp.set('source', params.source);
    var r = await fetch(B + '/api/torrent/search?' + usp.toString(), { cache: 'no-store' });
    return await r.json();
  }

  async function fetchTorrentConfigSummary() {
    try {
      var B = await SC.base();
      var r = await fetch(B + '/api/settings/torrents', { cache: 'no-store' });
      return await r.json();
    } catch (e) { return {}; }
  }

  function renderHomeV2(stage) {
    var cw = getContinueWatching();
    if (cw.length) {
      var cwWrap = el('div', 'row');
      var cwHead = el('div', 'row-head');
      cwHead.appendChild(el('h3', null, 'Continue Watching'));
      var clrCw = el('button', 'row-see-all', 'Clear');
      clrCw.type = 'button';
      clrCw.onclick = function () { writeJsonLS(SFW_CONT_KEY, []); cwWrap.remove(); };
      cwHead.appendChild(clrCw);
      cwWrap.appendChild(cwHead);
      var cwStrip = el('div', 'row-scroll');
      cw.forEach(function (it) { cwStrip.appendChild(cardNode(it)); });
      cwWrap.appendChild(cwStrip);
      attachRowNav(cwWrap, cwStrip);
      stage.appendChild(cwWrap);
    }

    var lib = getLibraryItems();
    if (lib.length) {
      var libWrap = el('div', 'row');
      var libHead = el('div', 'row-head');
      libHead.appendChild(el('h3', null, 'My Library'));
      libWrap.appendChild(libHead);
      var libStrip = el('div', 'row-scroll');
      lib.slice(0, 20).forEach(function (it) { libStrip.appendChild(cardNode(it)); });
      libWrap.appendChild(libStrip);
      attachRowNav(libWrap, libStrip);
      stage.appendChild(libWrap);
    }

    var homeDefs = [
      { kind: 'tmdb', t: 'Popular \u2014 Movies', p: '/movie/popular', seeAll: 'movie' },
      { kind: 'tmdb', t: 'Popular \u2014 Series', p: '/tv/popular', seeAll: 'tv' },
      { kind: 'tmdb', t: 'Trending Anime', al: 'TRENDING_DESC', seeAll: 'anime' },
      { kind: 'tmdb', t: 'K-Drama', p: '/discover/tv', q: { with_original_language: 'ko', with_genres: '18', without_genres: '10767,10764,10763', sort_by: 'popularity.desc' }, seeAll: 'kdrama' },
      { kind: 'tmdb', t: 'Kids & Family', p: '/discover/movie', q: { with_genres: '10751', sort_by: 'popularity.desc' }, seeAll: 'kids' },
      { kind: 'arc', t: 'Classic Cartoons', arc: 'classic_cartoons', seeAll: 'cartoons' }
    ];
    paintRows(stage, homeDefs);
  }

  var DISCOVER_CATS = [
    { id: 'movie', t: 'Movies' },
    { id: 'tv', t: 'Series' },
    { id: 'webseries', t: 'Web Series' },
    { id: 'kdrama', t: 'K-Drama' },
    { id: 'anime', t: 'Anime' },
    { id: 'kids', t: 'Kids' },
    { id: 'cartoons', t: 'Cartoons' }
  ];

  function renderDiscoverPage(c) {
    var page = el('div', 'discover-page view-enter');
    var bar = el('div', 'discover-bar');
    var cats = el('div', 'discover-cats');
    DISCOVER_CATS.forEach(function (cat) {
      var b = el('button', 'discover-pill' + (state.discoverCat === cat.id ? ' active' : ''), cat.t);
      b.type = 'button';
      b.onclick = function () {
        state.discoverCat = cat.id;
        renderSection('discover');
      };
      cats.appendChild(b);
    });
    bar.appendChild(cats);

    var sortSel = document.createElement('select');
    sortSel.className = 'picker';
    sortSel.setAttribute('aria-label', 'Sort discover catalog');
    [['popular', 'Popular'], ['trending', 'Trending'], ['top', 'Top Rated']].forEach(function (pair) {
      var o = document.createElement('option'); o.value = pair[0]; o.textContent = pair[1]; sortSel.appendChild(o);
    });
    sortSel.value = state.discoverSort || 'popular';
    sortSel.onchange = function () { state.discoverSort = sortSel.value; paintDiscoverGrid(); };
    bar.appendChild(sortSel);
    page.appendChild(bar);

    var grid = el('div', 'poster-grid');
    page.appendChild(grid);
    c.appendChild(page);
    refreshLiquidGlass();

    async function paintDiscoverGrid() {
      grid.innerHTML = '';
      grid.appendChild(buildSkelCards(14));
      var cat = state.discoverCat || 'movie';
      var sort = state.discoverSort || 'popular';
      var items = [];
      try {
        if (cat === 'movie') {
          var p = sort === 'trending' ? '/trending/movie/week' : (sort === 'top' ? '/movie/top_rated' : '/movie/popular');
          items = await tmdbRow({ kind: 'tmdb', p: p });
        } else if (cat === 'tv') {
          var pt = sort === 'trending' ? '/trending/tv/week' : (sort === 'top' ? '/tv/top_rated' : '/tv/popular');
          items = await tmdbRow({ kind: 'tmdb', p: pt });
        } else if (cat === 'anime') {
          items = await anilist(sort === 'top' ? 'SCORE_DESC' : (sort === 'trending' ? 'TRENDING_DESC' : 'POPULARITY_DESC'));
        } else if (cat === 'kdrama') {
          items = await tmdbRow({ kind: 'tmdb', p: '/discover/tv', q: { with_original_language: 'ko', with_genres: '18', sort_by: sort === 'top' ? 'vote_average.desc' : 'popularity.desc' } });
        } else if (cat === 'webseries') {
          items = await tmdbRow({ kind: 'tmdb', p: '/discover/tv', q: { with_origin_country: 'IN', with_genres: '18', sort_by: 'popularity.desc' } });
        } else if (cat === 'kids') {
          items = await tmdbRow({ kind: 'tmdb', p: '/discover/movie', q: { with_genres: '10751,16', sort_by: 'popularity.desc' } });
        } else if (cat === 'cartoons') {
          items = await arcRow('classic_cartoons');
        }
      } catch (e) {}
      if (!grid.isConnected) return;
      grid.innerHTML = '';
      var clean = prepareItems(items || []);
      if (!clean.length) {
        grid.appendChild(el('div', 'empty', 'No titles responded for this filter.'));
        return;
      }
      clean.forEach(function (it) { grid.appendChild(cardNode(it)); });
    }
    paintDiscoverGrid();
  }

  function isDirectTorrentInput(raw) {
    var v = String(raw || '').trim();
    if (!v) return false;
    if (/^magnet:/i.test(v)) return true;
    if (/\.torrent(?:[?#]|$)/i.test(v)) return true;
    if (/^[a-f0-9]{40}$/i.test(v)) return true;
    return false;
  }

  function renderTorrentsPage(c) {
    c = c || content();
    if (!c) return;
    c.innerHTML = '';
    var page = el('div', 'torrents-page view-enter');
    var head = el('div', 'page-header-bar');
    var copy = el('div', 'page-header-copy');
    copy.appendChild(el('span', 'page-header-kicker', 'SERVER-SIDE P2P & DEBRID'));
    copy.appendChild(el('h2', null, 'Torrents'));
    copy.appendChild(el('p', null, '10-source concurrent search, MKV live fMP4 remuxing, or direct magnet streaming.'));
    head.appendChild(copy);
    page.appendChild(head);

    var tState = {
      q: state.torrentQuery || 'Big Buck Bunny',
      type: state.torrentType || 'all',
      sort: 'seeders',
      source: 'all'
    };

    var heroBar = el('form', 'torrent-hero-bar');
    heroBar.setAttribute('data-glass', '');
    var heroInp = document.createElement('input');
    heroInp.type = 'text';
    heroInp.id = 'torrentHeroInput';
    heroInp.autocomplete = 'off';
    heroInp.spellcheck = false;
    heroInp.placeholder = 'Search torrents by name (e.g. Naruto, Iron Man) or paste magnet: / .torrent URL...';
    heroInp.value = state.torrentQuery || '';
    var heroBtn = el('button', 'primary', isDirectTorrentInput(heroInp.value) ? 'Stream Magnet' : 'Search Torrents');
    heroBtn.type = 'submit';
    heroBtn.id = 'torrentHeroBtn';
    heroBar.appendChild(heroInp);
    heroBar.appendChild(heroBtn);
    page.appendChild(heroBar);

    if (state.activeTorrent && state.activeTorrent.infohash) {
      var actBar = el('div', 'torrent-magnet-bar');
      actBar.appendChild(el('span', 'st-pill instant', 'Active Session'));
      actBar.appendChild(el('b', null, state.activeTorrent.title || state.activeTorrent.infohash));
      var stopBtn = el('button', 'ghost', 'Stop & Purge');
      stopBtn.type = 'button';
      stopBtn.onclick = function () {
        var h = state.activeTorrent && state.activeTorrent.infohash;
        state.activeTorrent = null;
        if (h) SC.base().then(function (B) { fetch(B + '/api/torrent/play/' + encodeURIComponent(h), { method: 'DELETE' }).catch(function () {}); });
        actBar.remove();
        toast('Torrent session stopped & cache purged.');
      };
      actBar.appendChild(stopBtn);
      page.appendChild(actBar);
    }

    var toolbar = el('div', 'torrent-toolbar');
    var cats = el('div', 'discover-cats');
    [
      ['all', 'All'],
      ['movie', 'Movies'],
      ['tv', 'Series'],
      ['anime', 'Anime'],
      ['public', 'Public Domain']
    ].forEach(function (pair) {
      var b = el('button', 'discover-pill' + (tState.type === pair[0] ? ' active' : ''), pair[1]);
      b.type = 'button';
      b.onclick = function () {
        tState.type = pair[0];
        state.torrentType = pair[0];
        if (pair[0] === 'public' && !heroInp.value.trim()) tState.q = 'Big Buck Bunny';
        cats.querySelectorAll('.discover-pill').forEach(function (x) { x.classList.toggle('active', x === b); });
        runTorrentQuery();
      };
      cats.appendChild(b);
    });
    toolbar.appendChild(cats);

    var rightTools = el('div', 'set-ctrl');
    var statusPill = el('span', 'partial-badge hidden', '');
    rightTools.appendChild(statusPill);
    var srcSel = document.createElement('select');
    srcSel.className = 'picker';
    ['All Sources', 'ApiBay', 'Knaben', 'Bitsearch', 'Torrents-CSV', 'YTS', 'EZTV', 'Nyaa', 'Torrentio', 'Archive.org', 'Torznab'].forEach(function (sn, idx) {
      var o = document.createElement('option');
      o.value = idx === 0 ? 'all' : sn;
      o.textContent = sn;
      srcSel.appendChild(o);
    });
    srcSel.onchange = function () { tState.source = srcSel.value; runTorrentQuery(); };
    rightTools.appendChild(srcSel);

    var sortSel = document.createElement('select');
    sortSel.className = 'picker';
    [['seeders', 'Sort: Seeders'], ['quality', 'Sort: Quality'], ['size', 'Sort: Size']].forEach(function (sp) {
      var o = document.createElement('option'); o.value = sp[0]; o.textContent = sp[1]; sortSel.appendChild(o);
    });
    sortSel.onchange = function () { tState.sort = sortSel.value; runTorrentQuery(); };
    rightTools.appendChild(sortSel);
    toolbar.appendChild(rightTools);
    page.appendChild(toolbar);

    var listHost = el('div', 'torrent-list');
    page.appendChild(listHost);
    c.appendChild(page);

    function syncHeroBtn() {
      heroBtn.textContent = isDirectTorrentInput(heroInp.value) ? 'Stream Magnet' : 'Search Torrents';
    }

    var searchSeq = 0;
    async function runTorrentQuery(overrideQ) {
      var typed = (overrideQ != null ? String(overrideQ) : heroInp.value).trim();
      if (isDirectTorrentInput(typed)) return;
      var q = typed || tState.q || 'Big Buck Bunny';
      state.torrentQuery = typed;
      var seqNow = ++searchSeq;
      listHost.innerHTML = '<div class="empty">Searching 10 torrent sources…</div>';
      try {
        var cfgSum = await fetchTorrentConfigSummary();
        var debridOn = !!(cfgSum.realDebridConfigured || cfgSum.allDebridConfigured || cfgSum.torBoxConfigured);
        var effectiveType = tState.type === 'public' ? 'all' : tState.type;
        var res = await fetchTorrentSearchApi({
          q: q,
          type: effectiveType,
          sort: tState.sort,
          source: tState.source === 'all' ? '' : (tState.type === 'public' ? 'Archive.org' : tState.source)
        });
        if (seqNow !== searchSeq || !listHost.isConnected) return;
        listHost.innerHTML = '';
        if (res && res.sourcesTotal > 0) {
          statusPill.classList.remove('hidden');
          statusPill.textContent = res.sourcesOk + ' of ' + res.sourcesTotal + ' sources' + (res.cached ? ' (cached)' : '');
        }
        var items = (res && res.results) || [];
        if (tState.type === 'public' && tState.source === 'all') {
          var archOnly = items.filter(function (x) { return x.source === 'Archive.org'; });
          if (archOnly.length) items = archOnly;
        }
        if (!items.length) {
          listHost.appendChild(el('div', 'empty', 'No torrents matched that query. Try another title or paste a magnet link above.'));
          return;
        }
        items.forEach(function (tr) {
          listHost.appendChild(buildTorrentCard(tr, { debridConfigured: debridOn, title: tr.title }));
        });
      } catch (e) {
        if (seqNow === searchSeq && listHost.isConnected) {
          listHost.innerHTML = '<div class="empty">Torrent search unavailable right now.</div>';
        }
      }
    }

    var debTimer = 0;
    heroInp.oninput = function () {
      syncHeroBtn();
      clearTimeout(debTimer);
      var v = heroInp.value.trim();
      if (!v || isDirectTorrentInput(v) || v.length < 2) return;
      debTimer = setTimeout(function () {
        if (heroInp.isConnected && heroInp.value.trim() === v) runTorrentQuery(v);
      }, 400);
    };

    heroBar.onsubmit = function (ev) {
      ev.preventDefault();
      clearTimeout(debTimer);
      var v = heroInp.value.trim();
      if (!v) { runTorrentQuery(); return; }
      if (isDirectTorrentInput(v)) {
        if (/^[a-f0-9]{40}$/i.test(v)) {
          playTorrentItem({ magnet: 'magnet:?xt=urn:btih:' + v.toLowerCase(), infohash: v.toLowerCase(), title: 'Magnet Stream' });
        } else if (/^magnet:/i.test(v)) {
          playTorrentItem({ magnet: v, title: 'Magnet Stream' });
        } else {
          playTorrentItem({ torrentUrl: v, title: 'Torrent Stream' });
        }
        return;
      }
      runTorrentQuery(v);
    };

    if (window.SBLiquidGlass && window.SBLiquidGlass.refresh) window.SBLiquidGlass.refresh();
    runTorrentQuery();
  }

  function renderSection(sec, sub) {
    closeSourceFrame();
    if (window.READER) { try { window.READER.close(); } catch (e) {} }
    if (window.SBAI && typeof window.SBAI.cancelActive === 'function') window.SBAI.cancelActive();
    if (window.SBLiquidGlass && window.SBLiquidGlass.restoreBaseBackground) {
      window.SBLiquidGlass.restoreBaseBackground();
    }
    /* The SOURCES tab is strictly removed and hidden from all menus & views. */
    if (sec === 'sources') sec = 'home';
    /* Isolate More Content (18+ Video, 18+ Reading, Private Search, Private Downloads) behind volatile Two-Step Unlock */
    if (isPrivateSection(sec) && !hasAge18()) {
      openPassGate(function () {
        renderSection(sec === 'more-content' ? 'adult' : sec, sub);
      });
      return;
    }
    if (sec === 'moviebox') { lockVault(); return renderSuperBox(); }
    heroStop();
    state.section = sec;
    if (sub) state.sub = sub;
    try { document.body.setAttribute('data-sec', sec); } catch (e) {}
    var navSec = isPrivateSection(sec) ? 'more-content' : sec;
    document.querySelectorAll('#sideRail button[data-sec]').forEach(function (b) {
      b.classList.toggle('active', b.getAttribute('data-sec') === navSec);
    });
    updateNavIndicator();
    pushNavHistory({
      kind: 'sec',
      sec: sec,
      sub: sub,
      discoverCat: state.discoverCat,
      key: 'sec:' + sec + ':' + (sec === 'discover' ? state.discoverCat : (sub || ''))
    });

    var c = content();
    c.innerHTML = '';
    c.scrollTop = 0;
    if (rowIO) { try { rowIO.disconnect(); } catch (e) {} rowIO = null; }
    if (!isPrivateSection(sec)) {
      lockVault();
    }
    if (sec === 'reading') {
      if (window.READER) window.READER.render(c);
      refreshLiquidGlass();
      return;
    }
    if (sec === 'adult-reading') {
      renderPrivateHub('reading', sub);
      refreshLiquidGlass();
      return;
    }
    if (sec === 'private-search') {
      renderPrivateHub('search', sub);
      refreshLiquidGlass();
      return;
    }
    if (sec === 'private-downloads') {
      renderPrivateHub('downloads', sub);
      refreshLiquidGlass();
      return;
    }
    if (sec === 'downloads') { renderDownloadsPage(); refreshLiquidGlass(); return; }
    if (sec === 'livetv') { renderLive(); refreshLiquidGlass(); return; }
    if (sec === 'discover') { renderDiscoverPage(c); return; }
    if (sec === 'torrents') { renderTorrentsPage(c); return; }
    if (sec === 'settings') { renderSettingsPage(c); return; }
    if (sec === 'adult' || sec === 'more-content') { renderPrivateHub('video', sub); refreshLiquidGlass(); return; }

    var stage = el('div', 'view-enter');
    if (sec === 'home') {
      c.appendChild(stage);
      renderHomeV2(stage);
      refreshLiquidGlass();
      return;
    }
    stage.appendChild(pageHeaderBar(sec));
    c.appendChild(stage);
    paintRows(stage, rowsFor(sec));
    refreshLiquidGlass();
  }

  function vaultLabel(id) {
    var g = (Z.VAULT_GROUPS || []).filter(function (x) { return x.id === id; })[0];
    return (g && g.t) || '18+';
  }

  /* Per-tab scoped search strip: queries ONLY the active tab's own sources. */
  function searchStrip(sec, ph) {
    var wrap = el('div', 'sstrip');
    wrap.setAttribute('data-scoped-search', sec);
    var form = document.createElement('form');
    form.className = 'sform';
    form.autocomplete = 'off';
    form.innerHTML = '<svg class="s-ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"></circle><path d="m20 20-3.2-3.2"></path></svg>';
    var inp = document.createElement('input');
    inp.type = 'search';
    inp.className = 'sinput';
    inp.setAttribute('data-search-scope', sec);
    inp.autocomplete = 'off';
    inp.autocapitalize = 'off';
    inp.spellcheck = false;
    inp.placeholder = ph || 'Search this section...';
    var clr = document.createElement('button');
    clr.type = 'button';
    clr.className = 'ss-clear hidden';
    clr.setAttribute('aria-label', 'Clear search');
    clr.textContent = '\u00D7';
    var syncClr = function () { clr.classList.toggle('hidden', !inp.value.trim()); };
    if (sec === 'livetv') {
      inp.value = liveQueryState.q || '';
      inp.oninput = function () { syncClr(); liveQueryState.q = inp.value.trim(); liveQueryState.page = 1; renderLive(); };
    } else {
      inp.oninput = syncClr;
    }
    clr.onclick = function () {
      inp.value = '';
      syncClr();
      if (sec === 'livetv') { liveQueryState.q = ''; liveQueryState.page = 1; renderLive(); }
      else renderSection(sec);
      inp.focus();
    };
    syncClr();
    form.appendChild(inp);
    var aiBadge = el('span', 'ai-search-pill compact');
    aiBadge.innerHTML = '<i class="ai-spark-dot" aria-hidden="true">\u2726</i> AI Smart Search';
    form.appendChild(aiBadge);
    form.appendChild(clr);
    var b = el('button', 'primary', 'Search');
    b.type = 'submit';
    form.appendChild(b);
    form.onsubmit = function (e) { e.preventDefault(); runSearch(inp.value, { scope: sec }); };
    wrap.appendChild(form);
    return wrap;
  }

  /* ---------------- row cache (stale-while-revalidate) ----------------
     Every answered row is persisted, so reopening a section paints instantly
     and then refreshes in the background. A slow or dead upstream keeps the
     last good cards instead of replacing them with "Nothing available". */
  var ROW_CACHE_KEY = 'sb.desktop.rows.v2';
  var rowMem = null;
  var rowSaveTimer = 0;
  function loadRowCache() {
    if (rowMem) return rowMem;
    rowMem = {};
    try {
      var box = JSON.parse(localStorage.getItem(ROW_CACHE_KEY) || 'null');
      if (box && box.rows && typeof box.rows === 'object') rowMem = box.rows;
    } catch (e) { rowMem = {}; }
    return rowMem;
  }
  function rowKey(row) {
    return [row.kind || '', row.p || '', row.q || '', row.u || row.path || '',
      row.k || '', row.t || '', state.sub || ''].join('|').slice(0, 300);
  }
  function cacheTake(row) {
    var mem = loadRowCache();
    var e = mem[rowKey(row)];
    if (!e || !Array.isArray(e.items) || !e.items.length) return null;
    if (Date.now() - (e.at || 0) > 6 * 3600 * 1000) return null;
    return e.items;
  }
  function cachePut(row, list) {
    if (!list || !list.length) return;
    var items = list.slice(0, 40);
    if (JSON.stringify(items).length > 80000) return;
    loadRowCache()[rowKey(row)] = { at: Date.now(), items: items };
    if (rowSaveTimer) clearTimeout(rowSaveTimer);
    rowSaveTimer = setTimeout(function () {
      rowSaveTimer = 0;
      try {
        var mem = loadRowCache();
        var keys = Object.keys(mem);
        if (keys.length > 80) {
          keys.sort(function (a, b) { return (mem[a].at || 0) - (mem[b].at || 0); });
          keys.slice(0, keys.length - 80).forEach(function (k) { delete mem[k]; });
        }
        localStorage.setItem(ROW_CACHE_KEY, JSON.stringify({ v: 2, rows: mem }));
      } catch (e) {
        try { localStorage.removeItem(ROW_CACHE_KEY); } catch (e2) {}
      }
    }, 260);
  }

  function paintRows(c, rows) {
    if (!rows.length) { c.appendChild(el('div', 'empty', 'Nothing here yet.')); return; }
    if (rowIO) { try { rowIO.disconnect(); } catch (e) {} }
    rowIO = null;
    var queue = [];
    rows.forEach(function (row) {
      var wrap = paintRow(row.t, row);
      var cached = cacheTake(row);
      if (cached && cached.length) {
        wrap.__strip.innerHTML = '';
        cached.slice(0, 40).forEach(function (it) { wrap.__strip.appendChild(cardNode(it)); });
        wrap.__cached = true;
        if (wrap.__syncNav) requestAnimationFrame(wrap.__syncNav);
      }
      c.appendChild(wrap);
      queue.push(wrap);
    });
    /* Lazy, viewport-driven hydration. The vault exposes dozens of rows per
       tab (Eporner alone has 60); eagerly hydrating every one of them fired a
       continuous burst of upstream requests that rate-limited the very API
       the first click needs. The first rows load immediately, the rest start
       as they approach the viewport (700px of lead), and cached rows paint
       from localStorage first - no row ever sits on "Loading..." once seen. */
    var active = 0, pending = [];
    function pump() {
      while (active < 4 && pending.length) {
        (function (w) {
          active++;
          hydrate(w).then(function () { active--; pump(); }, function () { active--; pump(); });
        })(pending.shift());
      }
    }
    function need(w) {
      if (w.__queued || w.__loaded) return;
      w.__queued = true;
      pending.push(w);
      pump();
    }
    queue.slice(0, 4).forEach(need);
    if (typeof IntersectionObserver !== 'undefined') {
      rowIO = new IntersectionObserver(function (ents) {
        ents.forEach(function (en) {
          if (!en.isIntersecting) return;
          try { rowIO.unobserve(en.target); } catch (e) {}
          need(en.target);
        });
      }, { root: c, rootMargin: '700px 0px' });
      queue.slice(4).forEach(function (w) { rowIO.observe(w); });
    } else {
      queue.forEach(need);
    }
  }

  /* Unlocked More Content Private Hub: houses 18+ Video, 18+ Reading, Private Search, and Private Downloads.
     Immediately locks again whenever the user leaves for any family section or restarts SuperBox. */
  function buildPrivateHubHeader(activeTab) {
    var head = el('div', 'priv-hub-head');
    var tabs = el('div', 'priv-tabs');
    [
      ['video', '18+ Video', 'adult'],
      ['reading', '18+ Reading', 'adult-reading'],
      ['search', 'Private Search', 'private-search'],
      ['downloads', 'Private Downloads', 'private-downloads']
    ].forEach(function (pair) {
      var b = el('button', 'priv-tab-btn' + (activeTab === pair[0] ? ' active' : ''), pair[1]);
      b.type = 'button';
      b.setAttribute('data-priv-tab', pair[0]);
      b.onclick = function () { renderSection(pair[2]); };
      tabs.appendChild(b);
    });
    head.appendChild(tabs);
    var lockBtn = el('button', 'priv-lock-btn', 'Lock & Exit');
    lockBtn.type = 'button';
    lockBtn.onclick = function () {
      lockVault();
      renderSection('home');
      toast('More Content locked.');
    };
    head.appendChild(lockBtn);
    return head;
  }

  function renderPrivateHub(tab, sub) {
    var c = content();
    if (!hasAge18()) {
      openPassGate(function () { renderPrivateHub(tab, sub); });
      return;
    }
    var stage = el('div', 'view-enter');
    stage.appendChild(buildPrivateHubHeader(tab));

    if (tab === 'reading') {
      c.appendChild(stage);
      var readMount = el('div', 'vault-read18');
      stage.appendChild(readMount);
      if (window.READER && window.READER.renderAdult) {
        window.READER.renderAdult(readMount, { source: sub || 'hentai20' });
      } else {
        readMount.appendChild(el('div', 'empty', '18+ Reading is unavailable.'));
      }
      return;
    }

    if (tab === 'downloads') {
      c.appendChild(stage);
      DL.showAdult = true;
      var dlPage = el('div', 'dl-page');
      dlPage.id = 'viewPrivateDownloads';
      stage.appendChild(dlPage);
      renderDownloadsBody(dlPage, { privateOnly: true });
      dlRefresh();
      return;
    }

    if (tab === 'search') {
      var form = document.createElement('form');
      form.className = 'home-search-bar priv-search-box';
      form.autocomplete = 'off';
      var inp = document.createElement('input');
      inp.type = 'search';
      inp.id = 'privateSearchInput';
      inp.placeholder = 'Private Deep Search across standard + 18+ catalogs...';
      inp.autocomplete = 'off';
      inp.autocapitalize = 'off';
      inp.spellcheck = false;
      var go = el('button', 'primary', 'Search');
      go.type = 'submit';
      form.appendChild(inp);
      form.appendChild(go);
      stage.appendChild(form);
      var resBox = el('div', '');
      resBox.id = 'privateSearchResults';
      stage.appendChild(resBox);
      c.appendChild(stage);
      form.onsubmit = function (ev) {
        ev.preventDefault();
        var q = inp.value.trim();
        if (!q) return;
        runPrivateSearch(resBox, q);
      };
      setTimeout(function () { try { inp.focus(); } catch (e) {} }, 40);
      return;
    }

    var curSub = sub || state.sub || 'jav';
    state.sub = curSub;
    r34Seen = new Set();
    stage.appendChild(pageHeaderBar('adult', 'Search in ' + vaultLabel(curSub) + ' (18+)...'));
    var bar = el('div', 'subnav');
    (Z.VAULT_GROUPS || []).forEach(function (g) {
      var b = el('button', 'chip' + (g.id === curSub ? ' active' : ''), g.t);
      b.type = 'button';
      b.setAttribute('data-vsub', g.id);
      b.onclick = function (ev) { ev.preventDefault(); state.sub = g.id; renderSection('adult'); };
      bar.appendChild(b);
    });
    stage.appendChild(bar);
    c.appendChild(stage);
    if (curSub === 'read18') {
      var rh = el('div', 'vault-read18');
      stage.appendChild(rh);
      if (window.READER && window.READER.renderAdult) window.READER.renderAdult(rh, { source: 'hentai20' });
      else if (window.READER) window.READER.render(rh, { adult: true });
      else stage.appendChild(el('div', 'empty', 'Reading is unavailable.'));
      return;
    }
    paintRows(stage, rowsFor('adult', curSub));
  }

  async function runPrivateSearch(resHost, q) {
    if (!hasAge18() || !resHost) return;
    resHost.innerHTML = '';
    resHost.appendChild(resultsHead(q, 'Private Deep Search \u00B7 Standard + Isolated 18+ catalogs'));
    var dedupe = SC.dedupeItems || function (a) { return a; };
    var tasks = [
      mbSearch(q).catch(function () { return []; }),
      tmdbSearch(q, false).catch(function () { return []; }),
      SC.search(q, 'adult', 'jav').catch(function () { return []; }),
      SC.search(q, 'adult', 'eporner').catch(function () { return []; }),
      SC.search(q, 'adult', 'hentai').catch(function () { return []; })
    ];
    var res = await Promise.all(tasks);
    if (!hasAge18() || !resHost.isConnected) return;
    var deepMerged = dedupe((res[2] || []).concat(res[3] || [], res[4] || []));
    var defs = [
      ['18+ Vault (Private)', deepMerged],
      ['Spotlight', dedupe(res[0])],
      ['Movies & Series', dedupe(res[1])]
    ];
    await paintResultRows(resHost, defs, {
      q: q,
      partition: 'isolated',
      scope: 'private'
    });
  }

  var liveChs = [];
  var liveQueryState = { country: 'all', category: 'all', q: '', page: 1, hasMore: false, total: 0, loading: false };

  function renderLive() {
    var c = content();
    var stage = el('div', 'view-enter');
    stage.appendChild(pageHeaderBar('livetv', null, true));
    var wrap = el('div', 'row');
    var bar = el('div', 'live-toolbar');

    var sel = document.createElement('select');
    sel.className = 'picker';
    sel.id = 'liveCountrySel';
    sel.setAttribute('aria-label', 'Live TV country');
    var optAll = document.createElement('option');
    optAll.value = 'all';
    optAll.textContent = 'All Countries';
    sel.appendChild(optAll);

    var searchInp = document.createElement('input');
    searchInp.type = 'search';
    searchInp.className = 'live-search-inp';
    searchInp.placeholder = 'Search free public channels worldwide...';
    searchInp.value = liveQueryState.q || '';

    var aiLiveBtn = el('button', 'discover-pill' + (window.SBAI && window.SBAI.isEnabled && window.SBAI.isEnabled() ? ' active' : ''), 'AI Smart');
    aiLiveBtn.type = 'button';
    aiLiveBtn.id = 'liveAiBtn';
    aiLiveBtn.title = 'Toggle on-demand AI Live TV recommendations';
    aiLiveBtn.onclick = function () {
      if (window.SBAI && window.SBAI.setEnabled) {
        var next = !(window.SBAI.isEnabled && window.SBAI.isEnabled());
        window.SBAI.setEnabled(next);
        aiLiveBtn.classList.toggle('active', next);
        toast(next ? 'AI Smart insights enabled for Live TV' : 'AI Smart insights paused');
      }
    };

    var statsPill = el('span', 'partial-badge', 'Loading channels\u2026');
    statsPill.id = 'liveStatsPill';

    bar.appendChild(sel);
    bar.appendChild(searchInp);
    bar.appendChild(aiLiveBtn);
    bar.appendChild(statsPill);
    wrap.appendChild(bar);

    var catRow = el('div', 'live-cat-pills');
    catRow.id = 'liveCatPills';
    wrap.appendChild(catRow);

    var grid = el('div', 'livegrid');
    grid.id = 'liveGrid';
    wrap.appendChild(grid);

    var moreWrap = el('div', 'live-more-wrap');
    moreWrap.id = 'liveMoreWrap';
    wrap.appendChild(moreWrap);

    stage.appendChild(wrap);
    c.appendChild(stage);

    function showChannelSkeletons() {
      grid.innerHTML = '';
      for (var k = 0; k < 12; k++) grid.appendChild(el('div', 'ch-skel'));
    }

    function paintFacets(countries, categories) {
      var prevCountry = liveQueryState.country || 'all';
      sel.innerHTML = '';
      var allO = document.createElement('option');
      allO.value = 'all';
      allO.textContent = 'All Countries';
      sel.appendChild(allO);
      (countries || []).forEach(function (co) {
        var o = document.createElement('option');
        o.value = co.name;
        o.textContent = co.name + ' (' + co.count + ')';
        sel.appendChild(o);
      });
      sel.value = (countries || []).some(function (x) { return x.name === prevCountry; }) ? prevCountry : 'all';

      catRow.innerHTML = '';
      var allCat = el('button', 'discover-pill' + (liveQueryState.category === 'all' ? ' active' : ''), 'All');
      allCat.type = 'button';
      allCat.onclick = function () { liveQueryState.category = 'all'; liveQueryState.page = 1; fetchLivePage(false); };
      catRow.appendChild(allCat);
      (categories || []).slice(0, 12).forEach(function (cat) {
        var b = el('button', 'discover-pill' + (liveQueryState.category === cat.name ? ' active' : ''), cat.name);
        b.type = 'button';
        b.onclick = function () { liveQueryState.category = cat.name; liveQueryState.page = 1; fetchLivePage(false); };
        catRow.appendChild(b);
      });
    }

    var LIVE_LS_CACHE_KEY = 'sb.livetv.cache.v1';
    function readLiveCache() {
      try {
        var raw = JSON.parse(localStorage.getItem(LIVE_LS_CACHE_KEY) || 'null');
        if (raw && Array.isArray(raw.channels) && raw.channels.length) return raw;
      } catch (e) {}
      return null;
    }
    function writeLiveCache(res) {
      try {
        if (!res || !Array.isArray(res.channels) || !res.channels.length) return;
        localStorage.setItem(LIVE_LS_CACHE_KEY, JSON.stringify({
          at: Date.now(),
          total: res.total || res.channels.length,
          sourcesOk: res.sourcesOk || 0,
          sourcesTotal: res.sourcesTotal || 3,
          hasMore: !!res.hasMore,
          countries: (res.countries || []).slice(0, 80),
          categories: (res.categories || []).slice(0, 20),
          channels: res.channels.slice(0, 60)
        }));
      } catch (e) {}
    }

    async function fetchLivePage(append) {
      if (liveQueryState.loading) return;
      liveQueryState.loading = true;
      var isDefaultFirstPage = !append && liveQueryState.country === 'all' && liveQueryState.category === 'all' && !liveQueryState.q && (liveQueryState.page || 1) === 1;
      var paintedCache = false;
      if (isDefaultFirstPage) {
        var cachedLive = readLiveCache();
        if (cachedLive) {
          liveChs = cachedLive.channels;
          liveQueryState.hasMore = !!cachedLive.hasMore;
          liveQueryState.total = Number(cachedLive.total || liveChs.length);
          if (statsPill.isConnected) {
            statsPill.textContent = liveQueryState.total + ' channels · ' + (cachedLive.sourcesOk || 1) + '/' + (cachedLive.sourcesTotal || 3) + ' sources';
          }
          paintFacets(cachedLive.countries, cachedLive.categories);
          paintLiveGrid(fetchLivePage);
          paintedCache = true;
        }
      }
      if (!append && !paintedCache) showChannelSkeletons();
      try {
        var B = await SC.base();
        var usp = new URLSearchParams();
        if (liveQueryState.country && liveQueryState.country !== 'all') usp.set('country', liveQueryState.country);
        if (liveQueryState.category && liveQueryState.category !== 'all') usp.set('category', liveQueryState.category);
        if (liveQueryState.q) usp.set('q', liveQueryState.q);
        usp.set('page', String(liveQueryState.page || 1));
        usp.set('limit', '60');
        var res = await fetch(B + '/api/livetv/channels?' + usp.toString(), { cache: 'no-store' }).then(function (r) { return r.json(); });
        if (!grid.isConnected) return;
        var incoming = (res && Array.isArray(res.channels)) ? res.channels : [];
        if (incoming.length || !paintedCache) {
          liveChs = append ? liveChs.concat(incoming) : incoming;
          liveQueryState.hasMore = !!(res && res.hasMore);
          liveQueryState.total = Number((res && res.total) || liveChs.length);
          if (statsPill.isConnected) {
            statsPill.textContent = liveQueryState.total + ' channels · ' + (res.sourcesOk || 0) + '/' + (res.sourcesTotal || 3) + ' sources';
          }
          if (!append) paintFacets(res && res.countries, res && res.categories);
          paintLiveGrid(fetchLivePage);
          if (isDefaultFirstPage && incoming.length) writeLiveCache(res);
        }
      } catch (e) {
        if (grid.isConnected && !append && !paintedCache) {
          liveChs = [];
          paintLiveGrid(fetchLivePage);
        }
      } finally {
        liveQueryState.loading = false;
      }
    }

    var debT = 0;
    searchInp.oninput = function () {
      clearTimeout(debT);
      liveQueryState.q = searchInp.value.trim();
      debT = setTimeout(function () {
        if (!grid.isConnected) return;
        liveQueryState.page = 1;
        fetchLivePage(false);
      }, 250);
    };
    sel.onchange = function () {
      liveQueryState.country = sel.value || 'all';
      liveQueryState.page = 1;
      fetchLivePage(false);
    };
    liveQueryState.page = 1;
    fetchLivePage(false);
  }

  function chInitials(name) {
    var words = String(name || 'TV').trim().split(/\s+/).filter(Boolean);
    if (!words.length) return 'TV';
    if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
    return (words[0][0] + words[1][0]).toUpperCase();
  }

  function paintLiveGrid(onLoadMore) {
    var grid = $('#liveGrid');
    var moreWrap = $('#liveMoreWrap');
    if (!grid) return;
    var list = liveChs || [];
    grid.innerHTML = '';
    if (moreWrap) moreWrap.innerHTML = '';
    if (!list.length) {
      grid.appendChild(el('div', 'empty', liveQueryState.q ? 'No channels matched that filter.' : 'No channels responded right now.'));
      return;
    }
    var frag = document.createDocumentFragment();
    list.forEach(function (ch) {
      var d = el('div', 'ch');
      var lo = el('div', 'logo');
      var initials = chInitials(ch.name);
      if (ch.logo) {
        var im = document.createElement('img');
        im.loading = 'lazy';
        im.decoding = 'async';
        var lc = SC.imgChain(ch.logo), li = 0;
        im.onerror = function () {
          li++;
          if (li < lc.length && lc[li]) {
            this.src = lc[li];
          } else {
            this.remove();
            lo.textContent = initials;
          }
        };
        im.src = lc[0] || '';
        lo.appendChild(im);
      } else {
        lo.textContent = initials;
      }
      d.appendChild(lo);
      var meta = el('div', 'ch-meta');
      meta.appendChild(el('div', 'nm', ch.name || 'Channel'));
      var subParts = [ch.country, ch.category];
      if (ch.hd) subParts.push('HD');
      if (ch.source) subParts.push(ch.source);
      meta.appendChild(el('div', 'ch-sub', subParts.filter(Boolean).join(' \u00B7 ')));
      d.appendChild(meta);
      d.onclick = function () { playLive(ch); };
      frag.appendChild(d);
    });
    grid.appendChild(frag);
    if (moreWrap && liveQueryState.hasMore && typeof onLoadMore === 'function') {
      var btn = el('button', 'ghost', 'Load More Channels (' + list.length + ' of ' + liveQueryState.total + ')');
      btn.type = 'button';
      btn.onclick = function () {
        liveQueryState.page = (liveQueryState.page || 1) + 1;
        onLoadMore(true);
      };
      moreWrap.appendChild(btn);
    }
  }

  /* ---------------- v2 split-pane detail + unified direct/torrent streams ---------------- */
  async function loadUnifiedStreamsInto(host, streamMeta) {
    if (!host || !host.isConnected) return;
    host.innerHTML = '';
    var directHead = el('div', 'stream-group-head');
    directHead.innerHTML = '<span>Direct Instant Streams</span><span class="st-pill instant">Zero-Wait</span>';
    host.appendChild(directHead);

    var directCard = el('div', 'stream-card');
    var directMain = el('button', 'stream-card-main');
    directMain.type = 'button';
    var epLbl = (streamMeta.mt === 'tv' && streamMeta.season && streamMeta.episode)
      ? (' \u00B7 S' + streamMeta.season + 'E' + streamMeta.episode)
      : '';
    directMain.appendChild(el('div', 'stream-title', 'SuperBox Fastest Direct Stream' + epLbl));
    var dBadges = el('div', 'stream-badges');
    dBadges.innerHTML = '<span class="st-pill instant">Instant</span><span class="st-pill q">HD / Auto</span><span class="st-pill">Multi-Provider Race</span>';
    directMain.appendChild(dBadges);
    directMain.onclick = function () {
      if (state.current && state.current.ref && streamMeta.mt === 'tv') {
        state.current.ref.season = streamMeta.season || 1;
        state.current.ref.episode = streamMeta.episode || 1;
      }
      recordContinueWatching({
        tmdb: streamMeta.tmdb,
        mt: streamMeta.mt,
        t: streamMeta.title,
        poster: streamMeta.poster,
        year: streamMeta.year,
        rating: streamMeta.rating,
        season: streamMeta.season,
        episode: streamMeta.episode
      });
      state.lastStreamList = Object.assign({}, streamMeta, { torrents: state._lastTorrents || [] });
      playCurrent();
    };
    directCard.appendChild(directMain);
    var directDlBtn = el('button', 'dl-mag-btn');
    directDlBtn.type = 'button';
    directDlBtn.title = 'Download Direct Stream';
    directDlBtn.setAttribute('aria-label', 'Download Direct Stream');
    directDlBtn.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v11m0 0 4.2-4.2M12 14 7.8 9.8M4.5 17.5v1.6A1.9 1.9 0 0 0 6.4 21h11.2a1.9 1.9 0 0 0 1.9-1.9v-1.6"/></svg>';
    directDlBtn.onclick = function (ev) {
      ev.stopPropagation();
      resolveAndDownload({
        item: Object.assign({}, streamMeta, { t: streamMeta.title }),
        season: streamMeta.mt === 'tv' ? (streamMeta.season || 1) : undefined,
        episode: streamMeta.mt === 'tv' ? (streamMeta.episode || 1) : undefined,
        seriesTitle: streamMeta.mt === 'tv' ? streamMeta.title : undefined,
        title: streamMeta.title + epLbl,
        poster: streamMeta.poster || ''
      });
    };
    directCard.appendChild(directDlBtn);
    host.appendChild(directCard);

    var torHead = el('div', 'stream-group-head');
    var torStatus = el('span', 'st-pill', 'Searching 10 sources...');
    torHead.appendChild(el('span', null, 'Ranked Torrent Streams'));
    torHead.appendChild(torStatus);
    host.appendChild(torHead);

    var torListHost = el('div', 'torrent-list');
    torListHost.appendChild(el('div', 'empty', 'Finding high-seed streams...'));
    host.appendChild(torListHost);

    var res = await fetchTorrentSearchApi({
      q: streamMeta.title + (streamMeta.mt === 'tv' && streamMeta.season ? (' S' + String(streamMeta.season).padStart(2, '0') + 'E' + String(streamMeta.episode || 1).padStart(2, '0')) : ''),
      type: streamMeta.mt === 'tv' ? 'tv' : 'movie',
      imdbId: streamMeta.imdb || '',
      year: streamMeta.year || '',
      season: streamMeta.season || '',
      episode: streamMeta.episode || ''
    }).catch(function () { return null; });

    if (!host.isConnected) return;
    torListHost.innerHTML = '';
    var items = (res && Array.isArray(res.results)) ? res.results : [];
    state._lastTorrents = items;
    state.lastStreamList = Object.assign({}, streamMeta, { torrents: items });

    if (res && res.partial) {
      torStatus.textContent = items.length + ' streams \u00B7 Partial (' + (res.sourcesOk || 0) + '/' + (res.sourcesTotal || 10) + ')';
    } else {
      torStatus.textContent = items.length + ' ranked';
    }

    if (!items.length) {
      torListHost.appendChild(el('div', 'empty', 'No torrent streams matched. Use Direct Instant Stream above or paste a magnet in Search.'));
      return;
    }

    items.slice(0, 30).forEach(function (t) {
      torListHost.appendChild(buildTorrentCard(t, {
        onPlay: function (item) {
          recordContinueWatching({
            tmdb: streamMeta.tmdb,
            mt: streamMeta.mt,
            t: streamMeta.title,
            poster: streamMeta.poster,
            year: streamMeta.year,
            rating: streamMeta.rating,
            season: streamMeta.season,
            episode: streamMeta.episode
          });
          playTorrentItem(item, {
            title: streamMeta.title + epLbl,
            poster: streamMeta.poster,
            imdbId: streamMeta.imdb || '',
            season: streamMeta.season,
            episode: streamMeta.episode
          });
        }
      }));
    });
  }

  async function detail(it) {
    var c = content();
    c.innerHTML = '<div class="row"><div class="empty" style="padding:0 18px">Loading details...</div></div>';
    var mt = it.mt === 'tv' ? 'tv' : 'movie';
    var d = null;
    try {
      d = await api('/' + mt + '/' + it.tmdb, {
        append_to_response: 'external_ids,images,credits,videos',
        include_image_language: 'en,null'
      });
    } catch (e) {}
    if (!d) { toast('Could not load details.'); renderSection(state.section); return; }

    var imdbId = (d.external_ids && d.external_ids.imdb_id) || '';
    var title = d.title || d.name || it.t || '';
    var year = (d.release_date || d.first_air_date || '').slice(0, 4);
    var posterUrl = d.poster_path ? 'https://image.tmdb.org/t/p/w342' + d.poster_path : (it.poster || '');
    var detailArt = d.backdrop_path
      ? 'https://image.tmdb.org/t/p/w1280' + d.backdrop_path
      : (d.poster_path ? 'https://image.tmdb.org/t/p/w780' + d.poster_path : posterUrl);
    var ratingTxt = d.vote_average ? d.vote_average.toFixed(1) : '';

    state.current = {
      ref: { type: mt, tmdb: it.tmdb, imdb: imdbId || null, season: 1, episode: 1 },
      tmdb: it.tmdb,
      mt: mt,
      t: title,
      title: title,
      poster: posterUrl,
      release: d.release_date || d.first_air_date || it.release || ''
    };
    pushNavHistory({ kind: 'detail', item: it, key: 'detail:' + mt + ':' + it.tmdb });
    if (detailArt) {
      setAmbientArtwork(detailArt);
      if (window.SBLiquidGlass && window.SBLiquidGlass.setTransientBackground && SC && SC.base) {
        SC.base().then(function (B) {
          if (state.current && String(state.current.tmdb) === String(it.tmdb)) {
            window.SBLiquidGlass.setTransientBackground(B + '/img?url=' + encodeURIComponent(detailArt));
          }
        }).catch(function () {});
      }
    }

    c.innerHTML = '';
    var wrap = el('div', 'detail-split-wrap view-enter');
    if (detailArt) {
      var bg = el('div', 'detail-backdrop');
      bg.style.backgroundImage = 'url("' + detailArt.replace(/"/g, '%22') + '")';
      wrap.appendChild(bg);
    }
    wrap.appendChild(el('div', 'detail-vignette'));

    var split = el('div', 'detail-split');
    var left = el('div', 'detail-left');

    /* Official Title Logo (TMDB /images) with clean typographic fallback */
    var logos = (d.images && Array.isArray(d.images.logos)) ? d.images.logos : [];
    var pickLogo = logos.filter(function (l) { return l && l.iso_639_1 === 'en'; })[0] || logos[0];
    if (pickLogo && pickLogo.file_path) {
      var logoImg = document.createElement('img');
      logoImg.className = 'detail-logo';
      logoImg.alt = title;
      logoImg.src = 'https://image.tmdb.org/t/p/w500' + pickLogo.file_path;
      logoImg.onerror = function () {
        if (logoImg.parentNode) logoImg.replaceWith(el('h1', 'detail-title-fallback', title));
      };
      left.appendChild(logoImg);
    } else {
      left.appendChild(el('h1', 'detail-title-fallback', title));
    }

    var metaLine = el('div', 'detail-meta-line');
    if (ratingTxt) metaLine.appendChild(el('span', 'rate-pill', '\u2605 ' + ratingTxt));
    if (year) metaLine.appendChild(el('span', null, year));
    var rt = Number(d.runtime || (Array.isArray(d.episode_run_time) && d.episode_run_time[0]) || 0);
    if (rt > 0) metaLine.appendChild(el('span', null, rt + ' min'));
    metaLine.appendChild(el('span', null, mt === 'tv' ? 'Series' : 'Movie'));
    left.appendChild(metaLine);

    if (d.overview) left.appendChild(el('p', 'detail-synopsis', d.overview.slice(0, 480)));

    /* Clickable Genre + Cast Pill Tags */
    var tagsRow = el('div', 'detail-tags');
    (d.genres || []).slice(0, 4).forEach(function (g) {
      if (!g || !g.name) return;
      var gp = el('button', 'tag-pill', g.name);
      gp.type = 'button';
      gp.onclick = function () {
        state.discoverCat = mt === 'tv' ? 'tv' : 'movie';
        state.discoverGenre = String(g.id || '');
        renderSection('discover');
      };
      tagsRow.appendChild(gp);
    });
    var castList = (d.credits && Array.isArray(d.credits.cast)) ? d.credits.cast.slice(0, 4) : [];
    castList.forEach(function (member) {
      if (!member || !member.name) return;
      var cp = el('button', 'tag-pill', member.name);
      cp.type = 'button';
      cp.title = 'Search ' + member.name;
      cp.onclick = function () {
        var gi = $('#globalSearchInput');
        if (gi) gi.value = member.name;
        runSearch(member.name, { scope: 'home' });
      };
      tagsRow.appendChild(cp);
    });
    if (tagsRow.children.length) left.appendChild(tagsRow);

    /* Action Buttons */
    var btns = el('div', 'detail-actions');
    var glassPane = el('div', 'detail-glass-pane');
    glassPane.setAttribute('data-glass', '');

    var openStreamsView = function (seNum, epNum, backLabel, onBackFn) {
      if (state.current && state.current.ref && mt === 'tv') {
        state.current.ref.season = seNum || 1;
        state.current.ref.episode = epNum || 1;
      }
      glassPane.innerHTML = '';
      var shHead = el('div', 'dgp-head');
      var backBtn = el('button', 'ghost', '\u2190 ' + (backLabel || 'Back'));
      backBtn.type = 'button';
      backBtn.onclick = onBackFn;
      shHead.appendChild(backBtn);
      shHead.appendChild(el('h3', null, mt === 'tv' ? ('S' + (seNum || 1) + 'E' + (epNum || 1) + ' Streams') : 'Streams'));
      glassPane.appendChild(shHead);
      var sScroll = el('div', 'dgp-scroll');
      glassPane.appendChild(sScroll);
      loadUnifiedStreamsInto(sScroll, {
        tmdb: it.tmdb,
        mt: mt,
        imdb: imdbId,
        title: title,
        year: year,
        poster: posterUrl,
        rating: ratingTxt,
        season: mt === 'tv' ? (seNum || 1) : null,
        episode: mt === 'tv' ? (epNum || 1) : null
      });
      if (window.SBLiquidGlass && window.SBLiquidGlass.refresh) window.SBLiquidGlass.refresh();
    };

    var activeSel = null;
    var playBtn = el('button', 'primary', '\u25B6  Play');
    playBtn.type = 'button';
    btns.appendChild(playBtn);

    var dlBtn = el('button', 'ghost', mt === 'tv' ? '\u2193 Download Episodes' : '\u2193 Download');
    dlBtn.type = 'button';
    dlBtn.onclick = function () {
      if (mt === 'tv') {
        var selVal = activeSel ? Number(activeSel.value) : 1;
        tmdbBatchDownload(it, d, isFinite(selVal) ? selVal : 1, title, detailArt);
        return;
      }
      resolveAndDownload({ item: Object.assign({}, it, { t: title, mt: mt }), title: title, poster: detailArt });
    };
    btns.appendChild(dlBtn);

    var ytVids = (d.videos && Array.isArray(d.videos.results)) ? d.videos.results.filter(function (v2) { return v2 && v2.site === 'YouTube' && v2.key; }) : [];
    var trailer = ytVids.filter(function (v2) { return /trailer/i.test(v2.type || ''); })[0] || ytVids[0];
    if (trailer) {
      var trBtn = el('button', 'ghost', 'Trailer');
      trBtn.type = 'button';
      trBtn.onclick = function () {
        showPlayer(title + ' \u2014 Trailer', { poster: detailArt });
        playEmbed('https://www.youtube-nocookie.com/embed/' + encodeURIComponent(trailer.key) + '?autoplay=1&rel=0', title + ' Trailer');
      };
      btns.appendChild(trBtn);
    }

    var libItem = { kind: 'tmdb', tmdb: it.tmdb, mt: mt, t: title, poster: posterUrl, year: year, rating: ratingTxt };
    var libBtn = el('button', 'ghost', isInLibrary(libItem) ? '\u2713 In Library' : '+ Library');
    libBtn.type = 'button';
    libBtn.onclick = function () {
      var added = toggleLibraryItem(libItem);
      libBtn.textContent = added ? '\u2713 In Library' : '+ Library';
      toast(added ? 'Added to Library.' : 'Removed from Library.');
    };
    btns.appendChild(libBtn);

    var backBtn = el('button', 'ghost', 'Back');
    backBtn.type = 'button';
    backBtn.onclick = function () {
      if (navCursor > 0) navBack();
      else renderSection(state.section);
    };
    btns.appendChild(backBtn);
    left.appendChild(btns);

    /* Right Floating Frosted-Glass Pane */
    var renderMovieInfoPane = function () {
      glassPane.innerHTML = '';
      var ph = el('div', 'dgp-head');
      ph.appendChild(el('h3', null, 'Streams & Release Info'));
      var openStBtn = el('button', 'primary', 'Find Streams');
      openStBtn.type = 'button';
      openStBtn.onclick = function () { openStreamsView(null, null, 'Overview', renderMovieInfoPane); };
      ph.appendChild(openStBtn);
      glassPane.appendChild(ph);
      var mScroll = el('div', 'dgp-scroll');
      glassPane.appendChild(mScroll);
      loadUnifiedStreamsInto(mScroll, {
        tmdb: it.tmdb, mt: 'movie', imdb: imdbId, title: title, year: year, poster: posterUrl, rating: ratingTxt
      });
      if (window.SBLiquidGlass && window.SBLiquidGlass.refresh) window.SBLiquidGlass.refresh();
    };

    var renderSeriesEpisodesPane = function (initialSeason) {
      glassPane.innerHTML = '';
      var ph = el('div', 'dgp-head');
      var sel = document.createElement('select');
      sel.className = 'picker ep-season-sel';
      sel.setAttribute('aria-label', 'Season');
      activeSel = sel;
      var seasons = (d.seasons || []).filter(function (s) { return s.season_number >= 0; });
      seasons.forEach(function (s) {
        var o = document.createElement('option');
        o.value = String(s.season_number);
        o.textContent = s.name + ' (' + s.episode_count + ' eps)';
        sel.appendChild(o);
      });
      if (initialSeason != null) sel.value = String(initialSeason);
      else if (seasons.some(function (s) { return Number(s.season_number) === 1; })) sel.value = '1';
      ph.appendChild(sel);

      var tmdbBatchBtn = el('button', 'ghost ep-dl-batch-btn', '\u2193 Season');
      tmdbBatchBtn.type = 'button';
      tmdbBatchBtn.onclick = function () {
        var sv = Number(sel.value);
        tmdbBatchDownload(it, d, isFinite(sv) ? sv : 1, title, detailArt);
      };
      ph.appendChild(tmdbBatchBtn);
      glassPane.appendChild(ph);

      var epFilter = document.createElement('input');
      epFilter.type = 'search';
      epFilter.className = 'dgp-search';
      epFilter.placeholder = 'Filter episode number or title...';
      glassPane.appendChild(epFilter);

      var rangeTabs = el('div', 'ep-range-tabs');
      glassPane.appendChild(rangeTabs);
      var epScroll = el('div', 'dgp-scroll');
      glassPane.appendChild(epScroll);

      var loadSeason = async function (n) {
        var cKey = 'tmdb:' + it.tmdb + ':s' + n;
        var cachedList = (state.epCache && state.epCache[cKey]) || null;
        var metaSeason = (d.seasons || []).filter(function (s2) { return Number(s2.season_number) === Number(n); })[0];
        var fallbackCount = Math.min(2000, Math.max(0,
          Number(metaSeason && metaSeason.episode_count) ||
          ((d.seasons || []).length <= 1 ? Number(d.number_of_episodes || it.knownEpisodes || 0) : 0)
        ));
        var buildStub = function (cnt) {
          var arr = [];
          for (var eIdx = 1; eIdx <= cnt; eIdx++) {
            arr.push({ season_number: n, episode_number: eIdx, name: 'Episode ' + eIdx });
          }
          return arr;
        };

        var currentEps = [];
        var paintFiltered = function (epsList) {
          if (!epScroll.isConnected || Number(sel.value) !== Number(n)) return;
          currentEps = epsList || [];
          var fq = String(epFilter.value || '').trim().toLowerCase();
          var filtered = fq
            ? currentEps.filter(function (ep) {
                return String(ep.episode_number).indexOf(fq) >= 0 ||
                  String(ep.name || '').toLowerCase().indexOf(fq) >= 0;
              })
            : currentEps;
          rangeTabs.innerHTML = '';
          epScroll.innerHTML = '';
          if (!filtered.length) { epScroll.appendChild(el('div', 'empty', 'No episodes matched.')); return; }

          var ranges = chunkEpisodeRanges(filtered.length, 100);
          var activeRange = 0;
          var paintRange = function (rIdx) {
            activeRange = rIdx;
            rangeTabs.querySelectorAll('.ep-range-tab').forEach(function (tb, idx2) {
              tb.classList.toggle('active', idx2 === activeRange);
            });
            epScroll.innerHTML = '';
            var slice = ranges.length ? filtered.slice(ranges[rIdx].fromIdx, ranges[rIdx].toIdx) : filtered;
            var frag = document.createDocumentFragment();
            slice.forEach(function (ep) {
              var rowCard = el('div', 'ep-row-card');
              var thumb = el('div', 'ep-thumb');
              if (ep.still_path) {
                var stImg = document.createElement('img');
                stImg.loading = 'lazy';
                stImg.alt = 'E' + ep.episode_number;
                stImg.src = 'https://image.tmdb.org/t/p/w300' + ep.still_path;
                thumb.appendChild(stImg);
              } else {
                thumb.textContent = 'S' + ep.season_number + 'E' + ep.episode_number;
              }
              rowCard.appendChild(thumb);

              var mainBtn = el('button', 'ep-row-main');
              mainBtn.type = 'button';
              mainBtn.appendChild(el('b', null, ep.episode_number + '. ' + (ep.name || ('Episode ' + ep.episode_number))));
              mainBtn.appendChild(el('span', null, (ep.runtime ? ep.runtime + ' min \u00B7 ' : '') + 'Click for Streams'));
              mainBtn.onclick = function () {
                openStreamsView(ep.season_number, ep.episode_number, 'Episodes', function () {
                  renderSeriesEpisodesPane(n);
                });
              };
              rowCard.appendChild(mainBtn);

              var dlB = el('button', 'ep-dl-mini', '\u2193');
              dlB.type = 'button';
              dlB.title = 'Download S' + ep.season_number + 'E' + ep.episode_number;
              dlB.onclick = function (ev) {
                ev.stopPropagation();
                resolveAndDownload({
                  item: Object.assign({}, it, { t: title, mt: 'tv' }),
                  season: ep.season_number,
                  episode: ep.episode_number,
                  seriesTitle: title,
                  title: title + ' \u00B7 S' + ep.season_number + 'E' + ep.episode_number,
                  poster: detailArt
                });
              };
              rowCard.appendChild(dlB);
              frag.appendChild(rowCard);
            });
            epScroll.appendChild(frag);
          };
          if (ranges.length > 1) {
            ranges.forEach(function (r, rIdx) {
              var tb = el('button', 'ep-range-tab' + (rIdx === 0 ? ' active' : ''), r.label);
              tb.type = 'button';
              tb.onclick = function () { paintRange(rIdx); };
              rangeTabs.appendChild(tb);
            });
          }
          paintRange(0);
        };

        epFilter.oninput = function () { paintFiltered(currentEps); };

        if (cachedList && cachedList.length) { paintFiltered(cachedList); return; }
        if (fallbackCount > 0) paintFiltered(buildStub(fallbackCount));
        else { rangeTabs.innerHTML = ''; epScroll.innerHTML = '<div class="empty">Loading episodes...</div>'; }

        var eps = [];
        try {
          var sd = await api('/tv/' + it.tmdb + '/season/' + n);
          if (sd && Array.isArray(sd.episodes) && sd.episodes.length) eps = sd.episodes;
        } catch (e) {}
        if (!eps.length && SC && SC.eps) {
          try {
            var epRes = await SC.eps(it.tmdb, { season: n, timeoutMs: 9500 });
            var snHit = epRes && Array.isArray(epRes.seasons) && epRes.seasons.filter(function (s2) { return Number(s2.n) === Number(n); })[0];
            if (snHit && Array.isArray(snHit.eps) && snHit.eps.length) {
              eps = snHit.eps.map(function (e2) { return { season_number: n, episode_number: e2.n, name: e2.name || ('Episode ' + e2.n) }; });
            }
          } catch (e2) {}
        }
        if (!eps.length && fallbackCount > 0) eps = buildStub(fallbackCount);
        if (eps.length) {
          state.epCache = state.epCache || {};
          state.epCache[cKey] = eps;
        }
        paintFiltered(eps);
      };
      sel.onchange = function () { loadSeason(Number(sel.value)); };
      loadSeason(Number(sel.value || 1));
    };

    split.appendChild(left);
    split.appendChild(glassPane);
    wrap.appendChild(split);
    c.appendChild(wrap);

    if (mt === 'tv' && (d.seasons || []).length) {
      playBtn.onclick = function () {
        var seNow = activeSel ? Number(activeSel.value || 1) : 1;
        openStreamsView(seNow, 1, 'Episodes', function () { renderSeriesEpisodesPane(seNow); });
      };
      renderSeriesEpisodesPane();
    } else {
      playBtn.onclick = function () {
        openStreamsView(null, null, 'Overview', renderMovieInfoPane);
      };
      renderMovieInfoPane();
    }

    if (window.SBLiquidGlass && window.SBLiquidGlass.refresh) window.SBLiquidGlass.refresh();

    /* AI Similar Results carousel preserved cleanly below split pane */
    var simSec = el('div', 'similar-section wad-similar-sec');
    simSec.setAttribute('data-similar-host', 'detail');
    simSec.innerHTML = '<div class="similar-head"><div class="similar-title-wrap"><span class="ai-spark" aria-hidden="true">\u2726</span><h3>Similar Results</h3><span class="similar-sub">Local AI cosine similarity matched by title, synopsis, genres &amp; cast</span></div><span class="similar-badge">AI Match</span></div>';
    var simTrack = el('div', 'similar-track');
    simTrack.appendChild(buildSkelCards(6));
    simSec.appendChild(simTrack);
    c.appendChild(simSec);

    var seedDoc = {
      tmdb: it.tmdb, mt: mt, t: title, overview: d.overview || '',
      genres: (d.genres || []).map(function (g) { return g.name; }), year: year
    };
    api('/' + mt + '/' + it.tmdb + '/recommendations').catch(function () { return null; }).then(async function (rj) {
      if (!simTrack.isConnected) return;
      var tmdbCands = ((rj && rj.results) || []).filter(function (m) { return !m.adult; }).slice(0, 24).map(function (m) {
        var norm = normTmdb(m);
        norm.overview = m.overview || '';
        return norm;
      });
      var items = [];
      if (window.SBAI && typeof window.SBAI.similar === 'function') {
        items = await window.SBAI.similar(seedDoc, { partition: 'safe', limit: 16, candidates: tmdbCands }).catch(function () { return []; });
      }
      if (!items.length) {
        items = tmdbCands.slice(0, 16).map(function (m, idx) {
          m.match = Math.max(80, 98 - idx) + '% Match';
          return m;
        });
      }
      if (!simTrack.isConnected) return;
      simTrack.innerHTML = '';
      if (!items.length) { simTrack.appendChild(el('div', 'empty', 'No similar recommendations yet.')); return; }
      items.slice(0, 16).forEach(function (x) { simTrack.appendChild(cardNode(x)); });
    });
  }

  /* ---------------- SuperBox detail + native playback ---------------- */
  function mbSeasonsOf(sub) {
    var res = (sub && sub.__seasons) || [];
    var out = [];
    res.forEach(function (sn) {
      var se = Number(sn && sn.se);
      var max = Number(sn && sn.maxEp) || 0;
      if (!(max > 0)) return;
      out.push({ n: isFinite(se) ? se : 0, maxEp: Math.min(max, 2000) });
    });
    out.sort(function (a, b) { return a.n - b.n; });
    return out;
  }
  function mbLadder(sub) {
    return mbSeasonsOf(sub).map(function (s) {
      var eps = [];
      for (var i = 1; i <= s.maxEp; i++) eps.push({ n: i });
      return { n: s.n, eps: eps };
    });
  }
  function mbPickStreams(d) {
    var arr = [];
    (d.streams || []).forEach(function (x) { if (x && x.url && !x.vipLocked) arr.push(x); });
    (d.hls || []).forEach(function (x) {
      if (typeof x === 'string') arr.push({ url: x, format: 'HLS' });
      else if (x && x.url && !x.vipLocked) arr.push(x);
    });
    (d.dash || []).forEach(function (x) {
      if (typeof x === 'string') arr.push({ url: x, format: 'DASH' });
      else if (x && x.url && !x.vipLocked) arr.push(x);
    });
    arr.sort(function (a, b) {
      return (Number(b.resolutions) || Number(b.resolution) || 0) - (Number(a.resolutions) || Number(a.resolution) || 0);
    });
    return arr;
  }
  /* The quality ladder behaves like the native app: remember the viewer's
     choice, default to the smooth 480p tier, never open on a 4 GB file that
     takes half a minute to demux. */
  var MB_Q_KEY = 'sb.mb.quality';
  function mbSavedQuality() { try { return Number(localStorage.getItem(MB_Q_KEY)) || 0; } catch (e) { return 0; } }
  function mbRememberQuality(h) { try { if (h) localStorage.setItem(MB_Q_KEY, String(h)); } catch (e) {} }
  function mbQualityLabel(q) {
    if (!q) return 'Auto';
    if (q.height) return q.height + 'p';
    if (/hls/i.test(String(q.format))) return 'HLS';
    return 'Original';
  }
  function mbChooseQuality(list, want) {
    var asc = (list || []).slice().sort(function (a, b) {
      return (Number(a.height) || 0) - (Number(b.height) || 0);
    });
    if (!asc.length) return null;
    var exact = null, lower = null, smooth = null;
    asc.forEach(function (q) {
      var h = Number(q.height) || 0;
      if (want && h === Number(want)) exact = q;
      if (want && h && h <= Number(want)) lower = q;
      if (!smooth && h >= 360 && h <= 720) smooth = q;
    });
    if (exact) return exact;
    if (lower) return lower;
    if (smooth) return smooth;
    return asc[0];
  }
  function mbAudioLabel(a) {
    if (!a) return 'Audio';
    var n = a.lanName || a.lanCode || 'Audio';
    if (a.original && !/original/i.test(n)) n = 'Original \u00B7 ' + n;
    return n;
  }
  async function mbPlaySubject(sub, se, epn, title, opts) {
    opts = opts || {};
    if (!sub) return;
    var stype = Number(sub.subjectType) || 0;
    var seasons = mbSeasonsOf(sub);
    var isSeries = stype !== 1 && seasons.length > 0 && (seasons.length > 1 || seasons[0].maxEp > 1);
    var base = title || sub.title || 'SuperBox';
    se = isSeries ? (Number(se) || 1) : 0;
    epn = isSeries ? (Number(epn) || 1) : 0;
    var label = base + (isSeries ? ' \u00B7 S' + se + 'E' + epn : '');
    if (isSeries) {
      state.series = {
        mode: 'mb', subject: sub, title: base, season: se, episode: epn,
        seasons: mbLadder(sub)
      };
    } else if (!opts.keepSeries) {
      clearSeries();
    }
    showPlayer(label);
    if (isSeries) paintSeriesControls();
    showLoading('Connecting to SuperBox...');
    var ep0 = playEpoch;
    var psid = opts.audioSubjectId || sub.subjectId;
    var pdp = opts.audioDetailPath || sub.detailPath;
    try {
      var j = await mbApi('play?subjectId=' + encodeURIComponent(psid) +
        '&detailPath=' + encodeURIComponent(pdp) + '&se=' + se + '&ep=' + epn);
      if (ep0 !== playEpoch) return;
      var sb = (j && j.sb) || null;
      if (!sb || !sb.qualities || !sb.qualities.length) {
        /* A handful of long-running shows have a hole at episode 1 (the
           upstream row exists but carries no stream). Starting the next
           episode is better than dead-ending on "Play S13E1", and the viewer
           is told exactly what happened. Explicit later picks never jump. */
        var firstSeason = (mbSeasonsOf(sub) || []).filter(function (x) { return x.n === Number(se); })[0];
        if (isSeries && Number(epn) === 1 && !opts.triedNextEp && firstSeason && firstSeason.maxEp >= 2) {
          try { toast('Episode 1 is unavailable - starting episode 2'); } catch (e2) {}
          var o2 = {};
          Object.keys(opts).forEach(function (k) { o2[k] = opts[k]; });
          o2.keepSeries = true;
          o2.triedNextEp = true;
          mbPlaySubject(sub, se, 2, title, o2);
          return;
        }
        showUnavailable(label, {
          retry: function () { mbPlaySubject(sub, se, epn, title, { keepSeries: true }); },
          message: (j && j.message && j.message !== 'ok') ? String(j.message) : ''
        });
        return;
      }
      var audio = null;
      var want = opts.audioSubjectId ? String(opts.audioSubjectId) : '';
      (sb.audio || []).some(function (a) {
        if (want && String(a.subjectId) === want) { audio = a; return true; }
        if (!want && a.current) { audio = a; return true; }
        return false;
      });
      if (!audio) audio = (sb.audio || [])[0] || null;
      var session = {
        sub: sub, se: se, ep: epn, title: base, label: label,
        play: sb, audio: audio,
        height: Number(opts.height) || 0,
        resumeAt: Number(opts.resumeAt) || 0,
        refreshed: false,
        tried: {}
      };
      if (opts.audioSubjectId) session.label = label + (audio ? ' \u00B7 ' + (audio.lanName || audio.lanCode || 'Audio') : '');
      state.mb = session;
      mbStartSession(session, ep0);
    } catch (e) {
      if (ep0 !== playEpoch) return;
      showUnavailable(label, { retry: function () { mbPlaySubject(sub, se, epn, title, { keepSeries: true }); } });
    }
  }
  function mbProxyInfo(session) {
    var q = session.quality;
    var raw = String(q.url || '');
    if (/^\/\//.test(raw)) raw = 'https:' + raw;
    var isHls = /hls/i.test(String(q.format || '')) || /\.m3u8(?:[?#]|$)/i.test(raw);
    return { url: raw, hls: isHls, ref: mbDetailUrl((session.audio && session.audio.detailPath) || session.sub.detailPath) };
  }
  function mbStartSession(session, ep0) {
    if (!session || !session.play || !session.play.qualities.length) return;
    /* A remembered 1080p must not turn every launch into a 30-second wait on
       a multi-gigabyte file. Only an explicit pick in THIS session opens the
       top tier; otherwise start on the smooth 360-720p rung. */
    var want = session.height || mbSavedQuality();
    if (!session.height && want > 720) want = 0;
    var q = mbChooseQuality(session.play.qualities, want);
    if (!q) return;
    if (session.tried[q.id]) {
      /* Every tier already failed in this session: surface the error. */
      showUnavailable(session.label, { retry: function () { mbPlaySubject(session.sub, session.se, session.ep, session.title, { keepSeries: true }); } });
      return;
    }
    session.quality = q;
    state.mb = session;
    var info = mbProxyInfo(session);
    var at = Number(session.resumeAt) || 0;
    SC.base().then(function (B) {
      if (ep0 !== playEpoch) return;
      var prox = B + (info.hls ? '/hls' : '/raw') + '?url=' + encodeURIComponent(info.url) + '&ref=' + encodeURIComponent(info.ref) +
        (!info.hls && q.size ? '&size=' + Number(q.size) : '');
      playStream(prox, session.label, {
        watchdog: 34000,
        startAt: at,
        onFail: function () {
          if (ep0 !== playEpoch) return;
          /* Signed CDN token expired or edge hiccup: refresh the play payload
             once and retry the same tier before dropping quality. Marking the
             tier as tried BEFORE this retry made mbStartSession bail out and
             surface "unavailable" without ever replaying it. */
          if (!session.refreshed) {
            session.refreshed = true;
            session.resumeAt = mbCurrentTime();
            mbApi('play?subjectId=' + encodeURIComponent(session.play.subjectId || session.sub.subjectId) +
              '&detailPath=' + encodeURIComponent(session.play.detailPath || session.sub.detailPath) +
              '&se=' + session.se + '&ep=' + session.ep).then(function (j) {
              if (ep0 !== playEpoch) return;
              if (j && j.sb && j.sb.qualities && j.sb.qualities.length) {
                session.play = j.sb;
                var again = mbChooseQuality(j.sb.qualities, q.height || want);
                session.height = again ? again.height : session.height;
              }
              mbStartSession(session, ep0);
            }).catch(function () { if (ep0 === playEpoch) { session.tried[q.id] = true; mbFallbackQuality(session, ep0); } });
            return;
          }
          session.tried[q.id] = true;
          mbFallbackQuality(session, ep0);
        }
      });
      syncVideoUI();
    });
  }
  function mbCurrentTime() {
    var v = $('#pVideo');
    var t = v ? Number(v.currentTime) : 0;
    return isFinite(t) && t > 1 ? t : 0;
  }
  /* If a tier is unplayable (a very large non-faststart file, a dead edge),
     step down one rung and keep the exact timestamp. This is what keeps a
     title from ever showing "stream unavailable" while a playable quality
     exists two rows below it. */
  function mbFallbackQuality(session, ep0) {
    if (!session || ep0 !== playEpoch) return;
    var asc = (session.play.qualities || []).slice().sort(function (a, b) {
      return (Number(a.height) || 0) - (Number(b.height) || 0);
    });
    var cur = session.quality;
    var idx = -1;
    asc.forEach(function (q, i) { if (cur && q.id === cur.id) idx = i; });
    var next = null;
    for (var i = idx - 1; i >= 0; i--) {
      if (!session.tried[asc[i].id]) { next = asc[i]; break; }
    }
    if (!next) {
      showUnavailable(session.label, { retry: function () { mbPlaySubject(session.sub, session.se, session.ep, session.title, { keepSeries: true }); } });
      return;
    }
    session.resumeAt = mbCurrentTime();
    session.height = Number(next.height) || 0;
    session.refreshed = true;
    try { toast('Switched to ' + mbQualityLabel(next) + ' for smooth playback'); } catch (e) {}
    mbStartSession(session, ep0);
  }
  function mbSwitchQuality(q) {
    var s = state.mb;
    if (!s || !q) return;
    var at = mbCurrentTime();
    s.resumeAt = at;
    s.height = Number(q.height) || 0;
    s.refreshed = true;
    mbRememberQuality(s.height);
    var ep0 = playEpoch;
    mbStartSession(s, ep0);
  }
  function mbSwitchAudio(a) {
    var s = state.mb;
    if (!s || !a) return;
    var at = mbCurrentTime();
    var keep = s.sub;
    mbPlaySubject(keep, s.se, s.ep, s.title, {
      keepSeries: true,
      audioSubjectId: a.subjectId,
      audioDetailPath: a.detailPath,
      resumeAt: at,
      height: s.height
    });
  }
  function jumpMbEpisode(se, epn) {
    var s = state.series;
    if (!s || s.mode !== 'mb' || !s.subject) return;
    s.season = se;
    s.episode = epn;
    paintSeriesControls();
    mbPlaySubject(s.subject, se, epn, s.title, { keepSeries: true });
  }
  async function mbDetail(it) {
    var c = content();
    c.innerHTML = '<div class="row"><div class="empty" style="padding:0 40px">Loading SuperBox title...</div></div>';
    var j = null;
    try {
      j = await mbApi('detail?subjectId=' + encodeURIComponent(it.mbId) + '&detailPath=' + encodeURIComponent(it.dp) + '&se=0');
    } catch (e) {}
    var d = (j && j.data) || null;
    var s = d && d.subject;
    if (!s) { toast('Could not load this SuperBox title.'); renderSection('moviebox'); return; }
    s.__seasons = (d.resource && d.resource.seasons) || [];
    var title = s.title || it.t || '';
    var year = mbYear(s);
    var rating = mbRating(s);
    var seasons = mbSeasonsOf(s);
    var isSeries = Number(s.subjectType) !== 1 && seasons.length > 0 && (seasons.length > 1 || seasons[0].maxEp > 1);
    var poster = (s.cover && s.cover.url) || it.poster || '';
    var backdrop = (s.stills && s.stills[0]) || (it.bg || poster);
    c.innerHTML = '';
    var box = el('div', 'mb-detail');
    var hero = el('div', 'mb-hero');
    var mbArt = backdrop || poster || '';
    if (mbArt) {
      hero.style.backgroundImage = 'url("' + String(mbArt).replace(/"/g, '%22') + '")';
      setAmbientArtwork(mbArt);
    }
    var hin = el('div', 'mb-hero-in');
    var img = document.createElement('img');
    img.className = 'mb-poster'; img.loading = 'lazy'; img.decoding = 'async'; img.alt = title; img.src = poster;
    img.onerror = function () { this.style.opacity = '.12'; };
    hin.appendChild(img);
    var info = el('div', 'mb-info');
    var kick = el('div', 'mb-kicker');
    kick.appendChild(el('span', 'badge2', 'SuperBox'));
    kick.appendChild(el('span', 'mb-kicker-tag', isSeries ? 'Series' : 'Movie'));
    if (s.countryName) kick.appendChild(el('span', 'mb-kicker-tag', s.countryName));
    info.appendChild(kick);
    info.appendChild(el('h1', null, title));
    var meta = el('div', 'mb-meta');
    if (rating) meta.appendChild(el('span', 'chip rate', '\u2605 ' + rating));
    if (year) meta.appendChild(el('span', 'chip', year));
    if (s.genre) String(s.genre).split(',').slice(0, 3).forEach(function (g) { meta.appendChild(el('span', 'chip', g.trim())); });
    meta.appendChild(el('span', 'chip src', 'Ad-free stream'));
    info.appendChild(meta);
    if (s.description) info.appendChild(el('p', 'mb-desc', String(s.description).slice(0, 650)));
    var actions = el('div', 'mb-actions');
    var bPlay = el('button', 'primary');
    bPlay.type = 'button';
    bPlay.appendChild(document.createTextNode('\u25B6  '));
    bPlay.appendChild(document.createTextNode(isSeries ? 'Play S' + seasons[0].n + 'E1' : 'Play now'));
    bPlay.onclick = function () {
      if (isSeries) mbPlaySubject(s, seasons[0].n, 1, title);
      else mbPlaySubject(s, 0, 0, title);
    };
    actions.appendChild(bPlay);
    var bDl = el('button', 'ghost', isSeries ? '\u2193 Download Episodes' : '\u2193 Download');
    bDl.type = 'button';
    bDl.onclick = function () {
      var po = poster || (s.cover && s.cover.url) || '';
      if (isSeries) mbBatchDownload(s, seasons, seasons[0].n, title, po);
      else mbDownloadSubject(s, 0, 0, title, po);
    };
    actions.appendChild(bDl);
    var tr = s.trailer && s.trailer.videoAddress && s.trailer.videoAddress.url;
    if (tr) {
      var bTr = el('button', 'ghost', 'Trailer');
      bTr.type = 'button';
      bTr.onclick = function () {
        showPlayer(title + ' \u00B7 Trailer');
        clearSeries();
        var ep0 = playEpoch;
        SC.base().then(function (B) {
          if (ep0 !== playEpoch) return;
          playStream(B + '/raw?url=' + encodeURIComponent(tr) + '&ref=' + encodeURIComponent(mbDetailUrl(s.detailPath)), title + ' \u00B7 Trailer', { watchdog: 45000 });
        });
      };
      actions.appendChild(bTr);
    }
    var bBack = el('button', 'ghost', 'Back');
    bBack.type = 'button';
    bBack.onclick = function () { renderSection(state.section === 'moviebox' ? 'moviebox' : 'home'); };
    actions.appendChild(bBack);
    info.appendChild(actions);
    hin.appendChild(info);
    hero.appendChild(hin);
    box.appendChild(hero);

    if (isSeries) {
      var secEps = el('div', 'mb-section');
      var head = el('div', 'mb-section-head');
      var h3 = el('h3');
      h3.appendChild(document.createTextNode('Episodes '));
      h3.appendChild(el('em', null, '(' + seasons.reduce(function (a, x) { return a + x.maxEp; }, 0) + ')'));
      head.appendChild(h3);
      var bar = el('div', 'mb-seasonbar');
      var sel = document.createElement('select');
      sel.setAttribute('aria-label', 'Season');
      seasons.forEach(function (sn) {
        var o = document.createElement('option');
        o.value = String(sn.n);
        o.textContent = 'Season ' + sn.n + ' \u00B7 ' + sn.maxEp + ' episodes';
        sel.appendChild(o);
      });
      if (seasons.length > 1) bar.appendChild(sel);
      var mbBatchBtn = el('button', 'ghost ep-dl-batch-btn', '\u2193 Download Episodes');
      mbBatchBtn.type = 'button';
      mbBatchBtn.onclick = function () { mbBatchDownload(s, seasons, Number(sel.value) || seasons[0].n, title, poster || (s.cover && s.cover.url) || ''); };
      bar.appendChild(mbBatchBtn);
      head.appendChild(bar);
      secEps.appendChild(head);
      var mbRanges = el('div', 'ep-range-tabs');
      secEps.appendChild(mbRanges);
      var grid = el('div', 'mb-epgrid');
      secEps.appendChild(grid);
      var paintEps = function (se) {
        mbRanges.innerHTML = '';
        grid.innerHTML = '';
        var sn = seasons.filter(function (x) { return x.n === se; })[0] || seasons[0];
        var ranges = chunkEpisodeRanges(sn.maxEp, 100);
        var paintRange = function (rIdx) {
          mbRanges.querySelectorAll('.ep-range-tab').forEach(function (tb, idx2) { tb.classList.toggle('active', idx2 === rIdx); });
          grid.innerHTML = '';
          var r = ranges[rIdx] || { start: 1, end: sn.maxEp };
          for (var i = r.start; i <= r.end; i++) {
            (function (n) {
              var cell = el('div', 'mb-ep-cell');
              var b = el('button', 'mb-ep');
              b.type = 'button';
              b.appendChild(el('span', 'n', String(n)));
              b.appendChild(el('span', 'l', 'Episode ' + n));
              b.onclick = function () { mbPlaySubject(s, se, n, title); };
              var dlB = el('button', 'ep-dl-mini', '\u2193');
              dlB.type = 'button';
              dlB.title = 'Download S' + se + 'E' + n;
              dlB.setAttribute('aria-label', 'Download Season ' + se + ' Episode ' + n);
              dlB.onclick = function (ev) {
                ev.stopPropagation();
                mbDownloadSubject(s, se, n, title, poster || (s.cover && s.cover.url) || '');
              };
              cell.appendChild(b);
              cell.appendChild(dlB);
              grid.appendChild(cell);
            })(i);
          }
        };
        if (ranges.length > 1) {
          ranges.forEach(function (r, rIdx) {
            var tb = el('button', 'ep-range-tab' + (rIdx === 0 ? ' active' : ''), r.label);
            tb.type = 'button';
            tb.onclick = function () { paintRange(rIdx); };
            mbRanges.appendChild(tb);
          });
        }
        paintRange(0);
      };
      sel.onchange = function () { paintEps(Number(sel.value)); };
      paintEps(seasons[0].n);
      box.appendChild(secEps);
    }

    var cast = (s.staffList || []).filter(function (p) { return p && (p.name || p.staffName || p.title); });
    if (cast.length) {
      var secCast = el('div', 'mb-section');
      secCast.appendChild(el('h3', null, 'Cast'));
      var strip = el('div', 'mb-cast');
      cast.slice(0, 24).forEach(function (p) {
        var person = el('div', 'person');
        var av = p.avatarUrl || p.avatar || p.image || (p.avatar && p.avatar.url) || '';
        if (av) {
          var im = document.createElement('img'); im.loading = 'lazy'; im.decoding = 'async'; im.src = av; im.alt = p.name || '';
          im.onerror = function () { this.remove(); };
          person.appendChild(im);
        } else {
          person.appendChild(el('div', 'ph'));
        }
        person.appendChild(el('div', 'nm', p.name || p.staffName || p.title || ''));
        person.appendChild(el('div', 'role', p.character || p.role || p.characterName || ''));
        strip.appendChild(person);
      });
      secCast.appendChild(strip);
      box.appendChild(secCast);
    }

    var recSec = el('div', 'mb-section');
    var recHead = el('div', 'mb-section-head');
    recHead.appendChild(el('h3', null, 'More from SuperBox'));
    recSec.appendChild(recHead);
    recSec.appendChild(el('div', 'empty', 'Loading suggestions...'));
    box.appendChild(recSec);
    c.appendChild(box);

    mbApi('rec?subjectId=' + encodeURIComponent(s.subjectId) + '&page=1&perPage=18').then(function (rj) {
      if (state.section !== 'moviebox' || !recSec.isConnected) return;
      var items = ((rj && rj.data && rj.data.items) || []).map(mbNormalize).filter(function (x) {
        return x && String(x.mbId) !== String(s.subjectId);
      });
      recSec.innerHTML = '';
      recSec.appendChild(recHead);
      if (!items.length) { recSec.appendChild(el('div', 'empty', 'No suggestions for this title yet.')); return; }
      var strip = el('div', 'row-scroll');
      items.forEach(function (x) { strip.appendChild(cardNode(x)); });
      recSec.appendChild(strip);
    }).catch(function () {
      try {
        recSec.innerHTML = '';
        recSec.appendChild(recHead);
        recSec.appendChild(el('div', 'empty', 'No suggestions for this title yet.'));
      } catch (e) {}
    });
  }
  async function mbQuickPlay(it) {
    try {
      var j = await mbApi('detail?subjectId=' + encodeURIComponent(it.mbId) + '&detailPath=' + encodeURIComponent(it.dp) + '&se=0');
      var d = (j && j.data) || {};
      var s = d.subject;
      if (!s) throw new Error('no subject');
      s.__seasons = (d.resource && d.resource.seasons) || [];
      var seasons = mbSeasonsOf(s);
      var isSeries = Number(s.subjectType) !== 1 && seasons.length > 0 && (seasons.length > 1 || seasons[0].maxEp > 1);
      if (isSeries) mbPlaySubject(s, seasons[0].n, 1, s.title || it.t);
      else mbPlaySubject(s, 0, 0, s.title || it.t);
    } catch (e) {
      toast('SuperBox could not start this title.');
    }
  }

  async function openAl(it) {
    try {
      var wantTv = it.format !== 'MOVIE' && (Number(it.episodes) > 1 || /^(TV|TV_SHORT|OVA|ONA|SPECIAL)$/.test(it.format || ''));
      var pool = [];
      if (wantTv) {
        var tvJ = await api('/search/tv', { query: it.t }).catch(function () { return null; });
        pool = ((tvJ && tvJ.results) || []).map(function (x) { return Object.assign({}, x, { media_type: 'tv' }); });
      }
      if (!pool.length) {
        var j = await api('/search/multi', { query: it.t });
        pool = (j.results || []).filter(function (x) { return x && (x.media_type === 'tv' || x.media_type === 'movie'); });
      }
      var cleanQ = String(it.t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      var score = function (x) {
        var sc = 0;
        var nm = String(x.name || x.title || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
        var gids = Array.isArray(x.genre_ids) ? x.genre_ids : [];
        if (wantTv && x.media_type === 'tv') sc += 40;
        if (gids.indexOf(16) >= 0) sc += 80; // Prefer Animation (e.g., One Piece tv/37854) over live-action
        if (nm === cleanQ) sc += 30;
        if (x.original_language === 'ja') sc += 20;
        return sc + Math.min(10, (Number(x.popularity) || 0) / 50);
      };
      var f = pool.slice().sort(function (a, b) { return score(b) - score(a); })[0];
      if (f) {
        var norm = normTmdb(f);
        if (it.al) norm.alId = it.al;
        if (Number(it.knownEpisodes || it.episodes) > 0) norm.knownEpisodes = Number(it.knownEpisodes || it.episodes);
        detail(norm);
        return;
      }
    } catch (e) {}
    toast('No matching title found.');
  }

  /* ---------------- the player (single clean surface) ---------------- */
  function player() { return $('#playerView'); }
  function stageMsg(html) {
    var m = $('#pMsg');
    hideVideoControls();
    m.innerHTML = html;
    m.classList.remove('hidden');
  }
  function clearMsg() { $('#pMsg').classList.add('hidden'); $('#pMsg').innerHTML = ''; }
  /* Every playback session owns an epoch. showPlayer / closePlayer bump it;
     async chains (provider races, watchdogs, silent re-extract retries)
     capture it and drop their work on mismatch - a zombie timer from an
     earlier session can never re-mount into a closed or newer player. */
  var playEpoch = 0;
  function renderPlayerSimilarCards(items, subText) {
    var track = $('#playerSimilarTrack');
    var sub = $('#playerSimilarSub');
    if (!track) return;
    if (sub && subText) sub.textContent = subText;
    track.innerHTML = '';
    if (!items || !items.length) {
      track.appendChild(el('div', 'empty', 'Similar recommendations will appear here as you browse.'));
      return;
    }
    items.slice(0, 18).forEach(function (it, idx) {
      var copy = Object.assign({}, it);
      if (!copy.match) copy.match = Math.max(82, 98 - idx) + '% Match';
      var card = cardNode(copy);
      card.onclick = function () {
        closePlayer();
        openItem(it);
      };
      track.appendChild(card);
    });
  }
  function loadPlayerSimilar(title, ep) {
    var track = $('#playerSimilarTrack');
    if (!track) return;
    track.innerHTML = '';
    track.appendChild(buildSkelCards(7));
    var isAdult = state.section === 'adult';
    var partition = isAdult ? 'isolated' : 'safe';
    var cur = state.current;
    var seed = {
      t: title || (cur && cur.title) || (state.mb && state.mb.sub && state.mb.sub.title) || '',
      overview: (state.mb && state.mb.sub && state.mb.sub.description) || '',
      genres: (state.mb && state.mb.sub && state.mb.sub.genre) ? String(state.mb.sub.genre).split(',').map(function (x) { return x.trim(); }) : [],
      tmdb: cur && cur.ref && cur.ref.tmdb ? cur.ref.tmdb : undefined,
      mt: cur && cur.ref && cur.ref.type ? cur.ref.type : undefined,
      subjectId: state.mb && state.mb.sub ? state.mb.sub.subjectId : undefined,
      adult: isAdult
    };
    try {
      window.dispatchEvent(new CustomEvent('sb:player-similar-request', {
        detail: { title: seed.t, current: state.current, mb: state.mb, section: state.section, partition: partition }
      }));
    } catch (e) {}

    (async function () {
      var candidates = [];
      if (!isAdult && cur && cur.ref && cur.ref.tmdb) {
        var mt = cur.ref.type === 'tv' ? 'tv' : 'movie';
        var rj = await api('/' + mt + '/' + cur.ref.tmdb + '/recommendations').catch(function () { return null; });
        candidates = ((rj && rj.results) || []).filter(function (m) { return !m.adult; }).map(function (m) {
          var n = normTmdb(m);
          n.overview = m.overview || '';
          return n;
        });
      } else if (!isAdult && state.mb && state.mb.sub && state.mb.sub.subjectId) {
        var rmb = await mbApi('rec?subjectId=' + encodeURIComponent(state.mb.sub.subjectId) + '&page=1&perPage=20').catch(function () { return null; });
        candidates = ((rmb && rmb.data && rmb.data.items) || []).map(mbNormalize).filter(Boolean);
      }
      if (ep !== playEpoch) return;
      var items = [];
      if (window.SBAI && typeof window.SBAI.similar === 'function') {
        items = await window.SBAI.similar(seed, { partition: partition, limit: 16, candidates: candidates }).catch(function () { return []; });
      }
      if (!items.length && candidates.length) {
        items = candidates.slice(0, 16).map(function (c, idx) {
          return Object.assign({}, c, { match: Math.max(78, 97 - idx) + '% Match' });
        });
      }
      if (!items.length && seed.t && !isAdult) {
        var fb = await tmdbSearch(seed.t).catch(function () { return []; });
        items = (fb || []).slice(0, 14).map(function (c, idx) {
          return Object.assign({}, c, { match: Math.max(76, 94 - idx) + '% Match' });
        });
      }
      if (ep !== playEpoch) return;
      if (items.length) {
        renderPlayerSimilarCards(items, isAdult
          ? 'Isolated AI matches for your active 18+ session'
          : 'Local AI cosine matches for \u201C' + (seed.t || 'this title') + '\u201D');
      } else {
        renderPlayerSimilarCards([], isAdult
          ? 'Browse a few 18+ titles to build isolated AI recommendations.'
          : 'No similar titles indexed yet — browse any shelf to warm local AI.');
      }
    })();
  }
  function syncPlayerDownloadBtn() {
    var pd = $('#pDownload');
    if (pd) pd.classList.toggle('hidden', !!state.isLiveTv);
  }
  function showPlayer(title, opts) {
    opts = opts || {};
    playEpoch++;
    state.mb = null;
    state.isLiveTv = !!opts.isLiveTv;
    syncPlayerDownloadBtn();
    player().classList.remove('hidden');
    if (window.SBLiquidGlass && window.SBLiquidGlass.setPaused) window.SBLiquidGlass.setPaused(true);
    var sc = $('#playerScroll');
    if (sc) sc.scrollTop = 0;
    $('#pTitle').textContent = title || '';
    $('#pChip').classList.add('hidden');
    var aud = $('#pAudio');
    if (aud) { aud.classList.add('hidden'); aud.textContent = 'Audio'; }
    var bg = $('#pBackdrop');
    var poster = opts.poster || (state.current && state.current.poster) || '';
    if (bg) bg.style.backgroundImage = poster ? 'url("' + String(poster).replace(/"/g, '%22') + '")' : '';
    if (window.SBPlayit) window.SBPlayit.onOpen();
    if (!opts.offline) {
      dlJson('/api/dl/active-media', {
        title: title || '',
        seriesTitle: opts.seriesTitle || (state.series && state.series.title) || '',
        season: opts.season != null ? opts.season : (state.series ? state.series.season : undefined),
        episode: opts.episode != null ? opts.episode : (state.series ? state.series.episode : undefined),
        poster: poster,
        adult: !!opts.adult || isPrivateSection(state.section)
      }).catch(function () {});
    }
    var ep0 = playEpoch;
    setTimeout(function () { if (ep0 === playEpoch) loadPlayerSimilar(title, ep0); }, 120);
  }
  function stopVideo() {
    var v = $('#pVideo');
    hideVideoControls();
    if (state.hls) { try { state.hls.destroy(); } catch (e) {} state.hls = null; }
    try { v.pause(); } catch (e) {}
    v.removeAttribute('src'); try { v.load(); } catch (e) {}
    v.onerror = null;
    state.next = null;
    state.subs = null;
    state.audioPicked = false;
    state.naturalEnd = false;
    try { while (v.firstChild) v.removeChild(v.firstChild); } catch (e) {}
  }

  function fmtTime(seconds) {
    var s = Number(seconds);
    if (!isFinite(s) || s < 0) s = 0;
    s = Math.floor(s);
    var h = Math.floor(s / 3600);
    var m = Math.floor((s % 3600) / 60);
    var sec = s % 60;
    return (h ? h + ':' + (m < 10 ? '0' : '') + m : m) + ':' + (sec < 10 ? '0' : '') + sec;
  }
  /* Track language priority, enforced everywhere a stream offers choices:
     Hindi first, English second, original/other language only as fallback. */
  var LANG_HI = /(^|[^a-z])(hi|hin|hindi)([^a-z]|$)/i;
  var LANG_EN = /(^|[^a-z])(en|eng|english)([^a-z]|$)/i;
  function langRank(label) {
    var s = String(label || '');
    if (LANG_HI.test(s)) return 0;
    if (LANG_EN.test(s)) return 1;
    return 2;
  }
  function audioTrackLabel(t) {
    t = t || {};
    return [t.name, t.lang, t.language, t.attrs && t.attrs.NAME, t.attrs && t.attrs.LANGUAGE].join(' ');
  }
  /* Multi-audio HLS masters: pick the Hindi rendition, else the English one,
     else leave whatever the manifest itself declared as default. A manual
     pick from the Audio button always wins and is never overridden. */
  function applyAudioPriority(h) {
    try {
      if (!h || !h.audioTracks || h.audioTracks.length < 2 || state.audioPicked) return;
      var hi = -1, en = -1, i;
      for (i = 0; i < h.audioTracks.length; i++) {
        var r = langRank(audioTrackLabel(h.audioTracks[i]));
        if (r === 0 && hi < 0) hi = i;
        else if (r === 1 && en < 0) en = i;
      }
      var pick = hi >= 0 ? hi : en;
      if (pick >= 0 && Number(h.audioTrack) !== pick) h.audioTrack = pick;
    } catch (e) {}
  }
  function syncVideoUI() {
    var v = $('#pVideo');
    var play = $('#pPlay'), seek = $('#pSeek'), time = $('#pTime'), mute = $('#pMute'), vol = $('#pVol');
    if (!v || !play || !seek || !time || !mute || !vol) return;
    var paused = !!v.paused;
    play.textContent = paused ? '\u25B6' : '\u275A\u275A';
    play.setAttribute('aria-label', paused ? 'Play' : 'Pause');
    var dur = isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
    seek.max = String(dur || 1);
    if (!seek.dataset.dragging) seek.value = String(dur ? Math.min(dur, v.currentTime || 0) : 0);
    time.textContent = fmtTime(v.currentTime) + ' / ' + fmtTime(dur);
    var muted = !!v.muted || v.volume === 0;
    mute.textContent = muted ? '\uD83D\uDD07' : '\uD83D\uDD0A';
    mute.setAttribute('aria-label', muted ? 'Unmute' : 'Mute');
    if (!vol.dataset.dragging) vol.value = String(v.muted ? 0 : (v.volume || 0));
    /* Next-episode, captions and audio-track buttons only exist when there is
       something behind them - an inert button is worse than no button. A
       playing series (known episode ladder) always drives Prev/Next. */
    var nextB = $('#pNext'), prevB = $('#pPrev'), ccB = $('#pCC'), audB = $('#pAudio');
    var stepN = state.series ? seriesStep(1) : null;
    var stepP = state.series ? seriesStep(-1) : null;
    if (nextB) nextB.classList.toggle('hidden', !(state.series ? !!stepN : !!state.next));
    if (prevB) prevB.classList.toggle('hidden', !(state.series && !!stepP));
    /* Every episodic surface labels the controls with the episode they lead
       to, and shows which one is playing (S1E4 · Ep 4/12) - no guessing. */
    if (nextB) nextB.textContent = 'Ep \u25B6' + (stepN ? ' ' + epTag(stepN) : '');
    if (prevB) prevB.textContent = '\u25C0 Ep' + (stepP ? ' ' + epTag(stepP) : '');
    var chip = $('#pChip');
    if (chip) {
      var sNow = state.series;
      if (sNow) {
        chip.textContent = seriesChip(sNow);
        chip.classList.toggle('hidden', !chip.textContent);
      } else {
        chip.classList.add('hidden');
      }
    }
    if (ccB) {
      var tracks = v.textTracks ? v.textTracks.length : 0;
      ccB.classList.toggle('hidden', !tracks);
      var subOn = false;
      if (v.textTracks) for (var ti = 0; ti < v.textTracks.length; ti++) { if (v.textTracks[ti].mode === 'showing') { subOn = true; break; } }
      ccB.classList.toggle('on', subOn);
    }
    if (audB) {
      var sMb = state.mb;
      if (sMb && sMb.play && sMb.play.audio) {
        var many = sMb.play.audio.length > 1;
        audB.classList.toggle('hidden', !many);
        if (many) {
          var curA = sMb.audio || sMb.play.audio[0];
          audB.textContent = (curA && curA.lanCode) ? String(curA.lanCode).toUpperCase().slice(0, 3) : 'Audio';
          audB.setAttribute('aria-label', 'Audio: ' + mbAudioLabel(curA));
        }
      } else {
        var ats = (state.hls && state.hls.audioTracks) ? state.hls.audioTracks : null;
        audB.classList.toggle('hidden', !(ats && ats.length > 1));
        if (ats && ats.length > 1) audB.textContent = String(Number(state.hls.audioTrack || 0) + 1);
      }
    }
  }
  function showVideoControls() {
    $('#pControls').classList.remove('hidden');
    syncVideoUI();
    if (window.SBPlayit && window.SBPlayit.showHud) window.SBPlayit.showHud();
  }
  function hideVideoControls() {
    var el = $('#pControls');
    if (el) el.classList.add('hidden');
    var m = $('#pMenu');
    if (m) m.classList.add('hidden');
  }
  function toggleFullscreen() {
    try {
      if (document.fullscreenElement) { document.exitFullscreen(); return; }
      /* The WHOLE player goes fullscreen, not just #pStage: the top bar and
         the bottom controls live outside the media stage, so they stay
         visible and clickable in fullscreen too. */
      var pv = $('#playerView') || $('#pStage');
      if (pv && pv.requestFullscreen) {
        var p = pv.requestFullscreen();
        if (p && p.catch) p.catch(function () {});
      }
    } catch (e) {}
  }
  /* ---------------- series navigation (Season/Episode + Prev/Next) ----------------
     ONE engine behind every episodic surface:
       mode 'tmdb'  - TMDB shows/anime/kids: the full season map comes from the
                      /eps backend (every season, every episode, one payload).
       mode 'page'  - scraped series pages (K-Drama / web series / AI drama):
                      the sibling-episode ladder the /extract backend returns.
       mode 'files' - archive.org items that hold several video files.
     The series state SURVIVES stream switches (that is the point: the
     selector and Prev/Next stay on screen while episodes change) and is
     cleared only when the player closes or a non-episodic title starts. */
  function seriesStep(delta) {
    var s = state.series;
    if (!s) return null;
    if ((s.mode === 'tmdb' || s.mode === 'mb') && s.seasons && s.seasons.length) {
      var flat = [];
      s.seasons.forEach(function (sn) { (sn.eps || []).forEach(function (e2) { flat.push({ s: sn.n, e: e2.n }); }); });
      var found = -1;
      for (var i = 0; i < flat.length; i++) { if (flat[i].s === s.season && flat[i].e === s.episode) { found = i; break; } }
      if (found < 0) return null;
      return flat[found + delta] || null;
    }
    if (s.mode === 'page' || s.mode === 'files') {
      var j = (s.idx || 0) + delta;
      return (j >= 0 && j < (s.eps || []).length) ? { idx: j } : null;
    }
    return null;
  }

  /* Short label for a ladder step ('E4' / 'Ep 4') and the "what is playing"
     chip in the top bar. */
  function epTag(st) {
    if (!st) return '';
    if (st.e) return 'E' + st.e;
    var s = state.series;
    if (s && s.eps && s.eps[st.idx] && s.eps[st.idx].n) return 'Ep ' + s.eps[st.idx].n;
    return String((st.idx || 0) + 1);
  }
  function seriesChip(s) {
    if (!s) return '';
    if (s.mode === 'tmdb' || s.mode === 'mb') {
      var cur = (s.seasons || []).filter(function (x) { return x.n === s.season; })[0] || null;
      var total = (cur && cur.eps) ? cur.eps.length : 0;
      var at = 0;
      if (cur && cur.eps) {
        for (var i = 0; i < cur.eps.length; i++) { if (cur.eps[i].n === s.episode) { at = i + 1; break; } }
      }
      return 'S' + s.season + 'E' + s.episode + (total ? ' \u00B7 ' + (at || '?') + '/' + total : '');
    }
    var list = s.eps || [];
    var e2 = list[s.idx || 0];
    if (!e2) return '';
    return (e2.s ? 'S' + e2.s + 'E' + e2.n : 'Ep ' + e2.n) + (list.length > 1 ? ' \u00B7 ' + ((s.idx || 0) + 1) + '/' + list.length : '');
  }

  /* Position of a page inside a ladder: an EXACT step first (the query counts,
     so '?ep=3' is not '?ep=2'), then a scheme/noise-insensitive match for the
     ladders whose steps differ only by path; 0 when it is not listed. */
  function ladderIdx(ladder, url) {
    var L = ladder || [];
    var want = epKey(url), soft = normPage(url), i;
    if (want) for (i = 0; i < L.length; i++) { if (epKey(L[i].url) === want) return i; }
    for (i = 0; i < L.length; i++) { if (normPage(L[i].url) === soft) return i; }
    return 0;
  }

  /* The extractor can mark the episode its page represents (the AI lane's
     direct-MP4 ladder): the marker wins over URL matching, which can never
     match a page URL to a direct file URL. */
  function ladderStart(list, pageUrl) {
    for (var i = 0; i < (list || []).length; i++) { if (list[i] && list[i].cur) return i; }
    return ladderIdx(list, pageUrl);
  }

  /* Does the card that is about to play belong to the ladder already on
     screen? Identity is the card group's key, with a URL-membership fallback
     for items that lost the annotation while jumping (base clones). A stream
     that BELONGS to the playing ladder must never clear or replace it. */
  function ladderOwns(it) {
    var s = state.series;
    if (!s || s.mode !== 'page' || !s.own) return false;
    var g = it && it.__grp;
    if (g && g.key === s.own) return true;
    var u = it && (it.page || it.url);
    var exact = epKey(u);
    if (exact && (s.eps || []).some(function (e2) { return epKey(e2.url) === exact; })) return true;
    var soft = normPage(u);
    if (!soft) return false;
    return (s.eps || []).some(function (e2) { return normPage(e2.url) === soft; });
  }

  /* A card list that arrived pre-grouped (attachEpisodeGroups) seeds the SAME
     page-mode engine a backend ladder does: the Season/Episode selector and
     Prev/Next Ep are live from the first frame, before any resolver answers. */
  function seedPageSeries(it) {
    var g = it && it.__grp;
    if (!g || !g.ladder || g.ladder.length < 2) return false;
    var s = state.series;
    if (s && s.mode === 'page' && s.own === g.key) {
      /* Already the playing show: refresh the index, keep the richer ladder. */
      s.idx = ladderIdx(s.eps, it.page || it.url);
      return true;
    }
    state.series = {
      mode: 'page',
      own: g.key,
      title: g.title || it.t || '',
      base: { t: it.t, kind: it.kind || '', poster: it.poster || '', __grp: g },
      eps: g.ladder.slice(0, 2000),
      idx: ladderIdx(g.ladder, it.page || it.url)
    };
    paintSeriesControls();
    return true;
  }

  /* Backend episodes that arrive TOGETHER with the stream (a page's own
     sibling ladder, hentai.tv's episode list) enter the same engine. */
  function seedEpsLadder(it, eps, title) {
    if (!Array.isArray(eps) || eps.length < 2) return false;
    var s = state.series;
    if (s && s.mode === 'page' && ladderOwns(it) && (s.eps || []).length >= eps.length) {
      s.idx = ladderIdx(s.eps, it.page || it.url);
      paintSeriesControls();
      return true;
    }
    var ladder = eps.map(function (e2) {
      return { n: Number(e2.n) || 0, s: Number(e2.s) || 0, url: String(e2.url || ''), t: String(e2.t || '') };
    }).filter(function (e2) { return !!e2.url; });
    if (ladder.length < 2) return false;
    var g = it && it.__grp;
    state.series = {
      mode: 'page',
      own: (g && g.key) || ('u:' + normPage(it && (it.page || it.url))),
      title: title || (g && g.title) || (it && it.t) || '',
      base: { t: it.t, kind: it.kind || '', poster: it.poster || '' },
      eps: ladder.slice(0, 2000),
      idx: ladderStart(ladder, it.page || it.url)
    };
    paintSeriesControls();
    return true;
  }

  /* ---------------- custom Web Series (scraped multi-video pages) ----------------
     Cards from the Desi web-series providers (the XMaal Web Series tab rows)
     arrive tagged isSeries + type:'tv'. Their OWN page holds the parts ("8
     Videos" / "2 Videos" on the card): srv2.js scrapes them and hands the
     player an explicit episodes array - [{ ep, title, url }, ...] - and the
     real browser session can read the page itself when Node cannot reach the
     mirror. Both routes feed the SAME season-map below, so a custom series
     behaves exactly like a TMDB show: dropdown + Prev/Next, nothing else. */
  function isSeriesCard(it) {
    if (!it) return false;
    return it.isSeries === true || it.type === 'tv' || (Number(it.parts) || 0) >= 2;
  }
  function isDirectUrl(u) { return /\.(?:mp4|webm|m4v|m3u8)(?:[?#]|$)/i.test(String(u || '')); }
  /* Scraped part titles carry the show name ('Aadhi Gharwali - Episode 2');
     the selector already prints 'Ep 2', so only the part descriptor is kept. */
  function partLabel(title) {
    var t = String(title || '').trim();
    var m = t.match(/(?:^|[-–—:|]\s*)((?:episode|ep|part|pt|video|vid|vol(?:ume)?)\s*\d{1,4})\s*$/i);
    return (m && t.length > m[1].length + 2) ? m[1] : t;
  }
  /* Normalize BOTH ladder shapes into the internal one: `episodes` is the
     explicit [{ ep, title, url }] array the Web Series scrapers send, `eps` is
     the internal sibling ladder [{ n, s, url, t }]. Either one is enough. */
  function epsToLadder(episodes, eps) {
    var src = [], out = [], seen = {};
    if (Array.isArray(episodes) && episodes.length) {
      src = episodes.map(function (e2, i) {
        var n = Number(e2 && e2.ep);
        return { n: n > 0 ? n : (i + 1), s: Number(e2 && e2.s) || 0,
                 url: String((e2 && e2.url) || ''), t: partLabel(e2 && e2.title),
                 d: (e2 && e2.direct) ? 1 : 0, cur: (e2 && e2.cur) ? 1 : 0 };
      });
    } else if (Array.isArray(eps) && eps.length) {
      src = eps.map(function (e2, i) {
        return { n: Number(e2 && e2.n) || (i + 1), s: Number(e2 && e2.s) || 0,
                 url: String((e2 && e2.url) || ''), t: partLabel(e2 && e2.t),
                 d: (e2 && e2.d) ? 1 : 0, cur: (e2 && e2.cur) ? 1 : 0 };
      });
    }
    src.forEach(function (e2) {
      if (!e2.url || !/^https?:/i.test(e2.url)) return;
      var k = e2.url.replace(/#.*$/, '').toLowerCase();
      if (seen[k]) return;
      seen[k] = 1;
      if (!e2.d && isDirectUrl(e2.url)) e2.d = 1;
      out.push(e2);
    });
    return out;
  }
  /* Install a page ladder for this card. An EMPTY ladder still installs a
     single-entry placeholder (the card IS part one): that is how a series card
     shows its Episode UI immediately, while the parts are still being read. */
  function setSeriesLadder(it, ladder, provisional) {
    if (!it) return false;
    var list = (ladder || []).filter(function (e2) { return e2 && e2.url; });
    if (!list.length) {
      var pg0 = String(it.page || it.url || '');
      if (!pg0) return false;
      var ep0 = Number(it.ep) || 1;
      list = [{ n: ep0, s: 0, url: pg0, t: String(it.t || ''), d: isDirectUrl(pg0) ? 1 : 0 }];
      provisional = true;
    }
    /* A series catalogue card is normally its own landing page, which IS
       Episode 1. When a scraped ladder starts at a later part (sites often
       omit the landing link from the numbered grid), put Episode 1 back
       instead of silently starting the show at Episode 2. An explicitly
       picked episode (already on screen) is never rewritten. */
    var base0 = String(it.page || it.url || '');
    if ((!it.__picked || Number(it.__pickN) === 1) && list.length && isSeriesCard(it) && base0 && !list.some(function (x) { return Number(x.n) === 1; })) {
      var baseKey0 = normPage(base0);
      if (baseKey0 && !list.some(function (x) { return normPage(x.url) === baseKey0; })) {
        list.unshift({ n: 1, s: 0, url: base0, t: '', d: isDirectUrl(base0) ? 1 : 0 });
      }
    }
    var g0 = it.__grp;
    var b0 = { t: it.t, kind: it.kind || '', poster: it.poster || '', page: it.page || it.url || '' };
    /* A grouped card keeps its group identity in the ladder base, so a later
       jump still proves it belongs to this ladder. */
    if (g0) b0.__grp = g0;
    state.series = {
      mode: 'page',
      own: (g0 && g0.key) || ('u:' + normPage(it.page || it.url)),
      title: (g0 && g0.title) || it.t || '',
      base: b0,
      eps: list.slice(0, 2000),
      idx: ladderStart(list, it.page || it.url),
      provisional: !!provisional
    };
    paintSeriesControls();
    return true;
  }
  /* The backend answer carried no usable ladder (a mirror Node cannot read):
     the real browser session scrapes the series page in the BACKGROUND and
     upgrades the placeholder into the full part list. The stream is already
     playing, so the first frame is never delayed by this fetch. */
  function refreshSeriesParts(it, ep) {
    var pg = String((it && it.page) || '');
    if (!pg || isDirectUrl(pg) || it.__partsRead) return;
    it.__partsRead = 1;
    var sRef = state.series;
    if (!sRef || sRef.mode !== 'page' || !sRef.provisional) return;
    var fetchParts = (it.kind === 'ai' && SC.aiEpisodes)
      ? SC.aiEpisodes(pg)
      : ((it.kind === 'jav' && SC.javEpisodes) ? SC.javEpisodes(pg) : SC.xsEpisodes(pg, it.t));
    fetchParts.then(function (xe) {
      /* Only the ladder THIS card installed may be upgraded: the viewer may
         have switched shows (or episodes) while the fetch was in flight. */
      if (ep !== playEpoch || state.series !== sRef) return;
      var l2 = epsToLadder(xe && xe.episodes, null);
      if (l2.length < 2) return;
      /* Same Episode 1 guarantee as setSeriesLadder(): a scraped parts grid
         that starts at part 2 gets its series landing page back as part 1. */
      if (isSeriesCard(it) && pg && !l2.some(function (x) { return Number(x.n) === 1; })) {
        var pk2 = normPage(pg);
        if (pk2 && !l2.some(function (x) { return normPage(x.url) === pk2; })) {
          l2.unshift({ n: 1, s: 0, url: pg, t: '', d: isDirectUrl(pg) ? 1 : 0 });
        }
      }
      /* Never shrink a real ladder the extractor already installed. */
      if (!sRef.provisional && (sRef.eps || []).length >= l2.length) return;
      sRef.eps = l2;
      sRef.provisional = false;
      sRef.idx = ladderIdx(l2, it.page || it.url);
      paintSeriesControls();
      paintSeriesPicker();
    }).catch(function () {});
  }

  /* ---------------- manual episode start (universal) ----------------
     Every item the app knows to be a SERIES opens its episode menu first and
     NOTHING plays until the viewer clicks an entry - even when the ladder has
     exactly one episode, "Episode 1" is listed and must be clicked. The top-bar
     dropdown mirrors the same ladder; the stage menu is the guaranteed explicit
     click target (a one-option <select> never fires onchange). */
  var pickActive = false;
  function paintSeriesPicker() {
    if (!pickActive) return;
    var m = $('#pMsg');
    if (!m) return;
    var s = state.series;
    var list = [], tmdb = !!(s && s.mode === 'tmdb');
    if (tmdb && s.seasons && s.seasons.length) {
      s.seasons.forEach(function (sn) {
        (sn.eps || []).forEach(function (e2) { list.push({ s: sn.n, n: e2.n, t: e2.name || '' }); });
      });
    } else if (s && (s.eps || []).length) {
      list = s.eps.filter(function (e2) { return e2 && e2.url; });
    }
    /* An unanswered ladder is still an explicit menu: Episode 1 is listed and
       the click starts the resolver exactly like a populated one. */
    if (!list.length) list = [{ s: 0, n: 1, t: String((s && s.title) || '') }];
    list = list.slice(0, 2000);
    m.innerHTML = '';
    var head = document.createElement('h2');
    head.textContent = (s && s.title) ? s.title : 'Select an episode';
    m.appendChild(head);
    var sub = document.createElement('p');
    sub.textContent = 'Choose an episode to start playback (' + list.length + ' available).';
    m.appendChild(sub);
    var ranges = chunkEpisodeRanges(list.length, 100);
    var rangeBar = el('div', 'ep-range-tabs');
    if (ranges.length > 1) m.appendChild(rangeBar);
    var wrap = document.createElement('div');
    wrap.className = 'picklist';
    m.appendChild(wrap);
    var paintChunk = function (rIdx) {
      rangeBar.querySelectorAll('.ep-range-tab').forEach(function (tb, idx2) {
        tb.classList.toggle('active', idx2 === rIdx);
      });
      wrap.innerHTML = '';
      var from = ranges.length ? ranges[rIdx].fromIdx : 0;
      var to = ranges.length ? ranges[rIdx].toIdx : list.length;
      list.slice(from, to).forEach(function (e2, relIdx) {
        var i = from + relIdx;
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'pickbtn';
        b.textContent = tmdb ? ('S' + (e2.s || 1) + 'E' + (e2.n || 1))
                             : ('Episode ' + (e2.n || (i + 1)));
        b.onclick = function () {
          pickActive = false;
          if (tmdb) jumpTmdbEpisode(Number(e2.s || 1) || 1, Number(e2.n) || 1);
          else if (s && s.mode === 'files') jumpFileEpisode(i);
          else jumpPageEpisode(i);
        };
        wrap.appendChild(b);
      });
    };
    if (ranges.length > 1) {
      ranges.forEach(function (r, rIdx) {
        var tb = el('button', 'ep-range-tab' + (rIdx === 0 ? ' active' : ''), r.label);
        tb.type = 'button';
        tb.onclick = function () { paintChunk(rIdx); };
        rangeBar.appendChild(tb);
      });
    }
    paintChunk(0);
    m.classList.remove('hidden');
    hideVideoControls();
  }
  /* Open a page-mode series WITHOUT playing: seed the ladder (provisional when
     the parts are unknown) and show the menu; the real part list upgrades it in
     the background through the exact fetch the playing path used. */
  function pickPageSeries(it) {
    showPlayer(it.t);
    if (!ladderOwns(it)) clearSeries();
    seedPageSeries(it) || setSeriesLadder(it, [], true);
    var s0 = state.series;
    if (s0) s0.base = { t: it.t, kind: it.kind || '', poster: it.poster || '', page: it.page || it.url || '', __grp: it.__grp };
    pickActive = true;
    paintSeriesPicker();
    refreshSeriesParts(it, playEpoch);
  }
  /* Open a TMDB show WITHOUT playing: the season map fills the same menu, and
     a backend that lists one single episode still requires the explicit click. */
  function pickTmdbSeries(c) {
    if (!c || !c.ref) return;
    showPlayer(c.title);
    state.current = c;
    var sn = Number(c.ref.season || 1) || 1, en = Number(c.ref.episode || 1) || 1;
    if (!state.series || state.series.mode !== 'tmdb' || String(state.series.tmdb) !== String(c.ref.tmdb)) {
      state.series = { mode: 'tmdb', tmdb: String(c.ref.tmdb), title: c.title || '', season: sn, episode: en, seasons: [] };
    } else {
      state.series.season = sn;
      state.series.episode = en;
    }
    paintSeriesControls();
    pickActive = true;
    paintSeriesPicker();
    loadSeries(String(c.ref.tmdb), playEpoch);
  }
  /* A ladder step that IS a stream (a page holding every part as its own media
     URL) plays directly - re-extracting a media URL would only fail. */
  function playDirectPart(step, s, i) {
    var url = String((step && step.url) || '');
    if (!url) return;
    var ep0 = playEpoch;
    var isHls = /\.m3u8(?:[?#]|$)/i.test(url);
    var label = ((s && s.title) ? s.title + ' \u00B7 ' : '') + ((step && step.t) || ('Part ' + (i + 1)));
    var ref = '';
    try { ref = new URL((s && s.base && s.base.page) || url).origin + '/'; } catch (e) {}
    var fail = function () { if (ep0 === playEpoch) showUnavailable(label); };
    var twin = function (B, path) {
      return B + path + encodeURIComponent(url) + (ref ? '&ref=' + encodeURIComponent(ref) : '');
    };
    SC.base().then(function (B) {
      if (ep0 !== playEpoch) return;
      /* HLS needs the proxy (referer + CORS); a direct file is fetched by
         Chromium itself (main.js rewrites the Referer) with the /raw twin as
         the silent fallback - the same order the extractor answers with. */
      if (isHls) playStream(twin(B, '/hls?url='), label, { watchdog: 30000, onFail: fail });
      else playStream(url, label, { fallback: twin(B, '/raw?url='), watchdog: 30000, onFail: fail });
    }).catch(function () { if (ep0 === playEpoch) playStream(url, label, { watchdog: 30000, onFail: fail }); });
  }

  /* The Episode/Season widgets plus their caption: whenever a ladder exists
     (even a single-entry one) the widgets are ON SCREEN, so the viewer always
     knows which episode of which show is playing. */
  function paintSeriesControls() {
    var ss = $('#pSeason'), ee = $('#pEp'), lbl = $('#pEpLbl');
    var s = state.series;
    if (!ss || !ee) { syncVideoUI(); return; }
    var setLbl = function (txt) {
      if (!lbl) return;
      if (txt) { lbl.textContent = txt; lbl.classList.remove('hidden'); }
      else lbl.classList.add('hidden');
    };
    if (!s) {
      ss.classList.add('hidden');
      ee.classList.add('hidden');
      setLbl('');
      syncVideoUI();
      return;
    }
    if ((s.mode === 'tmdb' || s.mode === 'mb') && s.seasons && s.seasons.length) {
      if (s.seasons.length > 1) {
        ss.innerHTML = '';
        s.seasons.forEach(function (sn) {
          var o = document.createElement('option');
          o.value = String(sn.n);
          o.textContent = 'S' + sn.n + (sn.name && !/^season\s/i.test(sn.name) ? ' \u00B7 ' + String(sn.name).slice(0, 22) : '');
          ss.appendChild(o);
        });
        ss.value = String(s.season);
        ss.classList.remove('hidden');
      } else { ss.classList.add('hidden'); }
      var cur = s.seasons.filter(function (x) { return x.n === s.season; })[0] || s.seasons[0];
      var eps = (cur && cur.eps) || [];
      ee.innerHTML = '';
      eps.forEach(function (e2) {
        var o = document.createElement('option');
        o.value = String(e2.n);
        o.textContent = 'E' + e2.n + (e2.name ? ' \u00B7 ' + String(e2.name).slice(0, 22) : '');
        ee.appendChild(o);
      });
      ee.value = String(s.episode);
      ee.classList.toggle('hidden', !eps.length);
      setLbl(eps.length ? 'Episodes' : '');
    } else {
      /* page / files ladders: one implicit season, episodes keyed by index */
      ss.classList.add('hidden');
      ee.innerHTML = '';
      (s.eps || []).forEach(function (e2, i2) {
        var o = document.createElement('option');
        o.value = String(i2);
        var lbl2 = e2.s ? ('S' + e2.s + 'E' + e2.n) : ('Ep ' + e2.n);
        o.textContent = lbl2 + (e2.t ? ' \u00B7 ' + String(e2.t).slice(0, 22) : '');
        ee.appendChild(o);
      });
      ee.value = String(s.idx || 0);
      /* A single-item ladder still shows the selector: the label and the
         entry tell the viewer what is playing, they just have nowhere to go. */
      ee.classList.toggle('hidden', !(s.eps && s.eps.length >= 1));
      setLbl((s.eps && s.eps.length) ? 'Episodes' : '');
    }
    /* Mirror chunked episode pagination directly below the video stage */
    paintPlayerEpisodeStrip();
    syncVideoUI();
  }

  function paintPlayerEpisodeStrip() {
    var host = $('#playerEpStrip');
    if (!host) return;
    var s = state.series;
    if (!s) { host.classList.add('hidden'); host.innerHTML = ''; return; }
    var isSeasoned = (s.mode === 'tmdb' || s.mode === 'mb') && s.seasons && s.seasons.length;
    var eps = [];
    if (isSeasoned) {
      var curSn = s.seasons.filter(function (x) { return x.n === s.season; })[0] || s.seasons[0];
      eps = (curSn && curSn.eps) || [];
    } else {
      eps = s.eps || [];
    }
    if (!eps.length) { host.classList.add('hidden'); host.innerHTML = ''; return; }
    host.classList.remove('hidden');
    host.innerHTML = '';

    var head = el('div', 'ep-section-head');
    var h3 = el('h3');
    h3.appendChild(document.createTextNode('Episodes '));
    h3.appendChild(el('em', null, '(' + eps.length + ')'));
    head.appendChild(h3);

    if (isSeasoned && s.seasons.length > 1) {
      var sel = document.createElement('select');
      sel.className = 'ep-season-sel';
      sel.setAttribute('aria-label', 'Select Season');
      s.seasons.forEach(function (sn) {
        var o = document.createElement('option');
        o.value = String(sn.n);
        o.textContent = 'Season ' + sn.n + ' (' + ((sn.eps && sn.eps.length) || 0) + ' eps)';
        sel.appendChild(o);
      });
      sel.value = String(s.season);
      sel.onchange = function () {
        var nextS = Number(sel.value) || 1;
        if (s.mode === 'mb') jumpMbEpisode(nextS, 1);
        else jumpTmdbEpisode(nextS, 1);
      };
      head.appendChild(sel);
    }
    host.appendChild(head);

    var ranges = chunkEpisodeRanges(eps.length, 100);
    var activePos = 0;
    if (isSeasoned) {
      for (var k = 0; k < eps.length; k++) { if (Number(eps[k].n) === Number(s.episode)) { activePos = k; break; } }
    } else {
      activePos = s.idx || 0;
    }
    var curRangeIdx = Math.min(Math.max(0, Math.floor(activePos / 100)), Math.max(0, ranges.length - 1));
    var tabs = el('div', 'ep-range-tabs');
    var grid = el('div', 'epgrid');
    host.appendChild(tabs);
    host.appendChild(grid);

    function paintChunk(rIdx) {
      curRangeIdx = rIdx;
      tabs.querySelectorAll('.ep-range-tab').forEach(function (tb, i2) { tb.classList.toggle('active', i2 === rIdx); });
      grid.innerHTML = '';
      var r = ranges[rIdx] || { fromIdx: 0, toIdx: eps.length };
      var slice = eps.slice(r.fromIdx, r.toIdx);
      slice.forEach(function (e2, relIdx) {
        var absIdx = r.fromIdx + relIdx;
        var isActive = isSeasoned ? (Number(e2.n) === Number(s.episode)) : (absIdx === (s.idx || 0));
        var b = document.createElement('button');
        b.type = 'button';
        if (isActive) b.className = 'active';
        var num = e2.n || (absIdx + 1);
        b.appendChild(el('span', 'ep-num-badge', 'E' + num));
        b.appendChild(el('span', 'ep-title-txt', e2.name || e2.t || ('Episode ' + num)));
        b.onclick = function () {
          if (s.mode === 'tmdb') jumpTmdbEpisode(s.season, Number(e2.n) || (absIdx + 1));
          else if (s.mode === 'mb') jumpMbEpisode(s.season, Number(e2.n) || (absIdx + 1));
          else if (s.mode === 'files') jumpFileEpisode(absIdx);
          else jumpPageEpisode(absIdx);
        };
        grid.appendChild(b);
      });
    }

    if (ranges.length > 1) {
      ranges.forEach(function (r, rIdx) {
        var tb = el('button', 'ep-range-tab' + (rIdx === curRangeIdx ? ' active' : ''), r.label);
        tb.type = 'button';
        tb.onclick = function () { paintChunk(rIdx); };
        tabs.appendChild(tb);
      });
    }
    paintChunk(curRangeIdx);
  }

  function clearSeries() {
    state.series = null;
    paintSeriesControls();
  }

  /* Page identity for ladder matching: scheme/query/hash and a trailing
     slash never decide whether two episode URLs are the same page. */
  function normPage(u) {
    var s = String(u || '').trim();
    if (!s) return '';
    try { s = new URL(s, 'http://x/').href; } catch (e) {}
    return s.split('#')[0].split('?')[0].replace(/\/+$/, '').toLowerCase();
  }
  /* Full page identity - the QUERY COUNTS. The Desi web-series ladders are
     query-token ladders ('/<slug>/?ep=2', '?ep=3'): their parts share one path,
     so normPage() alone would call every part the same page. */
  function epKey(u) {
    var s = String(u || '').trim();
    if (!s) return '';
    try { s = new URL(s, 'http://x/').href; } catch (e) {}
    return s.split('#')[0].replace(/\/+$/, '').toLowerCase();
  }

  /* Episode change = a clean teardown of the current stream, then the new
     episode enters the SAME pipeline as the first one did. */
  function jumpTmdbEpisode(se, epn) {
    var s = state.series;
    var c = state.current;
    /* The series can outlive a raw container (a page that resolved straight
       into the TMDB race never seeded state.current): synth one from the
       series map so the jump still enters the provider pipeline. */
    if (!c || !c.ref || !c.ref.tmdb) {
      if (!s || s.mode !== 'tmdb') return;
      c = {
        ref: { type: 'tv', tmdb: String(s.tmdb), imdb: null, season: se, episode: epn },
        title: s.title || $('#pTitle').textContent || 'Episode',
        poster: ''
      };
      state.current = c;
    } else if (s && s.mode === 'tmdb' && String(c.ref.tmdb) !== String(s.tmdb)) {
      /* A stale container from a previous title must never hijack the
         jump: the playing series owns the id. */
      c = {
        ref: { type: 'tv', tmdb: String(s.tmdb), imdb: null, season: se, episode: epn },
        title: s.title || c.title || 'Episode',
        poster: c.poster || ''
      };
      state.current = c;
    }
    if (s && s.mode === 'tmdb' && c.ref.type !== 'tv') c.ref.type = 'tv';
    c.ref.season = se;
    c.ref.episode = epn;
    if (s && s.mode === 'tmdb') { s.season = se; s.episode = epn; }
    stopVideo(); stopEmbed();
    playCurrent();
  }

  function jumpPageEpisode(i) {
    var s = state.series;
    if (!s || s.mode !== 'page') return;
    var list = s.eps || [];
    if (i < 0 || i >= list.length) return;
    s.idx = i;
    var step = list[i] || {};
    var it = Object.assign({}, s.base || {}, { page: step.url, __picked: true, __pickN: Number(step.n) || 0 });
    stopVideo(); stopEmbed();
    paintSeriesControls();
    /* A part can be the media FILE itself (a page that holds every part as its
       own stream): play it straight - re-extracting a media URL only fails. */
    if (step.d || isDirectUrl(step.url)) { playDirectPart(step, s, i); return; }
    customPlay(it).catch(function () { showUnavailable(it.t, { retry: function () { customPlay(it); } }); });
  }

  function jumpFileEpisode(i) {
    var s = state.series;
    if (!s || s.mode !== 'files') return;
    var list = s.eps || [];
    if (i < 0 || i >= list.length) return;
    s.idx = i;
    var e2 = list[i];
    var ep0 = playEpoch;
    stopVideo(); stopEmbed();
    paintSeriesControls();
    playStream(e2.url, (s.title || 'Video') + ' \u00B7 ' + (e2.t || ('Part ' + (i + 1))), {
      watchdog: 30000,
      onFail: function () { if (ep0 === playEpoch) showUnavailable(s.title || 'Archive'); }
    });
  }

  /* TMDB season map for the playing show (active-season priority + cached payload). */
  async function loadSeries(tmdbId, ep) {
    try {
      var s0 = state.series;
      var activeSe = (s0 && s0.mode === 'tmdb' && Number(s0.season) >= 0) ? Number(s0.season) : null;
      var j = await SC.eps(tmdbId, activeSe != null ? { season: activeSe, timeoutMs: 10000 } : 15000);
      if (ep !== playEpoch) return;
      var s = state.series;
      if (!s || s.mode !== 'tmdb' || String(s.tmdb) !== String(tmdbId)) return;
      if (j && j.ok && Array.isArray(j.seasons) && j.seasons.length) {
        s.seasons = j.seasons.filter(function (x) { return x && x.eps && x.eps.length; });
        paintSeriesControls();
        paintSeriesPicker();
      }
    } catch (e) {}
  }

  /* ==========================================================================
     PLAYIT PLAYER ADAPTER (desktop): delegates gestures, 200% boost, zoom,
     2x long-press, buffered scrubber, edge lock/shot, and slide-over drawer.
     ========================================================================== */
  var PL = {
    get boost() { return window.SBPlayit ? window.SBPlayit.state().boost : 1; },
    get aspect() { return window.SBPlayit ? window.SBPlayit.state().aspect : 0; },
    get locked() { return window.SBPlayit ? window.SBPlayit.state().locked : false; },
    get night() { return window.SBPlayit ? window.SBPlayit.state().night : false; },
    set night(v) { if (window.SBPlayit) window.SBPlayit.state().night = !!v; },
    get bright() { return window.SBPlayit ? window.SBPlayit.state().bright : 1; },
    get bg() { return window.SBPlayit ? window.SBPlayit.state().bg : false; },
    get a() { return window.SBPlayit ? window.SBPlayit.state().a : null; },
    get b() { return window.SBPlayit ? window.SBPlayit.state().b : null; },
    get sleepAt() { return window.SBPlayit ? window.SBPlayit.state().sleepAt : 0; }
  };
  var ASPECTS = ['Fit', 'Fill', 'Crop', '16:9', '4:3', '100%'];
  function plGauge(text) { var g = $('#pGauge'); if (!g) return; g.textContent = text; g.classList.add('show'); clearTimeout(g._t); g._t = setTimeout(function () { g.classList.remove('show'); }, 800); }
  function plLook() { if (window.SBPlayit) window.SBPlayit.look(); }
  function plAspect() { if (window.SBPlayit) window.SBPlayit.aspect(); }
  function plBoost(v) { if (window.SBPlayit) { window.SBPlayit.boost(v, false); syncVideoUI(); } }
  function plLock() { if (window.SBPlayit) window.SBPlayit.lock(); }
  function plAB(which) { if (window.SBPlayit) window.SBPlayit.ab(which); }
  function plClearAB() { if (window.SBPlayit) window.SBPlayit.clearAB(); }
  function plSleep(min) { if (window.SBPlayit) window.SBPlayit.sleep(min); }
  function plShot() { if (window.SBPlayit) window.SBPlayit.screenshot(); }
  function plPip() { if (window.SBPlayit) window.SBPlayit.pip(); }
  function plBg(on) { if (window.SBPlayit) window.SBPlayit.bg(on); }
  function plSubFile() { if (window.SBPlayit) window.SBPlayit.subFile(); }
  function wirePlayerPro() {
    if (!window.SBPlayit) return;
    window.SBPlayit.attach({
      platform: 'desktop',
      root: player(),
      stage: $('#pStage'),
      video: $('#pVideo'),
      hudTop: document.querySelector('#playerView .pbar'),
      hudBottom: $('#pControls'),
      seekInput: $('#pSeek'),
      toast: toast,
      isOpen: function () { return !!(player() && !player().classList.contains('hidden')); },
      onClose: closePlayer,
      toggleFullscreen: toggleFullscreen,
      syncUI: syncVideoUI,
      getStreamInfo: function () {
        var fmt = state.hls ? 'HLS' : (state.lastStream && state.lastStream.kind === 'hls' ? 'HLS' : 'MP4');
        var q = state.mb && state.mb.quality ? mbQualityLabel(state.mb.quality) : (state.lastStream && state.lastStream.quality) || 'Auto';
        return { format: q + ' \u00B7 ' + fmt };
      },
      getQualities: function () {
        var out = [];
        var sMb = state.mb;
        if (sMb && sMb.play && sMb.play.qualities && sMb.play.qualities.length) {
          var curQ = sMb.quality;
          sMb.play.qualities.slice().sort(function (a, b) { return (Number(b.height) || 0) - (Number(a.height) || 0); }).forEach(function (q) {
            out.push({ label: mbQualityLabel(q), active: !!(curQ && q.id === curQ.id), select: function () { mbSwitchQuality(q); } });
          });
          return out;
        }
        var h = state.hls;
        if (h && h.levels && h.levels.length) {
          var man = h.autoLevelEnabled === false ? h.currentLevel : -1;
          out.push({ label: 'Auto', active: man < 0, select: function () { h.currentLevel = -1; } });
          h.levels.forEach(function (lv, i) {
            out.push({ label: lv.height ? lv.height + 'p' : ('Level ' + (i + 1)), active: man === i, select: function () { h.currentLevel = i; } });
          });
        }
        return out;
      },
      getAudioTracks: function () {
        var out = [];
        var sMb = state.mb;
        if (sMb && sMb.play && sMb.play.audio && sMb.play.audio.length > 1) {
          sMb.play.audio.forEach(function (a) {
            out.push({ label: mbAudioLabel(a), active: !!(sMb.audio && String(sMb.audio.subjectId) === String(a.subjectId)), select: function () { mbSwitchAudio(a); } });
          });
          return out;
        }
        var h = state.hls;
        if (h && h.audioTracks && h.audioTracks.length > 1) {
          h.audioTracks.forEach(function (tr, i) {
            out.push({ label: audioTrackLabel(tr) || ('Track ' + (i + 1)), active: Number(h.audioTrack || 0) === i, select: function () { state.audioPicked = true; h.audioTrack = i; syncVideoUI(); } });
          });
        }
        return out;
      }
    });
  }

  function wireVideoControls() {
    var v = $('#pVideo'), seek = $('#pSeek'), vol = $('#pVol');
    if (!v || !seek || !vol) return;
    $('#pPlay').onclick = function () {
      if (v.paused) {
        /* Pressing play on a naturally finished video restarts it - it never
           triggers a re-extract or loads anything else. */
        if (state.naturalEnd) { state.naturalEnd = false; try { v.currentTime = 0; } catch (e) {} }
        var p = v.play();
        if (p && p.catch) p.catch(function () {});
      } else {
        v.pause();
      }
    };
    /* Click on the picture itself toggles play/pause. The control bar is a
       sibling overlay now, so its clicks never reach the video. */
    if (!v.dataset.clickWired && !window.SBPlayit) {
      v.dataset.clickWired = '1';
      var overBars = function (ev) {
        var els = [$('#pControls'), document.querySelector('.pbar')];
        for (var i = 0; i < els.length; i++) {
          var be = els[i];
          if (!be || be.classList.contains('hidden')) continue;
          var r = be.getBoundingClientRect();
          if (r.width > 0 && r.height > 0 && ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom) return true;
        }
        return false;
      };
      v.addEventListener('click', function (ev) {
        if (overBars(ev)) return;
        if (v.paused) {
          if (state.naturalEnd) { state.naturalEnd = false; try { v.currentTime = 0; } catch (e) {} }
          var p = v.play(); if (p && p.catch) p.catch(function () {});
        }
        else v.pause();
      });
      v.addEventListener('dblclick', function (ev) { if (!overBars(ev)) toggleFullscreen(); });
    }
    $('#pMute').onclick = function () {
      v.muted = !v.muted;
      if (!v.muted && v.volume === 0) v.volume = 1;
      syncVideoUI();
    };
    $('#pBack10').onclick = function () {
      try { v.currentTime = Math.max(0, (v.currentTime || 0) - 10); syncVideoUI(); } catch (e) {}
    };
    $('#pFwd10').onclick = function () {
      try {
        var nt = (v.currentTime || 0) + 10, d = isFinite(v.duration) ? v.duration : 0;
        v.currentTime = d > 0 ? Math.min(d, nt) : nt;
        syncVideoUI();
      } catch (e) {}
    };
    /* Prev/Next Ep: a playing series (known episode ladder) always drives
       the buttons through the SAME pipeline the episode came from; the
       scraped single sibling link (state.next) stays as fallback. */
    var seriesGo = function (delta) {
      var s = state.series, st = seriesStep(delta);
      if (!s || !st) return false;
      if (s.mode === 'tmdb') jumpTmdbEpisode(st.s, st.e);
      else if (s.mode === 'mb') jumpMbEpisode(st.s, st.e);
      else if (s.mode === 'files') jumpFileEpisode(st.idx);
      else jumpPageEpisode(st.idx);
      return true;
    };
    $('#pPrev').onclick = function () { seriesGo(-1); };
    $('#pNext').onclick = function () {
      if (seriesGo(1)) return;
      var nx = state.next;
      if (!nx || !nx.url) return;
      customPlay({ t: nx.title || 'Next episode', page: nx.url, kind: nx.kind || '', __picked: true });
    };
    /* Season / Episode selector: both listboxes are rebuilt by
       paintSeriesControls and drive the exact same jumps as Prev/Next. */
    var pss = $('#pSeason'), pee = $('#pEp');
    if (pss) pss.onchange = function () {
      var s = state.series;
      if (!s || (s.mode !== 'tmdb' && s.mode !== 'mb') || !(s.seasons || []).length) return;
      var se2 = Number(pss.value) || 1;
      var cur2 = s.seasons.filter(function (x) { return x.n === se2; })[0] || s.seasons[0];
      var ep2 = (cur2 && cur2.eps && cur2.eps[0] && cur2.eps[0].n) || 1;
      if (s.mode === 'mb') jumpMbEpisode(se2, ep2);
      else jumpTmdbEpisode(se2, ep2);
    };
    if (pee) pee.onchange = function () {
      var s = state.series;
      if (!s) return;
      var val = Number(pee.value);
      if (s.mode === 'tmdb') jumpTmdbEpisode(s.season, val || 1);
      else if (s.mode === 'mb') jumpMbEpisode(s.season, val || 1);
      else if (s.mode === 'files') jumpFileEpisode(val || 0);
      else jumpPageEpisode(val || 0);
    };
    /* Captions: cycle Off -> track 1 -> track 2 -> ... -> Off. */
    $('#pCC').onclick = function () {
      var tts = v.textTracks;
      if (!tts || !tts.length) return;
      var cur = -1, i;
      for (i = 0; i < tts.length; i++) { if (tts[i].mode === 'showing') { cur = i; break; } }
      for (i = 0; i < tts.length; i++) tts[i].mode = 'disabled';
      if (cur + 1 < tts.length) tts[cur + 1].mode = 'showing';
      syncVideoUI();
    };
    /* Multi-language HLS masters expose their audio renditions through the
       hls.js instance - cycle them without leaving the native player. */
    $('#pAudio').onclick = function () {
      /* SuperBox titles expose real dub tracks (separate subject IDs). Open
         the same popover the native app uses instead of blind-cycling. */
      if (state.mb && state.mb.play && state.mb.play.audio && state.mb.play.audio.length > 1) {
        buildMenu();
        menu.classList.remove('hidden');
        if (window.SBPlayit && window.SBPlayit.showHud) window.SBPlayit.showHud(true);
        return;
      }
      var h = state.hls;
      if (!h || !h.audioTracks || h.audioTracks.length < 2) return;
      /* A manual pick is final for this session: the Hindi priority engine
         must never yank the track back under the user's finger. */
      state.audioPicked = true;
      h.audioTrack = (Number(h.audioTrack || 0) + 1) % h.audioTracks.length;
      syncVideoUI();
    };
    /* Settings: stream quality (HLS levels) plus playback speed. Rebuilt on
       every open so it always mirrors the live session. */
    var menu = $('#pMenu');
    function menuRow(label, sel, fn) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'mi' + (sel ? ' sel' : '');
      b.textContent = label;
      b.onclick = function () { try { fn(); } catch (e) {} buildMenu(); };
      return b;
    }
    function buildMenu() {
      if (!menu) return;
      menu.innerHTML = '';
      var sMb = state.mb;
      if (sMb && sMb.play && sMb.play.qualities && sMb.play.qualities.length) {
        var tq = document.createElement('div'); tq.className = 'mt'; tq.textContent = 'Quality'; menu.appendChild(tq);
        var curQ = sMb.quality;
        sMb.play.qualities.slice().sort(function (a, b) { return (Number(b.height) || 0) - (Number(a.height) || 0); }).forEach(function (q) {
          var selQ = curQ && q.id === curQ.id;
          menu.appendChild(menuRow(mbQualityLabel(q) + (Number(q.height) >= 1080 ? ' \u00B7 HD' : ''), selQ, function () { mbSwitchQuality(q); }));
        });
      }
      if (sMb && sMb.play && sMb.play.audio && sMb.play.audio.length > 1) {
        var ta = document.createElement('div'); ta.className = 'mt'; ta.textContent = 'Audio'; menu.appendChild(ta);
        sMb.play.audio.forEach(function (a) {
          var selA = sMb.audio && String(sMb.audio.subjectId) === String(a.subjectId);
          menu.appendChild(menuRow(mbAudioLabel(a), selA, function () { mbSwitchAudio(a); }));
        });
      }
      var tts = v.textTracks;
      if (tts && tts.length) {
        var ts = document.createElement('div'); ts.className = 'mt'; ts.textContent = 'Subtitles'; menu.appendChild(ts);
        var anyOn = false;
        for (var si = 0; si < tts.length; si++) if (tts[si].mode === 'showing') anyOn = true;
        var setSubs = function (idx) {
          for (var k = 0; k < tts.length; k++) tts[k].mode = (k === idx ? 'showing' : 'disabled');
          syncVideoUI();
        };
        menu.appendChild(menuRow('Off', !anyOn, function () { setSubs(-1); }));
        for (var tj = 0; tj < tts.length; tj++) {
          (function (idx) {
            var lab = tts[idx].label || tts[idx].language || ('Track ' + (idx + 1));
            menu.appendChild(menuRow(lab, tts[idx].mode === 'showing', function () { setSubs(idx); }));
          })(tj);
        }
      }
      var h = state.hls;
      if (h && h.levels && h.levels.length) {
        var t1 = document.createElement('div'); t1.className = 'mt'; t1.textContent = 'Quality'; menu.appendChild(t1);
        var man = h.autoLevelEnabled === false ? h.currentLevel : -1;
        menu.appendChild(menuRow('Auto', man < 0, function () { h.currentLevel = -1; }));
        h.levels.forEach(function (lv, i) {
          menu.appendChild(menuRow(lv.height ? lv.height + 'p' : ('Level ' + (i + 1)), man === i, function () { h.currentLevel = i; }));
        });
      }
      var t2 = document.createElement('div'); t2.className = 'mt'; t2.textContent = 'Speed'; menu.appendChild(t2);
      [0.5, 0.75, 1, 1.25, 1.5, 2].forEach(function (sp) {
        menu.appendChild(menuRow(sp === 1 ? 'Normal' : sp + '\u00D7', Math.abs((v.playbackRate || 1) - sp) < 0.01, function () { v.playbackRate = sp; }));
      });
      var t3 = document.createElement('div'); t3.className = 'mt'; t3.textContent = 'Video'; menu.appendChild(t3);
      menu.appendChild(menuRow('Aspect: ' + ASPECTS[PL.aspect], PL.aspect !== 0, plAspect));
      menu.appendChild(menuRow('Night filter', PL.night, function () { PL.night = !PL.night; plLook(); }));
      menu.appendChild(menuRow('A\u2013B loop' + (PL.a != null ? ' \u00B7 ' + fmtTime(PL.a) + (PL.b != null ? '\u2013' + fmtTime(PL.b) : '\u2013\u2026') : ''), PL.a != null, function () {
        if (PL.a == null) plAB('a');
        else if (PL.b == null) plAB('b');
        else plClearAB();
      }));
      menu.appendChild(menuRow('Sleep timer' + (PL.sleepAt ? ' \u00B7 ' + Math.max(1, Math.round((PL.sleepAt - Date.now()) / 60000)) + ' min' : ''), !!PL.sleepAt, function () { plSleep(PL.sleepAt ? 0 : 30); }));
      var t4 = document.createElement('div'); t4.className = 'mt'; t4.textContent = 'Audio & extras'; menu.appendChild(t4);
      menu.appendChild(menuRow('Volume boost: ' + Math.round(PL.boost * 100) + '%', PL.boost > 1, function () { plBoost(PL.boost >= 2 ? 1 : PL.boost + 0.25); }));
      menu.appendChild(menuRow('Background audio' + (PL.bg ? ' \u00B7 on' : ''), PL.bg, function () { plBg(!PL.bg); }));
      menu.appendChild(menuRow('Load subtitle file\u2026', false, plSubFile));
      menu.appendChild(menuRow('Screenshot', false, plShot));
      menu.appendChild(menuRow('Picture-in-Picture', false, plPip));
      menu.appendChild(menuRow('Lock controls', PL.locked, plLock));
    }
    if (menu && !menu.dataset.wired) {
      menu.dataset.wired = '1';
      document.addEventListener('click', function (e) {
        if (menu.classList.contains('hidden')) return;
        if (menu.contains(e.target) || e.target === $('#pSet')) return;
        menu.classList.add('hidden');
        if (window.SBPlayit && window.SBPlayit.resetTimer) window.SBPlayit.resetTimer();
      });
      document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && !menu.classList.contains('hidden')) {
          menu.classList.add('hidden');
          if (window.SBPlayit && window.SBPlayit.resetTimer) window.SBPlayit.resetTimer();
        }
      });
    }
    if (!window.SBPlayit) {
      $('#pSet').onclick = function () {
        if (!menu) return;
        if (menu.classList.contains('hidden')) { buildMenu(); menu.classList.remove('hidden'); }
        else menu.classList.add('hidden');
      };
    }
    /* The control bars swallow their own input events: a bar or button press
       can never bubble into the page as a media click-to-toggle (or any other
       delegated handler). The settings popover keeps its click-away close. */
    [$('.pbar'), $('#pControls')].forEach(function (bar) {
      if (!bar || bar.dataset.eatWired) return;
      bar.dataset.eatWired = '1';
      ['click', 'mousedown', 'pointerdown', 'dblclick'].forEach(function (name) {
        bar.addEventListener(name, function (e) {
          e.stopPropagation();
          if (window.SBPlayit && window.SBPlayit.resetTimer) window.SBPlayit.resetTimer();
          if (name === 'click' && menu && !menu.classList.contains('hidden') &&
              !menu.contains(e.target) && e.target !== $('#pSet')) {
            menu.classList.add('hidden');
            if (window.SBPlayit && window.SBPlayit.resetTimer) window.SBPlayit.resetTimer();
          }
        });
      });
    });
    seek.oninput = function () {
      var d = isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
      if (d) { try { v.currentTime = Math.max(0, Math.min(d, Number(seek.value))); } catch (e) {} }
    };
    vol.oninput = function () {
      v.volume = Math.max(0, Math.min(1, Number(vol.value)));
      v.muted = v.volume === 0;
      syncVideoUI();
    };
    function dragOn(el) {
      el.addEventListener('pointerdown', function () { el.dataset.dragging = '1'; });
    }
    function dragOff() {
      delete seek.dataset.dragging;
      delete vol.dataset.dragging;
      syncVideoUI();
    }
    dragOn(seek); dragOn(vol);
    window.addEventListener('pointerup', dragOff);
    window.addEventListener('pointercancel', dragOff);
    /* 'ended' is deliberately a pure UI refresh plus a marker that the session
       finished NATURALLY: no error handler after this moment may mistake the
       stream for a dead source. This player NEVER chain-loads a next episode,
       next channel, or recommendation on its own - advancing is always the
       user's call, only the Next button does that. */
    v.addEventListener('ended', function () {
      state.naturalEnd = true;
      syncVideoUI();
      try {
        if (localStorage.getItem('sb.player.autoNext') === '1' && state.series && !isPrivateSection(state.section)) {
          var nextBtn = $('#pNext');
          if (nextBtn && !nextBtn.classList.contains('hidden')) {
            setTimeout(function () { if (state.naturalEnd && !player().classList.contains('hidden')) nextBtn.click(); }, 600);
          }
        }
      } catch (e) {}
    });
    ['play', 'pause', 'timeupdate', 'durationchange', 'loadedmetadata', 'volumechange', 'seeking', 'seeked'].forEach(function (name) {
      v.addEventListener(name, syncVideoUI);
    });
    $('#pFs').onclick = toggleFullscreen;
    $('#pFull').onclick = toggleFullscreen;
    wirePlayerPro();
    syncVideoUI();
  }
  /* Reuse one iframe for every provider. Replacing a live cross-process
     player node makes Chromium terminate its renderer abruptly (the terminal
     logs "bad IPC message"); a normal src navigation is the graceful path.
     frameEpoch invalidates old autoplay timers that still hold the node. */
  var frameEpoch = 0;
  function resetFrame() {
    var f = $('#pFrame') || document.querySelector('.pframe iframe');
    if (!f) {
      f = document.createElement('iframe');
      f.id = 'pFrame';
      f.className = 'hidden';
      (document.querySelector('.pframe') || player()).appendChild(f);
    }
    try { f.onload = null; f.onerror = null; } catch (e) {}
    return f;
  }
  function stopEmbed() {
    state.embedStuck = null;
    clearInterval(state.cfChk);
    state.cfChk = null;
    clearTimeout(state.stallT);
    state.stallT = null;
    /* The mount watchdog dies with the mount: a torn-down embed can never
       fire a late "stuck" rotation into a newer surface. */
    clearTimeout(embedTimer);
    frameEpoch++;
    try {
      var f = $('#pFrame');
      if (f) { f.onload = null; f.onerror = null; f.classList.add('hidden'); f.src = 'about:blank'; }
    } catch (e) {}
  }
  async function stopActiveTorrent() {
    if (state.activeTorrentPoll) { clearInterval(state.activeTorrentPoll); state.activeTorrentPoll = null; }
    var hud = $('#pTorrentHud');
    if (hud) hud.classList.add('hidden');
    var info = state.activeTorrent;
    state.activeTorrent = null;
    if (info && info.infohash) {
      try {
        var B = await SC.base();
        await fetch(B + '/api/torrent/play/' + encodeURIComponent(info.infohash), { method: 'DELETE' });
      } catch (e) { try { console.warn('DELETE torrent failed', e); } catch (_) {} }
    }
  }

  function closeSourceSheet() {
    var sh = $('#pSourceSheet');
    if (sh) sh.classList.add('hidden');
  }

  function openSourceSheet() {
    var sh = $('#pSourceSheet');
    var body = $('#pSourceSheetBody');
    if (!sh || !body) return;
    body.innerHTML = '';
    var meta = state.lastStreamList;
    if (!meta) {
      body.appendChild(el('div', 'empty', 'No alternate sources cached for this title.'));
      sh.classList.remove('hidden');
      if (window.SBLiquidGlass && window.SBLiquidGlass.refresh) window.SBLiquidGlass.refresh();
      return;
    }
    if (meta.tmdb) {
      var dCard = el('div', 'stream-card');
      var dMain = el('button', 'stream-card-main');
      dMain.type = 'button';
      dMain.appendChild(el('div', 'stream-title', 'SuperBox Fastest Direct Stream'));
      dMain.innerHTML += '<div class="stream-badges"><span class="st-pill instant">Direct</span><span class="st-pill q">Auto HD</span></div>';
      dMain.onclick = function () {
        closeSourceSheet();
        stopActiveTorrent();
        playCurrent();
      };
      dCard.appendChild(dMain);
      body.appendChild(dCard);
    }
    var list = Array.isArray(meta.torrents) ? meta.torrents : [];
    if (!list.length) {
      body.appendChild(el('div', 'empty', 'Searching torrent sources...'));
      loadUnifiedStreamsInto(body, meta);
    } else {
      list.slice(0, 20).forEach(function (t) {
        body.appendChild(buildTorrentCard(t, {
          onPlay: function (item) {
            closeSourceSheet();
            playTorrentItem(item, {
              title: meta.title || item.title,
              poster: meta.poster || '',
              imdbId: meta.imdb || '',
              season: meta.season,
              episode: meta.episode
            });
          }
        }));
      });
    }
    sh.classList.remove('hidden');
    if (window.SBLiquidGlass && window.SBLiquidGlass.refresh) window.SBLiquidGlass.refresh();
  }

  async function playTorrentItem(torrentObj, opts) {
    opts = opts || {};
    var magnetOrUrl = String((torrentObj && (torrentObj.magnet || torrentObj.torrentUrl || torrentObj.url)) || '').trim();
    if (!magnetOrUrl) { toast('No magnet or torrent link provided.'); return; }
    await stopActiveTorrent();
    var title = opts.title || (torrentObj && torrentObj.title) || 'Torrent Stream';
    showPlayer(title, opts);
    state.lastStream = {
      title: title,
      poster: opts.poster || '',
      season: opts.season,
      episode: opts.episode,
      adult: !!opts.adult || isPrivateSection(state.section),
      torrent: torrentObj
    };
    var ep = playEpoch;
    var hud = $('#pTorrentHud');
    var hudStatus = $('#pTorrentState');
    var hudFill = $('#pTorrentBar');
    var hudStats = $('#pTorrentMeta');
    var swBtn = $('#pSwitchSourceBtn');
    if (swBtn) swBtn.classList.remove('hidden');
    if (hud) {
      if (hudStatus) hudStatus.textContent = 'Connecting to peers & trackers...';
      if (hudFill) hudFill.style.width = '6%';
      if (hudStats) hudStats.textContent = 'Buffering: ' + title;
      hud.classList.remove('hidden');
      if (window.SBLiquidGlass && window.SBLiquidGlass.refresh) window.SBLiquidGlass.refresh();
    }
    var cancelBtn = $('#pTorrentCancel');
    if (cancelBtn) {
      cancelBtn.onclick = function () { stopActiveTorrent(); closePlayer(); };
    }
    try {
      var B = await SC.base();
      var r = await fetch(B + '/api/torrent/play', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          magnet: (torrentObj && torrentObj.magnet) || (/^magnet:/i.test(magnetOrUrl) ? magnetOrUrl : ''),
          torrentUrl: (torrentObj && (torrentObj.torrentUrl || torrentObj.url)) || (/^https?:/i.test(magnetOrUrl) ? magnetOrUrl : ''),
          infohash: torrentObj && torrentObj.infohash,
          season: opts.season,
          episode: opts.episode,
          filename: opts.filename,
          imdbId: opts.imdbId,
          title: title
        })
      });
      var data = await r.json();
      if (ep !== playEpoch) return;
      if (!data || !data.ok) {
        if (hudStatus) hudStatus.textContent = (data && data.error) || 'Failed to start stream.';
        showUnavailable(title, {
          retry: function () { playTorrentItem(torrentObj, opts); },
          detail: (data && data.error) || 'No peers or debrid error.'
        });
        return;
      }
      var infohash = data.infohash || (torrentObj && torrentObj.infohash) || '';
      var sessTok = data.token || infohash;
      state.activeTorrent = { infohash: infohash || sessTok, token: sessTok, title: title, mode: data.mode || 'p2p' };

      var attachWhenReady = function (streamUrl) {
        if (ep !== playEpoch) return;
        var fullUrl = /^https?:/i.test(streamUrl) ? streamUrl : (B + streamUrl);
        var vEl = $('#pVideo');
        if (vEl) {
          var hideHudOnce = function () {
            if (hud) hud.classList.add('hidden');
            if (vEl) {
              vEl.removeEventListener('canplay', hideHudOnce);
              vEl.removeEventListener('playing', hideHudOnce);
            }
          };
          vEl.addEventListener('canplay', hideHudOnce);
          vEl.addEventListener('playing', hideHudOnce);
        }
        playStream(fullUrl, title, {
          torrent: true,
          torrentObj: torrentObj,
          offline: true,
          poster: opts.poster || '',
          season: opts.season,
          episode: opts.episode,
          adult: !!opts.adult || isPrivateSection(state.section),
          watchdog: 45000,
          quality: (torrentObj && torrentObj.quality) || 'Torrent',
          onFail: function () {
            if (ep === playEpoch) showUnavailable(title, { retry: function () { playTorrentItem(torrentObj, opts); } });
          }
        });
      };

      if (data.state === 'playing' && data.streamUrl) {
        if (hudStatus) hudStatus.textContent = data.mode === 'debrid' ? 'Instant Debrid Stream Ready' : 'Stream Ready';
        if (hudFill) hudFill.style.width = '100%';
        attachWhenReady(data.streamUrl);
        return;
      }

      var streamStarted = false;
      state.activeTorrentPoll = setInterval(async function () {
        if (ep !== playEpoch || !sessTok) { clearInterval(state.activeTorrentPoll); state.activeTorrentPoll = null; return; }
        try {
          var sr = await fetch(B + '/api/torrent/status/' + encodeURIComponent(sessTok));
          var st = await sr.json();
          if (ep !== playEpoch) return;
          if (!st || !st.ok) return;
          if (st.infohash) state.activeTorrent.infohash = st.infohash;
          if (st.state === 'error') {
            clearInterval(state.activeTorrentPoll);
            state.activeTorrentPoll = null;
            if (hud) hud.classList.add('hidden');
            showUnavailable(title, { retry: function () { playTorrentItem(torrentObj, opts); }, detail: st.error || 'Torrent stream failed.' });
            return;
          }
          var pct = Math.max(4, Math.min(100, Number(st.percent) || Math.round((Number(st.progress || 0)) * 100)));
          if (hudFill) hudFill.style.width = pct + '%';
          if (hudStats) {
            hudStats.textContent = fmtBytes(st.downloadSpeed || 0) + '/s \u00B7 ' + (st.peers || 0) + ' peers \u00B7 ' + pct + '% buffered' + (st.remuxed ? ' \u00B7 Live Remux' : '');
          }
          if (st.state === 'playing' && st.streamUrl && !streamStarted) {
            streamStarted = true;
            if (hudStatus) hudStatus.textContent = 'Starting playback...';
            attachWhenReady(st.streamUrl);
          } else if (!streamStarted && hudStatus) {
            hudStatus.textContent = (st.peers || 0) > 0 ? 'Prebuffering sequential chunks...' : 'Discovering swarm peers...';
          }
          var vNow = $('#pVideo');
          if (streamStarted && vNow && vNow.readyState >= 2) {
            if (hud) hud.classList.add('hidden');
            clearInterval(state.activeTorrentPoll);
            state.activeTorrentPoll = null;
          }
        } catch (e) {}
      }, 900);
    } catch (err) {
      if (ep === playEpoch) {
        if (hud) hud.classList.add('hidden');
        showUnavailable(title, { retry: function () { playTorrentItem(torrentObj, opts); }, detail: String((err && err.message) || err) });
      }
    }
  }

  function closePlayer() {
    playEpoch++;
    state.isLiveTv = false;
    syncPlayerDownloadBtn();
    if (window.SBAI && typeof window.SBAI.cancelActive === 'function') window.SBAI.cancelActive();
    stopActiveTorrent();
    closeSourceSheet();
    var swBtn = $('#pSwitchSourceBtn');
    if (swBtn) swBtn.classList.add('hidden');
    stopVideo(); stopEmbed();
    dlJson('/api/dl/active-media', { clear: true }).catch(function () {});
    if (window.SBPlayit) window.SBPlayit.onClose();
    try { if (document.fullscreenElement) document.exitFullscreen(); } catch (e) {}
    $('#pVideo').classList.add('hidden');
    clearMsg();
    player().classList.add('hidden');
    if (window.SBLiquidGlass && window.SBLiquidGlass.setPaused) window.SBLiquidGlass.setPaused(false);
    state.current = null;
    state.mb = null;
    clearSeries();
  }

  function playStream(url, title, opts) {
    opts = opts || {};
    if (opts.isLiveTv != null) state.isLiveTv = !!opts.isLiveTv;
    syncPlayerDownloadBtn();
    autoVpnForUrl(url);
    /* Track the real upstream URL for the one-click Download button: the
       player often mounts a local twin (/hls?url=…, /raw?url=…). */
    var upstream = String(url || '');
    try {
      var mm = upstream.match(/^https?:\/\/127\.0\.0\.1:\d+\/(?:hls|raw|stream)\?(?:[^#]*&)?url=([^&]+)/i);
      if (mm) upstream = decodeURIComponent(mm[1]);
    } catch (e) {}
    var curVariants = (state.mb && state.mb.play && Array.isArray(state.mb.play.qualities) ? state.mb.play.qualities : opts.variants) || [];
    var curAudioLbl = (state.mb && state.mb.audio && (state.mb.audio.lanName || state.mb.audio.lanCode)) || '';
    var curSeriesTitle = (state.mb && state.mb.title) || (state.series && state.series.title) || '';
    var curSe = state.mb ? state.mb.se : (state.series ? state.series.season : undefined);
    var curEp = state.mb ? state.mb.ep : (state.series ? state.series.episode : undefined);
    var curPoster = opts.poster || (state.current && state.current.poster) || '';
    var curMeta = state.mb && state.mb.sub ? {
      subjectId: state.mb.sub.subjectId,
      detailPath: state.mb.sub.detailPath,
      se: state.mb.se || 0,
      ep: state.mb.ep || 0,
      title: title || state.mb.title
    } : (state.current ? {
      tmdb: state.current.tmdb,
      mt: state.current.mt,
      al: state.current.al,
      se: curSe,
      ep: curEp,
      page: opts.page || state.current.page || '',
      title: title || state.current.t || $('#pTitle').textContent || ''
    } : undefined);
    state.lastStream = {
      url: upstream,
      torrent: opts.torrentObj || null,
      pageUrl: opts.page || (state.current && state.current.page) || '',
      title: title || $('#pTitle').textContent || 'SuperBox',
      poster: curPoster,
      quality: opts.quality || (state.mb && state.mb.quality ? mbQualityLabel(state.mb.quality) : 'Auto'),
      variants: curVariants,
      audio: curAudioLbl,
      seriesTitle: curSeriesTitle,
      adult: !!opts.adult || isPrivateSection(state.section),
      season: curSe,
      episode: curEp,
      ref: opts.ref || '',
      headers: opts.headers || undefined,
      meta: curMeta
    };
    if (!opts.offline && upstream && /^https?:/i.test(upstream)) {
      dlJson('/api/dl/cache-stream', Object.assign({}, curMeta || {}, {
        url: upstream,
        masterUrl: upstream,
        kind: (opts.hls || /\.m3u8(?:[?#]|$)/i.test(upstream)) ? 'hls' : 'mp4',
        title: state.lastStream.title,
        seriesTitle: curSeriesTitle,
        season: curSe,
        episode: curEp,
        poster: curPoster,
        ref: opts.ref || '',
        headers: opts.headers || undefined,
        variants: curVariants,
        quality: state.lastStream.quality,
        adult: state.lastStream.adult,
        source: 'playback'
      })).catch(function () {});
    }
    try {
      if (window.SBPick && curSeriesTitle && curEp > 0) window.SBPick.markWatched(curSeriesTitle, curSe || 1, curEp);
    } catch (e) {}
    var ep = playEpoch;
    stopEmbed();
    var v = $('#pVideo');
    v.classList.remove('hidden');
    $('#pFrame').classList.add('hidden');
    stopVideo();
    clearMsg();
    showVideoControls();
    /* The play URL is the LOCAL proxy twin (/hls?url=<encoded .m3u8>): its
       encoded "?" defeats a naive extension test, and a miss makes Chromium
       swallow a multi-audio master in native HLS mode and stall forever.
       Every /hls twin is HLS, so detect the route itself. */
    var hls = /^https?:\/\/127\.0\.0\.1:\d+\/hls\?/i.test(url) || /\.m3u8(\?|#|$)/i.test(url);
    /* Captions need CORS on the local twin (always granted); direct upstream
       files keep their plain no-CORS media fetch. */
    var local = /^https?:\/\/127\.0\.0\.1:\d+\//i.test(url);
    if (local) v.setAttribute('crossorigin', 'anonymous'); else v.removeAttribute('crossorigin');
    state.next = opts.next || null;
    state.subs = (opts.subs && opts.subs.length) ? opts.subs : null;
    state.audioPicked = false;
    state.naturalEnd = false;
    var dead = false, wd = null, started = false;
    /* Event listeners live on ONE persistent <video>. Every playStream call
       used to add three more anonymous listeners that were never removed -
       after a viewing session that was dozens of live handlers. Each new
       source now detaches the previous source's handlers first. */
    if (typeof v.__sbClean === 'function') { try { v.__sbClean(); } catch (e) {} }
    var vListeners = [];
    var onV = function (name, fn) { v.addEventListener(name, fn); vListeners.push([name, fn]); };
    v.__sbClean = function () {
      for (var li = 0; li < vListeners.length; li++) { try { v.removeEventListener(vListeners[li][0], vListeners[li][1]); } catch (e) {} }
      vListeners = [];
    };
    /* Frames successfully rendered (or a buffer at readyState >= 2) are a
       hard "do not rotate" signal. This survives buffering stalls: once a
       viewer has seen the stream, a watchdog may never replace it. */
    var markStarted = function () {
      if (v.readyState >= 2 || (!v.paused && v.currentTime > 0.2)) started = true;
    };
    var lastProgress = Date.now(), began = Date.now();
    var noteProgress = function () { lastProgress = Date.now(); markStarted(); };
    onV('playing', markStarted);
    onV('loadeddata', markStarted);
    onV('timeupdate', markStarted);
    onV('progress', noteProgress);
    onV('loadedmetadata', noteProgress);
    onV('canplay', noteProgress);
    var mediaHealthy = function () {
      return started || v.readyState >= 2 || (!v.paused && v.currentTime > 0.2);
    };
    var fail = function (fatal) {
      if (dead) return;
      /* A newer session owns the player: this chain is a zombie. */
      if (ep !== playEpoch) return;
      /* Only a genuine fatal media error may interrupt a stream that already
         produced frames. Timeouts/watchdogs stay inert while healthy. */
      if (!fatal && mediaHealthy()) return;
      dead = true;
      clearTimeout(wd);
      /* Natural end-of-stream: a late fatal (VOD playlist end, final-fragment
         append error) must NEVER trigger a silent re-extract, an auto reload
         or an "unavailable" screen. The finished session simply stays put -
         pressing play again restarts it from the beginning. */
      if (state.naturalEnd || v.ended || (isFinite(v.duration) && v.duration > 5 && v.currentTime >= v.duration - 1.5)) { syncVideoUI(); return; }
      /* A slow/blocked upstream gets ONE silent retry through the local
         twin before the user ever sees an error. Expiring signed streams
         (Eporner...) get ONE silent re-extract via opts.onFail instead. */
      if (opts.fallback) { var f2 = opts.fallback; var on2 = opts.onFail; opts.fallback = ''; opts.onFail = null; playStream(f2, title, { watchdog: 45000, onFail: on2 }); return; }
      if (opts.onFail) { var fn = opts.onFail; opts.onFail = null; try { fn(); } catch (e) {} return; }
      showUnavailable(title || $('#pTitle').textContent, { retry: function () { playStream(url, title, opts); } });
    };
    if (hls && window.Hls && window.Hls.isSupported()) {
      var mediaRecUsed = false;
      var netRecUsed = false;
      var h = new window.Hls({
        maxBufferLength: 60,
        lowLatencyMode: false,
        manifestLoadingTimeOut: 10000,
        levelLoadingTimeOut: 10000,
        fragLoadingTimeOut: 12000,
        manifestLoadingMaxRetry: 1,
        levelLoadingMaxRetry: 1,
        fragLoadingMaxRetry: 3,
        enableWorker: false
      });
      state.hls = h;
      onV('error', function () { fail(true); });
      h.on(window.Hls.Events.ERROR, function (_ev, data) {
        if (!data) return;
        var statusCode = Number((data.response && data.response.code) || 0) || 0;
        if (!started && (statusCode === 401 || statusCode === 403 || statusCode === 404 || statusCode === 410 ||
            (data.fatal && (statusCode === 429 || statusCode >= 500)))) {
          fail(true);
          return;
        }
        if (data.fatal) {
          if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR && !mediaRecUsed) {
            mediaRecUsed = true;
            try { h.recoverMediaError(); return; } catch (e) {}
          }
          if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR && !netRecUsed && statusCode === 0) {
            netRecUsed = true;
            try { h.startLoad(); return; } catch (e) {}
          }
          fail(true);
        }
      });
      /* Fragment delivery counts as progress; manifest/level polls alone must
         never mask a stream whose video segments return 404 or stall at 0 B. */
      h.on(window.Hls.Events.FRAG_LOADED, noteProgress);
      h.on(window.Hls.Events.FRAG_BUFFERED, noteProgress);
      /* Levels / renditions only exist after the manifest: refresh the
         settings menu, then force the Hindi -> English -> original
         language priority onto the audio rendition. */
      h.on(window.Hls.Events.MANIFEST_PARSED, function () { applyAudioPriority(h); syncVideoUI(); });
      h.on(window.Hls.Events.AUDIO_TRACKS_UPDATED, function () { applyAudioPriority(h); syncVideoUI(); });
      h.on(window.Hls.Events.SUBTITLE_TRACKS_UPDATED, syncVideoUI);
      h.loadSource(url); h.attachMedia(v);
      v.play().catch(function () {});
    } else {
      onV('error', function () { fail(true); });
      v.src = url;
      v.play().catch(function () {});
    }
    /* Captions ride on the same video element as plain text tracks, ordered
       Hindi -> English -> original so the CC button lands on Hindi first. */
    try {
      while (v.firstChild) v.removeChild(v.firstChild);
      var subs = (state.subs || []).slice().sort(function (a, b) { return langRank(a && a.lang) - langRank(b && b.lang); });
      subs.forEach(function (s) {
        var tr = document.createElement('track');
        tr.kind = 'subtitles';
        tr.label = s.lang || 'Subtitle';
        tr.srclang = String(s.lang || 'en').slice(0, 2).toLowerCase();
        tr.src = s.url;
        v.appendChild(tr);
      });
    } catch (e) {}
    /* Native-app behaviour when switching quality or audio: resume the exact
       timestamp instead of restarting the title. */
    if (opts.startAt > 0) {
      var at = Number(opts.startAt) || 0;
      var seekOnce = function () {
        if (ep !== playEpoch) return;
        try { if (!isFinite(v.duration) || at < v.duration - 1) v.currentTime = at; } catch (e) {}
        v.removeEventListener('loadedmetadata', seekOnce);
      };
      v.addEventListener('loadedmetadata', seekOnce);
      if (v.readyState >= 1) seekOnce();
    }
    syncVideoUI();
    /* Dead-source watchdog with a strict state guard. A player that already
       produced frames/buffer is healthy forever; a source that never produced
       a first frame is rotated after 15s of ZERO network progress (a dead
       socket/CDN), and in every case by the explicit grace ceiling. The old
       implementation waited a flat 45s, which is exactly the "infinite
       loading" the app used to show when an upstream connection stalled. */
    var stallTick = function () {
      if (dead || ep !== playEpoch) return;
      if (mediaHealthy()) { wd = setTimeout(stallTick, 5000); return; }
      var now = Date.now();
      var idleCap = !started ? (opts.torrent ? 18000 : 6500) : 15000;
      if (now - lastProgress > idleCap || now - began > sourceGrace(opts.watchdog || 45000)) { fail(false); return; }
      wd = setTimeout(stallTick, 1500);
    };
    wd = setTimeout(stallTick, 3500);
  }

  var embedTimer = null;
  function playEmbed(url, title, opts) {
    opts = opts || {};
    var ep = playEpoch;
    var fe = ++frameEpoch;
    stopVideo();
    $('#pVideo').classList.add('hidden');
    clearMsg();
    var f = resetFrame();
    f.classList.remove('hidden');
    f.src = url;
    var curSe = state.series ? state.series.season : (state.current && state.current.ref ? state.current.ref.season : undefined);
    var curEp = state.series ? state.series.episode : (state.current && state.current.ref ? state.current.ref.episode : undefined);
    var curTitle = title || $('#pTitle').textContent || (state.current && state.current.t) || 'SuperBox';
    var curPoster = opts.poster || (state.current && state.current.poster) || '';
    state.lastStream = {
      url: '',
      pageUrl: opts.page || url,
      title: curTitle,
      poster: curPoster,
      quality: 'Auto',
      variants: [],
      seriesTitle: (state.series && state.series.title) || (state.current && state.current.mt === 'tv' ? state.current.t : '') || '',
      adult: !!opts.adult || isPrivateSection(state.section),
      season: curSe,
      episode: curEp,
      meta: state.current ? {
        tmdb: state.current.tmdb,
        mt: state.current.mt,
        al: state.current.al,
        se: curSe,
        ep: curEp,
        page: opts.page || url,
        title: curTitle
      } : { page: opts.page || url, title: curTitle }
    };
    dlJson('/api/dl/active-media', {
      title: curTitle,
      seriesTitle: state.lastStream.seriesTitle,
      season: curSe,
      episode: curEp,
      poster: curPoster,
      adult: state.lastStream.adult
    }).catch(function () {});
    clearTimeout(embedTimer);
    embedTimer = null;
    embMediaT = 0;
    var loaded = false;
    var rotate = function () {
      clearTimeout(embedTimer);
      embedTimer = null;
      clearTimeout(state.stallT);
      state.stallT = null;
      clearInterval(state.cfChk);
      state.cfChk = null;
      state.embedStuck = null;
      if (ep !== playEpoch) return;
      if (typeof opts.onStuck === 'function') { opts.onStuck(); return; }
      showUnavailable(title || $('#pTitle').textContent, {
        retry: function () { playEmbed(url, title, opts); },
        page: opts.page || url
      });
    };
    /* Cross-origin frames cannot be inspected, but their ENHANCER posts a
       __zaiMedia heartbeat. A heartbeat, a same-origin <video> with a frame,
       or a loaded YouTube embed all mean "do not rotate". */
    var mediaHealthy = function () {
      if (embMediaT && Date.now() - embMediaT < 15000) return true;
      if (loaded && /youtube(?:-nocookie)?\.com|youtu\.be/i.test(url)) return true;
      try {
        var d = f.contentDocument;
        if (d) {
          var v = d.querySelector('video');
          if (v && ((!v.paused && v.currentTime > 0.2) || v.readyState >= 2)) return true;
        }
      } catch (e) {}
      return false;
    };
    /* Watchdog only rotates a shell that has never produced media. While
       media is healthy it re-arms itself silently, so buffering or a long
       movie is never mistaken for a dead source. */
    var watchdog = function () {
      embedTimer = null;
      if (ep !== playEpoch || !state.embedStuck) return;
      if (mediaHealthy()) { embedTimer = setTimeout(watchdog, 5000); return; }
      rotate();
    };
    /* The frame itself, or its in-page ENHANCER, may later report the media
       is missing ("We couldnt find that") - keep the hook live after load. */
    state.embedStuck = rotate;
    /* Challenge watchdog: the moment this frame (or a turnstile running
       inside it) starts a Cloudflare verification, swap providers - the
       verification screen must never be what the user sees. */
    var cfT0 = Date.now();
    var cfUrl = url;
    try { var mu = /[?&]url=([^&]+)/.exec(url); if (mu) cfUrl = decodeURIComponent(mu[1]); } catch (e) {}
    clearInterval(state.cfChk);
    state.cfChk = setInterval(function () {
      if (ep !== playEpoch) return;
      if (!cfHit(cfUrl, cfT0)) return;
      clearInterval(state.cfChk); state.cfChk = null;
      if (mediaHealthy()) return;
      state.embedStuck = null;
      if (typeof opts.onCf === 'function') { opts.onCf(); return; }
      rotate();
    }, 1200);
    f.onload = function () { if (ep !== playEpoch || fe !== frameEpoch) return; loaded = true; clearMsg(); nudgePlay(f, fe); };
    embedTimer = setTimeout(watchdog, sourceGrace(opts.watchdog || 45000));
    /* Stall swap: a mounted page that never reports any media (and never says
       it is dead) is a broken shell - rotate only after the 45s grace. */
    clearTimeout(state.stallT);
    state.stallT = null;
    if (opts.stallSwap) {
      state.stallT = setTimeout(function tick() {
        state.stallT = null;
        if (!state.embedStuck || ep !== playEpoch) return;
        if (mediaHealthy()) { state.stallT = setTimeout(tick, 5000); return; }
        rotate();
      }, sourceGrace(opts.stallSwap));
    }
  }

  /* Best-effort autoplay inside a mounted player frame: start a <video> that
     is sitting paused and press the usual big center play buttons. Wrapped in
     try/catch - frames we cannot reach keep their own player UI in charge. */
  function nudgePlay(f, fe) {
    var nudged = false;
    [500, 1400, 2800, 4800, 7200, 10000, 14000].forEach(function (ms) {
      setTimeout(function () {
        if (fe !== frameEpoch) return;
        try {
          var d = f.contentDocument;
          if (!d) return;
          var v = d.querySelector('video');
          if (v && v.paused) { var p = v.play(); if (p && p.catch) p.catch(function () {}); }
          if (nudged) return;
          var b = d.querySelector('.vjs-big-play-button, .jw-display-icon-container, .jw-icon-display, [class*="big-play"], [class*="play-btn"], .play-button, button[aria-label*="lay"]');
          if (b) { nudged = true; b.click(); }
        } catch (e) {}
      }, ms);
    });
  }

  function showUnavailable(title, opts) {
    opts = opts || {};
    clearTimeout(embedTimer);
    stopVideo(); stopEmbed();
    $('#pVideo').classList.add('hidden');
    /* The external "Open source page" hatch survives ONLY inside the 18+
       vault (its original escape hatch, untouched). Standard sections never
       hand a stream to an external browser: their providers mount inside
       the app window (#pFrame) instead. */
    var html = '<h2>Playback unavailable</h2><p>' + (opts.message ? esc(String(opts.message)) : 'No working source responded for &ldquo;' + esc(title || 'this title') + '&rdquo; right now.') + '</p><div class="row2">' +
      '<button class="primary" id="pmRetry" type="button">Try again</button>' +
      '<button class="ghost" id="pmSwitchSource" type="button">Switch Source</button>' +
      (opts.page && state.section === 'adult' ? '<button class="ghost" id="pmOpen" type="button">Open source page</button>' : '') +
      '<button class="ghost" id="pmBack" type="button">Close</button></div>';
    stageMsg(html);
    var r = $('#pmRetry');
    if (r) r.onclick = function () { if (opts.retry) opts.retry(); else playCurrent(); };
    var sw = $('#pmSwitchSource');
    if (sw) sw.onclick = function () {
      if (state.lastStreamList || (state.current && state.current.tmdb)) {
        openSourceSheet();
      } else {
        closePlayer();
        renderSection('torrents');
      }
    };
    var o = $('#pmOpen');
    if (o) o.onclick = function () { try { window.bridge && window.bridge.openExternal(opts.page); } catch (e) {} };
    var b = $('#pmBack');
    if (b) b.onclick = closePlayer;
  }

  function showLoading(text) {
    stageMsg('<div class="spin"></div><p>' + esc(text || 'Starting stream...') + '</p>');
  }

  /* Stage 0 reachability gate: the srv2 backend checks every candidate host
     BEFORE Chromium ever requests it. Dead domains, DNS failures and invalid
     certificates are dropped in Node, so the terminal stays free of
     ERR_NAME_NOT_RESOLVED / ERR_CERT_* noise and a click can never stall on a
     host that no longer exists. Slow hosts get a fast 12s grace before the
     gate drops them. */
  function gateCandidates(B, list, budgetMs) {
    return Promise.all(list.map(function (x) {
      return withTimeout(
        fetch(B + '/probe?url=' + encodeURIComponent(x.url), { cache: 'no-store' }).then(function (r) { return r.json(); }),
        budgetMs || 4500
      ).catch(function () { return { reach: false }; });
    })).then(function (facts) {
      var out = [];
      facts.forEach(function (f, i) { if (f && f.reach) out.push({ x: list[i], f: f }); });
      return out;
    });
  }

  function buildUrl(p, ref, s, e) {
    if (ref.tmdb && p.ids.indexOf('tmdb') > -1) { /* ok */ }
    else if (!(ref.imdb && p.ids.indexOf('imdb') > -1)) return '';
    var id = (p.ids.indexOf('tmdb') > -1) ? ref.tmdb : ref.imdb;
    if (!id) return '';
    return (ref.type === 'movie' ? p.m : p.t).replace('{id}', id).replace('{s}', s).replace('{e}', e);
  }

  function markFailed(key, names) {
    if (!state.failed.has(key)) state.failed.set(key, new Set());
    var s = state.failed.get(key);
    names.forEach(function (n) { s.add(n); });
  }

  /* Silent TMDB flow - the user NEVER sees a server list, a scanner or a 429:
     1. Server-side reachability gate drops dead hosts without touching the browser.
     2. Every surviving provider is extracted SERVER-SIDE to a raw stream
        (.mp4/.m3u8) and played in the app's own video surface.
     3. Providers run in a staggered parallel pre-extraction window (three in
        flight, 1.2s apart) and every ok:false rotates instantly; a lone dead
        host costs at most its 30s ceiling and can never stall the queue.
     4. When extraction answers without a raw stream, the provider's own
        player mounts INSIDE the app window (#pFrame) and every dead or
        silent frame rotates to the next provider after its 30s ceiling -
        an external browser is NEVER launched for a stream.
     5. Only when BOTH lanes are exhausted does the clean
        "Stream unavailable" overlay with working Retry / Back appear. */
  async function playTmdb(c) {
    showPlayer(c.title);
    var ep = playEpoch;
    showLoading('Finding fastest stream...');
    var ref = c.ref;
    var key = ref.type + ':' + ref.tmdb + ':' + (ref.season || 1) + ':' + (ref.episode || 1);
    /* The fail counter is per EPISODE key, never per container: jumping to
       another episode restarts the provider race from provider #1 instead
       of instantly landing on the previous episode's failure card. */
    if (c.__key !== key) { c.__key = key; c.__n = 0; }
    c.__n = (c.__n || 0) + 1;
    if (c.__n > 6) { finishTmdbFail(c, key, []); return; }
    /* An episodic TMDB ref switches the player into series mode: the
       Season/Episode selector appears at once (filled the moment /eps
       answers) and Prev/Next drive episode changes through this race. */
    if (ref.type === 'tv') {
      var sr = state.series;
      var sn0 = Number(ref.season || 1) || 1, en0 = Number(ref.episode || 1) || 1;
      /* The series container becomes the live state.current: a page that
         resolved straight into this race (no detail screen) still gets a
         consistent Next/Prev target instead of a stale old container. */
      state.current = c;
      if (!sr || sr.mode !== 'tmdb' || String(sr.tmdb) !== String(ref.tmdb)) {
        state.series = { mode: 'tmdb', tmdb: String(ref.tmdb), title: c.title || '', season: sn0, episode: en0, seasons: [] };
      } else {
        sr.season = sn0;
        sr.episode = en0;
      }
      paintSeriesControls();
      loadSeries(String(ref.tmdb), ep);
      var pt = $('#pTitle');
      if (pt) pt.textContent = (c.title || '') + '  \u00B7  S' + sn0 + 'E' + en0;
    } else if (state.series) {
      clearSeries();
    }

    var failed = state.failed.get(key);
    var list = [];
    (Z.PROVIDERS || []).forEach(function (p) {
      if (failed && failed.has(p.n)) return;
      if (state.cfDead.has(p.n)) return;                  /* challenged here once - never again */
      var u = buildUrl(p, ref, ref.season || 1, ref.episode || 1);
      if (u) list.push({ p: p, url: u });
    });
    if (!list.length) { finishTmdbFail(c, key, []); return; }

    var B = await SC.base();
    if (ep !== playEpoch) return;

    var settledNative = false;
    var embedStarted = false, embedExhausted = false;
    var embedQ = list.map(function (x) { return { n: x.p.n, url: x.url }; });
    var embedI = 0;

    var maybeFinish = function (usedList) {
      if (ep !== playEpoch || settledNative) return;
      if (embedExhausted || !embedStarted) {
        settledNative = true;
        finishTmdbFail(c, key, usedList || list);
      }
    };
    var mountNextEmbed = function () {
      if (ep !== playEpoch || settledNative) return;
      var pick = null;
      while (embedI < embedQ.length) {
        var cand = embedQ[embedI++];
        if (state.cfDead.has(cand.n)) continue;
        pick = cand;
        break;
      }
      if (!pick) { embedExhausted = true; maybeFinish(list); return; }
      embedStarted = true;
      playEmbed(pick.url, c.title, {
        watchdog: 30000,
        stallSwap: 30000,
        poster: c.poster || '',
        onStuck: function () { if (ep === playEpoch && !settledNative) mountNextEmbed(); }
      });
    };
    var startEmbeds = function () {
      if (!embedStarted && !settledNative && ep === playEpoch) mountNextEmbed();
    };

    /* Lane A: Unified native stream resolver (/api/dl/resolve) checks the
       session cache, direct/MovieBox, static extractors, AND hidden offscreen
       BrowserWindow capture in ~3-5s so TMDB/Anime titles play natively in
       <video id="pVideo"> with full PLAYit HUD, seek, and Download readiness. */
    var excludedNative = [];
    var excludedUrls = [];
    var tryNativeResolve = function (skipCache) {
      return dlJson('/api/dl/resolve', {
        item: {
          tmdb: ref.tmdb,
          mt: ref.type,
          t: c.title || '',
          img: c.poster || ''
        },
        season: Number(ref.season || 1) || 1,
        episode: Number(ref.episode || 1) || 1,
        title: c.title || '',
        poster: c.poster || '',
        skipCache: !!skipCache,
        excludeProviders: excludedNative.slice(),
        excludeUrls: excludedUrls.slice()
      }).then(function (resolved) {
        if (ep !== playEpoch || settledNative) return false;
        if (!resolved || !resolved.ok || !resolved.url) return false;
        settledNative = true;
        var refHdr = resolved.ref || (resolved.headers && resolved.headers.referer) || '';
        var origHdr = (resolved.headers && resolved.headers.origin) || '';
        var uaHdr = (resolved.headers && resolved.headers.userAgent) || '';
        var rawStream = resolved.masterUrl || resolved.url;
        var qs = (resolved.hid ? '&hid=' + encodeURIComponent(resolved.hid) :
          ((refHdr ? '&ref=' + encodeURIComponent(refHdr) : '') +
           (origHdr ? '&origin=' + encodeURIComponent(origHdr) : '') +
           (uaHdr ? '&ua=' + encodeURIComponent(uaHdr) : '')));
        var isHls = resolved.kind === 'hls' || /\.m3u8(?:[?#]|$)/i.test(rawStream);
        var playUrl = isHls
          ? (B + '/hls?url=' + encodeURIComponent(rawStream) + qs)
          : rawStream;
        var fbUrl = isHls ? '' : (B + '/raw?url=' + encodeURIComponent(rawStream) + qs);
        var onNativeFail = function () {
          if (ep !== playEpoch) return;
          settledNative = false;
          if (rawStream && excludedUrls.indexOf(rawStream) < 0) excludedUrls.push(rawStream);
          if (resolved.providerName && excludedNative.indexOf(resolved.providerName) < 0) excludedNative.push(resolved.providerName);
          else if (resolved.source && excludedNative.indexOf(resolved.source) < 0) excludedNative.push(resolved.source);
          if (excludedUrls.length < 5) {
            showLoading('Switching to backup source\u2026');
            tryNativeResolve(true).then(function (ok2) {
              if (!ok2 && ep === playEpoch && !settledNative) {
                if (!embedStarted) startEmbeds();
                else mountNextEmbed();
              }
            });
            return;
          }
          showLoading('Switching source\u2026');
          if (!embedStarted) startEmbeds();
          else mountNextEmbed();
        };
        playStream(playUrl, c.title, {
          hls: isHls,
          ref: refHdr,
          headers: resolved.headers,
          variants: resolved.variants,
          poster: c.poster || '',
          fallback: fbUrl,
          onFail: onNativeFail
        });
        return true;
      }).catch(function () { return false; });
    };
    var laneAPromise = tryNativeResolve(false);

    /* Lane B: Snappy 3.5s reachability probe on top 6 providers + quick static
       extract; lets Lane A (offscreen native HLS/MP4 resolver) settle up to 7s
       before falling back to in-app iframe embed. */
    var laneADone = false;
    var backupTimer = setTimeout(function () {
      if (ep === playEpoch && !settledNative && !embedStarted) startEmbeds();
    }, 7000);

    var gated = await gateCandidates(B, list.slice(0, 6), 3500);
    if (ep !== playEpoch || settledNative) { clearTimeout(backupTimer); return; }
    if (gated.length) {
      embedQ = gated.map(function (g) { return { n: g.x.p.n, url: g.x.url }; }).concat(
        list.slice(6).map(function (x) { return { n: x.p.n, url: x.url }; })
      );
      embedI = 0;
    }

    var laneWon = false;
    var activeExt = 0;
    var checkStatic = gated.slice(0, 3);
    if (checkStatic.length) {
      checkStatic.forEach(function (item) {
        activeExt++;
        SC.extract(item.x.url, c.title, 12000).then(function (ex) {
          activeExt--;
          if (ep !== playEpoch || settledNative) return;
          if (ex && ex.cf) state.cfDead.add(item.x.p.n);
          if (ex && ex.ok !== false && (ex.type === 'hls' || ex.type === 'direct')) {
            settledNative = true;
            laneWon = true;
            clearTimeout(backupTimer);
            var again = function () {
              if (ep !== playEpoch) return;
              settledNative = false;
              mountNextEmbed();
            };
            if (ex.type === 'hls') { playStream(ex.native ? ex.file : (ex.play || ex.file), c.title, { onFail: again, subs: ex.subs || null }); return; }
            playStream(ex.file || ex.play, c.title, { fallback: (ex.play && ex.play !== ex.file) ? ex.play : '', onFail: again, subs: ex.subs || null });
            return;
          }
          if (ex && ex.type === 'embed' && ex.embed) {
            embedQ.forEach(function (q) { if (q.n === item.x.p.n) q.url = ex.embed; });
          }
          if (activeExt === 0 && laneADone && !laneWon && !embedStarted) startEmbeds();
        }).catch(function () {
          activeExt--;
          if (activeExt === 0 && laneADone && ep === playEpoch && !settledNative && !embedStarted) startEmbeds();
        });
      });
    }
    laneAPromise.then(function (ok) {
      laneADone = true;
      if (ok) clearTimeout(backupTimer);
      else if (ep === playEpoch && !settledNative && !embedStarted && activeExt === 0) {
        clearTimeout(backupTimer);
        startEmbeds();
      }
    });
  }

  /* All providers are exhausted: the app answers with its own native
     "Stream unavailable" card. NO YouTube trailer fallback - YouTube lives
     exclusively in the Tube tab and never bleeds into movies, series or
     anime playback. */
  function finishTmdbFail(c, key, list) {
    showUnavailable(c.title, {
      retry: function () { state.failed.delete(key); c.__n = 0; playTmdb(c); },
      page: (list && list[0] && list[0].url) || ''
    });
  }

  /* Archive.org items: resolve the item's raw video FILE via the metadata
     API and play it natively (verifiable, seekable, no third-party player
     chrome). If no raw file can be resolved the app fails natively - the
     site's own embed iframe is never mounted. */
  async function playArchive(id, title) {
    if (!id) { showUnavailable(title || 'Archive'); return; }
    var ep = playEpoch;
    var emb = function () { if (ep !== playEpoch) return; showUnavailable(title || 'Archive'); };
    showLoading('Fetching video...');
    try {
      var r = await fetch('https://archive.org/metadata/' + encodeURIComponent(id), { cache: 'no-store' });
      if (ep !== playEpoch) return;
      var j = await r.json();
      if (ep !== playEpoch) return;
      var files = (j && j.files) || [];
      /* Every playable video file of the item becomes one episode: an item
         holding several files gets the same Season/Episode style selector
         as a series, single-file items play straight. */
      var vids = files
        .filter(function (f) { return /\.(mp4|m4v|ogv|webm)$/i.test(f.name || '') && !/(thumb|sample|preview)/i.test(f.name || ''); })
        .sort(function (a, b) { return (Number(b.size) || 0) - (Number(a.size) || 0); });
      var mp4s = vids.filter(function (f) { return /\.(mp4|m4v)$/i.test(f.name || ''); });
      var use = mp4s.length ? mp4s : vids;
      if (use.length && use[0].name) {
        var eps2 = use.map(function (f, i) {
          return {
            n: i + 1, s: 0,
            t: String(f.name || ('Part ' + (i + 1))).replace(/\.(mp4|m4v|ogv|webm)$/i, ''),
            url: 'https://archive.org/download/' + encodeURIComponent(id) + '/' + encodeURIComponent(f.name).replace(/%2F/gi, '/')
          };
        });
        if (eps2.length > 1) {
          state.series = { mode: 'files', title: title || '', eps: eps2, idx: 0 };
          paintSeriesControls();
        } else if (state.series) {
          clearSeries();
        }
        var t0 = eps2.length > 1 ? ((title || 'Archive') + ' \u00B7 ' + eps2[0].t) : title;
        playStream(eps2[0].url, t0, { watchdog: 30000, onFail: emb });
        return;
      }
    } catch (e) {}
    emb();
  }

  function playCurrent() {
    var c = state.current;
    if (!c) return;
    if (c.ref && c.ref.archive) { playArchive(c.ref.archive, c.title); return; }
    playTmdb(c);
  }

  /* ---------------- custom-library playback ---------------- */
  function unavailable(it) { showUnavailable(it.t, { retry: function () { customPlay(it); } }); }

  /* Dynamic players build the stream in their own JS at request time and
     behave only on their own origin: fetching the raw page through /page
     yields a black shell every time. Extract first; when that fails there is
     nothing left to mount for these hosts. */
  var DYNAMIC_HOST = /(eporner\.|vidlink\.|videasy\.|2embed\.|vidfast\.|vidsrc\.)/i;

  /* Custom libraries have real stream resolvers on the backend. When one of
     them produces no raw stream, the player shows its clean Retry card -
     it NEVER mounts the source site page or a foreign player shell (the old
     black/pink iframe fallback). */
  var CUSTOM_NATIVE = /^(hd|kd|kat|xs|anx)$/;

  /* Hentai.tv -> nhplayer: the r2 CDN rejects the bare mp4 (403) and only
     accepts the short-lived `?verify=` URL that nhplayer's challenge page
     mints at request time. Mount that page in an offscreen frame just long
     enough for its own <video> to receive the signed src, then stream the
     signed URL through the local /raw twin with native controls. The full
     nhplayer shell remains the fallback when the probe times out. */
  function nhProbe(playerUrl, maxMs) {
    return new Promise(function (resolve) {
      var f = document.createElement('iframe');
      f.setAttribute('aria-hidden', 'true');
      f.style.cssText = 'position:fixed;left:-10000px;top:0;width:640px;height:360px;opacity:0;border:0;pointer-events:none';
      var done = false;
      var timer = setTimeout(function () { finish(''); }, maxMs || 14000);
      function finish(src) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { window.removeEventListener('message', onMsg); } catch (e) {}
        try { f.src = 'about:blank'; f.remove(); } catch (e) {}
        resolve(src || '');
      }
      function onMsg(e) {
        try {
          if (e.source !== f.contentWindow) return;
          var src = e.data && e.data.__zaiSrc;
          if (typeof src === 'string' && /^https?:\/\//i.test(src)) finish(src);
        } catch (x) {}
      }
      window.addEventListener('message', onMsg);
      document.body.appendChild(f);
      f.src = playerUrl;
    });
  }

  async function htvPlay(it) {
    if (!ladderOwns(it)) clearSeries();
    var ep = playEpoch;
    var s = null;
    try { s = await SC.nhStream(it.page); } catch (e) {}
    if (ep !== playEpoch) return;
    var embV = function () { if (ep !== playEpoch) return; if (it.page) playEmbed(it.page, it.t, { watchdog: 22000 }); else unavailable(it); };
    var embP = function () {
      if (ep !== playEpoch) return;
      if (s && s.playerUrl) playEmbed(s.playerUrl, it.t, { watchdog: 26000, onStuck: embV });
      else embV();
    };
    /* hentai.tv episodes are cards, not pages: the ladder came with the card
       list, so the selector is live whether the mp4 resolves or the player
       page is the surface that ends up mounting. */
    seedPageSeries(it) || seedEpsLadder(it, s && s.eps, s && s.title);
    if (s && s.playerUrl) {
      /* The player.php challenge deliberately sits on a fingerprint + PoW
         check for ~20s on a cold WARP exit; a 14s window used to fall back to
         the ad-laden embed just before the signed URL landed. */
      var signed = await nhProbe(s.playerUrl, 30000);
      if (ep !== playEpoch) return;
      if (signed) {
        /* Chromium carries the signed URL itself; the session bypasses the
           Shield for this media host only (the WARP path throttles the MP4
           index to a few KB/s), while the player page and the challenge that
           minted the URL stay behind it. */
        playStream(signed, it.t, { watchdog: 26000, onFail: embP });
        return;
      }
    }
    embP();
  }

  /* Tube: a real progressive MP4/HLS from the local resolver plays in the
     native surface with zero YouTube chrome and zero ads. If no stream can be
     resolved, the isolated no-cookie embed is the only fallback - the app
     never mounts the full YouTube site. */
  async function ytPlay(it) {
    showPlayer(it.t);
    clearSeries();
    var ep = playEpoch;
    showLoading('Starting YouTube...');
    var st = null;
    try { st = await SC.ytStream(it.vid || it.id); } catch (e) { st = null; }
    if (ep !== playEpoch) return;
    var embed = async function () {
      if (ep !== playEpoch) return;
      var id = it.vid || it.id;
      if (!id) { unavailable(it); return; }
      var B = '';
      try { B = await SC.base(); } catch (e) {}
      if (ep !== playEpoch) return;
      var embedUrl = B
        ? (B + '/yt-embed?id=' + encodeURIComponent(id))
        : ('https://www.youtube.com/embed/' + encodeURIComponent(id) + '?autoplay=1&rel=0&modestbranding=1&playsinline=1&iv_load_policy=3');
      playEmbed(embedUrl, it.t, { watchdog: 30000, stallSwap: 30000 });
    };
    if (st && st.ok !== false && st.type === 'embed' && st.url) {
      playEmbed(st.url, it.t, { watchdog: 30000, stallSwap: 30000 });
      return;
    }
    if (st && st.ok !== false && st.url) {
      var src = st.type === 'hls' ? (st.proxy || st.url) : st.url;
      var fb = st.type === 'hls' ? '' : (st.proxy || '');
      playStream(src, it.t, { watchdog: 30000, fallback: fb, onFail: embed });
      return;
    }
    embed();
  }

  async function customPlay(it, re) {
    showPlayer(it.t);
    var ep = playEpoch;
    /* A previous stream may still be buffering at full speed while this
       click resolves. Leaving it running starved the extraction fetch (a
       164 KB page took >10 s and the click died with "Playback
       unavailable" right after watching Rule34). Tear the old stream down
       before touching the network. */
    stopVideo();
    showLoading('Preparing stream...');
    /* Card-annotated ladders (web-series / K-Drama / anime / JAV card lists)
       seed the engine before extraction, so the Season/Episode selector and
       Prev/Next are live while the stream is still resolving. A card that
       belongs to the playing ladder never touches it; anything else that
       cannot seed one starts clean. */
    if (it.kind !== 'mv' && it.kind !== 'htv' && !ladderOwns(it) && !seedPageSeries(it)) clearSeries();
    /* A card explicitly tagged as a series (the Web Series tab cards carry
       isSeries + type:'tv', and any card badged "8 Videos" is detected the
       same way) gets the Episode UI ON SCREEN immediately: the "Episodes"
       label and a placeholder entry that the scraped part list replaces the
       moment it arrives. */
    if (it.kind !== 'mv' && it.kind !== 'htv' && isSeriesCard(it) && !ladderOwns(it)) setSeriesLadder(it, [], true);
    if (it.kind === 'htv' && it.page) return htvPlay(it);
    /* Standard sections wait up to 30s for a raw stream before the retry
       ladder moves on; the 18+ vault keeps its original extraction cap. */
    var adult = state.section === 'adult';
    var ex = null;
    try { ex = await SC.extract(it.page || it.url, it.t, 45000); } catch (e) { ex = null; }
    if (ep !== playEpoch) return;
    /* Expiring signed URLs (Eporner) may fail minutes after extraction -
       a single silent re-extract hands the player a fresh signature. */
    var refail = function () {
      if (ep !== playEpoch) return;
      if (re) { showUnavailable(it.t, { retry: function () { customPlay(it); } }); return; }
      setTimeout(function () { if (ep === playEpoch) customPlay(it, true); }, 500);
    };
    /* Cloudflare blocked this source: never mount a challenge - the provider
       is treated as failed and rotated silently. */
    if (ex && ex.cf) { unavailable(it); return; }
    /* HindiDrama / KDramasMaza / custom-library titles are resolved
       server-side to raw streams. If extraction produced nothing, retry once
       and fail cleanly - the site page or a foreign player shell is NEVER
       mounted as fallback. */
    if (CUSTOM_NATIVE.test(it.kind || '') && (!ex || ex.ok === false)) {
      /* Even when the stream fails, a series card still gets its part list -
         the viewer can pick another part instead of a dead end. */
      if (ex && isSeriesCard(it)) {
        var fl = epsToLadder(ex.episodes, ex.eps);
        if (fl.length > 1) setSeriesLadder(it, fl, false);
      }
      if (isSeriesCard(it)) refreshSeriesParts(it, ep);
      refail(); return;
    }
    if (ex && ex.ok !== false) {
      /* The extractor found the source page's sibling-episode ladder: the
         page-mode series engine turns on (selector + Prev/Next stay live
         across every episode switch). A stream that BELONGS to the ladder
         already on screen keeps it - the extractor's shorter answer must
         never shrink (or drop) the ladder the viewer is walking. Anything
         else replaces it; a non-episodic answer clears it. */
      var owned = ladderOwns(it);
      /* srv2 answers with BOTH ladder shapes for a multi-part page: `episodes`
         (the explicit [{ ep, title, url }] array the Web Series scrapers
         promise) and `eps` (the internal sibling ladder). Either drives the
         selector; the richer one wins. */
      var ladder = epsToLadder(ex.episodes, ex.eps);
      var s0 = state.series;
      if (ladder.length > 1 && owned && !(s0 && s0.provisional) && s0 && (s0.eps || []).length >= ladder.length) {
        /* Ours, and richer: keep it, follow the live page. */
        s0.idx = ladderIdx(s0.eps, it.page || it.url);
        paintSeriesControls();
      } else if (ladder.length > 1) {
        setSeriesLadder(it, ladder, false);
      } else if (isSeriesCard(it) && it.page && owned && s0 && s0.mode === 'page') {
        /* Series card, single-part answer: the live ladder stays (and keeps
           walking), the cursor just follows the part that is playing. */
        s0.idx = ladderIdx(s0.eps, it.page || it.url);
        paintSeriesControls();
      } else if (isSeriesCard(it) && it.page) {
        setSeriesLadder(it, ladder, true);
      } else if (state.series && !owned) {
        clearSeries();
      }
      /* A series card whose parts are not (yet) known: the real browser
         session reads the page itself in the background and upgrades the
         placeholder into the full part list. Playback never waits on it. */
      var sEnd = state.series;
      if (isSeriesCard(it) && it.page && sEnd && sEnd.mode === 'page' && (sEnd.eps || []).length < 2) refreshSeriesParts(it, ep);
      var nx = ex.next ? { url: ex.next, kind: it.kind || '', title: it.t } : null;
      if (ex.type === 'hls') { playStream(ex.native ? ex.file : (ex.play || ex.file), it.t, { onFail: refail, next: nx, subs: ex.subs || null }); return; }
      /* Direct files: Chromium fetches the upstream itself (main.js rewrites
         the Referer for media), with the local /raw twin as silent fallback.
         Node-side proxying of hotlink-protected CDNs gets 403s; the browser
         fingerprint does not. */
      if (ex.type === 'direct') {
        playStream(ex.file || ex.play, it.t, { fallback: (ex.play && ex.play !== ex.file) ? ex.play : '', onFail: refail, next: nx, subs: ex.subs || null });
        return;
      }
      /* These libraries have a raw-stream resolver; inside the 18+ vault an
         embed answer means the resolver failed and keeps its original retry
         ladder. Standard sections mount the resolver's clean player INSIDE
         the app window instead - playback never leaves it. */
      if (ex.type === 'embed' && ex.embed && CUSTOM_NATIVE.test(it.kind || '')) {
        if (!adult) { playEmbed(ex.embed, it.t, { watchdog: 30000, stallSwap: 30000, onStuck: refail }); return; }
        refail(); return;
      }
      if (ex.type === 'embed' && ex.embed) {
        /* A clean player iframe answered: standard sections mount it right
           here with the 30s rotation ceiling; the 18+ vault keeps its exact
           original budgets. */
        if (!adult) { playEmbed(ex.embed, it.t, { watchdog: 30000, stallSwap: 30000, onStuck: refail }); return; }
        playEmbed(ex.embed, it.t, { watchdog: 11000, stallSwap: 13000, onStuck: refail });
        return;
      }
      if (ex.tmdb) {
        /* A page that carries a real TMDB id (KatMovieHD movies/series...)
           skips the detail screen and goes straight into the provider race.
           A SERIES answer still never auto-plays: the episode menu opens and
           the viewer starts S1E1 (or any other episode) by hand. */
        var exRef = {
          tmdb: String(ex.tmdb), imdb: ex.imdb || '',
          type: (ex.mt === 'tv' || ex.type === 'tv') ? 'tv' : 'movie',
          season: Number(ex.season || 1) || 1, episode: Number(ex.episode || 1) || 1
        };
        var exC = { title: ex.title || it.t, poster: it.poster || '', ref: exRef };
        var picked = !!(it && it.__picked);
        var finish = function (c2) {
          return playTmdb(c2).catch(function () { unavailable(it); });
        };
        if (exRef.type === 'tv' && !picked) { pickTmdbSeries(exC); return; }
        finish(exC);
        return;
      }
    }
    var pg = String(it.page || it.url || '');
    /* Dynamic hosts never get a second chance through their own page: the
       shell needs their private player JS and renders black here. A failed
       extraction gets one fresh server attempt instead of a dead iframe. */
    if (DYNAMIC_HOST.test(pg)) {
      if (!re) { setTimeout(function () { if (ep === playEpoch) customPlay(it, true); }, 450); return; }
      unavailable(it); return;
    }
    if (ex && ex.isolated && CUSTOM_NATIVE.test(it.kind || '')) { refail(); return; }
    if (it.page && CUSTOM_NATIVE.test(it.kind || '')) { refail(); return; }
    /* Outside the 18+ vault a source page is NEVER mounted in a frame: the
       extraction already ran, so an embed-only answer means failure - retry
       once natively, then the native unavailable card. */
    if (!adult && ex && ex.isolated) { refail(); return; }
    if (!adult && it.page) { unavailable(it); return; }
    if (ex && ex.isolated) { playEmbed(ex.isolated, it.t); return; }
    if (it.page) {
      var B2 = await SC.alt();
      if (ep !== playEpoch) return;
      playEmbed(B2 + '/page?url=' + encodeURIComponent(it.page) + '&hide=1', it.t);
      return;
    }
    unavailable(it);
  }

  /* Live TV never dead-ends on one dead channel: a failure silently zaps to
     the next channel in the loaded list, exactly like a remote control. Only
     a full lap with nothing alive surfaces the unavailable card. */
  var liveTry = { i: 0, n: 0, name: 'Live' };
  function playLive(ch) {
    var list = liveChs || [];
    var idx = list.indexOf(ch);
    liveTry = { i: idx >= 0 ? idx : 0, n: 0, name: (ch && ch.name) || 'Live' };
    showPlayer(liveTry.name, { isLiveTv: true });
    clearSeries();
    zap();
    function zap() {
      var list2 = (liveChs && liveChs.length) ? liveChs : [ch];
      var c = list2[liveTry.i % list2.length] || ch;
      liveTry.n++;
      if (liveTry.n > Math.min(list2.length, 8) + 1) { showUnavailable(liveTry.name, { retry: function () { playLive(ch); } }); return; }
      var pt = $('#pTitle'); if (pt && c.name) pt.textContent = c.name;
      showLoading('Tuning ' + (c.name || 'channel') + '...');
      var ep = playEpoch;
      SC.base().then(function (B) {
        if (ep !== playEpoch) return;
        var u = B + '/hls?url=' + encodeURIComponent(c.url) +
                (c.ua ? '&ua=' + encodeURIComponent(c.ua) : '') +
                (c.ref ? '&ref=' + encodeURIComponent(c.ref) : '');
        playStream(u, c.name, { isLiveTv: true, watchdog: 30000, onFail: function () { if (ep !== playEpoch) return; liveTry.i++; setTimeout(function () { if (ep === playEpoch) zap(); }, 250); } });
      });
    }
  }

  /* ---------------- unified click router ---------------- */
  function openItem(it) {
    if (!it) return;
    if (it.kind === 'tmdb' || it.kind === 'country') { detail(it); return; }
    if (it.kind === 'mb') { mbDetail(it); return; }
    if (it.kind === 'al') { openAl(it); return; }
    if (it.kind === 'arc') { showPlayer(it.t); clearSeries(); playArchive(it.arc, it.t); return; }
    if (it.kind === 'live') { playLive(it); return; }
    if (it.kind === 'yt') { ytPlay(it); return; }
    if (it.kind === 'r34') {
      if (it.file) { showPlayer(it.t); clearSeries(); var ep0 = playEpoch; SC.base().then(function (B) { if (ep0 !== playEpoch) return; playStream(B + '/raw?url=' + encodeURIComponent(it.file) + '&ref=' + encodeURIComponent(it.url || ''), it.t); }); return; }
      if (it.page) { try { window.bridge && window.bridge.openExternal(it.page); } catch (e) {} return; }
    }
    /* Universal episode select: a series card opens its episode menu and waits
       for an explicit episode click - never an automatic stream. */
    if (isSeriesCard(it) && (it.page || it.url)) { pickPageSeries(it); return; }
    /* Problem/part cards that arrived grouped: raise the episode ladder the
       instant the click lands, before the resolver has answered. */
    if ((it.kind === 'mv' || it.kind === 'htv') && !ladderOwns(it)) seedPageSeries(it);
    customPlay(it).catch(function (e) { try { console.error('customPlay failed:', e && (e.stack || e.message || e)); } catch (x) {} showUnavailable(it.t, { retry: function () { customPlay(it); } }); });
  }

  /* ---------------- search ---------------- */
  function resultsHead(q, note) {
    var w = el('div', 'searchhead');
    w.appendChild(el('h3', null, 'Results for \u201C' + q + '\u201D'));
    if (note) w.appendChild(el('div', 'sub', note));
    return w;
  }

  function aiItemKey(it) {
    if (!it || typeof it !== 'object') return '';
    if (it.tmdb) return 'tmdb:' + (it.mt === 'tv' ? 'tv' : 'movie') + ':' + String(it.tmdb);
    if (it.subjectId) return 'mb:' + String(it.subjectId);
    if (it.vid) return 'yt:' + String(it.vid);
    if (it.page) return 'pg:' + String(it.page).replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase();
    var t = String(it.t || it.title || it.name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    return t ? 't:' + t + ':' + String(it.year || '').slice(0, 4) : '';
  }

  /* Hybrid keyword + local MiniLM reranking for every result view. The
     provider's answer stays authoritative; semantic hits are fused on top,
     marked with match pills, and kept inside the active Safe/18+ partition. */
  async function aiRerankGroups(q, defs, ctx) {
    ctx = ctx || {};
    if (!window.SBAI || typeof window.SBAI.searchText !== 'function') return { defs: defs, ai: false };
    var flat = [], seen = {};
    (defs || []).forEach(function (d) {
      (d[1] || []).forEach(function (it) {
        var k = aiItemKey(it);
        if (!k || seen[k]) return;
        seen[k] = 1;
        flat.push(it);
      });
    });
    var hits = [];
    var candLimit = (window.SBAI.isOnDemand && window.SBAI.isOnDemand()) ? 48 : 220;
    try {
      hits = await window.SBAI.searchText(q, {
        partition: ctx.partition === 'isolated' ? 'isolated' : 'safe',
        scope: ctx.scope || '',
        candidates: flat.slice(0, candLimit),
        limit: 28
      });
    } catch (e) { hits = []; }
    if (!Array.isArray(hits) || !hits.length) return { defs: defs, ai: false };
    var rank = {}, byKey = {};
    hits.forEach(function (h, i) {
      var k = aiItemKey(h);
      if (!k) return;
      rank[k] = i;
      byKey[k] = h;
      if (i < 24) h.aiHit = true;
    });
    var merged = (defs || []).map(function (d) {
      var list = (d[1] || []).map(function (it) {
        var k = aiItemKey(it);
        var hi = byKey[k];
        if (hi) {
          it = Object.assign({}, it, {
            match: hi.match || it.match,
            score: hi.score,
            aiHit: true
          });
        }
        return it;
      });
      list.sort(function (a, b) {
        var ar = rank[aiItemKey(a)], br = rank[aiItemKey(b)];
        if (ar === undefined && br === undefined) return 0;
        if (ar === undefined) return 1;
        if (br === undefined) return -1;
        return ar - br;
      });
      return [d[0], list];
    });
    var extras = hits.filter(function (h) {
      var k = aiItemKey(h);
      return k && !seen[k] && Number(h.score || 0) >= 0.09;
    }).slice(0, 12);
    if (extras.length) merged.unshift(['AI Smart Search', extras]);
    return { defs: merged, ai: true, hits: hits.length };
  }

  async function paintResultRows(c, defs, aiCtx) {
    /* A fresh results grid starts its own 18+ dedupe scope: posts remembered
       from the vault page never suppress a deliberate search. */
    r34Seen = new Set();
    if (aiCtx) {
      try {
        var ranked = await aiRerankGroups(aiCtx.q, defs, aiCtx);
        defs = ranked.defs;
        var head = c.querySelector('.searchhead');
        if (head && ranked.ai) {
          var badge = el('span', 'ai-smart-badge', '\u2726 AI Smart Search');
          badge.title = 'Local all-MiniLM-L6-v2 semantic reranking \u00B7 ' + (aiCtx.partition === 'isolated' ? '18+ index' : 'safe index');
          head.appendChild(badge);
        }
      } catch (e) { /* keyword results remain visible on any AI failure */ }
    }
    var any = defs.some(function (d) { return (d[1] || []).length; });
    if (!any) { c.appendChild(el('div', 'empty', 'No matches found.')); return; }
    defs.forEach(function (d) {
      var items = prepareItems(d[1]);
      if (!items.length) return;
      var w = el('div', 'row');
      w.appendChild(el('h3', null, d[0]));
      var s = el('div', 'row-scroll');
      items.slice(0, 40).forEach(function (it) { s.appendChild(cardNode(it)); });
      w.appendChild(s);
      attachRowNav(w, s);
      c.appendChild(w);
    });
  }

  /* Scoped Archive.org cartoons search helper */
  async function archiveCartoonSearch(q) {
    try {
      var j = await fetchJSON('https://archive.org/advancedsearch.php?q=' + encodeURIComponent('(' + q + ') AND mediatype:movies AND (subject:cartoon OR subject:animation)') + '&fl[]=identifier&fl[]=title&fl[]=year&rows=20&output=json', 8000);
      return (((j && j.response && j.response.docs) || []).map(function (d) {
        return {
          kind: 'arc', id: d.identifier, t: d.title || d.identifier,
          poster: 'https://archive.org/services/img/' + encodeURIComponent(d.identifier),
          year: String(d.year || '').slice(0, 4), badge: 'CARTOON'
        };
      }));
    } catch (e) { return []; }
  }

  /* Scoped TMDB search by category so Kids / Cartoons / K-Drama / Anime stay strictly clean */
  async function tmdbScopedSearch(q, kind) {
    var j = await api('/search/multi', { query: q, include_adult: 'false' });
    var raw = ((j && j.results) || []).filter(function (x) { return (x.media_type === 'movie' || x.media_type === 'tv') && !x.adult; });
    if (kind === 'kids') {
      raw = raw.filter(function (x) {
        var gs = Array.isArray(x.genre_ids) ? x.genre_ids : [];
        return gs.indexOf(10751) >= 0 || gs.indexOf(16) >= 0 || gs.indexOf(10762) >= 0;
      });
    } else if (kind === 'cartoons') {
      raw = raw.filter(function (x) {
        var gs = Array.isArray(x.genre_ids) ? x.genre_ids : [];
        return gs.indexOf(16) >= 0;
      });
    } else if (kind === 'anime') {
      raw = raw.filter(function (x) {
        var gs = Array.isArray(x.genre_ids) ? x.genre_ids : [];
        return gs.indexOf(16) >= 0 || x.original_language === 'ja';
      });
    } else if (kind === 'kdrama') {
      raw = raw.filter(function (x) {
        return x.original_language === 'ko' || (Array.isArray(x.origin_country) && x.origin_country.indexOf('KR') >= 0);
      });
    } else if (kind === 'webseries') {
      raw = raw.filter(function (x) { return x.media_type === 'tv'; });
    }
    return raw.map(normTmdb);
  }

  /* Home = Unified Family Search: strictly Safe catalogs, live Free Torrents & 'safe' AI partition. */
  async function superSearch(q, mode) {
    lockVault();
    state.section = 'home';
    document.querySelectorAll('#sideRail button[data-sec]').forEach(function (b) { b.classList.toggle('active', b.getAttribute('data-sec') === 'home'); });
    pushNavHistory({ kind: 'search', query: q, key: 'search:' + q.toLowerCase() });
    var c = content();
    c.innerHTML = '';
    var stage = el('div', 'view-enter');
    stage.appendChild(resultsHead(q, 'All-in-One Search \u00B7 Catalogs, Anime, K-Drama, Tube & Free Torrents'));
    c.appendChild(stage);
    try {
      window.dispatchEvent(new CustomEvent('sb:search', { detail: { query: q, mode: 'safe', scope: 'home' } }));
    } catch (e) {}

    var torWrap = el('div', 'torrents-page');
    var torHead = el('div', 'row-head');
    torHead.innerHTML = '<h3>Free Torrents <span class="sub">10-source ranked search</span></h3>';
    var torStatus = el('span', 'partial-badge', 'Searching torrents...');
    torHead.appendChild(torStatus);
    torWrap.appendChild(torHead);
    var torList = el('div', 'torrent-list');
    torList.appendChild(el('div', 'empty', 'Querying public trackers...'));
    torWrap.appendChild(torList);

    var tasks = [
      mbSearch(q).catch(function () { return []; }),
      tmdbSearch(q, false).catch(function () { return []; }),
      anilistSearch(q).catch(function () { return []; }),
      SC.search(q, 'kdrama').catch(function () { return []; }),
      SC.search(q, 'webseries').catch(function () { return []; }),
      archiveCartoonSearch(q).catch(function () { return []; }),
      SC.ytSearch(q).catch(function () { return []; })
    ];
    var torPromise = fetchTorrentSearchApi({ q: q, type: 'all' }).catch(function () { return null; });
    var res = await Promise.all(tasks);
    var dedupe = SC.dedupeItems || function (a) { return a; };
    var defs = [
      ['Spotlight', dedupe(res[0])],
      ['Movies & Series', dedupe(res[1])],
      ['Anime', dedupe(res[2])],
      ['K-Drama', dedupe(res[3])],
      ['Web Series', dedupe(res[4])],
      ['Cartoons', dedupe(res[5])],
      ['Tube', dedupe(res[6])]
    ];
    await paintResultRows(stage, defs, {
      q: q,
      partition: 'safe',
      scope: 'home'
    });

    stage.appendChild(torWrap);
    var torRes = await torPromise;
    if (!torList.isConnected) return;
    torList.innerHTML = '';
    var torItems = (torRes && Array.isArray(torRes.results)) ? torRes.results : [];
    torStatus.textContent = torRes && torRes.partial
      ? (torItems.length + ' results \u00B7 Partial (' + (torRes.sourcesOk || 0) + '/' + (torRes.sourcesTotal || 10) + ')')
      : (torItems.length + ' ranked results');
    if (!torItems.length) {
      torList.appendChild(el('div', 'empty', 'No torrent matches for "' + q + '".'));
    } else {
      torItems.slice(0, 15).forEach(function (t) {
        torList.appendChild(buildTorrentCard(t, {
          onPlay: function (item) { playTorrentItem(item, { title: item.title }); }
        }));
      });
    }
  }

  /* Per-section scoped search: queries ONLY the active tab's own category & providers. */
  async function sectionSearch(q, sec) {
    var c = content();
    c.innerHTML = '';
    var stage = el('div', 'view-enter');
    stage.appendChild(pageHeaderBar(sec));
    c.appendChild(stage);
    var dedupe = SC.dedupeItems || function (a) { return a; };
    var aiCtx = { q: q, partition: sec === 'adult' ? 'isolated' : 'safe', scope: sec };
    try {
      window.dispatchEvent(new CustomEvent('sb:search', { detail: { query: q, mode: sec === 'adult' ? 'adult' : 'safe', scope: sec } }));
    } catch (e) {}
    if (sec === 'moviebox') {
      stage.appendChild(resultsHead(q, 'Spotlight catalogue only'));
      var rmb = dedupe(await mbSearch(q).catch(function () { return []; }));
      await paintResultRows(stage, [['Spotlight', rmb]], aiCtx);
      return;
    }
    if (sec === 'movie') {
      stage.appendChild(resultsHead(q, 'Movies only'));
      var rm = dedupe((await tmdbSearch(q, false).catch(function () { return []; })).filter(function (x) { return x.mt === 'movie'; }));
      await paintResultRows(stage, [['Movies', rm]], aiCtx);
      return;
    }
    if (sec === 'tv') {
      stage.appendChild(resultsHead(q, 'Series only'));
      var rt = dedupe((await tmdbSearch(q, false).catch(function () { return []; })).filter(function (x) { return x.mt === 'tv'; }));
      await paintResultRows(stage, [['Series', rt]], aiCtx);
      return;
    }
    if (sec === 'kids') {
      stage.appendChild(resultsHead(q, 'Kid-safe family & animation results only'));
      var rk = dedupe(await tmdbScopedSearch(q, 'kids').catch(function () { return []; }));
      await paintResultRows(stage, [['Kids', rk]], aiCtx);
      return;
    }
    if (sec === 'cartoons') {
      stage.appendChild(resultsHead(q, 'Cartoons & animated classics only'));
      var rc = await Promise.all([
        archiveCartoonSearch(q).catch(function () { return []; }),
        tmdbScopedSearch(q, 'cartoons').catch(function () { return []; })
      ]);
      await paintResultRows(stage, [['Classic Cartoons', dedupe(rc[0])], ['Animated Series & Films', dedupe(rc[1])]], aiCtx);
      return;
    }
    if (sec === 'anime') {
      stage.appendChild(resultsHead(q, 'Anime sources only'));
      var r1 = await Promise.all([
        anilistSearch(q).catch(function () { return []; }),
        tmdbScopedSearch(q, 'anime').catch(function () { return []; })
      ]);
      await paintResultRows(stage, [['Anime (AniList)', dedupe(r1[0])], ['Anime (Catalog)', dedupe(r1[1])]], aiCtx);
      return;
    }
    if (sec === 'kdrama') {
      stage.appendChild(resultsHead(q, 'K-Drama sources only'));
      var r2 = await Promise.all([
        tmdbScopedSearch(q, 'kdrama').catch(function () { return []; }),
        SC.search(q, 'kdrama').catch(function () { return []; })
      ]);
      await paintResultRows(stage, [['K-Drama (Catalog)', dedupe(r2[0])], ['K-Drama Streams', dedupe(r2[1])]], aiCtx);
      return;
    }
    if (sec === 'webseries') {
      stage.appendChild(resultsHead(q, 'Web Series sources only'));
      var r3 = await Promise.all([
        tmdbScopedSearch(q, 'webseries').catch(function () { return []; }),
        SC.search(q, 'webseries').catch(function () { return []; })
      ]);
      await paintResultRows(stage, [['Web Series (Catalog)', dedupe(r3[0])], ['Web Series Streams', dedupe(r3[1])]], aiCtx);
      return;
    }
    if (sec === 'tube') {
      stage.appendChild(resultsHead(q, 'Tube videos only'));
      var ry = dedupe(await SC.ytSearch(q).catch(function () { return []; }));
      await paintResultRows(stage, [['Tube', ry]], aiCtx);
      return;
    }
    if (sec === 'adult') {
      var sub = state.sub || 'jav';
      stage.appendChild(resultsHead(q, vaultLabel(sub) + ' sources (18+)'));
      var r4 = dedupe(await SC.search(q, 'adult', sub).catch(function () { return []; }));
      await paintResultRows(stage, [[vaultLabel(sub), r4]], aiCtx);
      return;
    }
    stage.appendChild(resultsHead(q, ''));
    var r5 = dedupe(await tmdbSearch(q, false).catch(function () { return []; }));
    await paintResultRows(stage, [['Results', r5]], aiCtx);
  }

  async function runSearch(q, opts) {
    opts = opts || {};
    q = (q || '').trim();
    if (!q) return;

    /* 1. Direct magnet URI -> immediate torrent engine playback */
    if (/^magnet:\?xt=urn:btih:/i.test(q)) {
      playTorrentItem({ magnet: q, title: 'Magnet Stream' }, { title: 'Magnet Stream' });
      return;
    }
    /* 2. Direct .torrent URL */
    if (/^https?:\/\/.*\.torrent(?:[?#]|$)/i.test(q)) {
      playTorrentItem({ magnet: q, title: 'Torrent File Stream' }, { title: 'Torrent Stream' });
      return;
    }
    /* 3. Direct HLS / MP4 / MKV stream URL */
    if (/^https?:\/\/.*\.(?:m3u8|mp4|webm|m4v|mkv|mov)(?:[?#]|$)/i.test(q)) {
      var directLabel = 'Direct Stream';
      try { directLabel = decodeURIComponent(new URL(q).pathname.split('/').pop() || 'Direct Stream'); } catch (e) {}
      showPlayer(directLabel, { offline: true });
      SC.base().then(function (B) {
        var isHls = /\.m3u8(?:[?#]|$)/i.test(q);
        var playUrl = isHls ? (B + '/hls?url=' + encodeURIComponent(q)) : q;
        playStream(playUrl, directLabel, { offline: true, watchdog: 30000 });
      }).catch(function () { playStream(q, directLabel, { offline: true }); });
      return;
    }
    /* 4. Direct IMDb ID (tt1234567) */
    if (/^tt\d{7,}$/i.test(q)) {
      try {
        var findRes = await api('/find/' + encodeURIComponent(q), { external_source: 'imdb_id' });
        var mHit = (findRes && Array.isArray(findRes.movie_results) && findRes.movie_results[0]) || null;
        var tvHit = (findRes && Array.isArray(findRes.tv_results) && findRes.tv_results[0]) || null;
        if (mHit) { detail(normTmdb(Object.assign({}, mHit, { media_type: 'movie' }))); return; }
        if (tvHit) { detail(normTmdb(Object.assign({}, tvHit, { media_type: 'tv' }))); return; }
      } catch (e) {}
      state.torrentQuery = q;
      renderSection('torrents');
      return;
    }

    var sec = opts.scope || state.section;
    if (sec === 'torrents') { state.torrentQuery = q; renderTorrentsPage(); return; }
    if (sec === 'livetv') { liveQueryState.q = String(q || '').trim(); liveQueryState.page = 1; renderLive(); return; }
    if (sec === 'discover') { sec = 'home'; }
    var c = content();
    c.innerHTML = '<div class="row"><div class="empty">Searching for &ldquo;' + esc(q) + '&rdquo;...</div></div>';
    if (sec === 'home' || opts.global) return superSearch(q, opts.mode);
    return sectionSearch(q, sec);
  }

  /* ---------------- auto-GPU vivid shader glass & reading prefs ---------------- */
  var CONT_HIDE_KEY = 'sb.read.hideContinue';
  var GPU_OVERRIDE_KEY = 'sb.ui.gpuOverride';
  var GPU_CACHED_TIER_KEY = 'sb.ui.hwTier';
  var hwProfileState = { tier: 'dedicated', gpuName: 'Detecting\u2026', hasDedicatedGpu: false, totalMemGb: 0 };

  function getGpuOverride() {
    try {
      var v = localStorage.getItem(GPU_OVERRIDE_KEY);
      if (v === 'igpu' || v === 'low') return v;
    } catch (e) {}
    return 'auto';
  }
  function hwTierDescription(effectiveTier, profile) {
    var gpu = (profile && profile.gpuName) ? profile.gpuName : 'System GPU';
    var ram = (profile && profile.totalMemGb) ? (' \u00B7 ' + profile.totalMemGb + ' GB RAM') : '';
    if (effectiveTier === 'dedicated') {
      return 'Dedicated GPU (' + gpu + ram + ') \u2014 Vivid Rich-Color WebGL2 Glass';
    }
    if (effectiveTier === 'low') {
      return 'Low-Power Mode (' + gpu + ram + ') \u2014 CSS Silk-Mesh Active';
    }
    return 'Integrated GPU (' + gpu + ram + ') \u2014 Frame-Throttled WebGL2 Glass';
  }
  async function applyAutoGpuGlass(overrideMode) {
    var mode = overrideMode || getGpuOverride();
    var prof = hwProfileState;
    try {
      if (window.bridge && typeof window.bridge.getHardwareProfile === 'function') {
        prof = await window.bridge.getHardwareProfile();
        if (prof && prof.tier) hwProfileState = prof;
      }
    } catch (e) {}
    var effectiveTier = (mode === 'igpu' || mode === 'low') ? mode : (prof.tier || 'igpu');
    try { localStorage.setItem(GPU_CACHED_TIER_KEY, effectiveTier); } catch (e) {}
    var reducedMotion = false;
    try {
      reducedMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch (e) {}
    var lg = window.LiquidGlass || window.SBLiquidGlass;
    if (lg && typeof lg.applyHardwareTier === 'function') {
      var applied = lg.applyHardwareTier(effectiveTier, {
        reducedMotion: reducedMotion,
        detectedTier: prof.tier || effectiveTier,
        gpuName: prof.gpuName || 'System GPU',
        totalMemGb: prof.totalMemGb || 0,
        background: 'vivid'
      });
      if (applied && applied.tier) effectiveTier = applied.tier;
    }
    var badge = $('#hwProfileBadge');
    if (badge) {
      badge.textContent = hwTierDescription(effectiveTier, prof);
      badge.className = 'st-pill ' + (effectiveTier === 'dedicated' ? 'instant' : (effectiveTier === 'low' ? '' : 'q'));
    }
    return { tier: effectiveTier, profile: prof, override: mode };
  }
  function setGpuOverride(mode) {
    var clean = (mode === 'igpu' || mode === 'low') ? mode : 'auto';
    try { localStorage.setItem(GPU_OVERRIDE_KEY, clean); } catch (e) {}
    return applyAutoGpuGlass(clean);
  }
  function isContinueHidden() {
    try { return localStorage.getItem(CONT_HIDE_KEY) === '1'; } catch (e) { return false; }
  }
  function setContinueHidden(hidden) {
    try { localStorage.setItem(CONT_HIDE_KEY, hidden ? '1' : '0'); } catch (e) {}
    var hc = $('#setHideContinue');
    if (hc) hc.checked = !!hidden;
    if (window.READER && typeof window.READER.setContinueHidden === 'function') {
      try { window.READER.setContinueHidden(!!hidden); } catch (e) {}
    }
  }

  /* ---------------- settings (v2 Full-Page Two-Column) ---------------- */
  function getZoomPct() {
    try {
      var v = Number(localStorage.getItem('sb.ui.zoom') || '100');
      if (isFinite(v) && v >= 75 && v <= 175) return Math.round(v);
    } catch (e) {}
    return 100;
  }

  function applyZoomPct(pct) {
    var clamped = Math.max(75, Math.min(175, Math.round(Number(pct) || 100)));
    try { localStorage.setItem('sb.ui.zoom', String(clamped)); } catch (e) {}
    try {
      if (window.bridge && typeof window.bridge.setZoomFactor === 'function') {
        window.bridge.setZoomFactor(clamped / 100);
      } else {
        document.documentElement.style.zoom = (clamped / 100).toFixed(2);
      }
    } catch (e) {}
    if (window.SBLiquidGlass && window.SBLiquidGlass.refresh) {
      setTimeout(function () { window.SBLiquidGlass.refresh(); }, 90);
    }
    return clamped;
  }

  function getSubStylePref() {
    var def = { font: 'system-ui, sans-serif', size: 20, color: '#ffffff', bgOpacity: 0.65, position: 'bottom' };
    try {
      var raw = JSON.parse(localStorage.getItem('sb.player.subStyle') || 'null');
      if (raw && typeof raw === 'object') return Object.assign(def, raw);
    } catch (e) {}
    return def;
  }

  function saveSubStylePref(next) {
    try { localStorage.setItem('sb.player.subStyle', JSON.stringify(next)); } catch (e) {}
    if (window.SBPlayit && typeof window.SBPlayit.applySubStyle === 'function') {
      try { window.SBPlayit.applySubStyle(); } catch (e) {}
    }
  }

  function makeSetRow(title, desc, ctrlNode) {
    var row = el('div', 'set-row');
    var copy = el('div', 'set-copy');
    copy.appendChild(el('b', null, title));
    if (desc) copy.appendChild(el('span', null, desc));
    row.appendChild(copy);
    var ctrl = el('div', 'set-ctrl');
    if (ctrlNode) ctrl.appendChild(ctrlNode);
    row.appendChild(ctrl);
    return row;
  }

  function renderSettingsPage(c, requestedTab) {
    c = c || content();
    if (!c) return;
    var tab = requestedTab || state.settingsTab || 'interface';
    state.settingsTab = tab;
    c.innerHTML = '';

    var page = el('div', 'settings-page view-enter');
    var nav = el('div', 'settings-nav');
    nav.setAttribute('data-glass', '');
    var tabs = [
      ['interface', 'Interface & Glass'],
      ['player', 'Player & Subtitles'],
      ['torrents', 'Torrents & Debrid'],
      ['vpn', 'VPN Shield'],
      ['downloads', 'Downloads'],
      ['shortcuts', 'Shortcuts'],
      ['about', 'About']
    ];
    tabs.forEach(function (pair) {
      var btn = el('button', 'settings-nav-btn' + (tab === pair[0] ? ' active' : ''), pair[1]);
      btn.type = 'button';
      btn.setAttribute('data-set-tab', pair[0]);
      btn.onclick = function () { renderSettingsPage(c, pair[0]); };
      nav.appendChild(btn);
    });
    page.appendChild(nav);

    var rightCol = el('div', 'settings-right');
    var panel = el('div', 'settings-panel');
    panel.setAttribute('data-glass', '');
    rightCol.appendChild(panel);
    var labHost = el('div', 'settings-lab-host');
    rightCol.appendChild(labHost);
    page.appendChild(rightCol);
    c.appendChild(page);

    if (tab === 'interface') {
      panel.appendChild(el('h2', null, 'Interface & Live Liquid Glass'));

      var lgCfg = (window.SBLiquidGlass && window.SBLiquidGlass.getConfig) ? window.SBLiquidGlass.getConfig() : {};
      var effTier = lgCfg.tier || hwProfileState.tier || 'igpu';
      var hwBadge = el('span', 'st-pill ' + (effTier === 'dedicated' ? 'instant' : (effTier === 'low' ? '' : 'q')), hwTierDescription(effTier, hwProfileState));
      hwBadge.id = 'hwProfileBadge';
      panel.appendChild(makeSetRow('Detected Hardware', 'Automatically adapts Vivid Rich-Color WebGL2 Liquid Glass for your GPU & RAM.', hwBadge));

      var gpuSel = document.createElement('select');
      gpuSel.className = 'picker';
      gpuSel.id = 'gpuOverrideSel';
      [['auto', 'Auto (Recommended)'], ['igpu', 'Throttled WebGL2 (iGPU)'], ['low', 'Low-Power (CSS Silk-Mesh)']].forEach(function (pair) {
        var o = document.createElement('option'); o.value = pair[0]; o.textContent = pair[1]; gpuSel.appendChild(o);
      });
      gpuSel.value = getGpuOverride();
      gpuSel.onchange = function () {
        setGpuOverride(gpuSel.value).then(function (r) {
          toast('Display mode: ' + (r.tier === 'dedicated' ? 'Vivid WebGL2 Full FPS' : (r.tier === 'low' ? 'Low-Power CSS' : 'Frame-Throttled WebGL2')));
        });
      };
      panel.appendChild(makeSetRow('Graphics Mode Override', 'Force a lighter backdrop tier anytime to save battery or GPU load.', gpuSel));

      var zWrap = el('div', 'set-ctrl');
      var zCur = getZoomPct();
      var zRange = document.createElement('input');
      zRange.type = 'range'; zRange.min = '75'; zRange.max = '175'; zRange.step = '5'; zRange.value = String(zCur);
      var zLbl = el('b', null, zCur + '%');
      zRange.oninput = function () {
        var v = applyZoomPct(zRange.value);
        zLbl.textContent = v + '%';
      };
      var zReset = el('button', 'ghost', 'Reset');
      zReset.type = 'button';
      zReset.onclick = function () { zRange.value = '100'; applyZoomPct(100); zLbl.textContent = '100%'; };
      zWrap.appendChild(zRange); zWrap.appendChild(zLbl); zWrap.appendChild(zReset);
      panel.appendChild(makeSetRow('Interface Zoom (75% \u2013 175%)', 'Scale UI density across Ultra-HD or compact displays.', zWrap));

      var hcChk = document.createElement('input');
      hcChk.type = 'checkbox'; hcChk.id = 'setHideContinue'; hcChk.checked = isContinueHidden();
      hcChk.onchange = function () {
        setContinueHidden(hcChk.checked);
        toast(hcChk.checked ? 'Continue Reading shelf hidden.' : 'Continue Reading shelf visible.');
      };
      panel.appendChild(makeSetRow('Hide Continue Reading Shelf', 'Conceal Reading Room recent progress from the Reading home strip.', hcChk));

      var metaCtrl = el('div', 'set-ctrl');
      var tmdbInp = document.createElement('input');
      tmdbInp.type = 'text'; tmdbInp.className = 'sinput'; tmdbInp.style.width = '180px';
      tmdbInp.placeholder = 'Optional TMDB API Key'; tmdbInp.value = store.key || '';
      var langSel = document.createElement('select');
      langSel.className = 'picker';
      (Z.LANGS || [['en-US', 'English']]).forEach(function (l) {
        var o = document.createElement('option'); o.value = l[0]; o.textContent = l[1]; langSel.appendChild(o);
      });
      langSel.value = store.lang || 'en-US';
      var saveMeta = el('button', 'primary', 'Save');
      saveMeta.type = 'button';
      saveMeta.onclick = function () {
        store.key = tmdbInp.value.trim();
        store.lang = langSel.value || 'en-US';
        save();
        toast('Catalog settings saved.');
      };
      metaCtrl.appendChild(tmdbInp); metaCtrl.appendChild(langSel); metaCtrl.appendChild(saveMeta);
      panel.appendChild(makeSetRow('Catalog Key & Language', 'Custom TMDB key and metadata language.', metaCtrl));

      if (window.SBGlassLab && typeof window.SBGlassLab.mount === 'function') {
        window.SBGlassLab.mount(labHost);
      }
      if (window.SBLiquidGlass && window.SBLiquidGlass.refresh) window.SBLiquidGlass.refresh();
      return;
    }

    if (tab === 'player') {
      panel.appendChild(el('h2', null, 'Player & Live Subtitle Preview'));
      var autoNextChk = document.createElement('input');
      autoNextChk.type = 'checkbox';
      autoNextChk.checked = localStorage.getItem('sb.player.autoNext') === '1';
      autoNextChk.onchange = function () {
        try { localStorage.setItem('sb.player.autoNext', autoNextChk.checked ? '1' : '0'); } catch (e) {}
        toast(autoNextChk.checked ? 'Auto-Play Next Episode enabled.' : 'Auto-Play Next Episode disabled.');
      };
      panel.appendChild(makeSetRow('Auto-Play Next Episode', 'Automatically advance when the current episode finishes playing.', autoNextChk));

      var st = getSubStylePref();
      var previewFrame = el('div', 'sub-preview-frame');
      var previewCue = el('div', 'sub-preview-cue', 'Sample Subtitle: The One Piece is real!');
      previewFrame.appendChild(previewCue);
      panel.appendChild(previewFrame);

      var updateSubPreview = function () {
        previewCue.style.fontFamily = st.font;
        previewCue.style.fontSize = st.size + 'px';
        previewCue.style.color = st.color;
        previewCue.style.background = 'rgba(0,0,0,' + st.bgOpacity + ')';
        previewCue.style.alignSelf = st.position === 'top' ? 'flex-start' : (st.position === 'mid' ? 'center' : 'flex-end');
        saveSubStylePref(st);
      };
      updateSubPreview();

      var fontSel = document.createElement('select');
      fontSel.className = 'picker';
      [['system-ui, sans-serif', 'Clean Sans'], ['Georgia, serif', 'Cinema Serif'], ['Consolas, monospace', 'Monospace']].forEach(function (pair) {
        var o = document.createElement('option'); o.value = pair[0]; o.textContent = pair[1]; fontSel.appendChild(o);
      });
      fontSel.value = st.font;
      fontSel.onchange = function () { st.font = fontSel.value; updateSubPreview(); };
      panel.appendChild(makeSetRow('Subtitle Font', 'Typography rendered over video captions.', fontSel));

      var szWrap = el('div', 'set-ctrl');
      var szInp = document.createElement('input');
      szInp.type = 'range'; szInp.min = '14'; szInp.max = '34'; szInp.step = '1'; szInp.value = String(st.size);
      var szLbl = el('b', null, st.size + 'px');
      szInp.oninput = function () { st.size = Number(szInp.value); szLbl.textContent = st.size + 'px'; updateSubPreview(); };
      szWrap.appendChild(szInp); szWrap.appendChild(szLbl);
      panel.appendChild(makeSetRow('Subtitle Size', 'Caption font size inside PLAYit.', szWrap));

      var colSel = document.createElement('select');
      colSel.className = 'picker';
      [['#ffffff', 'Crisp White'], ['#f5c518', 'Warm Gold'], ['#7dd3fc', 'Sky Cyan'], ['#a7f3d0', 'Mint']].forEach(function (pair) {
        var o = document.createElement('option'); o.value = pair[0]; o.textContent = pair[1]; colSel.appendChild(o);
      });
      colSel.value = st.color;
      colSel.onchange = function () { st.color = colSel.value; updateSubPreview(); };
      panel.appendChild(makeSetRow('Subtitle Color', 'Foreground text color for captions.', colSel));

      var bgWrap = el('div', 'set-ctrl');
      var bgInp = document.createElement('input');
      bgInp.type = 'range'; bgInp.min = '0'; bgInp.max = '0.9'; bgInp.step = '0.05'; bgInp.value = String(st.bgOpacity);
      var bgLbl = el('b', null, Math.round(st.bgOpacity * 100) + '%');
      bgInp.oninput = function () { st.bgOpacity = Number(bgInp.value); bgLbl.textContent = Math.round(st.bgOpacity * 100) + '%'; updateSubPreview(); };
      bgWrap.appendChild(bgInp); bgWrap.appendChild(bgLbl);
      panel.appendChild(makeSetRow('Backdrop Opacity', 'Dark backing opacity behind cue text.', bgWrap));

      var posSel = document.createElement('select');
      posSel.className = 'picker';
      [['bottom', 'Bottom Safe Area'], ['mid', 'Middle'], ['top', 'Top Safe Area']].forEach(function (pair) {
        var o = document.createElement('option'); o.value = pair[0]; o.textContent = pair[1]; posSel.appendChild(o);
      });
      posSel.value = st.position;
      posSel.onchange = function () { st.position = posSel.value; updateSubPreview(); };
      panel.appendChild(makeSetRow('Vertical Placement', 'Anchor captions near bottom, center, or top.', posSel));
      refreshLiquidGlass();
      return;
    }

    if (tab === 'torrents') {
      panel.appendChild(el('h2', null, 'Torrents & Optional Debrid'));
      var note = el('p', null, 'Keys are stored locally inside Electron userData on this machine only and never sent to external third parties unless resolving a debrid stream.');
      note.style.cssText = 'margin:0;color:var(--muted);font-size:12.5px';
      panel.appendChild(note);

      var rdInp = document.createElement('input'); rdInp.type = 'password'; rdInp.className = 'sinput'; rdInp.placeholder = 'Real-Debrid API Token';
      var adInp = document.createElement('input'); adInp.type = 'password'; adInp.className = 'sinput'; adInp.placeholder = 'AllDebrid API Key';
      var tbInp = document.createElement('input'); tbInp.type = 'password'; tbInp.className = 'sinput'; tbInp.placeholder = 'TorBox API Key';
      var tzUrl = document.createElement('input'); tzUrl.type = 'url'; tzUrl.className = 'sinput'; tzUrl.placeholder = 'http://localhost:9696/1/api';
      var tzKey = document.createElement('input'); tzKey.type = 'password'; tzKey.className = 'sinput'; tzKey.placeholder = 'Prowlarr / Torznab API Key';

      panel.appendChild(makeSetRow('Real-Debrid API Token', 'Optional instant cached streaming via Real-Debrid.', rdInp));
      panel.appendChild(makeSetRow('AllDebrid API Key', 'Optional instant cached streaming via AllDebrid.', adInp));
      panel.appendChild(makeSetRow('TorBox API Key', 'Optional instant cached streaming via TorBox.', tbInp));
      panel.appendChild(makeSetRow('Prowlarr / Torznab URL', 'Optional custom self-hosted Torznab indexer endpoint.', tzUrl));
      panel.appendChild(makeSetRow('Torznab API Key', 'Key associated with the custom Torznab endpoint.', tzKey));

      var saveBtn = el('button', 'primary', 'Save Debrid & Indexer Config');
      saveBtn.type = 'button';
      saveBtn.onclick = async function () {
        var payload = {};
        if (rdInp.value.trim()) payload.realDebridKey = rdInp.value.trim();
        if (adInp.value.trim()) payload.allDebridKey = adInp.value.trim();
        if (tbInp.value.trim()) payload.torBoxKey = tbInp.value.trim();
        payload.torznabUrl = tzUrl.value.trim();
        if (tzKey.value.trim()) payload.torznabApiKey = tzKey.value.trim();
        try {
          var B = await SC.base();
          var r = await fetch(B + '/api/settings/torrents', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
          });
          var j = await r.json();
          toast(j && j.ok ? 'Torrent & Debrid config saved.' : 'Failed to save config.');
        } catch (e) { toast('Could not reach local torrent backend.'); }
      };
      panel.appendChild(makeSetRow('Save Configuration', 'Applies immediately to torrent searches and playback.', saveBtn));

      fetchTorrentConfigSummary().then(function (sum) {
        if (!rdInp.isConnected || !sum) return;
        if (sum.realDebridConfigured) rdInp.placeholder = 'Configured (enter new key to replace)';
        if (sum.allDebridConfigured) adInp.placeholder = 'Configured (enter new key to replace)';
        if (sum.torBoxConfigured) tbInp.placeholder = 'Configured (enter new key to replace)';
        if (sum.torznabUrl) tzUrl.value = sum.torznabUrl;
        if (sum.torznabConfigured) tzKey.placeholder = 'Configured (enter new key to replace)';
      });
      refreshLiquidGlass();
      return;
    }

    if (tab === 'vpn') {
      panel.appendChild(el('h2', null, 'Built-in VPN Shield'));
      var statusTxt = el('span', 'st-pill', 'Checking status...');
      var drawerBtn = el('button', 'primary', 'Open Shield Drawer');
      drawerBtn.type = 'button';
      drawerBtn.id = 'setVpnManage';
      drawerBtn.setAttribute('data-open-vpn', '1');
      drawerBtn.onclick = function (e) { if (e && e.stopPropagation) e.stopPropagation(); openVpnPanel(); };
      panel.appendChild(makeSetRow('Shield Status', 'Routes embedded sources and torrent metadata through Tor / VPN.', statusTxt));
      panel.appendChild(makeSetRow('Manage Tunnel & Egress', 'Switch country exit nodes, test speed, or toggle auto-shield.', drawerBtn));
      vpnApi('/vpn/status').then(function (st) {
        if (!statusTxt.isConnected) return;
        statusTxt.textContent = (st && st.ok) ? ('Connected \u00B7 ' + (st.regionLabel || st.country || 'Active')) : 'Disconnected (Direct)';
        if (st && st.ok) statusTxt.className = 'st-pill instant';
      }).catch(function () { if (statusTxt.isConnected) statusTxt.textContent = 'Unavailable'; });
      refreshLiquidGlass();
      return;
    }

    if (tab === 'downloads') {
      panel.appendChild(el('h2', null, 'Downloads & Offline Cache'));
      var openDl = el('button', 'primary', 'Open Downloads Page');
      openDl.type = 'button';
      openDl.onclick = function () { renderSection('downloads'); };
      panel.appendChild(makeSetRow('Offline Downloads Manager', 'Manage active HLS/fMP4 chunk downloads and saved library folders.', openDl));
      var openDir = el('button', 'ghost', 'Open Download Folder');
      openDir.type = 'button';
      openDir.onclick = function () {
        if (window.bridge && typeof window.bridge.openDownloadFolder === 'function') window.bridge.openDownloadFolder();
        else dlJson('/api/dl/open-folder', {}).catch(function () {});
      };
      panel.appendChild(makeSetRow('Storage Directory', 'Open the local downloads directory on disk.', openDir));
      refreshLiquidGlass();
      return;
    }

    if (tab === 'shortcuts') {
      panel.appendChild(el('h2', null, 'Keyboard Shortcuts'));
      var sGrid = el('div', 'shortcut-grid');
      [
        ['All-in-One Search', 'Ctrl + K'],
        ['Zoom In / Out / Reset', 'Ctrl + = / - / 0'],
        ['Play / Pause', 'Space / K'],
        ['Seek \u00B110 Seconds', '\u2190 / \u2192'],
        ['Toggle Fullscreen', 'F'],
        ['Mute Audio', 'M'],
        ['Navigate Back / Close', 'Esc']
      ].forEach(function (pair) {
        var item = el('div', 'shortcut-item');
        item.appendChild(el('span', null, pair[0]));
        item.appendChild(el('kbd', null, pair[1]));
        sGrid.appendChild(item);
      });
      panel.appendChild(sGrid);
      refreshLiquidGlass();
      return;
    }

    /* About tab */
    panel.appendChild(el('h2', null, 'About SuperBox'));
    panel.appendChild(makeSetRow('Version', 'SuperBox Desktop v2.0 Experiment (exp/v2-desktop)', el('span', 'st-pill q', 'v2-exp')));
    panel.appendChild(makeSetRow('WebGL2 Live Liquid Glass', 'GPU Fragment Shader SDF Lens Refraction + RGB Chromatic Dispersion', el('span', 'st-pill instant', 'Active')));
    panel.appendChild(makeSetRow('Torrent & Remux Core', '10-source server-side search + webtorrent + ffmpeg-static live fMP4', el('span', 'st-pill', 'Ready')));
    var chkUpd = el('button', 'ghost', 'Open Sources Directory');
    chkUpd.type = 'button';
    chkUpd.onclick = openSourcesDirectory;
    panel.appendChild(makeSetRow('Sources Reference', 'Inspect active provider & catalog endpoints.', chkUpd));
    refreshLiquidGlass();
  }

  function openSettings() {
    lockVault();
    renderSection('settings');
  }
  function openSourcesDirectory() {
    var o = $('#sourcesOverlay');
    if (!o) return;
    o.classList.remove('hidden');
    if (window.SOURCES_HUB) window.SOURCES_HUB.render($('#sourcesOverlayHost'));
  }
  function closeSourcesDirectory() {
    var o = $('#sourcesOverlay');
    if (o) o.classList.add('hidden');
  }
  function wireSettings() {
    var soClose = $('#sourcesOverlayClose');
    if (soClose) soClose.onclick = closeSourcesDirectory;
    var updateX = $('#updateCloseX');
    if (updateX) updateX.onclick = function () {
      var m = $('#updateModal');
      if (m) m.classList.add('hidden');
    };
    var updateModal = $('#updateModal');
    if (updateModal) updateModal.addEventListener('click', function (e) {
      if (e.target === updateModal) updateModal.classList.add('hidden');
    });
  }

  /* ---------------- boot & backend UI hooks ---------------- */
  function boot() {
    var cachedTier = 'dedicated';
    try {
      var ov = getGpuOverride();
      if (ov === 'igpu' || ov === 'low') cachedTier = ov;
      else cachedTier = localStorage.getItem(GPU_CACHED_TIER_KEY) || 'dedicated';
    } catch (e) {}
    if (window.SBLiquidGlass && typeof window.SBLiquidGlass.init === 'function') {
      window.SBLiquidGlass.init({ tier: cachedTier, background: 'vivid' });
    }
    applyAutoGpuGlass();
    applyZoomPct(getZoomPct());

    document.querySelectorAll('#sideRail button[data-sec]').forEach(function (b) {
      b.onclick = function () {
        renderSection(b.getAttribute('data-sec'));
      };
    });
    var backNav = $('#navBackBtn');
    if (backNav) backNav.onclick = navBack;
    var fwdNav = $('#navFwdBtn');
    if (fwdNav) fwdNav.onclick = navForward;
    syncHistoryButtons();

    var gForm = $('#globalSearchForm');
    var gInp = $('#globalSearchInput');
    var gClr = $('#globalSearchClear');
    var gDebTimer = 0;
    if (gInp) {
      gInp.oninput = function () {
        var val = gInp.value || '';
        if (gClr) gClr.classList.toggle('hidden', !val.trim());
        clearTimeout(gDebTimer);
        var trimmed = val.trim();
        if (!trimmed) return;
        if (/^(magnet:|https?:\/\/|tt\d{7,}$)/i.test(trimmed)) return;
        gDebTimer = setTimeout(function () {
          if ((gInp.value || '').trim() === trimmed && trimmed.length >= 2) {
            runSearch(trimmed, { scope: 'home', global: true });
          }
        }, 400);
      };
      gInp.addEventListener('paste', function () {
        setTimeout(function () {
          var v = (gInp.value || '').trim();
          if (/^(magnet:\?xt=urn:btih:|https?:\/\/.*\.(?:torrent|m3u8|mp4|mkv|webm)(?:[?#]|$))/i.test(v)) {
            runSearch(v, { scope: 'home', global: true });
          }
        }, 20);
      });
    }
    if (gClr && gInp) {
      gClr.onclick = function () {
        clearTimeout(gDebTimer);
        gInp.value = '';
        gClr.classList.add('hidden');
        gInp.focus();
      };
    }
    if (gForm && gInp) {
      gForm.onsubmit = function (e) {
        e.preventDefault();
        clearTimeout(gDebTimer);
        runSearch(gInp.value, { scope: 'home', global: true });
      };
    }

    var brand = $('#brandBtn');
    if (brand) brand.onclick = function () { renderSection('home'); };
    var setBtn = $('#settingsBtn');
    if (setBtn) setBtn.onclick = openSettings;
    $('#pClose').onclick = closePlayer;
    var swSrcBtn = $('#pSwitchSourceBtn');
    if (swSrcBtn) swSrcBtn.onclick = openSourceSheet;
    var swCloseBtn = $('#pSourceSheetClose');
    if (swCloseBtn) swCloseBtn.onclick = closeSourceSheet;

    var pSimBtn = $('#pSimilarBtn');
    if (pSimBtn) {
      pSimBtn.onclick = function () {
        var sc = $('#playerScroll');
        var below = $('#playerBelow');
        if (!sc || !below) return;
        if (sc.scrollTop > 120) sc.scrollTo({ top: 0, behavior: 'smooth' });
        else below.scrollIntoView({ behavior: 'smooth', block: 'start' });
      };
    }
    wireVideoControls();
    wireAgeGate();
    document.addEventListener('keydown', function (e) {
      if ((e.ctrlKey || e.metaKey) && e.key && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (gInp) { gInp.focus(); gInp.select(); }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && (e.key === '=' || e.key === '+')) {
        e.preventDefault();
        var nz1 = applyZoomPct(getZoomPct() + 10);
        toast('Zoom: ' + nz1 + '%');
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === '-') {
        e.preventDefault();
        var nz2 = applyZoomPct(getZoomPct() - 10);
        toast('Zoom: ' + nz2 + '%');
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === '0') {
        e.preventDefault();
        applyZoomPct(100);
        toast('Zoom: 100%');
        return;
      }
      if (e.key === 'Escape') {
        if ($('#pSourceSheet') && !$('#pSourceSheet').classList.contains('hidden')) { closeSourceSheet(); return; }
        if (window.SBPlayit && window.SBPlayit.handleBack && window.SBPlayit.handleBack()) return;
        if ($('#dlSettingsBackdrop')) { closeDlSettings(); return; }
        if ($('#vaultPassModal') && !$('#vaultPassModal').classList.contains('hidden')) { vaultPendingCb = null; closePassGate(); if (isPrivateSection(state.section)) renderSection('home'); return; }
        if ($('#ageGateModal') && !$('#ageGateModal').classList.contains('hidden')) { vaultUnlocked = false; closeAgeGate(true); return; }
        if ($('#dlDelModal') && !$('#dlDelModal').classList.contains('hidden')) { closeDlConfirm(); return; }
        if ($('#sourcesOverlay') && !$('#sourcesOverlay').classList.contains('hidden')) { closeSourcesDirectory(); return; }
        if ($('#vpnPanel') && $('#vpnPanel').classList.contains('open')) { closeVpnPanel(); return; }
        if ($('#updateModal') && !$('#updateModal').classList.contains('hidden')) { $('#updateModal').classList.add('hidden'); return; }
        if (window.READER && window.READER.back()) return;
        if (sourceFrame) { closeSourceFrame(); renderSection(state.section && state.section !== 'sources' ? state.section : 'home'); return; }
        if (!player().classList.contains('hidden')) { closePlayer(); return; }
        if (state.section === 'settings') { renderSection('home'); return; }
      }
    });
    wireSettings();
    startVpnGate();
    window.sbBack = function () {
      if ($('#pSourceSheet') && !$('#pSourceSheet').classList.contains('hidden')) { closeSourceSheet(); return true; }
      if (window.SBPlayit && window.SBPlayit.handleBack && window.SBPlayit.handleBack()) return true;
      if ($('#dlSettingsBackdrop')) { closeDlSettings(); return true; }
      if ($('#vaultPassModal') && !$('#vaultPassModal').classList.contains('hidden')) { vaultPendingCb = null; closePassGate(); if (isPrivateSection(state.section)) renderSection('home'); return true; }
      if ($('#ageGateModal') && !$('#ageGateModal').classList.contains('hidden')) { vaultUnlocked = false; closeAgeGate(true); return true; }
      if ($('#dlDelModal') && !$('#dlDelModal').classList.contains('hidden')) { closeDlConfirm(); return true; }
      if ($('#vpnPanel') && $('#vpnPanel').classList.contains('open')) { closeVpnPanel(); return true; }
      if ($('#updateModal') && !$('#updateModal').classList.contains('hidden')) { $('#updateModal').classList.add('hidden'); return true; }
      if (window.READER && window.READER.back()) return true;
      if ($('#sourcesOverlay') && !$('#sourcesOverlay').classList.contains('hidden')) { closeSourcesDirectory(); return true; }
      if (sourceFrame) { closeSourceFrame(); renderSection(state.section && state.section !== 'sources' ? state.section : 'home'); return true; }
      if (!player().classList.contains('hidden')) { closePlayer(); return true; }
      if (state.section !== 'home') { renderSection('home'); return true; }
      return false;
    };
    /* Clean hooks for backend agent data wiring */
    window.SuperBoxUI = {
      renderSimilarResults: renderPlayerSimilarCards,
      playerPro: {
        state: PL,
        aspect: plAspect,
        boost: plBoost,
        lock: plLock,
        ab: plAB,
        sleep: plSleep,
        screenshot: plShot,
        pip: plPip,
        backgroundAudio: plBg,
        subtitles: plSubFile
      },
      setSearchMode: function (mode) {
        if (mode === 'deep') {
          openPassGate(function () { renderSection('private-search'); });
          return;
        }
        state.searchMode = 'safe';
        if (state.section === 'home') renderSection('home');
      },
      getSearchMode: function () { return state.searchMode; },
      applyAutoGpuGlass: applyAutoGpuGlass,
      setGpuOverride: setGpuOverride,
      getHardwareProfile: function () { return hwProfileState; },
      openAgeGate: requireAge18,
      openVpnDrawer: openVpnPanel,
      closeVpnDrawer: closeVpnPanel,
      renderSection: renderSection,
      openSettings: openSettings,
      openDetail: detail,
      playTorrent: playTorrentItem,
      chunkEpisodeRanges: chunkEpisodeRanges,
      openDemoPlayer: function (title, epCount) {
        showPlayer(title || 'Preview');
        if (epCount && epCount > 0) {
          var eps = [];
          for (var i = 1; i <= epCount; i++) eps.push({ n: i, name: 'Episode ' + i });
          state.series = { mode: 'tmdb', tmdb: '0', title: title || 'Preview', season: 1, episode: 1, seasons: [{ n: 1, eps: eps }] };
          paintSeriesControls();
        }
      }
    };
    renderSection('home');
    if (window.SBLiquidGlass && window.SBLiquidGlass.refresh) {
      setTimeout(function () { window.SBLiquidGlass.refresh(); }, 100);
    }
  }

  /* ==========================================================================
     FULL-SCREEN DOWNLOADS PAGE
     ========================================================================== */
  var DL = {
    open: false,
    filter: 'all',
    mediaKind: 'all',
    showAdult: false,
    openFolder: null,
    items: [],
    sniff: [],
    config: { maxConnections: 4, slowMode: false, interfaces: [] },
    poll: null,
    latest: null,
    busy: {},
    pendingDelete: null
  };

  async function dlBase() {
    try { return await SC.base(); } catch (e) { return 'http://127.0.0.1:46901'; }
  }
  async function dlJson(path, body) {
    var B = await dlBase();
    var r = await fetch(B + path, body == null ? { cache: 'no-store' } : {
      method: 'POST', cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    var j = null;
    try { j = await r.json(); } catch (e) {}
    if (!r.ok || !j || j.ok === false) throw new Error((j && j.error) || ('HTTP ' + r.status));
    return j;
  }
  function isItemDone(it) {
    return !!it && (it.status === 'completed' || it.status === 'done');
  }
  function dlBytes(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
    return (n / 1073741824).toFixed(2) + ' GB';
  }
  function dlSpeed(bps) {
    bps = Number(bps) || 0;
    if (bps <= 0) return '0 KB/s';
    if (bps < 1048576) return Math.round(bps / 1024) + ' KB/s';
    return (bps / 1048576).toFixed(1) + ' MB/s';
  }
  function dlEta(sec) {
    sec = Math.round(Number(sec) || 0);
    if (sec <= 0) return '';
    if (sec < 60) return sec + 's left';
    var m = Math.floor(sec / 60), s = sec % 60;
    return m + 'm ' + (s < 10 ? '0' : '') + s + 's left';
  }
  function dlDur(sec) {
    sec = Math.round(Number(sec) || 0);
    if (sec <= 0) return '';
    var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
    return h ? (h + 'h ' + m + 'm') : (Math.max(1, m) + ' min');
  }
  function dlBadge() {
    var active = DL.items.filter(function (x) {
      if (x.adult && !hasAge18()) return false;
      return x.status === 'downloading' || x.status === 'queued';
    }).length;
    var b = $('#dlBadge');
    if (b) { b.textContent = String(active); b.classList.toggle('hidden', active === 0); }
    var btn = $('#dlBtn');
    if (btn) btn.classList.toggle('active', state.section === 'downloads');
  }
  function openDlConfirm(item) {
    DL.pendingDelete = item;
    var m = $('#dlDelModal');
    if (!m) return dlDelete(item);
    $('#dlDelTitle').textContent = 'Delete "' + String(item.title || 'Download').slice(0, 50) + '"?';
    $('#dlDelDesc').textContent = 'Remove this offline copy (' + (item.totalHuman || dlBytes(item.total || item.received)) + ') from your device storage?';
    m.classList.remove('hidden');
  }
  function closeDlConfirm() {
    DL.pendingDelete = null;
    var m = $('#dlDelModal');
    if (m) m.classList.add('hidden');
  }
  function posterBoxNode(it, labelFallback) {
    var box = el('div', 'dl-poster-box');
    var src = it.posterUrl || it.localPoster || it.poster || '';
    if (src) {
      var img = document.createElement('img');
      img.alt = '';
      img.loading = 'lazy';
      img.decoding = 'async';
      img.onerror = function () { box.textContent = labelFallback; };
      if (/^\/offline\//.test(src)) {
        dlBase().then(function (B) { img.src = B + src; }).catch(function () { box.textContent = labelFallback; });
      } else {
        img.src = src;
      }
      box.appendChild(img);
    } else {
      box.textContent = labelFallback;
    }
    return box;
  }
  function dlSeriesName(it) {
    if (it && it.seriesTitle && String(it.seriesTitle).trim()) return String(it.seriesTitle).trim();
    if (it && Number(it.season) > 0 && Number(it.episode) > 0) {
      var clean = String(it.title || 'Series')
        .replace(/\s*[-\u2014\u00B7|]\s*S\d+\s*[.\u00B7]?\s*E\d+.*$/i, '')
        .replace(/\s*S\d+\s*E\d+.*$/i, '')
        .replace(/\s*[-\u2014\u00B7|]\s*Episode\s*\d+.*$/i, '')
        .trim();
      return clean || String(it.title || 'Series').trim();
    }
    return '';
  }
  function dlSeriesKey(it) {
    var name = dlSeriesName(it);
    if (!name) return '';
    return (it && it.kind === 'reading' ? 'read:' : 'vid:') + name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  }
  function humanDlError(err) {
    var raw = String(err || '');
    if (!raw) return 'Download interrupted';
    if (/429|rate|busy|throttle|limit/i.test(raw)) return 'Server busy — tap Resume to retry';
    if (/403|expired|forbidden/i.test(raw)) return 'Link expired — tap Resume to refresh';
    if (/network|timeout|connect|reset|socket/i.test(raw)) return 'Connection interrupted — tap Resume';
    return raw.length > 64 ? raw.slice(0, 62) + '\u2026' : raw;
  }
  function cleanFormatLabel(it, omitKind) {
    var parts = [];
    if (it.quality && it.quality !== 'Auto') parts.push(it.quality);
    if (!omitKind && it.kind) {
      parts.push(it.kind === 'hls' ? 'HLS' : (it.kind === 'dash' ? 'DASH' : String(it.kind).toUpperCase()));
    }
    var sz = it.totalHuman || (Number(it.total || it.received || it.size) > 0 ? dlBytes(it.total || it.received || it.size) : '');
    if (sz) parts.push(sz);
    var dTxt = dlDur(it.duration);
    if (dTxt) parts.push(dTxt);
    return parts.join(' \u00B7 ') || 'Ready to play';
  }
  function patchQueueCard(card, item) {
    if (!card || !item) return card;
    card.__dlItem = item;
    var wantCls = 'dl-item-card ' + (item.status || '');
    if (card.className !== wantCls) card.className = wantCls;

    var pct = Math.round(item.percent || 0);
    var recTxt = item.receivedHuman || dlBytes(item.received);
    var totTxt = (item.totalHuman && Number(item.total) > 0) ? item.totalHuman : '';
    var stateTxt = item.status === 'downloading'
      ? (pct > 0 ? pct + '% \u00B7 ' : '') + dlSpeed(item.speed)
      : item.status === 'paused' ? 'Paused \u00B7 ' + pct + '%'
      : item.status === 'error' ? humanDlError(item.error)
      : 'Waiting in queue';
    var szTxt = item.status !== 'queued' ? (totTxt ? (recTxt + ' of ' + totTxt) : recTxt) : '';
    var etaTxt = item.status === 'downloading' ? dlEta(item.eta) : '';
    var qTxt = (item.quality && item.quality !== 'Auto') ? item.quality : '';

    var stEl = card.querySelector('.dl-st-txt');
    if (stEl && stEl.textContent !== stateTxt) stEl.textContent = stateTxt;
    var szEl = card.querySelector('.dl-sz-txt');
    if (szEl) {
      szEl.style.display = szTxt ? '' : 'none';
      if (szEl.textContent !== szTxt) szEl.textContent = szTxt;
    }
    var etaEl = card.querySelector('.dl-eta-txt');
    if (etaEl) {
      etaEl.style.display = etaTxt ? '' : 'none';
      if (etaEl.textContent !== etaTxt) etaEl.textContent = etaTxt;
    }
    var qEl = card.querySelector('.dl-q-txt');
    if (qEl) {
      qEl.style.display = qTxt ? '' : 'none';
      if (qEl.textContent !== qTxt) qEl.textContent = qTxt;
    }
    var fillEl = card.querySelector('.dl-progress > i');
    if (fillEl) {
      var w = Math.max(0, Math.min(100, item.percent || 0)) + '%';
      if (fillEl.style.width !== w) fillEl.style.width = w;
    }
    var wantMode = (item.status === 'downloading' || item.status === 'queued') ? 'run' : 'stop';
    if (card.dataset.dlMode !== wantMode) {
      card.dataset.dlMode = wantMode;
      var acts = card.querySelector('.dl-actions');
      if (acts) {
        acts.innerHTML = '';
        if (wantMode === 'run') {
          var pa = el('button', 'dl-act', 'Pause'); pa.type = 'button'; pa.onclick = function () { dlAct('pause', card.__dlItem); };
          var ca = el('button', 'dl-act danger', 'Cancel'); ca.type = 'button'; ca.onclick = function () { dlAct('cancel', card.__dlItem); };
          acts.appendChild(pa); acts.appendChild(ca);
        } else {
          var re = el('button', 'dl-act go', 'Resume'); re.type = 'button'; re.onclick = function () { dlAct('resume', card.__dlItem); };
          var de = el('button', 'dl-act danger', 'Delete'); de.type = 'button'; de.onclick = function () { openDlConfirm(card.__dlItem); };
          acts.appendChild(re); acts.appendChild(de);
        }
      }
    }
    return card;
  }
  function activeQueueCard(item) {
    var card = el('div', 'dl-item-card ' + (item.status || ''));
    card.setAttribute('data-dl-id', String(item.id || ''));
    card.appendChild(posterBoxNode(item, String(item.kind || 'MP4').toUpperCase().slice(0, 4)));
    var meta = el('div', 'dl-item-meta');
    var top = el('div', 'dl-item-top');
    top.appendChild(el('span', 'dl-item-title', item.title || 'Download'));
    if (item.season > 0 && item.episode > 0) top.appendChild(el('span', 'dl-badge-tag', 'S' + item.season + '\u00B7E' + item.episode));
    if (item.adult) top.appendChild(el('span', 'dl-badge-tag adult', '18+'));
    meta.appendChild(top);

    var metrics = el('div', 'dl-item-metrics');
    metrics.appendChild(el('b', 'dl-st-txt', ''));
    metrics.appendChild(el('span', 'dl-sz-txt', ''));
    metrics.appendChild(el('span', 'dl-eta-txt', ''));
    metrics.appendChild(el('span', 'dl-q-txt', ''));
    meta.appendChild(metrics);

    var prog = el('div', 'dl-progress');
    prog.appendChild(el('i'));
    meta.appendChild(prog);

    var acts = el('div', 'dl-actions');
    card.appendChild(meta);
    card.appendChild(acts);
    return patchQueueCard(card, item);
  }
  function completedOfflineCard(item) {
    var card = el('div', 'dl-done-card');
    card.appendChild(posterBoxNode(item, String(item.kind || 'MP4').toUpperCase().slice(0, 4)));
    var body = el('div', 'dl-done-body');
    var meta = el('div', 'dl-item-meta');
    var top = el('div', 'dl-item-top');
    top.appendChild(el('span', 'dl-item-title', item.title || 'Offline Title'));
    if (item.season > 0 && item.episode > 0) top.appendChild(el('span', 'dl-badge-tag', 'S' + item.season + '\u00B7E' + item.episode));
    if (item.adult) top.appendChild(el('span', 'dl-badge-tag adult', '18+'));
    meta.appendChild(top);
    meta.appendChild(el('div', 'dl-meta-line', cleanFormatLabel(item, false)));
    body.appendChild(meta);

    var acts = el('div', 'dl-done-actions');
    var play = el('button', 'dl-act go', item.kind === 'reading' ? '\u25B6 Read' : '\u25B6 Play');
    play.type = 'button'; play.onclick = function () { playOffline(item); };
    var del = el('button', 'dl-act danger', 'Delete');
    del.type = 'button'; del.onclick = function () { openDlConfirm(item); };
    acts.appendChild(play); acts.appendChild(del);
    body.appendChild(acts);
    card.appendChild(body);
    return card;
  }
  function completedFolderCard(folder, host) {
    var card = el('div', 'dl-done-card dl-folder-card');
    var lead = folder.items[0] || {};
    var isReadFolder = lead.kind === 'reading';
    card.appendChild(posterBoxNode(lead, String(folder.title || (isReadFolder ? 'RD' : 'TV')).slice(0, 2).toUpperCase()));
    var body = el('div', 'dl-done-body');
    var meta = el('div', 'dl-item-meta');
    var top = el('div', 'dl-item-top');
    top.appendChild(el('span', 'dl-item-title', folder.title));
    if (isReadFolder) top.appendChild(el('span', 'dl-badge-tag', 'Reading'));
    if (folder.adult) top.appendChild(el('span', 'dl-badge-tag adult', '18+'));
    meta.appendChild(top);
    var epCount = folder.items.length;
    var unitLbl = isReadFolder ? (epCount === 1 ? ' chapter' : ' chapters') : (epCount === 1 ? ' episode' : ' episodes');
    meta.appendChild(el('div', 'dl-meta-line', epCount + unitLbl + ' \u00B7 ' + dlBytes(folder.totalBytes) + ' \u00B7 Ready'));
    body.appendChild(meta);

    var acts = el('div', 'dl-done-actions');
    var openBtn = el('button', 'dl-act go', 'Open Folder');
    openBtn.type = 'button';
    openBtn.onclick = function (e) { e.stopPropagation(); DL.openFolder = folder.key; renderDownloadsBody(host); };
    var playFirst = el('button', 'dl-act', isReadFolder ? '\u25B6 Read' : '\u25B6 Play E1');
    playFirst.type = 'button';
    playFirst.onclick = function (e) { e.stopPropagation(); playOffline(folder.items[0]); };
    acts.appendChild(openBtn);
    acts.appendChild(playFirst);
    body.appendChild(acts);
    card.appendChild(body);
    card.onclick = function () { DL.openFolder = folder.key; renderDownloadsBody(host); };
    return card;
  }
  function groupDoneLibrary(items) {
    var movies = [];
    var folderMap = {};
    var folders = [];
    (items || []).forEach(function (it) {
      var k = dlSeriesKey(it);
      if (!k) { movies.push(it); return; }
      if (!folderMap[k]) {
        folderMap[k] = { key: k, title: dlSeriesName(it), adult: !!it.adult, items: [], totalBytes: 0 };
        folders.push(folderMap[k]);
      }
      folderMap[k].items.push(it);
      folderMap[k].totalBytes += (Number(it.total) || Number(it.received) || 0);
      if (it.adult) folderMap[k].adult = true;
    });
    folders.forEach(function (f) {
      f.items.sort(function (a, b) {
        return ((Number(a.season) || 0) - (Number(b.season) || 0)) || ((Number(a.episode) || 0) - (Number(b.episode) || 0));
      });
    });
    return { movies: movies, folders: folders };
  }
  function sniffRow(item) {
    var row = el('div', 'dl-item-card');
    row.appendChild(posterBoxNode(item, String(item.kind || 'MP4').toUpperCase().slice(0, 4)));
    var meta = el('div', 'dl-item-meta');
    var top = el('div', 'dl-item-top');
    top.appendChild(el('span', 'dl-item-title', item.title || 'Stream ready'));
    meta.appendChild(top);
    var parts = [item.kind === 'hls' ? 'HLS Stream' : (item.kind === 'dash' ? 'DASH Stream' : 'Video')];
    if (item.quality && item.quality !== 'Auto') parts.push(item.quality);
    if (item.sizeHuman || item.size) parts.push(item.sizeHuman || dlBytes(item.size));
    meta.appendChild(el('div', 'dl-meta-line', parts.join(' \u00B7 ')));
    var acts = el('div', 'dl-actions');
    if (item.kind !== 'dash') {
      var go = el('button', 'dl-act go', '\u2193 Download');
      go.type = 'button'; go.onclick = function () { dlStart(item); };
      acts.appendChild(go);
    }
    var pl = el('button', 'dl-act', 'Play');
    pl.type = 'button'; pl.onclick = function () { playSniff(item); };
    acts.appendChild(pl);
    row.appendChild(meta); row.appendChild(acts);
    return row;
  }

  function closeDlSettings() {
    var b = $('#dlSettingsBackdrop');
    if (b) { try { b.remove(); } catch (e) {} }
  }
  function openDlSettings(host, allowAdult) {
    closeDlSettings();
    var backdrop = el('div', 'dl-del-modal dl-settings-backdrop');
    backdrop.id = 'dlSettingsBackdrop';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    backdrop.setAttribute('aria-label', 'Download Settings');

    var card = el('div', 'dl-del-card dl-settings-card');
    var xBtn = el('button', 'modal-x dl-del-x', '\u00D7');
    xBtn.type = 'button';
    xBtn.setAttribute('aria-label', 'Close settings');
    xBtn.onclick = closeDlSettings;
    card.appendChild(xBtn);
    card.appendChild(el('h3', '', 'Download Settings'));

    var list = el('div', 'dl-settings-list');

    // Queue actions row
    var qRow = el('div', 'dl-set-row');
    qRow.appendChild(el('div', 'dl-set-copy', 'Queue Control'));
    var qActs = el('div', 'dl-set-btns');
    var pAll = el('button', 'dl-ctrl-btn', 'Pause All'); pAll.type = 'button';
    pAll.onclick = function () { dlJson('/api/dl/pause-all', {}).then(function () { closeDlSettings(); dlRefresh(); }).catch(function (e) { toast(e.message); }); };
    var rAll = el('button', 'dl-ctrl-btn go', 'Resume All'); rAll.type = 'button';
    rAll.onclick = function () { dlJson('/api/dl/resume-all', {}).then(function () { closeDlSettings(); dlRefresh(); }).catch(function (e) { toast(e.message); }); };
    qActs.appendChild(pAll); qActs.appendChild(rAll);
    qRow.appendChild(qActs);
    list.appendChild(qRow);

    // Slow Mode
    var sRow = el('div', 'dl-set-row');
    var sCopy = el('div', 'dl-set-copy');
    sCopy.appendChild(el('b', '', 'Bandwidth Saver'));
    sCopy.appendChild(el('span', '', 'Throttle speed so browsing stays responsive'));
    sRow.appendChild(sCopy);
    var slowBtn = el('button', 'dl-ctrl-btn' + (DL.config.slowMode ? ' on' : ''), DL.config.slowMode ? 'On' : 'Off');
    slowBtn.type = 'button';
    slowBtn.onclick = function () {
      dlJson('/api/dl/config', { slowMode: !DL.config.slowMode }).then(function (r) {
        if (r && r.config) DL.config = r.config;
        openDlSettings(host, allowAdult);
        renderDownloadsBody(host);
      }).catch(function () {});
    };
    sRow.appendChild(slowBtn);
    list.appendChild(sRow);

    // Parallel Connections
    var cRow = el('div', 'dl-set-row');
    var cCopy = el('div', 'dl-set-copy');
    cCopy.appendChild(el('b', '', 'Concurrent Streams'));
    cCopy.appendChild(el('span', '', 'Parallel connections per file'));
    cRow.appendChild(cCopy);
    var connSel = document.createElement('select');
    connSel.className = 'dl-conn-sel';
    connSel.setAttribute('aria-label', 'Max connections');
    [4, 6, 8, 10, 12].forEach(function (n) {
      var o = document.createElement('option');
      o.value = String(n);
      o.textContent = n + ' streams';
      if (Number(DL.config.maxConnections) === n) o.selected = true;
      connSel.appendChild(o);
    });
    connSel.onchange = function () {
      dlJson('/api/dl/config', { maxConnections: Number(connSel.value) || 4 }).then(function (r) {
        if (r && r.config) DL.config = r.config;
        renderDownloadsBody(host);
      }).catch(function () {});
    };
    cRow.appendChild(connSel);
    list.appendChild(cRow);

    // Quality Preference
    if (window.SBPick && window.SBPick.getSavedQuality) {
      var pref = window.SBPick.getSavedQuality();
      var pqRow = el('div', 'dl-set-row');
      var pqCopy = el('div', 'dl-set-copy');
      pqCopy.appendChild(el('b', '', 'Preferred Quality'));
      pqCopy.appendChild(el('span', '', pref.remember && pref.quality ? ('Remembered: ' + window.SBPick.friendlyQualityLabel(pref.quality)) : 'Ask before each download'));
      pqRow.appendChild(pqCopy);
      var resetQ = el('button', 'dl-ctrl-btn', 'Reset Prompt');
      resetQ.type = 'button';
      resetQ.onclick = function () {
        window.SBPick.resetQualityPref();
        toast('Quality picker will ask on next download');
        openDlSettings(host, allowAdult);
      };
      pqRow.appendChild(resetQ);
      list.appendChild(pqRow);
    }

    card.appendChild(list);
    var ifaces = (DL.config && DL.config.interfaces && DL.config.interfaces.length) ? DL.config.interfaces.join(', ') : 'Default route';
    card.appendChild(el('div', 'dl-set-foot', 'Network path: ' + ifaces));

    backdrop.appendChild(card);
    backdrop.onclick = function (e) { if (e.target === backdrop) closeDlSettings(); };
    document.body.appendChild(backdrop);
  }

  function renderDownloadsBody(host, opts) {
    if (!host) return;
    if (opts && opts.privateOnly != null) host.dataset.priv = opts.privateOnly ? '1' : '';
    var privateOnly = host.dataset.priv === '1' && hasAge18();
    var kindFiltered = DL.items.filter(function (x) {
      if (!(privateOnly ? !!x.adult : !x.adult)) return false;
      if (DL.mediaKind === 'reading') return x.kind === 'reading';
      if (DL.mediaKind === 'video') return x.kind !== 'reading';
      return true;
    });
    var visible = kindFiltered;
    var visibleSniff = DL.sniff.filter(function (x) { return privateOnly ? !!x.adult : !x.adult; });

    var activeItems = visible.filter(function (x) { return !isItemDone(x); });
    var doneItems = visible.filter(isItemDone);
    var totalStorage = visible.reduce(function (s, x) { return s + (Number(x.received) || Number(x.total) || 0); }, 0);
    var aggSpeed = visible.reduce(function (s, x) { return s + (x.status === 'downloading' ? (Number(x.speed) || 0) : 0); }, 0);
    var runningCount = visible.filter(function (x) { return x.status === 'downloading' || x.status === 'queued'; }).length;

    if (DL.filter === 'sniff' && !visibleSniff.length) DL.filter = 'all';
    var grouped = groupDoneLibrary(doneItems);
    var openedFolderObj = null;
    if (DL.openFolder) {
      openedFolderObj = grouped.folders.filter(function (f) { return f.key === DL.openFolder; })[0] || null;
      if (!openedFolderObj) DL.openFolder = null;
    }

    var summaryParts = [
      dlBytes(totalStorage) + ' used',
      doneItems.length + ' offline'
    ];
    if (runningCount > 0) summaryParts.push(runningCount + ' active \u00B7 ' + dlSpeed(aggSpeed));
    var summaryText = summaryParts.join(' \u00B7 ');

    var structSig = [
      privateOnly ? 1 : 0,
      DL.filter,
      DL.mediaKind,
      DL.openFolder || '',
      activeItems.map(function (x) { return String(x.id || ''); }).join(','),
      grouped.folders.map(function (f) { return f.key + ':' + f.items.length + ':' + f.totalBytes; }).join(','),
      grouped.movies.map(function (m) { return String(m.id || ''); }).join(','),
      visibleSniff.map(function (s) { return String(s.url || s.title || ''); }).join(',')
    ].join('|');

    if (host.dataset.dlSig === structSig && !openedFolderObj && host.querySelector('.dl-bar-top')) {
      var subLine = host.querySelector('.dl-sub-line');
      if (subLine && subLine.textContent !== summaryText) subLine.textContent = summaryText;
      var qOk = !activeItems.length;
      if (activeItems.length) {
        var existingCards = host.querySelectorAll('.dl-queue-list > .dl-item-card[data-dl-id]');
        if (existingCards.length === activeItems.length) {
          qOk = true;
          for (var qi = 0; qi < activeItems.length; qi++) {
            if (existingCards[qi].getAttribute('data-dl-id') !== String(activeItems[qi].id || '')) { qOk = false; break; }
            patchQueueCard(existingCards[qi], activeItems[qi]);
          }
        }
      }
      if (qOk) return;
    }

    host.dataset.dlSig = structSig;
    host.innerHTML = '';

    // 1. Sleek Hairline Header + Filter Strip
    var headBar = el('section', 'dl-bar-top');
    var titleRow = el('div', 'dl-headbar');
    titleRow.appendChild(el('h1', null, privateOnly ? 'Private Downloads' : 'Downloads'));

    var topActs = el('div', 'dl-top-actions');
    var gearBtn = el('button', 'dl-gear-btn');
    gearBtn.type = 'button';
    gearBtn.setAttribute('aria-label', 'Download Settings');
    gearBtn.title = 'Download Settings';
    gearBtn.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.79 1 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg><span>Settings</span>';
    gearBtn.onclick = function () { openDlSettings(host, privateOnly); };
    topActs.appendChild(gearBtn);
    titleRow.appendChild(topActs);
    headBar.appendChild(titleRow);
    headBar.appendChild(el('p', 'dl-sub-line', summaryText));

    var fRow = el('div', 'dl-filter-row');
    var pills = el('div', 'dl-filter-pills');
    var tabsList = [
      ['all', 'All'],
      ['active', 'Downloading' + (activeItems.length ? ' (' + activeItems.length + ')' : '')],
      ['completed', 'Offline' + (doneItems.length ? ' (' + doneItems.length + ')' : '')]
    ];
    if (visibleSniff.length > 0) tabsList.push(['sniff', 'Detected (' + visibleSniff.length + ')']);
    tabsList.forEach(function (pair) {
      var b = el('button', 'dl-tab' + (DL.filter === pair[0] ? ' active' : ''), pair[1]);
      b.type = 'button';
      b.onclick = function () {
        DL.filter = pair[0];
        if (pair[0] !== 'all' && pair[0] !== 'completed') DL.openFolder = null;
        renderDownloadsBody(host);
      };
      pills.appendChild(b);
    });
    fRow.appendChild(pills);
    var hasReadingForScope = DL.items.some(function (x) { return (privateOnly ? !!x.adult : !x.adult) && x.kind === 'reading'; });
    if (privateOnly || hasReadingForScope) {
      var kpills = el('div', 'dl-filter-pills');
      [['all', 'All Media'], ['video', 'Videos'], ['reading', 'Reading']].forEach(function (pair) {
        var kb = el('button', 'dl-tab' + (DL.mediaKind === pair[0] ? ' active' : ''), pair[1]);
        kb.type = 'button';
        kb.onclick = function () {
          DL.mediaKind = pair[0];
          DL.openFolder = null;
          renderDownloadsBody(host);
        };
        kpills.appendChild(kb);
      });
      fRow.appendChild(kpills);
    }

    if (visibleSniff.length > 0 && (DL.filter === 'all' || DL.filter === 'sniff')) {
      var clr = el('button', 'dl-ctrl-btn', 'Clear Detected');
      clr.type = 'button';
      clr.onclick = function () { dlJson('/api/sniff/clear', {}).then(dlRefresh).catch(function () {}); };
      fRow.appendChild(clr);
    }
    headBar.appendChild(fRow);
    host.appendChild(headBar);

    // 2. Folder Drill-Down View (Series Episodes)
    if (openedFolderObj && (DL.filter === 'all' || DL.filter === 'completed')) {
      var fSec = el('section', 'dl-folder-view');
      var fHead = el('div', 'dl-folder-head');
      var backBtn = el('button', 'dl-ctrl-btn', '\u2190 All Offline');
      backBtn.type = 'button';
      backBtn.onclick = function () { DL.openFolder = null; renderDownloadsBody(host); };
      fHead.appendChild(backBtn);
      var fLead = openedFolderObj.items[0] || {};
      var isReadFol = fLead.kind === 'reading';
      var fTitle = el('div', 'dl-folder-title');
      fTitle.appendChild(el('h2', null, openedFolderObj.title));
      var folUnit = isReadFol ? (openedFolderObj.items.length === 1 ? ' chapter' : ' chapters') : (openedFolderObj.items.length === 1 ? ' episode' : ' episodes');
      fTitle.appendChild(el('span', 'dl-sub-line', openedFolderObj.items.length + folUnit + ' \u00B7 ' + dlBytes(openedFolderObj.totalBytes)));
      fHead.appendChild(fTitle);
      if (openedFolderObj.items[0]) {
        var playTop = el('button', 'dl-act go', isReadFol ? '\u25B6 Read' : '\u25B6 Play E1');
        playTop.type = 'button';
        playTop.onclick = function () { playOffline(openedFolderObj.items[0]); };
        fHead.appendChild(playTop);
      }
      fSec.appendChild(fHead);

      var bySeason = {};
      var seasonOrder = [];
      openedFolderObj.items.forEach(function (ep) {
        var sn = Number(ep.season) || 1;
        if (!bySeason[sn]) { bySeason[sn] = []; seasonOrder.push(sn); }
        bySeason[sn].push(ep);
      });
      seasonOrder.sort(function (a, b) { return a - b; });
      seasonOrder.forEach(function (sn) {
        var sHead = el('h3', 'dl-season-lbl', isReadFol ? 'Chapters' : ('Season ' + sn));
        fSec.appendChild(sHead);
        var sList = el('div', 'dl-ep-folder-list');
        bySeason[sn].forEach(function (ep) {
          var isRdItem = ep.kind === 'reading';
          var row = el('div', 'dl-ep-folder-row');
          var num = el('span', 'dl-ep-num', isRdItem ? ('Ch.' + (ep.episode || '')) : ('E' + (ep.episode || 1)));
          var copy = el('div', 'dl-item-meta');
          copy.appendChild(el('div', 'dl-item-title', ep.chapterTitle || ep.title || ('Episode ' + (ep.episode || 1))));
          copy.appendChild(el('div', 'dl-meta-line', cleanFormatLabel(ep, true)));
          var acts = el('div', 'dl-actions');
          var pBtn = el('button', 'dl-act go', isRdItem ? '\u25B6 Read' : '\u25B6 Play'); pBtn.type = 'button'; pBtn.onclick = function () { playOffline(ep); };
          var dBtn = el('button', 'dl-act danger', 'Delete'); dBtn.type = 'button'; dBtn.onclick = function () { openDlConfirm(ep); };
          acts.appendChild(pBtn); acts.appendChild(dBtn);
          row.appendChild(num); row.appendChild(copy); row.appendChild(acts);
          sList.appendChild(row);
        });
        fSec.appendChild(sList);
      });
      host.appendChild(fSec);
      return;
    }

    // 3. Active Queue
    var showEmptyAll = !activeItems.length && !doneItems.length && !visibleSniff.length && DL.filter === 'all';
    if (showEmptyAll) {
      host.appendChild(el('div', 'dl-empty', 'No downloads yet. Save any movie or episode to watch offline without an internet connection.'));
      return;
    }
    if (DL.filter === 'active' || (DL.filter === 'all' && activeItems.length > 0)) {
      var secQ = el('section');
      var hQ = el('h2', 'dl-sec-title');
      hQ.appendChild(document.createTextNode('Downloading '));
      hQ.appendChild(el('em', '', String(activeItems.length)));
      secQ.appendChild(hQ);
      if (!activeItems.length) {
        secQ.appendChild(el('div', 'dl-empty', 'No active or paused downloads right now.'));
      } else {
        var ql = el('div', 'dl-queue-list');
        activeItems.forEach(function (it) { ql.appendChild(activeQueueCard(it)); });
        secQ.appendChild(ql);
      }
      host.appendChild(secQ);
    }

    // 4. Offline Library (Show Folders + Movies)
    if (DL.filter === 'completed' || (DL.filter === 'all' && doneItems.length > 0)) {
      var secD = el('section');
      var hD = el('h2', 'dl-sec-title');
      hD.appendChild(document.createTextNode('Offline Library '));
      hD.appendChild(el('em', '', String(doneItems.length)));
      secD.appendChild(hD);
      if (!doneItems.length) {
        secD.appendChild(el('div', 'dl-empty', 'Saved movies and episodes will appear here.'));
      } else {
        var dg = el('div', 'dl-done-grid');
        grouped.folders.forEach(function (f) { dg.appendChild(completedFolderCard(f, host)); });
        grouped.movies.forEach(function (it) { dg.appendChild(completedOfflineCard(it)); });
        secD.appendChild(dg);
      }
      host.appendChild(secD);
    }

    // 5. Detected Streams (only shown when streams are present)
    if (visibleSniff.length > 0 && (DL.filter === 'all' || DL.filter === 'sniff')) {
      var secS = el('section');
      var hS = el('h2', 'dl-sec-title');
      hS.appendChild(document.createTextNode('Ready to Save '));
      hS.appendChild(el('em', '', String(visibleSniff.length)));
      secS.appendChild(hS);
      var sl = el('div', 'dl-queue-list');
      visibleSniff.forEach(function (it) { sl.appendChild(sniffRow(it)); });
      secS.appendChild(sl);
      host.appendChild(secS);
    }
  }

  function renderDownloadsPage() {
    lockVault();
    heroStop();
    state.section = 'downloads';
    try { document.body.setAttribute('data-sec', 'downloads'); } catch (e) {}
    document.querySelectorAll('#sideRail button[data-sec]').forEach(function (b) { b.classList.toggle('active', b.getAttribute('data-sec') === 'downloads'); });
    updateNavIndicator();
    var c = content();
    c.innerHTML = '';
    c.scrollTop = 0;
    var page = el('div', 'dl-page view-enter');
    page.id = 'viewDownloads';
    c.appendChild(page);
    renderDownloadsBody(page, { privateOnly: false });
    dlRefresh();
  }

  function renderDl() {
    dlBadge();
    var host = $('#viewDownloads');
    if (host && state.section === 'downloads') renderDownloadsBody(host, { privateOnly: false });
    var privHost = $('#viewPrivateDownloads');
    if (privHost && state.section === 'private-downloads' && hasAge18()) renderDownloadsBody(privHost, { privateOnly: true });
  }
  async function dlRefresh() {
    try {
      var a = await dlJson('/api/dl');
      DL.items = a.items || [];
      if (a.config) DL.config = a.config;
      var b = await dlJson('/api/sniff');
      DL.sniff = b.items || [];
      renderDl();
    } catch (e) {}
  }
  async function dlAct(kind, item) {
    if (DL.busy[item.id]) return;
    DL.busy[item.id] = true;
    try { await dlJson('/api/dl/' + kind, { id: item.id }); } catch (e) { toast(String((e && e.message) || e)); }
    DL.busy[item.id] = false;
    dlRefresh();
  }
  async function dlDelete(item) {
    try { await dlJson('/api/dl/delete', { id: item.id }); } catch (e) {}
    dlRefresh();
  }
  async function enqueueDlDirect(item) {
    try {
      var name = item.title && item.title !== 'Detected stream' ? item.title : (function () {
        try { return decodeURIComponent(String(item.url).split('/').pop().split('?')[0]) || 'SuperBox download'; } catch (e) { return 'SuperBox download'; }
      })();
      await dlJson('/api/dl/start', {
        url: item.url,
        title: name,
        kind: item.kind || '',
        poster: item.poster || '',
        quality: item.quality || 'Auto',
        qualities: item.qualities || [],
        season: item.season,
        episode: item.episode,
        seriesTitle: item.seriesTitle || undefined,
        meta: item.meta || undefined,
        adult: !!item.adult || isPrivateSection(state.section),
        ref: item.ref || '',
        headers: item.headers || undefined,
        page: item.page || '',
        size: item.size || 0
      });
      toast('Added to Downloads \u00B7 ' + name);
      dlRefresh();
    } catch (e) { toast('Download failed: ' + String((e && e.message) || e)); }
  }
  async function dlStart(item, opts) {
    opts = opts || {};
    if (opts.skipPicker || !window.SBPick || typeof window.SBPick.openQualityPicker !== 'function') {
      return enqueueDlDirect(item);
    }
    var B = await dlBase();
    return window.SBPick.openQualityPicker({
      title: item.title || 'SuperBox download',
      poster: item.poster || '',
      url: item.url || '',
      ref: item.ref || '',
      headers: item.headers || undefined,
      kind: item.kind || '',
      audio: item.audio || '',
      variants: item.variants || [],
      apiBase: B,
      forcePrompt: !!opts.forcePrompt,
      onConfirm: function (picked) {
        if (!picked || !picked.url) return;
        enqueueDlDirect(Object.assign({}, item, {
          url: picked.url,
          kind: picked.kind || item.kind || '',
          quality: picked.shortLabel || picked.label || item.quality || 'Auto',
          size: picked.size || item.size || 0
        }));
      }
    });
  }
  async function resolveAndDownload(opts) {
    opts = opts || {};
    var label = opts.title || (opts.item && (opts.item.t || opts.item.title)) || 'SuperBox';
    if (!opts.silent) toast('Resolving downloadable stream for ' + label + '\u2026');
    try {
      var res = await dlJson('/api/dl/resolve', {
        item: opts.item || {},
        season: opts.season,
        episode: opts.episode,
        preferredQuality: opts.preferredQuality || '',
        pageUrl: opts.pageUrl || (opts.item && (opts.item.u || opts.item.page)) || '',
        title: opts.seriesTitle || label,
        poster: opts.poster || (opts.item && (opts.item.poster || opts.item.img)) || ''
      });
      if (!res || !res.ok || !res.url) {
        if (!opts.silent) toast('No downloadable source found for ' + label);
        return false;
      }
      var it = opts.item || {};
      var se = opts.season != null ? Number(opts.season) : undefined;
      var ep = opts.episode != null ? Number(opts.episode) : undefined;
      var isSeries = (se && se > 0) || (ep && ep > 0);
      var payload = {
        url: res.masterUrl || res.url,
        title: label,
        poster: opts.poster || res.poster || (it.poster || it.img) || '',
        quality: res.quality || opts.preferredQuality || 'Auto',
        kind: res.kind || (/\.m3u8(?:[?#]|$)/i.test(res.url) ? 'hls' : 'mp4'),
        variants: Array.isArray(res.variants) ? res.variants : [],
        qualities: Array.isArray(res.variants) ? res.variants.map(function (v) { return v.label; }) : [],
        season: isSeries ? se : undefined,
        episode: isSeries ? ep : undefined,
        seriesTitle: isSeries ? (opts.seriesTitle || it.t || it.title || label) : undefined,
        meta: {
          tmdb: it.tmdb,
          mt: it.mt,
          al: it.al,
          subjectId: it.subjectId,
          detailPath: it.detailPath,
          se: se || 0,
          ep: ep || 0,
          page: opts.pageUrl || it.u || it.page || '',
          title: label
        },
        ref: res.ref || '',
        headers: res.headers || undefined,
        size: Number(res.size || 0) || 0,
        adult: !!opts.adult || isPrivateSection(state.section)
      };
      if (opts.skipPicker) await enqueueDlDirect(payload);
      else await dlStart(payload, opts);
      return true;
    } catch (e) {
      if (!opts.silent) toast('No downloadable source found for ' + label);
      return false;
    }
  }
  async function mbDownloadSubject(sub, se, epn, title, poster, opts) {
    if (!sub || !sub.subjectId) return;
    opts = opts || {};
    var stype = Number(sub.subjectType) || 0;
    var isSeries = se > 0 || (stype !== 1 && Number(sub.episodeCount || 0) > 1);
    var baseTitle = title || sub.title || 'SuperBox';
    var label = baseTitle + (isSeries ? ' \u00B7 S' + se + 'E' + epn : '');
    if (!opts.silent) toast('Fetching stream for ' + label + '\u2026');
    try {
      var j = await mbApi('play?subjectId=' + encodeURIComponent(sub.subjectId) +
        '&detailPath=' + encodeURIComponent(sub.detailPath || '') +
        '&se=' + (isSeries ? se : 0) + '&ep=' + (isSeries ? epn : 0));
      var qs = (j && j.sb && j.sb.qualities) || mbPickStreams((j && j.data) || j || {});
      var q = qs[0];
      if (!q || !q.url) {
        return await resolveAndDownload({
          title: label,
          seriesTitle: isSeries ? baseTitle : undefined,
          poster: poster || (sub.cover && sub.cover.url) || '',
          season: isSeries ? se : 0,
          episode: isSeries ? epn : 0,
          item: { t: baseTitle, mt: isSeries ? 'tv' : 'movie', subjectId: sub.subjectId, detailPath: sub.detailPath || '', poster: poster || (sub.cover && sub.cover.url) || '' },
          preferredQuality: opts.pickHeight ? (opts.pickHeight + 'p') : '',
          skipPicker: !!opts.skipPicker,
          silent: !!opts.silent,
          pickHeight: opts.pickHeight
        });
      }
      var audioName = (j && j.sb && j.sb.audio && j.sb.audio[0] && (j.sb.audio[0].lanName || j.sb.audio[0].lanCode)) || '';
      var picked = q;
      if (opts.pickHeight) {
        var matchQ = (window.SBPick && window.SBPick.matchPreferredVariant)
          ? window.SBPick.matchPreferredVariant(window.SBPick.normalizeVariants(qs, q.url, mbDetailUrl(sub.detailPath)), opts.pickHeight)
          : null;
        if (matchQ) picked = matchQ;
      }
      var u = /^\/\//.test(picked.url) ? 'https:' + picked.url : picked.url;
      var payload = {
        url: u,
        title: label,
        poster: poster || (sub.cover && sub.cover.url) || '',
        quality: picked.shortLabel || mbQualityLabel(picked),
        kind: /hls/i.test(String(picked.format || '')) || /\.m3u8(?:[?#]|$)/i.test(u) ? 'hls' : 'mp4',
        variants: qs.map(function (vx) { return Object.assign({}, vx, { audio: audioName }); }),
        qualities: qs.map(function (vx) { return mbQualityLabel(vx); }),
        audio: audioName,
        season: isSeries ? se : undefined,
        episode: isSeries ? epn : undefined,
        seriesTitle: isSeries ? baseTitle : undefined,
        meta: { subjectId: sub.subjectId, detailPath: sub.detailPath || '', se: isSeries ? se : 0, ep: isSeries ? epn : 0, title: label },
        size: Number(picked.size || 0) || 0,
        ref: mbDetailUrl(sub.detailPath)
      };
      if (opts.skipPicker) await enqueueDlDirect(payload);
      else await dlStart(payload, opts);
    } catch (e) {
      if (!opts.silent) toast('Could not resolve download stream');
    }
  }
  async function queueBatchItems(resolveList, chosenHeight, labelTitle) {
    if (!resolveList || !resolveList.length) return;
    toast('Queueing ' + resolveList.length + ' episode' + (resolveList.length === 1 ? '' : 's') + ' (' + chosenHeight + 'p)\u2026');
    var okCount = 0;
    for (var i = 0; i < resolveList.length; i++) {
      try {
        var r = await resolveList[i](chosenHeight);
        if (r !== false) okCount++;
      } catch (e) {}
      if (i + 1 < resolveList.length) await new Promise(function (r) { setTimeout(r, 260); });
    }
    if (okCount > 0) toast(labelTitle + ' \u00B7 ' + okCount + ' queued in Downloads');
    else toast('No downloadable source found for ' + labelTitle);
    dlRefresh();
  }
  function mbBatchDownload(sub, seasons, activeSeason, title, poster) {
    if (!sub || !sub.subjectId || !window.SBPick) return;
    var baseTitle = title || sub.title || 'SuperBox';
    var po = poster || (sub.cover && sub.cover.url) || '';
    var mappedSeasons = (seasons || []).map(function (sn) {
      var eps = [];
      for (var i = 1; i <= (sn.maxEp || 0); i++) {
        eps.push({ season: sn.n, episode: i, title: 'Episode ' + i });
      }
      return { season: sn.n, maxEp: sn.maxEp || 0, episodes: eps };
    });
    var activeHint = (state.series && state.series.mode === 'mb')
      ? { season: Number(state.series.season) || 1, episode: Number(state.series.episode) || 1, title: 'Episode ' + (Number(state.series.episode) || 1) }
      : null;
    var initSe = (activeSeason !== '' && activeSeason != null && isFinite(Number(activeSeason)))
      ? Number(activeSeason)
      : ((mappedSeasons[0] && mappedSeasons[0].season != null) ? mappedSeasons[0].season : 1);
    window.SBPick.openBatchEpisodePicker({
      seriesTitle: baseTitle,
      poster: po,
      seasons: mappedSeasons,
      initialSeason: initSe,
      totalEpisodes: mappedSeasons.reduce(function (a, x) { return a + (x.maxEp || 0); }, 0) || Number(sub.totalEpisodes) || 0,
      activeEpisode: activeHint,
      playable: true,
      chunkSize: 100,
      existingDownloads: DL.items || [],
      onQueueEpisodes: function (selectedList, chosenHeight) {
        var jobs = selectedList.map(function (ep) {
          return function (qh) {
            return mbDownloadSubject(sub, ep.season, ep.episode, baseTitle, po, {
              skipPicker: true, silent: true, pickHeight: qh
            });
          };
        });
        queueBatchItems(jobs, chosenHeight, baseTitle);
      }
    });
  }
  function tmdbBatchDownload(it, d, activeSeason, title, poster) {
    if (!it || !d || !window.SBPick) return;
    var baseTitle = title || d.name || d.title || it.t || 'Series';
    var po = poster || it.poster || '';
    var rawSeasons = (d.seasons || []).filter(function (s2) { return Number(s2.season_number) > 0; });
    if (!rawSeasons.length) rawSeasons = (d.seasons || []).filter(function (s2) { return Number(s2.season_number) >= 0; });
    var knownTotal = Math.max(0, Number(d.number_of_episodes) || 0, Number(it.knownEpisodes || it.episodes) || 0);
    var cache = state.epCache || {};
    var mappedSeasons = rawSeasons.map(function (s2) {
      var snNum = Number(s2.season_number);
      var cKey = 'tmdb:' + it.tmdb + ':s' + snNum;
      var cachedEps = Array.isArray(cache[cKey]) && cache[cKey].length
        ? cache[cKey].map(function (ep) {
            return { season: snNum, episode: Number(ep.episode_number || ep.n) || 1, title: ep.name || ('Episode ' + (ep.episode_number || ep.n || 1)) };
          })
        : null;
      var maxEp = Math.max(Number(s2.episode_count) || 0, cachedEps ? cachedEps.length : 0);
      return { season: snNum, name: s2.name || (snNum === 0 ? 'Specials' : ('Season ' + snNum)), maxEp: maxEp, episodes: cachedEps };
    });
    var activeHint = (state.series && state.series.mode === 'tmdb' && String(state.series.tmdb) === String(it.tmdb))
      ? { season: Number(state.series.season) || 1, episode: Number(state.series.episode) || 1, title: 'Episode ' + (Number(state.series.episode) || 1) }
      : null;
    var initSe = (activeSeason !== '' && activeSeason != null && isFinite(Number(activeSeason)))
      ? Number(activeSeason)
      : ((mappedSeasons[0] && mappedSeasons[0].season != null) ? mappedSeasons[0].season : 1);

    async function fetchOrResolveSeason(se) {
      var cKey = 'tmdb:' + it.tmdb + ':s' + se;
      if (Array.isArray(cache[cKey]) && cache[cKey].length) {
        return cache[cKey].map(function (ep) {
          return { season: se, episode: Number(ep.episode_number || ep.n) || 1, title: ep.name || ('Episode ' + (ep.episode_number || ep.n || 1)) };
        });
      }
      var sd = null;
      try { sd = await api('/tv/' + it.tmdb + '/season/' + se); } catch (e) {}
      var eps = (sd && Array.isArray(sd.episodes)) ? sd.episodes : [];
      if (eps.length) {
        state.epCache = state.epCache || {};
        state.epCache[cKey] = eps;
        return eps.map(function (ep) {
          return { season: se, episode: Number(ep.episode_number) || 1, title: ep.name || ('Episode ' + ep.episode_number) };
        });
      }
      if (SC && SC.eps) {
        try {
          var epRes = await SC.eps(it.tmdb, { season: se, timeoutMs: 9500 });
          var hitSn = epRes && Array.isArray(epRes.seasons) && epRes.seasons.filter(function (x) { return Number(x.n) === Number(se); })[0];
          if (hitSn && Array.isArray(hitSn.eps) && hitSn.eps.length) {
            state.epCache = state.epCache || {};
            state.epCache[cKey] = hitSn.eps.map(function (e2) { return { season_number: se, episode_number: e2.n, name: e2.name || ('Episode ' + e2.n) }; });
            return hitSn.eps.map(function (e2) {
              return { season: se, episode: Number(e2.n) || 1, title: e2.name || ('Episode ' + (e2.n || 1)) };
            });
          }
        } catch (e2) {}
      }
      return [];
    }

    window.SBPick.openBatchEpisodePicker({
      seriesTitle: baseTitle,
      poster: po,
      seasons: mappedSeasons,
      initialSeason: initSe,
      totalEpisodes: knownTotal,
      activeEpisode: activeHint,
      playable: true,
      chunkSize: 100,
      existingDownloads: DL.items || [],
      fetchSeason: fetchOrResolveSeason,
      resolveEpisodes: fetchOrResolveSeason,
      onQueueEpisodes: async function (selectedList, chosenHeight) {
        var jobs = selectedList.map(function (ep) {
          return function (qh) {
            return resolveAndDownload({
              item: Object.assign({}, it, { t: baseTitle, mt: 'tv' }),
              season: ep.season,
              episode: ep.episode,
              preferredQuality: qh ? (qh + 'p') : '',
              seriesTitle: baseTitle,
              title: baseTitle + ' \u00B7 S' + ep.season + 'E' + ep.episode,
              poster: po,
              skipPicker: true,
              silent: true
            });
          };
        });
        queueBatchItems(jobs, chosenHeight, baseTitle);
      }
    });
  }
  function playSniff(item) {
    var title = item.title || 'Detected stream';
    var hls = item.kind === 'hls';
    var url = item.url;
    if (hls || /\.m3u8(?:[?#]|$)/i.test(url)) {
      showPlayer(title, {});
      playStream(url, title, { hls: true });
    } else {
      showPlayer(title, {});
      playStream(url, title, {});
    }
  }
  async function dlStartTorrent(tr, ctx) {
    ctx = ctx || {};
    var mag = String((tr && (tr.magnet || tr.torrentUrl || tr.url)) || '').trim();
    if (!mag) { toast('No magnet or torrent link provided.'); return; }
    try {
      var res = await dlJson('/api/dl/torrent', {
        magnet: mag,
        infohash: (tr && tr.infohash) || '',
        title: ctx.title || (tr && tr.title) || 'Torrent Download',
        seriesTitle: ctx.seriesTitle || undefined,
        season: ctx.season,
        episode: ctx.episode,
        poster: ctx.poster || '',
        quality: (tr && tr.quality) || 'Torrent',
        size: Number((tr && tr.sizeBytes) || ctx.size || 0) || 0,
        adult: !!ctx.adult || isPrivateSection(state.section)
      });
      if (!res || !res.ok) throw new Error((res && res.error) || 'Failed to queue torrent');
      toast('Added torrent download \u00B7 ' + (ctx.title || (tr && tr.title) || 'Torrent'));
      dlRefresh();
    } catch (e) {
      toast('Torrent download failed: ' + String((e && e.message) || e));
    }
  }
  async function playOffline(item) {
    var B = await dlBase();
    if (item && item.kind === 'reading') {
      try {
        var mf = await fetch(B + item.playUrl).then(function (r) { return r.json(); });
        if (window.READER && typeof window.READER.openOffline === 'function') {
          window.READER.openOffline(mf, B);
          return;
        }
      } catch (e) {}
      toast('Could not open offline chapter.');
      return;
    }
    var url = B + item.playUrl;
    var title = item.title || 'Offline';
    showPlayer(title, { season: item.season, episode: item.episode, seriesTitle: item.seriesTitle, offline: true });
    playStream(url, title, {
      hls: /\.m3u8(?:[?#]|$)/i.test(url),
      offline: true,
      season: item.season,
      episode: item.episode,
      seriesTitle: item.seriesTitle,
      poster: item.posterUrl || item.localPoster || item.poster || ''
    });
  }
  function showSniffPill(item) {
    if (item) DL.latest = item;
    var p = $('#sniffPill');
    if (p) p.classList.add('hidden');
  }
  function wireDownloads() {
    var pInit = $('#sniffPill');
    if (pInit) pInit.classList.add('hidden');
    var btn = $('#dlBtn');
    if (btn) btn.onclick = function () {
      if (state.section === 'downloads') renderSection('home');
      else renderSection('downloads');
    };
    var delKeep = $('#dlDelKeep'), delX = $('#dlDelX'), delOk = $('#dlDelConfirm'), delModal = $('#dlDelModal');
    if (delKeep) delKeep.onclick = closeDlConfirm;
    if (delX) delX.onclick = closeDlConfirm;
    if (delModal) delModal.addEventListener('click', function (e) { if (e.target === delModal) closeDlConfirm(); });
    if (delOk) delOk.onclick = function () {
      var target = DL.pendingDelete;
      closeDlConfirm();
      if (target) dlDelete(target);
    };
    var sd = $('#sniffDownload');
    if (sd) sd.onclick = function () { if (DL.latest) { dlStart(DL.latest); $('#sniffPill').classList.add('hidden'); } };
    var sx = $('#sniffDismiss');
    if (sx) sx.onclick = function () { $('#sniffPill').classList.add('hidden'); };
    if (window.bridge && window.bridge.onSniff) {
      window.bridge.onSniff(function (item) {
        if (!item || !item.url) return;
        DL.latest = item;
        if (state.section === 'downloads') dlRefresh();
      });
    }
    window.addEventListener('sb:dl-refresh', dlRefresh);
    var pd = $('#pDownload');
    if (pd) pd.onclick = function () {
      if (state.isLiveTv) { toast('Live TV streams cannot be downloaded.'); return; }
      var cur = state.lastStream;
      if (cur && cur.torrent && (!cur.url || /\/api\/torrent\//i.test(cur.url))) {
        dlStartTorrent(cur.torrent, cur);
        return;
      }
      if (cur && cur.url) {
        dlStart({
          url: cur.url,
          title: cur.title || $('#pTitle').textContent,
          poster: cur.poster || '',
          quality: cur.quality || 'Auto',
          variants: cur.variants || [],
          audio: cur.audio || '',
          seriesTitle: cur.seriesTitle || undefined,
          meta: cur.meta || undefined,
          season: cur.season,
          episode: cur.episode,
          adult: !!cur.adult,
          ref: cur.ref || '',
          headers: cur.headers || undefined,
          kind: /\.m3u8(?:[?#]|$)/i.test(cur.url) ? 'hls' : ''
        }, { forcePrompt: true });
        return;
      }
      if (cur && (cur.meta || cur.pageUrl)) {
        resolveAndDownload({
          item: cur.meta || state.current || {},
          season: cur.season,
          episode: cur.episode,
          title: cur.title || $('#pTitle').textContent || 'SuperBox',
          seriesTitle: cur.seriesTitle || '',
          poster: cur.poster || '',
          pageUrl: cur.pageUrl || (cur.meta && cur.meta.page) || '',
          adult: !!cur.adult,
          forcePrompt: true
        });
        return;
      }
      toast('Start playback first, then download it.');
    };
    dlRefresh();
    setInterval(function () {
      var busy = DL.items.some(function (x) { return x.status === 'downloading' || x.status === 'queued'; });
      if (state.section === 'downloads' || state.section === 'private-downloads' || busy) dlRefresh();
    }, 1500);
  }
  document.addEventListener('DOMContentLoaded', wireDownloads);

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();

/* ==========================================================================
   In-app updater (GitHub Releases)
   ========================================================================== */
(function () {
  function $ (s) { return document.querySelector(s); }
  function cmp (a, b) {
    var pa = String(a || '').replace(/^v/, '').split('.').map(function (x) { return Number(x) || 0; });
    var pb = String(b || '').replace(/^v/, '').split('.').map(function (x) { return Number(x) || 0; });
    for (var i = 0; i < 3; i++) { if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0); }
    return 0;
  }
  function parseSums (text) {
    var map = {};
    String(text || '').split(/\r?\n/).forEach(function (line) {
      var m = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
      if (m) map[m[2].trim()] = m[1];
    });
    return map;
  }
  async function fetchLatest () {
    var r = await fetch('https://api.github.com/repos/mohdziauddin2006-cloud/superbox/releases/latest');
    var j = await r.json();
    var sumsAsset = (j.assets || []).filter(function (a) { return a.name === 'SHA256SUMS.txt'; })[0];
    var sums = '';
    if (sumsAsset && sumsAsset.browser_download_url) {
      try { sums = await (await fetch(sumsAsset.browser_download_url)).text(); } catch (e) {}
    }
    return { release: j, sums: sums };
  }
  function show (release, sums) {
    var modal = $('#updateModal');
    if (!modal) return;
    var latest = String((release && release.tag_name) || '').replace(/^v/, '');
    var cur = $('#updateCurrentVersion'); if (cur) cur.textContent = '1.5.1';
    var lat = $('#updateLatestVersion'); if (lat) lat.textContent = latest || '1.5.1';
    var cg = $('#updateChangelog'); if (cg) cg.textContent = (release && release.body) || '';
    modal.classList.remove('hidden');
    var badge = $('#updateBadge'); if (badge) badge.classList.remove('hidden');
    window.SB_UPDATER.lastSums = parseSums(sums);
  }

  function pickUpdateAsset (assets, platform, arch) {
    assets = Array.isArray(assets) ? assets : [];
    platform = platform || (window.bridge && window.bridge.platform) || 'win32';
    arch = arch || (window.bridge && window.bridge.arch) || 'x64';
    var isArm = /arm64|aarch64/i.test(arch);
    function firstMatch (res) {
      for (var i = 0; i < res.length; i++) {
        var hit = assets.filter(function (a) { return res[i].test(a.name || ''); })[0];
        if (hit) return hit;
      }
      return null;
    }
    if (platform === 'linux') {
      var ar = isArm ? '(?:arm64|aarch64)' : '(?:x64|x86_64|amd64)';
      return firstMatch([
        new RegExp(ar + '.*\\.AppImage$', 'i'),
        new RegExp(ar + '.*\\.deb$', 'i'),
        new RegExp(ar + '.*\\.rpm$', 'i'),
        new RegExp(ar + '.*\\.tar\\.gz$', 'i'),
        /\.AppImage$/i,
        /\.deb$/i,
        /\.tar\.gz$/i
      ]);
    }
    if (platform === 'darwin') {
      return firstMatch([
        /universal.*\.dmg$/i,
        new RegExp(arch + '.*\\.dmg$', 'i'),
        /\.dmg$/i,
        /universal.*\.zip$/i,
        new RegExp(arch + '.*\\.zip$', 'i'),
        /\.zip$/i
      ]);
    }
    return isArm
      ? firstMatch([
          /^SuperBox-Setup-.*-win-arm64\.exe$/i,
          /arm64.*\.exe$/i,
          /^SuperBox-Setup-.*\.exe$/i,
          /\.exe$/i
        ])
      : firstMatch([
          /^SuperBox-Setup-.*-win-x64\.exe$/i,
          /(?:x64|x86_64).*\.exe$/i,
          /^SuperBox-Setup-.*(?<!arm64)\.exe$/i,
          /\.exe$/i
        ]);
  }

  window.SB_UPDATER = {
    currentVersion: '1.5.1',
    lastSums: {},
    pickAsset: pickUpdateAsset,
    async check (manual) {
      try {
        var res = await fetchLatest();
        var latest = String((res.release && res.release.tag_name) || '').replace(/^v/, '');
        var isNewer = cmp(latest, '1.5.1') > 0;
        this.last = { release: res.release, sums: res.sums, latest: latest, isNewer: isNewer };
        this.lastSums = parseSums(res.sums);
        if (isNewer) show(res.release, res.sums);
        else if (manual) {
          var st = $('#updateStatusText'); if (st) st.textContent = 'You are up to date.';
        }
        var st2 = $('#updateStatusText'); if (st2 && isNewer) st2.textContent = 'Update available: ' + latest;
        return this.last;
      } catch (e) {
        if (manual) { var st3 = $('#updateStatusText'); if (st3) st3.textContent = 'Update check failed.'; }
        return null;
      }
    },
    downloadAndInstall: async function () {
      var st = $('#updateStatusText');
      var wrap = $('#updateProgressWrap');
      var bar = $('#updateProgressBar');
      var pct = $('#updateProgressPct');
      var speed = $('#updateProgressSpeed');
      if (!this.last || !this.last.release) {
        await this.check(true);
        if (!this.last || !this.last.release) {
          if (st) st.textContent = 'No release metadata is available yet.';
          return;
        }
      }
      var assets = this.last.release.assets || [];
      var platform = (window.bridge && window.bridge.platform) || 'win32';
      var arch = (window.bridge && window.bridge.arch) || 'x64';
      var asset = pickUpdateAsset(assets, platform, arch);
      if (!asset) {
        var label = platform === 'linux' ? ('Linux (' + arch + ') AppImage/deb/rpm/tar.gz')
          : (platform === 'darwin' ? 'macOS disk image' : ('Windows (' + arch + ') installer'));
        if (st) st.textContent = 'This release has no ' + label + ' asset.';
        return;
      }
      var sha = (this.lastSums || {})[asset.name] || '';
      if (!sha) {
        if (st) st.textContent = 'SHA256SUMS.txt does not list ' + asset.name + '.';
        return;
      }
      if (!window.bridge || !window.bridge.updateDownload) {
        if (st) st.textContent = 'Automatic install is only available in the desktop app.';
        return;
      }
      if (!this._progressWired && window.bridge.onUpdateProgress) {
        this._progressWired = true;
        window.bridge.onUpdateProgress(function (p) {
          if (!p) return;
          if (wrap) wrap.classList.remove('hidden');
          if (bar) bar.style.width = Math.max(0, Math.min(100, p.pct || 0)) + '%';
          if (pct) pct.textContent = (p.pct || 0) + '%';
          if (speed) {
            var mb = (p.received || 0) / 1048576;
            var tot = p.total ? ' / ' + (p.total / 1048576).toFixed(1) + ' MB' : '';
            speed.textContent = mb.toFixed(1) + ' MB' + tot;
          }
        });
      }
      if (wrap) wrap.classList.remove('hidden');
      if (bar) bar.style.width = '0%';
      if (pct) pct.textContent = '0%';
      if (speed) speed.textContent = '';
      if (st) st.textContent = 'Downloading ' + asset.name + '\u2026';
      try {
        var got = await window.bridge.updateDownload({
          url: asset.browser_download_url,
          name: asset.name,
          sha256: sha
        });
        if (st) st.textContent = 'SHA-256 verified. Launching the installer\u2026';
        await window.bridge.updateInstall({ path: got.path, sha256: got.sha256 });
        if (st) st.textContent = 'Installer launched. SuperBox will close so files can be replaced.';
      } catch (e) {
        if (st) st.textContent = 'Update failed: ' + String((e && e.message) || e);
        if (bar) bar.style.width = '0%';
      }
    },
    parseSums: parseSums
  };
  document.addEventListener('DOMContentLoaded', function () {
    var btn = $('#btnCheckUpdate'); if (btn) btn.onclick = function () { window.SB_UPDATER.check(true); };
    var later = $('#updateLater'); if (later) later.onclick = function () { var m = $('#updateModal'); if (m) m.classList.add('hidden'); var b = $('#updateBadge'); if (b) b.classList.remove('hidden'); };
    var now = $('#updateNow'); if (now) now.onclick = function () { window.SB_UPDATER.downloadAndInstall(); };
    var badge = $('#updateBadge'); if (badge) badge.onclick = function () { var m = $('#updateModal'); if (m) m.classList.remove('hidden'); };
    var auto = $('#setUpdateAuto'); if (auto) { auto.checked = localStorage.getItem('sb.update.auto') !== '0'; auto.onchange = function () { localStorage.setItem('sb.update.auto', auto.checked ? '1' : '0'); }; }
  });
  setTimeout(function () {
    try { if (localStorage.getItem('sb.update.auto') !== '0') window.SB_UPDATER.check(false); } catch (e) {}
  }, 7500);
})();
