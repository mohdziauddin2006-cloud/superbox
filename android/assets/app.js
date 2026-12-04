(function () {
  "use strict";

  // ------------------------------------------------------------------ state
  var S = {
    tab: "home",
    home: null,
    homeAt: 0,
    homePromise: null,
    homeRows: [],
    banners: [],
    index: [],
    indexById: new Map(),
    indexLoading: false,
    trend: {},
    detailOpen: false,
    detailToken: 0,
    detailData: null,
    detailSeason: null,
    searchOpen: false,
    searchQuery: "",
    searchTimer: null,
    playerOpen: false,
    playback: null,
    sheetOpen: false,
    sheetHideTimer: null,
    heroTimer: null,
    controlsTimer: null,
    autoNextTimer: null,
    toastTimer: null,
    tabData: {},
    catByTab: { movies: "All", series: "All", anime: "All" },
    detailCache: new Map(),
    epCache: new Map(),
    lastPlayed: null,
    quality: 0,
    autoplay: true,
    speed: 1,
    searchToken: 0,
    searchMode: "safe",
    activeSection: "home",
    detailEpChunk: 0,
    drawerOpen: false,
    similarOpen: false
  };

  var hlsEngine = null;
  var dashEngine = null;
  var scriptPromises = {};
  var HOME_KEY = "sb.home.v2";
  var ZOOM_KEY = "sb.zoom.v2";
  var SUB_STYLE_KEY = "sb.substyle.v2";
  var CW_KEY = "sb.cw.v1";
  var FAV_KEY = "sb.fav.v1";

  function getZoomPct() {
    var v = Number(prefGet(ZOOM_KEY) || 100);
    return isFinite(v) ? Math.max(80, Math.min(140, v)) : 100;
  }
  function applyInterfaceZoom(pct) {
    var z = Math.max(80, Math.min(140, Number(pct) || 100));
    prefSet(ZOOM_KEY, z);
    document.documentElement.style.fontSize = (16 * (z / 100)).toFixed(2) + "px";
    return z;
  }
  function getSubStyle() {
    try {
      var raw = JSON.parse(prefGet(SUB_STYLE_KEY) || "{}");
      return {
        size: Math.max(80, Math.min(165, Number(raw.size) || 105)),
        color: raw.color || "#ffffff",
        bg: raw.bg || "rgba(0, 0, 0, 0.65)",
        edge: raw.edge || "0 2px 4px rgba(0, 0, 0, 0.9)"
      };
    } catch (e) {
      return { size: 105, color: "#ffffff", bg: "rgba(0, 0, 0, 0.65)", edge: "0 2px 4px rgba(0, 0, 0, 0.9)" };
    }
  }
  function applySubtitleStyle(cfg) {
    var c = Object.assign(getSubStyle(), cfg || {});
    prefSet(SUB_STYLE_KEY, JSON.stringify(c));
    var r = document.documentElement.style;
    r.setProperty("--sb-sub-size", c.size + "%");
    r.setProperty("--sb-sub-color", c.color);
    r.setProperty("--sb-sub-bg", c.bg);
    r.setProperty("--sb-sub-edge", c.edge);
    return c;
  }
  function readJsonArr(k) {
    try { var a = JSON.parse(prefGet(k) || "[]"); return Array.isArray(a) ? a : []; } catch (e) { return []; }
  }
  function getContinueWatching() {
    return readJsonArr(CW_KEY).filter(function (x) { return x && !x.adult; }).slice(0, 14);
  }
  function saveContinueWatching(pb, pos, dur) {
    if (!pb || !pb.item || !pb.item.id || pb.live || pb.trailer) return;
    if (isPrivateSection(S.activeSection) || pb.adult || (pb.item && (pb.item.adult || (window.SBAI && window.SBAI.isAdult && window.SBAI.isAdult(pb.item))))) return;
    var list = readJsonArr(CW_KEY).filter(function (x) { return x && String(x.id) !== String(pb.item.id); });
    var pct = (dur > 10 && pos > 0) ? Math.min(96, Math.max(2, Math.round((pos / dur) * 100))) : 5;
    list.unshift({
      id: String(pb.item.id),
      dp: pb.item.dp || (pb.subject && pb.subject.detailPath) || "",
      t: pb.item.t || pb.title || "Title",
      poster: pb.poster || pb.item.poster || "",
      se: pb.se || 0,
      ep: pb.ep || 0,
      pos: Math.floor(pos || 0),
      dur: Math.floor(dur || 0),
      pct: pct,
      at: Date.now()
    });
    prefSet(CW_KEY, JSON.stringify(list.slice(0, 18)));
  }
  function removeContinueWatching(id) {
    var next = readJsonArr(CW_KEY).filter(function (x) { return x && String(x.id) !== String(id); });
    prefSet(CW_KEY, JSON.stringify(next));
  }
  function getFavorites() {
    return readJsonArr(FAV_KEY).filter(function (x) { return x && !x.adult; }).slice(0, 24);
  }
  function isFavorite(id) {
    return readJsonArr(FAV_KEY).some(function (x) { return x && String(x.id) === String(id); });
  }
  function toggleFavorite(item) {
    if (!item || !item.id) return false;
    var list = readJsonArr(FAV_KEY);
    var exists = list.some(function (x) { return x && String(x.id) === String(item.id); });
    if (exists) {
      list = list.filter(function (x) { return x && String(x.id) !== String(item.id); });
    } else {
      list.unshift({ id: String(item.id), dp: item.dp || "", t: item.t || item.title || "Title", poster: item.poster || "", bg: item.bg || "", year: item.year || "", rating: item.rating || "" });
    }
    prefSet(FAV_KEY, JSON.stringify(list.slice(0, 40)));
    return !exists;
  }
  var tmdbLogoCache = new Map();
  async function fetchTmdbLogo(s, item) {
    var title = (s && s.title) || (item && item.t) || "";
    var tmdbId = (s && (s.tmdbId || s.tmdb_id)) || (item && item.tmdbId) || "";
    var mediaType = (s && Number(s.subjectType) === 1) ? "movie" : "tv";
    var cacheKey = tmdbId ? (mediaType + ":" + tmdbId) : ("q:" + title);
    if (tmdbLogoCache.has(cacheKey)) return tmdbLogoCache.get(cacheKey);
    try {
      var idUse = tmdbId;
      if (!idUse && title) {
        var sr = await fetch(withToken("/tmdb/3/search/multi?query=" + enc(title)));
        if (sr.ok) {
          var sj = await sr.json();
          var hit = (sj && sj.results || []).filter(function (r) { return r && (r.media_type === "movie" || r.media_type === "tv"); })[0];
          if (hit) { idUse = hit.id; mediaType = hit.media_type; }
        }
      }
      if (!idUse) { tmdbLogoCache.set(cacheKey, ""); return ""; }
      var ir = await fetch(withToken("/tmdb/3/" + mediaType + "/" + enc(idUse) + "/images?include_image_language=en,null"));
      if (!ir.ok) { tmdbLogoCache.set(cacheKey, ""); return ""; }
      var ij = await ir.json();
      var logo = ((ij && ij.logos) || []).filter(function (l) { return l && l.file_path; })[0];
      var url = logo ? ("https://image.tmdb.org/t/p/w500" + logo.file_path) : "";
      tmdbLogoCache.set(cacheKey, url);
      return url;
    } catch (e) {
      tmdbLogoCache.set(cacheKey, "");
      return "";
    }
  }

  var view = document.getElementById("view");
  var detail = document.getElementById("detail");
  var searchPage = document.getElementById("searchPage");
  var searchInput = document.getElementById("searchInput");
  var searchResults = document.getElementById("searchResults");
  var searchHint = document.getElementById("searchHint");
  var searchClear = document.getElementById("searchClear");
  var player = document.getElementById("player");
  var video = document.getElementById("video");
  var pUi = document.getElementById("pUi");
  var pTitle = document.getElementById("pTitle");
  var pSub = document.getElementById("pSub");
  var pPlay = document.getElementById("pPlay");
  var pPlayIcon = document.getElementById("pPlayIcon");
  var pSpinner = document.getElementById("pSpinner");
  var pCur = document.getElementById("pCur");
  var pDur = document.getElementById("pDur");
  var pSeek = document.getElementById("pSeek");
  var pQualityLabel = document.getElementById("pQualityLabel");
  var pAudioLabel = document.getElementById("pAudioLabel");
  var pSpeedLabel = document.getElementById("pSpeedLabel");
  var pEps = document.getElementById("pEps");
  var pError = document.getElementById("pError");
  var pErrorText = document.getElementById("pErrorText");
  var pGesture = document.getElementById("pGesture");
  var sheet = document.getElementById("sheet");
  var sheetContent = document.getElementById("sheetContent");
  var boot = document.getElementById("boot");
  var toastEl = document.getElementById("toast");

  var ICON = {
    play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13l10-6.5-10-6.5Z"></path></svg>',
    pause: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 5h4v14H7zM13 5h4v14h-4z"></path></svg>',
    back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6"></path></svg>',
    info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"></circle><path d="M12 11v5M12 8h.01"></path></svg>',
    search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"></circle><path d="m20 20-3.2-3.2"></path></svg>',
    check: '<span class="opt-check">✓</span>'
  };

  function $(sel, root) { return (root || document).querySelector(sel); }
  function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  function esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function enc(v) { return encodeURIComponent(String(v == null ? "" : v)); }
  function mediaUrl(x) {
    if (!x) return "";
    if (typeof x === "string") return x;
    return x.url || x.src || x.cover || "";
  }
  function imgUrl(u) {
    if (!u) return "";
    return withToken("/img?u=" + encodeURIComponent(u).replace(/'/g, "%27").replace(/\)/g, "%29"));
  }
  function sbToken() {
    try { return window.__SB_TOKEN__ || ""; } catch (e) { return ""; }
  }
  function withToken(u) {
    if (!u || !sbToken()) return u;
    return u + (u.indexOf("?") >= 0 ? "&" : "?") + "t=" + enc(sbToken());
  }
  function cssUrl(u) { return u ? "url('" + imgUrl(u) + "')" : "none"; }

  /* Multi-tier image fallback: local /img proxy -> direct origin URL ->
     images.weserv.nl. The proxy supplies referer/cookies and the disk cache;
     direct covers proxies that refuse an upstream; weserv rescues CDNs that
     block the device IP. A card never ends up blank: after the last tier the
     <img> is removed and the initials placeholder underneath shows. */
  window.SBIMG = function (el) {
    if (!el || !el.isConnected) return;
    var src = el.getAttribute("src") || "";
    var orig = el.getAttribute("data-u") || "";
    if (!orig) {
      try {
        var abs = new URL(src, location.href);
        if (abs.pathname === "/img") {
          orig = abs.searchParams.get("u") || "";
          if (orig) el.setAttribute("data-u", orig);
        }
      } catch (e) {}
    }
    var n = parseInt(el.getAttribute("data-retry") || "0", 10) || 0;
    var chain;
    if (orig) {
      chain = [
        withToken("/img?u=" + encodeURIComponent(orig) + "&cv=2"),
        orig,
        "https://images.weserv.nl/?url=" + encodeURIComponent(String(orig).replace(/^https?:\/\//i, ""))
      ];
    } else {
      chain = [src];
    }
    var next = n + 1;
    if (next >= chain.length) { el.remove(); return; }
    el.setAttribute("data-retry", String(next));
    el.referrerPolicy = "no-referrer";
    var url = chain[next];
    setTimeout(function () {
      if (el.isConnected && url) el.src = url;
    }, 350 + n * 800);
  };
  function detailUrl(dp) { return "https://movieboxph.org/movies/" + String(dp || "").replace(/^\/+/, ""); }
  function fmtTime(t) {
    t = Number(t);
    if (!isFinite(t) || t < 0) t = 0;
    var h = Math.floor(t / 3600);
    var m = Math.floor((t % 3600) / 60);
    var s = Math.floor(t % 60);
    if (h > 0) return h + ":" + String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0");
    return m + ":" + String(s).padStart(2, "0");
  }
  function fmtSize(n) {
    n = Number(n) || 0;
    if (!n) return "";
    if (n >= 1024 * 1024 * 1024) return (n / (1024 * 1024 * 1024)).toFixed(1) + " GB";
    return Math.round(n / (1024 * 1024)) + " MB";
  }
  function initials(t) {
    var clean = String(t || "").replace(/[^A-Za-z0-9 ]/g, " ").trim();
    if (!clean) return "SB";
    var w = clean.split(/\s+/);
    return (w[0].charAt(0) + (w[1] ? w[1].charAt(0) : "")).toUpperCase();
  }
  function cleanRow(t) {
    return String(t || "").replace(/^[\s\-–—:|]+/, "").replace(/\s+/g, " ").trim() || "Featured";
  }
  function num(v, d) {
    if (v === null || v === undefined || v === "") return d || 0;
    var n = Number(v);
    return isFinite(n) ? n : (d || 0);
  }
  function prefGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function prefSet(k, v) { try { localStorage.setItem(k, String(v)); } catch (e) {} }
  function prefDel(k) { try { localStorage.removeItem(k); } catch (e) {} }

  function toast(msg) {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.classList.add("show");
    clearTimeout(S.toastTimer);
    S.toastTimer = setTimeout(function () { toastEl.classList.remove("show"); }, 2400);
  }

  function lockBody() {
    var passModal = document.getElementById("vaultPassModal");
    var ageModal = document.getElementById("ageGateModal");
    var passOpen = !!(passModal && !passModal.classList.contains("hidden"));
    var ageOpen = !!(ageModal && !ageModal.classList.contains("hidden"));
    var lock = S.detailOpen || S.searchOpen || S.playerOpen || S.sheetOpen || S.drawerOpen || passOpen || ageOpen;
    document.body.style.overflow = lock ? "hidden" : "";
  }

  function chunkRanges(total, size) {
    size = size || 100;
    var out = [];
    if (!total || total <= 0) return out;
    for (var s = 1; s <= total; s += size) {
      var e = Math.min(total, s + size - 1);
      out.push({ start: s, end: e, label: s + "–" + e });
    }
    return out;
  }

  // -------------------------------- Two-Step More Content Vault (volatile only)
  try { sessionStorage.removeItem("sb.age18.ok"); } catch (e) {}
  var VAULT_PASSWORD = "superbox@123";
  var vaultUnlocked = false;
  var agePendingCb = null;
  var passFadeTimer = 0;
  var ageFadeTimer = 0;

  function isPrivateSection(sec) {
    return sec === "more-content" || sec === "adult" || sec === "adult-video" || sec === "adult-reading" || sec === "private-search" || sec === "private-downloads";
  }
  function hasAge18() {
    return vaultUnlocked === true;
  }
  function lockVault() {
    vaultUnlocked = false;
    S.searchMode = "safe";
    try { if (typeof DL !== "undefined") DL.showAdult = false; } catch (e) {}
    var inp = document.getElementById("vaultPassInput");
    if (inp) inp.value = "";
  }
  function closePassGate(returnHome) {
    var modal = document.getElementById("vaultPassModal");
    if (!modal) return;
    clearTimeout(passFadeTimer);
    modal.classList.remove("open");
    var inp = document.getElementById("vaultPassInput");
    if (inp) { inp.value = ""; inp.type = "password"; }
    var err = document.getElementById("vaultPassErr");
    if (err) err.classList.add("hidden");
    var eye = document.getElementById("vaultPassEye");
    if (eye) {
      eye.setAttribute("aria-pressed", "false");
      var eo = eye.querySelector(".eye-open"); if (eo) eo.classList.remove("hidden");
      var es = eye.querySelector(".eye-shut"); if (es) es.classList.add("hidden");
    }
    passFadeTimer = setTimeout(function () {
      if (!modal.classList.contains("open")) {
        modal.classList.add("hidden");
        lockBody();
      }
    }, 240);
    if (returnHome) {
      agePendingCb = null;
      if (isPrivateSection(S.activeSection)) switchTab("home");
    }
  }
  function closeAgeGate(returnHome) {
    var modal = document.getElementById("ageGateModal");
    if (!modal) return;
    clearTimeout(ageFadeTimer);
    modal.classList.remove("open");
    ageFadeTimer = setTimeout(function () {
      if (!modal.classList.contains("open")) {
        modal.classList.add("hidden");
        lockBody();
      }
    }, 240);
    agePendingCb = null;
    if (returnHome && !vaultUnlocked && isPrivateSection(S.activeSection)) {
      switchTab("home");
    }
  }
  function openPassGate(onOk) {
    var modal = document.getElementById("vaultPassModal");
    if (!modal) return;
    clearTimeout(passFadeTimer);
    agePendingCb = onOk || null;
    var inp = document.getElementById("vaultPassInput");
    var err = document.getElementById("vaultPassErr");
    var eye = document.getElementById("vaultPassEye");
    if (inp) { inp.value = ""; inp.type = "password"; }
    if (err) err.classList.add("hidden");
    if (eye) {
      eye.setAttribute("aria-pressed", "false");
      var eo = eye.querySelector(".eye-open"); if (eo) eo.classList.remove("hidden");
      var es = eye.querySelector(".eye-shut"); if (es) es.classList.add("hidden");
    }
    modal.classList.remove("hidden");
    modal.classList.add("open");
    lockBody();
    requestAnimationFrame(function () {
      if (inp) setTimeout(function () { try { inp.focus(); } catch (e) {} }, 60);
    });
  }
  function openAgeConfirm(onOk) {
    var modal = document.getElementById("ageGateModal");
    if (!modal) return;
    clearTimeout(ageFadeTimer);
    agePendingCb = onOk || null;
    var tEl = document.getElementById("ageGateTitle");
    var sEl = document.getElementById("ageGateSub");
    if (tEl) tEl.textContent = "18+ Age Verification";
    if (sEl) sEl.textContent = "Please confirm that you are 18 years or older to view adult material inside More Content. Access locks automatically when you exit.";
    modal.classList.remove("hidden");
    modal.classList.add("open");
    lockBody();
  }
  window.SBRequireAge = function (reason, onOk) { return requireAge18(reason, onOk); };
  window.SBVault = {
    isUnlocked: hasAge18,
    lock: lockVault,
    open: function (onOk) {
      if (vaultUnlocked) { if (onOk) onOk(); return; }
      openPassGate(onOk || function () { renderPrivateHub("video"); });
    }
  };

  function requireAge18(reason, onOk) {
    var cb = typeof reason === "function" ? reason : onOk;
    if (vaultUnlocked) { if (cb) cb(); return; }
    openPassGate(cb);
  }

  // ---------------------------------------------------------------- network
  async function api(path) {
    var r = await fetch("/api/" + path, { cache: "no-store" });
    var text = await r.text();
    var j = null;
    try { j = JSON.parse(text); } catch (e) {}
    if (!r.ok || !j) throw new Error("SuperBox API " + r.status);
    return j;
  }

  function normSubject(x) {
    if (!x) return null;
    var s = x.subject || x;
    var id = s.subjectId || s.id || x.subjectId || x.id;
    var dp = s.detailPath || x.detailPath || "";
    if (!dp && (s.url || x.url)) {
      var m = String(s.url || x.url).match(/\/movies\/([^?#]+)/i);
      if (m && m[1]) dp = m[1].replace(/^\/+/, "");
    }
    if (!id) return null;
    var poster = mediaUrl(s.cover) || mediaUrl(s.poster) || mediaUrl(x.image) || mediaUrl(x.poster);
    var still = mediaUrl(s.stills) || poster;
    var genre = s.genre;
    if (Array.isArray(genre)) genre = genre.join(", ");
    return {
      id: String(id),
      dp: String(dp || ""),
      t: s.title || s.name || x.title || x.t || "",
      poster: poster,
      bg: still,
      year: String(s.releaseDate || x.year || "").slice(0, 4),
      rating: num(s.imdbRatingValue, 0) > 0 ? num(s.imdbRatingValue, 0).toFixed(1) : (x.rating ? String(x.rating) : ""),
      genre: String(genre || ""),
      country: String(s.countryName || ""),
      stype: num(s.subjectType, 0),
      desc: String(s.description || ""),
      appointment: s.appointmentDate || ""
    };
  }

  function mergeIndex(items, scope) {
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (!it || !it.id) continue;
      var cur = S.indexById.get(it.id);
      if (cur) {
        if (!cur.poster && it.poster) cur.poster = it.poster;
        if (!cur.bg && it.bg) cur.bg = it.bg;
        if (!cur.rating && it.rating) cur.rating = it.rating;
        if (!cur.genre && it.genre) cur.genre = it.genre;
        if (!cur.desc && it.desc) cur.desc = it.desc;
      } else {
        S.indexById.set(it.id, it);
        S.index.push(it);
      }
    }
    if (S.index.length > 900) {
      S.index = S.index.slice(S.index.length - 900);
      S.indexById.clear();
      S.index.forEach(function (x) { S.indexById.set(x.id, x); });
    }
    if (window.SBAI && window.SBAI.index && items && items.length && !(window.SBAI.isOnDemand && window.SBAI.isOnDemand())) {
      window.SBAI.index(items, "safe", scope || "home");
    }
  }

  function getItem(id) {
    var hit = S.indexById.get(String(id));
    if (hit) return hit;
    for (var i = 0; i < S.homeRows.length; i++) {
      var items = S.homeRows[i].items;
      for (var j = 0; j < items.length; j++) {
        if (items[j].id === String(id)) return items[j];
      }
    }
    return null;
  }

  function readHomeSnapshot() {
    try {
      var raw = localStorage.getItem(HOME_KEY);
      if (!raw) return null;
      var snap = JSON.parse(raw);
      if (!snap || !snap.data || !snap.data.operatingList) return null;
      return snap;
    } catch (e) {
      return null;
    }
  }

  function saveHomeSnapshot() {
    if (!S.home) return;
    try {
      localStorage.setItem(HOME_KEY, JSON.stringify({ at: S.homeAt, data: S.home }));
    } catch (e) {}
  }

  async function loadHome(force) {
    if (!force && !S.home) {
      var snap = readHomeSnapshot();
      if (snap) {
        S.home = snap.data;
        S.homeAt = num(snap.at, 0);
        buildHome();
      }
    }
    if (!force && S.home && Date.now() - S.homeAt < 300000) return S.home;
    if (S.homePromise) return S.homePromise;
    var hadPaint = !!S.home;
    S.homePromise = (async function () {
      var j = await api("home");
      if (!j || !j.data || !j.data.operatingList) throw new Error("Catalogue unavailable");
      S.home = j.data;
      S.homeAt = Date.now();
      buildHome();
      saveHomeSnapshot();
      return S.home;
    })();
    var refreshing = S.homePromise;
    if (hadPaint && !force) {
      // Instant paint from the local snapshot, then quietly refresh.
      refreshing.then(function () {
        if (S.homePromise === refreshing) S.homePromise = null;
        if (S.tab === "home" && window.scrollY < 80) {
          view.innerHTML = homeMarkup();
          startHero();
          paintLibRows("home");
        }
      }).catch(function () {
        if (S.homePromise === refreshing) S.homePromise = null;
      });
      return S.home;
    }
    try {
      return await refreshing;
    } finally {
      if (S.homePromise === refreshing) S.homePromise = null;
    }
  }

  function buildHome() {
    var home = S.home;
    var ops = (home && home.operatingList) || [];
    var banners = [];
    var rows = [];
    ops.forEach(function (op) {
      if (op.type === "BANNER" && op.banner && op.banner.items) {
        op.banner.items.slice(0, 10).forEach(function (b) {
          var it = normSubject(b.subject || b);
          if (!it) return;
          var wide = mediaUrl(b.image) || mediaUrl((b.subject || {}).stills) || it.poster;
          it.bg = wide || it.poster || it.bg;
          it.desc = String((b.subject || {}).description || b.description || it.desc || "");
          if (b.title) it.t = b.title;
          if (it.bg || it.poster) banners.push(it);
        });
      }
      if (op.type === "SUBJECTS_MOVIE" || op.type === "APPOINTMENT_LIST") {
        var items = [];
        (op.subjects || []).forEach(function (x) {
          var it = normSubject(x.subject || x);
          if (it) items.push(it);
        });
        items = dedupe(items);
        if (items.length) rows.push({ title: cleanRow(op.title), type: op.type, items: items });
      }
    });
    S.banners = dedupe(banners).slice(0, 9);
    S.homeRows = rows;
    mergeIndex(S.banners.slice(), "home");
    rows.forEach(function (r) { mergeIndex(r.items, "home"); });
  }

  function dedupe(items) {
    var seen = {};
    var out = [];
    (items || []).forEach(function (it) {
      if (!it || !it.id || seen[it.id]) return;
      seen[it.id] = 1;
      out.push(it);
    });
    return out;
  }

  async function loadTrending(page) {
    var key = String(page || 1);
    if (S.trend[key] && Date.now() - S.trend[key].at < 180000) return S.trend[key].items;
    var j = await api("trending?page=" + key + "&perPage=24&tabId=0");
    var list = (j && j.data && j.data.subjectList) || [];
    var items = list.map(normSubject).filter(Boolean);
    S.trend[key] = { at: Date.now(), items: items };
    mergeIndex(items, "home");
    return items;
  }

  async function loadMoreIndex() {
    if (S.indexLoading || S.index.length > 500) return;
    S.indexLoading = true;
    try {
      var pages = await Promise.all([
        loadTrending(2).catch(function () { return []; }),
        loadTrending(3).catch(function () { return []; }),
        loadTrending(4).catch(function () { return []; })
      ]);
      pages.forEach(function (p) { mergeIndex(p, "home"); });
      if (S.searchOpen) renderSearch(searchInput.value.trim());
    } catch (e) {
    } finally {
      S.indexLoading = false;
    }
  }

  // ---------------------------------------------------------------- cards
  function tagFor(it) {
    if (it.stype === 1) return "MOVIE";
    if (it.stype === 7) return "SHORT";
    return "SERIES";
  }

  function isLibraryItem(it) {
    return !!(it && !it.dp && (it.tmdb || it.kind || it.arc || it.vid || it.page || it.u));
  }

  function card(it, opts) {
    if (!it) return "";
    if (isLibraryItem(it) && window.LIB && window.LIB.cards) {
      return window.LIB.cards([it], opts);
    }
    opts = opts || {};
    var tag = tagFor(it);
    var gold = it.stype === 1 ? "" : " gold";
    var meta = [];
    if (it.year) meta.push(it.year);
    if (it.rating) meta.push("★ " + it.rating);
    if (it.genre) meta.push(String(it.genre).split(",")[0].trim());
    if (it.country) meta.push(it.country);
    var matchHtml = (opts.match || it.match) ? '<span class="card-match">' + esc(opts.match || it.match) + '</span>' : "";
    return '<button class="card" data-id="' + esc(it.id) + '" aria-label="' + esc(it.t) + '">' +
      '<div class="card-poster">' +
      '<span class="ph">' + esc(initials(it.t)) + "</span>" +
      (it.poster ? '<img src="' + imgUrl(it.poster) + '" alt="' + esc(it.t) + '" loading="lazy" decoding="async" onerror="SBIMG(this)">' : "") +
      (matchHtml || ('<span class="card-tag' + gold + '">' + tag + "</span>")) +
      (it.rating ? '<span class="card-rate">★ ' + esc(it.rating) + "</span>" : "") +
      "</div>" +
      '<div class="card-title">' + esc(it.t) + "</div>" +
      '<div class="card-meta">' + esc(meta.join(" · ")) + "</div>" +
      "</button>";
  }

  function cards(items, opts) {
    return (items || []).map(function (it, idx) {
      if (opts && opts.withMatch) {
        var mLbl = it.matchPct ? (it.matchPct + "% Match")
          : (it.match || (it.badge && /match/i.test(it.badge) ? it.badge : ((98 - (idx % 12)) + "% Match")));
        return card(it, { match: mLbl });
      }
      return card(it);
    }).join("");
  }

  function aiKey(it) {
    if (!it) return "";
    if (it.id) return "id:" + String(it.id);
    if (it.tmdb) return "tmdb:" + (it.mt === "tv" ? "tv" : "movie") + ":" + it.tmdb;
    var t = String(it.t || it.title || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    return t ? "t:" + t + ":" + String(it.year || "").slice(0, 4) : "";
  }

  var AI_BADGE = '<span class="ai-smart-badge" title="Local all-MiniLM-L6-v2 semantic reranking">✦ AI Smart Search</span>';

  async function aiSmartSearch(q, lists, opts) {
    opts = opts || {};
    var all = [], seen = {};
    (lists || []).forEach(function (list) {
      (list || []).forEach(function (it) {
        var k = aiKey(it);
        if (!k || seen[k]) return;
        seen[k] = 1;
        all.push(it);
      });
    });
    if (!window.SBAI || !window.SBAI.searchText || !q) return { items: all, ai: false };
    try {
      var candCap = (window.SBAI.isOnDemand && window.SBAI.isOnDemand()) ? 48 : 220;
      var hits = await window.SBAI.searchText(q, {
        partition: opts.partition === "isolated" ? "isolated" : "safe",
        scope: opts.scope || "",
        candidates: all.slice(0, candCap),
        limit: 28
      });
      if (!hits || !hits.length) return { items: all, ai: false };
      var out = [], used = {};
      hits.forEach(function (h) {
        var k = aiKey(h);
        if (!k || used[k]) return;
        used[k] = 1;
        out.push(h);
      });
      all.forEach(function (it) {
        var k = aiKey(it);
        if (!k || used[k]) return;
        used[k] = 1;
        out.push(it);
      });
      mergeIndex(out, opts.scope || "home");
      return { items: out, ai: true, hits: hits.length };
    } catch (e) {
      return { items: all, ai: false };
    }
  }

  // ---------------------------------------------------------------- home
  function skeletonHome() {
    return '<div class="sk sk-hero"></div>' +
      '<div class="chips">' +
      '<span class="sk" style="width:74px;height:32px;border-radius:999px"></span>' +
      '<span class="sk" style="width:70px;height:32px;border-radius:999px"></span>' +
      '<span class="sk" style="width:62px;height:32px;border-radius:999px"></span>' +
      '<span class="sk" style="width:58px;height:32px;border-radius:999px"></span>' +
      "</div>" +
      skeletonRow("Trending Now") + skeletonRow("SuperBox Cinema") + skeletonRow("Bollywood");
  }

  function skeletonRow(label) {
    var s = '<section class="section"><div class="section-head"><h2>' + label + '</h2></div><div class="sk-row">';
    for (var i = 0; i < 5; i++) {
      s += '<div class="sk-card"><div class="sk sk-poster"></div><div class="sk sk-line"></div><div class="sk sk-line short"></div></div>';
    }
    return s + "</div></section>";
  }

  function refreshLiquidGlass() {
    var lg = window.SBLiquidGlass || window.LiquidGlass;
    if (lg && typeof lg.refresh === "function") {
      try { lg.refresh(); } catch (e) {}
    }
  }

  function setAmbientArtwork(url) {
    try {
      var bg = document.getElementById("appBg");
      var lg = window.SBLiquidGlass || window.LiquidGlass;
      if (url) {
        var resolved = imgUrl(url);
        var val = cssUrl(url);
        if (bg) {
          bg.style.setProperty("--ambient-img", val);
          bg.classList.add("has-ambient");
        }
        document.documentElement.style.setProperty("--ambient-img", val);
        if (document.body) document.body.classList.add("has-ambient");
        if (lg && typeof lg.setTransientBackground === "function" && S.detailOpen) {
          lg.setTransientBackground(resolved);
        }
      } else {
        if (bg) {
          bg.style.removeProperty("--ambient-img");
          bg.classList.remove("has-ambient");
        }
        document.documentElement.style.removeProperty("--ambient-img");
        if (document.body) document.body.classList.remove("has-ambient");
        if (lg && typeof lg.restoreBaseBackground === "function") {
          lg.restoreBaseBackground();
        }
      }
    } catch (e) {}
  }

  function heroMarkup() {
    if (!S.banners.length) return "";
    var slides = S.banners.map(function (b, i) {
      var meta = [];
      if (b.rating) meta.push('<span class="hero-pill rate">★ ' + esc(b.rating) + "</span>");
      if (b.year) meta.push('<span class="hero-pill">' + esc(b.year) + "</span>");
      if (b.country) meta.push('<span class="hero-pill">' + esc(b.country) + "</span>");
      if (b.genre) meta.push('<span class="hero-pill">' + esc(String(b.genre).split(",")[0].trim()) + "</span>");
      meta.push('<span class="hero-pill accent">' + (b.stype === 2 ? "Series" : "Movie") + "</span>");
      var primary = b.bg || b.poster || "";
      var fallback = b.poster || "";
      var fbUrl = fallback && fallback !== primary ? esc(imgUrl(fallback)).replace(/'/g, "\\'") : "";
      var onErr = fbUrl
        ? 'if(!this.dataset.fb){this.dataset.fb=1;this.src=\'' + fbUrl + '\';if(this.parentNode)this.parentNode.style.backgroundImage=\'url(\\\'' + fbUrl + '\\\')\';}else{this.style.display=\'none\';}'
        : "this.style.display='none'";
      var imgTag = primary
        ? '<img class="hero-bg-img" src="' + esc(imgUrl(primary)) + '" alt="" loading="' + (i === 0 ? "eager" : "lazy") + '" decoding="async" referrerpolicy="no-referrer" onerror="' + onErr + '">'
        : "";
      return '<div class="hero-slide' + (i === 0 ? " active" : "") + '" style="background-image:' + cssUrl(primary || fallback) + '">' +
        imgTag +
        '<div class="hero-inner">' +
        '<div class="hero-badge"><i class="dot"></i><span>' + (i === 0 ? "Featured" : "Now Streaming") + '</span><em class="hero-src-pill">SuperBox</em></div>' +
        '<h1 class="hero-title">' + esc(b.t) + "</h1>" +
        '<div class="hero-meta">' + meta.join("") + "</div>" +
        (b.desc ? '<p class="hero-desc">' + esc(b.desc) + "</p>" : "") +
        '<div class="hero-actions">' +
        '<button class="btn-primary" data-hero-play="' + i + '">' + ICON.play + " Play now</button>" +
        '<button class="btn-ghost" data-hero-info="' + i + '">' + ICON.info + " Details</button>" +
        "</div></div></div>";
    }).join("");
    var dots = S.banners.map(function (_, i) {
      return '<button type="button" class="' + (i === 0 ? "on" : "") + '" data-hero-dot="' + i + '" aria-label="Slide ' + (i + 1) + '"></button>';
    }).join("");
    return '<div class="hero"><div class="hero-track" id="heroTrack">' + slides + '</div><div class="hero-dots" id="heroDots">' + dots + "</div></div>";
  }

  function homeSearchMarkup() {
    return '<div class="home-search-wrap" id="homeSearchWrap">' +
      '<form class="home-search-bar" id="homeSearchBar" data-home-search="1">' +
      '<svg class="hs-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"></circle><path d="m20 20-3.2-3.2"></path></svg>' +
      '<input id="homeSearchInput" class="hs-input" type="search" autocomplete="off" spellcheck="false" placeholder="Search movies, series, anime...">' +
      '<button type="submit" class="hs-go-icon" aria-label="Search">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"></path><path d="m13 6 6 6-6 6"></path></svg>' +
      '</button>' +
      '</form>' +
      '<div class="home-search-subbar">' +
      '<div class="home-search-controls">' +
      '<span class="ai-search-pill"><i class="ai-spark-dot" aria-hidden="true">✦</i> AI Smart Search</span>' +
      '<div class="home-search-status" id="homeSearchStatus">Safe Search active · Family-friendly catalog</div>' +
      '</div></div></div>' +
      '<div id="homeSearchResults" class="hidden" style="padding:0 16px 16px"></div>';
  }

  function setHomeSearchMode(mode) {
    if (mode === "deep") {
      openPassGate(function () { renderPrivateHub("search"); });
      return;
    }
    S.searchMode = "safe";
    var inp2 = document.getElementById("homeSearchInput");
    if (inp2 && inp2.value.trim()) runHomeSearch(inp2.value.trim());
  }

  function syncHomeSearchUi() {
    S.searchMode = "safe";
  }

  var homeSearchToken = 0;
  async function runHomeSearch(q) {
    lockVault();
    var box = document.getElementById("homeSearchResults");
    var rowsWrap = document.getElementById("homeRowsWrap");
    if (!box) return;
    q = String(q || "").trim();
    if (!q) {
      box.innerHTML = "";
      box.classList.add("hidden");
      if (rowsWrap) rowsWrap.classList.remove("hidden");
      return;
    }
    var tok = ++homeSearchToken;
    if (rowsWrap) rowsWrap.classList.add("hidden");
    box.classList.remove("hidden");
    box.innerHTML = '<div class="section-head"><h2>Safe Search: “' + esc(q) + '”</h2></div>' +
      '<div class="grid">' + Array(7).join('<div class="sk-card"><div class="sk sk-poster"></div><div class="sk sk-line"></div></div>') + "</div>";
    var isSafe = function (x) {
      return x && !x.adult && !x.isAdult && !(window.SBAI && window.SBAI.isAdult && window.SBAI.isAdult(x));
    };
    var words = q.toLowerCase().split(/\s+/).filter(Boolean);
    var local = S.index.filter(function (it) {
      if (!isSafe(it)) return false;
      var h = (it.t + " " + it.genre + " " + it.country + " " + it.year).toLowerCase();
      return words.every(function (w) { return h.indexOf(w) >= 0; });
    }).slice(0, 24);
    var libList = [];
    try {
      var jobs = [];
      if (window.LIB && window.LIB.searchAll) {
        jobs.push(window.LIB.searchAll(q).catch(function () { return []; }));
      }
      var settled = await Promise.all(jobs);
      settled.forEach(function (part) { if (part && part.length) libList = libList.concat(part); });
      if (window.SC && window.SC.dedupeItems) libList = window.SC.dedupeItems(libList);
      var localTitles = {};
      local.forEach(function (x) {
        localTitles[String(x.t || "").toLowerCase().replace(/[^a-z0-9]+/g, "")] = 1;
      });
      libList = libList.filter(function (x) {
        if (!isSafe(x)) return false;
        var tk = String((x && (x.t || x.title)) || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
        return !tk || !localTitles[tk];
      }).slice(0, 48);
    } catch (e) {}
    var smart = await aiSmartSearch(q, [local, libList], {
      partition: "safe",
      scope: "home"
    });
    if (tok !== homeSearchToken || !box.isConnected) return;
    var smartItems = ((smart && smart.items) || []).filter(isSafe);
    var totalCount = smartItems.length;
    box.innerHTML = '<div class="section-head"><h2>Safe results for “' + esc(q) + '” <em>' + totalCount + '</em>' +
      (smart && smart.ai ? AI_BADGE : "") + '</h2>' +
      '<button type="button" id="homeSearchClearBtn">Clear</button></div>' +
      (totalCount ? '<div class="grid">' + cards(smartItems, { withMatch: true }) + "</div>" : '<div class="empty"><b>No matches found</b>Try another title or spelling.</div>');
    var cb = document.getElementById("homeSearchClearBtn");
    if (cb) cb.onclick = function () {
      var inp = document.getElementById("homeSearchInput");
      if (inp) inp.value = "";
      runHomeSearch("");
    };
  }

  function bindHomeSearch() {
    var form = document.getElementById("homeSearchBar");
    var inp = document.getElementById("homeSearchInput");
    if (!form || !inp) return;
    var tmr = 0;
    form.onsubmit = function (ev) { ev.preventDefault(); clearTimeout(tmr); runHomeSearch(inp.value); };
    inp.oninput = function () {
      var v = inp.value.trim();
      if (!v) { runHomeSearch(""); return; }
      clearTimeout(tmr);
      tmr = setTimeout(function () { runHomeSearch(v); }, 180);
    };
  }

  function cwCardsHtml(list) {
    return (list || []).map(function (it) {
      var sub = it.ep > 0 ? ("S" + (it.se || 1) + " · E" + it.ep) : "Resume";
      return '<article class="card" data-id="' + esc(it.id) + '" tabindex="0">' +
        '<div class="poster"><span class="ph">' + esc(initials(it.t)) + '</span>' +
        (it.poster ? '<img src="' + imgUrl(it.poster) + '" alt="' + esc(it.t) + '" loading="lazy" decoding="async" onerror="SBIMG(this)">' : '') +
        '<button type="button" class="cw-rm" data-cw-rm="' + esc(it.id) + '" aria-label="Remove from Continue Watching">×</button>' +
        '<div class="cw-bar"><i style="width:' + Math.max(4, Math.min(98, it.pct || 8)) + '%"></i></div>' +
        '</div><div class="card-title">' + esc(it.t) + '</div><div class="card-sub">' + esc(sub) + '</div></article>';
    }).join("");
  }

  function homeMarkup() {
    var tvCap = document.documentElement.classList.contains("tv-mode") ? 14 : 20;
    var chips = [
      ["Movies", "movies"],
      ["Series", "series"],
      ["Torrents", "torrents"],
      ["Web Series", "webseries"],
      ["K-Drama", "kdrama"],
      ["Anime", "anime"],
      ["Kids", "kids"],
      ["Cartoons", "cartoons"],
      ["Live TV", "livetv"],
      ["Tube", "tube"],
      ["Reading", "reading"]
    ].map(function (c, i) {
      return '<button class="chip' + (i === 0 ? " on" : "") + '" data-go="' + c[1] + '">' + c[0] + "</button>";
    }).join("");

    var cwList = getContinueWatching();
    var cwHtml = cwList.length
      ? '<section class="section" id="cwSection"><div class="section-head"><h2>Continue Watching <em>' + cwList.length + '</em></h2></div>' +
        '<div class="row-track">' + cwCardsHtml(cwList.slice(0, tvCap)) + '</div></section>'
      : '';

    var favList = getFavorites();
    mergeIndex(favList, "home");
    var favHtml = favList.length
      ? '<section class="section" id="favSection"><div class="section-head"><h2>My Library <em>' + favList.length + '</em></h2>' +
        '<button data-go="downloads">Downloads ›</button></div>' +
        '<div class="row-track">' + cards(favList.slice(0, tvCap)) + '</div></section>'
      : '';

    var rowsHtml = S.homeRows.map(function (r, i) {
      var items = r.items.slice(0, tvCap);
      return '<section class="section" id="row-' + i + '" data-row-title="' + esc(r.title) + '">' +
        '<div class="section-head"><h2>' + esc(r.title) + ' <em>' + items.length + '</em></h2>' +
        '<button data-row="' + i + '">See All ›</button></div>' +
        '<div class="row-track">' + cards(items) + "</div></section>";
    }).join("");

    return '<div id="homeSearchResults" class="hidden" style="padding:8px 16px 16px"></div>' +
      '<div class="chips" id="homeChips">' + chips + "</div>" +
      '<div id="homeRowsWrap">' +
      cwHtml + favHtml +
      (rowsHtml || '<div class="empty"><b>No catalogue rows</b>Open Settings to refresh.</div>') +
      '<div id="libHomeRows" class="lib-rows"></div>' +
      '</div>' +
      '<div class="footer"><div class="f-mark">SUPERBOX</div><p>Ad-free movies, series, anime, torrents, books and Live TV.</p></div>';
  }

  function renderHome() {
    clearInterval(S.heroTimer);
    S.activeSection = "home";
    syncDrawerActive("home");
    if (!S.home && S.homeRows.length === 0) view.innerHTML = skeletonHome();
    loadHome().then(function () {
      if (S.tab !== "home" || S.activeSection !== "home") return;
      if (!document.getElementById("libHomeRows") || !document.getElementById("homeChips")) {
        view.innerHTML = homeMarkup();
        bindHomeSearch();
      }
      paintLibRows("home");
      removeBoot();
    }).catch(function () {
      if (S.tab !== "home") return;
      view.innerHTML = '<div id="homeSearchResults" class="hidden" style="padding:8px 16px 16px"></div>' +
        errorView("Catalogue unavailable", "SuperBox could not reach the catalogue. Check the connection and try again.");
      paintLibRows("home");
      removeBoot();
    });
  }

  function renderSpotlight() {
    clearInterval(S.heroTimer);
    S.activeSection = "spotlight";
    syncDrawerActive("spotlight");
    function paintSpot() {
      var tvCap = document.documentElement.classList.contains("tv-mode") ? 14 : 20;
      var rowsHtml = (S.homeRows || []).map(function (r, i) {
        var items = r.items.slice(0, tvCap);
        return '<section class="section" id="spot-row-' + i + '">' +
          '<div class="section-head"><h2>' + esc(r.title) + ' <em>' + items.length + '</em></h2>' +
          '<button data-row="' + i + '">See All ›</button></div>' +
          '<div class="row-track">' + cards(items) + "</div></section>";
      }).join("");
      view.innerHTML = '<div class="page-head">' +
        '<button class="lib-back" data-go="home" aria-label="Back to Home">‹ Home</button>' +
        '<h1 class="page-title">Spotlight</h1>' +
        '<div class="page-sub">Featured cinema, new releases, and top rated picks</div>' +
        scopedTabSearchMarkup("spotlight", "Search Spotlight titles...") +
        '</div>' +
        '<div id="scopedTabResults" class="hidden" style="padding:0 16px 24px"></div>' +
        '<div id="scopedTabBody">' + (rowsHtml || '<div class="empty"><b>Loading Spotlight…</b></div>') + '</div>';
      bindScopedTabSearch("spotlight");
    }
    paintSpot();
    window.scrollTo(0, 0);
    if (!S.banners.length || !S.homeRows.length) {
      loadHome().then(function () {
        if (S.activeSection === "spotlight") paintSpot();
      }).catch(function () {});
    }
  }

  function paintLibRows(tab) {
    var host = document.getElementById(tab === "home" ? "libHomeRows" : "libTabRows");
    if (host && window.LIB && window.LIB.appendRows) {
      try { window.LIB.appendRows(host, tab); } catch (e) {}
    }
  }

  function startHero() {
    clearInterval(S.heroTimer);
    var track = document.getElementById("heroTrack");
    var dots = document.getElementById("heroDots");
    if (!track) return;
    var slides = $$(".hero-slide", track);
    if (!slides.length) return;
    var current = 0;
    function setActive(i) {
      current = ((i % slides.length) + slides.length) % slides.length;
      slides.forEach(function (s, k) {
        s.classList.toggle("active", k === current);
      });
      if (dots) {
        $$("button, i", dots).forEach(function (d, k) {
          d.classList.toggle("on", k === current);
        });
      }
      var b = S.banners && S.banners[current];
      if (b) setAmbientArtwork(b.bg || b.poster || "");
    }
    setActive(0);
    if (slides.length < 2) return;
    if (dots) {
      dots.onclick = function (ev) {
        var btn = ev.target.closest("[data-hero-dot]");
        if (!btn) return;
        setActive(num(btn.getAttribute("data-hero-dot"), 0));
      };
    }
    /* Native touch swipe support across crossfade slides */
    var touchX = 0, touchY = 0;
    track.addEventListener("touchstart", function (ev) {
      if (!ev.touches || !ev.touches.length) return;
      touchX = ev.touches[0].clientX;
      touchY = ev.touches[0].clientY;
    }, { passive: true });
    track.addEventListener("touchend", function (ev) {
      if (!ev.changedTouches || !ev.changedTouches.length) return;
      var dx = ev.changedTouches[0].clientX - touchX;
      var dy = ev.changedTouches[0].clientY - touchY;
      if (Math.abs(dx) > 42 && Math.abs(dx) > Math.abs(dy) * 1.2) {
        setActive(dx < 0 ? current + 1 : current - 1);
      }
    }, { passive: true });
    if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    S.heroTimer = setInterval(function () {
      if (document.hidden || !track.isConnected) return;
      setActive(current + 1);
    }, 6500);
  }

  function removeBoot() {
    if (!boot) return;
    setTimeout(function () {
      if (boot) {
        boot.classList.add("gone");
        setTimeout(function () { if (boot && boot.parentNode) boot.parentNode.removeChild(boot); }, 420);
      }
    }, 220);
  }

  function errorView(title, msg) {
    return '<div class="empty" style="padding-top:90px"><b>' + esc(title) + "</b>" + esc(msg) +
      '<div style="margin-top:18px"><button class="btn-primary" data-retry="1">Try again</button></div></div>';
  }

  // ---------------------------------------------------------------- library
  function isAnimeItem(it) {
    return /anime|animation|animated/i.test(String(it.genre || ""));
  }

  function buildTabData(tab) {
    var rows = S.homeRows || [];
    var cond = function () { return true; };
    if (tab === "movies") cond = function (it) { return it.stype === 1; };
    else if (tab === "series") cond = function (it) { return it.stype !== 1; };
    else if (tab === "anime") cond = function (it) { return isAnimeItem(it); };

    var selectedRows = rows;
    if (tab === "anime") {
      selectedRows = rows.filter(function (r) {
        return /anime|animation/i.test(r.title) || r.items.some(isAnimeItem);
      });
    }

    var cats = [];
    var all = [];
    selectedRows.forEach(function (r) {
      var its = dedupe(r.items.filter(cond));
      if (!its.length) return;
      all = all.concat(its);
      if (!cats.some(function (c) { return c.name === r.title; })) {
        cats.push({ name: r.title, items: its });
      }
    });
    all = dedupe(all);
    if (!all.length) {
      all = S.index.filter(cond);
      if (tab === "anime" && !all.length) all = S.index.filter(isAnimeItem);
      cats = [];
    }
    if (all.length) cats.unshift({ name: "All", items: all });
    return { cats: cats, all: all };
  }

  function scopedTabSearchMarkup(scope, placeholder) {
    return '<form class="scoped-search-bar" data-scoped-search="' + esc(scope) + '">' +
      '<svg class="ss-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"></circle><path d="m20 20-3.2-3.2"></path></svg>' +
      '<input type="search" class="ss-input" autocomplete="off" spellcheck="false" placeholder="' + esc(placeholder) + '">' +
      '<span class="ai-search-pill compact" aria-label="AI Smart Search"><i class="ai-spark-dot" aria-hidden="true">✦</i> AI Smart Search</span>' +
      '<button type="button" class="ss-clear hidden" aria-label="Clear">×</button>' +
      '<button type="submit" class="ss-go">Search</button>' +
      '</form>';
  }

  function bindScopedTabSearch(scope) {
    var form = view.querySelector('[data-scoped-search="' + scope + '"]');
    if (!form) return;
    var input = form.querySelector(".ss-input");
    var clearBtn = form.querySelector(".ss-clear");
    var resHost = document.getElementById("scopedTabResults");
    var bodyHost = document.getElementById("scopedTabBody");
    var tmr = 0;
    function reset() {
      if (resHost) { resHost.innerHTML = ""; resHost.classList.add("hidden"); }
      if (bodyHost) bodyHost.classList.remove("hidden");
      if (clearBtn) clearBtn.classList.add("hidden");
    }
    async function run(q) {
      q = String(q || "").trim();
      if (!q) { reset(); return; }
      if (clearBtn) clearBtn.classList.remove("hidden");
      if (bodyHost) bodyHost.classList.add("hidden");
      if (!resHost) return;
      resHost.classList.remove("hidden");
      var words = q.toLowerCase().split(/\s+/).filter(Boolean);
      var pool = (S.tabData[scope] && S.tabData[scope].all) || S.index || [];
      var local = pool.filter(function (it) {
        var h = (it.t + " " + it.genre + " " + it.country + " " + it.year).toLowerCase();
        return words.every(function (w) { return h.indexOf(w) >= 0; });
      }).slice(0, 30);
      resHost.innerHTML = '<div class="section-head"><h2>' + esc(scope) + ' matches for “' + esc(q) + '” <em>' + local.length + '</em></h2><button type="button" data-ss-reset="1">Clear</button></div>' +
        '<div class="grid" id="scopedTabGrid">' + (local.length ? cards(local, { withMatch: true }) : "") + '</div>';
      var rb = resHost.querySelector("[data-ss-reset]");
      if (rb) rb.onclick = function () { input.value = ""; reset(); };
      if (window.LIB && window.LIB.searchAll) {
        try {
          var remote = await window.LIB.searchAll(q);
          if (!resHost.isConnected) return;
          if (scope === "movies") {
            remote = (remote || []).filter(function (x) { return x && x.mt !== "tv" && !x.isSeries && x.kind !== "yt"; });
          } else if (scope === "series") {
            remote = (remote || []).filter(function (x) { return x && (x.mt === "tv" || x.isSeries) && x.kind !== "yt"; });
          } else if (scope === "anime") {
            remote = (remote || []).filter(function (x) {
              if (!x) return false;
              var gids = Array.isArray(x.genre_ids) ? x.genre_ids : [];
              if (gids.indexOf(16) >= 0) return true;
              if (x.anilist || x.kind === "arc") return true;
              var txt = ((x.t || "") + " " + (x.badge || "") + " " + (x.overview || "")).toLowerCase();
              return /anime|animation|shonen|isekai|manga/.test(txt);
            });
          }
          if (window.SC && window.SC.dedupeItems) remote = window.SC.dedupeItems(remote);
          var seenLocal = {};
          local.forEach(function (x) { seenLocal[String(x.t || "").toLowerCase().replace(/[^a-z0-9]+/g, "")] = 1; });
          remote = (remote || []).filter(function (x) {
            var tk = String((x && (x.t || x.title)) || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
            return !tk || !seenLocal[tk];
          });
          var grid = document.getElementById("scopedTabGrid");
          if (grid) {
            var combined = local.concat((remote || []).slice(0, 30));
            var seenAll = {};
            combined = combined.filter(function (x) {
              var k = aiKey(x);
              if (!k || seenAll[k]) return false;
              seenAll[k] = 1;
              return true;
            });
            var smart = await aiSmartSearch(q, [combined], { partition: "safe", scope: scope });
            if (!resHost.isConnected || !document.getElementById("scopedTabGrid")) return;
            grid = document.getElementById("scopedTabGrid");
            grid.innerHTML = smart.items.length ? cards(smart.items, { withMatch: true }) :
              '<div class="empty" style="grid-column:1/-1"><b>No results in ' + esc(scope) + '</b>Try another title or clear the search.</div>';
            var cntEl = resHost.querySelector(".section-head em");
            if (cntEl) cntEl.textContent = String(smart.items.length);
            if (smart.ai) {
              var h2 = resHost.querySelector(".section-head h2");
              if (h2 && !h2.querySelector(".ai-smart-badge")) h2.insertAdjacentHTML("beforeend", AI_BADGE);
            }
          }
        } catch (e) {}
      }
    }
    form.onsubmit = function (ev) { ev.preventDefault(); clearTimeout(tmr); run(input.value); };
    input.oninput = function () {
      var v = input.value.trim();
      if (clearBtn) clearBtn.classList.toggle("hidden", !v);
      if (!v) { reset(); return; }
      clearTimeout(tmr);
      tmr = setTimeout(function () { run(v); }, 180);
    };
    if (clearBtn) clearBtn.onclick = function () { input.value = ""; reset(); input.focus(); };
  }

  function libraryMarkup(tab, data) {
    var titles = { movies: "Movies", series: "Series", anime: "Anime" };
    var placeholders = {
      movies: "Search Movies...",
      series: "Search Series...",
      anime: "Search Anime..."
    };
    var cats = data.cats.length ? data.cats : [{ name: "All", items: [] }];
    var active = S.catByTab[tab] || "All";
    if (!cats.some(function (c) { return c.name === active; })) active = "All";
    var cat = cats.filter(function (c) { return c.name === active; })[0] || cats[0];
    var chips = cats.map(function (c) {
      return '<button class="chip' + (c.name === active ? " on" : "") + '" data-cat="' + esc(c.name) + '">' + esc(c.name) + "</button>";
    }).join("");
    return '<div class="page-head">' +
      '<h1 class="page-title">' + titles[tab] + "</h1>" +
      '<div class="page-sub" id="gridCount">' + cat.items.length + " titles · Ad-free</div>" +
      scopedTabSearchMarkup(tab, placeholders[tab] || ("Search " + titles[tab] + "...")) +
      "</div>" +
      '<div id="scopedTabResults" class="hidden" style="padding:0 16px 24px"></div>' +
      '<div id="scopedTabBody">' +
      '<div class="chips" id="catChips">' + chips + "</div>" +
      '<div class="grid" id="gridWrap">' + (cat.items.length ? cards(cat.items) : "") + "</div>" +
      (!cat.items.length ? '<div class="empty"><b>Nothing here yet</b>Try another category.</div>' : "") +
      '<div id="libTabRows" class="lib-rows"></div></div>';
  }

  function renderLibrary(tab) {
    clearInterval(S.heroTimer);
    S.activeSection = tab;
    syncDrawerActive(tab);
    view.innerHTML = '<div class="page-head"><div class="sk" style="width:105px;height:10px;margin-bottom:10px"></div><div class="sk" style="width:190px;height:31px;border-radius:9px"></div></div>' +
      '<div class="chips"><span class="sk" style="width:62px;height:32px;border-radius:999px"></span><span class="sk" style="width:90px;height:32px;border-radius:999px"></span><span class="sk" style="width:76px;height:32px;border-radius:999px"></span></div>' +
      '<div class="grid">' + Array(9).join('<div class="sk sk-poster"></div>') + "</div>";
    paintLibRows(tab);
    loadHome().then(function () {
      if (S.tab !== tab || S.activeSection !== tab) return;
      var data = buildTabData(tab);
      S.tabData[tab] = data;
      view.innerHTML = libraryMarkup(tab, data);
      bindScopedTabSearch(tab);
      paintLibRows(tab);
      removeBoot();
    }).catch(function () {
      if (S.tab !== tab) return;
      view.innerHTML = '<div class="page-head"><h1 class="page-title">' + esc(tab) + '</h1>' + scopedTabSearchMarkup(tab, "Search " + tab + "...") + '</div>' +
        '<div id="scopedTabResults" class="hidden" style="padding:0 16px 24px"></div>' +
        '<div id="scopedTabBody">' + errorView("Library unavailable", "The catalogue could not be loaded.") + '<div id="libTabRows" class="lib-rows"></div></div>';
      bindScopedTabSearch(tab);
      paintLibRows(tab);
      removeBoot();
    });
  }

  // ---------------------------------------------------------------- me
  function qualityText(h) {
    if (h === 480) return "480p";
    if (h === 720) return "720p";
    if (h === 1080) return "1080p";
    return "Auto";
  }

  function getTheme() {
    return "vivid";
  }
  function applyTheme() {
    try { localStorage.removeItem("sb.theme"); } catch (e) {}
    document.documentElement.removeAttribute("data-theme");
    if (document.body) document.body.removeAttribute("data-theme");
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", "#060812");
    return "vivid";
  }
  function toggleTheme() {
    return applyTheme();
  }
  function isContinueHidden() {
    try { return localStorage.getItem("sb.read.hideContinue") === "1"; } catch (e) { return false; }
  }
  function setContinueHidden(hidden) {
    try { localStorage.setItem("sb.read.hideContinue", hidden ? "1" : "0"); } catch (e) {}
    if (window.READER && typeof window.READER.setContinueHidden === "function") {
      try { window.READER.setContinueHidden(!!hidden); } catch (e) {}
    }
  }

  var settingsTab = "interface";
  function renderMe(tabName) {
    if (tabName) settingsTab = tabName;
    clearInterval(S.heroTimer);
    S.activeSection = "me";
    syncDrawerActive("me");
    var version = "2.0.0";
    try { if (window.SBAndroid && window.SBAndroid.version) version = window.SBAndroid.version(); } catch (e) {}
    var lg = window.SBLiquidGlass || window.LiquidGlass;
    var gCfg = (lg && lg.getConfig) ? lg.getConfig() : { preset: "full", shaderAnim: true, engine: "webgl2" };
    var hideCont = isContinueHidden();
    var zoomPct = getZoomPct();
    var subCfg = getSubStyle();
    var tabs = [
      ["interface", "Interface & Glass"],
      ["subtitles", "Subtitles & Preview"],
      ["torrents", "Torrents & Debrid"],
      ["vpn", "Shield VPN"],
      ["downloads", "Downloads"],
      ["shortcuts", "Shortcuts"],
      ["about", "About v" + esc(version)]
    ];

    function tabBody() {
      if (settingsTab === "subtitles") {
        return '<h2 class="set-panel-title">Subtitles &amp; Preview</h2>' +
          '<div class="sub-preview-box"><span id="setSubPreview" class="sub-preview-cue" style="font-size:' + subCfg.size + '%;color:' + esc(subCfg.color) + ';background:' + esc(subCfg.bg) + ';text-shadow:' + esc(subCfg.edge) + '">SuperBox v2.0.0 · Clear subtitle preview across dark and bright scenes.</span></div>' +
          '<div class="set-row"><div class="set-row-copy"><b>Subtitle Size</b><span id="setSubSizeVal">' + subCfg.size + '%</span></div><input id="setSubSize" type="range" min="80" max="165" step="5" value="' + subCfg.size + '"></div>' +
          '<div class="set-row"><div class="set-row-copy"><b>Text Color</b><span>Applies immediately to video cues</span></div><div style="display:flex;gap:6px">' +
          [["#ffffff", "White"], ["#ffc105", "Warm Gold"], ["#38bdf8", "Cyan"], ["#4ade80", "Emerald"]].map(function (c) {
            return '<button type="button" class="stream-btn' + (subCfg.color === c[0] ? " go" : " dl") + '" data-sub-color="' + c[0] + '">' + c[1] + '</button>';
          }).join("") + '</div></div>' +
          '<div class="set-row"><div class="set-row-copy"><b>Background Pill</b><span>Contrast behind captions</span></div><div style="display:flex;gap:6px">' +
          [["rgba(0, 0, 0, 0.65)", "Dark Glass"], ["rgba(0, 0, 0, 0.92)", "Solid Black"], ["transparent", "None"]].map(function (b) {
            return '<button type="button" class="stream-btn' + (subCfg.bg === b[0] ? " go" : " dl") + '" data-sub-bg="' + esc(b[0]) + '">' + b[1] + '</button>';
          }).join("") + '</div></div>';
      }
      if (settingsTab === "torrents") {
        return '<h2 class="set-panel-title">Torrents &amp; Debrid</h2><div id="setTorForm">' +
          '<div class="set-row"><div class="set-row-copy"><b>Real-Debrid API Key</b><span>Optional instant cached HTTPS resolution</span></div><input id="torRdKey" class="tor-input" type="password" placeholder="RD token" style="max-width:260px"></div>' +
          '<div class="set-row"><div class="set-row-copy"><b>AllDebrid API Key</b><span>Optional cached torrent unlocker</span></div><input id="torAdKey" class="tor-input" type="password" placeholder="AD apikey" style="max-width:260px"></div>' +
          '<div class="set-row"><div class="set-row-copy"><b>TorBox API Key</b><span>Optional TorBox cached token</span></div><input id="torTbKey" class="tor-input" type="password" placeholder="TorBox key" style="max-width:260px"></div>' +
          '<div class="set-row"><div class="set-row-copy"><b>Custom Torznab (Prowlarr / Jackett)</b><span>Optional private indexer URL + API key</span></div><div style="display:flex;gap:6px;flex-wrap:wrap"><input id="torTzUrl" class="tor-input" type="url" placeholder="http://.../torznab" style="min-width:170px"><input id="torTzKey" class="tor-input" type="password" placeholder="API key" style="max-width:130px"></div></div>' +
          '<div class="set-row"><div class="set-row-copy"><b>Speed Caps (KB/s, 0 = Unlimited)</b><span>Download &amp; Upload swarm limits</span></div><div style="display:flex;gap:6px"><input id="torDownLim" class="tor-input" type="number" min="0" placeholder="Down KB/s" style="width:110px"><input id="torUpLim" class="tor-input" type="number" min="0" placeholder="Up KB/s" style="width:110px"></div></div>' +
          '<div style="display:flex;justify-content:flex-end;margin-top:12px"><button type="button" class="btn-primary" id="torSaveBtn">Save Torrent &amp; Debrid Settings</button></div>' +
          '</div>';
      }
      if (settingsTab === "vpn") {
        var isUp = vpnOn(vpnState);
        return '<h2 class="set-panel-title">SuperBox Shield VPN</h2>' +
          '<div class="set-row"><div class="set-row-copy"><b>SuperBox Shield (WARP)</b><span>' + (isUp ? ("Connected · " + esc((vpnState && (vpnState.egress || vpnState.regionLabel)) || "Protected")) : "Disconnected / Checking") + '</span></div>' +
          '<button type="button" class="btn-primary" data-setting="vpn">Open Shield Drawer</button></div>' +
          '<div class="set-row"><div class="set-row-copy"><b>Auto-Region Routing</b><span>Automatically match source optimal exit</span></div><button type="button" class="stream-btn ' + (vpnAutoOn() ? "go" : "dl") + '" id="setVpnAutoBtn">' + (vpnAutoOn() ? "ON" : "OFF") + '</button></div>';
      }
      if (settingsTab === "downloads") {
        return '<h2 class="set-panel-title">Offline Downloads</h2>' +
          '<div class="set-row"><div class="set-row-copy"><b>Concurrent Workers</b><span id="setDlConcVal">' + (DL.config.maxConnections || 4) + ' connections</span></div><input id="setDlConc" type="range" min="2" max="12" step="1" value="' + (DL.config.maxConnections || 4) + '"></div>' +
          '<div class="set-row"><div class="set-row-copy"><b>Queue Actions</b><span>Manage all active video, manga, book &amp; torrent jobs</span></div><div style="display:flex;gap:8px"><button type="button" class="stream-btn dl" id="setDlPauseAll">Pause All</button><button type="button" class="stream-btn go" id="setDlResumeAll">Resume All</button></div></div>';
      }
      if (settingsTab === "shortcuts") {
        return '<h2 class="set-panel-title">Gestures &amp; Remote Shortcuts</h2>' +
          '<div class="set-row"><div class="set-row-copy"><b>Touch Player Gestures</b><span>Left vertical swipe: Brightness · Right vertical swipe: Volume · Double-tap: ±10s seek</span></div></div>' +
          '<div class="set-row"><div class="set-row-copy"><b>Android TV D-Pad &amp; Keyboard</b><span>Left Rail / Up to Omnibox · Play/Pause Space/Center · Seek Left/Right · Back closes detail or reader</span></div></div>';
      }
      if (settingsTab === "about") {
        return '<h2 class="set-panel-title">About SuperBox</h2>' +
          '<div class="set-row"><div class="set-row-copy"><b>SuperBox Universal v' + esc(version) + '</b><span>Zero Ads · Zero Account · Native Torrents · 4 Book Sources · Free Live TV</span></div><button type="button" class="stream-btn go" id="setCheckUpdBtn">Check Updates</button></div>' +
          '<div class="set-row"><div class="set-row-copy"><b>Temporary UI Cache</b><span>Reset quality, speed and local UI state</span></div><button type="button" class="stream-btn dl" data-setting="clear">Clear Cache</button></div>';
      }
      return '<h2 class="set-panel-title">Interface &amp; Live Liquid Glass</h2>' +
        '<div class="set-row"><div class="set-row-copy"><b>Liquid Glass Quality Preset</b><span>Full Liquid Glass optical shader + blur, or Balanced for lighter GPU load (' + esc(String(gCfg.engine || "webgl2").toUpperCase()) + ')</span></div>' +
        '<div class="set-seg"><button type="button" class="stream-btn ' + (gCfg.preset !== "balanced" ? "go" : "dl") + '" data-glass-preset="full">Full Liquid Glass</button>' +
        '<button type="button" class="stream-btn ' + (gCfg.preset === "balanced" ? "go" : "dl") + '" data-glass-preset="balanced">Balanced</button></div></div>' +
        '<div class="set-row"><div class="set-row-copy"><b>Vivid Color Shader Motion</b><span>Flowing sapphire, indigo, violet &amp; emerald silk-mesh backdrop</span></div>' +
        '<button type="button" class="stream-btn ' + (gCfg.shaderAnim !== false ? "go" : "dl") + '" id="setShaderAnimBtn" data-glass-anim="' + (gCfg.shaderAnim !== false ? "1" : "0") + '">' + (gCfg.shaderAnim !== false ? "Animated" : "Still Vivid") + '</button></div>' +
        '<div class="set-row"><div class="set-row-copy"><b>Interface Zoom</b><span id="setZoomVal">' + zoomPct + '% scale</span></div><input id="setZoomRange" type="range" min="80" max="140" step="5" value="' + zoomPct + '"></div>' +
        '<div class="set-row"><div class="set-row-copy"><b>Default Playback Quality</b><span>Preferred stream tier</span></div><button type="button" class="stream-btn dl" data-setting="quality">' + qualityText(S.quality) + '</button></div>' +
        '<div class="set-row"><div class="set-row-copy"><b>Autoplay Next Episode</b><span>Advance automatically at episode end</span></div><button type="button" class="stream-btn ' + (S.autoplay ? "go" : "dl") + '" data-setting="autoplay">' + (S.autoplay ? "ON" : "OFF") + '</button></div>' +
        '<div class="set-row"><div class="set-row-copy"><b>Hide "Continue Reading" Shelf</b><span>Toggle reading history row</span></div><button type="button" class="stream-btn ' + (hideCont ? "go" : "dl") + '" data-setting="hide-continue">' + (hideCont ? "Hidden" : "Visible") + '</button></div>' +
        '<div class="set-row"><div class="set-row-copy"><b>Refresh Catalogue</b><span>Fetch newest rows from upstream</span></div><button type="button" class="stream-btn dl" data-setting="refresh">Refresh</button></div>';
    }

    view.innerHTML = '<div class="set-shell">' +
      '<div class="page-head" style="padding:0"><h1 class="page-title">Settings</h1><div class="page-sub">Customize Interface &amp; Liquid Glass, subtitles, Torrents/Debrid, Shield VPN and offline downloads.</div></div>' +
      '<div class="set-layout">' +
      '<div class="set-nav" role="tablist">' + tabs.map(function (t) {
        return '<button type="button" class="set-nav-tab' + (settingsTab === t[0] ? " active" : "") + '" data-set-tab="' + t[0] + '">' + t[1] + '</button>';
      }).join("") + '</div>' +
      '<div class="set-right">' +
      '<div class="set-panel" id="setPanelBody">' + tabBody() + '</div>' +
      '<div id="setGlassLabHost"></div>' +
      '</div></div></div>';

    $$("[data-set-tab]", view).forEach(function (b) {
      b.onclick = function () { renderMe(b.getAttribute("data-set-tab")); };
    });
    $$("[data-glass-preset]", view).forEach(function (b) {
      b.onclick = function () {
        var preset = b.getAttribute("data-glass-preset") === "balanced" ? "balanced" : "full";
        if (lg && lg.set) lg.set({ preset: preset });
        toast(preset === "balanced" ? "Glass preset: Balanced" : "Glass preset: Full Liquid Glass");
        renderMe("interface");
      };
    });
    var animBtn = document.getElementById("setShaderAnimBtn");
    if (animBtn) animBtn.onclick = function () {
      var nextAnim = !(lg && lg.getConfig && lg.getConfig().shaderAnim);
      if (lg && lg.set) lg.set({ shaderAnim: nextAnim });
      toast(nextAnim ? "Vivid Color Shader animated" : "Vivid Color Shader paused (Still Vivid)");
      renderMe("interface");
    };
    if (settingsTab === "interface" && window.SBGlassLab && typeof window.SBGlassLab.mount === "function") {
      window.SBGlassLab.mount(document.getElementById("setGlassLabHost"));
    }
    var zr = document.getElementById("setZoomRange");
    if (zr) zr.oninput = function () {
      var z = applyInterfaceZoom(zr.value);
      var zv = document.getElementById("setZoomVal");
      if (zv) zv.textContent = z + "% scale";
    };
    var sSz = document.getElementById("setSubSize");
    if (sSz) sSz.oninput = function () {
      var c = applySubtitleStyle({ size: Number(sSz.value) });
      var pv = document.getElementById("setSubPreview");
      var sv = document.getElementById("setSubSizeVal");
      if (pv) pv.style.fontSize = c.size + "%";
      if (sv) sv.textContent = c.size + "%";
    };
    $$("[data-sub-color]", view).forEach(function (b) {
      b.onclick = function () { applySubtitleStyle({ color: b.getAttribute("data-sub-color") }); renderMe("subtitles"); };
    });
    $$("[data-sub-bg]", view).forEach(function (b) {
      b.onclick = function () { applySubtitleStyle({ bg: b.getAttribute("data-sub-bg") }); renderMe("subtitles"); };
    });
    if (settingsTab === "torrents") {
      dlFetch("/api/settings/torrents").then(function (r) {
        var cfg = (r && r.config) || {};
        var rd = document.getElementById("torRdKey"); if (rd) rd.placeholder = cfg.hasRealDebrid ? "Configured (leave blank to keep)" : "RD token";
        var ad = document.getElementById("torAdKey"); if (ad) ad.placeholder = cfg.hasAllDebrid ? "Configured (leave blank to keep)" : "AD apikey";
        var tb = document.getElementById("torTbKey"); if (tb) tb.placeholder = cfg.hasTorBox ? "Configured (leave blank to keep)" : "TorBox key";
        var tu = document.getElementById("torTzUrl"); if (tu && cfg.torznabUrl) tu.value = cfg.torznabUrl;
        var dl = document.getElementById("torDownLim"); if (dl) dl.value = cfg.downloadLimitKbps || 0;
        var ul = document.getElementById("torUpLim"); if (ul) ul.value = cfg.uploadLimitKbps || 0;
      }).catch(function () {});
      var saveBtn = document.getElementById("torSaveBtn");
      if (saveBtn) saveBtn.onclick = function () {
        var patch = {
          torznabUrl: (document.getElementById("torTzUrl") && document.getElementById("torTzUrl").value) || "",
          downloadLimitKbps: Number((document.getElementById("torDownLim") && document.getElementById("torDownLim").value) || 0),
          uploadLimitKbps: Number((document.getElementById("torUpLim") && document.getElementById("torUpLim").value) || 0)
        };
        var rk = document.getElementById("torRdKey") && document.getElementById("torRdKey").value.trim(); if (rk) patch.realDebridKey = rk;
        var ak = document.getElementById("torAdKey") && document.getElementById("torAdKey").value.trim(); if (ak) patch.allDebridKey = ak;
        var bk = document.getElementById("torTbKey") && document.getElementById("torTbKey").value.trim(); if (bk) patch.torBoxKey = bk;
        var tk = document.getElementById("torTzKey") && document.getElementById("torTzKey").value.trim(); if (tk) patch.torznabKey = tk;
        dlFetch("/api/settings/torrents", patch).then(function () { toast("Torrent & Debrid settings saved"); renderMe("torrents"); })
          .catch(function (e) { toast("Save failed: " + String((e && e.message) || e)); });
      };
    }
    var dlc = document.getElementById("setDlConc");
    if (dlc) dlc.onchange = function () {
      var val = Number(dlc.value) || 4;
      dlFetch("/api/dl/config", { maxConnections: val }).then(function (r) {
        if (r && r.config) DL.config = r.config;
        var lbl = document.getElementById("setDlConcVal"); if (lbl) lbl.textContent = val + " connections";
        toast("Workers set to " + val);
      }).catch(function () {});
    };
    var dpAll = document.getElementById("setDlPauseAll");
    if (dpAll) dpAll.onclick = function () { dlFetch("/api/dl/pause-all", {}).then(function () { toast("Paused all downloads"); }); };
    var drAll = document.getElementById("setDlResumeAll");
    if (drAll) drAll.onclick = function () { dlFetch("/api/dl/resume-all", {}).then(function () { toast("Resumed downloads"); }); };
    var va = document.getElementById("setVpnAutoBtn");
    if (va) va.onclick = function () { setVpnAuto(!vpnAutoOn()); renderMe("vpn"); };
    var upd = document.getElementById("setCheckUpdBtn");
    if (upd) upd.onclick = function () {
      toast("Checking GitHub releases…");
      if (window.SB_UPDATER && window.SB_UPDATER.check) {
        window.SB_UPDATER.check(true).then(function (res) {
          if (!res) { toast("Could not reach GitHub"); return; }
          toast(res.latest === version ? ("Up to date (" + version + ")") : ("New version available: v" + res.latest));
        });
      }
    };
    removeBoot();
  }

  /* ---------------------------------------------------------- Shield VPN */
  var vpnState = null;
  var vpnGateTimer = 0;
  var VPN_REGIONS = [
    ["auto", "Global"], ["us", "United States"], ["ca", "Canada"], ["uk", "United Kingdom"],
    ["au", "Australia"], ["in", "India"], ["de", "Germany"], ["jp", "Japan"],
    ["sg", "Singapore"], ["hk", "Hong Kong"], ["kr", "South Korea"], ["fr", "France"], ["br", "Brazil"]
  ];
  var VPN_SERVERS = [
    { id: "auto", n: "Global / Automatic", d: "Fastest anycast anchor" },
    { id: "in", n: "India", d: "Mumbai · Delhi · Chennai" },
    { id: "us", n: "United States", d: "Ashburn · New York · Los Angeles" },
    { id: "ca", n: "Canada", d: "Toronto · Vancouver" },
    { id: "uk", n: "United Kingdom", d: "London · Manchester" },
    { id: "au", n: "Australia", d: "Sydney · Melbourne" },
    { id: "de", n: "Germany", d: "Frankfurt · Munich" },
    { id: "jp", n: "Japan", d: "Tokyo · Osaka" },
    { id: "sg", n: "Singapore", d: "Singapore edge" },
    { id: "hk", n: "Hong Kong", d: "Hong Kong edge" },
    { id: "kr", n: "South Korea", d: "Seoul edge" },
    { id: "fr", n: "France", d: "Paris · Marseille" },
    { id: "br", n: "Brazil", d: "São Paulo edge" }
  ];
  function vpnApi(path) {
    return fetch(path, { cache: "no-store" }).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    });
  }
  function vpnOn(st) { return !!(st && st.ok); }
  function vpnOff(st) { return !!(st && (st.off || st.enabled === false)); }
  function vpnAutoOn() {
    try { return localStorage.getItem("sb.vpn.auto") !== "0"; } catch (e) { return true; }
  }
  function setVpnAuto(on) {
    try { localStorage.setItem("sb.vpn.auto", on ? "1" : "0"); } catch (e) {}
  }
  function fmtUptime(sec) {
    sec = num(sec, 0);
    if (!sec) return "—";
    return sec > 3600
      ? Math.floor(sec / 3600) + "h " + Math.floor((sec % 3600) / 60) + "m"
      : Math.floor(sec / 60) + "m " + (sec % 60) + "s";
  }
  function vpnShortCode(st) {
    var reg = st && st.region ? String(st.region).trim() : "";
    if (reg && reg !== "auto" && reg.length <= 4) return reg.toUpperCase();
    var eg = st && (st.egress || st.regionLabel) ? String(st.egress || st.regionLabel) : "";
    var map = {
      india: "IN", "united states": "US", usa: "US", "united kingdom": "UK", uk: "UK",
      singapore: "SG", japan: "JP", germany: "DE", netherlands: "NL", canada: "CA",
      france: "FR", australia: "AU", switzerland: "CH", sweden: "SE", poland: "PL"
    };
    var low = eg.toLowerCase();
    for (var k in map) { if (low.indexOf(k) >= 0) return map[k]; }
    if (/^[A-Za-z]{2}$/.test(eg.trim())) return eg.trim().toUpperCase();
    return "ON";
  }
  function paintVpnChip(st) {
    var chip = $("#vpnChip");
    if (!chip) return;
    var on = vpnOn(st);
    var off = vpnOff(st);
    var failed = !!st && st.state === "error";
    var wait = !on && !off && !failed;
    chip.classList.toggle("ok", on);
    chip.classList.toggle("off", off);
    chip.classList.toggle("err", failed && !on && !off);
    chip.classList.toggle("wait", wait);
    var dot = $("#vpnChipDot");
    if (dot) {
      dot.classList.toggle("ok", on);
      dot.classList.toggle("off", off);
      dot.classList.toggle("err", failed && !on && !off);
      dot.classList.toggle("wait", wait);
    }
    var codeEl = $("#vpnChipCode");
    var label = $("#vpnChipLabel");
    var sub = $("#vpnChipSub");
    var ping = $("#vpnChipPing");
    var code = on ? vpnShortCode(st) : off ? "OFF" : failed ? "ERR" : "…";
    if (codeEl) codeEl.textContent = code;
    if (label) label.textContent = on ? "Protected" : off ? "Shield Off" : failed ? "Retry" : "Connecting…";
    if (sub) {
      var eg = (st && (st.egress || st.regionLabel)) || "";
      sub.textContent = on ? (eg ? (code + " · " + eg) : (code + " · Shield")) : off ? "Direct route" : "Background tunnel";
    }
    if (ping) ping.textContent = off ? "VPN Off" : (st && st.ping > 0 ? st.ping + " ms" : (wait ? "Syncing" : "Shield"));
    var desc = on ? ("Protected · " + code + (st && st.ping > 0 ? " · " + st.ping + " ms" : ""))
      : off ? "Shield Off · Direct"
      : failed ? "Shield error · Tap to retry"
      : "Shield connecting…";
    chip.setAttribute("aria-label", desc);
    chip.setAttribute("title", desc);
  }
  function paintVpnServerList(filter) {
    var host = $("#vpnServerList");
    if (!host) return;
    var f = String(filter || "").toLowerCase();
    var region = (vpnState && vpnState.region) || "auto";
    var sig = region + "\n" + f;
    if (host.dataset.vpnSig === sig) return;
    host.dataset.vpnSig = sig;
    var list = VPN_SERVERS.filter(function (s) {
      if (!f) return true;
      return (s.n + " " + s.id + " " + (s.d || "")).toLowerCase().indexOf(f) >= 0;
    });
    host.innerHTML = list.map(function (s) {
      var active = s.id === region;
      return '<button type="button" class="vpn-server' + (active ? " on" : "") + '" data-vpn-region="' + esc(s.id) + '">' +
        '<span class="vpn-server-l"><span class="vpn-code">' + esc(s.id === "auto" ? "GLB" : s.id.toUpperCase()) + '</span>' +
        '<span class="vpn-server-txt"><b>' + esc(s.n) + '</b><i>' + esc(s.d || "") + '</i></span></span>' +
        '<span class="vpn-server-check">' + (active ? "ACTIVE" : "Connect") + '</span></button>';
    }).join("") || '<div class="vpn-panel-note">No country matches that search.</div>';
  }
  function paintVpnSheet(st) {
    if (!S.sheetOpen || !$("#vpnSheetToggle")) return;
    var on = vpnOn(st);
    var off = vpnOff(st);
    var failed = !!st && st.state === "error";
    var stateEl = $("#vpnSheetState");
    if (stateEl) stateEl.textContent = on ? "Connected" : off ? "Disconnected" : failed ? "Needs retry" : ((st && st.phase) || "Connecting…");
    var dot = $("#vpnSheetDot");
    if (dot) {
      dot.className = "vpn-chip-dot" + (on ? " ok" : off ? " off" : failed ? " err" : " wait");
    }
    var ping = $("#vpnSheetPing");
    if (ping) ping.textContent = off ? "Direct route" : (st && st.ping > 0 ? st.ping + " ms" : "— ms");
    if ($("#vpnSheetCountry")) $("#vpnSheetCountry").textContent = off ? "Direct" : ((st && (st.egress || st.regionLabel)) || "—");
    if ($("#vpnSheetCity")) $("#vpnSheetCity").textContent = off ? "—" : ((st && (st.city || st.colo)) || "—");
    if ($("#vpnSheetIp")) $("#vpnSheetIp").textContent = off ? "Host" : ((st && st.ip) || "—");
    if ($("#vpnSheetUptime")) $("#vpnSheetUptime").textContent = off ? "—" : fmtUptime(st && st.uptime);
    var toggle = $("#vpnSheetToggle");
    var lbl = $("#vpnSheetToggleLabel");
    var sub = $("#vpnSheetToggleSub");
    if (toggle) {
      toggle.disabled = false;
      toggle.classList.toggle("on", on);
      toggle.classList.toggle("off", off);
      toggle.setAttribute("aria-pressed", String(on));
    }
    if (lbl) lbl.textContent = off ? "VPN OFF — Tap to Connect" : (on ? "VPN ON — Shield Protected" : "Connecting Shield…");
    if (sub) sub.textContent = off ? "Direct connection active" : (on ? "Tap to disconnect tunnel" : "Negotiating WARP MASQUE anchor");
    var auto = $("#vpnAuto");
    if (auto) auto.checked = vpnAutoOn();
    paintVpnServerList($("#vpnServerSearch") ? $("#vpnServerSearch").value : "");
  }
  function refreshVpnPing() {
    if (!vpnOn(vpnState)) return;
    vpnApi("/api/vpn/ping").then(function (p) {
      if (p && p.ping > 0 && vpnState) {
        vpnState.ping = p.ping;
        paintVpnChip(vpnState);
        paintVpnSheet(vpnState);
      }
    }).catch(function () {});
  }
  function vpnToggleNow() {
    var off = vpnOff(vpnState);
    var toggle = $("#vpnSheetToggle");
    var lbl = $("#vpnSheetToggleLabel");
    if (toggle) toggle.disabled = true;
    if (lbl) lbl.textContent = off ? "Connecting Shield…" : "Disconnecting Shield…";
    var region = (vpnState && (vpnState.preferred || vpnState.region)) || "auto";
    var call = off
      ? vpnApi("/api/vpn/on?region=" + enc(region || "auto"))
      : vpnApi("/api/vpn/off");
    call.then(function (st) {
      paintVpnGate(st);
      toast(off ? "VPN connected through the Shield." : "VPN off. Using a direct connection.");
    }).catch(function (e) {
      toast((off ? "Could not connect the VPN: " : "Could not disconnect the VPN: ") + ((e && e.message) || "error"));
    }).then(function () {
      if (toggle) toggle.disabled = false;
      paintVpnSheet(vpnState);
    });
  }
  function vpnChooseServer(region) {
    var off = vpnOff(vpnState);
    var note = $("#vpnPanelNote");
    if (note) note.textContent = (off ? "Bringing the Shield up through " : "Switching the Shield to ") +
      ((VPN_SERVERS.filter(function (s) { return s.id === region; })[0] || {}).n || region);
    var call = off
      ? vpnApi("/api/vpn/on?region=" + enc(region || "auto"))
      : vpnApi("/api/vpn/switch?region=" + enc(region || "auto"));
    call.then(function (st) {
      paintVpnGate(st);
      if (note) note.textContent = "Cloudflare WARP endpoints are anycast. The egress shown is the real country reported by the live tunnel.";
      toast("VPN server: " + ((VPN_SERVERS.filter(function (s) { return s.id === region; })[0] || {}).n || region));
    }).catch(function (e) {
      if (note) note.textContent = (e && e.message) || "Server switch failed.";
    });
  }
  function paintVpnGate(st) {
    var gate = document.getElementById("vpnGate");
    if (!gate) return;
    vpnState = st || vpnState;
    var on = vpnOn(st);
    var off = vpnOff(st);
    var failed = !!st && st.state === "error";
    var phase = (st && st.phase) || "";
    /* Instant launch: bypass full-screen blocking VPN gate; status lives in #vpnChip */
    gate.classList.add("hidden");
    gate.classList.toggle("on", on);
    gate.classList.toggle("err", failed && !off);
    var title = document.getElementById("vpnTitle");
    var msg = document.getElementById("vpnMsg");
    if (title) title.textContent = off ? "VPN disconnected" : on ? "Shield connected" :
      (failed ? "Shield needs a retry" : (phase || "Connecting the Shield"));
    if (msg) msg.textContent = off
      ? "The VPN is off. SuperBox is using a clean direct connection until you reconnect."
      : on
        ? "Anonymous WARP tunnel is live. Every request in SuperBox rides it."
        : (failed
          ? "The tunnel did not come up. Retry, or pick another regional profile."
          : (phase && /endpoint/i.test(phase)
            ? "Trying the fastest MASQUE anchor for " + ((st && st.regionLabel) || "your region") + ". This can take a few seconds."
            : "Establishing an anonymous WARP tunnel. Every catalogue, image and stream stays behind it."));
    var bar = document.getElementById("vpnBar");
    if (bar) {
      var pct = st && typeof st.progress === "number" ? st.progress : (on || off ? 100 : 4);
      if (failed) pct = 100;
      bar.style.width = Math.max(3, Math.min(100, pct)) + "%";
    }
    var engine = document.getElementById("vpnEngine");
    if (engine) engine.textContent = (st && st.engine) || "usque · MASQUE";
    var rl = document.getElementById("vpnRegionLabel");
    if (rl) rl.textContent = (st && st.regionLabel) || "Global";
    var eg = document.getElementById("vpnEgress");
    if (eg) eg.textContent = off ? "Direct" : ((st && (st.egress || st.ip)) || "—");
    var wp = document.getElementById("vpnWarp");
    if (wp) wp.textContent = off ? "OFF" : (st && st.warp ? "ON" : (failed ? "OFF" : (st && st.state ? String(st.state).toUpperCase() : "OFF")));
    var err = document.getElementById("vpnErr");
    if (err) err.textContent = (st && st.error) && !off ? st.error : "";
    var me = document.getElementById("meVpnState");
    if (me) me.textContent = off
      ? "Disconnected · Direct"
      : on ? ("Connected · " + (st.egress || st.regionLabel || "WARP") + (st.city ? " · " + st.city : ""))
        : (failed ? "Retry needed" : (phase || "Connecting"));
    var sel = document.getElementById("vpnRegion");
    if (sel && st && st.region && document.activeElement !== sel) {
      try { sel.value = st.region; } catch (e) {}
    }
    paintVpnChip(st);
    paintVpnSheet(st);
  }
  function watchVpnGate() {
    clearTimeout(vpnGateTimer);
    vpnApi("/api/vpn/status").then(function (st) {
      paintVpnGate(st);
      vpnGateTimer = setTimeout(watchVpnGate, vpnOff(st) ? 14000 : (vpnOn(st) ? 8000 : 1600));
    }).catch(function () {
      var gate = document.getElementById("vpnGate");
      if (gate) gate.classList.add("hidden");
      paintVpnChip(null);
      vpnGateTimer = setTimeout(watchVpnGate, 1800);
    });
  }
  function switchVpnRegion(region) {
    var msg = document.getElementById("vpnMsg");
    if (msg) msg.textContent = "Switching the Shield endpoint…";
    var call = vpnOff(vpnState)
      ? vpnApi("/api/vpn/on?region=" + enc(region || "auto"))
      : vpnApi("/api/vpn/switch?region=" + enc(region || "auto"));
    return call.then(function (st) {
      paintVpnGate(st);
      return st;
    });
  }
  function reconnectVpn(region) {
    var err = document.getElementById("vpnErr");
    if (err) err.textContent = "Restarting the tunnel…";
    if (vpnOff(vpnState)) return switchVpnRegion(region);
    return vpnApi("/api/vpn/reconnect?region=" + enc(region || "auto")).then(function (st) {
      paintVpnGate(st);
      return st;
    });
  }
  /* Dynamic routing: prefer the region matching the source/video. The
     endpoints are anycast, so the measured egress stays truthful. */
  var vpnAutoTimer = 0;
  var VPN_REGION_MAP = {
    IN: "in", US: "us", CA: "ca", UK: "uk", AU: "au", DE: "de", JP: "jp",
    SG: "sg", HK: "hk", KR: "kr", FR: "fr", BR: "br"
  };
  function autoVpnRegion(region) {
    if (!vpnAutoOn()) return;
    if (vpnOff(vpnState)) return;
    var key = VPN_REGION_MAP[String(region || "").toUpperCase()] || "";
    if (!key) return;
    /* Anycast: never drop a healthy tunnel just to chase a country. */
    if (vpnOn(vpnState)) return;
    clearTimeout(vpnAutoTimer);
    vpnAutoTimer = setTimeout(function () {
      vpnApi("/api/vpn/ensure?region=" + encodeURIComponent(key)).catch(function () {});
    }, 700);
  }
  window.SBAutoVpn = autoVpnRegion;
  var VPN_HOST_REGION = [
    [/bbc\.co\.uk|itv\.com|channel4\.com/i, "uk"],
    [/9now\.com\.au|abc\.net\.au/i, "au"],
    [/pluto\.tv|tubitv\.com|sling\.com|stirr\.com|kanopy\.com|hoopladigital\.com|fawesome\.tv|freemoviescinema\.com/i, "us"],
    [/amazon\.in|hotstar\.com|zee5\.com|sonyliv\.com|voot\.com/i, "in"]
  ];
  function autoVpnForUrl(url) {
    var h = String(url || "");
    for (var i = 0; i < VPN_HOST_REGION.length; i++) {
      if (VPN_HOST_REGION[i][0].test(h)) { autoVpnRegion(VPN_HOST_REGION[i][1]); return; }
    }
  }
  function startVpnGate() {
    var gate = document.getElementById("vpnGate");
    if (!gate) return;
    var chip = document.getElementById("vpnChip");
    if (chip) chip.onclick = openVpnSheet;
    var sel = document.getElementById("vpnRegion");
    if (sel) sel.onchange = function () { switchVpnRegion(sel.value).catch(function () {}); };
    var retry = document.getElementById("vpnRetry");
    if (retry) retry.onclick = function () {
      retry.disabled = true;
      reconnectVpn((sel && sel.value) || "auto").catch(function () {}).then(function () {
        retry.disabled = false;
      });
    };
    watchVpnGate();
  }
  var vpnSheetTimer = 0;
  function openVpnSheet() {
    var html = '<div class="sheet-title" style="padding-left:0;padding-right:0">VPN Control</div>' +
      '<div class="sheet-sub" style="padding-left:0;padding-right:0;color:var(--gold);font-weight:800;letter-spacing:0.16em;font-size:10px;text-transform:uppercase">SUPERBOX SHIELD · WARP / MASQUE</div>' +
      '<div class="vpn-hero-status">' +
      '<button class="vpn-power-btn" id="vpnSheetToggle" type="button" aria-pressed="false">' +
      '<span class="vpn-pulse-ring" aria-hidden="true"></span>' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 3v9"></path><path d="M6.8 6.8a7.5 7.5 0 1 0 10.4 0"></path></svg>' +
      '<span class="vpn-power-copy"><b id="vpnSheetToggleLabel">VPN ON</b><i id="vpnSheetToggleSub">Tap to disconnect</i></span>' +
      '</button>' +
      '<div class="vpn-sheet-live">' +
      '<div class="vpn-sheet-state"><span class="vpn-chip-dot wait" id="vpnSheetDot"></span><b id="vpnSheetState">Checking…</b></div>' +
      '<div class="vpn-sheet-ping" id="vpnSheetPing">— ms</div></div>' +
      '</div>' +
      '<div class="vpn-sheet-facts">' +
      '<div><span>Country</span><b id="vpnSheetCountry">—</b></div>' +
      '<div><span>City / edge</span><b id="vpnSheetCity">—</b></div>' +
      '<div><span>Egress</span><b id="vpnSheetIp">—</b></div>' +
      '<div><span>Uptime</span><b id="vpnSheetUptime">—</b></div></div>' +
      '<label class="vpn-auto-row" for="vpnAuto"><span><b>Auto-Region Routing</b><i>Match each source\'s region automatically</i></span>' +
      '<span class="sb-switch"><input id="vpnAuto" type="checkbox" checked /><i></i></span></label>' +
      '<div class="vpn-server-head"><span>Regions &amp; Servers</span>' +
      '<input id="vpnServerSearch" type="search" autocomplete="off" placeholder="Search countries…" /></div>' +
      '<div id="vpnServerList" class="vpn-server-list"></div>' +
      '<div class="vpn-panel-note" id="vpnPanelNote">Cloudflare WARP endpoints are anycast. The egress shown is the real country reported by the live tunnel.</div>';
    if (sheet) sheet.classList.add("vpn-drawer-mode");
    openSheet(html, function (root) {
      var toggle = $("#vpnSheetToggle", root);
      if (toggle) toggle.onclick = vpnToggleNow;
      var auto = $("#vpnAuto", root);
      if (auto) {
        auto.checked = vpnAutoOn();
        auto.onchange = function () {
          setVpnAuto(!!auto.checked);
          toast(auto.checked ? "Auto-region routing on." : "Auto-region routing off. Your manual server stays pinned.");
        };
      }
      var search = $("#vpnServerSearch", root);
      if (search) search.oninput = function () { paintVpnServerList(search.value); };
      var list = $("#vpnServerList", root);
      if (list) list.onclick = function (e) {
        var b = e.target.closest("[data-vpn-region]");
        if (b) vpnChooseServer(b.getAttribute("data-vpn-region") || "auto");
      };
      paintVpnSheet(vpnState);
      vpnApi("/api/vpn/status").then(function (st) {
        paintVpnGate(st);
        paintVpnSheet(st);
        refreshVpnPing();
      }).catch(function () {});
      clearInterval(vpnSheetTimer);
      vpnSheetTimer = setInterval(refreshVpnPing, 5000);
    });
  }
  function openSheetRefresh(st) {
    paintVpnSheet(st || vpnState);
  }

  // ---------------------------------------------------------------- detail
  function seasonsOf(s) {
    var raw = (s && s.__seasons) || [];
    var out = [];
    raw.forEach(function (x) {
      var se = num(x && x.se, 0);
      var max = num(x && x.maxEp, 0);
      if (max > 0) out.push({ se: se, maxEp: Math.min(max, 2000) });
    });
    out.sort(function (a, b) { return a.se - b.se; });
    return out;
  }

  function isSeriesSubject(s, seasons) {
    var st = num(s && s.subjectType, 0);
    if (st === 1) return false;
    if (st === 2 || st === 3 || st === 7) return true;
    if (seasons && seasons.length && (seasons.length > 1 || seasons[0].maxEp > 1)) return true;
    return false;
  }

  function getDetailCache(item) {
    var key = (item.id || "") + "|" + (item.dp || "");
    var hit = S.detailCache.get(key);
    if (hit && Date.now() - hit.at < 300000) return hit.data;
    return null;
  }

  async function fetchDetail(item) {
    var cached = getDetailCache(item);
    if (cached) return cached;
    var q = "subjectId=" + enc(item.id || "") + "&detailPath=" + enc(item.dp || "") +
      "&se=0" + (item.t ? "&title=" + enc(item.t) : "");
    var j = null;
    try {
      j = await api("detail?" + q);
    } catch (e1) {
      await new Promise(function (r) { setTimeout(r, 380); });
      try {
        j = await api("detail?" + q);
      } catch (e2) {
        j = await api("episodes?" + q).catch(function () { return null; });
      }
    }
    var d = j && j.data;
    if (!d || !d.subject) {
      if (item.id && item.t) {
        var pj = await api("play?subjectId=" + enc(item.id) + "&detailPath=" + enc(item.dp || "") +
          "&se=" + (item.stype && item.stype !== 1 ? 1 : 0) + "&ep=" + (item.stype && item.stype !== 1 ? 1 : 0))
          .catch(function () { return null; });
        var pd = (pj && pj.data) || {};
        if (qualityList(pd).length || (pj && pj.sb && pj.sb.playable)) {
          d = {
            subject: {
              subjectId: String(item.id),
              detailPath: String(item.dp || ""),
              title: item.t,
              description: item.desc || "",
              cover: item.poster || "",
              stills: item.bg || item.poster || "",
              genre: item.genre || "",
              releaseDate: item.year || "",
              countryName: item.country || "",
              imdbRatingValue: item.rating || "",
              subjectType: item.stype || 1
            },
            resource: { seasons: [] }
          };
        }
      }
    }
    if (!d || !d.subject) throw new Error("detail unavailable");
    var s = d.subject;
    if ((!s.staffList || !s.staffList.length) && Array.isArray(d.stars) && d.stars.length) {
      s.staffList = d.stars;
    }
    s.__seasons = (d.resource && d.resource.seasons) || (j && j.seasons) || [];
    var seasons = seasonsOf(s);
    var isSeries = isSeriesSubject(s, seasons);
    if (isSeries && !seasons.length) seasons = [{ se: 1, maxEp: 1 }];
    var data = { s: s, d: d, item: item, seasons: seasons, isSeries: isSeries };
    S.detailCache.set((item.id || "") + "|" + (item.dp || ""), { at: Date.now(), data: data });
    return data;
  }

  function skeletonDetail() {
    return '<button class="detail-back" data-dback="1" aria-label="Back">' + ICON.back + "</button>" +
      '<div class="sk" style="height:290px;border-radius:0"></div>' +
      '<div class="detail-body"><div style="display:flex;gap:15px;margin-top:-105px">' +
      '<div class="sk" style="width:108px;aspect-ratio:2/3;border-radius:14px"></div>' +
      '<div style="flex:1;padding-top:70px"><div class="sk" style="height:11px;width:95px"></div><div class="sk" style="height:26px;width:80%;margin-top:10px"></div><div class="sk" style="height:11px;width:65%;margin-top:10px"></div></div>' +
      "</div>" +
      '<div class="sk" style="height:11px;width:100%;margin-top:24px"></div><div class="sk" style="height:11px;width:92%;margin-top:8px"></div>' +
      '<div class="sk" style="height:46px;border-radius:999px;margin-top:22px"></div>' +
      "</div>";
  }

  function metaChips(s, extra) {
    var out = [];
    if (num(s.imdbRatingValue, 0) > 0) out.push('<span class="meta-chip gold">★ ' + esc(num(s.imdbRatingValue, 0).toFixed(1)) + "</span>");
    var year = String(s.releaseDate || "").slice(0, 4);
    if (year) out.push('<span class="meta-chip">' + esc(year) + "</span>");
    if (s.countryName) out.push('<span class="meta-chip">' + esc(s.countryName) + "</span>");
    String(s.genre || "").split(",").filter(Boolean).slice(0, 3).forEach(function (g) {
      out.push('<span class="meta-chip">' + esc(g.trim()) + "</span>");
    });
    (extra || []).forEach(function (x) { out.push('<span class="meta-chip">' + esc(x) + "</span>"); });
    return out.join("");
  }

  function epRangesMarkup(total, activeIdx, attr) {
    var ranges = chunkRanges(total, 100);
    if (ranges.length <= 1) return "";
    return '<div class="ep-range-tabs" role="tablist" aria-label="Episode ranges">' + ranges.map(function (r, idx) {
      return '<button type="button" class="ep-range-tab' + (idx === activeIdx ? " on" : "") + '" ' + attr + '="' + idx + '">' + r.label + "</button>";
    }).join("") + "</div>";
  }

  function epGridMarkup(data, se, chunkIdx) {
    var sn = data.seasons.filter(function (x) { return x.se === se; })[0] || data.seasons[0];
    if (!sn) return "";
    var ranges = chunkRanges(sn.maxEp, 100);
    var cIdx = Math.max(0, Math.min(chunkIdx != null ? chunkIdx : S.detailEpChunk, Math.max(0, ranges.length - 1)));
    S.detailEpChunk = cIdx;
    var cur = ranges[cIdx] || { start: 1, end: sn.maxEp };
    var html = "";
    for (var i = cur.start; i <= cur.end; i++) {
      var on = S.lastPlayed && S.lastPlayed.id === data.item.id && S.lastPlayed.se === se && S.lastPlayed.ep === i;
      html += '<button class="' + (on ? "on" : "") + '" data-season="' + se + '" data-ep="' + i + '">' + i + "</button>";
    }
    return html;
  }

  function detailMarkup(data) {
    var s = data.s;
    var item = data.item;
    var poster = mediaUrl(s.cover) || item.poster;
    var backdrop = mediaUrl(s.stills) || item.bg || poster;
    var title = s.title || item.t || "SuperBox";
    var selected = data.seasons.filter(function (x) { return x.se === S.detailSeason; })[0] || data.seasons[0];
    var se = selected ? selected.se : 1;
    var trailer = s.trailer && s.trailer.videoAddress && s.trailer.videoAddress.url;
    var desc = String(s.description || item.desc || "");
    var staff = (s.staffList || []).filter(function (p) { return p && (p.name || p.staffName || p.title); });
    var playLabel = data.isSeries ? "Play S" + se + "E1" : "Play now";

    var seasonTabs = "";
    if (data.isSeries && data.seasons.length > 1) {
      seasonTabs = '<div class="season-tabs">' + data.seasons.map(function (sn) {
        return '<button class="' + (sn.se === se ? "on" : "") + '" data-season="' + sn.se + '">Season ' + sn.se + "</button>";
      }).join("") + "</div>";
    }
    var rangeTabs = data.isSeries && selected ? '<div id="dEpRanges">' + epRangesMarkup(selected.maxEp, S.detailEpChunk, "data-dchunk") + "</div>" : "";
    var eps = data.isSeries ? '<div class="detail-section" id="dEpSec"><div class="ep-sec-head"><h3>Episodes <em>' +
      data.seasons.reduce(function (a, x) { return a + x.maxEp; }, 0) + '</em></h3>' +
      '<div class="ep-head-btns"><button type="button" class="ep-dl-toggle" data-dbatchdl="1">↓ Select Episodes</button>' +
      '<button type="button" class="ep-dl-toggle' + (S.detailEpDlMode ? " on" : "") + '" data-depdlmode="1">↓ Ep Tap</button></div></div>' +
      seasonTabs + rangeTabs +
      '<div class="ep-grid" id="dEpGrid">' + epGridMarkup(data, se, S.detailEpChunk) + "</div></div>" : "";

    var cast = staff.length ? '<div class="detail-section"><h3>Cast</h3><div class="cast-row">' +
      staff.slice(0, 20).map(function (p) {
        var av = mediaUrl(p.avatarUrl) || mediaUrl(p.avatar) || mediaUrl(p.image);
        var nm = p.name || p.staffName || p.title || "";
        var role = p.character || p.role || p.characterName || "";
        return '<div class="person"><div class="av">' + (av ? '<img src="' + imgUrl(av) + '" alt="' + esc(nm) + '" loading="lazy" decoding="async" onerror="SBIMG(this)">' : esc(initials(nm))) + "</div>" +
          '<div class="nm">' + esc(nm) + "</div>" + (role ? '<div class="role">' + esc(role) + "</div>" : "") + "</div>";
      }).join("") + "</div></div>" : "";

    var inFav = isFavorite(item.id);
    var streamsBox = '<div class="detail-streams-box" id="dStreamsBox">' +
      '<div class="stream-sec-head"><h3>Available Streams</h3><span class="stream-sub-badge">Direct + Torrent</span></div>' +
      '<div class="stream-row">' +
      '<div class="stream-row-info"><div class="stream-row-title">' + esc(title) + ' — Direct Instant Stream</div>' +
      '<div class="stream-row-meta"><span class="stream-pill q">FAST HLS / MP4</span><span class="stream-pill">Shield Routed</span></div></div>' +
      '<div class="stream-acts">' +
      '<button type="button" class="stream-btn go" data-dplay="1">▶ Stream</button>' +
      '<button type="button" class="stream-btn dl" data-ddownload="1">↓</button></div></div>' +
      '<div id="dTorrentList"><div class="muted" style="font-size:11.5px;padding:6px 2px">Scanning P2P / Debrid mirrors…</div></div>' +
      '</div>';

    return '<button class="detail-back" data-dback="1" aria-label="Back">' + ICON.back + "</button>" +
      '<div class="detail-hero" style="background-image:' + cssUrl(backdrop) + '"></div>' +
      '<div class="detail-body v2-detail-split">' +
      '<div class="v2-detail-left">' +
      '<div class="detail-top"><div class="detail-poster"><span class="ph">' + esc(initials(title)) + "</span>" +
      (poster ? '<img src="' + imgUrl(poster) + '" alt="' + esc(title) + '" loading="lazy" decoding="async" onerror="SBIMG(this)">' : "") +
      "</div><div class=\"detail-head\"><div class=\"detail-type\">" + (data.isSeries ? "Series" : "Movie") + "</div>" +
      '<div id="dLogoHost" class="detail-logo-wrap"><h1 class="detail-title">' + esc(title) + "</h1></div>" +
      '<div class="detail-meta">' + metaChips(s, [data.isSeries ? "Ad-free stream" : "Ad-free"]) + "</div>" +
      "</div></div>" +
      '<div class="detail-actions"><button class="btn-primary" data-dplay="1">' + ICON.play + " " + esc(playLabel) + "</button>" +
      '<button class="btn-ghost" data-dfav="1">' + (inFav ? "★ In Library" : "☆ My Library") + "</button>" +
      '<button class="btn-ghost" data-ddownload="1">' + (data.isSeries ? "↓ Download Episodes" : "↓ Download") + "</button>" +
      (trailer ? '<button class="btn-ghost" data-dtrailer="1">Trailer</button>' : "") +
      "</div>" +
      (desc ? '<p class="detail-desc" id="dDesc">' + esc(desc) + "</p>" + (desc.length > 280 ? '<button class="desc-more" data-ddesc="1">Read more</button>' : "") : "") +
      cast +
      '<div class="detail-section" id="dRecSec" data-similar-host="detail"><h3><span class="ai-spark">✦</span> Similar Results</h3><div class="row-track" id="dRec"><div class="sk-card"><div class="sk sk-poster"></div><div class="sk sk-line"></div></div><div class="sk-card"><div class="sk sk-poster"></div><div class="sk sk-line"></div></div><div class="sk-card"><div class="sk sk-poster"></div><div class="sk sk-line"></div></div></div></div>' +
      '</div>' +
      '<div class="v2-detail-right" data-glass>' +
      eps + streamsBox +
      '</div>' +
      "</div>";
  }

  async function loadDetailExtras(data, token) {
    if (!data || !data.s) return;
    fetchTmdbLogo(data.s, data.item).then(function (logoUrl) {
      if (!logoUrl || !S.detailOpen || S.detailToken !== token) return;
      var host = document.getElementById("dLogoHost");
      if (host) {
        host.innerHTML = '<img class="detail-logo-img" src="' + imgUrl(logoUrl) + '" alt="' + esc((data.s.title || data.item.t || "Title")) + '" onerror="this.remove()">';
      }
    }).catch(function () {});

    var tBox = document.getElementById("dTorrentList");
    if (!tBox) return;
    try {
      var title = data.s.title || data.item.t || "";
      var tp = data.isSeries ? "series" : "movie";
      var se = data.isSeries ? (S.detailSeason || (data.seasons[0] && data.seasons[0].se) || 1) : 0;
      var u = withToken("/api/torrent/search?q=" + enc(title) + "&type=" + enc(tp) +
        (data.item.year ? "&year=" + enc(data.item.year) : "") +
        (se > 0 ? "&season=" + se + "&episode=1" : ""));
      var r = await fetch(u, { cache: "no-store" });
      var j = await r.json();
      if (!S.detailOpen || S.detailToken !== token) return;
      var list = (j && Array.isArray(j.results)) ? j.results : [];
      S.detailTorrents = list;
      if (!list.length) {
        tBox.innerHTML = '<div class="muted" style="font-size:11.5px;padding:6px 2px">No extra P2P mirrors matched right now.</div>';
        return;
      }
      tBox.innerHTML = list.slice(0, 12).map(function (t, i) {
        return '<div class="stream-row">' +
          '<div class="stream-row-info"><div class="stream-row-title">' + esc(t.title || "Stream") + '</div>' +
          '<div class="stream-row-meta">' +
          (t.quality ? '<span class="stream-pill q">' + esc(t.quality) + '</span>' : '') +
          (t.codec ? '<span class="stream-pill">' + esc(t.codec) + '</span>' : '') +
          (t.seeds > 0 ? '<span class="stream-pill seed">▲ ' + t.seeds + '</span>' : '') +
          (t.sizeHuman ? '<span class="stream-pill">' + esc(t.sizeHuman) + '</span>' : '') +
          (t.source ? '<span class="stream-pill">' + esc(t.source) + '</span>' : '') +
          '</div></div>' +
          '<div class="stream-acts">' +
          '<button type="button" class="stream-btn go" data-dtor-play="' + i + '">▶ Stream</button>' +
          '<button type="button" class="stream-btn dl" data-dtor-dl="' + i + '">↓</button></div></div>';
      }).join("");
    } catch (e) {
      if (tBox && tBox.isConnected) tBox.innerHTML = '<div class="muted" style="font-size:11.5px;padding:6px 2px">Torrent search skipped offline.</div>';
    }
  }

  async function openDetail(item, opts) {
    if (!item) return;
    if (isLibraryItem(item) && window.LIB && window.LIB.openItem) {
      closeDetail(true);
      window.LIB.openItem(item);
      return;
    }
    var fresh = getItem(item.id) || item;
    S.detailLastItem = fresh;
    S.detailOpen = true;
    S.detailToken++;
    var token = S.detailToken;
    S.detailData = null;
    S.detailTorrents = [];
    S.detailSeason = null;
    S.detailEpChunk = 0;
    closeSheet();
    detail.classList.remove("hidden");
    detail.setAttribute("aria-hidden", "false");
    detail.scrollTop = 0;
    detail.innerHTML = skeletonDetail();
    lockBody();
    try {
      var data = await fetchDetail(fresh);
      if (!S.detailOpen || S.detailToken !== token) return;
      S.detailData = data;
      if (S.detailSeason == null) S.detailSeason = data.seasons.length ? data.seasons[0].se : 1;
      setAmbientArtwork((data.item && (data.item.bg || data.item.poster)) || fresh.bg || fresh.poster || "");
      detail.innerHTML = detailMarkup(data);
      detail.scrollTop = 0;
      loadRecommendations(data, token);
      loadDetailExtras(data, token);
      if (opts && opts.autoplay) {
        startPlayback(data.s, data.item, data.seasons.length ? data.seasons[0].se : 0, data.isSeries ? 1 : 0, {});
      }
    } catch (e) {
      if (!S.detailOpen || S.detailToken !== token) return;
      detail.innerHTML = '<button class="detail-back" data-dback="1" aria-label="Back">' + ICON.back + "</button>" +
        '<div class="empty" style="padding-top:120px"><b>Title unavailable</b>This title could not be loaded right now.' +
        '<div style="margin-top:16px"><button class="btn-primary" type="button" data-dretry="1">Try again</button></div></div>';
    }
  }

  function closeDetail(silent) {
    if (!S.detailOpen) return;
    if (window.SBAI && window.SBAI.cancelActive) window.SBAI.cancelActive();
    S.detailOpen = false;
    S.detailToken++;
    S.detailData = null;
    detail.classList.add("hidden");
    detail.setAttribute("aria-hidden", "true");
    detail.innerHTML = "";
    setAmbientArtwork("");
    refreshLiquidGlass();
    lockBody();
    if (!silent) window.scrollTo(0, 0);
  }

  async function loadRecommendations(data, token) {
    try {
      var j = await api("rec?subjectId=" + enc(data.s.subjectId) + "&page=1&perPage=18");
      if (!S.detailOpen || S.detailToken !== token) return;
      var box = document.getElementById("dRec");
      if (!box) return;
      var items = (((j && j.data && (j.data.items || j.data.subjectList)) || [])).map(normSubject).filter(function (x) {
        return x && x.id !== data.item.id;
      });
      mergeIndex(items, "home");
      box.innerHTML = items.length ? cards(items, { withMatch: true }) : '<div class="empty">No suggestions for this title yet.</div>';
    } catch (e) {
      var box2 = document.getElementById("dRec");
      if (box2) box2.innerHTML = '<div class="empty">No suggestions for this title yet.</div>';
    }
  }

  // ---------------------------------------------------------------- player
  function qualityLabel(q) {
    if (!q) return "Auto";
    if (q.height) return q.height + "p";
    if (/dash/i.test(q.format || "")) return "DASH";
    if (/hls/i.test(q.format || "")) return "HLS";
    return "Auto";
  }

  function streamFormat(q) {
    var f = String((q && q.format) || "").toLowerCase();
    var u = String((q && q.url) || "");
    if (f.indexOf("dash") >= 0 || /\.mpd(?:[?#]|$)/i.test(u)) return "dash";
    if (f.indexOf("hls") >= 0 || f.indexOf("m3u8") >= 0 || /(?:\.m3u8|(?:^|\/)_hls\/)/i.test(u)) return "hls";
    return "mp4";
  }

  function loadScriptOnce(src) {
    if (scriptPromises[src]) return scriptPromises[src];
    scriptPromises[src] = new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = src;
      s.async = true;
      s.onload = function () { resolve(); };
      s.onerror = function () { scriptPromises[src] = null; reject(new Error("engine " + src)); };
      document.head.appendChild(s);
    });
    return scriptPromises[src];
  }

  function ensureHls() {
    if (window.Hls && window.Hls.isSupported && window.Hls.isSupported()) return Promise.resolve();
    if (window.Hls) return Promise.resolve();
    return loadScriptOnce("/hls.min.js");
  }

  function ensureDash() {
    if (window.dashjs) return Promise.resolve();
    return loadScriptOnce("/dash.all.min.js");
  }

  function destroyEngines() {
    if (hlsEngine) {
      try { hlsEngine.destroy(); } catch (e) {}
      hlsEngine = null;
    }
    if (dashEngine) {
      try { dashEngine.reset(); } catch (e) {}
      dashEngine = null;
    }
  }

  function engineUrl(format, q, ref, hid) {
    var path = format === "hls" ? "/hls" : (format === "dash" ? "/dash" : "/stream");
    return withToken(path + "?url=" + enc(q.url) + "&ref=" + enc(ref || "") + (hid ? "&hid=" + enc(hid) : ""));
  }

  function tryNextQuality(reason) {
    var pb = S.playback;
    if (!pb) return false;
    var cur = pb.quality;
    if (cur && !pb.tried[cur.id]) pb.tried[cur.id] = 1;
    var next = (pb.qualities || []).filter(function (q) {
      return q && q.id !== (cur && cur.id) && !pb.tried[q.id];
    })[0];
    if (!next && pb.failCount === 0) {
      next = (pb.qualities || []).filter(function (q) { return q && q.id !== (cur && cur.id); })[0];
    }
    if (!next) return false;
    pb.failCount = (pb.failCount || 0) + 1;
    if (pb.failCount > 6) return false;
    pb.quality = next;
    toast(reason || ("Trying " + qualityLabel(next)));
    updatePlayerLabels();
    loadStream(num(video.currentTime, 0), true);
    return true;
  }

  function qualityList(d) {
    var arr = [];
    function push(x, fallbackFormat) {
      if (!x) return;
      if (typeof x === "string") {
        arr.push({
          id: x, url: x, height: 0,
          format: /\.m3u8/i.test(x) ? "HLS" : (/\.mpd/i.test(x) ? "DASH" : (fallbackFormat || "MP4")),
          size: 0, duration: 0
        });
        return;
      }
      if (!x.url || x.vipLocked) return;
      var format = String(x.format || fallbackFormat || (/\.mpd/i.test(x.url) ? "DASH" : (/\.m3u8/i.test(x.url) ? "HLS" : "MP4"))).toUpperCase();
      var raw = String(x.resolutions || x.resolution || x.height || "").split(",")[0];
      var h = parseInt(raw, 10);
      arr.push({
        id: String(x.id || x.streamId || x.url),
        url: /^\/\//.test(x.url) ? "https:" + x.url : String(x.url),
        height: isFinite(h) ? h : 0,
        format: format,
        size: num(x.size, 0),
        duration: num(x.duration, 0),
        codec: x.codecName || ""
      });
    }
    (d.streams || []).forEach(function (x) { push(x, "MP4"); });
    (d.hls || []).forEach(function (x) { push(x, "HLS"); });
    (d.dash || []).forEach(function (x) { push(x, "DASH"); });
    var seen = {};
    arr = arr.filter(function (q) {
      if (!q.url || seen[q.url]) return false;
      seen[q.url] = 1;
      return true;
    });
    arr.sort(function (a, b) { return (b.height || 0) - (a.height || 0); });
    return arr;
  }

  function chooseQuality(list, want) {
    var asc = (list || []).slice().sort(function (a, b) { return (a.height || 0) - (b.height || 0); });
    if (!asc.length) return null;
    var exact = null, lower = null, smooth = null;
    asc.forEach(function (q) {
      var h = num(q.height, 0);
      if (want && h === num(want, 0)) exact = q;
      if (want && h && h <= num(want, 0)) lower = q;
      if (!smooth && h >= 360 && h <= 720) smooth = q;
    });
    return exact || lower || smooth || asc[0];
  }

  function audioTracksOf(s) {
    var sid = String(s.subjectId);
    var dp = s.detailPath;
    var arr = (s.dubs || []).filter(function (a) { return a && a.subjectId; }).map(function (a) {
      return {
        subjectId: String(a.subjectId),
        detailPath: a.detailPath || dp,
        lanName: a.lanName || a.language || "Audio",
        lanCode: a.lanCode || "",
        original: !!a.original,
        type: num(a.type, 0),
        current: String(a.subjectId) === sid
      };
    });
    var audioOnly = arr.filter(function (a) { return a.type !== 1; });
    if (audioOnly.length) arr = audioOnly;
    if (!arr.length || !arr.some(function (a) { return String(a.subjectId) === sid; })) {
      arr.unshift({
        subjectId: sid, detailPath: dp, lanName: "Original Audio",
        lanCode: "", original: true, type: 0, current: true
      });
    }
    arr.forEach(function (a) { a.current = String(a.subjectId) === sid; });
    return arr;
  }

  function audioShort(a) {
    if (!a) return "Audio";
    var n = String(a.lanName || "").replace(/\s*(dub|audio|sub)\s*/gi, " ").replace(/\s+/g, " ").trim();
    if (!n) n = "Original";
    return n;
  }

  function qualityWant() {
    var want = num(S.quality, 0);
    if (want > 720) want = 0;
    return want;
  }

  function playerSub(pb) {
    if (!pb) return "";
    var parts = [];
    if (pb.isSeries) parts.push("S" + pb.se + " · E" + pb.ep);
    if (pb.quality) parts.push(qualityLabel(pb.quality));
    if (pb.trailer) parts.push("Trailer");
    return parts.join(" · ");
  }

  function updatePlayerLabels() {
    var pb = S.playback;
    if (!pb) return;
    pTitle.textContent = pb.title || "SuperBox";
    pSub.textContent = playerSub(pb);
    pQualityLabel.textContent = pb.quality ? qualityLabel(pb.quality) : "Auto";
    pAudioLabel.textContent = audioShort(pb.audio);
    pSpeedLabel.textContent = S.speed + "x";
    pEps.classList.toggle("hidden", !pb.isSeries);
  }

  function showSpinner(on) {
    if (!pSpinner) return;
    pSpinner.classList.toggle("hidden", !on);
    pPlay.style.opacity = on ? "0" : "1";
    pPlay.style.pointerEvents = on ? "none" : "auto";
  }

  function updatePlayIcon() {
    if (!pPlayIcon) return;
    var playing = video && !video.paused && !video.ended;
    pPlayIcon.innerHTML = playing
      ? '<path d="M7 5h4v14H7zM13 5h4v14h-4z"></path>'
      : '<path d="M8 5.5v13l10-6.5-10-6.5Z"></path>';
  }

  function showControls() {
    if (window.SBPlayit && window.SBPlayit.state && window.SBPlayit.state().attached) {
      window.SBPlayit.showHud();
      return;
    }
    if (!pUi) return;
    if (typeof PL !== "undefined" && PL.locked) return;
    pUi.classList.remove("hide");
    clearTimeout(S.controlsTimer);
    var sheetOpen = !!(sheet && sheet.classList.contains("open"));
    if (video && !video.paused && !sheetOpen) {
      S.controlsTimer = setTimeout(hideControls, 2500);
    }
  }

  function hideControls() {
    if (window.SBPlayit && window.SBPlayit.state && window.SBPlayit.state().attached) {
      window.SBPlayit.hideHud();
      return;
    }
    if (!pUi) return;
    var sheetOpen = !!(sheet && sheet.classList.contains("open"));
    if ((video && video.paused) || sheetOpen) return;
    pUi.classList.add("hide");
    clearTimeout(S.controlsTimer);
  }

  function toggleControls() {
    if (window.SBPlayit && window.SBPlayit.state && window.SBPlayit.state().attached) {
      window.SBPlayit.toggleHud();
      return;
    }
    if (!pUi) return;
    if (typeof PL !== "undefined" && PL.locked) return;
    if (pUi.classList.contains("hide")) showControls();
    else if (video && !video.paused) hideControls();
    else showControls();
  }

  function showGesture(text) {
    if (!pGesture) return;
    pGesture.textContent = text;
    pGesture.classList.add("show");
    clearTimeout(pGesture._t);
    pGesture._t = setTimeout(function () { pGesture.classList.remove("show"); }, 650);
  }

  function tryPlay() {
    if (!video) return;
    var p = video.play();
    if (p && p.catch) {
      p.catch(function () {
        showSpinner(false);
        updatePlayIcon();
        showControls();
      });
    }
  }

  function loadStream(at, wantPlay) {
    var pb = S.playback;
    if (!pb || !pb.quality) {
      showPlayerError("No playable stream was returned for this title.");
      return;
    }
    var q = pb.quality;
    var ref = pb.waRef || (pb.subject ? detailUrl((pb.audio && pb.audio.detailPath) || pb.subject.detailPath) : "");
    var format = streamFormat(q);
    /* Cloudflare's media CDN scores the client fingerprint: Java's
       HttpURLConnection gets 403 even with a signed token, while the WebView
       (Chromium) plays it directly. Keep 1hanime MP4s on the native URL. */
    var directCdn = format === "mp4" && /^https?:\/\/[^\/]*1hanime\.com\//i.test(q.url);
    /* Offline items are served by this same LocalServer; wrapping them in
       /hls or /stream would ask the proxy to fetch its own loopback URL. */
    var src = (directCdn || pb.local) ? q.url : engineUrl(format, q, ref, pb.hid || "");
    S.lastStream = {
      url: q.url,
      title: pb.title || "SuperBox",
      poster: (pb.item && pb.item.poster) || (pb.subject && pb.subject.cover && pb.subject.cover.url) || "",
      quality: qualityLabel(q),
      variants: (pb && Array.isArray(pb.qualities) ? pb.qualities : []),
      audio: (pb && pb.audio && (pb.audio.lanName || pb.audio.lanCode)) || "",
      seriesTitle: (pb && pb.subject && pb.subject.title) || "",
      season: pb.se,
      episode: pb.ep,
      adult: isPrivateSection(S.activeSection) || !!(pb && (pb.adult || (pb.item && (pb.item.adult || (window.SBAI && window.SBAI.isAdult && window.SBAI.isAdult(pb.item)))))),
      ref: ref,
      meta: (pb && pb.subject && pb.subject.subjectId) ? {
        subjectId: pb.subject.subjectId,
        detailPath: pb.subject.detailPath || "",
        se: pb.se || 0,
        ep: pb.ep || 0,
        title: pb.title || pb.subject.title || "SuperBox"
      } : undefined
    };
    try {
      if (window.SBPick && pb && pb.isSeries && pb.subject && pb.ep > 0) {
        window.SBPick.markWatched(pb.subject.title || pb.title, pb.se || 1, pb.ep);
      }
    } catch (e) {}
    if (!pb.local) {
      dlFetch("/api/dl/cache-stream", {
        url: q.url,
        masterUrl: q.url,
        kind: format,
        title: S.lastStream.title,
        seriesTitle: S.lastStream.seriesTitle,
        season: pb.se,
        episode: pb.ep,
        poster: S.lastStream.poster,
        ref: ref || "",
        variants: S.lastStream.variants,
        quality: S.lastStream.quality,
        subjectId: pb.subject && pb.subject.subjectId ? pb.subject.subjectId : "",
        source: "playback"
      }).catch(function () {});
    }
    autoVpnForUrl(src);
    pb.streamSrc = src;
    pb.format = format;
    pb.pendingSeek = num(at, 0);
    pb.wantPlay = wantPlay !== false;
    pb.failCount = pb.failCount || 0;
    pb._mediaFix = 0;
    pb._netFix = 0;
    pb._dashFix = 0;
    hidePlayerError();
    showSpinner(true);
    updatePlayIcon();
    updatePlayerLabels();
    destroyEngines();
    /* A new load supersedes every older watchdog. */
    clearTimeout(pb._watch);
    var loadGen = (pb._loadGen = (pb._loadGen || 0) + 1);
    var watchedAt = Date.now();
    var watch = function () {
      if (S.playback !== pb || pb._loadGen !== loadGen) return;
      if (video.readyState >= 2 || (!video.paused && video.currentTime > 0.2)) { pb._watch = null; return; }
      var idle = Date.now() - watchedAt;
      if (idle >= 45000 || (idle >= 7000 && video.networkState !== 2)) { failed("This stream is not responding — trying another"); return; }
      pb._watch = setTimeout(watch, 2000);
    };
    pb._watch = setTimeout(watch, 4000);

    function nativePlay() {
      try {
        /* Without this handler a dead direct MP4 / native-HLS URL left the
           spinner up forever: the <video> fired an error and nobody listened. */
        video.onerror = function () { failed("This stream failed — trying another"); };
        video.src = src;
        video.load();
      } catch (e) {
        showPlayerError("The player could not open this stream.");
      }
    }

    function failed(msg) {
      if (S.playback !== pb) return;
      clearTimeout(pb._watch);
      pb._watch = null;
      /* A signed Hentai.tv token lives only a few minutes. If playback dies
         after a long pause, mint a fresh one before giving up on the title. */
      if (pb.htv && !pb.htvTried && window.SBAndroid && window.SBAndroid.htvProbe) {
        pb.htvTried = 1;
        refreshHtv();
        return;
      }
      if (!tryNextQuality(msg || "This source failed — trying another")) {
        /* Nothing in the ladder worked. Before surfacing a dead end, hand the
           title to the backup stream (the local twin of the same file), then
           to the source's clean player, then to the source page. */
        if (pb.fallback && pb.fallback !== pb.quality.url) {
          var fb = pb.fallback;
          pb.fallback = "";
          toast("Trying a backup stream…");
          playDirect(fb, pb.title, {
            hls: /\.m3u8(?:[?#]|$)/i.test(fb),
            ref: pb.waRef || pb.page || "",
            hid: pb.hid || "",
            onFail: pb.onFail || null,
            embed: pb.embed || "",
            page: pb.page || "",
            poster: pb.poster || ""
          });
          return;
        }
        if (typeof pb.onFail === "function") {
          var cbFail = pb.onFail;
          pb.onFail = null;
          try { cbFail(); return; } catch (e) {}
        }
        if (pb.embed) { toast("Opening the source player…"); openWeb(pb.embed, pb.title); return; }
        if (pb.page) { toast("Opening the source page…"); openWeb(pb.page, pb.title); return; }
        showPlayerError("This stream could not be played. Try another quality or episode.");
      }
    }

    function refreshHtv() {
      var at = num(video.currentTime, 0);
      showSpinner(true);
      toast("Verifying player…");
      new Promise(function (resolve) {
        var done = false;
        var timer = setTimeout(function () { finish(""); }, 45000);
        var finish = function (u) {
          if (done) return;
          done = true;
          clearTimeout(timer);
          window.__SB_HTV_SIGNED = null;
          resolve(u || "");
        };
        window.__SB_HTV_SIGNED = function (u) { finish(u); };
        try { window.SBAndroid.htvProbe(pb.htv); } catch (e) { finish(""); }
      }).then(function (signed) {
        if (S.playback !== pb) return;
        if (signed) {
          pb.quality = { id: "htv-live", url: signed, format: "mp4", height: 0 };
          pb.htv = "";
          loadStream(at, pb.wantPlay);
        } else {
          pb.htv = "";
          failed("This stream is not responding — trying another");
        }
      });
    }

    try {
      video.onerror = null;
      video.pause();
      video.removeAttribute("src");
      video.load();
    } catch (e) {}

    if (format === "mp4") { nativePlay(); return; }

    if (format === "hls") {
      var nativeHls = video.canPlayType("application/vnd.apple.mpegurl");
      if (!(window.Hls && window.Hls.isSupported()) && (nativeHls === "probably" || nativeHls === "maybe")) {
        nativePlay();
        return;
      }
      ensureHls().then(function () {
        if (S.playback !== pb) return;
        if (!window.Hls || !window.Hls.isSupported()) { nativePlay(); return; }
        try {
          hlsEngine = new window.Hls({
            debug: false,
            enableWorker: true,
            lowLatencyMode: false,
            backBufferLength: 60,
            maxBufferLength: 40,
            maxMaxBufferLength: 120,
            manifestLoadingTimeOut: 10000,
            manifestLoadingMaxRetry: 1,
            levelLoadingMaxRetry: 1,
            fragLoadingMaxRetry: 2,
            startLevel: -1,
            capLevelToPlayerSize: true,
            testBandwidth: true
          });
          video.onerror = function () {
            if (S.playback === pb) failed("This stream failed — trying another");
          };
          hlsEngine.on(window.Hls.Events.MANIFEST_PARSED, function () {
            if (S.playback !== pb) return;
            showSpinner(false);
            if (pb.wantPlay) tryPlay();
          });
          hlsEngine.on(window.Hls.Events.ERROR, function (evt, data) {
            if (S.playback !== pb || !data) return;
            var code = Number((data.response && data.response.code) || 0) || 0;
            var started = video.readyState >= 2 || (!video.paused && video.currentTime > 0.2);
            if (!started && (code === 401 || code === 403 || code === 404 || code === 410 ||
                (data.fatal && (code === 429 || code >= 500)))) {
              failed("Source error HTTP " + code + " — switching source");
              return;
            }
            if (!data.fatal) return;
            var type = String(data.type || "");
            if (type.indexOf("media") >= 0 && !pb._mediaFix) {
              pb._mediaFix = 1;
              try { hlsEngine.recoverMediaError(); return; } catch (e) {}
            }
            if (type.indexOf("network") >= 0 && started && !pb._netFix) {
              pb._netFix = 1;
              try { hlsEngine.startLoad(); return; } catch (e) {}
            }
            failed("This stream stopped responding — trying another");
          });
          hlsEngine.attachMedia(video);
          hlsEngine.loadSource(src);
        } catch (e) {
          failed("The HLS engine could not start");
        }
      }).catch(function () {
        if (nativeHls === "probably" || nativeHls === "maybe") nativePlay();
        else failed("The HLS engine could not load");
      });
      return;
    }

    ensureDash().then(function () {
      if (S.playback !== pb) return;
      if (!window.dashjs) { failed("The DASH engine could not load"); return; }
      try {
        dashEngine = window.dashjs.MediaPlayer().create();
        dashEngine.updateSettings({
          streaming: {
            abr: { initialBitrate: { audio: -1, video: -1 }, autoSwitchBitrate: { audio: true, video: true } },
            buffer: { fastSwitchEnabled: true, stableBufferTime: 20, bufferTimeAtTopQuality: 30 },
            delay: { liveDelay: 8 }
          }
        });
        dashEngine.on("error", function () {
          if (S.playback !== pb) return;
          if (!pb._dashFix) {
            pb._dashFix = 1;
            try { dashEngine.reset(); dashEngine.initialize(video, src, pb.wantPlay); return; } catch (e) {}
          }
          failed("This DASH stream failed — trying another");
        });
        dashEngine.initialize(video, src, pb.wantPlay);
      } catch (e) {
        failed("The DASH engine could not start");
      }
    }).catch(function () {
      failed("The DASH engine could not load");
    });
  }

  function showPlayerError(msg) {
    if (S.playback) { clearTimeout(S.playback._watch); S.playback._watch = null; }
    pErrorText.textContent = msg || "This stream could not be started.";
    pError.classList.remove("hidden");
    pUi.classList.add("hide");
    clearTimeout(S.controlsTimer);
    showSpinner(false);
  }

  function hidePlayerError() {
    if (pError) pError.classList.add("hidden");
  }

  function paintPlayerSimilarCards(list) {
    var track = document.getElementById("pSimilarTrack");
    if (!track) return;
    if (!list || !list.length) {
      track.innerHTML = '<div class="empty" style="padding:18px 8px">No similar recommendations yet.</div>';
      return;
    }
    var spotlightItems = [];
    var libItems = [];
    list.slice(0, 16).forEach(function (it) {
      if (it && it.id && (it.dp || S.indexById.has(String(it.id)))) spotlightItems.push(it);
      else if (it) libItems.push(it);
    });
    var html = (spotlightItems.length ? cards(spotlightItems, { withMatch: true }) : "") +
      (libItems.length && window.LIB && window.LIB.cards ? window.LIB.cards(libItems) : "");
    track.innerHTML = html || '<div class="empty" style="padding:18px 8px">No similar recommendations yet.</div>';
    $$(".card[data-id]", track).forEach(function (b) {
      b.onclick = function () {
        var it = getItem(b.getAttribute("data-id"));
        if (it) {
          closeSimilarTray();
          closePlayer();
          openDetail(it);
        }
      };
    });
    $$(".card[data-lib]", track).forEach(function (b) {
      b.addEventListener("click", function () {
        closeSimilarTray();
        closePlayer();
      }, true);
    });
  }

  async function loadPlayerSimilar(pb) {
    var track = document.getElementById("pSimilarTrack");
    var sub = document.getElementById("pSimilarSub");
    if (!track) return;
    if (sub) sub.textContent = "AI picks similar to " + ((pb && pb.title) || "your stream");
    track.innerHTML = Array(5).join('<div class="sk-card"><div class="sk sk-poster"></div><div class="sk sk-line"></div></div>');
    var candidates = [];
    try {
      if (pb && pb.subject && pb.subject.subjectId) {
        var j = await api("rec?subjectId=" + enc(pb.subject.subjectId) + "&page=1&perPage=18");
        candidates = (((j && j.data && (j.data.items || j.data.subjectList)) || [])).map(normSubject).filter(function (x) {
          return x && x.id !== String(pb.subject.subjectId);
        });
        mergeIndex(candidates, "home");
      }
    } catch (e) {}
    var seed = {
      id: (pb && pb.item && pb.item.id) || (pb && pb.subject && pb.subject.subjectId) || "",
      t: (pb && pb.title) || (pb && pb.item && pb.item.t) || "",
      desc: (pb && pb.item && pb.item.desc) || (pb && pb.subject && pb.subject.description) || "",
      genre: (pb && pb.item && pb.item.genre) || (pb && pb.subject && pb.subject.genre) || "",
      year: (pb && pb.item && pb.item.year) || "",
      country: (pb && pb.item && pb.item.country) || ""
    };
    var list = [];
    try {
      if (window.SBAI && window.SBAI.similar) {
        list = await window.SBAI.similar(seed, { partition: "safe", limit: 16, candidates: candidates });
      }
    } catch (e) { list = []; }
    if (!list.length) {
      if (candidates.length) {
        list = candidates.slice(0, 14);
      } else if (S.index && S.index.length) {
        var skipId = pb && pb.item && pb.item.id;
        list = S.index.filter(function (x) { return x && x.id !== skipId; }).slice(0, 12);
      }
    }
    paintPlayerSimilarCards(list);
  }

  function openSimilarTray() {
    var tray = document.getElementById("pSimilarTray");
    if (!tray) return;
    S.similarOpen = true;
    tray.classList.remove("hidden");
    requestAnimationFrame(function () { tray.classList.add("open"); });
    loadPlayerSimilar(S.playback);
  }

  function closeSimilarTray() {
    var tray = document.getElementById("pSimilarTray");
    if (!tray) return;
    S.similarOpen = false;
    tray.classList.remove("open");
    setTimeout(function () {
      if (!S.similarOpen) tray.classList.add("hidden");
    }, 260);
  }

  function updateTorrentHudUi(st, title) {
    var hud = document.getElementById("pTorrentHud");
    if (!hud) return;
    hud.classList.remove("hidden");
    var m = document.getElementById("pthMode");
    var t = document.getElementById("pthTitle");
    var sp = document.getElementById("pthSpeed");
    var pr = document.getElementById("pthPeers");
    var ss = document.getElementById("pthState");
    var bar = document.getElementById("pthBar");
    if (m) m.textContent = (st && st.mode === "debrid") ? "DEBRID" : "P2P";
    if (t) t.textContent = title || (st && st.title) || "Torrent Stream";
    var rate = Number((st && st.downloadRate) || 0);
    if (sp) sp.textContent = rate > 1048576 ? (rate / 1048576).toFixed(1) + " MB/s" : Math.round(rate / 1024) + " KB/s";
    if (pr) pr.textContent = ((st && st.peers) || 0) + " peers · " + ((st && st.seeds) || 0) + " seeds";
    if (ss) ss.textContent = (st && st.state) ? String(st.state).toUpperCase() : "CONNECTING";
    if (bar) bar.style.width = Math.max(0, Math.min(100, Number((st && st.progress) || 0))) + "%";
  }

  function torrentHudStop() {
    if (S._torEs) { try { S._torEs.close(); } catch (e) {} S._torEs = null; }
    if (S._torTimer) { clearInterval(S._torTimer); S._torTimer = 0; }
    var hud = document.getElementById("pTorrentHud");
    if (hud) hud.classList.add("hidden");
    if (S._torToken) {
      var tok = S._torToken;
      S._torToken = "";
      dlFetch("/api/torrent/stop/" + enc(tok), {}).catch(function () {});
    }
  }

  function torrentHudConnect(tok, title) {
    torrentHudStop();
    S._torToken = tok;
    updateTorrentHudUi({ mode: "p2p", state: "connecting", peers: 0, seeds: 0, progress: 0 }, title);
    var url = withToken("/api/torrent/status/" + enc(tok));
    if (typeof EventSource !== "undefined") {
      try {
        var es = new EventSource(url + (url.indexOf("?") >= 0 ? "&" : "?") + "sse=1");
        S._torEs = es;
        es.onmessage = function (ev) {
          try { updateTorrentHudUi(JSON.parse(ev.data), title); } catch (e) {}
        };
        es.onerror = function () {
          if (S._torEs === es) { es.close(); S._torEs = null; }
        };
      } catch (e) {}
    }
    S._torTimer = setInterval(function () {
      if (!S.playerOpen || S._torToken !== tok) { clearInterval(S._torTimer); return; }
      dlFetch("/api/torrent/status/" + enc(tok)).then(function (st) {
        if (S._torToken === tok) updateTorrentHudUi(st, title);
      }).catch(function () {});
    }, 1800);
  }

  function closeSourceSwitcher() {
    var sh = document.getElementById("pSourceSheet");
    if (sh) sh.classList.add("hidden");
  }

  function openSourceSwitcher() {
    var sh = document.getElementById("pSourceSheet");
    var listEl = document.getElementById("pSourceList");
    if (!sh || !listEl) return;
    var pb = S.playback;
    var rows = [];
    if (pb && pb.item && pb.subject && pb.subject.subjectId) {
      rows.push('<div class="stream-row"><div class="stream-row-info"><div class="stream-row-title">' + esc(pb.title || "Direct Stream") + '</div><div class="stream-row-meta"><span class="stream-pill q">DIRECT INSTANT</span></div></div><button type="button" class="stream-btn go" data-pss-direct="1">Switch</button></div>');
    }
    var tors = S.detailTorrents || [];
    tors.slice(0, 14).forEach(function (t, i) {
      rows.push('<div class="stream-row"><div class="stream-row-info"><div class="stream-row-title">' + esc(t.title || "Torrent") + '</div><div class="stream-row-meta">' +
        (t.quality ? '<span class="stream-pill q">' + esc(t.quality) + '</span>' : '') +
        (t.seeds > 0 ? '<span class="stream-pill seed">▲ ' + t.seeds + '</span>' : '') +
        (t.sizeHuman ? '<span class="stream-pill">' + esc(t.sizeHuman) + '</span>' : '') +
        '</div></div><button type="button" class="stream-btn go" data-pss-tor="' + i + '">Play</button></div>');
    });
    listEl.innerHTML = rows.length ? rows.join("") : '<div class="empty">No alternate streams loaded for this title yet.</div>';
    listEl.onclick = function (e) {
      var dBtn = e.target.closest("[data-pss-direct]");
      if (dBtn && pb && pb.subject) {
        closeSourceSwitcher();
        torrentHudStop();
        startPlayback(pb.subject, pb.item, pb.se || 0, pb.ep || 0, {});
        return;
      }
      var tBtn = e.target.closest("[data-pss-tor]");
      if (tBtn) {
        var idx = Number(tBtn.getAttribute("data-pss-tor"));
        if (tors[idx]) { closeSourceSwitcher(); playTorrentItem(tors[idx], pb); }
      }
    };
    sh.classList.remove("hidden");
  }

  function openPlayer(pb) {
    S.playback = pb;
    S.playerOpen = true;
    clearTimeout(S.autoNextTimer);
    closeSimilarTray();
    closeSourceSwitcher();
    if (!pb.torrentToken) torrentHudStop();
    var pDl = document.getElementById("pDownload");
    if (pDl) pDl.classList.toggle("hidden", !!pb.live);
    var pSrcBtn = document.getElementById("pSource");
    if (pSrcBtn) pSrcBtn.classList.toggle("hidden", !(S.detailTorrents && S.detailTorrents.length) && !pb.torrentToken);
    var pBackdrop = document.getElementById("pBackdrop");
    if (pBackdrop) {
      pBackdrop.style.backgroundImage = pb.poster ? cssUrl(pb.poster) : "none";
    }
    pError.classList.add("hidden");
    pUi.classList.remove("hide");
    player.classList.remove("hidden");
    player.setAttribute("aria-hidden", "false");
    video.poster = pb.poster || "";
    updatePlayerLabels();
    updatePlayIcon();
    showSpinner(true);
    lockBody();
    try {
      if (window.SBAndroid) {
        if (window.SBAndroid.setLandscape) window.SBAndroid.setLandscape(true);
        if (window.SBAndroid.setImmersive) window.SBAndroid.setImmersive(true);
        if (window.SBAndroid.keepScreenOn) window.SBAndroid.keepScreenOn(true);
      }
    } catch (e) {}
    showControls();
    if (window.SBLiquidGlass && window.SBLiquidGlass.setPaused) window.SBLiquidGlass.setPaused(true);
    if (window.SBPlayit) window.SBPlayit.onOpen();
    if (pb.quality) loadStream(0, true);
  }

  async function startPlayback(s, item, se, ep, opts) {
    opts = opts || {};
    var seasons = seasonsOf(s);
    var isSeries = isSeriesSubject(s, seasons);
    if (isSeries && !seasons.length) seasons = [{ se: 1, maxEp: 1 }];
    if (isSeries) {
      if (!se && seasons.length) se = seasons[0].se;
      if (!ep) ep = 1;
    } else {
      se = 0;
      ep = 0;
    }
    var tracks = audioTracksOf(s);
    var current = tracks.filter(function (a) { return a.current; })[0] || tracks[0];
    var title = s.title || (item && item.t) || "SuperBox";
    var pb = {
      subject: s,
      item: item || getItem(String(s.subjectId)),
      title: title,
      se: se,
      ep: ep,
      seasons: seasons,
      isSeries: isSeries,
      audioTracks: tracks,
      audio: current,
      qualities: [],
      quality: null,
      tried: {},
      failCount: 0,
      trailer: false,
      poster: mediaUrl(s.stills) || (item && item.bg) || (item && item.poster) || mediaUrl(s.cover),
      restart: function () { startPlayback(s, item, se, ep, opts); }
    };
    openPlayer(pb);
    var sid = String(s.subjectId);
    var dp = s.detailPath;
    try {
      var j = await api("play?subjectId=" + enc(sid) + "&detailPath=" + enc(dp) + "&se=" + se + "&ep=" + ep);
      if (S.playback !== pb) return;
      var d = (j && j.data) || {};
      var qs = qualityList(d);
      if (!qs.length && j && j.sb && Array.isArray(j.sb.qualities)) {
        qs = qualityList({ streams: j.sb.qualities });
      }
      if (!qs.length && isSeries && ep === 1 && !opts.noFallback) {
        var sn = seasons.filter(function (x) { return x.se === se; })[0];
        if (sn && sn.maxEp >= 2) {
          toast("Episode 1 is unavailable — starting episode 2");
          return startPlayback(s, item, se, 2, { noFallback: true });
        }
      }
      if (!qs.length) {
        showPlayerError("This title has no playable stream right now.");
        return;
      }
      pb.qualities = qs;
      pb.quality = chooseQuality(qs, opts.height || qualityWant());
      pb.tried = {};
      pb.failCount = 0;
      S.lastPlayed = { id: String(s.subjectId), se: se, ep: ep };
      updatePlayerLabels();
      refreshDetailEpisodes();
      loadStream(opts.resumeAt || 0, true);
    } catch (e) {
      if (S.playback !== pb) return;
      showPlayerError("Could not connect to the SuperBox stream.");
    }
  }

  function closePlayer() {
    if (!S.playerOpen) return;
    if (window.SBAI && window.SBAI.cancelActive) window.SBAI.cancelActive();
    try { if (S.playback && video) saveContinueWatching(S.playback, video.currentTime, video.duration); } catch (e) {}
    closeSourceSwitcher();
    torrentHudStop();
    S.playerOpen = false;
    if (window.SBPlayit) window.SBPlayit.onClose();
    clearTimeout(S.autoNextTimer);
    clearTimeout(S.controlsTimer);
    if (S.playback) { clearTimeout(S.playback._watch); S.playback._watch = null; }
    destroyEngines();
    try {
      video.pause();
      video.removeAttribute("src");
      video.load();
    } catch (e) {}
    player.classList.add("hidden");
    player.setAttribute("aria-hidden", "true");
    pError.classList.add("hidden");
    S.playback = null;
    if (window.SBLiquidGlass && window.SBLiquidGlass.setPaused) window.SBLiquidGlass.setPaused(false);
    refreshLiquidGlass();
    lockBody();
    try {
      if (window.SBAndroid) {
        if (window.SBAndroid.setLandscape) window.SBAndroid.setLandscape(false);
        if (window.SBAndroid.setImmersive) window.SBAndroid.setImmersive(false);
        if (window.SBAndroid.keepScreenOn) window.SBAndroid.keepScreenOn(false);
      }
    } catch (e) {}
  }

  /* Native/engine playback for a stream that is already a real media URL
     (direct MP4 / HLS / DASH). The SuperBox player surface and gestures are
     reused, so touch controls, speed, rotate and seek behave identically. */
  function playDirect(url, title, opts) {
    opts = opts || {};
    if (!url) { toast("No playable stream was returned"); return; }
    var fmt = opts.format || (/\.mpd(?:[?#]|$)/i.test(url) ? "dash" : (/(?:\.m3u8|(?:^|\/)_hls\/)/i.test(url) ? "hls" : "mp4"));
    var q = { id: "wa", url: url, format: fmt, height: num(opts.height, 0) };
    var pb = {
      subject: { detailPath: "" },
      item: {},
      title: title || "SuperBox",
      se: 0, ep: 0, seasons: [], isSeries: false,
      audioTracks: [], audio: null,
      qualities: [q], quality: q,
      tried: {}, failCount: 0, trailer: false,
      poster: opts.poster || "",
      waRef: opts.ref || "",
      hid: opts.hid || "",
      onFail: typeof opts.onFail === "function" ? opts.onFail : null,
      fallback: opts.fallback || "",
      embed: opts.embed || "",
      page: opts.page || "",
      htv: opts.htv || "",
      local: !!opts.local,
      live: !!opts.live,
      torrentToken: opts.torrentToken || "",
      restart: function () { closePlayer(); setTimeout(function () { playDirect(url, title, opts); }, 60); }
    };
    openPlayer(pb);
  }

  async function playTorrentItem(tor, ctx) {
    if (!tor) return;
    var title = tor.title || (ctx && (ctx.title || (ctx.item && ctx.item.t))) || "Torrent Stream";
    toast("Starting torrent stream…");
    try {
      var res = await dlFetch("/api/torrent/play", {
        magnet: tor.magnet || "",
        torrentUrl: tor.torrentUrl || "",
        url: tor.url || "",
        infohash: tor.infohash || "",
        fileIdx: tor.fileIdx != null ? tor.fileIdx : -1,
        title: title,
        season: (ctx && (ctx.se || ctx.season)) || 0,
        episode: (ctx && (ctx.ep || ctx.episode)) || 0
      });
      if (!res || !res.ok || !res.streamUrl) throw new Error((res && res.error) || "Could not start torrent");
      var tok = res.token || "";
      playDirect(withToken(res.streamUrl), title, {
        local: true,
        format: "mp4",
        torrentToken: tok,
        poster: (ctx && ctx.poster) || (ctx && ctx.item && ctx.item.poster) || ""
      });
      if (tok) torrentHudConnect(tok, title);
    } catch (e) {
      toast("Torrent error: " + String((e && e.message) || e));
    }
  }

  function dlStartTorrent(tor, ctx) {
    if (!tor) return;
    dlFetch("/api/dl/torrent", {
      title: tor.title || (ctx && ctx.title) || "Torrent download",
      magnet: tor.magnet || "",
      torrentUrl: tor.torrentUrl || "",
      url: tor.url || "",
      infohash: tor.infohash || "",
      fileIdx: tor.fileIdx != null ? tor.fileIdx : -1,
      size: tor.size || 0,
      quality: tor.quality || "Auto",
      poster: (ctx && ctx.poster) || (ctx && ctx.item && ctx.item.poster) || "",
      adult: !!(ctx && ctx.adult) || !!(ctx && ctx.item && (ctx.item.adult || (window.SBAI && window.SBAI.isAdult && window.SBAI.isAdult(ctx.item)))) || isPrivateSection(S.activeSection)
    }).then(function () {
      toast("Added torrent to Downloads");
      dlRefresh();
    }).catch(function (e) {
      toast("Torrent download failed: " + String((e && e.message) || e));
    });
  }

  function openWeb(url, title) {
    if (!url) return;
    try {
      if (window.SBAndroid && window.SBAndroid.openWeb) window.SBAndroid.openWeb(url, title || "SuperBox");
      else toast("In-app web player opens on Android device");
    } catch (e) {
      toast("Could not open this player");
    }
  }

  /* Open a source only after the Shield is on the region that matches it. */
  function openSourceEnsured(url, title, region) {
    if (!url) return;
    var key = VPN_REGION_MAP[String(region || "").toUpperCase()] || "";
    /* Reuse a healthy tunnel; only establish/recover it when it is down. */
    if (!key || vpnOn(vpnState)) { openWeb(url, title); return; }
    toast("Starting the Shield\u2026");
    var opened = false;
    var go = function () { if (opened) return; opened = true; openWeb(url, title); };
    var timer = setTimeout(go, 16000);
    vpnApi("/api/vpn/ensure?region=" + enc(key)).then(function (st) {
      paintVpnGate(st);
    }).catch(function () {}).then(function () {
      clearTimeout(timer);
      go();
    });
  }
  window.SBOpenSource = openSourceEnsured;

  /* Ordered provider shells: the native overlay rotates past dead ones. */
  function openLadder(urls, title) {
    var list = (urls || []).filter(function (u) { return !!u; });
    if (!list.length) return;
    if (list.length === 1) { openWeb(list[0], title); return; }
    try {
      if (window.SBAndroid && window.SBAndroid.openLadder) {
        window.SBAndroid.openLadder(JSON.stringify(list), title || "SuperBox");
      } else {
        openWeb(list[0], title);
      }
    } catch (e) {
      openWeb(list[0], title);
    }
  }

  function refreshDetailEpisodes() {
    if (!S.detailOpen || !S.detailData) return;
    var grid = document.getElementById("dEpGrid");
    if (!grid) return;
    var se = S.detailSeason;
    var sn = S.detailData.seasons.filter(function (x) { return x.se === se; })[0] || S.detailData.seasons[0];
    if (sn) grid.innerHTML = epGridMarkup(S.detailData, sn.se);
  }

  function switchQuality(q) {
    var pb = S.playback;
    if (!pb || !q) return;
    closeSheet();
    if (pb.quality && pb.quality.id === q.id) return;
    var at = num(video.currentTime, 0);
    pb.quality = q;
    pb.tried = {};
    pb.failCount = 0;
    S.quality = num(q.height, 0);
    prefSet("sb.quality", S.quality);
    updatePlayerLabels();
    toast("Quality: " + qualityLabel(q));
    loadStream(at, true);
  }

  async function switchAudio(a) {
    var pb = S.playback;
    if (!pb || !a) return;
    if (pb.audio && pb.audio.subjectId === a.subjectId) { closeSheet(); return; }
    var at = num(video.currentTime, 0);
    closeSheet();
    showSpinner(true);
    try {
      var j = await api("play?subjectId=" + enc(a.subjectId) + "&detailPath=" + enc(a.detailPath || pb.subject.detailPath) + "&se=" + pb.se + "&ep=" + pb.ep);
      if (S.playback !== pb) return;
      var qs = qualityList((j && j.data) || {});
      if (!qs.length) throw new Error("no streams");
      pb.qualities = qs;
      pb.quality = chooseQuality(qs, pb.quality ? pb.quality.height : qualityWant());
      pb.audio = a;
      pb.audioTracks.forEach(function (x) { x.current = x.subjectId === a.subjectId; });
      pb.tried = {};
      pb.failCount = 0;
      updatePlayerLabels();
      toast("Audio: " + audioShort(a));
      loadStream(at, true);
    } catch (e) {
      toast("That audio track is unavailable");
      showSpinner(false);
    }
  }

  async function switchEpisode(se, ep) {
    var pb = S.playback;
    if (!pb || !pb.isSeries) return;
    closeSheet();
    showSpinner(true);
    try {
      var a = pb.audio || {};
      var sid = a.subjectId || pb.subject.subjectId;
      var dp = a.detailPath || pb.subject.detailPath;
      var j = await api("play?subjectId=" + enc(sid) + "&detailPath=" + enc(dp) + "&se=" + se + "&ep=" + ep);
      if (S.playback !== pb) return;
      var qs = qualityList((j && j.data) || {});
      if (!qs.length) throw new Error("no streams");
      pb.se = se;
      pb.ep = ep;
      pb.qualities = qs;
      pb.quality = chooseQuality(qs, pb.quality ? pb.quality.height : qualityWant());
      pb.tried = {};
      pb.failCount = 0;
      S.lastPlayed = { id: String(pb.subject.subjectId), se: se, ep: ep };
      updatePlayerLabels();
      refreshDetailEpisodes();
      toast("S" + se + " · E" + ep);
      loadStream(0, true);
    } catch (e) {
      toast("That episode is unavailable");
      showSpinner(false);
      showPlayerError("This episode has no playable stream right now.");
    }
  }

  function nextEpisode() {
    var pb = S.playback;
    if (!pb || !pb.isSeries) return false;
    var sn = pb.seasons.filter(function (x) { return x.se === pb.se; })[0];
    if (!sn) return false;
    var se = pb.se;
    var ep = pb.ep + 1;
    if (ep > sn.maxEp) {
      var idx = pb.seasons.indexOf(sn);
      if (idx < 0 || idx + 1 >= pb.seasons.length) return false;
      se = pb.seasons[idx + 1].se;
      ep = 1;
    }
    switchEpisode(se, ep);
    return true;
  }

  function startTrailer(s, item) {
    var tr = s.trailer && s.trailer.videoAddress && s.trailer.videoAddress.url;
    if (!tr) { toast("No trailer available"); return; }
    var q = { id: "trailer", url: tr, height: 0, format: "MP4", size: 0, duration: 0 };
    var audio = { subjectId: String(s.subjectId), detailPath: s.detailPath, lanName: "Original Audio", original: true, current: true };
    var pb = {
      subject: s, item: item, title: (s.title || item.t) + " · Trailer",
      se: 0, ep: 0, seasons: [], isSeries: false,
      audioTracks: [audio], audio: audio,
      qualities: [q], quality: q, tried: {}, failCount: 0,
      trailer: true, poster: mediaUrl(s.stills) || item.bg || item.poster,
      restart: function () { startTrailer(s, item); }
    };
    openPlayer(pb);
    loadStream(0, true);
  }

  // ---------------------------------------------------------------- sheets
  function openSheet(html, ready) {
    clearTimeout(S.sheetHideTimer);
    sheetContent.innerHTML = html;
    sheet.classList.remove("hidden");
    sheet.setAttribute("aria-hidden", "false");
    S.sheetOpen = true;
    lockBody();
    if (ready) ready(sheetContent);
    requestAnimationFrame(function () {
      sheet.classList.add("open");
      if (S.playerOpen && window.SBPlayit && window.SBPlayit.showHud) window.SBPlayit.showHud(true);
    });
  }

  function closeSheet() {
    if (!S.sheetOpen) return;
    clearInterval(vpnSheetTimer);
    S.sheetOpen = false;
    sheet.classList.remove("open");
    sheet.setAttribute("aria-hidden", "true");
    lockBody();
    if (S.playerOpen && window.SBPlayit && window.SBPlayit.resetTimer) window.SBPlayit.resetTimer();
    clearTimeout(S.sheetHideTimer);
    S.sheetHideTimer = setTimeout(function () {
      if (!S.sheetOpen) {
        sheet.classList.add("hidden");
        sheet.classList.remove("vpn-drawer-mode");
      }
    }, 280);
  }

  function optRow(icon, title, sub, active, attrs) {
    return '<button class="opt' + (active ? " on" : "") + '" ' + (attrs || "") + ">" +
      '<span class="opt-ic">' + esc(icon) + "</span>" +
      '<span class="opt-txt"><b>' + esc(title) + "</b>" + (sub ? "<span>" + esc(sub) + "</span>" : "") + "</span>" +
      (active ? ICON.check : "") + "</button>";
  }

  function openQualitySheet() {
    var pb = S.playback;
    if (!pb || !pb.qualities.length) { toast("No other quality available"); return; }
    var html = '<div class="sheet-title">Quality</div><div class="sheet-sub">Pick a stream tier. SuperBox remembers the last explicit choice.</div><div class="opt-list">' +
      pb.qualities.map(function (q, i) {
        var sub = [q.format || "MP4"];
        if (q.size) sub.push(fmtSize(q.size));
        if (q.codec) sub.push(q.codec);
        return optRow(q.height ? q.height + "p" : "Auto", qualityLabel(q), sub.join(" · "),
          !!(pb.quality && pb.quality.id === q.id), 'data-qi="' + i + '"');
      }).join("") + "</div>";
    openSheet(html, function (root) {
      $$("[data-qi]", root).forEach(function (b) {
        b.onclick = function () { switchQuality(pb.qualities[num(b.getAttribute("data-qi"), 0)]); };
      });
    });
  }

  function openAudioSheet() {
    var pb = S.playback;
    if (!pb) return;
    var html = '<div class="sheet-title">Audio</div><div class="sheet-sub">Choose a dub or the original track.</div><div class="opt-list">' +
      pb.audioTracks.map(function (a, i) {
        var sub = a.original ? "Original track" : "Dubbed audio";
        return optRow(a.lanCode ? a.lanCode.toUpperCase() : "AUD", a.lanName || "Audio", sub,
          !!(pb.audio && pb.audio.subjectId === a.subjectId), 'data-ai="' + i + '"');
      }).join("") + "</div>";
    openSheet(html, function (root) {
      $$("[data-ai]", root).forEach(function (b) {
        b.onclick = function () { switchAudio(pb.audioTracks[num(b.getAttribute("data-ai"), 0)]); };
      });
    });
  }

  function episodeSheet(se, chunkIdx) {
    var pb = S.playback;
    if (!pb) return;
    var sn = pb.seasons.filter(function (x) { return x.se === se; })[0] || pb.seasons[0];
    if (!sn) return;
    var ranges = chunkRanges(sn.maxEp, 50);
    var activeChunk = chunkIdx != null ? chunkIdx : Math.floor((Math.max(1, pb.ep) - 1) / 50);
    activeChunk = Math.max(0, Math.min(activeChunk, Math.max(0, ranges.length - 1)));
    var cur = ranges[activeChunk] || { start: 1, end: sn.maxEp };
    var tabs = pb.seasons.length > 1 ? '<div class="season-tabs" style="padding:0 14px 8px">' + pb.seasons.map(function (x) {
      return '<button class="' + (x.se === sn.se ? "on" : "") + '" data-sheet-season="' + x.se + '">Season ' + x.se + "</button>";
    }).join("") + "</div>" : "";
    var rangeTabs = ranges.length > 1 ? '<div style="padding:0 14px 6px">' + epRangesMarkup(sn.maxEp, activeChunk, "data-sheet-chunk") + "</div>" : "";
    var eps = "";
    for (var i = cur.start; i <= cur.end; i++) {
      var on = pb.se === sn.se && pb.ep === i;
      eps += '<button class="' + (on ? "on" : "") + '" data-sheet-ep="' + i + '">' + i + "</button>";
    }
    var html = '<div class="sheet-title">Episodes</div><div class="sheet-sub">Season ' + sn.se + " · " + sn.maxEp + ' episodes</div>' +
      tabs + rangeTabs + '<div class="ep-grid" style="padding:2px 16px 8px">' + eps + "</div>";
    openSheet(html, function (root) {
      $$("[data-sheet-season]", root).forEach(function (b) {
        b.onclick = function () { episodeSheet(num(b.getAttribute("data-sheet-season"), 1), 0); };
      });
      $$("[data-sheet-chunk]", root).forEach(function (b) {
        b.onclick = function () { episodeSheet(sn.se, num(b.getAttribute("data-sheet-chunk"), 0)); };
      });
      $$("[data-sheet-ep]", root).forEach(function (b) {
        b.onclick = function () {
          var ep = num(b.getAttribute("data-sheet-ep"), 1);
          if (pb.se === sn.se && pb.ep === ep) { closeSheet(); return; }
          switchEpisode(sn.se, ep);
        };
      });
    });
  }

  function openEpisodesSheet() {
    var pb = S.playback;
    if (!pb || !pb.isSeries) { toast("No episodes for this title"); return; }
    episodeSheet(pb.se);
  }

  function openSpeedSheet() {
    var speeds = [0.5, 0.75, 1, 1.25, 1.5, 2];
    var html = '<div class="sheet-title">Playback speed</div><div class="opt-list">' +
      speeds.map(function (s) {
        return optRow(s + "x", s === 1 ? "Normal" : (s < 1 ? "Slower" : "Faster"), "", S.speed === s, 'data-speed="' + s + '"');
      }).join("") + "</div>";
    openSheet(html, function (root) {
      $$("[data-speed]", root).forEach(function (b) {
        b.onclick = function () {
          S.speed = num(b.getAttribute("data-speed"), 1);
          prefSet("sb.speed", S.speed);
          try { video.playbackRate = S.speed; } catch (e) {}
          pSpeedLabel.textContent = S.speed + "x";
          closeSheet();
          toast("Speed: " + S.speed + "x");
        };
      });
    });
  }

  function openOptionsSheet() {
    var pb = S.playback;
    if (!pb) return;
    var html = '<div class="sheet-title">Player options</div><div class="sheet-sub">' + esc(pb.title || "") + "</div><div class=\"opt-list\">" +
      optRow("HD", "Quality", pb.quality ? qualityLabel(pb.quality) : "Auto", false, 'data-act="quality"') +
      optRow("AUD", "Audio", audioShort(pb.audio), false, 'data-act="audio"') +
      (pb.isSeries ? optRow("EP", "Episodes", "S" + pb.se + " · E" + pb.ep, false, 'data-act="episodes"') : "") +
      optRow("1x", "Playback speed", S.speed + "x", false, 'data-act="speed"') +
      optRow("PRO", "Player pro", "Gestures · A–B · sleep · PiP · subtitles", false, 'data-act="pro"') +
      (pb.isSeries ? optRow("▶", "Next episode", "Continue the series", false, 'data-act="next"') : "") +
      optRow("↻", "Rotate screen", "Landscape or portrait", false, 'data-act="rotate"') +
      optRow("i", "Title details", "Open the full detail page", false, 'data-act="details"') +
      "</div>";
    openSheet(html, function (root) {
      $$("[data-act]", root).forEach(function (b) {
        b.onclick = function () {
          var act = b.getAttribute("data-act");
          if (act === "quality") { closeSheet(); setTimeout(openQualitySheet, 120); }
          else if (act === "audio") { closeSheet(); setTimeout(openAudioSheet, 120); }
          else if (act === "episodes") { closeSheet(); setTimeout(openEpisodesSheet, 120); }
          else if (act === "speed") { closeSheet(); setTimeout(openSpeedSheet, 120); }
          else if (act === "pro") { closeSheet(); setTimeout(openPlayProSheet, 120); }
          else if (act === "next") { closeSheet(); if (!nextEpisode()) toast("This is the last episode"); }
          else if (act === "rotate") { closeSheet(); try { if (window.SBAndroid && window.SBAndroid.toggleOrientation) window.SBAndroid.toggleOrientation(); } catch (e) {} }
          else if (act === "details") {
            var it = pb.item;
            closeSheet();
            closePlayer();
            if (it) openDetail(it);
          }
        };
      });
    });
  }

  function openRowSheet(row) {
    if (!row) return;
    var html = '<div class="sheet-title">' + esc(row.title) + '</div><div class="sheet-sub">' + row.items.length + ' titles</div>' +
      '<div class="grid" style="padding:12px 16px 18px">' + cards(row.items) + "</div>";
    openSheet(html, function (root) {
      $$(".card", root).forEach(function (b) {
        b.onclick = function () {
          closeSheet();
          var it = getItem(b.getAttribute("data-id"));
          if (it) openDetail(it);
        };
      });
    });
  }

  function openSourcesDirectory() {
    openSheet('<div class="sheet-title">Source Directory</div><div class="sheet-sub">Every movie, anime and reading provider from source.txt</div>' +
      '<div id="sourcesSheetHost" style="padding-bottom:28px"></div>', function () {
        var host = document.getElementById("sourcesSheetHost");
        if (host && window.SOURCES_HUB) window.SOURCES_HUB.render(host);
      });
  }

  function openAboutSheet() {
    var version = "2.0.0";
    try { if (window.SBAndroid && window.SBAndroid.version) version = window.SBAndroid.version(); } catch (e) {}
    var html = '<div class="sheet-title">About SuperBox</div><div class="sheet-sub">Mobile ' + esc(version) + "</div>" +
      '<div style="padding:8px 20px 10px;color:#b6b6c1;font-size:12.5px;line-height:1.7;user-select:text">' +
      "<p>SuperBox is an ad-free catalogue browser and native-format player for movies, series, anime and live TV.</p>" +
      "<p>It indexes public catalogues and archives — TMDB, AniList, archive.org, YouTube, iptv-org and Free-TV — plus public stream providers. SuperBox does not host any media.</p>" +
      "<p>No account, no watch history and no trackers are used on this device.</p>" +
      '<p style="color:#777782;font-size:11px;margin-top:16px">Built for touch · 2026</p></div>';
    openSheet(html);
  }

  // ---------------------------------------------------------------- search
  function openSearch() {
    lockVault();
    S.searchOpen = true;
    searchPage.classList.remove("hidden");
    searchPage.setAttribute("aria-hidden", "false");
    searchInput.value = "";
    searchClear.classList.add("hidden");
    searchResults.innerHTML = "";
    renderSearchHint();
    lockBody();
    setTimeout(function () {
      try { searchInput.focus(); } catch (e) {}
    }, 120);
    loadHome().then(loadMoreIndex).catch(function () {});
  }

  function closeSearch(silent) {
    if (!S.searchOpen) return;
    if (window.SBAI && window.SBAI.cancelActive) window.SBAI.cancelActive();
    S.searchOpen = false;
    searchPage.classList.add("hidden");
    searchPage.setAttribute("aria-hidden", "true");
    try { searchInput.blur(); } catch (e) {}
    lockBody();
  }

  function renderSearchHint() {
    if (!searchHint) return;
    if (S.searchOpen && S.index.length) {
      var picks = S.index.slice(0, 10);
      searchHint.innerHTML = '<h3>Trending searches</h3><div class="chips">' +
        picks.map(function (it) { return '<button class="chip" data-q="' + esc(it.t) + '">' + esc(it.t) + "</button>"; }).join("") + "</div>";
    } else {
      searchHint.innerHTML = '<h3>Search SuperBox</h3><div style="color:#8d8d98;font-size:12px">Find a movie, series or anime.</div>';
    }
  }

  function renderSearch(q) {
    S.searchQuery = q;
    S.searchToken++;
    var token = S.searchToken;
    if (!q) {
      searchResults.innerHTML = "";
      renderSearchHint();
      return;
    }
    searchHint.innerHTML = "";
    var words = q.toLowerCase().split(/\s+/).filter(Boolean);
    var isSafe = function (x) {
      return x && !x.adult && !x.isAdult && !(window.SBAI && window.SBAI.isAdult && window.SBAI.isAdult(x));
    };
    var matches = S.index.filter(function (it) {
      if (!isSafe(it)) return false;
      var h = (it.t + " " + it.genre + " " + it.country + " " + it.year).toLowerCase();
      return words.every(function (w) { return h.indexOf(w) >= 0; });
    });
    matches.sort(function (a, b) {
      var at = a.t.toLowerCase().indexOf(q.toLowerCase()) === 0 ? 0 : 1;
      var bt = b.t.toLowerCase().indexOf(q.toLowerCase()) === 0 ? 0 : 1;
      if (at !== bt) return at - bt;
      return num(b.rating, 0) - num(a.rating, 0);
    });
    matches = matches.slice(0, 60);
    var html = matches.length
      ? '<div class="section-head"><h2>Results <em>' + matches.length + '</em></h2></div><div class="grid">' + cards(matches, { withMatch: true }) + '</div>'
      : (q.length < 2 ? '<div class="empty"><b>Keep typing</b>Search the whole SuperBox library.</div>' : "");
    searchResults.innerHTML = html + '<div id="libSearchBlock" class="lib-search-block"></div>';
    if (q.length < 2 || !window.LIB || !window.LIB.searchAll) return;
    var block = document.getElementById("libSearchBlock");
    if (!block) return;
    block.innerHTML = '<div class="lib-search-head"><i class="lib-spin"></i> Searching the full library…</div>';
    window.LIB.searchAll(q).then(async function (list) {
      if (token !== S.searchToken || !block.isConnected) return;
      var combined = matches.concat((list || []).filter(isSafe).slice(0, 60));
      var seenAll = {};
      combined = combined.filter(function (x) {
        if (!isSafe(x)) return false;
        var k = aiKey(x);
        if (!k || seenAll[k]) return false;
        seenAll[k] = 1;
        return true;
      });
      var smart = await aiSmartSearch(q, [combined], { partition: "safe", scope: "home", limit: 40 });
      if (token !== S.searchToken || !block.isConnected) return;
      var safeItems = (smart.items || []).filter(isSafe);
      if (safeItems.length) {
        searchResults.innerHTML = '<div class="section-head"><h2>Results <em>' + safeItems.length + '</em></h2>' + (smart.ai ? AI_BADGE : "") + '</div>' +
          '<div class="grid">' + (window.LIB.cards ? window.LIB.cards(safeItems.slice(0, 60)) : cards(safeItems.slice(0, 60))) + '</div>';
      } else {
        searchResults.innerHTML = '<div class="empty"><b>No results</b>Try a shorter title or a different spelling.</div>';
      }

    }).catch(function () {
      if (token === S.searchToken && block.isConnected) block.innerHTML = "";
    });
  }

  // ---------------------------------------------------------------- events
  function onViewClick(e) {
    var cwRm = e.target.closest("[data-cw-rm]");
    if (cwRm) {
      e.preventDefault(); e.stopPropagation();
      removeContinueWatching(cwRm.getAttribute("data-cw-rm"));
      if (S.tab === "home") { view.innerHTML = homeMarkup(); paintLibRows("home"); }
      toast("Removed from Continue Watching");
      return;
    }
    var cardEl = e.target.closest(".card[data-id]");
    if (cardEl) {
      var it = getItem(cardEl.getAttribute("data-id"));
      if (it) openDetail(it);
      return;
    }
    var heroPlay = e.target.closest("[data-hero-play]");
    if (heroPlay) {
      var b1 = S.banners[num(heroPlay.getAttribute("data-hero-play"), 0)];
      if (b1) startPlaybackFromItem(b1);
      return;
    }
    var heroInfo = e.target.closest("[data-hero-info]");
    if (heroInfo) {
      var b2 = S.banners[num(heroInfo.getAttribute("data-hero-info"), 0)];
      if (b2) openDetail(b2);
      return;
    }
    var rowBtn = e.target.closest("[data-row]");
    if (rowBtn) {
      var r = S.homeRows[num(rowBtn.getAttribute("data-row"), 0)];
      if (r) openRowSheet(r);
      return;
    }
    var go = e.target.closest("[data-go]");
    if (go) {
      var g = go.getAttribute("data-go");
      navigateSection(g);
      return;
    }
    var cat = e.target.closest("[data-cat]");
    if (cat) {
      var tab = S.tab;
      var data = S.tabData[tab];
      if (!data) return;
      var name = cat.getAttribute("data-cat");
      S.catByTab[tab] = name;
      $$("#catChips .chip").forEach(function (c) { c.classList.toggle("on", c === cat); });
      var found = data.cats.filter(function (c) { return c.name === name; })[0] || data.cats[0];
      var grid = document.getElementById("gridWrap");
      if (grid && found) grid.innerHTML = cards(found.items);
      var count = document.getElementById("gridCount");
      if (count && found) count.textContent = found.items.length + " titles · Ad-free";
      return;
    }
    var retry = e.target.closest("[data-retry]");
    if (retry) {
      renderHome();
      return;
    }
    var setting = e.target.closest("[data-setting]");
    if (setting) {
      var what = setting.getAttribute("data-setting");
      if (what === "theme") {
        toggleTheme();
      } else if (what === "hide-continue") {
        var nextHide = !isContinueHidden();
        setContinueHidden(nextHide);
        var swc = $(".switch", setting);
        if (swc) swc.classList.toggle("on", nextHide);
        toast(nextHide ? "Continue Reading shelf hidden" : "Continue Reading shelf visible");
      } else if (what === "quality") {
        var order = [0, 480, 720, 1080];
        var pos = order.indexOf(num(S.quality, 0));
        S.quality = order[(pos + 1) % order.length];
        prefSet("sb.quality", S.quality);
        var rt = $(".rt", setting);
        if (rt) rt.textContent = qualityText(S.quality);
        toast("Default quality: " + qualityText(S.quality));
      } else if (what === "autoplay") {
        S.autoplay = !S.autoplay;
        prefSet("sb.autoplay", S.autoplay ? "1" : "0");
        var sw = $(".switch", setting);
        if (sw) sw.classList.toggle("on", S.autoplay);
        toast("Autoplay next episode " + (S.autoplay ? "on" : "off"));
      } else if (what === "clear") {
        prefDel("sb.quality");
        prefDel("sb.speed");
        S.quality = 0;
        S.speed = 1;
        toast("Temporary data cleared");
        renderMe();
      } else if (what === "sources") {
        openSourcesDirectory();
      } else if (what === "about") {
        openAboutSheet();
      } else if (what === "vpn") {
        openVpnSheet();
      } else if (what === "refresh") {
        toast("Refreshing catalogue...");
        loadHome(true).then(function () {
          toast("Catalogue refreshed");
          switchTab("home");
        }).catch(function () { toast("Could not refresh right now"); });
      }
      return;
    }
  }

  function onDetailClick(e) {
    var cardEl = e.target.closest(".card[data-id]");
    if (cardEl) {
      var it = getItem(cardEl.getAttribute("data-id"));
      if (it) openDetail(it);
      return;
    }
    if (e.target.closest("[data-dback]")) { closeDetail(); return; }
    if (e.target.closest("[data-dretry]")) {
      if (S.detailLastItem) openDetail(S.detailLastItem);
      return;
    }
    var data = S.detailData;
    if (!data) return;
    if (e.target.closest("[data-dplay]")) {
      startPlayback(data.s, data.item, data.seasons.length ? data.seasons[0].se : 0, data.isSeries ? 1 : 0, {});
      return;
    }
    var favBtn = e.target.closest("[data-dfav]");
    if (favBtn) {
      var saved = toggleFavorite(data.item);
      favBtn.textContent = saved ? "★ In Library" : "☆ My Library";
      toast(saved ? "Saved to My Library" : "Removed from My Library");
      return;
    }
    var tPlay = e.target.closest("[data-dtor-play]");
    if (tPlay) {
      var ti = Number(tPlay.getAttribute("data-dtor-play"));
      var torObj = (S.detailTorrents || [])[ti];
      if (torObj) playTorrentItem(torObj, { subject: data.s, item: data.item, poster: data.item.poster, se: S.detailSeason || 0, ep: data.isSeries ? 1 : 0 });
      return;
    }
    var tDl = e.target.closest("[data-dtor-dl]");
    if (tDl) {
      var ti2 = Number(tDl.getAttribute("data-dtor-dl"));
      var torObj2 = (S.detailTorrents || [])[ti2];
      if (torObj2) dlStartTorrent(torObj2, { title: torObj2.title || data.s.title, poster: data.item.poster });
      return;
    }
    if (e.target.closest("[data-dbatchdl]")) {
      var seBatch = data.seasons.length ? (S.detailSeason || data.seasons[0].se) : 1;
      dlBatchSubject(data, seBatch);
      return;
    }
    if (e.target.closest("[data-ddownload]")) {
      var seDl = data.seasons.length ? (S.detailSeason || data.seasons[0].se) : 0;
      if (data.isSeries) {
        dlBatchSubject(data, seDl || 1);
      } else {
        dlSubjectStream(data.s, data.item, 0, 0);
      }
      return;
    }
    var epDlTog = e.target.closest("[data-depdlmode]");
    if (epDlTog) {
      S.detailEpDlMode = !S.detailEpDlMode;
      epDlTog.classList.toggle("on", !!S.detailEpDlMode);
      toast(S.detailEpDlMode ? "Tap any episode to download it offline" : "Episode tap plays normally");
      return;
    }
    if (e.target.closest("[data-dtrailer]")) {
      startTrailer(data.s, data.item);
      return;
    }
    if (e.target.closest("[data-ddesc]")) {
      var d = document.getElementById("dDesc");
      if (d) {
        var on = d.classList.toggle("open");
        e.target.closest("[data-ddesc]").textContent = on ? "Show less" : "Read more";
      }
      return;
    }
    var epBtn = e.target.closest("[data-ep]");
    if (epBtn) {
      var ep = num(epBtn.getAttribute("data-ep"), 1);
      var se2 = num(epBtn.getAttribute("data-season"), S.detailSeason || 1);
      if (S.detailEpDlMode) {
        dlSubjectStream(data.s, data.item, se2, ep);
        return;
      }
      startPlayback(data.s, data.item, se2, ep, {});
      return;
    }
    var dchunk = e.target.closest("[data-dchunk]");
    if (dchunk) {
      var cIdx = num(dchunk.getAttribute("data-dchunk"), 0);
      S.detailEpChunk = cIdx;
      var seC = S.detailSeason || (data.seasons[0] ? data.seasons[0].se : 1);
      var snC = data.seasons.filter(function (x) { return x.se === seC; })[0] || data.seasons[0];
      var rHost = document.getElementById("dEpRanges");
      if (rHost && snC) rHost.innerHTML = epRangesMarkup(snC.maxEp, cIdx, "data-dchunk");
      var gridC = document.getElementById("dEpGrid");
      if (gridC) gridC.innerHTML = epGridMarkup(data, seC, cIdx);
      return;
    }
    var season = e.target.closest("[data-season]");
    if (season) {
      var se = num(season.getAttribute("data-season"), 1);
      S.detailSeason = se;
      S.detailEpChunk = 0;
      $$(".season-tabs [data-season]", detail).forEach(function (b) {
        b.classList.toggle("on", num(b.getAttribute("data-season"), 0) === se);
      });
      var sn = data.seasons.filter(function (x) { return x.se === se; })[0] || data.seasons[0];
      var rHost2 = document.getElementById("dEpRanges");
      if (rHost2 && sn) rHost2.innerHTML = epRangesMarkup(sn.maxEp, 0, "data-dchunk");
      var grid = document.getElementById("dEpGrid");
      if (grid) grid.innerHTML = epGridMarkup(data, se, 0);
      var playBtn = $("[data-dplay]", detail);
      if (playBtn) playBtn.innerHTML = ICON.play + " Play S" + se + "E1";
      return;
    }
  }

  function onSearchClick(e) {
    var cardEl = e.target.closest(".card[data-id]");
    if (cardEl) {
      var it = getItem(cardEl.getAttribute("data-id"));
      if (it) { closeSearch(); openDetail(it); }
      return;
    }
    var q = e.target.closest("[data-q]");
    if (q) {
      searchInput.value = q.getAttribute("data-q");
      searchClear.classList.remove("hidden");
      renderSearch(searchInput.value.trim());
      return;
    }
    if (e.target.closest("#searchBack")) { closeSearch(); return; }
  }

  function onPlayerTap(e) {
    if (pError && !pError.classList.contains("hidden")) return;
    if (PL.locked) return;
    if (GEST.moved) { GEST.moved = false; return; }
    var now = Date.now();
    var x = e.clientX;
    var w = window.innerWidth;
    if (now - (onPlayerTap.last || 0) < 320 && Math.abs(x - (onPlayerTap.lastX || 0)) < 70) {
      clearTimeout(onPlayerTap.single);
      onPlayerTap.last = 0;
      if (x < w * 0.36) {
        seekBy(-10);
        showGesture("−10s");
      } else if (x > w * 0.64) {
        seekBy(10);
        showGesture("+10s");
      } else {
        togglePlay();
      }
      return;
    }
    onPlayerTap.last = now;
    onPlayerTap.lastX = x;
    clearTimeout(onPlayerTap.single);
    onPlayerTap.single = setTimeout(toggleControls, 240);
  }

  function togglePlay() {
    if (!video) return;
    if (video.paused || video.ended) {
      if (video.ended) { try { video.currentTime = 0; } catch (e) {} }
      tryPlay();
      showControls();
    } else {
      video.pause();
      showControls();
    }
  }

  function seekBy(sec) {
    if (!video) return;
    var d = video.duration;
    if (!isFinite(d) || d <= 0) return;
    video.currentTime = Math.max(0, Math.min(d - 0.2, video.currentTime + sec));
    updateSeekUI();
    showControls();
  }

  /* ==========================================================================
     PLAYIT PLAYER ADAPTER (mobile & TV): delegates multi-touch gestures,
     2x long-press, pinch-zoom, 200% volume boost, brightness, edge lock/shot,
     and slide-over utility drawer cleanly to SBPlayit.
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
  var ASPECTS = ["Fit", "Fill", "Crop", "16:9", "4:3", "100%"];
  function applyVideoLook() { if (window.SBPlayit) window.SBPlayit.look(); }
  function cycleAspect() { if (window.SBPlayit) window.SBPlayit.aspect(); }
  function setBoost(v) { if (window.SBPlayit) window.SBPlayit.boost(v, false); }
  function toggleLock() { if (window.SBPlayit) window.SBPlayit.lock(); }
  function markAB(which) { if (window.SBPlayit) window.SBPlayit.ab(which); }
  function clearAB() { if (window.SBPlayit) window.SBPlayit.clearAB(); }
  function setSleep(min) { if (window.SBPlayit) window.SBPlayit.sleep(min); }
  function screenshot() { if (window.SBPlayit) window.SBPlayit.screenshot(); }
  function enterPip() { if (window.SBPlayit) window.SBPlayit.pip(); }
  function setBgAudio(on) { if (window.SBPlayit) window.SBPlayit.bg(on); }
  function openSubsSheet() { if (window.SBPlayit) window.SBPlayit.openDrawer(); }
  function openPlayProSheet() { if (window.SBPlayit) window.SBPlayit.openDrawer(); }
  function wirePlayerGestures() {
    if (!window.SBPlayit) return;
    window.SBPlayit.attach({
      platform: "mobile",
      root: player,
      stage: document.querySelector("#player .player-stage") || player,
      gestureSurface: document.getElementById("pTap"),
      video: video,
      hudTop: document.querySelector("#pUi .p-top"),
      hudBottom: document.querySelector("#pUi .p-bottom"),
      seekInput: pSeek,
      toast: toast,
      isOpen: function () { return !!S.playerOpen; },
      onClose: closePlayer,
      toggleFullscreen: function () {
        try {
          if (document.fullscreenElement) document.exitFullscreen();
          else player.requestFullscreen();
        } catch (err) {}
      },
      syncUI: function () {
        updatePlayIcon();
        updateSeekUI();
      },
      getStreamInfo: function () {
        var pb = S.playback || {};
        return { format: (pb.quality ? qualityLabel(pb.quality) : "Auto") + " · " + String(pb.format || "MP4").toUpperCase() };
      },
      getQualities: function () {
        var pb = S.playback;
        if (!pb || !pb.qualities || !pb.qualities.length) return [];
        return pb.qualities.map(function (q) {
          return {
            label: qualityLabel(q),
            active: !!(pb.quality && pb.quality.id === q.id),
            select: function () { switchQuality(q); }
          };
        });
      },
      getAudioTracks: function () {
        var pb = S.playback;
        if (!pb || !pb.audioTracks || pb.audioTracks.length < 2) return [];
        return pb.audioTracks.map(function (a) {
          return {
            label: audioShort(a),
            active: !!(pb.audio && pb.audio.subjectId === a.subjectId),
            select: function () { switchAudio(a); }
          };
        });
      }
    });
  }
  function wirePlayerKeys() {
    if (document.documentElement.dataset.sbGlobalKeys) return;
    document.documentElement.dataset.sbGlobalKeys = "1";
    window.SBMediaKey = function (name) {
      if (!S.playerOpen) return false;
      if (name === "playpause") { togglePlay(); return true; }
      if (name === "forward") { seekBy(10); showGesture("+10s"); return true; }
      if (name === "rewind") { seekBy(-10); showGesture("\u221210s"); return true; }
      if (name === "next") {
        var nb = document.querySelector("#sheetContent [data-act='next']");
        if (nb) { nb.click(); return true; }
      }
      return false;
    };
    document.addEventListener("keydown", function (e) {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
      var t = e.target;
      if (t && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return;
      if (e.key === "/" && !S.playerOpen) {
        var inp = document.querySelector("#homeSearchInput") || document.querySelector(".ss-input");
        if (inp) { e.preventDefault(); inp.focus(); return; }
        var st = document.querySelector('[data-tab="search"]');
        if (st) { e.preventDefault(); st.click(); }
      } else if (e.key === "Escape") {
        if (window.sbBack && window.sbBack()) e.preventDefault();
      }
    });
    if (view) {
      view.addEventListener("wheel", function (e) {
        if (!e.shiftKey || !e.deltaY) return;
        var track = e.target && e.target.closest ? e.target.closest(".row-track") : null;
        if (!track) return;
        e.preventDefault();
        track.scrollLeft += e.deltaY;
      }, { passive: false });
      try {
        if (window.MutationObserver && window.matchMedia && window.matchMedia("(hover: hover) and (pointer: fine)").matches) {
          var attachRowNavButtons = function () {
            view.querySelectorAll(".section").forEach(function (sec) {
              var track = sec.querySelector(".row-track");
              if (!track || sec.querySelector(".row-nav")) return;
              var prev = document.createElement("button");
              prev.type = "button"; prev.className = "row-nav prev"; prev.setAttribute("aria-label", "Scroll row left"); prev.innerHTML = "&lsaquo;";
              var next = document.createElement("button");
              next.type = "button"; next.className = "row-nav next"; next.setAttribute("aria-label", "Scroll row right"); next.innerHTML = "&rsaquo;";
              var sync = function () {
                var maxS = Math.max(0, track.scrollWidth - track.clientWidth);
                prev.classList.toggle("is-edge", track.scrollLeft <= 4);
                next.classList.toggle("is-edge", maxS <= 4 || track.scrollLeft >= maxS - 4);
              };
              prev.onclick = function () { track.scrollBy({ left: -Math.max(300, track.clientWidth * 0.78), behavior: "smooth" }); };
              next.onclick = function () { track.scrollBy({ left: Math.max(300, track.clientWidth * 0.78), behavior: "smooth" }); };
              track.addEventListener("scroll", sync, { passive: true });
              sec.appendChild(prev); sec.appendChild(next);
              requestAnimationFrame(sync);
            });
          };
          new MutationObserver(attachRowNavButtons).observe(view, { childList: true, subtree: true });
          requestAnimationFrame(attachRowNavButtons);
        }
      } catch (err) {}
    }
  }

  function updateSeekUI() {
    if (!video) return;
    var d = num(video.duration, 0);
    var c = num(video.currentTime, 0);
    pCur.textContent = fmtTime(c);
    pDur.textContent = fmtTime(d);
    var pct = d > 0 ? (c / d) * 100 : 0;
    pSeek.value = String(Math.round(pct * 10));
    pSeek.style.setProperty("--p", pct.toFixed(2) + "%");
  }

  function onMediaError() {
    var pb = S.playback;
    if (!pb) return;
    showSpinner(false);
    if (pb.trailer) {
      showPlayerError("The trailer could not be played.");
      return;
    }
    if (hlsEngine && pb.format === "hls" && !pb._mediaFix) {
      pb._mediaFix = 1;
      try { hlsEngine.recoverMediaError(); return; } catch (e) {}
    }
    pb.failCount = (pb.failCount || 0) + 1;
    if (pb.failCount <= 6 && tryNextQuality("This quality failed — trying another")) return;
    var code = video.error ? video.error.code : 0;
    var msg = "This stream could not be played.";
    if (code === 2) msg = "The stream stopped responding. Try another quality or episode.";
    if (code === 3) msg = "The device could not decode this video.";
    if (code === 4) msg = "This video format is not supported by the player.";
    showPlayerError(msg);
  }

  // ----------------------------------------- slide-out drawer & tab pill
  function updateTabIndicator() {
    var ind = document.getElementById("tabIndicator");
    var active = $("#tabbar .tab.active");
    var bar = document.getElementById("tabbar");
    if (!ind || !active || !bar) return;
    var br = bar.getBoundingClientRect();
    var ar = active.getBoundingClientRect();
    if (!ar.width) return;
    var w = Math.min(44, Math.max(26, ar.width * 0.52));
    var x = (ar.left - br.left) + (ar.width - w) / 2;
    ind.style.width = w + "px";
    ind.style.transform = "translate3d(" + x.toFixed(1) + "px, 0, 0)";
  }

  function syncDrawerActive(sec) {
    var norm = sec === "settings" ? "me" : sec;
    $$("#navDrawer .nd-item").forEach(function (b) {
      b.classList.toggle("on", b.getAttribute("data-nav") === norm);
    });
    $$("#v2Rail .v2-rail-btn").forEach(function (b) {
      b.classList.toggle("active", b.getAttribute("data-rail") === norm);
    });
  }

  function openNavDrawer() {
    var bg = document.getElementById("navDrawerBg");
    var dr = document.getElementById("navDrawer");
    var btn = document.getElementById("drawerBtn");
    if (!bg || !dr) return;
    S.drawerOpen = true;
    bg.classList.remove("hidden");
    dr.classList.remove("hidden");
    if (btn) btn.setAttribute("aria-expanded", "true");
    lockBody();
    requestAnimationFrame(function () {
      bg.classList.add("open");
      dr.classList.add("open");
    });
  }

  function closeNavDrawer() {
    var bg = document.getElementById("navDrawerBg");
    var dr = document.getElementById("navDrawer");
    var btn = document.getElementById("drawerBtn");
    if (!bg || !dr) return;
    S.drawerOpen = false;
    bg.classList.remove("open");
    dr.classList.remove("open");
    if (btn) btn.setAttribute("aria-expanded", "false");
    lockBody();
    setTimeout(function () {
      if (!S.drawerOpen) {
        bg.classList.add("hidden");
        dr.classList.add("hidden");
      }
    }, 280);
  }

  function renderPrivateHub(tab) {
    if (!hasAge18()) {
      openPassGate(function () { renderPrivateHub(tab || "video"); });
      return;
    }
    tab = tab || "video";
    clearInterval(S.heroTimer);
    var secMap = {
      video: "adult-video",
      reading: "adult-reading",
      search: "private-search",
      downloads: "private-downloads"
    };
    S.activeSection = secMap[tab] || "adult-video";
    syncDrawerActive("more-content");
    view.innerHTML =
      '<div class="priv-hub-head">' +
      '<div class="priv-tabs">' +
      '<button type="button" class="priv-tab-btn' + (tab === "video" ? " active" : "") + '" data-priv-tab="video">18+ Video</button>' +
      '<button type="button" class="priv-tab-btn' + (tab === "reading" ? " active" : "") + '" data-priv-tab="reading">18+ Reading</button>' +
      '<button type="button" class="priv-tab-btn' + (tab === "search" ? " active" : "") + '" data-priv-tab="search">Private Search</button>' +
      '<button type="button" class="priv-tab-btn' + (tab === "downloads" ? " active" : "") + '" data-priv-tab="downloads">Private Downloads</button>' +
      '</div>' +
      '<button type="button" class="priv-lock-btn" id="privLockExitBtn">Lock &amp; Exit</button>' +
      '</div>' +
      '<div id="privHubBody"></div>';
    $$("[data-priv-tab]", view).forEach(function (b) {
      b.onclick = function () { renderPrivateHub(b.getAttribute("data-priv-tab")); };
    });
    var lockBtn = document.getElementById("privLockExitBtn");
    if (lockBtn) lockBtn.onclick = function () {
      lockVault();
      switchTab("home");
      toast("More Content locked.");
    };
    var body = document.getElementById("privHubBody");
    if (!body) return;
    if (tab === "reading") {
      if (window.READER && window.READER.renderAdult) window.READER.renderAdult(body);
      else body.innerHTML = errorView("18+ Reading unavailable", "The reader module failed to load.");
    } else if (tab === "downloads") {
      DL.showAdult = true;
      var dlPage = document.createElement("div");
      dlPage.id = "viewPrivateDownloads";
      dlPage.className = "dl-page";
      body.appendChild(dlPage);
      renderDownloadsBody(dlPage, { privateOnly: true });
      dlRefresh();
    } else if (tab === "search") {
      body.innerHTML = '<div style="padding:8px 14px">' +
        '<form class="scoped-search-bar adult-theme" id="privSearchForm"><input type="search" id="privSearchInput" class="ss-input" autocomplete="off" spellcheck="false" placeholder="Private Deep Search (standard + 18+ catalogs)..."><button type="submit" class="ss-go">Search</button></form>' +
        '</div><div id="privSearchRes" style="padding:0 16px 24px"></div>';
      var pForm = document.getElementById("privSearchForm");
      var pInp = document.getElementById("privSearchInput");
      var pRes = document.getElementById("privSearchRes");
      if (pForm && pInp && pRes) {
        pForm.onsubmit = function (ev) {
          ev.preventDefault();
          runPrivateSearch(pRes, pInp.value);
        };
        setTimeout(function () { try { pInp.focus(); } catch (e) {} }, 60);
      }
    } else {
      if (window.LIB && window.LIB.renderAdult) window.LIB.renderAdult(body, { embedded: true });
      else body.innerHTML = errorView("18+ Video unavailable", "The library module failed to load.");
    }
    window.scrollTo(0, 0);
    removeBoot();
  }

  async function runPrivateSearch(resHost, q) {
    if (!hasAge18() || !resHost) return;
    q = String(q || "").trim();
    if (!q) { resHost.innerHTML = ""; return; }
    resHost.innerHTML = '<div class="section-head"><h2>Private Deep Search: “' + esc(q) + '”</h2></div>' +
      '<div class="grid">' + Array(7).join('<div class="sk-card"><div class="sk sk-poster"></div><div class="sk sk-line"></div></div>') + "</div>";
    var jobs = [];
    if (window.LIB && window.LIB.searchAll) jobs.push(window.LIB.searchAll(q).catch(function () { return []; }));
    if (window.SC) {
      if (window.SC.epRow) jobs.push(window.SC.epRow({ q: q, order: "most-popular", badge: "18+" }).catch(function () { return []; }));
      if (window.SC.search) {
        jobs.push(window.SC.search(q, "adult", "jav").catch(function () { return []; }));
        jobs.push(window.SC.search(q, "adult", "aws").catch(function () { return []; }));
        jobs.push(window.SC.search(q, "adult", "hentai").catch(function () { return []; }));
      }
    }
    var settled = await Promise.all(jobs);
    if (!hasAge18() || !resHost.isConnected) return;
    var combined = [];
    settled.forEach(function (part) { if (part && part.length) combined = combined.concat(part); });
    if (window.SC && window.SC.dedupeItems) combined = window.SC.dedupeItems(combined);
    var smart = await aiSmartSearch(q, [combined], { partition: "isolated", scope: "", limit: 48 });
    if (!hasAge18() || !resHost.isConnected) return;
    var list = (smart && smart.items) || combined || [];
    resHost.innerHTML = '<div class="section-head"><h2>Private results for “' + esc(q) + '” <em>' + list.length + '</em>' + (smart && smart.ai ? AI_BADGE : "") + '</h2></div>' +
      (list.length ? '<div class="grid">' + (window.LIB && window.LIB.cards ? window.LIB.cards(list, { withMatch: true }) : cards(list, { withMatch: true })) + '</div>' : '<div class="empty"><b>No matches found</b>Try another query.</div>');
  }

  function navigateSection(sec) {
    sec = String(sec || "home").toLowerCase();
    if (sec === "sources") sec = "home";
    closeNavDrawer();
    if (isPrivateSection(sec)) {
      var tab = sec === "adult-reading" ? "reading" : sec === "private-search" ? "search" : sec === "private-downloads" ? "downloads" : "video";
      if (!hasAge18()) {
        openPassGate(function () { renderPrivateHub(tab); });
      } else {
        renderPrivateHub(tab);
      }
      return;
    }
    lockVault();
    if (sec === "downloads") {
      switchTab("downloads");
      return;
    }
    if (sec === "search") {
      openSearch();
      return;
    }
    if (sec === "home" || sec === "movies" || sec === "series" || sec === "torrents" || sec === "more" || sec === "anime" || sec === "reading" || sec === "me" || sec === "settings") {
      switchTab(sec === "settings" ? "me" : sec);
      return;
    }
    if (sec === "spotlight") {
      if (S.playerOpen) closePlayer();
      closeSheet();
      if (S.detailOpen) closeDetail(true);
      if (window.READER) { try { window.READER.close(); } catch (e) {} }
      renderSpotlight();
      return;
    }
    if (sec === "live" || sec === "livetv") {
      S.activeSection = "livetv";
      syncDrawerActive("livetv");
      if (window.LIB && window.LIB.openLive) window.LIB.openLive();
      return;
    }
    if (["webseries", "kdrama", "kids", "cartoons", "tube"].indexOf(sec) >= 0) {
      S.activeSection = sec;
      syncDrawerActive(sec);
      if (window.LIB && window.LIB.openSection) window.LIB.openSection(sec);
      return;
    }
    switchTab("home");
  }

  // ---------------------------------------------------------------- init
  function bindEvents() {
    document.getElementById("brand").onclick = function () { switchTab("home"); };
    document.getElementById("searchBtn").onclick = openSearch;
    document.getElementById("meBtn").onclick = function () { switchTab("me"); };
    $$("#v2Rail [data-rail]").forEach(function (b) {
      b.onclick = function () { navigateSection(b.getAttribute("data-rail")); };
    });
    var omniForm = document.getElementById("omniForm");
    var omniInput = document.getElementById("omniInput");
    var omniClear = document.getElementById("omniClear");
    function handleOmniAction(raw) {
      var v = String(raw || "").trim();
      if (!v) return;
      if (/^magnet:\?/i.test(v) || /\.torrent(?:[?#]|$)/i.test(v)) {
        var tor = /^magnet:\?/i.test(v) ? { magnet: v, title: "Magnet Stream" } : { torrentUrl: v, title: "Torrent File" };
        openSheet(
          '<div class="sheet-title">Torrent Detected</div><div class="sheet-sub">' + esc(v.slice(0, 84)) + '</div>' +
          '<div style="display:flex;gap:10px;margin-top:12px">' +
          '<button type="button" class="btn-primary" id="omniTorPlay" style="flex:1">▶ Stream Instantly</button>' +
          '<button type="button" class="btn-ghost" id="omniTorDl" style="flex:1">↓ Save Offline</button></div>',
          function (rootEl) {
            var p = document.getElementById("omniTorPlay");
            var d = document.getElementById("omniTorDl");
            if (p) p.onclick = function () { closeSheet(); playTorrentItem(tor, {}); };
            if (d) d.onclick = function () { closeSheet(); dlStartTorrent(tor, {}); };
          }
        );
        return;
      }
      if (/^https?:\/\/.*\.(?:m3u8|mp4|mkv|webm|mov|mpd)(?:[?#]|$)/i.test(v)) {
        playDirect(v, "Direct Stream", {});
        return;
      }
      openSearch();
      if (searchInput) {
        searchInput.value = v;
        if (searchClear) searchClear.classList.remove("hidden");
        renderSearch(v);
      }
    }
    if (omniForm && omniInput) {
      omniForm.onsubmit = function (ev) { ev.preventDefault(); handleOmniAction(omniInput.value); };
      omniInput.oninput = function () {
        if (omniClear) omniClear.classList.toggle("hidden", !omniInput.value.trim());
      };
      omniInput.addEventListener("paste", function () {
        setTimeout(function () {
          var v = omniInput.value.trim();
          if (/^magnet:\?/i.test(v) || /^https?:\/\/.*\.(?:torrent|m3u8|mp4|mkv)/i.test(v)) handleOmniAction(v);
        }, 40);
      });
    }
    if (omniClear && omniInput) {
      omniClear.onclick = function () { omniInput.value = ""; omniClear.classList.add("hidden"); omniInput.focus(); };
    }
    var drawerBtn = document.getElementById("drawerBtn");
    if (drawerBtn) drawerBtn.onclick = openNavDrawer;
    var drawerClose = document.getElementById("drawerClose");
    if (drawerClose) drawerClose.onclick = closeNavDrawer;
    var drawerBg = document.getElementById("navDrawerBg");
    if (drawerBg) drawerBg.onclick = closeNavDrawer;
    $$("#navDrawer .nd-item").forEach(function (b) {
      b.onclick = function () { navigateSection(b.getAttribute("data-nav")); };
    });

    var passModal = document.getElementById("vaultPassModal");
    var passForm = document.getElementById("vaultPassForm");
    var passInput = document.getElementById("vaultPassInput");
    var passEye = document.getElementById("vaultPassEye");
    var passCancel = document.getElementById("vaultPassCancel");
    var passX = document.getElementById("vaultPassX");
    var passCard = passModal ? passModal.querySelector(".vault-card") : null;
    if (passEye && passInput) {
      passEye.onclick = function () {
        var show = passInput.type === "password";
        passInput.type = show ? "text" : "password";
        passEye.setAttribute("aria-pressed", show ? "true" : "false");
        var eo = passEye.querySelector(".eye-open"); if (eo) eo.classList.toggle("hidden", show);
        var es = passEye.querySelector(".eye-shut"); if (es) es.classList.toggle("hidden", !show);
      };
    }
    if (passForm) {
      passForm.onsubmit = function (ev) {
        ev.preventDefault();
        var val = String((passInput && passInput.value) || "").trim().toLowerCase();
        if (val !== VAULT_PASSWORD) {
          vaultUnlocked = false;
          var err = document.getElementById("vaultPassErr");
          if (err) err.classList.remove("hidden");
          if (passCard) {
            passCard.classList.remove("shake");
            void passCard.offsetWidth;
            passCard.classList.add("shake");
          }
          if (passInput) { passInput.focus(); passInput.select(); }
          return;
        }
        var nextCb = agePendingCb;
        closePassGate(false);
        openAgeConfirm(nextCb);
      };
    }
    var onPassCancel = function () { closePassGate(true); };
    if (passCancel) passCancel.onclick = onPassCancel;
    if (passX) passX.onclick = onPassCancel;
    if (passModal) passModal.addEventListener("click", function (e) { if (e.target === passModal) onPassCancel(); });

    var ageCancel = document.getElementById("ageGateCancel");
    var ageConfirm = document.getElementById("ageGateConfirm");
    var ageModal = document.getElementById("ageGateModal");
    var onAgeCancel = function () {
      vaultUnlocked = false;
      closeAgeGate(true);
    };
    if (ageCancel) ageCancel.onclick = onAgeCancel;
    var ageX = document.getElementById("ageGateX");
    if (ageX) ageX.onclick = onAgeCancel;
    if (ageModal) ageModal.addEventListener("click", function (e) {
      if (e.target === ageModal) onAgeCancel();
    });
    if (ageConfirm) ageConfirm.onclick = function () {
      var cb = agePendingCb;
      vaultUnlocked = true;
      closeAgeGate(false);
      if (cb) cb();
    };

    var pSimBtn = document.getElementById("pSimilarBtn");
    if (pSimBtn) pSimBtn.onclick = function () {
      if (S.similarOpen) closeSimilarTray();
      else openSimilarTray();
    };
    var pSimClose = document.getElementById("pSimilarClose");
    if (pSimClose) pSimClose.onclick = closeSimilarTray;

    $$("#tabbar .tab").forEach(function (b) {
      b.onclick = function () { switchTab(b.getAttribute("data-tab")); };
    });
    window.addEventListener("resize", updateTabIndicator);

    view.addEventListener("click", onViewClick);
    detail.addEventListener("click", onDetailClick);
    searchPage.addEventListener("click", onSearchClick);
    searchResults.addEventListener("click", onSearchClick);
    searchHint.addEventListener("click", onSearchClick);

    searchInput.addEventListener("input", function () {
      var q = searchInput.value.trim();
      searchClear.classList.toggle("hidden", !q);
      clearTimeout(S.searchTimer);
      S.searchTimer = setTimeout(function () { renderSearch(q); }, 180);
    });
    searchInput.addEventListener("keydown", function (e) {
      if (e.key === "Enter") {
        e.preventDefault();
        clearTimeout(S.searchTimer);
        renderSearch(searchInput.value.trim());
        try { searchInput.blur(); } catch (err) {}
      }
    });
    searchClear.onclick = function () {
      searchInput.value = "";
      searchClear.classList.add("hidden");
      renderSearch("");
      searchInput.focus();
    };

    document.getElementById("sheetBackdrop").onclick = closeSheet;
    var sheetX = document.getElementById("sheetCloseX");
    if (sheetX) sheetX.onclick = closeSheet;
    wireDownloads();
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") {
        if (document.getElementById("dlSettingsBackdrop")) { e.preventDefault(); closeDlSettings(); return; }
        var pm = document.getElementById("vaultPassModal");
        if (pm && !pm.classList.contains("hidden")) { e.preventDefault(); closePassGate(true); return; }
        var am = document.getElementById("ageGateModal");
        if (am && !am.classList.contains("hidden")) { e.preventDefault(); vaultUnlocked = false; closeAgeGate(true); return; }
        if (DL.delTarget) { e.preventDefault(); closeDlConfirm(); return; }
        if (S.sheetOpen) { e.preventDefault(); closeSheet(); }
      }
    });

    pPlay.onclick = togglePlay;
    document.getElementById("pBack").onclick = closePlayer;
    document.getElementById("pMore").onclick = function () {
      if (window.SBPlayit) window.SBPlayit.openDrawer();
      else openOptionsSheet();
    };
    document.getElementById("pRew").onclick = function () { seekBy(-10); showGesture("−10s"); };
    document.getElementById("pFwd").onclick = function () { seekBy(10); showGesture("+10s"); };
    document.getElementById("pQuality").onclick = openQualitySheet;
    var pSourceBtn = document.getElementById("pSource");
    if (pSourceBtn) pSourceBtn.onclick = openSourceSwitcher;
    var pSourceCloseBtn = document.getElementById("pSourceClose");
    if (pSourceCloseBtn) pSourceCloseBtn.onclick = closeSourceSwitcher;
    document.getElementById("pAudio").onclick = openAudioSheet;
    pEps.onclick = openEpisodesSheet;
    document.getElementById("pSpeed").onclick = openSpeedSheet;
    document.getElementById("pRotate").onclick = function () {
      try { if (window.SBAndroid && window.SBAndroid.toggleOrientation) window.SBAndroid.toggleOrientation(); } catch (e) {}
    };
    var pAspectBtn = document.getElementById("pAspect");
    if (pAspectBtn) pAspectBtn.onclick = cycleAspect;
    var pLockBtn = document.getElementById("pLock");
    if (pLockBtn) pLockBtn.onclick = toggleLock;
    var pSubsBtn = document.getElementById("pSubs");
    if (pSubsBtn) pSubsBtn.onclick = openSubsSheet;
    wirePlayerGestures();
    wirePlayerKeys();
    document.getElementById("pRetry").onclick = function () {
      var pb = S.playback;
      hidePlayerError();
      if (!pb) return;
      pb.tried = {};
      pb.failCount = 0;
      if (pb.restart && !pb.quality) pb.restart();
      else loadStream(num(video.currentTime, 0), true);
    };
    document.getElementById("pErrorBack").onclick = closePlayer;
    if (!window.SBPlayit) document.getElementById("pTap").addEventListener("click", onPlayerTap);
    pSeek.addEventListener("input", function () {
      var d = num(video.duration, 0);
      if (d > 0) {
        video.currentTime = (num(pSeek.value, 0) / 1000) * d;
        updateSeekUI();
      }
    });

    video.addEventListener("loadedmetadata", function () {
      var pb = S.playback;
      if (!pb) return;
      try { video.playbackRate = S.speed; } catch (e) {}
      pDur.textContent = fmtTime(video.duration);
      if (pb.pendingSeek > 1 && isFinite(video.duration) && pb.pendingSeek < video.duration - 0.5) {
        try { video.currentTime = pb.pendingSeek; } catch (e) {}
      }
      pb.pendingSeek = 0;
      updateSeekUI();
      if (pb.wantPlay) tryPlay();
    });
    video.addEventListener("canplay", function () {
      showSpinner(false);
      if (S.playback && S.playback.wantPlay) tryPlay();
    });
    video.addEventListener("playing", function () {
      showSpinner(false);
      updatePlayIcon();
      showControls();
    });
    video.addEventListener("pause", function () {
      updatePlayIcon();
      showControls();
    });
    video.addEventListener("waiting", function () {
      if (S.playback) showSpinner(true);
    });
    var lastCwAt = 0;
    video.addEventListener("timeupdate", function () {
      updateSeekUI();
      var now = Date.now();
      if (S.playback && now - lastCwAt > 10000) {
        lastCwAt = now;
        saveContinueWatching(S.playback, video.currentTime, video.duration);
      }
    });
    video.addEventListener("ended", function () {
      updatePlayIcon();
      showControls();
      var pb = S.playback;
      if (pb && pb.isSeries && S.autoplay && !video.loop) {
        toast("Next episode...");
        clearTimeout(S.autoNextTimer);
        S.autoNextTimer = setTimeout(function () {
          if (S.playback === pb && S.playerOpen) nextEpisode();
        }, 1100);
      }
    });
    video.addEventListener("error", onMediaError);

    document.addEventListener("visibilitychange", function () {
      if (document.hidden && video && !video.paused && !(window.SBPlayit && window.SBPlayit.state().bg)) video.pause();
    });
  }

  function switchTab(tab) {
    lockVault();
    if (window.SBAI && window.SBAI.cancelActive) window.SBAI.cancelActive();
    if (!tab) tab = "home";
    if (tab === "sources") tab = "home";
    if (tab === "settings") tab = "me";
    if (["home", "movies", "series", "torrents", "downloads", "more", "anime", "reading", "me"].indexOf(tab) < 0) tab = "home";
    if (S.playerOpen) closePlayer();
    closeSheet();
    closeNavDrawer();
    if (S.searchOpen) closeSearch(true);
    if (S.detailOpen) closeDetail(true);
    if (window.READER) { try { window.READER.close(); } catch (e) {} }
    S.tab = tab;
    S.activeSection = tab;
    syncDrawerActive(tab);
    var barTab = (tab === "anime" || tab === "reading" || tab === "me" || tab === "downloads") ? "more" : tab;
    $$("#tabbar .tab").forEach(function (b) {
      var on = b.getAttribute("data-tab") === barTab;
      b.classList.toggle("active", on);
      if (on) b.setAttribute("aria-current", "page");
      else b.removeAttribute("aria-current");
    });
    requestAnimationFrame(updateTabIndicator);
    window.scrollTo(0, 0);
    if (tab === "home") renderHome();
    else if (tab === "torrents") renderTorrents();
    else if (tab === "downloads") renderDownloadsPage();
    else if (tab === "more") renderMoreHub();
    else if (tab === "me") renderMe();
    else if (tab === "reading") renderReading();
    else renderLibrary(tab);
    if (typeof dlBadge === "function") dlBadge();
  }

  var torState = { q: "", type: "", sort: "seeds", results: [], loading: false };
  function renderTorrents() {
    clearInterval(S.heroTimer);
    S.activeSection = "torrents";
    syncDrawerActive("torrents");
    view.innerHTML =
      '<div class="tor-page">' +
      '<div class="page-head" style="padding:0 0 12px"><h1 class="page-title">Torrents &amp; Magnets</h1>' +
      '<p class="page-sub">Search P2P / Debrid mirrors, stream instantly via libtorrent4j + FFmpegKit, or download offline.</p></div>' +
      '<div class="tor-card">' +
      '<form id="torMagnetForm" class="tor-input-row">' +
      '<input id="torMagnetIn" class="tor-input" type="text" placeholder="Paste magnet:?xt=... or .torrent URL to play or save directly">' +
      '<button type="submit" class="btn-primary">▶ Stream Magnet</button>' +
      '<button type="button" class="btn-ghost" id="torMagnetDlBtn">↓ Save Offline</button>' +
      '</form></div>' +
      '<div class="tor-card">' +
      '<form id="torSearchForm" class="tor-input-row">' +
      '<input id="torSearchIn" class="tor-input" type="search" placeholder="Search torrents across 10 indexers..." value="' + esc(torState.q) + '">' +
      '<button type="submit" class="btn-primary">Search Torrents</button></form>' +
      '<div class="tor-filter-row">' +
      [["", "All"], ["movie", "Movies"], ["series", "Series"], ["anime", "Anime"]].map(function (t) {
        return '<button type="button" class="chip' + (torState.type === t[0] ? " on" : "") + '" data-tor-type="' + t[0] + '">' + t[1] + '</button>';
      }).join("") +
      '<select id="torSortSel" class="wa-select" style="margin-left:auto">' +
      '<option value="seeds"' + (torState.sort === "seeds" ? " selected" : "") + '>Most Seeded</option>' +
      '<option value="quality"' + (torState.sort === "quality" ? " selected" : "") + '>Best Quality</option>' +
      '<option value="size"' + (torState.sort === "size" ? " selected" : "") + '>Largest Size</option>' +
      '</select></div></div>' +
      '<div id="torResults"></div></div>';

    function paintTorResults() {
      var host = document.getElementById("torResults");
      if (!host) return;
      if (torState.loading) {
        host.innerHTML = '<div class="empty">Searching 10 torrent indexers…</div>';
        return;
      }
      if (!torState.results.length) {
        host.innerHTML = torState.q
          ? '<div class="empty"><b>No torrents matched</b>Try another keyword or clear filters.</div>'
          : '<div class="empty"><b>Ready to search</b>Enter a title above or paste any magnet link.</div>';
        return;
      }
      host.innerHTML = torState.results.map(function (t, i) {
        return '<div class="tor-row" tabindex="0">' +
          '<div class="tor-row-main"><div class="tor-row-title">' + esc(t.title || "Torrent") + '</div>' +
          '<div class="tor-row-sub">' +
          (t.quality ? '<span class="stream-pill q">' + esc(t.quality) + '</span>' : '') +
          (t.codec ? '<span class="stream-pill">' + esc(t.codec) + '</span>' : '') +
          (t.seeds > 0 ? '<span class="stream-pill seed">▲ ' + t.seeds + ' seeds</span>' : '') +
          (t.leech > 0 ? '<span class="stream-pill">▼ ' + t.leech + '</span>' : '') +
          (t.sizeHuman ? '<span class="stream-pill">' + esc(t.sizeHuman) + '</span>' : '') +
          (t.source ? '<span class="stream-pill">' + esc(t.source) + '</span>' : '') +
          '</div></div>' +
          '<div class="stream-acts">' +
          '<button type="button" class="stream-btn go" data-tor-play="' + i + '">▶ Stream</button>' +
          '<button type="button" class="stream-btn dl" data-tor-dl="' + i + '">↓ Save</button>' +
          '</div></div>';
      }).join("");
    }

    async function runTorSearch() {
      var q = torState.q.trim();
      if (!q) { torState.results = []; paintTorResults(); return; }
      torState.loading = true;
      paintTorResults();
      try {
        var r = await fetch(withToken("/api/torrent/search?q=" + enc(q) + "&type=" + enc(torState.type) + "&sort=" + enc(torState.sort)), { cache: "no-store" });
        var j = await r.json();
        torState.results = (j && Array.isArray(j.results)) ? j.results : [];
      } catch (e) {
        torState.results = [];
        toast("Torrent search unavailable");
      } finally {
        torState.loading = false;
        if (S.tab === "torrents") paintTorResults();
      }
    }

    var mf = document.getElementById("torMagnetForm");
    if (mf) mf.onsubmit = function (ev) {
      ev.preventDefault();
      var val = (document.getElementById("torMagnetIn") && document.getElementById("torMagnetIn").value.trim()) || "";
      if (!val) return;
      playTorrentItem(/^magnet:/i.test(val) ? { magnet: val, title: "Magnet Stream" } : { torrentUrl: val, title: "Torrent Stream" }, {});
    };
    var mdl = document.getElementById("torMagnetDlBtn");
    if (mdl) mdl.onclick = function () {
      var val = (document.getElementById("torMagnetIn") && document.getElementById("torMagnetIn").value.trim()) || "";
      if (!val) { toast("Paste a magnet or .torrent URL first"); return; }
      dlStartTorrent(/^magnet:/i.test(val) ? { magnet: val, title: "Magnet Download" } : { torrentUrl: val, title: "Torrent Download" }, {});
    };
    var sf = document.getElementById("torSearchForm");
    if (sf) sf.onsubmit = function (ev) {
      ev.preventDefault();
      torState.q = (document.getElementById("torSearchIn") && document.getElementById("torSearchIn").value) || "";
      runTorSearch();
    };
    $$("[data-tor-type]", view).forEach(function (b) {
      b.onclick = function () {
        torState.type = b.getAttribute("data-tor-type") || "";
        $$("[data-tor-type]", view).forEach(function (x) { x.classList.toggle("on", x === b); });
        if (torState.q) runTorSearch();
      };
    });
    var ss = document.getElementById("torSortSel");
    if (ss) ss.onchange = function () { torState.sort = ss.value || "seeds"; if (torState.q) runTorSearch(); };
    var resHost = document.getElementById("torResults");
    if (resHost) resHost.onclick = function (e) {
      var pb = e.target.closest("[data-tor-play]");
      if (pb) {
        var t1 = torState.results[Number(pb.getAttribute("data-tor-play"))];
        if (t1) playTorrentItem(t1, {});
        return;
      }
      var db = e.target.closest("[data-tor-dl]");
      if (db) {
        var t2 = torState.results[Number(db.getAttribute("data-tor-dl"))];
        if (t2) dlStartTorrent(t2, {});
      }
    };
    paintTorResults();
    removeBoot();
  }

  function renderMoreHub() {
    clearInterval(S.heroTimer);
    S.activeSection = "more";
    syncDrawerActive("more");
    view.innerHTML =
      '<div class="page-head">' +
      '<h1 class="page-title">More &amp; Sections</h1>' +
      '<p class="page-sub">Catalogs, reader, downloads, Shield controls and preferences.</p>' +
      '</div>' +
      '<div class="more-hub">' +
      '<div class="more-sec-lbl">Catalogs &amp; Reader</div>' +
      '<div class="more-grid">' +
      '<button type="button" class="more-tile" data-mnav="anime"><b>Anime</b><i>Subbed &amp; dubbed library</i></button>' +
      '<button type="button" class="more-tile" data-mnav="reading"><b>Reading</b><i>Kid-safe manga &amp; books</i></button>' +
      '<button type="button" class="more-tile" data-mnav="spotlight"><b>Spotlight</b><i>Curated blockbuster picks</i></button>' +
      '<button type="button" class="more-tile" data-mnav="webseries"><b>Web Series</b><i>Multi-part originals</i></button>' +
      '<button type="button" class="more-tile" data-mnav="kdrama"><b>K-Drama</b><i>Korean drama &amp; romance</i></button>' +
      '<button type="button" class="more-tile" data-mnav="kids"><b>Kids &amp; Cartoons</b><i>Strictly family safe</i></button>' +
      '<button type="button" class="more-tile" data-mnav="livetv"><b>Live TV</b><i>Streaming channels</i></button>' +
      '<button type="button" class="more-tile" data-mnav="tube"><b>Tube</b><i>Ad-free video channels</i></button>' +
      '</div>' +
      '<div class="more-sec-lbl">App &amp; Tools</div>' +
      '<div class="more-grid">' +
      '<button type="button" class="more-tile" data-mnav="torrents"><b>Torrents</b><i>Search magnets &amp; Debrid</i></button>' +
      '<button type="button" class="more-tile" data-mnav="search"><b>Global Search</b><i>Safe &amp; AI Smart Search</i></button>' +
      '<button type="button" class="more-tile" data-mnav="downloads"><b>Downloads</b><i>Offline videos, books &amp; queue</i></button>' +
      '<button type="button" class="more-tile" data-mnav="me"><b>Settings &amp; Profile</b><i>Zoom, subtitles, Debrid &amp; Shield</i></button>' +
      '<button type="button" class="more-tile" data-mnav="more-content"><b>More Content</b><i>Protected collections</i></button>' +
      '</div>' +
      '</div>';
    $$("#view [data-mnav]").forEach(function (el) {
      el.onclick = function () { navigateSection(el.getAttribute("data-mnav")); };
    });
    removeBoot();
  }

  function renderReading() {
    clearInterval(S.heroTimer);
    S.activeSection = "reading";
    syncDrawerActive("reading");
    view.innerHTML = '<div id="readingHost"></div>';
    if (window.READER) {
      window.READER.render(document.getElementById("readingHost"));
    } else {
      view.innerHTML = errorView("Reading is unavailable", "The reader module failed to load. Restart SuperBox and try again.");
    }
    removeBoot();
  }

  function startPlaybackFromItem(item) {
    if (!item) return;
    fetchDetail(item).then(function (data) {
      startPlayback(data.s, data.item, data.seasons.length ? data.seasons[0].se : 0, data.isSeries ? 1 : 0, {});
    }).catch(function () { toast("Could not open this title"); });
  }

  /* ==========================================================================
     FULL-SCREEN DOWNLOADS PAGE
     ========================================================================== */
  var DL = {
    filter: "all",
    showAdult: false,
    openFolder: null,
    items: [],
    sniff: [],
    config: { maxConnections: 4, slowMode: false, interfaces: [] },
    latest: null,
    busy: {},
    delTarget: null
  };

  function dlFetch(path, body) {
    var init = body == null ? { cache: "no-store" } : {
      method: "POST", cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    };
    return fetch(path, init).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok || j.ok === false) throw new Error(j.error || ("HTTP " + r.status));
        return j;
      });
    });
  }
  function dlNode(tag, cls, text) {
    var d = document.createElement(tag);
    if (cls) d.className = cls;
    if (text != null) d.textContent = text;
    return d;
  }
  function dlDone(it) {
    return !!it && (it.status === "completed" || it.status === "done");
  }
  function dlBytes(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + " B";
    if (n < 1048576) return (n / 1024).toFixed(1) + " KB";
    if (n < 1073741824) return (n / 1048576).toFixed(1) + " MB";
    return (n / 1073741824).toFixed(2) + " GB";
  }
  function fmtSpeed(n) {
    n = Number(n) || 0;
    if (n <= 0) return "0 KB";
    if (n < 1048576) return Math.round(n / 1024) + " KB";
    return (n / 1048576).toFixed(1) + " MB";
  }
  function dlEta(sec) {
    sec = Math.round(Number(sec) || 0);
    if (sec <= 0) return "";
    if (sec < 60) return sec + "s left";
    var m = Math.floor(sec / 60), s = sec % 60;
    return m + "m " + (s < 10 ? "0" : "") + s + "s left";
  }
  function dlDur(sec) {
    sec = Math.round(Number(sec) || 0);
    if (sec <= 0) return "";
    var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
    return h ? (h + "h " + m + "m") : (Math.max(1, m) + " min");
  }
  function dlBadge() {
    var active = DL.items.filter(function (x) {
      if (x.adult && !hasAge18()) return false;
      return x.status === "downloading" || x.status === "queued";
    }).length;
    var b = document.getElementById("dlBadge");
    if (b) { b.textContent = String(active); b.classList.toggle("hidden", active === 0); }
    var topBtn = document.getElementById("dlBtn");
    if (topBtn) topBtn.classList.toggle("active", S.tab === "downloads");
  }
  function openDlConfirm(item) {
    DL.delTarget = item;
    var m = document.getElementById("dlDelModal");
    if (!m) { dlDelete(item); return; }
    var tEl = document.getElementById("dlDelTitle");
    var dEl = document.getElementById("dlDelDesc");
    if (tEl) tEl.textContent = 'Delete "' + String(item.title || "Download").slice(0, 44) + '"?';
    if (dEl) dEl.textContent = "Remove this offline file (" + (item.totalHuman || dlBytes(item.total || item.received)) + ") from your device?";
    m.classList.remove("hidden");
    m.setAttribute("aria-hidden", "false");
  }
  function closeDlConfirm() {
    DL.delTarget = null;
    var m = document.getElementById("dlDelModal");
    if (m) { m.classList.add("hidden"); m.setAttribute("aria-hidden", "true"); }
  }
  function dlPosterNode(item) {
    var box = dlNode("div", "dl-poster-box");
    var src = item.posterUrl || item.localPoster || item.poster || "";
    if (src) {
      var img = document.createElement("img");
      img.src = /^\/offline\//.test(src) ? src : imgUrl(src);
      img.alt = "";
      img.loading = "lazy";
      img.decoding = "async";
      img.onerror = function () { box.textContent = String(item.kind || "MP4").toUpperCase().slice(0, 4); };
      box.appendChild(img);
    } else {
      box.textContent = String(item.kind || "MP4").toUpperCase().slice(0, 4);
    }
    return box;
  }
  function dlSeriesName(it) {
    if (it && it.seriesTitle && String(it.seriesTitle).trim()) return String(it.seriesTitle).trim();
    if (it && Number(it.season) > 0 && Number(it.episode) > 0) {
      var clean = String(it.title || "Series")
        .replace(/\s*[-\u2014\u00B7|]\s*S\d+\s*[.\u00B7]?\s*E\d+.*$/i, "")
        .replace(/\s*S\d+\s*E\d+.*$/i, "")
        .replace(/\s*[-\u2014\u00B7|]\s*Episode\s*\d+.*$/i, "")
        .trim();
      return clean || String(it.title || "Series").trim();
    }
    return "";
  }
  function dlSeriesKey(it) {
    var name = dlSeriesName(it);
    return name ? name.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim() : "";
  }
  function humanDlError(err) {
    var raw = String(err || "");
    if (!raw) return "Download interrupted";
    if (/429|rate|busy|throttle|limit/i.test(raw)) return "Server busy — tap Resume to retry";
    if (/403|expired|forbidden/i.test(raw)) return "Link expired — tap Resume to refresh";
    if (/network|timeout|connect|reset|socket/i.test(raw)) return "Connection interrupted — tap Resume";
    return raw.length > 64 ? raw.slice(0, 62) + "…" : raw;
  }
  function cleanFormatLabel(it, omitKind) {
    var parts = [];
    if (it.quality && it.quality !== "Auto") parts.push(it.quality);
    if (!omitKind && it.kind) {
      parts.push(it.kind === "hls" ? "HLS" : (it.kind === "dash" ? "DASH" : (it.kind === "book" ? String(it.format || "PDF").toUpperCase() : (it.kind === "reading" ? "CHAPTER" : String(it.kind).toUpperCase()))));
    }
    var sz = it.totalHuman || (Number(it.total || it.received || it.size) > 0 ? dlBytes(it.total || it.received || it.size) : "");
    if (sz) parts.push(sz);
    var dTxt = dlDur(it.duration);
    if (dTxt) parts.push(dTxt);
    return parts.join(" · ") || "Ready to play";
  }
  function patchQueueCard(card, item) {
    if (!card || !item) return card;
    card.__dlItem = item;
    var wantCls = "dl-item-card " + (item.status || "");
    if (card.className !== wantCls) card.className = wantCls;

    var pct = Math.round(item.percent || 0);
    var recTxt = item.receivedHuman || dlBytes(item.received);
    var totTxt = (item.totalHuman && Number(item.total) > 0) ? item.totalHuman : "";
    var stTxt = item.status === "downloading" ? ((pct > 0 ? pct + "% · " : "") + fmtSpeed(item.speed) + "/s")
      : item.status === "paused" ? ("Paused · " + pct + "%")
      : item.status === "error" ? humanDlError(item.error)
      : "Waiting in queue";
    var szTxt = item.status !== "queued" ? (totTxt ? (recTxt + " of " + totTxt) : recTxt) : "";
    var eta = item.status === "downloading" ? dlEta(item.eta) : "";
    var qTxt = (item.quality && item.quality !== "Auto") ? item.quality : "";

    var stEl = card.querySelector(".dl-st-txt");
    if (stEl && stEl.textContent !== stTxt) stEl.textContent = stTxt;
    var szEl = card.querySelector(".dl-sz-txt");
    if (szEl) {
      szEl.style.display = szTxt ? "" : "none";
      if (szEl.textContent !== szTxt) szEl.textContent = szTxt;
    }
    var etaEl = card.querySelector(".dl-eta-txt");
    if (etaEl) {
      etaEl.style.display = eta ? "" : "none";
      if (etaEl.textContent !== eta) etaEl.textContent = eta;
    }
    var qEl = card.querySelector(".dl-q-txt");
    if (qEl) {
      qEl.style.display = qTxt ? "" : "none";
      if (qEl.textContent !== qTxt) qEl.textContent = qTxt;
    }
    var fill = card.querySelector(".dl-progress > i");
    if (fill) {
      var w = Math.max(0, Math.min(100, item.percent || 0)) + "%";
      if (fill.style.width !== w) fill.style.width = w;
    }

    var wantMode = (item.status === "downloading" || item.status === "queued") ? "run" : "stop";
    if (card.dataset.dlMode !== wantMode) {
      card.dataset.dlMode = wantMode;
      var acts = card.querySelector(".dl-actions");
      if (acts) {
        acts.innerHTML = "";
        function addBtn(lbl, cls, fn) {
          var b = dlNode("button", "dl-act " + cls, lbl); b.type = "button"; b.onclick = fn; acts.appendChild(b);
        }
        if (wantMode === "run") {
          addBtn("Pause", "", function () { dlAct("pause", card.__dlItem); });
          addBtn("Cancel", "danger", function () { dlAct("cancel", card.__dlItem); });
        } else {
          addBtn("Resume", "go", function () { dlAct("resume", card.__dlItem); });
          addBtn("Delete", "danger", function () { openDlConfirm(card.__dlItem); });
        }
      }
    }
    return card;
  }
  function activeQueueCard(item) {
    var card = dlNode("div", "dl-item-card " + (item.status || ""));
    card.setAttribute("data-dl-id", String(item.id || ""));
    card.appendChild(dlPosterNode(item));
    var meta = dlNode("div", "dl-item-meta");
    var top = dlNode("div", "dl-item-top");
    top.appendChild(dlNode("span", "dl-item-title", item.title || "Download"));
    if (item.season > 0 && item.episode > 0) top.appendChild(dlNode("span", "dl-badge-tag", "S" + item.season + "·E" + item.episode));
    if (item.adult) top.appendChild(dlNode("span", "dl-badge-tag adult", "18+"));
    meta.appendChild(top);

    var metrics = dlNode("div", "dl-item-metrics");
    metrics.appendChild(dlNode("b", "dl-st-txt", ""));
    metrics.appendChild(dlNode("span", "dl-sz-txt", ""));
    metrics.appendChild(dlNode("span", "dl-eta-txt", ""));
    metrics.appendChild(dlNode("span", "dl-q-txt", ""));
    meta.appendChild(metrics);

    var bar = dlNode("div", "dl-progress");
    bar.appendChild(dlNode("i"));
    meta.appendChild(bar);
    card.appendChild(meta);

    var acts = dlNode("div", "dl-actions");
    card.appendChild(acts);
    return patchQueueCard(card, item);
  }
  function completedOfflineCard(item) {
    var card = dlNode("div", "dl-done-card");
    card.appendChild(dlPosterNode(item));
    var body = dlNode("div", "dl-done-body");
    var meta = dlNode("div", "dl-item-meta");
    var top = dlNode("div", "dl-item-top");
    top.appendChild(dlNode("span", "dl-item-title", item.title || "Offline Video"));
    if (item.season > 0 && item.episode > 0) top.appendChild(dlNode("span", "dl-badge-tag", "S" + item.season + "·E" + item.episode));
    if (item.adult) top.appendChild(dlNode("span", "dl-badge-tag adult", "18+"));
    meta.appendChild(top);
    meta.appendChild(dlNode("div", "dl-meta-line", cleanFormatLabel(item, false)));
    body.appendChild(meta);

    var acts = dlNode("div", "dl-done-actions");
    var play = dlNode("button", "dl-act go", "▶ Play");
    play.type = "button"; play.onclick = function () { playOffline(item); };
    var del = dlNode("button", "dl-act danger", "Delete");
    del.type = "button"; del.onclick = function () { openDlConfirm(item); };
    acts.appendChild(play); acts.appendChild(del);
    body.appendChild(acts);
    card.appendChild(body);
    return card;
  }
  function completedFolderCard(folder, host) {
    var card = dlNode("div", "dl-done-card dl-folder-card");
    var lead = folder.items[0] || {};
    card.appendChild(dlPosterNode(lead));
    var body = dlNode("div", "dl-done-body");
    var meta = dlNode("div", "dl-item-meta");
    var top = dlNode("div", "dl-item-top");
    top.appendChild(dlNode("span", "dl-item-title", folder.title));
    if (folder.adult) top.appendChild(dlNode("span", "dl-badge-tag adult", "18+"));
    meta.appendChild(top);
    var epCount = folder.items.length;
    meta.appendChild(dlNode("div", "dl-meta-line", epCount + (epCount === 1 ? " episode" : " episodes") + " · " + dlBytes(folder.totalBytes) + " · Ready"));
    body.appendChild(meta);

    var acts = dlNode("div", "dl-done-actions");
    var openBtn = dlNode("button", "dl-act go", "Open Folder");
    openBtn.type = "button";
    openBtn.onclick = function (e) { e.stopPropagation(); DL.openFolder = folder.key; renderDownloadsBody(host); };
    var playFirst = dlNode("button", "dl-act", "▶ Play E1");
    playFirst.type = "button";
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
    var row = dlNode("div", "dl-item-card");
    row.appendChild(dlPosterNode(item));
    var meta = dlNode("div", "dl-item-meta");
    var top = dlNode("div", "dl-item-top");
    top.appendChild(dlNode("span", "dl-item-title", item.title || "Stream ready"));
    meta.appendChild(top);
    var parts = [item.kind === "hls" ? "HLS Stream" : (item.kind === "dash" ? "DASH Stream" : "Video")];
    if (item.quality && item.quality !== "Auto") parts.push(item.quality);
    if (item.sizeHuman || item.size) parts.push(item.sizeHuman || dlBytes(item.size));
    meta.appendChild(dlNode("div", "dl-meta-line", parts.join(" · ")));
    row.appendChild(meta);
    var acts = dlNode("div", "dl-actions");
    if (item.kind !== "dash") {
      var go = dlNode("button", "dl-act go", "↓ Download");
      go.type = "button"; go.onclick = function () { dlStart(item); };
      acts.appendChild(go);
    }
    var pl = dlNode("button", "dl-act", "Play");
    pl.type = "button"; pl.onclick = function () { playSniff(item); };
    acts.appendChild(pl);
    row.appendChild(acts);
    return row;
  }

  function closeDlSettings() {
    var b = document.getElementById("dlSettingsBackdrop");
    if (b) { try { b.remove(); } catch (e) {} }
  }
  function openDlSettings(host, allowAdult) {
    closeDlSettings();
    var backdrop = dlNode("div", "dl-del-modal dl-settings-backdrop");
    backdrop.id = "dlSettingsBackdrop";
    backdrop.setAttribute("role", "dialog");
    backdrop.setAttribute("aria-modal", "true");
    backdrop.setAttribute("aria-label", "Download Settings");

    var card = dlNode("div", "dl-del-card dl-settings-card");
    var xBtn = dlNode("button", "age-x dl-del-x", "×");
    xBtn.type = "button";
    xBtn.setAttribute("aria-label", "Close settings");
    xBtn.onclick = closeDlSettings;
    card.appendChild(xBtn);
    card.appendChild(dlNode("h3", "", "Download Settings"));

    var list = dlNode("div", "dl-settings-list");

    var qRow = dlNode("div", "dl-set-row");
    qRow.appendChild(dlNode("div", "dl-set-copy", "Queue Control"));
    var qActs = dlNode("div", "dl-set-btns");
    var pAll = dlNode("button", "dl-ctrl-btn", "Pause All"); pAll.type = "button";
    pAll.onclick = function () { dlFetch("/api/dl/pause-all", {}).then(function () { closeDlSettings(); dlRefresh(); }).catch(function (e) { toast(e.message); }); };
    var rAll = dlNode("button", "dl-ctrl-btn go", "Resume All"); rAll.type = "button";
    rAll.onclick = function () { dlFetch("/api/dl/resume-all", {}).then(function () { closeDlSettings(); dlRefresh(); }).catch(function (e) { toast(e.message); }); };
    qActs.appendChild(pAll); qActs.appendChild(rAll);
    qRow.appendChild(qActs);
    list.appendChild(qRow);

    var sRow = dlNode("div", "dl-set-row");
    var sCopy = dlNode("div", "dl-set-copy");
    sCopy.appendChild(dlNode("b", "", "Bandwidth Saver"));
    sCopy.appendChild(dlNode("span", "", "Throttle speed so streaming stays smooth"));
    sRow.appendChild(sCopy);
    var slowBtn = dlNode("button", "dl-ctrl-btn" + (DL.config.slowMode ? " on" : ""), DL.config.slowMode ? "On" : "Off");
    slowBtn.type = "button";
    slowBtn.onclick = function () {
      dlFetch("/api/dl/config", { slowMode: !DL.config.slowMode }).then(function (r) {
        if (r && r.config) DL.config = r.config;
        openDlSettings(host, allowAdult);
        renderDownloadsBody(host);
      }).catch(function () {});
    };
    sRow.appendChild(slowBtn);
    list.appendChild(sRow);

    var cRow = dlNode("div", "dl-set-row");
    var cCopy = dlNode("div", "dl-set-copy");
    cCopy.appendChild(dlNode("b", "", "Concurrent Streams"));
    cCopy.appendChild(dlNode("span", "", "Parallel connections per file"));
    cRow.appendChild(cCopy);
    var connSel = document.createElement("select");
    connSel.className = "dl-conn-sel";
    connSel.setAttribute("aria-label", "Max connections");
    [4, 6, 8, 10, 12].forEach(function (n) {
      var o = document.createElement("option");
      o.value = String(n);
      o.textContent = n + " streams";
      if (Number(DL.config.maxConnections) === n) o.selected = true;
      connSel.appendChild(o);
    });
    connSel.onchange = function () {
      dlFetch("/api/dl/config", { maxConnections: Number(connSel.value) || 4 }).then(function (r) {
        if (r && r.config) DL.config = r.config;
        renderDownloadsBody(host);
      }).catch(function () {});
    };
    cRow.appendChild(connSel);
    list.appendChild(cRow);

    if (window.SBPick && window.SBPick.getSavedQuality) {
      var pref = window.SBPick.getSavedQuality();
      var pqRow = dlNode("div", "dl-set-row");
      var pqCopy = dlNode("div", "dl-set-copy");
      pqCopy.appendChild(dlNode("b", "", "Preferred Quality"));
      pqCopy.appendChild(dlNode("span", "", pref.remember && pref.quality ? ("Remembered: " + window.SBPick.friendlyQualityLabel(pref.quality)) : "Ask before each download"));
      pqRow.appendChild(pqCopy);
      var resetQ = dlNode("button", "dl-ctrl-btn", "Reset Prompt");
      resetQ.type = "button";
      resetQ.onclick = function () {
        window.SBPick.resetQualityPref();
        toast("Quality picker will ask on next download");
        openDlSettings(host, allowAdult);
      };
      pqRow.appendChild(resetQ);
      list.appendChild(pqRow);
    }

    card.appendChild(list);
    var ifaces = (DL.config && DL.config.interfaces && DL.config.interfaces.length) ? DL.config.interfaces.join(", ") : "Default route";
    card.appendChild(dlNode("div", "dl-set-foot", "Network path: " + ifaces));

    backdrop.appendChild(card);
    backdrop.onclick = function (e) { if (e.target === backdrop) closeDlSettings(); };
    document.body.appendChild(backdrop);
  }

  function renderDownloadsBody(host, opts) {
    if (!host) return;
    if (opts && opts.privateOnly != null) host.dataset.priv = opts.privateOnly ? "1" : "";
    var privateOnly = host.dataset.priv === "1" && hasAge18();
    var visible = DL.items.filter(function (x) { return privateOnly ? !!x.adult : !x.adult; });
    var visibleSniff = DL.sniff.filter(function (x) { return privateOnly ? !!x.adult : !x.adult; });

    var activeItems = visible.filter(function (x) { return !dlDone(x); });
    var doneItems = visible.filter(dlDone);
    var totalStorage = visible.reduce(function (s, x) { return s + (Number(x.received) || Number(x.total) || 0); }, 0);
    var aggSpeed = visible.reduce(function (s, x) { return s + (x.status === "downloading" ? (Number(x.speed) || 0) : 0); }, 0);
    var runningCount = visible.filter(function (x) { return x.status === "downloading" || x.status === "queued"; }).length;

    if (DL.filter === "sniff" && !visibleSniff.length) DL.filter = "all";
    var grouped = groupDoneLibrary(doneItems);
    var openedFolderObj = null;
    if (DL.openFolder) {
      openedFolderObj = grouped.folders.filter(function (f) { return f.key === DL.openFolder; })[0] || null;
      if (!openedFolderObj) DL.openFolder = null;
    }

    var summaryParts = [
      dlBytes(totalStorage) + " used",
      doneItems.length + " offline"
    ];
    if (runningCount > 0) summaryParts.push(runningCount + " active · " + fmtSpeed(aggSpeed) + "/s");
    var summaryText = summaryParts.join(" · ");

    var structSig = [
      privateOnly ? 1 : 0,
      DL.filter,
      DL.openFolder || "",
      activeItems.map(function (x) { return String(x.id || ""); }).join(","),
      grouped.folders.map(function (f) { return f.key + ":" + f.items.length + ":" + f.totalBytes; }).join(","),
      grouped.movies.map(function (m) { return String(m.id || ""); }).join(","),
      visibleSniff.map(function (s) { return String(s.url || s.title || ""); }).join(",")
    ].join("|");

    if (host.dataset.dlSig === structSig && !openedFolderObj && host.querySelector(".dl-bar-top")) {
      var subLine = host.querySelector(".dl-sub-line");
      if (subLine && subLine.textContent !== summaryText) subLine.textContent = summaryText;
      var qOk = !activeItems.length;
      if (activeItems.length) {
        var existingCards = host.querySelectorAll(".dl-queue-list > .dl-item-card[data-dl-id]");
        if (existingCards.length === activeItems.length) {
          qOk = true;
          for (var qi = 0; qi < activeItems.length; qi++) {
            if (existingCards[qi].getAttribute("data-dl-id") !== String(activeItems[qi].id || "")) { qOk = false; break; }
            patchQueueCard(existingCards[qi], activeItems[qi]);
          }
        }
      }
      if (qOk) return;
    }

    host.dataset.dlSig = structSig;
    host.innerHTML = "";
    var headBar = dlNode("section", "dl-bar-top");
    var titleRow = dlNode("div", "dl-headbar");
    var titleWrap = dlNode("div", "dl-title-wrap");
    titleWrap.appendChild(dlNode("h1", "", "Downloads"));
    titleWrap.appendChild(dlNode("p", "dl-sub-line", summaryText));
    titleRow.appendChild(titleWrap);

    var topActs = dlNode("div", "dl-top-actions");
    var gearBtn = dlNode("button", "dl-gear-btn");
    gearBtn.type = "button";
    gearBtn.setAttribute("aria-label", "Download Settings");
    gearBtn.title = "Download Settings";
    gearBtn.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.79 1 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg><span>Settings</span>';
    gearBtn.onclick = function () { openDlSettings(host, allowAdult); };
    topActs.appendChild(gearBtn);
    titleRow.appendChild(topActs);
    headBar.appendChild(titleRow);

    var fRow = dlNode("div", "dl-filter-row");
    var filters = dlNode("div", "dl-filter-pills");
    var tabsList = [
      ["all", "All"],
      ["active", "Downloading" + (activeItems.length ? " (" + activeItems.length + ")" : "")],
      ["completed", "Offline" + (doneItems.length ? " (" + doneItems.length + ")" : "")]
    ];
    if (visibleSniff.length > 0) tabsList.push(["sniff", "Detected (" + visibleSniff.length + ")"]);
    tabsList.forEach(function (pair) {
      var tb = dlNode("button", "dl-tab" + (DL.filter === pair[0] ? " active" : ""), pair[1]);
      tb.type = "button";
      tb.onclick = function () {
        DL.filter = pair[0];
        if (pair[0] !== "all" && pair[0] !== "completed") DL.openFolder = null;
        renderDownloadsBody(host);
      };
      filters.appendChild(tb);
    });
    fRow.appendChild(filters);
    if (visibleSniff.length > 0 && (DL.filter === "all" || DL.filter === "sniff")) {
      var clr = dlNode("button", "dl-ctrl-btn", "Clear Detected");
      clr.type = "button";
      clr.onclick = function () { dlFetch("/api/sniff/clear", {}).then(dlRefresh).catch(function () {}); };
      fRow.appendChild(clr);
    }
    headBar.appendChild(fRow);
    host.appendChild(headBar);

    if (openedFolderObj && (DL.filter === "all" || DL.filter === "completed")) {
      var fSec = dlNode("section", "dl-folder-view");
      var fHead = dlNode("div", "dl-folder-head");
      var backBtn = dlNode("button", "dl-ctrl-btn", "← All Offline");
      backBtn.type = "button";
      backBtn.onclick = function () { DL.openFolder = null; renderDownloadsBody(host); };
      fHead.appendChild(backBtn);
      var fTitle = dlNode("div", "dl-folder-title");
      fTitle.appendChild(dlNode("h2", "", openedFolderObj.title));
      fTitle.appendChild(dlNode("span", "dl-sub-line", openedFolderObj.items.length + (openedFolderObj.items.length === 1 ? " episode" : " episodes") + " · " + dlBytes(openedFolderObj.totalBytes)));
      fHead.appendChild(fTitle);
      if (openedFolderObj.items[0]) {
        var playTop = dlNode("button", "dl-act go", "▶ Play E1");
        playTop.type = "button";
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
        fSec.appendChild(dlNode("h3", "dl-season-lbl", "Season " + sn));
        var sList = dlNode("div", "dl-ep-folder-list");
        bySeason[sn].forEach(function (ep) {
          var row = dlNode("div", "dl-ep-folder-row");
          row.appendChild(dlNode("span", "dl-ep-num", "E" + (ep.episode || 1)));
          var copy = dlNode("div", "dl-item-meta");
          copy.appendChild(dlNode("div", "dl-item-title", ep.title || ("Episode " + (ep.episode || 1))));
          copy.appendChild(dlNode("div", "dl-meta-line", cleanFormatLabel(ep, true)));
          var acts = dlNode("div", "dl-actions");
          var pBtn = dlNode("button", "dl-act go", "▶ Play"); pBtn.type = "button"; pBtn.onclick = function () { playOffline(ep); };
          var dBtn = dlNode("button", "dl-act danger", "Delete"); dBtn.type = "button"; dBtn.onclick = function () { openDlConfirm(ep); };
          acts.appendChild(pBtn); acts.appendChild(dBtn);
          row.appendChild(copy); row.appendChild(acts);
          sList.appendChild(row);
        });
        fSec.appendChild(sList);
      });
      host.appendChild(fSec);
      return;
    }

    var showEmptyAll = !activeItems.length && !doneItems.length && !visibleSniff.length && DL.filter === "all";
    if (showEmptyAll) {
      host.appendChild(dlNode("div", "dl-empty", "No downloads yet. Save any movie or episode to watch offline."));
      return;
    }

    if (DL.filter === "active" || (DL.filter === "all" && activeItems.length > 0)) {
      var secQ = dlNode("section");
      var hQ = dlNode("h2", "dl-sec-title"); hQ.appendChild(document.createTextNode("Downloading ")); hQ.appendChild(dlNode("em", "", String(activeItems.length)));
      secQ.appendChild(hQ);
      if (!activeItems.length) {
        secQ.appendChild(dlNode("div", "dl-empty", "No active or paused downloads right now."));
      } else {
        var ql = dlNode("div", "dl-queue-list");
        activeItems.forEach(function (it) { ql.appendChild(activeQueueCard(it)); });
        secQ.appendChild(ql);
      }
      host.appendChild(secQ);
    }

    if (DL.filter === "completed" || (DL.filter === "all" && doneItems.length > 0)) {
      var secD = dlNode("section");
      var hD = dlNode("h2", "dl-sec-title"); hD.appendChild(document.createTextNode("Offline Library ")); hD.appendChild(dlNode("em", "", String(doneItems.length)));
      secD.appendChild(hD);
      if (!doneItems.length) {
        secD.appendChild(dlNode("div", "dl-empty", "Saved movies and episodes will appear here."));
      } else {
        var dg = dlNode("div", "dl-done-grid");
        grouped.folders.forEach(function (f) { dg.appendChild(completedFolderCard(f, host)); });
        grouped.movies.forEach(function (it) { dg.appendChild(completedOfflineCard(it)); });
        secD.appendChild(dg);
      }
      host.appendChild(secD);
    }

    if (visibleSniff.length > 0 && (DL.filter === "all" || DL.filter === "sniff")) {
      var secS = dlNode("section");
      var hS = dlNode("h2", "dl-sec-title"); hS.appendChild(document.createTextNode("Ready to Save ")); hS.appendChild(dlNode("em", "", String(visibleSniff.length)));
      secS.appendChild(hS);
      var sl = dlNode("div", "dl-queue-list");
      visibleSniff.forEach(function (it) { sl.appendChild(sniffRow(it)); });
      secS.appendChild(sl);
      host.appendChild(secS);
    }
  }

  function renderDownloadsPage() {
    lockVault();
    clearInterval(S.heroTimer);
    S.activeSection = "downloads";
    syncDrawerActive("downloads");
    view.innerHTML = '<div id="viewDownloads" class="dl-page"></div>';
    renderDownloadsBody(document.getElementById("viewDownloads"), { privateOnly: false });
    dlRefresh();
    removeBoot();
  }

  function renderDl() {
    dlBadge();
    var host = document.getElementById("viewDownloads");
    if (host && S.tab === "downloads") renderDownloadsBody(host, { privateOnly: false });
    var privHost = document.getElementById("viewPrivateDownloads");
    if (privHost && S.activeSection === "private-downloads" && hasAge18()) renderDownloadsBody(privHost, { privateOnly: true });
  }
  function dlRefresh() {
    return Promise.all([
      dlFetch("/api/dl").catch(function () { return { items: [] }; }),
      dlFetch("/api/sniff").catch(function () { return { items: [] }; })
    ]).then(function (r) {
      DL.items = r[0].items || [];
      if (r[0].config) DL.config = r[0].config;
      DL.sniff = r[1].items || [];
      renderDl();
    });
  }
  function dlAct(kind, item) {
    if (DL.busy[item.id]) return;
    DL.busy[item.id] = true;
    dlFetch("/api/dl/" + kind, { id: item.id })
      .catch(function (e) { toast(String((e && e.message) || e)); })
      .then(function () { DL.busy[item.id] = false; dlRefresh(); });
  }
  function dlDelete(item) {
    dlFetch("/api/dl/delete", { id: item.id }).catch(function () {}).then(dlRefresh);
  }
  function enqueueDlDirect(item) {
    var name = item.title && item.title !== "Detected stream" ? item.title : "SuperBox download";
    return dlFetch("/api/dl/start", {
      url: item.url,
      title: name,
      kind: item.kind || "",
      poster: item.poster || "",
      quality: item.quality || "Auto",
      qualities: item.qualities || [],
      season: item.season,
      episode: item.episode,
      seriesTitle: item.seriesTitle || undefined,
      meta: item.meta || undefined,
      adult: !!item.adult || isPrivateSection(S.activeSection),
      ref: item.ref || "",
      headers: item.headers || undefined,
      page: item.page || "",
      size: item.size || 0
    }).then(function () {
      toast("Added to Downloads · " + name);
      dlRefresh();
    }).catch(function (e) { toast("Download failed: " + String((e && e.message) || e)); });
  }
  function dlStart(item, opts) {
    opts = opts || {};
    if (opts.skipPicker || !window.SBPick || typeof window.SBPick.openQualityPicker !== "function") {
      return enqueueDlDirect(item);
    }
    return window.SBPick.openQualityPicker({
      title: item.title || "SuperBox download",
      poster: item.poster || "",
      url: item.url || "",
      ref: item.ref || "",
      headers: item.headers || undefined,
      kind: item.kind || "",
      audio: item.audio || "",
      variants: item.variants || [],
      forcePrompt: !!opts.forcePrompt,
      onConfirm: function (picked) {
        if (!picked || !picked.url) return;
        enqueueDlDirect(Object.assign({}, item, {
          url: picked.url,
          kind: picked.kind || item.kind || "",
          quality: picked.shortLabel || picked.label || item.quality || "Auto",
          size: picked.size || item.size || 0
        }));
      }
    });
  }
  async function resolveAndDownload(opts) {
    opts = opts || {};
    var it = opts.item || {};
    var label = opts.title || it.t || it.title || "SuperBox";
    if (!opts.silent) toast("Resolving downloadable stream for " + label + "…");
    try {
      var res = await dlFetch("/api/dl/resolve", {
        item: it,
        season: opts.season,
        episode: opts.episode,
        preferredQuality: opts.preferredQuality || "",
        pageUrl: opts.pageUrl || it.page || it.u || "",
        streamUrl: opts.streamUrl || "",
        title: opts.seriesTitle || label,
        poster: opts.poster || it.poster || ""
      });
      if (!res || !res.ok || !res.url) {
        if (!opts.silent) toast("No downloadable source found for " + label);
        return false;
      }
      var se = opts.season != null ? Number(opts.season) : undefined;
      var ep = opts.episode != null ? Number(opts.episode) : undefined;
      var isSeries = (se && se > 0) || (ep && ep > 0);
      var payload = {
        url: res.masterUrl || res.url,
        title: label,
        poster: opts.poster || res.poster || it.poster || "",
        quality: res.quality || opts.preferredQuality || "Auto",
        kind: res.kind || (/\.m3u8(?:[?#]|$)/i.test(res.url) ? "hls" : "mp4"),
        variants: Array.isArray(res.variants) ? res.variants : [],
        qualities: Array.isArray(res.variants) ? res.variants.map(function (v) { return v.label; }) : [],
        season: isSeries ? se : undefined,
        episode: isSeries ? ep : undefined,
        seriesTitle: isSeries ? (opts.seriesTitle || it.t || it.title || label) : undefined,
        meta: {
          tmdb: it.tmdb,
          mt: it.mt,
          alId: it.alId || it.al,
          anilist: !!it.anilist,
          subjectId: it.subjectId,
          detailPath: it.detailPath,
          se: se || 0,
          ep: ep || 0,
          page: opts.pageUrl || it.page || it.u || "",
          title: label
        },
        ref: res.ref || "",
        headers: res.headers || undefined,
        size: Number(res.size || 0) || 0,
        adult: !!opts.adult || !!it.adult || !!(window.SBAI && window.SBAI.isAdult && window.SBAI.isAdult(it)) || isPrivateSection(S.activeSection)
      };
      if (opts.skipPicker) await enqueueDlDirect(payload);
      else await dlStart(payload, opts);
      return true;
    } catch (e) {
      if (!opts.silent) toast("No downloadable source found for " + label);
      return false;
    }
  }
  async function dlSubjectStream(s, item, se, ep, opts) {
    if (!s || !s.subjectId) return;
    opts = opts || {};
    var seasons = seasonsOf(s);
    var isSeries = ep > 0 || isSeriesSubject(s, seasons);
    var baseTitle = s.title || (item && item.t) || "SuperBox";
    var label = baseTitle + (isSeries ? " · S" + se + "E" + ep : "");
    if (!opts.silent) toast("Fetching stream for " + label + "…");
    try {
      var j = await api("play?subjectId=" + enc(s.subjectId) +
        "&detailPath=" + enc(s.detailPath || "") +
        "&se=" + (isSeries ? se : 0) + "&ep=" + (isSeries ? ep : 0));
      var qs = (j && j.sb && Array.isArray(j.sb.qualities) && j.sb.qualities.length)
        ? qualityList({ streams: j.sb.qualities })
        : qualityList((j && j.data) || j || {});
      var audioName = (j && j.sb && j.sb.audio && j.sb.audio[0] && (j.sb.audio[0].lanName || j.sb.audio[0].lanCode)) || "";
      var wantH = opts.pickHeight || qualityWant();
      var q = chooseQuality(qs, wantH) || qs[0];
      if (!q || !q.url) {
        return resolveAndDownload({
          item: Object.assign({}, item || {}, { subjectId: s.subjectId, detailPath: s.detailPath || "", t: baseTitle, mt: isSeries ? "tv" : "movie" }),
          season: isSeries ? se : 0,
          episode: isSeries ? ep : 0,
          seriesTitle: isSeries ? baseTitle : "",
          title: label,
          poster: mediaUrl(s.cover) || (item && item.poster) || "",
          preferredQuality: opts.pickHeight ? (opts.pickHeight + "p") : "",
          skipPicker: !!opts.skipPicker,
          silent: !!opts.silent
        });
      }
      var payload = {
        url: q.url,
        title: label,
        poster: mediaUrl(s.cover) || (item && item.poster) || "",
        quality: qualityLabel(q),
        kind: streamFormat(q),
        variants: qs.map(function (vx) {
          return Object.assign({}, vx, { format: streamFormat(vx).toUpperCase(), audio: audioName });
        }),
        qualities: qs.map(function (vx) { return qualityLabel(vx); }),
        audio: audioName,
        season: isSeries ? se : undefined,
        episode: isSeries ? ep : undefined,
        seriesTitle: isSeries ? baseTitle : undefined,
        meta: { subjectId: s.subjectId, detailPath: s.detailPath || "", se: isSeries ? se : 0, ep: isSeries ? ep : 0, title: label },
        ref: detailUrl(s.detailPath),
        size: Number(q.size || 0) || 0
      };
      if (opts.skipPicker) await enqueueDlDirect(payload);
      else await dlStart(payload, opts);
    } catch (e) {
      if (!opts.silent) toast("Could not resolve download stream");
    }
  }
  async function queueBatchMob(jobs, chosenHeight, labelTitle) {
    if (!jobs || !jobs.length) return;
    toast("Queueing " + jobs.length + " episode" + (jobs.length === 1 ? "" : "s") + " (" + chosenHeight + "p)…");
    var okCount = 0;
    for (var i = 0; i < jobs.length; i++) {
      try {
        var r = await jobs[i](chosenHeight);
        if (r !== false) okCount++;
      } catch (e) {}
      if (i + 1 < jobs.length) await new Promise(function (r) { setTimeout(r, 260); });
    }
    if (okCount > 0) toast(labelTitle + " · " + okCount + " queued in Downloads");
    else toast("No downloadable source found for " + labelTitle);
    dlRefresh();
  }
  function dlBatchSubject(data, activeSeason) {
    if (!data || !data.s || !window.SBPick) return;
    var s = data.s;
    var baseTitle = s.title || (data.item && data.item.t) || "SuperBox";
    var po = mediaUrl(s.cover) || (data.item && data.item.poster) || "";
    var subjectId = s.subjectId || (data.item && data.item.id) || "";
    var detailPath = s.detailPath || (data.item && data.item.dp) || "";
    var mappedSeasons = (data.seasons || []).map(function (sn) {
      var eps = [];
      for (var i = 1; i <= (sn.maxEp || 0); i++) {
        eps.push({ season: sn.se, episode: i, title: "Episode " + i });
      }
      return { season: sn.se, maxEp: sn.maxEp || 0, episodes: eps };
    });
    var activeHint = null;
    if (S.playback && String(S.playback.id || "") === String(subjectId)) {
      activeHint = { season: Number(S.playback.se) || 1, episode: Number(S.playback.ep) || 1, title: "Episode " + (Number(S.playback.ep) || 1) };
    } else if (S.lastPlayed && String(S.lastPlayed.id || "") === String(subjectId)) {
      activeHint = { season: Number(S.lastPlayed.se) || 1, episode: Number(S.lastPlayed.ep) || 1, title: "Episode " + (Number(S.lastPlayed.ep) || 1) };
    }
    var initSe = (activeSeason !== "" && activeSeason != null && isFinite(Number(activeSeason)))
      ? Number(activeSeason)
      : ((mappedSeasons[0] && mappedSeasons[0].season != null) ? mappedSeasons[0].season : 1);
    var totalEps = mappedSeasons.reduce(function (a, x) { return a + (x.maxEp || 0); }, 0) || Number(data.totalEpisodes || s.totalEpisodes) || 0;

    async function fetchMbSeason(se) {
      var cacheKey = "mb:" + subjectId + ":s" + se;
      var cached = S.epCache && S.epCache.get(cacheKey);
      if (cached && cached.length) return cached;
      if (!subjectId && !detailPath) return [];
      try {
        var j = await api("episodes?subjectId=" + enc(subjectId) + "&detailPath=" + enc(detailPath) + "&se=" + enc(se) + (baseTitle ? "&title=" + enc(baseTitle) : ""));
        var seasons = (j && Array.isArray(j.seasons)) ? j.seasons : [];
        var hit = seasons.filter(function (x) { return Number(x.se) === Number(se); })[0] || seasons[0];
        var max = hit ? Math.min(2000, Math.max(0, Number(hit.maxEp) || (Array.isArray(hit.episodes) ? hit.episodes.length : 0))) : 0;
        var out = [];
        for (var i = 1; i <= max; i++) out.push({ season: se, episode: i, title: "Episode " + i });
        if (out.length && S.epCache) S.epCache.set(cacheKey, out);
        return out;
      } catch (e) { return []; }
    }

    window.SBPick.openBatchEpisodePicker({
      seriesTitle: baseTitle,
      poster: po,
      seasons: mappedSeasons,
      initialSeason: initSe,
      totalEpisodes: totalEps,
      activeEpisode: activeHint,
      playable: true,
      chunkSize: 100,
      existingDownloads: DL.items || [],
      fetchSeason: fetchMbSeason,
      resolveEpisodes: fetchMbSeason,
      onQueueEpisodes: function (selectedList, chosenHeight) {
        var jobs = selectedList.map(function (ep) {
          return function (qh) {
            return dlSubjectStream(s, data.item, ep.season, ep.episode, {
              skipPicker: true, silent: true, pickHeight: qh
            });
          };
        });
        queueBatchMob(jobs, chosenHeight, baseTitle);
      }
    });
  }
  function playSniff(item) {
    playDirect(item.url, item.title || "Detected stream", {
      format: item.kind === "hls" ? "hls" : (item.kind === "dash" ? "dash" : "mp4"),
      ref: item.ref || ""
    });
  }
  function playOffline(item) {
    if (!item || !item.playUrl) return;
    if (item.kind === "reading") {
      if (window.READER && window.READER.openOfflinePages) window.READER.openOfflinePages(item.playUrl, item);
      else toast("Open Reading Room to view saved chapters");
      return;
    }
    if (item.kind === "book") {
      if (window.READER && window.READER.openOfflineBook) window.READER.openOfflineBook(item);
      else toast("Open Reading Room to read saved books");
      return;
    }
    playDirect(item.playUrl, item.title || "Offline", {
      format: item.kind === "hls" ? "hls" : "mp4",
      local: true,
      offline: true,
      season: item.season,
      episode: item.episode,
      seriesTitle: item.seriesTitle,
      poster: item.posterUrl || item.localPoster || item.poster || ""
    });
  }
  function showSniffPill(item) {
    if (item) DL.latest = item;
    var p = document.getElementById("sniffPill");
    if (p) p.classList.add("hidden");
  }
  function sniffStream(url, title) {
    if (!url || !/^https?:/i.test(url)) return;
    if (/\/offline\//.test(url) || /^https?:\/\/(?:127\.|localhost)/i.test(url)) return;
    if (!title || /^detected\s+stream$/i.test(String(title).trim())) return;
    var kind = /\.m3u8(?:[?#]|$)/i.test(url) ? "hls" : (/\.mpd(?:[?#]|$)/i.test(url) ? "dash" : "mp4");
    fetch("/api/sniff/add", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: url, title: title, kind: kind })
    }).catch(function () {});
    if (S.tab === "downloads") dlRefresh();
  }
  function wireDownloads() {
    var btn = document.getElementById("dlBtn");
    if (btn) btn.onclick = function () { switchTab(S.tab === "downloads" ? "home" : "downloads"); };
    var delKeep = document.getElementById("dlDelKeep");
    var delX = document.getElementById("dlDelX");
    var delOk = document.getElementById("dlDelConfirm");
    var delModal = document.getElementById("dlDelModal");
    if (delKeep) delKeep.onclick = closeDlConfirm;
    if (delX) delX.onclick = closeDlConfirm;
    if (delModal) delModal.addEventListener("click", function (e) { if (e.target === delModal) closeDlConfirm(); });
    if (delOk) delOk.onclick = function () {
      var target = DL.delTarget;
      closeDlConfirm();
      if (target) dlDelete(target);
    };
    var sd = document.getElementById("sniffDownload");
    if (sd) sd.onclick = function () {
      if (DL.latest) {
        dlStart(DL.latest);
        var p = document.getElementById("sniffPill");
        if (p) p.classList.add("hidden");
      }
    };
    var sx = document.getElementById("sniffDismiss");
    if (sx) sx.onclick = function () {
      var p = document.getElementById("sniffPill");
      if (p) p.classList.add("hidden");
    };
    var pd = document.getElementById("pDownload");
    if (pd) pd.onclick = function () {
      var cur = S.lastStream;
      if (!cur || !cur.url) { toast("Start playback first, then download it."); return; }
      dlStart({
        url: cur.url,
        title: cur.title || "SuperBox",
        poster: cur.poster || "",
        quality: cur.quality || "Auto",
        variants: cur.variants || [],
        audio: cur.audio || "",
        seriesTitle: cur.seriesTitle || undefined,
        meta: cur.meta || undefined,
        season: cur.season,
        episode: cur.episode,
        adult: !!cur.adult,
        ref: cur.ref || "",
        kind: /\.m3u8(?:[?#]|$)/i.test(cur.url) ? "hls" : ""
      }, { forcePrompt: true });
    };
    dlRefresh();
    setInterval(function () {
      var busy = DL.items.some(function (x) { return x.status === "downloading" || x.status === "queued"; });
      if (S.tab === "downloads" || S.activeSection === "private-downloads" || busy) dlRefresh();
    }, 1500);
  }
  window.SB_DL = {
    open: function () { switchTab("downloads"); },
    refresh: dlRefresh,
    sniff: sniffStream,
    start: dlStart,
    enqueueDirect: enqueueDlDirect,
    resolveAndDownload: resolveAndDownload,
    dlSubjectStream: dlSubjectStream,
    queueBatch: queueBatchMob,
    items: function () { return DL.items || []; }
  };

  window.sbBack = function () {
    if (window.SBPlayit && window.SBPlayit.handleBack && window.SBPlayit.handleBack()) return true;
    if (document.getElementById("dlSettingsBackdrop")) { closeDlSettings(); return true; }
    if (document.getElementById("dlPickerBackdrop") && window.SBPick) { window.SBPick.closeModal(); return true; }
    var passModal = document.getElementById("vaultPassModal");
    if (passModal && !passModal.classList.contains("hidden")) { closePassGate(true); return true; }
    var ageModal = document.getElementById("ageGateModal");
    if (ageModal && !ageModal.classList.contains("hidden")) { vaultUnlocked = false; closeAgeGate(true); return true; }
    if (DL.delTarget) { closeDlConfirm(); return true; }
    if (S.drawerOpen) { closeNavDrawer(); return true; }
    if (S.similarOpen) { closeSimilarTray(); return true; }
    if (window.READER && window.READER.back()) return true;
    if (window.LIB && window.LIB.back && window.LIB.back()) return true;
    if (S.sheetOpen) { closeSheet(); return true; }
    if (S.playerOpen) { closePlayer(); return true; }
    if (S.searchOpen) { closeSearch(); return true; }
    if (S.detailOpen) { closeDetail(); return true; }
    if (S.activeSection !== "home" || S.tab !== "home") { switchTab("home"); return true; }
    return false;
  };
  window.sbPause = function () {
    try { if (video && !video.paused) video.pause(); } catch (e) {}
  };

  function init() {
    applyTheme();
    if (window.SBLiquidGlass && typeof window.SBLiquidGlass.init === "function") {
      window.SBLiquidGlass.init({ background: "vivid" });
    }
    applyInterfaceZoom(getZoomPct());
    applySubtitleStyle(getSubStyle());
    S.quality = num(prefGet("sb.quality"), 0);
    S.autoplay = prefGet("sb.autoplay") !== "0";
    S.speed = num(prefGet("sb.speed"), 1);
    bindEvents();
    startVpnGate();
    requestAnimationFrame(updateTabIndicator);
    renderHome();
    loadHome().then(function () {
      refreshLiquidGlass();
      removeBoot();
    }).catch(function () { removeBoot(); });
    setTimeout(removeBoot, 1200);
  }

  window.SBApp = {
    playDirect: playDirect,
    openWeb: openWeb,
    openLadder: openLadder,
    toast: toast,
    openSheet: openSheet,
    closeSheet: closeSheet,
    switchTab: switchTab,
    navigateSection: navigateSection,
    requireAge18: requireAge18,
    esc: esc,
    enc: enc,
    imgUrl: imgUrl,
    num: num,
    state: S,
    isPrivateSection: function () { return isPrivateSection(S.activeSection); },
    lockBody: lockBody,
    setAmbientArtwork: setAmbientArtwork
  };

  window.SuperBoxUI = {
    navigate: navigateSection,
    setSearchMode: setHomeSearchMode,
    setTheme: applyTheme,
    getTheme: getTheme,
    toggleTheme: toggleTheme,
    openVpnDrawer: openVpnSheet,
    openAgeGate: requireAge18,
    setSimilarResults: paintPlayerSimilarCards,
    chunkRanges: chunkRanges,
    openNavDrawer: openNavDrawer,
    closeNavDrawer: closeNavDrawer
  };

  init();
})();

(function () {
  function parseSums(text) {
    var map = {};
    String(text || "").split(/\r?\n/).forEach(function (line) {
      var m = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
      if (m) map[m[2].trim()] = m[1];
    });
    return map;
  }
  window.SB_UPDATER = {
    currentVersion: "2.0.0",
    lastSums: {},
    pickAsset: function (assets, isTv) {
      assets = Array.isArray(assets) ? assets : [];
      var tv = isTv !== undefined ? !!isTv : false;
      try { if (isTv === undefined && window.SBAndroid && window.SBAndroid.isTv) tv = !!window.SBAndroid.isTv(); } catch (e) {}
      if (tv) {
        return assets.filter(function (a) { return /^SuperBox-TV-.*\.apk$/i.test(a.name || ""); })[0] || null;
      }
      return assets.filter(function (a) { return /^SuperBox-(?!TV-).*\.apk$/i.test(a.name || ""); })[0] || null;
    },
    check: async function (manual) {
      try {
        var r = await fetch("https://api.github.com/repos/mohdziauddin2006-cloud/superbox/releases/latest");
        var j = await r.json();
        var sumsAsset = (j.assets || []).filter(function (a) { return a.name === "SHA256SUMS.txt"; })[0];
        var sums = "";
        if (sumsAsset && sumsAsset.browser_download_url) {
          try { sums = await (await fetch(sumsAsset.browser_download_url)).text(); } catch (e) {}
        }
        this.lastSums = parseSums(sums);
        return { release: j, sums: sums, latest: String(j.tag_name || "").replace(/^v/, "") };
      } catch (e) {
        return null;
      }
    },
    parseSums: parseSums
  };
})();
