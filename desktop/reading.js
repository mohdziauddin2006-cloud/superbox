/* reading.js - SuperBox Reading: a native manga / manhwa reader.
   ---------------------------------------------------------------------------
   Two sources expose a stable, public reading surface and therefore get a
   native reader:
     - MangaDex  (official JSON API + at-home page server)
     - WEBTOON   (official series + viewer pages)

   Everything else from source.txt opens in the in-app, VPN-routed browser via
   the Sources hub. The reader never talks to an origin directly: catalogue
   JSON and HTML ride /page, every page image rides /img (disk-cached by the
   local bridge). No account, no tracking, no external reader.

   Features: genre + age filters, search, continue-reading shelf, chapter
   list, lazy vertical page strip, next-page prefetch, per-chapter progress
   and keyboard navigation. Pure DOM; the host only supplies a mount element.
   --------------------------------------------------------------------------- */
(function () {
  'use strict';
  if (window.READER) return;

  var SC = window.SC || {};
  var enc = encodeURIComponent;
  var BASE = '';
  var root = null;
  var readerEl = null;
  var scrollSaveTimer = 0;
  var searchTimer = 0;

  function $(s, r) { return (r || document).querySelector(s); }
  function $$(s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); }
  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function text(el) { return el ? String(el.textContent || '').replace(/\s+/g, ' ').trim() : ''; }
  function stripHtml(v) {
    return String(v || '').replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  }
  function lsGet(key, fallback) {
    try {
      var raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) { return fallback; }
  }
  function lsSet(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) {}
  }
  function fmtDate(iso) {
    if (!iso) return '';
    try {
      var d = new Date(iso);
      if (isNaN(d.getTime())) return '';
      return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
    } catch (e) { return ''; }
  }
  function withTimeout(p, ms) {
    return Promise.race([p, new Promise(function (_z, rej) {
      setTimeout(function () { rej(new Error('timeout')); }, ms);
    })]);
  }
  function base() {
    if (BASE) return Promise.resolve(BASE);
    if (SC.base) return Promise.resolve(SC.base()).then(function (b) { BASE = b || ''; return BASE; });
    return Promise.resolve(location.origin || '');
  }

  /* ------------------------------------------------------------- transport */
  async function page(url, ms, signal) {
    var B = await base();
    var r = await withTimeout(fetch(B + '/page?url=' + enc(url), { cache: 'no-store', signal: signal }), ms || 26000);
    if (!r.ok) throw new Error('proxy HTTP ' + r.status);
    var body = await withTimeout(r.text(), ms || 26000);
    if (!body || body.indexOf('PROXY_ERROR') === 0 || body.length < 2) {
      throw new Error('source unavailable');
    }
    return body;
  }
  async function api(url, ms, signal) {
    var body = await page(url, ms, signal);
    try { return JSON.parse(body); } catch (e) { throw new Error('bad response from source'); }
  }
  /* Native Reading JSON bridge: reaches a reading provider's API with the
     headers it expects. The local server allowlists hosts and strips cookies,
     so this never becomes a general-purpose proxy. */
  async function readNet(url, opts) {
    opts = opts || {};
    var B = await base();
    var r = await withTimeout(fetch(withToken(B + '/reading/net'), {
      method: 'POST', cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: url, method: opts.method || 'GET',
        headers: opts.headers || null, body: opts.body || ''
      })
    }), opts.ms || 30000);
    var raw = await withTimeout(r.text(), 30000);
    var j;
    try { j = JSON.parse(raw); } catch (e) { throw new Error('reading bridge returned no data'); }
    if (!j || j.ok === false) throw new Error((j && j.error) || ('source HTTP ' + (j && j.status)));
    return j;
  }
  function readNetJSON(url, opts) {
    return readNet(url, opts).then(function (j) {
      try { return JSON.parse(j.body || ''); } catch (e) { throw new Error('bad response from source'); }
    });
  }
  /* Signed, browser-computed XHR bodies (chapter pages / viewer manifests).
     The page runs in the app's own hidden, muted window; the body is handed
     straight back to this reader. */
  async function readCapture(url, match, want, cap) {
    var B = await base();
    var q = '/reading/capture?url=' + enc(url) + '&match=' + enc(match) + '&want=' + (want || 1) + '&cap=' + (cap || 26000);
    var r = await withTimeout(fetch(withToken(B + q), { cache: 'no-store' }), 48000);
    var raw = await withTimeout(r.text(), 48000);
    var j;
    try { j = JSON.parse(raw); } catch (e) { throw new Error('capture returned no data'); }
    if (!j || !j.ok || !j.bodies || !j.bodies.length) throw new Error((j && j.error) || 'no capture');
    return j.bodies.map(function (b) {
      var body = null;
      try { body = JSON.parse(b.body); } catch (e) {}
      return { url: b.url, status: b.status, body: body, raw: b.body };
    });
  }
  function jsonAttr(html, id) {
    var m = new RegExp('<script[^>]+id="' + id + '"[^>]*>([\\s\\S]*?)<\\/script>', 'i').exec(String(html || ''));
    if (!m) return null;
    try { return JSON.parse(m[1]); } catch (e) { return null; }
  }
  function stripTags(v) {
    return String(v || '').replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]*>/g, ' ')
      .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&quot;/gi, '"')
      .replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
  }
  function imgRef(url) {
    if (/mangadex|mangadex\.network|uploads\.mangadex/i.test(url)) return 'https://mangadex.org/';
    if (/pstatic\.net|webtoons\.com|naver/i.test(url)) return 'https://www.webtoons.com/';
    if (/tapas\.io/i.test(url)) return 'https://tapas.io/';
    return '';
  }
  function withToken(u) {
    try {
      var t = window.__SB_TOKEN__;
      if (t) return u + (u.indexOf('?') >= 0 ? '&' : '?') + 't=' + enc(t);
    } catch (e) {}
    return u;
  }
  /* MangaDex serves chapter pages from a per-region *.mangadex.network host,
     but the cover API still points at uploads.mangadex.org, which now answers
     with a browser-verification challenge. Learn the working host once from
     the at-home endpoint and rewrite cover URLs to it. */
  var mdCoverBasePromise = null;
  function mdCoverBase() {
    if (mdCoverBasePromise) return mdCoverBasePromise;
    mdCoverBasePromise = api('https://api.mangadex.org/at-home/server/eda848f0-279b-4e52-9160-d7e3002fc886')
      .then(function (j) {
        var b = j && j.baseUrl ? String(j.baseUrl) : '';
        if (b) { try { lsSet('sb.md.coverbase', b); } catch (e) {} }
        return b || 'https://cmdxd98sb0x3yprd.mangadex.network';
      })
      .catch(function () {
        var cached = '';
        try { cached = lsGet('sb.md.coverbase', ''); } catch (e) {}
        return cached || 'https://cmdxd98sb0x3yprd.mangadex.network';
      });
    return mdCoverBasePromise;
  }
  function mdCoverUrl(url) {
    if (!/uploads\.mangadex\.org\/covers\//i.test(url)) return url;
    var cached = '';
    try { cached = lsGet('sb.md.coverbase', ''); } catch (e) {}
    if (!cached) return url;
    return url.replace(/^https?:\/\/uploads\.mangadex\.org\//i, String(cached).replace(/\/$/, '') + '/');
  }
  function img(url, ref) {
    if (!url) return '';
    if (/^(?:https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/|\/offline\/)/i.test(String(url))) return url;
    url = mdCoverUrl(url);
    if (!BASE) BASE = (location.protocol === 'http:' || location.protocol === 'https:') ? location.origin : '';
    if (!BASE) return url;
    var r = ref || imgRef(url);
    return withToken(BASE + '/img?u=' + enc(url) + (r ? '&ref=' + enc(r) : '') + '&cv=3');
  }

  /* -------------------------------------------------------------- md tags */
  var MD_TAGS = null;
  var MD_GENRES = [
    'Action', 'Adventure', 'Comedy', 'Drama', 'Fantasy', 'Romance', 'Sci-Fi',
    'Slice of Life', 'Sports', 'Mystery', 'Horror', 'Supernatural', 'Thriller',
    'Historical', 'Isekai', 'Psychological', 'School Life', 'Mecha', 'Music'
  ];
  async function mdTags() {
    if (MD_TAGS) return MD_TAGS;
    var cache = lsGet('sb.read.md.tags', null);
    /* An empty cached list is a failed fetch, not a valid catalogue. Treating
       it as a hit hid every genre chip for a week after one bad request. */
    if (cache && Array.isArray(cache.v) && cache.v.length && cache.t && Date.now() - cache.t < 7 * 86400000) {
      MD_TAGS = cache.v;
      return MD_TAGS;
    }
    try {
      var j = await api('https://api.mangadex.org/manga/tag');
      var list = (j.data || []).map(function (t) {
        return { id: t.id, n: (t.attributes && t.attributes.name && t.attributes.name.en) || '' };
      }).filter(function (t) { return t.n; });
      MD_TAGS = list;
      lsSet('sb.read.md.tags', { t: Date.now(), v: list });
      return list;
    } catch (e) { return []; }
  }

  /* ---------------------------------------------------------------- state */
  var LANGUAGES = [
    { c: 'en', n: 'English' }, { c: 'es', n: 'Spanish' }, { c: 'fr', n: 'French' },
    { c: 'pt-br', n: 'Portuguese (BR)' }, { c: 'ru', n: 'Russian' }, { c: 'de', n: 'German' },
    { c: 'it', n: 'Italian' }, { c: 'pl', n: 'Polish' }, { c: 'tr', n: 'Turkish' },
    { c: 'id', n: 'Indonesian' }, { c: 'vi', n: 'Vietnamese' }, { c: 'th', n: 'Thai' },
    { c: 'ar', n: 'Arabic' }, { c: 'hi', n: 'Hindi' }, { c: 'ja', n: 'Japanese' },
    { c: 'ko', n: 'Korean' }, { c: 'zh', n: 'Chinese (Simplified)' }, { c: 'zh-hk', n: 'Chinese (Traditional)' },
    { c: 'uk', n: 'Ukrainian' }, { c: 'ro', n: 'Romanian' }, { c: 'cs', n: 'Czech' },
    { c: 'hu', n: 'Hungarian' }, { c: 'nl', n: 'Dutch' }, { c: 'sv', n: 'Swedish' },
    { c: 'fi', n: 'Finnish' }, { c: 'no', n: 'Norwegian' }, { c: 'da', n: 'Danish' },
    { c: 'el', n: 'Greek' }, { c: 'he', n: 'Hebrew' }, { c: 'bg', n: 'Bulgarian' },
    { c: 'ca', n: 'Catalan' }, { c: 'ms', n: 'Malay' }, { c: 'tl', n: 'Filipino' },
    { c: 'fa', n: 'Persian' }, { c: 'lt', n: 'Lithuanian' }, { c: 'lv', n: 'Latvian' },
    { c: 'et', n: 'Estonian' }, { c: 'sr', n: 'Serbian' }, { c: 'hr', n: 'Croatian' },
    { c: 'sk', n: 'Slovak' }, { c: 'sl', n: 'Slovenian' }, { c: 'af', n: 'Afrikaans' },
    { c: 'bn', n: 'Bengali' }, { c: 'bs', n: 'Bosnian' }
  ];
  var MD_TYPES = [
    { c: '', n: 'All types' }, { c: 'manga', n: 'Manga' },
    { c: 'manhwa', n: 'Manhwa' }, { c: 'manhua', n: 'Manhua' },
    { c: 'other', n: 'Other origin' }
  ];
  var WT_TYPES = [
    { c: '', n: 'All formats' }, { c: 'originals', n: 'Originals' }, { c: 'canvas', n: 'Canvas' }
  ];
  var MD_TYPE_LANGS = {
    manga: ['ja'],
    manhwa: ['ko'],
    manhua: ['zh', 'zh-hk'],
    other: ['id', 'th', 'vi', 'es', 'fr', 'de', 'pt-br', 'ru', 'it', 'ar', 'tr', 'pl', 'hi',
      'uk', 'ro', 'cs', 'hu', 'nl', 'sv', 'fi', 'no', 'da', 'el', 'he', 'bg', 'ca', 'ms', 'tl',
      'fa', 'lt', 'lv', 'et', 'sr', 'hr', 'sk', 'sl', 'af', 'bn', 'bs']
  };
  var WT_LOCALES = {
    en: 'en', es: 'es', fr: 'fr', 'pt-br': 'pt-br', ru: 'ru', de: 'de', it: 'it',
    id: 'id', th: 'th', zh: 'zh-hant', 'zh-hk': 'zh-hant', ja: 'ja',
    ar: 'ar', hi: 'hi', tr: 'tr', vi: 'vi'
  };

  var savedLang = lsGet('sb.read.lang', 'en');
  var savedType = lsGet('sb.read.type', '');
  var savedGenre = lsGet('sb.read.genre', '');
  var savedReaderMode = lsGet('sb.read.mode', 'webtoon');
  var savedFitMode = lsGet('sb.read.fit', 'width');
  var BOOK_SOURCES = [
    { id: 'all', name: 'All Books', short: 'BOOK' },
    { id: 'pdfroom', name: 'PDF Room', short: 'PRMM' },
    { id: 'pdfdrive', name: 'PDF Drive', short: 'PDRV' },
    { id: 'oceanofpdf', name: 'OceanofPDF', short: 'OPDF' },
    { id: 'readanybook', name: 'ReadAnyBook', short: 'RAB' }
  ];
  var ADULT_BOOK_SOURCES = [
    { id: 'all', name: 'All 18+ Books', short: '18+' },
    { id: 'pdfroom-porn', name: 'PDF Room: Porn Comics', short: 'PRMM' },
    { id: 'pdfroom-erotica', name: 'PDF Room: Erotica', short: 'PRMM' },
    { id: 'pdfroom-velamma', name: 'PDF Room: Velamma', short: 'PRMM' },
    { id: 'oceanofpdf', name: 'OceanofPDF 18+', short: 'OPDF' },
    { id: 'readanybook', name: 'ReadAnyBook 18+', short: 'RAB' }
  ];
  var BOOK_NORMAL_CATS = [
    { g: '', n: 'All' },
    { g: 'fiction', n: 'Fiction' },
    { g: 'non-fiction', n: 'Non-Fiction' },
    { g: 'self-help', n: 'Self-Help' },
    { g: 'comics', n: 'Comics' },
    { g: 'manga', n: 'Manga' }
  ];
  var pdfjsPromise = null;
  function loadPdfJs() {
    if (!pdfjsPromise) {
      pdfjsPromise = import('./vendor/pdfjs/pdf.min.mjs').then(function (mod) {
        try {
          if (mod && mod.GlobalWorkerOptions) {
            mod.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdfjs/pdf.worker.min.mjs', window.location.href).href;
          }
        } catch (e) {}
        return mod;
      }).catch(function (err) {
        pdfjsPromise = null;
        throw err;
      });
    }
    return pdfjsPromise;
  }
  var state = {
    adultMode: false,
    mode: 'manga',
    bookSource: 'all',
    bookCategory: '',
    bookSources: [],
    bookBlockedSource: '',
    bookVerifyUrl: '',
    autoVerifyPrompted: {},
    bookPage: 1,
    source: 'md',
    q: '',
    lang: LANGUAGES.some(function (l) { return l.c === savedLang; }) ? savedLang : 'en',
    type: typeof savedType === 'string' ? savedType : '',
    genre: typeof savedGenre === 'string' ? savedGenre : '',
    rating: 'safe',
    offset: 0,
    items: [],
    total: 0,
    loading: false,
    more: false,
    req: 0,
    ctl: null,
    view: 'browse',
    detail: null,
    wtPage: 1,
    tab: '',
    page: 1,
    readerMode: ['webtoon', 'single', 'spread'].indexOf(savedReaderMode) >= 0 ? savedReaderMode : 'webtoon',
    fitMode: ['width', 'height'].indexOf(savedFitMode) >= 0 ? savedFitMode : 'width',
    zoom: 100
  };
  var adultAdapters = {};
  function savePrefs() {
    lsSet('sb.read.lang', state.lang || 'en');
    lsSet('sb.read.type', state.type || '');
    lsSet('sb.read.genre', state.genre || '');
    lsSet('sb.read.mode', state.readerMode || 'webtoon');
    lsSet('sb.read.fit', state.fitMode || 'width');
  }
  state.type = typeForSource(state.type);
  function langLabel(code) {
    var hit = LANGUAGES.filter(function (l) { return l.c === code; })[0];
    return hit ? hit.n : (code || 'English');
  }
  function typeLabel(code) {
    var hit = MD_TYPES.concat(WT_TYPES).filter(function (t) { return t.c === code; })[0];
    return hit ? hit.n : '';
  }
  function mdTypeOf(orig) {
    if (orig === 'ja') return 'manga';
    if (orig === 'ko') return 'manhwa';
    if (orig === 'zh' || orig === 'zh-hk') return 'manhua';
    return 'other';
  }
  function wtLocale() {
    return WT_LOCALES[state.lang] || 'en';
  }
  function typesForSource() {
    if (state.source === 'md') return MD_TYPES;
    if (state.source === 'wt') return WT_TYPES;
    return [{ c: '', n: 'All' }];
  }
  function typeForSource(code) {
    var allowed = state.source === 'md' ? ['', 'manga', 'manhwa', 'manhua', 'other']
      : state.source === 'wt' ? ['', 'originals', 'canvas'] : [''];
    return allowed.indexOf(code) >= 0 ? code : '';
  }
  function reloadSource() {
    if (state.mode === 'books') {
      return booksLoad(false);
    }
    if (state.adultMode && adultAdapters[state.source] && typeof adultAdapters[state.source].catalog === 'function') {
      return runCustomAdultAdapter(state.source);
    }
    if (state.source === 'md') mdLoad(false);
    else if (state.source === 'wt') wtLoad();
    else nativeLoad(false);
  }
  async function booksLoad(append) {
    var req = ++state.req;
    if (state.ctl) { try { state.ctl.abort(); } catch (e) {} }
    var ctl = new AbortController();
    state.ctl = ctl;
    if (!append) { state.bookPage = 1; state.items = []; }
    else state.bookPage = (state.bookPage || 1) + 1;
    state.loading = true;
    state.more = false;
    paintBody();
    try {
      var B = await base();
      var url = withToken(B + '/api/books/browse?source=' + enc(state.bookSource || 'all') +
        '&category=' + enc(state.bookCategory || '') +
        '&q=' + enc(state.q || '') +
        '&page=' + state.bookPage +
        '&adult=' + (state.adultMode ? '1' : '0'));
      var r = await withTimeout(fetch(url, { cache: 'no-store', signal: ctl.signal }), 16000);
      var j = await r.json();
      if (req !== state.req) return;
      var list = (j && Array.isArray(j.items) ? j.items : []).filter(function (it) {
        return state.adultMode ? true : !isAdultBookEntry(it);
      }).map(function (it) {
        return Object.assign({}, it, { _isBook: true });
      });
      state.bookSources = (j && Array.isArray(j.sources)) ? j.sources : [];
      state.bookBlockedSource = (j && j.blocked && state.bookSource !== 'all') ? state.bookSource : '';
      state.bookVerifyUrl = (j && j.verifyUrl) ? j.verifyUrl : '';
      state.items = append ? state.items.concat(list) : list;
      state.total = state.items.length;
      state.more = !!(j && j.hasMore) && list.length > 0;
      if (!append && !list.length && state.bookBlockedSource && !state.autoVerifyPrompted[state.bookBlockedSource]) {
        state.autoVerifyPrompted[state.bookBlockedSource] = true;
        if (!navigator.webdriver) {
          setTimeout(function () { verifyBookSource(state.bookBlockedSource, true); }, 60);
        }
      }
    } catch (e) {
      if (req !== state.req) return;
      if (!append) state.items = [];
      state.bookSources = [];
      state.total = state.items.length;
      state.more = false;
      if (e && e.name === 'AbortError') return;
      toast((e && e.message) || 'Book sources temporarily unavailable');
    }
    state.loading = false;
    paintBody();
  }
  async function runCustomAdultAdapter(srcId) {
    var req = ++state.req;
    state.loading = true;
    state.items = [];
    paintBody();
    try {
      var list = await adultAdapters[srcId].catalog(state.q || '');
      if (req !== state.req) return;
      state.items = Array.isArray(list) ? list : [];
      state.total = state.items.length;
      state.more = false;
    } catch (e) {
      if (req !== state.req) return;
      state.items = [];
      state.total = 0;
    }
    state.loading = false;
    paintBody();
  }

  var WT_GENRES = [
    { s: 'action', n: 'Action' }, { s: 'romance', n: 'Romance' }, { s: 'fantasy', n: 'Fantasy' },
    { s: 'comedy', n: 'Comedy' }, { s: 'drama', n: 'Drama' }, { s: 'thriller', n: 'Thriller' },
    { s: 'slice-of-life', n: 'Slice of Life' }, { s: 'sports', n: 'Sports' }, { s: 'sci-fi', n: 'Sci-Fi' },
    { s: 'mystery', n: 'Mystery' }, { s: 'historical', n: 'Historical' },
    { s: 'heartwarming', n: 'Heartwarming' }, { s: 'horror', n: 'Horror' },
    { s: 'supernatural', n: 'Supernatural' }, { s: 'school', n: 'School' }
  ];

  function isAdultSourceId(id) {
    if (id === 'hentai20' || id === 'nhentai' || id === 'md18') return true;
    var p = providerById(id);
    return !!(p && p.adult);
  }
  function ratingAllowed(item) {
    if (!item) return false;
    if (state.adultMode) return true;
    if (item.adult || isAdultSourceId(item.source)) return false;
    if (item.rating === 'erotica' || item.rating === 'pornographic') return false;
    if (state.rating === 'safe' && item.rating === 'suggestive') return false;
    return true;
  }
  function ratingPairs() {
    if (state.adultMode) return ['erotica', 'pornographic'];
    if (state.rating === 'safe') return ['safe'];
    return ['safe', 'suggestive'];
  }
  function qs(pairs) {
    return pairs.map(function (p) { return p[0] + '=' + enc(p[1]); }).join('&');
  }

  /* -------------------------------------------------------------- history */
  var CONT_HIDE_KEY = 'sb.read.hideContinue';
  function isContinueHidden() {
    try { return localStorage.getItem(CONT_HIDE_KEY) === '1'; } catch (e) { return false; }
  }
  function visibleHistory() {
    return history().filter(function (h) {
      if (state.adultMode) return true;
      return h.source === 'md' || h.source === 'wt' || isNativeSource(h.source);
    }).slice(0, 12);
  }
  function syncContinueToggle() {
    if (!root) return;
    var btn = $('#rdShowContBtn', root);
    if (!btn) return;
    var show = isContinueHidden() && visibleHistory().length > 0;
    btn.classList.toggle('hidden', !show);
  }
  function setContinueHidden(hidden) {
    var flag = !!hidden;
    try { localStorage.setItem(CONT_HIDE_KEY, flag ? '1' : '0'); } catch (e) {}
    try {
      window.dispatchEvent(new CustomEvent('sb:continue-hidden', { detail: { hidden: flag } }));
    } catch (e) {}
    syncContinueToggle();
    if (root && state.view === 'browse') paintBody();
  }
  function history() {
    var list = lsGet('sb.read.history', []);
    if (!Array.isArray(list)) return [];
    return list.filter(function (h) {
      var adult = !!(h && (h.adult || isAdultSourceId(h.source)));
      return state.adultMode ? adult : !adult;
    });
  }
  function remember(entry) {
    if (!entry || !entry.id) return;
    var raw = lsGet('sb.read.history', []);
    var list = (Array.isArray(raw) ? raw : []).filter(function (h) { return !(h && h.source === entry.source && h.id === entry.id); });
    list.unshift(entry);
    lsSet('sb.read.history', list.slice(0, 24));
    syncContinueToggle();
  }
  function removeHistoryItem(source, id) {
    var raw = lsGet('sb.read.history', []);
    if (!Array.isArray(raw)) return;
    var next = raw.filter(function (h) { return !(h && h.source === source && String(h.id) === String(id)); });
    lsSet('sb.read.history', next);
    try { localStorage.removeItem('sb.read.progress.' + source + '.' + id); } catch (e) {}
    syncContinueToggle();
    if (root && state.view === 'browse') paintBody();
  }
  function clearHistory() {
    var raw = lsGet('sb.read.history', []);
    if (!Array.isArray(raw)) return;
    var next = [];
    raw.forEach(function (h) {
      if (!h) return;
      var adult = !!(h.adult || isAdultSourceId(h.source));
      var matchesMode = state.adultMode ? adult : !adult;
      if (matchesMode) {
        try { localStorage.removeItem('sb.read.progress.' + h.source + '.' + h.id); } catch (e) {}
      } else {
        next.push(h);
      }
    });
    lsSet('sb.read.history', next);
    syncContinueToggle();
    if (root && state.view === 'browse') paintBody();
  }
  function progressOf(source, id) {
    return lsGet('sb.read.progress.' + source + '.' + id, null);
  }
  function saveProgress(entry) {
    if (!entry) return;
    lsSet('sb.read.progress.' + entry.source + '.' + entry.id, {
      chapterId: entry.chapterId || '', chapterLabel: entry.chapterLabel || '',
      ep: entry.ep || 0, page: entry.page || 0, at: Date.now()
    });
    remember(entry);
  }
  function readPosKey(source, chapterId) {
    return 'sb.read.pos.' + source + '.' + (chapterId || '');
  }

  /* ------------------------------------------------------------ MangaDex */
  function mdTitle(a) {
    var t = (a && a.title) || {};
    return t.en || t['ja-ro'] || t.ja || t.ko || t.zh || t['zh-hk'] || Object.keys(t).map(function (k) { return t[k]; })[0] || 'Untitled';
  }
  function mdDesc(a) {
    var d = (a && a.description) || {};
    return stripHtml(d.en || d['ja-ro'] || d.ja || Object.keys(d).map(function (k) { return d[k]; })[0] || '');
  }
  function mdCard(d) {
    var a = d.attributes || {};
    var cover = '', author = '';
    (d.relationships || []).forEach(function (r) {
      if (r.type === 'cover_art' && r.attributes && r.attributes.fileName) cover = r.attributes.fileName;
      if (r.type === 'author' && r.attributes && r.attributes.name) author = r.attributes.name;
    });
    return {
      source: 'md',
      id: d.id,
      title: mdTitle(a),
      cover: cover ? 'https://uploads.mangadex.org/covers/' + d.id + '/' + cover + '.512.jpg' : '',
      desc: mdDesc(a),
      year: a.year || '',
      status: a.status || '',
      tags: (a.tags || []).map(function (t) {
        return (t.attributes && t.attributes.name && t.attributes.name.en) || '';
      }).filter(Boolean),
      author: author,
      orig: a.originalLanguage || '',
      rating: a.contentRating || ''
    };
  }
  async function mdLoad(append) {
    var req = ++state.req;
    /* Cancel the previous download when filters change quickly. Without this a
       stale 450 KB payload keeps the tunnel busy and the newest filter waits
       behind it until its own timeout. */
    if (state.ctl) { try { state.ctl.abort(); } catch (e) {} }
    var ctl = new AbortController();
    state.ctl = ctl;
    if (!append) { state.offset = 0; state.items = []; }
    state.loading = true;
    state.more = false;
    paintBody();
    var tagId = '';
    if (state.genre) {
      var tags = await mdTags();
      if (req !== state.req) return;
      var hit = tags.filter(function (t) { return t.n.toLowerCase() === state.genre.toLowerCase(); })[0];
      tagId = hit ? hit.id : '';
    }
    var pairs = [
      ['limit', '24'],
      ['offset', String(state.offset)],
      ['includes[]', 'cover_art'],
      ['includes[]', 'author'],
      ['hasAvailableChapters', 'true'],
      ['availableTranslatedLanguage[]', state.lang || 'en']
    ];
    if (state.q) { pairs.push(['title', state.q]); pairs.push(['order[relevance]', 'desc']); }
    else pairs.push(['order[followedCount]', 'desc']);
    if (tagId) pairs.push(['includedTags[]', tagId]);
    var typeLangs = MD_TYPE_LANGS[state.type];
    if (typeLangs) typeLangs.forEach(function (l) { pairs.push(['originalLanguage[]', l]); });
    ratingPairs().forEach(function (r) { pairs.push(['contentRating[]', r]); });
    try {
      if (!lsGet('sb.md.coverbase', '')) {
        await Promise.race([mdCoverBase(), new Promise(function (r) { setTimeout(r, 1500); })]);
      }
      var j = null;
      /* MangaDex rate-limits bursts; one quiet retry keeps the shelf full. */
      for (var attempt = 0; attempt < 2; attempt++) {
        try {
          j = await api('https://api.mangadex.org/manga?' + qs(pairs), 40000, ctl.signal);
          break;
        } catch (err) {
          if (attempt === 1) throw err;
          await new Promise(function (r) { setTimeout(r, 1400); });
        }
      }
      if (req !== state.req) return;
      var list = (j.data || []).map(mdCard).filter(function (it) {
        if (!ratingAllowed(it)) return false;
        return !state.type || mdTypeOf(it.orig) === state.type;
      });
      state.items = append ? state.items.concat(list) : list;
      state.offset += (j.data || []).length;
      state.total = Number(j.total) || state.items.length;
      state.more = state.offset < state.total && (j.data || []).length > 0;
    } catch (e) {
      if (req !== state.req) return;
      if (!append) state.items = [];
      state.total = 0;
      state.more = false;
      if (e && e.name === 'AbortError') return;
      toast(e.message || 'MangaDex is unavailable');
    }
    state.loading = false;
    paintBody();
    if (!append) {
      mdCoverBase().then(function () {
        if (req === state.req && state.source === 'md' && state.view === 'browse' && root) paintBody();
      });
    }
  }

  function mdFeed(manga, offset, append) {
    var lang = state.lang || 'en';
    var pairs = [
      ['limit', '500'],
      ['offset', String(offset || 0)],
      ['order[chapter]', 'desc'],
      ['translatedLanguage[]', lang],
      ['includeExternalUrl', '0'],
      ['includes[]', 'scanlation_group']
    ];
    /* Strict language contract: no cross-language fallback, no external
       official links. A blank feed means "no English chapters", which the
       detail page states plainly instead of quietly showing Japanese. */
    return api('https://api.mangadex.org/manga/' + manga.id + '/feed?' + qs(pairs)).then(function (j) {
      var list = (j.data || []).map(function (c) {
        var a = c.attributes || {};
        var group = '';
        (c.relationships || []).forEach(function (r) {
          if (r.type === 'scanlation_group' && r.attributes) group = r.attributes.name || '';
        });
        return {
          id: c.id,
          chapter: a.chapter || '',
          title: a.title || '',
          pages: a.pages || 0,
          lang: a.translatedLanguage || '',
          date: a.publishAt || '',
          group: group
        };
      }).filter(function (c) {
        return c.pages > 0 && String(c.lang).toLowerCase() === lang.toLowerCase();
      });
      if (append) manga.chapters = (manga.chapters || []).concat(list);
      else manga.chapters = list;
      manga.feedOffset = (offset || 0) + (j.data || []).length;
      manga.feedTotal = Number(j.total) || manga.chapters.length;
      manga.emptyFeed = !manga.chapters.length;
      manga.feedLang = lang;
      return manga;
    });
  }

  /* -------------------------------------------------------------- WEBTOON */
  function parseWtCards(html, seriesBase) {
    var doc = new DOMParser().parseFromString(html, 'text/html');
    var out = [];
    var seen = {};
    $$('a[data-title-no]', doc).forEach(function (a) {
      var href = a.getAttribute('href') || '';
      if (!/\/list\?/.test(href)) return;
      var id = a.getAttribute('data-title-no') || '';
      if (!id || seen[id]) return;
      var img = a.querySelector('img');
      var wrap = a.querySelector('.image_wrap');
      var adult = !!(wrap && wrap.getAttribute('data-title-unsuitable-for-children') === 'true');
      var title = text(a.querySelector('.title') || a.querySelector('.subj'));
      if (!title) return;
      seen[id] = 1;
      out.push({
        source: 'wt',
        id: id,
        title: title,
        cover: img ? (img.getAttribute('src') || img.getAttribute('data-src') || '') : '',
        author: text(a.querySelector('.author')),
        genre: text(a.querySelector('.genre')),
        desc: '',
        tags: [],
        adult: adult,
        url: href.charAt(0) === '/' ? 'https://www.webtoons.com' + href : href
      });
    });
    return out;
  }
  function wtBrowseUrl() {
    var loc = wtLocale();
    if (state.q) return 'https://www.webtoons.com/' + loc + '/search?keyword=' + enc(state.q);
    if (state.genre) return 'https://www.webtoons.com/' + loc + '/genres/' + state.genre + '?sortOrder=UPDATE';
    if (state.type === 'canvas') return 'https://www.webtoons.com/' + loc + '/canvas?sortOrder=UPDATE';
    return 'https://www.webtoons.com/' + loc + '/originals?sortOrder=UPDATE';
  }
  async function wtLoad() {
    var req = ++state.req;
    if (state.ctl) { try { state.ctl.abort(); } catch (e) {} }
    var ctl = new AbortController();
    state.ctl = ctl;
    state.loading = true;
    state.more = false;
    paintBody();
    if (state.lang !== 'en' && !WT_LOCALES[state.lang]) {
      toast('WEBTOON has no ' + langLabel(state.lang) + ' catalogue; showing English titles.');
    }
    try {
      var html = await page(wtBrowseUrl(), 28000, ctl.signal);
      if (req !== state.req) return;
      var list = parseWtCards(html).filter(ratingAllowed).slice(0, 30);
      state.items = list;
      state.total = list.length;
      state.more = false;
    } catch (e) {
      if (req !== state.req) return;
      if (e && e.name === 'AbortError') return;
      state.items = [];
      toast('WEBTOON is unavailable');
    }
    state.loading = false;
    paintBody();
  }

  function wtSeriesUrlFrom(seriesUrl, ep) {
    try {
      var u = new URL(seriesUrl);
      u.pathname = u.pathname.replace(/\/list\/?$/, '/episode-' + ep + '/viewer');
      u.searchParams.set('episode_no', String(ep));
      return u.toString();
    } catch (e) {
      return seriesUrl.replace(/\/list(\?|$)/, '/episode-' + ep + '/viewer$1');
    }
  }
  function parseWtSeries(html, seriesUrl) {
    var doc = new DOMParser().parseFromString(html, 'text/html');
    var meta = function (sel) { return text(doc.querySelector(sel)); };
    var og = doc.querySelector('meta[property="og:image"]');
    var coverEl = doc.querySelector('.detail_header .thmb img') || doc.querySelector('.thmb img');
    var title = meta('.detail_header .subj') || meta('h1.subj') || meta('h3.subj') || text(doc.querySelector('title'));
    title = title.replace(/\s*-\s*WEBTOON\s*$/i, '').trim();
    var series = {
      source: 'wt',
      id: '',
      title: title,
      author: meta('.detail_header .author') || meta('.author'),
      genre: meta('.detail_header .genre') || meta('.genre'),
      desc: meta('.summary') || meta('#summary') || '',
      cover: (coverEl && (coverEl.getAttribute('src') || coverEl.getAttribute('data-src'))) ||
        (og && og.getAttribute('content')) || '',
      url: seriesUrl,
      episodes: []
    };
    try { series.id = new URL(seriesUrl).searchParams.get('title_no') || ''; } catch (e) {}
    var seen = {};
    $$('._episodeItem', doc).forEach(function (li) {
      var a = li.querySelector('a.detail_list_link') || li.querySelector('a');
      if (!a) return;
      var href = a.getAttribute('href') || '';
      if (!href) return;
      var no = parseInt(li.getAttribute('data-episode-no') || '', 10);
      if (!no) {
        var m = /episode[-_]?(\d+)/i.exec(href);
        no = m ? parseInt(m[1], 10) : 0;
      }
      if (!no || seen[no]) return;
      seen[no] = 1;
      series.episodes.push({
        no: no,
        title: text(a.querySelector('.subj')) || ('Episode ' + no),
        date: text(a.querySelector('.date')),
        url: href.charAt(0) === '/' ? 'https://www.webtoons.com' + href : href
      });
    });
    series.more = series.episodes.length >= 10;
    series.page = 1;
    return series;
  }
  async function wtSeries(seriesUrl) {
    var html = await page(seriesUrl, 28000);
    return parseWtSeries(html, seriesUrl);
  }
  async function wtMoreEpisodes(series) {
    var next = (series.page || 1) + 1;
    var u;
    try {
      u = new URL(series.url);
      u.searchParams.set('page', String(next));
    } catch (e) { return; }
    var html = await page(u.toString(), 28000);
    var doc = new DOMParser().parseFromString(html, 'text/html');
    var seen = {};
    series.episodes.forEach(function (e) { seen[e.no] = 1; });
    var added = 0;
    $$('._episodeItem', doc).forEach(function (li) {
      var a = li.querySelector('a.detail_list_link') || li.querySelector('a');
      if (!a) return;
      var no = parseInt(li.getAttribute('data-episode-no') || '', 10);
      if (!no) {
        var m = /episode[-_]?(\d+)/i.exec(a.getAttribute('href') || '');
        no = m ? parseInt(m[1], 10) : 0;
      }
      if (!no || seen[no]) return;
      seen[no] = 1;
      series.episodes.push({
        no: no,
        title: text(a.querySelector('.subj')) || ('Episode ' + no),
        date: text(a.querySelector('.date')),
        url: (a.getAttribute('href') || '').charAt(0) === '/' ? 'https://www.webtoons.com' + a.getAttribute('href') : a.getAttribute('href')
      });
      added++;
    });
    series.page = next;
    series.more = added >= 10;
    return series;
  }

  /* ------------------------------------------------------- native providers
     Every reading provider named in source.txt gets a native adapter: the
     catalogue, series metadata and chapter page strip are fetched by SuperBox,
     not handed to an external browser. Server-rendered sites ride /page;
     JavaScript-heavy sites are rendered by the app's own hidden, muted window
     (/render) because their HTML shells contain no cards or pages. Chapter
     images always ride the local /img cache with the provider's Referer. */
  async function hiveCatalog(q) {
    /* HiveToons' search route renders an empty archive for most queries even
       when the title exists; the unfiltered /series archive is complete. */
    var snap = await renderSnap('https://hivetoons.org/series', 'catalog');
    var out = [], seen = {};
    (snap.anchors || []).forEach(function (a) {
      var u = String(a.h || '').replace(/[?#].*$/, '').replace(/\/+$/, '');
      if (!/^https:\/\/hivetoons\.org\/series\/[^/?#]+$/i.test(u)) return;
      if (seen[u]) return;
      var title = cleanTitle(a.a || '');
      if (!title || /^(read series|series|browse|home)$/i.test(title)) return;
      seen[u] = 1;
      out.push({
        source: 'hive', id: slugOf(u), title: title, cover: a.i || '',
        url: u, ref: 'https://hivetoons.org/', adult: false
      });
    });
    if (q) {
      var needle = q.toLowerCase();
      out = out.filter(function (x) { return x.title.toLowerCase().indexOf(needle) >= 0; });
    }
    return out.slice(0, 48);
  }
  function comixSlugTitle(u) {
    var m = /\/title\/([^/?#]+)/i.exec(String(u || ''));
    if (!m) return '';
    var slug = m[1].replace(/^[a-z0-9]{4,6}-/i, '').replace(/-+/g, ' ').replace(/\s+/g, ' ').trim();
    return cleanTitle(slug.replace(/\b[a-z]/g, function (c) { return c.toUpperCase(); }));
  }
  async function comixCatalog(q) {    var url = q ? 'https://comix.to/browse?q=' + enc(q) : 'https://comix.to/';
    var snap = await renderSnap(url, 'catalog');
    var out = [], seen = {};
    (snap.anchors || []).forEach(function (a) {
      var u = String(a.h || '').replace(/[?#].*$/, '');
      if (!/^https:\/\/comix\.to\/title\/[^/?#]+$/i.test(u)) return;
      if (seen[u]) return;
      seen[u] = 1;
      var title = cleanTitle(a.a || '') || comixSlugTitle(u);
      if (!title) return;
      out.push({
        source: 'comix', id: slugOf(u), title: title, cover: a.i || '',
        url: u, ref: 'https://comix.to/', adult: false
      });
    });
    if (q) {
      var needle = q.toLowerCase();
      out = out.filter(function (x) { return x.title.toLowerCase().indexOf(needle) >= 0; });
    }
    return out.slice(0, 48);
  }

  /* ------------------------------------------------- adult reading adapters
     Hentai20 is a Madara/mangareader theme. Its catalogue is server-rendered
     (data-src, data-lazy-src and srcset covers), its detail page carries the
     complete #chapterlist, and every chapter embeds an ordered ts_reader.run
     JSON page list. We use those three native surfaces directly instead of
     scraping the rendered viewport, so pagination and every page survive. */
  function lazyImg(im) {
    if (!im) return '';
    var attrs = ['data-src', 'data-lazy-src', 'data-original', 'data-url', 'src', 'data-cfsrc'];
    for (var i = 0; i < attrs.length; i++) {
      var v = im.getAttribute(attrs[i]);
      if (v && !/^data:/i.test(v) && !/\/(blank|placeholder|spacer|loading|transparent)/i.test(v)) return v;
    }
    var ss = im.getAttribute('srcset') || im.getAttribute('data-srcset') || '';
    if (ss) {
      var parts = ss.split(',').map(function (x) { return x.trim().split(/\s+/)[0]; }).filter(Boolean);
      if (parts.length) return parts[parts.length - 1];
    }
    return '';
  }
  function absoluteUrl(raw, baseUrl) {
    try { return new URL(String(raw || ''), baseUrl).toString(); } catch (e) { return ''; }
  }
  function h20Doc(html) {
    try { return new DOMParser().parseFromString(String(html || ''), 'text/html'); } catch (e) { return null; }
  }
  function h20PageUrl(opts) {
    var page = Math.max(1, parseInt(opts.page, 10) || 1);
    if (opts.q) return page === 1
      ? 'https://hentai20.io/?s=' + enc(opts.q)
      : 'https://hentai20.io/page/' + page + '/?s=' + enc(opts.q);
    if (opts.genre) return 'https://hentai20.io/genres/' + opts.genre + '/' + (page > 1 ? 'page/' + page + '/' : '');
    var tab = opts.tab === 'popular' || opts.tab === 'trending' ? opts.tab : 'latest';
    if (tab === 'latest') return 'https://hentai20.io/home1/' + (page > 1 ? 'page/' + page + '/' : '');
    return 'https://hentai20.io/manga/?status=&type=&order=' + tab + (page > 1 ? '&page=' + page : '');
  }
  async function hentai20Catalog(opts) {
    opts = opts || {};
    var url = h20PageUrl(opts);
    var j = await readNet(url, { ms: 16000 });
    var doc = h20Doc(j.body);
    if (!doc) throw new Error('Hentai20 returned no catalogue');
    var out = [], seen = {};
    Array.prototype.forEach.call(doc.querySelectorAll('a[href*="/manga/"]'), function (a) {
      var u = absoluteUrl(a.getAttribute('href'), url).replace(/[?#].*$/, '');
      if (!/^https:\/\/hentai20\.io\/manga\/[^/?#]+\/?$/i.test(u)) return;
      if (seen[u]) return;
      var card = a.closest('.bs, .bsx, .utao, .listupd li') || a.parentElement;
      var im = a.querySelector('img') || (card && card.querySelector('img'));
      var title = cleanTitle(a.getAttribute('title') || a.textContent || (im && im.getAttribute('alt')) || '');
      if (!title) return;
      seen[u] = 1;
      out.push({
        source: 'hentai20', id: slugOf(u), title: title,
        cover: absoluteUrl(lazyImg(im), url), url: u,
        ref: 'https://hentai20.io/', adult: true
      });
    });
    var next = doc.querySelector('link[rel="next"], a.next.page-numbers, .pagination a.next');
    return { items: out, more: !!next && out.length > 0 };
  }
  async function hentai20Detail(item) {
    var html = await page(item.url, 30000);
    var doc = h20Doc(html);
    if (!doc) throw new Error('Hentai20 returned no title');
    var title = cleanTitle((doc.querySelector('.entry-title, .seriestuheader h1, h1') || {}).textContent || item.title);
    var coverIm = doc.querySelector('.seriestucontl .thumb img, .thumb img, .summary_image img');
    var cover = absoluteUrl(lazyImg(coverIm), item.url);
    if (!cover) {
      var og = doc.querySelector('meta[property="og:image"]');
      cover = og ? absoluteUrl(og.getAttribute('content'), item.url) : '';
    }
    var descEl = doc.querySelector('.summary__content, .summary_content, .seriestucontent .entry-content, .description-summary');
    var desc = descEl ? stripTags(descEl.textContent).slice(0, 1200) : '';
    if (!desc) {
      var meta = doc.querySelector('meta[name="description"]');
      desc = meta ? stripTags(meta.getAttribute('content')).slice(0, 900) : '';
    }
    var tags = [];
    Array.prototype.forEach.call(doc.querySelectorAll('.seriestugenre a, .genres a'), function (a) {
      var t = stripTags(a.textContent);
      if (t && tags.indexOf(t) < 0 && tags.length < 12) tags.push(t);
    });
    var chapters = [], seen = {};
    function pushChapter(u, label, no) {
      u = absoluteUrl(u, item.url).replace(/#.*$/, '');
      if (!u || !/^https:\/\/hentai20\.io\/[^/?#]+-chapter-[\d.]+\/?$/i.test(u)) return;
      if (seen[u]) return;
      var lb = cleanTitle(label || ('Chapter ' + (no || '')));
      if (!lb || nonEnglishLabel(lb)) return;
      seen[u] = 1;
      var n = parseFloat(no);
      if (!isFinite(n)) n = chapterNoOf(lb, u);
      chapters.push({ id: u, url: u, title: lb, no: n, lang: 'en' });
    }
    Array.prototype.forEach.call(doc.querySelectorAll('#chapterlist li'), function (li) {
      var a = li.querySelector('a[href]');
      if (!a) return;
      var label = (li.querySelector('.chapternum') || a).textContent || '';
      pushChapter(a.getAttribute('href'), label, li.getAttribute('data-num'));
    });
    if (!chapters.length) {
      Array.prototype.forEach.call(doc.querySelectorAll('a[href*="-chapter-"]'), function (a) {
        pushChapter(a.getAttribute('href'), a.textContent, '');
      });
    }
    if (!chapters.length) {
      /* Madara keeps the complete list behind admin-ajax on some skins. The
         series id is the article id printed on the detail page. */
      var art = doc.querySelector('article[id^="post-"], [id^="post-"]');
      var mid = art ? (String(art.id).match(/post-(\d+)/) || [])[1] : '';
      if (mid) {
        try {
          var aj = await readNet('https://hentai20.io/wp-admin/admin-ajax.php', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest' },
            body: 'action=manga_get_chapters&manga=' + enc(mid), ms: 30000
          });
          var adoc = h20Doc(aj.body);
          if (adoc) {
            Array.prototype.forEach.call(adoc.querySelectorAll('li'), function (li) {
              var a = li.querySelector('a[href]');
              if (a) pushChapter(a.getAttribute('href'), (li.querySelector('.chapternum') || a).textContent, li.getAttribute('data-num'));
            });
          }
        } catch (e) {}
      }
    }
    chapters.sort(function (x, y) { return (x.no - y.no) || String(x.url).localeCompare(String(y.url)); });
    if (!chapters.length) throw new Error('Hentai20 returned no English chapters');
    return {
      source: 'hentai20', id: item.id || slugOf(item.url),
      title: title || item.title, cover: cover || item.cover || '',
      desc: desc, author: 'Hentai20', genre: '', tags: tags,
      url: item.url, ref: 'https://hentai20.io/', chapters: chapters,
      more: false, chapterMode: 'native'
    };
  }
  function h20ReaderJSON(html) {
    var m = /ts_reader\.run\((\{[\s\S]*?\})\)\s*;/i.exec(String(html || ''));
    if (!m) return null;
    try { return JSON.parse(m[1]); } catch (e) { return null; }
  }
  async function hentai20Chapter(_detail, chapter) {
    var html = await page(chapter.url, 30000);
    var urls = [], seen = {};
    function add(raw) {
      var u = absoluteUrl(String(raw || '').replace(/\\\//g, '/'), chapter.url).replace(/^http:/i, 'https:');
      if (!u || seen[u] || !/^https:\/\/img\.hentai1\.io\/.+\/chapter-[^/]+\/.+\.(?:jpe?g|png|webp)$/i.test(u)) return;
      seen[u] = 1;
      urls.push(u);
    }
    var data = h20ReaderJSON(html);
    if (data && data.sources && data.sources.length) {
      /* Multiple "servers" repeat the same chapter on different CDNs. Use the
         single most complete source so pages cannot interleave or duplicate. */
      var best = null;
      data.sources.forEach(function (src) {
        var n = (src && src.images) ? src.images.length : 0;
        if (n && (!best || n > best.length)) best = src.images;
      });
      if (best) best.forEach(add);
    }
    if (!urls.length) {
      var doc = h20Doc(html);
      var scope = doc && doc.querySelector('.reading-content, #readerarea, .page-break, .entry-content');
      var imgs = scope ? scope.querySelectorAll('img') : (doc ? doc.querySelectorAll('img') : []);
      Array.prototype.forEach.call(imgs, function (im) { add(lazyImg(im)); });
    }
    if (!urls.length) throw new Error('Hentai20 returned no pages');
    return urls;
  }

  /* --------------------------------------------------------- nhentai.net
     Official v2 JSON API (the old /api/galleries endpoints now answer 403 and
     point here). Search is always scoped to language:english and every list
     row is verified against the English language tag (id 12227) instead of
     trusting the query alone. A hidden-renderer fallback covers Cloudflare. */
  var NH_API = 'https://nhentai.net/api/v2';
  var NH_UA = 'SuperBox/1.3.1 (+https://github.com/mohdziauddin2006-cloud/superbox)';
  var NH_EN = 12227;
  var NH_CACHE = {};
  function nhHeaders(extra) {
    var h = { 'User-Agent': NH_UA, 'Accept': 'application/json' };
    if (extra) Object.keys(extra).forEach(function (k) { h[k] = extra[k]; });
    return h;
  }
  async function nhJSON(path) {
    var j = await readNetJSON(NH_API + path, { headers: nhHeaders(), ms: 30000 });
    if (j && j.ok === false) throw new Error(j.error || 'nhentai unavailable');
    return j;
  }
  function nhCleanPath(p) {
    return String(p || '').replace(/\.(webp|jpg|jpeg|png)\.\1$/i, '.$1');
  }
  function nhItem(g) {
    var thumb = String(g.thumbnail || '');
    if (!thumb && g.media_id) thumb = 'galleries/' + g.media_id + '/thumb.webp';
    return {
      source: 'nhentai', id: String(g.id),
      title: cleanTitle(g.english_title || g.japanese_title || g.pretty_title || '') || 'Untitled',
      cover: thumb ? 'https://t.nhentai.net/' + nhCleanPath(thumb) : '',
      url: 'https://nhentai.net/g/' + g.id + '/',
      ref: 'https://nhentai.net/', adult: true,
      pages: Number(g.num_pages) || 0,
      tags: (g.tags || []).map(function (t) { return t.name || ''; }).filter(Boolean).slice(0, 8)
    };
  }
  function nhEnglish(g) {
    if (g && g.tags) {
      return g.tags.some(function (t) { return t && t.type === 'language' && /^english$/i.test(String(t.name || '')); });
    }
    var ids = (g && g.tag_ids) || [];
    return ids.indexOf(NH_EN) >= 0;
  }
  function nhList(j) {
    if (!j) return { list: [], more: false };
    if (Array.isArray(j)) return { list: j, more: false };
    return { list: j.result || j.galleries || [], more: !!j.num_pages && Number(j.page || 1) < Number(j.num_pages) };
  }
  async function nhRenderCatalog(url, page) {
    var snap = await renderSnap(url, 'catalog');
    var out = [], seen = {};
    (snap.anchors || []).forEach(function (a) {
      var u = String(a.h || '').replace(/[?#].*$/, '');
      if (!/^https:\/\/nhentai\.net\/g\/\d+\/?$/i.test(u)) return;
      if (seen[u]) return;
      seen[u] = 1;
      var title = cleanTitle(a.t || a.a || '');
      if (!title) return;
      out.push({
        source: 'nhentai', id: (u.match(/\/g\/(\d+)/) || [])[1] || slugOf(u),
        title: title, cover: a.i || '', url: u,
        ref: 'https://nhentai.net/', adult: true
      });
    });
    var more = false;
    try {
      var doc = new DOMParser().parseFromString(String(snap.html || ''), 'text/html');
      more = !!(doc.querySelector('a[rel="next"], .pagination a.next, a.next'));
    } catch (e) {}
    return { items: out, more: more };
  }
  async function nhentaiCatalog(opts) {
    opts = opts || {};
    var page = Math.max(1, parseInt(opts.page, 10) || 1);
    var tab = opts.tab === 'recent' ? 'recent' : 'popular';
    var q = String(opts.q || '').trim();
    var genre = String(opts.genre || '').trim();
    try {
      /* Search is the only v2 surface that paginates reliably. Scoping every
         catalogue to language:english keeps Popular and Recent fully English
         (the plain /galleries feed mixes every language and would leave most
         pages empty after verification). */
      var query = 'language:english' + (q ? ' ' + q : '') + (genre ? ' tag:"' + genre + '"' : '');
      var sort = (q || genre) ? 'popular' : (tab === 'recent' ? 'date' : 'popular');
      var j = await nhJSON('/search?query=' + enc(query) + '&page=' + page + '&sort=' + sort);
      var got = nhList(j);
      got.more = page < Number(j.num_pages || 0);
      var verified = got.list.filter(nhEnglish).map(nhItem);
      return { items: verified, more: got.more };
    } catch (e) {
      /* Cloudflare / 403 fallback: render the public HTML in the hidden,
         muted window and read the same anchors. */
      var htmlUrl;
      if (q || genre) {
        htmlUrl = 'https://nhentai.net/search/?q=' + enc(('language:english ' + (q || '') + (genre ? ' tag:"' + genre + '"' : '')).trim()) + '&sort=popular' + (page > 1 ? '&page=' + page : '');
      } else if (tab === 'recent') {
        htmlUrl = 'https://nhentai.net/' + (page > 1 ? '?page=' + page : '');
      } else {
        htmlUrl = 'https://nhentai.net/';
      }
      return await nhRenderCatalog(htmlUrl, page);
    }
  }
  async function nhentaiDetail(item) {
    var id = String(item.id || '').replace(/\D+/g, '');
    if (!id) id = (String(item.url).match(/\/g\/(\d+)/) || [])[1] || '';
    if (!id) throw new Error('nhentai title missing');
    var d = NH_CACHE[id];
    if (!d || Date.now() - d.t > 600000) {
      var g = null;
      try {
        g = await nhJSON('/galleries/' + id);
      } catch (e) {
        /* Rendered fallback below. */
      }
      if (g && g.id) {
        if (!nhEnglish(g)) throw new Error('nhentai title is not English');
        var pages = (g.pages || []).map(function (p) { return nhCleanPath(p.path); }).filter(Boolean);
        var coverPath = nhCleanPath((g.cover && g.cover.path) || (g.thumbnail && g.thumbnail.path) || '');
        d = {
          g: g, pages: pages, t: Date.now(),
          title: cleanTitle((g.title && (g.title.english || g.title.pretty || g.title.japanese)) || '') || item.title,
          cover: coverPath ? 'https://t.nhentai.net/' + coverPath : (item.cover || ''),
          tags: (g.tags || []).filter(function (t) { return t.type === 'tag' || t.type === 'artist' || t.type === 'group'; })
            .map(function (t) { return t.name; }).filter(Boolean).slice(0, 12),
          desc: ''
        };
        NH_CACHE[id] = d;
      } else {
        var snap = await renderSnap(item.url, 'detail');
        var doc = new DOMParser().parseFromString(String(snap.html || ''), 'text/html');
        var english = !!doc.querySelector('a[href*="/language/english/"]');
        if (!english) throw new Error('nhentai title is not English');
        var imgs = [];
        Array.prototype.forEach.call(doc.querySelectorAll('#thumbnail-container img, .thumb-container img, .gallerythumb img, img'), function (im) {
          var s = absoluteUrl(lazyImg(im), item.url);
          if (!/^https:\/\/t\d?\.nhentai\.net\/galleries\//i.test(s)) return;
          var full = s.replace(/^https:\/\/t(\d?)\.nhentai\.net\//i, 'https://i$1.nhentai.net/');
          full = full.replace(/(\d+)t\.(webp|jpg|png)$/i, '$1.$2');
          if (imgs.indexOf(full) < 0) imgs.push(full);
        });
        var t2 = cleanTitle((doc.querySelector('h1, .title') || {}).textContent || '') || item.title;
        var og2 = doc.querySelector('meta[property="og:image"]');
        d = {
          g: null, pages: imgs, t: Date.now(), title: t2,
          cover: og2 ? absoluteUrl(og2.getAttribute('content'), item.url) : (item.cover || ''),
          tags: [], desc: ''
        };
        NH_CACHE[id] = d;
      }
    }
    return {
      source: 'nhentai', id: id, title: d.title || item.title,
      cover: d.cover || item.cover || '', desc: d.desc || '',
      author: 'nhentai', genre: '', tags: d.tags || [],
      url: item.url, ref: 'https://nhentai.net/',
      chapters: [{
        id: 'nh-' + id, url: 'nhentai://gallery/' + id,
        title: 'Full gallery' + (d.pages.length ? ' \u00b7 ' + d.pages.length + ' pages' : ''),
        no: 1, lang: 'en'
      }],
      more: false, chapterMode: 'native'
    };
  }
  async function nhentaiChapter(detail, _chapter) {
    var id = String(detail.id || '').replace(/\D+/g, '');
    var d = NH_CACHE[id];
    if (!d || !d.pages || !d.pages.length) {
      await nhentaiDetail({ id: id, url: detail.url, title: detail.title, cover: detail.cover });
      d = NH_CACHE[id];
    }
    if (!d || !d.pages || !d.pages.length) throw new Error('nhentai returned no pages');
    return d.pages.map(function (p) { return 'https://i.nhentai.net/' + p; });
  }

  var NATIVE_PROVIDERS = [
    {
      id: 'asura', name: 'Asura Scans', short: 'ASURA', ref: 'https://asurascans.com/',
      home: 'https://asurascans.com/browse',
      search: function (q) { return 'https://asurascans.com/browse?search=' + enc(q); },
      seriesRe: /\/comics\/[^/?#]+\/?$/i,
      chapterRe: /\/comics\/[^/?#]+\/chapter\/[^/?#]+/i,
      imgRe: /asura-images\/chapters\//i,
      render: true
    },
    {
      id: 'flame', name: 'Flame Comics', short: 'FLAME', ref: 'https://flamecomics.xyz/',
      home: 'https://flamecomics.xyz/browse',
      search: function (q) { return 'https://flamecomics.xyz/browse?search=' + enc(q); },
      seriesRe: /\/series\/\d+\/?$/i,
      chapterRe: /\/series\/\d+\/[a-f0-9]{6,}\/?$/i,
      imgRe: /cdn\.flamecomics\.xyz\/uploads\/images\/series\/\d+\/[a-f0-9]+\//i,
      exclude: /cover\.png|thumbnail|read_on_flame|og-default/i
    },
    {
      id: 'vortex', name: 'Vortex Scans', short: 'VORTEX', ref: 'https://vortexscans.org/',
      home: 'https://vortexscans.org/series/',
      search: function (q) { return 'https://vortexscans.org/series/?searchTerm=' + enc(q); },
      seriesRe: /\/series\/[^/?#]+\/?$/i,
      chapterRe: /\/series\/[^/?#]+\/chapter-[\d.]+/i,
      imgRe: /storage\.vortexscans\.org\/upload\/series\/.+\/page-/i
    },
    {
      id: 'hive', name: 'HiveToons', short: 'HIVE', ref: 'https://hivetoons.org/',
      home: 'https://hivetoons.org/series/',
      search: function (q) { return 'https://hivetoons.org/series/?searchTerm=' + enc(q); },
      seriesRe: /\/series\/[^/?#]+\/?$/i,
      chapterRe: /\/series\/[^/?#]+\/chapter-[\d.]+/i,
      imgRe: /storage\.hivetoon\.com\/public\/upload\/series\/.+\/page-/i,
      catalog: hiveCatalog
    },
    {
      id: 'comix', name: 'Comix', short: 'COMIX', ref: 'https://comix.to/',
      home: 'https://comix.to/',
      search: function (q) { return 'https://comix.to/search?q=' + enc(q); },
      seriesRe: /\/title\/[^/?#]+\/?$/i,
      chapterRe: /\/title\/[^/?#]+\/[^/?#]*(?:chapter|episode|[\d])[^/?#]*/i,
      render: true,
      catalog: comixCatalog
    },
    {
      id: 'manhuaus', name: 'ManhuaUS', short: 'MHUS', ref: 'https://manhuaus.club/',
      home: 'https://manhuaus.club/',
      search: function (q) { return 'https://manhuaus.club/?s=' + enc(q) + '&post_type=wp-manga'; },
      seriesRe: /\/manga\/[^/?#]+\/?$/i,
      chapterRe: /\/manga\/[^/?#]+\/chapter-[\d.]+\/?$/i,
      imgRe: /wp-content\/uploads\/WP-manga\/data\//i
    },
    {
      id: 'nelo', name: 'NeloManga', short: 'NELO', ref: 'https://www.nelomanga.net/',
      home: 'https://www.nelomanga.net/',
      search: function (q) { return 'https://www.nelomanga.net/?s=' + enc(q); },
      seriesRe: /\/manga\/[^/?#]+\/?$/i,
      chapterRe: /\/manga\/[^/?#]+\/chapter-[\d.]+/i,
      render: true
    },
    {
      id: 'tappytoon', name: 'Tappytoon', short: 'TAPPY', ref: 'https://www.tappytoon.com/',
      home: 'https://www.tappytoon.com/en/comics/discover',
      search: function (q) { return 'https://www.tappytoon.com/en/search?keyword=' + enc(q); },
      seriesRe: /\/en\/(?:book|comics)\/[^/?#]+\/?$/i,
      chapterRe: /\/en\/chapters?\/\d+/i,
      render: false,
      catalog: tappyCatalog, detail: tappyDetail, chapter: tappyChapter
    },
    {
      id: 'tapas', name: 'Tapas', short: 'TAPAS', ref: 'https://tapas.io/',
      home: 'https://tapas.io/',
      search: function (q) { return 'https://tapas.io/search?q=' + enc(q); },
      seriesRe: /\/series\/[^/?#]+\/?$/i,
      chapterRe: /\/episode\/\d+/i,
      imgRe: /us-a\.tapas\.io\/pc\//i,
      render: true,
      catalog: tapasCatalog, detail: tapasDetail, chapter: tapasChapter
    },
    {
      id: 'allmanga', name: 'AllManga', short: 'ALL', ref: 'https://allmanga.to/',
      home: 'https://allmanga.to/manga',
      search: function (q) { return 'https://allmanga.to/search?keyword=' + enc(q); },
      seriesRe: /\/manga\/[A-Za-z0-9]+$/,
      chapterRe: /(?:chapter|episode)/i,
      render: true,
      catalog: allmangaCatalog, detail: allmangaDetail, chapter: allmangaChapter
    },
    {
      id: 'mangafire', name: 'MangaFire', short: 'MFIRE', ref: 'https://mangafire.to/',
      home: 'https://mangafire.to/',
      search: function (q) { return 'https://mangafire.to/filter?keyword=' + enc(q); },
      seriesRe: /\/title\/[^/?#]+\/?$/i,
      chapterRe: /\/title\/[^/?#]+\/chapter\/\d+/i,
      render: true,
      detail: mangafireDetail, chapter: mangafireChapter
    },
    {
      id: 'toonsutra', name: 'ToonSutra', short: 'TOON', ref: 'https://www.toonsutra.com/',
      home: 'https://www.toonsutra.com/manhwa',
      search: function (q) { return 'https://www.toonsutra.com/search?q=' + enc(q); },
      seriesRe: /(?:comic|series|title|manga)\/[^/?#]+$/i,
      chapterRe: /(?:chapter|episode)/i,
      render: false,
      catalog: toonCatalog, detail: toonDetail, chapter: toonChapter
    }
  ];

  /* --------------------------------------------------------- 18+ reading
     Adult reading lives in its own registry and is reachable only when the
     caller mounts the reader with { adult: true } from the age-gated vault.
     General Reading never sees these providers, their titles or covers. */
  var ADULT_PROVIDERS = [
    {
      id: 'hentai20', name: 'Hentai20', short: 'H20', ref: 'https://hentai20.io/',
      home: 'https://hentai20.io/home1/',
      search: function (q) { return 'https://hentai20.io/?s=' + enc(q); },
      seriesRe: /\/manga\/[^/?#]+\/?$/i,
      chapterRe: /\/[^/?#]+-chapter-[\d.]+\/?$/i,
      imgRe: /img\.hentai1\.io\/.+\/chapter-/i,
      adult: true,
      tabs: [{ c: 'latest', n: 'Latest' }, { c: 'popular', n: 'Popular' }, { c: 'trending', n: 'Trending' }],
      genres: [
        { g: 'hentai', n: 'Hentai' }, { g: 'manhwa-hentai-26', n: 'Manhwa' },
        { g: 'manga-hentai-902', n: 'Manga' }, { g: 'doujinshi', n: 'Doujinshi' },
        { g: 'uncensored', n: 'Uncensored' }, { g: 'yuri', n: 'Yuri' },
        { g: 'gl', n: 'GL' }, { g: 'ecchi', n: 'Ecchi' },
        { g: 'adult', n: 'Adult' }, { g: 'supernatural', n: 'Supernatural' },
        { g: 'isekai', n: 'Isekai' }, { g: 'martial-arts', n: 'Martial Arts' }
      ],
      catalog: hentai20Catalog, detail: hentai20Detail, chapter: hentai20Chapter
    },
    {
      id: 'nhentai', name: 'nHentai', short: 'NH', ref: 'https://nhentai.net/',
      home: 'https://nhentai.net/',
      search: function (q) { return 'https://nhentai.net/search/?q=' + enc(q); },
      seriesRe: /\/g\/\d+\/?$/i,
      chapterRe: /\/g\/\d+\/\d+\/?$/i,
      adult: true,
      imgRe: /i\d*\.nhentai\.net\/galleries\//i,
      tabs: [{ c: 'popular', n: 'Popular' }, { c: 'recent', n: 'Recent' }],
      genres: [
        { g: 'big breasts', n: 'Big Breasts' }, { g: 'sole female', n: 'Sole Female' },
        { g: 'sole male', n: 'Sole Male' }, { g: 'nakadashi', n: 'Nakadashi' },
        { g: 'ahegao', n: 'Ahegao' }, { g: 'stockings', n: 'Stockings' },
        { g: 'paizuri', n: 'Paizuri' }, { g: 'glasses', n: 'Glasses' },
        { g: 'schoolgirl uniform', n: 'Schoolgirl' }, { g: 'femdom', n: 'Femdom' },
        { g: 'mosaic censorship', n: 'Censored' }, { g: 'full color', n: 'Full Color' }
      ],
      catalog: nhentaiCatalog, detail: nhentaiDetail, chapter: nhentaiChapter
    },
    {
      id: 'md18', name: 'MangaDex 18+', short: 'MD+', ref: 'https://mangadex.org/',
      home: 'https://mangadex.org/',
      adult: true,
      tabs: [{ c: 'followedCount', n: 'Popular' }, { c: 'latestUploadedChapter', n: 'Latest' }],
      genres: [
        { g: 'ecchi', n: 'Ecchi' }, { g: 'romance', n: 'Romance' },
        { g: 'drama', n: 'Drama' }, { g: 'fantasy', n: 'Fantasy' },
        { g: 'harem', n: 'Harem' }, { g: 'boys-love', n: 'BL' },
        { g: 'girls-love', n: 'GL' }
      ],
      catalog: async function (opts) {
        opts = opts || {};
        var pageNum = Math.max(1, Number(opts.page) || 1);
        var pairs = [
          ['limit', '24'],
          ['offset', String((pageNum - 1) * 24)],
          ['includes[]', 'cover_art'],
          ['includes[]', 'author'],
          ['hasAvailableChapters', 'true'],
          ['availableTranslatedLanguage[]', 'en'],
          ['contentRating[]', 'erotica'],
          ['contentRating[]', 'pornographic']
        ];
        if (opts.q) { pairs.push(['title', opts.q]); pairs.push(['order[relevance]', 'desc']); }
        else { pairs.push(['order[' + (opts.tab === 'latestUploadedChapter' ? 'latestUploadedChapter' : 'followedCount') + ']', 'desc']); }
        var j = await api('https://api.mangadex.org/manga?' + qs(pairs), 15000);
        var items = (j.data || []).map(mdCard).map(function (c) {
          c.source = 'md18';
          c.mdId = c.id;
          c.adult = true;
          return c;
        });
        return { items: items, more: items.length >= 20 };
      },
      detail: async function (item) {
        var fake = { id: item.mdId || item.id, chapters: [] };
        await mdFeed(fake, 0, false);
        var chs = (fake.chapters || []).map(function (c, i) {
          return { id: c.id, no: Number(c.chapter) || (i + 1), title: (c.chapter ? ('Ch. ' + c.chapter) : 'Oneshot') + (c.title ? (' · ' + c.title) : ''), url: 'md://' + c.id };
        });
        return Object.assign({}, item, { source: 'md18', chapters: chs });
      },
      chapter: async function (_detail, chap) {
        var cid = chap.id || String(chap.url || '').replace(/^md:\/\//, '');
        var j = await api('https://api.mangadex.org/at-home/server/' + cid, 20000);
        var host = j.baseUrl || '';
        var hash = (j.chapter && j.chapter.hash) || '';
        var files = (j.chapter && (j.chapter.data || j.chapter.dataSaver)) || [];
        return files.map(function (f) { return host + '/data/' + hash + '/' + f; });
      }
    }
  ];
  function activeProviders() {
    return state.adultMode ? ADULT_PROVIDERS : NATIVE_PROVIDERS;
  }
  function safeProviders() {
    return NATIVE_PROVIDERS.filter(function (p) { return !p.adult; });
  }
  function adultProviders() {
    return ADULT_PROVIDERS;
  }
  function providerById(id) {
    var all = NATIVE_PROVIDERS.concat(ADULT_PROVIDERS);
    return all.filter(function (p) { return p.id === id; })[0] || null;
  }
  function nativeRef(source) {
    var p = providerById(source);
    return p ? p.ref : '';
  }
  function activeBookSources() {
    return state.adultMode ? ADULT_BOOK_SOURCES : BOOK_SOURCES;
  }
  function isBookSource(src) {
    return BOOK_SOURCES.concat(ADULT_BOOK_SOURCES).some(function (b) { return b.id === src; });
  }
  function bookSourceObj(src) {
    var list = activeBookSources();
    return list.filter(function (b) { return b.id === src; })[0]
      || BOOK_SOURCES.concat(ADULT_BOOK_SOURCES).filter(function (b) { return b.id === src; })[0]
      || null;
  }
  function sourceName(source) {
    if (source === 'md') return 'MangaDex';
    if (source === 'wt') return 'WEBTOON';
    var bs = bookSourceObj(source);
    if (bs) return bs.name;
    var p = providerById(source);
    return p ? p.name : 'Source';
  }
  function sourceShort(source) {
    if (source === 'md') return 'MD';
    if (source === 'wt') return 'WT';
    var bs = bookSourceObj(source);
    if (bs) return bs.short;
    var p = providerById(source);
    return p ? p.short : 'SRC';
  }
  function isNativeSource(source) {
    return !!(source && source !== 'md' && source !== 'wt' && providerById(source));
  }
  function absolute(u, baseUrl) {
    try {
      var a = new URL(String(u || '').replace(/&amp;/g, '&'), baseUrl || location.href).toString();
      return /^https?:/i.test(a) ? a : '';
    } catch (e) { return ''; }
  }
  function firstSrc(im) {
    var attrs = ['data-src', 'data-lazy-src', 'data-original', 'data-url', 'data-image', 'src', 'data-cfsrc'];
    for (var i = 0; i < attrs.length; i++) {
      var v = im.getAttribute(attrs[i]);
      if (v && !/^data:image\/(?:gif|svg)/i.test(v) && !/blank|placeholder|spacer|transparent/i.test(v)) return v;
    }
    var ss = im.getAttribute('srcset') || im.getAttribute('data-srcset') || '';
    if (ss) { var p = ss.split(',').pop().trim().split(/\s+/)[0]; if (p) return p; }
    return '';
  }
  function snapHtml(html, url) {
    var doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
    var out = {
      url: url, html: String(html || ''), title: text(doc.querySelector('title')),
      h1: text(doc.querySelector('h1')),
      og: absolute((doc.querySelector('meta[property="og:image"]') || {}).content, url),
      desc: (doc.querySelector('meta[name="description"]') || {}).content || '',
      anchors: [], images: [], readers: [],
      text: text(doc.body).slice(0, 4000)
    };
    var seenA = {};
    $$('a[href]', doc).forEach(function (a) {
      var h = absolute(a.getAttribute('href'), url);
      if (!h || seenA[h]) return;
      seenA[h] = 1;
      var im = a.querySelector('img');
      out.anchors.push({
        h: h, t: text(a).slice(0, 180),
        a: im ? String(im.getAttribute('alt') || '').replace(/\s+/g, ' ').trim().slice(0, 180) : '',
        i: im ? absolute(firstSrc(im), url) : ''
      });
    });
    var seenI = {};
    $$('img', doc).forEach(function (im) {
      var s = absolute(firstSrc(im), url);
      if (!s || seenI[s]) return;
      seenI[s] = 1;
      out.images.push({
        s: s, a: String(im.getAttribute('alt') || '').slice(0, 160),
        w: parseInt(im.getAttribute('width') || '0', 10) || 0,
        h: parseInt(im.getAttribute('height') || '0', 10) || 0
      });
    });
    var readerSel = '#images img, .reading-content img, .chapter-content img, .entry-content img, ' +
      '.page-break img, .view-chapter img, [class*="reader"] img, [class*="chapter"] img, ' +
      '[class*="page"] img, [class*="comic"] img, [class*="manga"] img';
    var seenR = {};
    $$(readerSel, doc).forEach(function (im) {
      var s = absolute(firstSrc(im), url);
      if (!s || seenR[s]) return;
      seenR[s] = 1;
      out.readers.push({ s: s, w: parseInt(im.getAttribute('width') || '0', 10) || 0, h: parseInt(im.getAttribute('height') || '0', 10) || 0 });
    });
    return out;
  }
  async function renderSnap(url, kind) {
    var B = await base();
    var r = await withTimeout(fetch(withToken(B + '/render?url=' + enc(url) + '&kind=' + enc(kind || 'other')), { cache: 'no-store' }), 70000);
    var raw = await withTimeout(r.text(), 70000);
    var j;
    try { j = JSON.parse(raw); } catch (e) { throw new Error('render bridge returned no data'); }
    if (!j || !j.ok) throw new Error((j && j.error) || 'render failed');
    return j;
  }
  async function nativeSnapshot(p, url, kind) {
    if (p.render) {
      try { return await renderSnap(url, kind); }
      catch (e) {
        try { return snapHtml(await page(url, 32000), url); } catch (e2) { throw e; }
      }
    }
    try {
      var html = await page(url, 32000);
      if (!html || html.length < 1200 ||
          (/Just a moment|challenge-platform|cf-mitigated/i.test(html) && !/<a\s[^>]*href=/i.test(html))) {
        throw new Error('source returned a client shell');
      }
      return snapHtml(html, url);
    } catch (e) {
      return await renderSnap(url, kind);
    }
  }
  function cleanTitle(v) {
    return String(v || '').replace(/\s+/g, ' ')
      .replace(/^\d{1,3}[.)]\s+/, '')
      .replace(/\s+(?:Hot|New|Top|Trending|Completed|Ongoing|UP)\b.*$/i, '')
      .replace(/\s+\d+(?:\.\d+)?\s+\d+[dhm]\s+ago.*$/i, '')
      .trim();
  }
  function slugOf(url) {
    try {
      var u = new URL(url);
      var parts = u.pathname.replace(/\/+$/, '').split('/').filter(Boolean);
      return parts[parts.length - 1] || u.hostname;
    } catch (e) { return String(url || '').slice(-40); }
  }
  function badImage(u) {
    return /logo|favicon|avatar|icon|banner|thumbnail|thumb|cover|profile|emoji|placeholder|spacer|loading|transparent|read_on_|featured|discord|patreon|ko-fi|kofi|twitter|facebook|reddit|ads?\.|doubleclick|analytics|pixel|1x1|blank\./i.test(String(u || ''));
  }
  function nonEnglishLabel(v) {
    return /(?:^|\s|\()(?:raw|raws)(?:$|\s|\))|\[(?:ES|PT|FR|DE|ID|IT|RU|TH|VI|JA|KO|ZH|AR|TR)\]/i.test(String(v || ''));
  }
  function chapterLabelOf(t, fallback) {
    var s = String(t || '').replace(/\s+/g, ' ').trim();
    var m = /(?:chapter|episode|ch\.?|ep\.?)\s*([\d.]+)/i.exec(s);
    if (m) return 'Chapter ' + m[1];
    if (s) return s.slice(0, 90);
    return fallback || 'Chapter';
  }
  function chapterNoOf(t, u) {
    var m = /(?:chapter|episode|ch\.?|ep\.?)\s*([\d.]+)/i.exec(String(t || ''));
    if (m) return parseFloat(m[1]);
    m = /(?:chapter|episode|ch|ep)[-_/]?([\d.]+)/i.exec(String(u || ''));
    if (m) return parseFloat(m[1]);
    m = /[-_/]([\d.]+)(?:[./?#]|$)/.exec(String(u || ''));
    return m ? parseFloat(m[1]) : 1e9;
  }
  function parseNativeCatalog(snap, p) {
    var out = [], seen = {};
    (snap.anchors || []).forEach(function (a) {
      var u = String(a.h || '').replace(/[?#].*$/, '');
      if (!p.seriesRe.test(u)) return;
      if (p.chapterRe && p.chapterRe.test(u)) return;
      if (u === p.home || /\/search|\/browse\/?$|\/filter\?/i.test(u)) return;
      if (seen[u]) return;
      var title = cleanTitle(a.a || a.t || '');
      if (!title || /^(home|browse|search|login|sign in|sign up|register|discord|random|series|manga|comics?|all)$/i.test(title)) return;
      seen[u] = 1;
      out.push({
        source: p.id, id: slugOf(u), title: title,
        cover: a.i || '', url: u, ref: p.ref, adult: false
      });
    });
    return out.slice(0, 48);
  }
  function parseNativeDetail(snap, item, p) {
    var d = {
      source: p.id, id: item.id || slugOf(item.url), title: cleanTitle(snap.h1) || cleanTitle(snap.title) || item.title,
      cover: snap.og || item.cover || '', desc: String(snap.desc || '').trim(),
      author: p.name, genre: '', tags: [], url: item.url, ref: p.ref,
      chapters: [], more: false, chapterMode: 'native'
    };
    if (!d.cover) {
      var im = (snap.images || []).filter(function (x) {
        return x.w >= 200 && x.h >= 200 && !/logo|avatar|icon|banner|emoji/i.test(x.s);
      })[0];
      if (im) d.cover = im.s;
    }
    var seen = {};
    var seenNo = {};
    (snap.anchors || []).forEach(function (a) {
      var u = String(a.h || '').replace(/#.*$/, '');
      if (!p.chapterRe.test(u)) return;
      if (u.replace(/\/+$/, '') === String(item.url).replace(/\/+$/, '')) return;
      if (seen[u]) return;
      var label = a.t || a.a || '';
      if (nonEnglishLabel(label)) return;
      /* "Latest Chapter" duplicates the newest real row; skip it so the
         numbered label wins. "First Chapter" is the only row for chapter 1. */
      if (/^latest chapter$/i.test(label.trim())) return;
      var no = /^first chapter$/i.test(label.trim()) ? 1 : chapterNoOf(label, u);
      var keyNo = (no < 1e9 ? String(no) : u) + '|' + label.replace(/\s+\d+\s+(?:hour|day|week|month|year)s?\s+ago.*$/i, '').trim();
      if (seenNo[keyNo]) return;
      seenNo[keyNo] = 1;
      seen[u] = 1;
      d.chapters.push({
        id: u, url: u, title: chapterLabelOf(label, 'Chapter'),
        no: no, lang: 'en'
      });
    });
    /* Madara-based sites embed the complete chapter list as JSON; the visible
       anchors only carry "Read now"/"Latest", so prefer the JSON when present. */
    try {
      var jdoc = new DOMParser().parseFromString(String(snap.html || ''), 'text/html');
      var jel = jdoc.getElementById('mk-chapters-data');
      var jdata = jel ? JSON.parse(jel.textContent || '{}') : null;
      if (jdata && jdata.items && jdata.items.length) {
        var jseen = {};
        d.chapters = [];
        jdata.items.forEach(function (x) {
          var ju = String(x.url || '').replace(/\\\//g, '/');
          if (!ju || jseen[ju]) return;
          jseen[ju] = 1;
          var jno = parseFloat(x.num);
          if (!isFinite(jno)) jno = chapterNoOf(x.name || '', ju);
          d.chapters.push({
            id: ju, url: ju, title: String(x.name || ('Chapter ' + jno)).trim(),
            no: jno, lang: 'en'
          });
        });
      }
    } catch (e) {}
    d.chapters.sort(function (x, y) { return (x.no - y.no) || String(x.url).localeCompare(String(y.url)); });
    if (!d.desc) d.desc = '';
    return d;
  }
  function parseNativeChapter(snap, p, chapterUrl) {
    var urls = [], seen = {};
    function push(raw, relaxed) {
      var u = absolute(raw, chapterUrl);
      if (!u || seen[u]) return;
      if (/^data:/i.test(u)) return;
      if (p.exclude && p.exclude.test(u)) return;
      if (badImage(u)) return;
      if (p.imgRe && !p.imgRe.test(u) && !relaxed) return;
      seen[u] = 1;
      urls.push(u);
    }
    var readers = (snap.readers || []).map(function (r) { return r.s || r; }).filter(Boolean);
    readers.forEach(function (u) { push(u, false); });
    if (!urls.length) readers.forEach(function (u) { push(u, true); });
    if (!urls.length) {
      (snap.images || []).forEach(function (im) {
        if (im.w >= 280 && im.h >= 220) push(im.s, true);
      });
    }
    if (!urls.length) (snap.images || []).forEach(function (im) { push(im.s, true); });
    function order(u) {
      var m = /(?:page|p|ch|chapter|ep|episode)[-_]?0*(\d{1,4})/i.exec(u) || /\/0*(\d{1,4})\.(?:jpe?g|png|webp)/i.exec(u);
      return m ? parseInt(m[1], 10) : 0;
    }
    var nums = urls.map(order);
    if (nums.some(function (n) { return n > 0; }) && new Set(nums).size > 1) {
      urls = urls.map(function (u, i) { return { u: u, n: nums[i] || (i + 1) }; })
        .sort(function (x, y) { return x.n - y.n; }).map(function (x) { return x.u; });
    }
    return urls;
  }
  /* ------------------------------------------------------- provider adapters
     Each provider keeps one native path. Sites with a public JSON surface
     (ToonSutra, AllManga, Tappytoon metadata) use it directly through the
     reading bridge. Sites that sign requests in page JavaScript (MangaFire,
     Tappytoon viewer) are read from the XHR bodies their own page fetched by
     the app's hidden window. Everything is in-app; no external browser. */
  var TS_AUTH_KEY = 'sb.read.toonsutra.auth';
  function tsAuth() {
    var a = lsGet(TS_AUTH_KEY, null);
    return a && a.access ? a : null;
  }
  function tsSaveAuth(a) { lsSet(TS_AUTH_KEY, a || null); }
  async function tsSignup() {
    var dev = lsGet('sb.read.toonsutra.device', '');
    if (!dev) {
      try { dev = window.crypto && crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2); } catch (e) { dev = String(Date.now()); }
      lsSet('sb.read.toonsutra.device', dev);
    }
    var j = await readNetJSON('https://api.toonsutra.com/api/v4.0/user/sign-up-guest-user', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ device_id: dev })
    });
    var t = (j && j.data && j.data.tokens) || {};
    if (!t.accessToken || !t.oldApiAccessToken) throw new Error('ToonSutra guest sign-in failed');
    var a = { access: t.accessToken, old: t.oldApiAccessToken, at: Date.now() };
    tsSaveAuth(a);
    return a;
  }
  async function tsApi(path) {
    var a = tsAuth() || await tsSignup();
    for (var attempt = 0; attempt < 2; attempt++) {
      var j = await readNetJSON('https://api.toonsutra.com/api/' + path, {
        headers: { authorization: a.access, auth: a.old, os: 'web' }
      });
      if (j && j.statusCode !== 400 && j.statusCode !== 401 && j.statusCode !== 403) return j;
      if (attempt === 0) { tsSaveAuth(null); a = await tsSignup(); }
    }
    throw new Error('ToonSutra refused the request');
  }
  function toonTitle(c) {
    var t = c && (c.comic_english_alias || c.english_alias || c.comic_name_with_language || c.english_name || c.name || '');
    return cleanTitle(String(t || '').replace(/\s*\((?:English|Hindi|Indonesian)\)\s*$/i, '')) || 'Untitled';
  }
  function toonCard(c) {
    var id = String(c.comic_id || c.id || '');
    return {
      source: 'toonsutra', id: id, title: toonTitle(c),
      cover: String(c.comic_thumbnail || c.thumbnailUrl || c.cover || ''),
      desc: stripTags(c.comic_discription || c.description || c.synopsis || ''),
      author: String(c.author_name || c.publisher_name || ''),
      tags: (c.comic_genre_list || c.genre_list || []).map(function (g) { return g.genre_name || g.name || ''; }).filter(Boolean),
      url: 'https://www.toonsutra.com/comic/' + enc(id), ref: 'https://www.toonsutra.com/',
      adult: false
    };
  }
  async function toonCatalog(q) {
    var j = await tsApi('v3.0/mobile-app/comic?filter[language_id]=1&page=1&limit=24&sort=popular');
    var list = ((j.result && j.result.list) || []).map(toonCard);
    if (q) {
      var needle = q.toLowerCase();
      var hit = list.filter(function (it) { return it.title.toLowerCase().indexOf(needle) >= 0; });
      if (!hit.length) {
        var j2 = await tsApi('v3.0/mobile-app/comic?filter[language_id]=1&page=2&limit=60&sort=popular');
        hit = ((j2.result && j2.result.list) || []).map(toonCard).filter(function (it) { return it.title.toLowerCase().indexOf(needle) >= 0; });
      }
      list = hit;
    }
    return list;
  }
  async function toonDetail(item) {
    var id = enc(String(item.id));
    var pair = await Promise.all([
      tsApi('v3.0/mobile-app/comic?filter[comic_id]=' + id),
      tsApi('v3.0/mobile-app/chapter?filter[comic_id]=' + id)
    ]);
    var c = ((pair[0].result && pair[0].result.list) || [])[0] || {};
    var chapters = ((pair[1].result && pair[1].result.list) || []).map(function (ch) {
      var images = (ch.comic_episode_urls || []).map(function (x) { return x.chapter_image || x.chapter_image_url || ''; }).filter(Boolean);
      if (!images.length && ch.comic_chapter_url) images = [ch.comic_chapter_url];
      var no = Number(ch.chapter_num);
      return {
        id: String(ch.chapter_id || no), url: 'https://www.toonsutra.com/comic/' + id + '/chapter/' + enc(String(ch.chapter_id || no)),
        title: 'Chapter ' + (isFinite(no) ? no : (ch.sequence_number || ch.name || '')),
        no: isFinite(no) ? no : 1e9, lang: 'en', images: images
      };
    }).filter(function (ch) { return ch.images && ch.images.length; });
    chapters.sort(function (a, b) { return a.no - b.no; });
    return {
      source: 'toonsutra', id: String(c.comic_id || item.id), title: toonTitle(c) || item.title,
      cover: String(c.comic_thumbnail || item.cover || ''),
      desc: stripTags(c.description || c.comic_discription || item.desc || ''),
      author: String(c.author_name || c.publisher_name || ''), genre: '',
      tags: (c.comic_genre_list || []).map(function (g) { return g.genre_name || ''; }).filter(Boolean),
      url: item.url, ref: 'https://www.toonsutra.com/', chapters: chapters,
      more: false, chapterMode: 'native'
    };
  }
  function toonChapter(_detail, chapter) {
    if (chapter.images && chapter.images.length) return Promise.resolve(chapter.images);
    throw new Error('No chapter pages');
  }

  var AM_API = 'https://api.allanime.day/api';
  async function amGql(query, variables) {
    var j = await readNetJSON(AM_API, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: query, variables: variables || {} })
    });
    if (j.errors && j.errors.length) throw new Error(j.errors[0].message || 'AllManga API error');
    return j.data || {};
  }
  function amCover(u) {
    var v = String(u || '');
    if (/^https?:/i.test(v)) return v;
    return v ? 'https://wp.allmanga.to/' + v.replace(/^\/+/, '') : '';
  }
  function amCard(x) {
    return {
      source: 'allmanga', id: String(x._id || ''), title: cleanTitle(x.englishName || x.name) || 'Untitled',
      cover: amCover(x.thumbnail), desc: stripTags(x.description || ''),
      author: 'AllManga', tags: (x.genres || []).slice(0, 8), genre: '',
      url: 'https://allmanga.to/manga/' + enc(String(x._id || '')),
      ref: 'https://allmanga.to/', adult: false
    };
  }
  async function allmangaCatalog(q) {
    var g = await amGql('query($search:SearchInput,$limit:Int,$page:Int){mangas(search:$search,limit:$limit,page:$page){edges{_id name englishName thumbnail description status genres availableChapters availableChaptersDetail}}}',
      { search: { query: String(q || ''), allowAdult: false }, limit: 30, page: 1 });
    return (((g.mangas || {}).edges) || []).map(amCard).filter(function (x) { return x.id; });
  }
  async function allmangaDetail(item) {
    var g = await amGql('query($id:String!){manga(_id:$id){_id name englishName thumbnail description status genres availableChaptersDetail}}', { id: item.id });
    var m = g.manga || {};
    var subs = ((m.availableChaptersDetail || {}).sub) || [];
    var chapters = subs.map(function (n) {
      return {
        id: String(n), no: parseFloat(n),
        title: 'Chapter ' + n,
        url: 'https://allmanga.to/manga/' + enc(item.id) + '/chapter-' + enc(String(n)) + '-sub',
        lang: 'en'
      };
    }).sort(function (a, b) { return (a.no || 0) - (b.no || 0); });
    return {
      source: 'allmanga', id: item.id, title: cleanTitle(m.englishName || m.name || item.title),
      cover: amCover(m.thumbnail) || item.cover, desc: stripTags(m.description || item.desc || ''),
      author: 'AllManga', genre: '', tags: (m.genres || []).slice(0, 8),
      url: item.url, ref: 'https://allmanga.to/', chapters: chapters, more: false, chapterMode: 'native'
    };
  }
  function collectPageUrls(value, out, depth) {
    out = out || [];
    depth = depth || 0;
    if (!value || depth > 8 || out.length > 400) return out;
    if (typeof value === 'string') {
      if (/^https?:\/\/[^"'\s]+\.(?:jpe?g|png|webp|avif)(?:\?[^"'\s]*)?$/i.test(value)) out.push(value);
      return out;
    }
    if (Array.isArray(value)) { value.forEach(function (x) { collectPageUrls(x, out, depth + 1); }); return out; }
    if (typeof value === 'object') {
      Object.keys(value).forEach(function (k) {
        if (/^(thumbnail|cover|poster|image|avatar|logo|icon|banner)$/i.test(k) && typeof value[k] === 'string') return;
        collectPageUrls(value[k], out, depth + 1);
      });
    }
    return out;
  }
  async function allmangaChapter(detail, chapter) {
    /* Best effort: the GraphQL endpoint accepts pictureUrls when it is not
       gating the request with a Turnstile challenge. queryAt is required or
       the API answers AA_CRYPTO_MISSING. */
    try {
      var g = await amGql('query($mangaId:String!,$translationType:VaildTranslationTypeMangaEnumType!,$chapterString:String!,$page:Int,$limit:Int,$offset:Int,$queryAt:String){chapterPages(mangaId:$mangaId,translationType:$translationType,chapterString:$chapterString,page:$page,limit:$limit,offset:$offset,queryAt:$queryAt){edges{pictureUrls pictureUrlsProcessed pictureUrlHead}pageInfo{total}}}',
        {
          mangaId: detail.id, translationType: 'sub', chapterString: String(chapter.id),
          limit: 100, offset: 0, queryAt: new Date().toISOString()
        });
      var edges = (((g.chapterPages || {}).edges) || []);
      var urls = [];
      edges.forEach(function (e) {
        var head = String(e.pictureUrlHead || '');
        var list = e.pictureUrls;
        if (typeof list === 'string') {
          try { list = JSON.parse(list); } catch (x) { list = [list]; }
        }
        (Array.isArray(list) ? list : []).forEach(function (u) {
          var v = String(u || '');
          if (!v) return;
          if (!/^https?:/i.test(v)) v = head ? head.replace(/\/+$/, '') + '/' + v.replace(/^\/+/, '') : v;
          if (/^https?:/i.test(v)) urls.push(v);
        });
      });
      urls = urls.filter(function (u, i, a) { return a.indexOf(u) === i; });
      if (urls.length) return urls;
    } catch (e) {}
    try {
      var bodies = await readCapture(chapter.url, '/api|graphql|chapter', 3, 30000);
      var found = [];
      bodies.forEach(function (b) {
        if (b.body) collectPageUrls(b.body, found);
      });
      found = found.filter(function (u, i, a) { return a.indexOf(u) === i && !/thumbnail|cover|avatar|logo/i.test(u); });
      if (found.length) return found;
    } catch (e2) {}
    throw new Error('AllManga gates this chapter behind a challenge (Turnstile). No external browser is opened; try another source.');
  }

  function mangafireHid(url) {
    try {
      var p = new URL(url).pathname.split('/').filter(Boolean);
      var slug = p[1] || '';
      return slug.split('-')[0];
    } catch (e) { return ''; }
  }
  async function mangafireDetail(item) {
    var bodies = await readCapture(item.url, '/api/titles/[^/]+/chapters', 1, 26000);
    var payload = bodies[0] && bodies[0].body;
    var rows = (payload && payload.items) || [];
    var seen = {}, chapters = [];
    rows.forEach(function (ch) {
      var id = String(ch.id || '');
      if (!id || seen[id] || String(ch.language || 'en').toLowerCase() !== 'en') return;
      seen[id] = 1;
      var no = Number(ch.number);
      chapters.push({
        id: id, no: isFinite(no) ? no : 1e9,
        title: 'Chapter ' + (ch.number != null ? ch.number : id),
        url: String(item.url).replace(/\/+$/, '') + '/chapter/' + enc(id), lang: 'en'
      });
    });
    chapters.sort(function (a, b) { return a.no - b.no; });
    return {
      source: 'mangafire', id: mangafireHid(item.url) || item.id,
      title: item.title || cleanTitle(item.url.split('/').pop()), cover: item.cover || '',
      desc: item.desc || '', author: 'MangaFire', genre: '', tags: [],
      url: item.url, ref: 'https://mangafire.to/', chapters: chapters,
      more: false, chapterMode: 'native'
    };
  }
  async function mangafireChapter(_detail, chapter) {
    var bodies = await readCapture(chapter.url, '/api/chapters/\\d+', 1, 28000);
    var payload = bodies[0] && bodies[0].body;
    var pages = (payload && payload.data && payload.data.pages) || [];
    var urls = pages.sort(function (a, b) { return (a.sort || 0) - (b.sort || 0); })
      .map(function (p) { return p.url || ''; }).filter(Boolean);
    if (!urls.length) throw new Error('MangaFire returned no pages');
    return urls;
  }

  function tapasSeriesUrl(u) {
    var m = /\/series\/([^/?#]+)/i.exec(String(u || ''));
    return m ? 'https://tapas.io/series/' + m[1] : String(u || '');
  }
  /* Tapas catalogue cards show read counts ("3hr53.7M") instead of titles; the
     lazy-load image file name carries the real series name. */
  function tapasImageTitle(u) {
    var m = /\/(?:c2_)?([^/?#]+?)\.(?:png|jpe?g|webp)(?:[?#]|$)/i.exec(String(u || ''));
    if (!m) return '';
    var s = decodeURIComponent(m[1]).replace(/_s\d+$/i, '');
    s = s.replace(/_s_/g, "'s ").replace(/__+/g, ' - ').replace(/_+/g, ' ').replace(/\s+/g, ' ').trim();
    return s ? cleanTitle(s) : '';
  }
  /* Tapas stores cover paths without an extension; the CDN serves the real
     file at the same path with `.webp` appended. */
  function tapasCover(u) {
    u = String(u || '');
    if (!u) return '';
    return /\.(?:jpe?g|png|webp|gif)$/i.test(u) ? u : u + '.webp';
  }
  function tapasCardTitle(a) {
    var line = cleanTitle(a.a || a.t || '');
    if (line && /[a-z]{3,}/i.test(line) && !/^(read|tapas|series|comics?|home|search|login|sign up)$/i.test(line)) return line;
    return tapasImageTitle(a.i) || line;
  }
  async function tapasCatalog(q) {
    /* Tapas' server shell paints skeleton cards and hydrates its menu from a
       JSON API; a hidden render never sees the finished grid. Read the same
       public catalogue endpoint directly so browsing and search stay native. */
    var out = [], seen = {}, pages = q ? 3 : 1;
    for (var pg = 0; pg < pages; pg++) {
      var j = await readNetJSON('https://story-api.tapas.io/cosmos/api/v1/landing/free?category_type=COMIC&subtab_id=7&sort_option=POPULAR&page=' + pg + '&size=50', {
        headers: { 'Accept': 'application/json', origin: 'https://tapas.io' }
      });
      var items = (j && j.data && j.data.items) || [];
      items.forEach(function (it) {
        var id = String(it.seriesId || '');
        if (!id || seen[id]) return;
        var title = cleanTitle(it.title);
        if (!title) return;
        if (q && title.toLowerCase().indexOf(String(q).toLowerCase()) < 0) return;
        var ap = it.assetProperty || {};
        var cover = tapasCover((ap.bookCoverImage && ap.bookCoverImage.path) ||
          (ap.thumbnailImage && ap.thumbnailImage.path) || '');
        seen[id] = 1;
        out.push({
          source: 'tapas', id: id, title: title, cover: cover,
          url: 'https://tapas.io/series/' + id, ref: 'https://tapas.io/',
          adult: !!it.mature, desc: String(it.description || '').slice(0, 600)
        });
      });
    }
    return out.slice(0, 48);
  }
  async function tapasDetail(item) {
    var url = tapasSeriesUrl(item.url).replace(/\/+$/, '') + '/info';
    var snap = await renderSnap(url, 'detail');
    var doc = new DOMParser().parseFromString(String(snap.html || ''), 'text/html');
    var og = doc.querySelector('meta[property="og:image"]');
    var fromPage = String(snap.title || '').replace(/^Read\s+/i, '').replace(/\s*\|\s*Tapas.*$/i, '');
    var title = cleanTitle(snap.h1) || cleanTitle(fromPage) || cleanTitle(item.title);
    var chapters = [], seen = {};
    (snap.anchors || []).forEach(function (a) {
      var m = /\/episode\/(\d+)/.exec(a.h || '');
      if (!m || seen[m[1]]) return;
      seen[m[1]] = 1;
      /* Episode rows carry an image whose alt text is the same on every row,
         so trust the anchor text first and fall back to list order. */
      var label = String(a.t || a.a || '');
      var no = null;
      var em = /(?:episode|ep)\s*\.?\s*(\d+(?:\.\d+)?)/i.exec(label);
      if (em) no = parseFloat(em[1]);
      if (no == null || !isFinite(no)) no = chapters.length + 1;
      chapters.push({
        id: m[1], no: no, title: 'Episode ' + no,
        url: 'https://tapas.io/episode/' + m[1], lang: 'en'
      });
    });
    var uniq = {};
    chapters.forEach(function (c) { uniq[c.no] = 1; });
    if (chapters.length > 1 && Object.keys(uniq).length === 1) {
      chapters.forEach(function (c, i) { c.no = i + 1; c.title = 'Episode ' + c.no; });
    }
    chapters.sort(function (a, b) { return a.no - b.no; });
    return {
      source: 'tapas', id: item.id, title: title,
      cover: (og && og.getAttribute('content')) || snap.og || item.cover || '',
      desc: String(snap.desc || '').slice(0, 1200),
      author: 'Tapas', genre: '', tags: [], url: item.url,
      ref: 'https://tapas.io/', chapters: chapters, more: false, chapterMode: 'native'
    };
  }
  async function tapasChapter(_detail, chapter) {
    var snap = await renderSnap(chapter.url, 'chapter');
    var urls = [], seen = {};
    /* Tapas keeps the previous episode mounted after its auto-advance, and
       the page also carries avatars and related-series art. Scope to the
       requested episode's own .episode-unit and keep only /pc/ pages. */
    function add(u) {
      u = String(u || '').replace(/\\\//g, '/').replace(/\\u0026/gi, '&').replace(/&amp;/g, '&');
      /* Raw Tapas HTML stores lazy image URLs as \"https://us-a.tapas.io/pc/...\",
         so pull the real URL out before validating it. */
      var m = /https?:\/\/(?:us-a\.)?tapas\.io\/pc\/[^\s"'\\]+/i.exec(u);
      if (m) u = m[0];
      if (!/^https?:\/\/[^"'\s]+$/i.test(u)) return;
      if (!/tapas\.io\/pc\//i.test(u)) return;
      if (seen[u]) return;
      seen[u] = 1; urls.push(u);
    }
    var s = String(snap.html || '').replace(/\\\//g, '/').replace(/\\u0026/gi, '&');
    var epId = String(chapter.id || '').replace(/\D/g, '') ||
      ((/\/episode\/(\d+)/.exec(chapter.url || '') || [])[1] || '');
    var scope = null;
    try {
      var doc = new DOMParser().parseFromString(s, 'text/html');
      scope = epId ? doc.querySelector('[data-ep-id="' + epId + '"]') : null;
      if (!scope && epId) scope = doc.getElementById('episode-' + epId);
      if (!scope) scope = doc;
      Array.prototype.forEach.call(scope.querySelectorAll('img'), function (im) {
        add(im.getAttribute('data-src') || im.getAttribute('src') || '');
      });
    } catch (e) {}
    if (!urls.length) {
      (snap.readers || []).forEach(function (r) { add(r.s || r); });
      (snap.images || []).forEach(function (im) { add(im.s); });
    }
    if (!urls.length) throw new Error('Tapas returned no pages');
    return urls;
  }

  function tappyState(html) {
    var j = jsonAttr(html, '__NEXT_DATA__');
    return (j && j.props && j.props.initialState) || null;
  }
  function tappyCard(c) {
    return {
      source: 'tappytoon', id: String(c.slug || c.id || ''), title: cleanTitle(c.title) || 'Untitled',
      cover: String(c.coverImageUrl || c.thumbnailUrl || ''), desc: stripTags(c.longDescription || c.synopsis || ''),
      author: (c.authors || []).map(function (a) { return a.name || a; }).filter(Boolean).join(', '),
      tags: (c.genres || []).map(function (g) { return g.name || g; }).filter(Boolean),
      url: 'https://www.tappytoon.com/en/book/' + enc(String(c.slug || c.id || '')),
      ref: 'https://www.tappytoon.com/', adult: !!c.isMature
    };
  }
  async function tappyCatalog(q) {
    /* Tappytoon search is client-side only; the initialState of the discover
       page carries the catalogue. Filter locally instead of trusting the
       ?keyword= route, which renders an empty shell. */
    var snap = await renderSnap('https://www.tappytoon.com/en/comics/discover', 'catalog');
    var st = tappyState(snap.html || '');
    var comics = (st && st.entities && st.entities.comics) || {};
    var list = Object.keys(comics).map(function (k) { return tappyCard(comics[k]); });
    if (q) {
      var needle = q.toLowerCase();
      list = list.filter(function (it) { return it.title.toLowerCase().indexOf(needle) >= 0; });
    }
    return list.filter(function (x) { return x.id; }).slice(0, 48);
  }
  async function tappyDetail(item) {
    var snap = await renderSnap(item.url, 'detail');
    var st = tappyState(snap.html || '');
    if (!st) throw new Error('Tappytoon returned no metadata');
    var comics = st.entities.comics || {};
    var cid = String(item.id);
    var c = Object.keys(comics).map(function (k) { return comics[k]; }).filter(function (x) {
      return String(x.slug || '') === cid || String(x.id || '') === cid;
    })[0] || Object.keys(comics).map(function (k) { return comics[k]; })[0];
    if (!c) throw new Error('Tappytoon title missing');
    var chapters = Object.keys(st.entities.chapters || {}).map(function (k) { return st.entities.chapters[k]; }).filter(function (ch) {
      return !ch.comicId || String(ch.comicId) === String(c.id);
    }).map(function (ch) {
      var no = Number(ch.order);
      return {
        id: String(ch.id), no: isFinite(no) ? no : 1e9,
        title: ch.title || ('Episode ' + (isFinite(no) ? no + 1 : ch.id)),
        url: 'https://www.tappytoon.com/en/chapters/' + enc(String(ch.id)),
        lang: 'en', free: !!ch.isFree
      };
    });
    chapters.sort(function (a, b) { return a.no - b.no; });
    return {
      source: 'tappytoon', id: String(c.slug || item.id), title: cleanTitle(c.title) || item.title,
      cover: String(c.coverImageUrl || item.cover || ''), desc: stripTags(c.longDescription || c.synopsis || item.desc || ''),
      author: (c.authors || []).map(function (a) { return a.name || a; }).filter(Boolean).join(', '),
      genre: '', tags: (c.genres || []).map(function (g) { return g.name || g; }).filter(Boolean),
      url: item.url, ref: 'https://www.tappytoon.com/', chapters: chapters,
      more: false, chapterMode: 'native'
    };
  }
  async function tappyChapter(_detail, chapter) {
    var bodies = await readCapture(chapter.url, '/content-delivery/contents/manifest', 1, 32000);
    var manifest = bodies[0] && bodies[0].body;
    var files = (manifest && manifest.files) || [];
    var urls = files.sort(function (a, b) { return (a.sortKey || 0) - (b.sortKey || 0); })
      .map(function (f) { return f.url || ''; }).filter(Boolean);
    if (!urls.length) throw new Error('Tappytoon returned no pages');
    return urls;
  }

  async function nativeLoad(append) {
    var req = ++state.req;
    var p = providerById(state.source);
    if (!p) return;
    if (state.ctl) { try { state.ctl.abort(); } catch (e) {} }
    var ctl = new AbortController();
    state.ctl = ctl;
    state.loading = true;
    state.more = false;
    var page = append ? (state.page || 1) + 1 : 1;
    if (!append) { state.items = []; state.offset = 0; }
    paintBody();
    try {
      var list = null, more = false;
      if (p.catalog) {
        try {
          if (state.adultMode) {
            var got = await p.catalog({ q: state.q, genre: state.genre, tab: state.tab, page: page });
            list = (got && got.items) || got || [];
            more = !!(got && got.more);
          } else {
            list = await p.catalog(state.q);
          }
        } catch (e) { list = null; }
      }
      if (!list) {
        var url = state.q && p.search ? p.search(state.q) : p.home;
        var snap = await nativeSnapshot(p, url, 'catalog');
        list = parseNativeCatalog(snap, p);
      }
      if (req !== state.req) return;
      list = list.filter(ratingAllowed);
      if (state.q && !p.catalog) {
        var q = state.q.toLowerCase();
        var hit = list.filter(function (it) { return it.title.toLowerCase().indexOf(q) >= 0; });
        if (hit.length) list = hit;
      }
      state.items = append ? state.items.concat(list) : list;
      state.total = state.items.length;
      state.more = state.adultMode ? more : false;
      state.page = page;
    } catch (e) {
      if (req !== state.req) return;
      if (!append) { state.items = []; state.total = 0; }
      if (e && e.name === 'AbortError') return;
      toast(p.name + ' is unavailable');
    }
    state.loading = false;
    paintBody();
  }
  async function nativeDetail(item) {
    var p = providerById(item.source);
    if (!p) throw new Error('Unknown provider');
    if (p.detail) {
      try {
        var d0 = await p.detail(item);
        if (d0 && d0.chapters && d0.chapters.length) return d0;
      } catch (e) {}
    }
    var snap = await nativeSnapshot(p, item.url, 'detail');
    var d = parseNativeDetail(snap, item, p);
    if (!d.cover) d.cover = item.cover || '';
    return d;
  }
  async function resolveChapterPages(detail, chapter) {
    if (!detail || !chapter) return { pages: [], ref: '' };
    if (detail.source === 'md') {
      var j = await api('https://api.mangadex.org/at-home/server/' + chapter.id, 30000);
      var host = j.baseUrl || '';
      var hash = (j.chapter && j.chapter.hash) || '';
      var files = (j.chapter && (j.chapter.data || j.chapter.dataSaver)) || [];
      if (!host || !hash || !files.length) throw new Error('Chapter pages unavailable');
      return { pages: files.map(function (f) { return host + '/data/' + hash + '/' + f; }), ref: 'https://mangadex.org/' };
    }
    if (detail.source === 'wt') {
      var epUrl = chapter.url || wtSeriesUrlFrom(detail.url, chapter.no);
      var html = await page(epUrl, 30000);
      var doc = new DOMParser().parseFromString(html, 'text/html');
      var wUrls = $$('#_imageList img[data-url], .viewer_img img[data-url], img[data-url]', doc)
        .map(function (im) { return im.getAttribute('data-url'); })
        .filter(Boolean);
      if (!wUrls.length) throw new Error('Viewer images unavailable');
      return { pages: wUrls, ref: 'https://www.webtoons.com/' };
    }
    var p = providerById(detail.source);
    var urls = null;
    if (p && p.chapter) {
      try { urls = await p.chapter(detail, chapter); } catch (e0) { urls = null; }
    }
    if ((!urls || !urls.length) && p) {
      var snap = await nativeSnapshot(p, chapter.url, 'chapter');
      urls = parseNativeChapter(snap, p, chapter.url);
    }
    if (!urls || !urls.length) throw new Error('No pages found');
    return { pages: urls, ref: (p && p.ref) || detail.ref || '' };
  }

  async function queueReadingDownload(detail, chapter, preResolved) {
    if (!detail || !chapter) return false;
    var B = await base();
    var chNum = Number(chapter.no || chapter.chapter || 0) || undefined;
    var chLabel = detail.source === 'md'
      ? (chapter.chapter ? ('Chapter ' + chapter.chapter) : (chapter.title || 'Oneshot'))
      : (detail.source === 'wt' ? ('Episode ' + chapter.no) : (chapter.title || ('Chapter ' + (chNum || 1))));
    var fullTitle = String(detail.title || 'Reading') + ' \u00B7 ' + chLabel;
    toast('Resolving pages for ' + chLabel + '\u2026');
    var resolved = (preResolved && preResolved.pages && preResolved.pages.length)
      ? preResolved
      : await resolveChapterPages(detail, chapter);
    if (!resolved || !resolved.pages || !resolved.pages.length) {
      toast('No downloadable pages found for ' + chLabel);
      return false;
    }
    var adultFlag = !!(state.adultMode || isAdultSourceId(detail.source));
    var r = await fetch(B + '/api/dl/reading', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: fullTitle,
        seriesTitle: detail.title || 'Reading',
        source: detail.source || 'reading',
        readingSeriesId: String(detail.id || detail.url || ''),
        chapterId: String(chapter.id || chapter.url || ('ep-' + (chapter.no || 1))),
        chapterTitle: chLabel,
        cover: detail.cover || '',
        pages: resolved.pages,
        ref: resolved.ref || '',
        adult: adultFlag,
        season: 1,
        episode: chNum
      })
    });
    var j = await r.json().catch(function () { return null; });
    if (!j || !j.ok) {
      toast('Reading download failed: ' + ((j && j.error) || 'error'));
      return false;
    }
    toast('Added to ' + (adultFlag ? 'Private Downloads' : 'Downloads') + ' \u00B7 ' + chLabel);
    try { window.dispatchEvent(new CustomEvent('sb:dl-refresh')); } catch (e) {}
    return true;
  }

  function chapterListForDetail(d) {
    if (!d) return [];
    if (d.source === 'md') {
      return (d.chapters || []).map(function (c, idx) {
        return {
          key: c.id,
          no: Number(c.chapter) || (idx + 1),
          label: (c.chapter ? ('Ch. ' + c.chapter) : 'Oneshot') + (c.title ? (' \u00B7 ' + c.title) : ''),
          raw: c
        };
      });
    }
    if (d.source === 'wt') {
      return (d.episodes || []).map(function (ep) {
        return {
          key: 'ep:' + ep.no,
          no: Number(ep.no) || 1,
          label: 'Ep. ' + ep.no + (ep.title && ep.title !== ('Episode ' + ep.no) ? (' \u00B7 ' + ep.title) : ''),
          raw: ep
        };
      });
    }
    return (d.chapters || []).map(function (c, idx) {
      return {
        key: c.url || c.id || ('ch-' + idx),
        no: Number(c.no) || (idx + 1),
        label: c.title || ('Chapter ' + (c.no || (idx + 1))),
        raw: c
      };
    });
  }

  function openChapterDownloadPicker(d) {
    var items = chapterListForDetail(d);
    if (!items.length) { toast('Chapters are still loading.'); return; }
    var existing = $('#rdDlModal');
    if (existing) existing.remove();

    var prog = progressOf(d.source, d.id);
    var curNo = prog ? Number(prog.ep || 0) : 0;
    var selected = new Set();
    var activeTab = 0;
    var ranges = [];
    for (var i = 0; i < items.length; i += 100) {
      var chunk = items.slice(i, i + 100);
      ranges.push({ label: (i + 1) + '\u2013' + (i + chunk.length), slice: chunk });
    }

    var modal = document.createElement('div');
    modal.className = 'rd-dl-modal';
    modal.id = 'rdDlModal';
    modal.innerHTML =
      '<div class="rd-dl-card">' +
      '<div class="rd-dl-head"><div><h3>Download ' + esc(d.title) + '</h3><span>Select chapters for offline reading</span></div><button type="button" class="rd-dl-x" aria-label="Close">\u00D7</button></div>' +
      '<div class="rd-dl-tools">' +
      '<button type="button" class="rd-mini-btn" data-dl-all="1">Select All</button>' +
      '<button type="button" class="rd-mini-btn" data-dl-unread="1">Select Unread</button>' +
      '<button type="button" class="rd-mini-btn" data-dl-clear="1">Clear</button>' +
      '</div>' +
      '<div class="rd-dl-tabs" id="rdDlTabs"></div>' +
      '<div class="rd-dl-list" id="rdDlList"></div>' +
      '<div class="rd-dl-foot"><span id="rdDlCount">0 selected</span><div style="display:flex;gap:8px"><button type="button" class="rd-btn" id="rdDlCancel">Cancel</button><button type="button" class="rd-btn gold" id="rdDlGo" disabled>Download Selected</button></div></div>' +
      '</div>';
    document.body.appendChild(modal);

    var tabsEl = $('#rdDlTabs', modal);
    var listEl = $('#rdDlList', modal);
    var goBtn = $('#rdDlGo', modal);
    var cntEl = $('#rdDlCount', modal);

    function syncCount() {
      var n = selected.size;
      cntEl.textContent = n + ' selected';
      goBtn.disabled = n === 0;
      goBtn.textContent = n > 0 ? ('Download (' + n + ')') : 'Download Selected';
    }
    function paintList() {
      tabsEl.innerHTML = '';
      if (ranges.length > 1) {
        ranges.forEach(function (r, idx) {
          var tb = document.createElement('button');
          tb.type = 'button';
          tb.className = 'rd-dl-tab' + (idx === activeTab ? ' on' : '');
          tb.textContent = r.label;
          tb.onclick = function () { activeTab = idx; paintList(); };
          tabsEl.appendChild(tb);
        });
      }
      var curSlice = (ranges[activeTab] && ranges[activeTab].slice) || items;
      listEl.innerHTML = curSlice.map(function (item) {
        var chk = selected.has(item.key) ? ' checked' : '';
        return '<label class="rd-dl-row"><input type="checkbox" data-dl-key="' + esc(item.key) + '"' + chk + '><span>' + esc(item.label) + '</span></label>';
      }).join('');
      $$('input[data-dl-key]', listEl).forEach(function (inp) {
        inp.onchange = function () {
          var k = inp.getAttribute('data-dl-key');
          if (inp.checked) selected.add(k); else selected.delete(k);
          syncCount();
        };
      });
      syncCount();
    }

    $('[data-dl-all]', modal).onclick = function () {
      var curSlice = (ranges[activeTab] && ranges[activeTab].slice) || items;
      curSlice.forEach(function (x) { selected.add(x.key); });
      paintList();
    };
    $('[data-dl-unread]', modal).onclick = function () {
      items.forEach(function (x) {
        var done = (prog && (prog.chapterId === x.key || (curNo > 0 && x.no <= curNo)));
        if (!done) selected.add(x.key);
      });
      paintList();
    };
    $('[data-dl-clear]', modal).onclick = function () { selected.clear(); paintList(); };
    $('.rd-dl-x', modal).onclick = function () { modal.remove(); };
    $('#rdDlCancel', modal).onclick = function () { modal.remove(); };
    modal.onclick = function (ev) { if (ev.target === modal) modal.remove(); };
    goBtn.onclick = async function () {
      var picked = items.filter(function (x) { return selected.has(x.key); });
      modal.remove();
      toast('Queuing ' + picked.length + ' chapter' + (picked.length === 1 ? '' : 's') + ' for offline download\u2026');
      for (var j = 0; j < picked.length; j++) {
        try { await queueReadingDownload(d, picked[j].raw); } catch (e) {}
      }
    };
    paintList();
  }

  async function openNativeChapter(detail, chapter) {
    state.detail = detail;
    detail.chapters = detail.chapters || [];
    var idx = detail.chapters.findIndex(function (c) { return c.url === chapter.url; });
    var prev = idx > 0 ? {
      label: '‹ Prev',
      run: function () { openNativeChapter(detail, detail.chapters[idx - 1]); }
    } : null;
    var next = idx >= 0 && idx < detail.chapters.length - 1 ? {
      label: 'Next ›',
      run: function () { openNativeChapter(detail, detail.chapters[idx + 1]); }
    } : null;
    readerKey = chapter.url;
    readerShell(detail.title, chapter.title, prev, next, '', { detail: detail, chapter: chapter });
    saveProgress({
      source: detail.source, id: detail.id, title: detail.title, cover: detail.cover,
      desc: detail.desc, seriesUrl: detail.url, chapterId: chapter.url,
      chapterLabel: chapter.title, page: 0
    });
    try {
      var resolved = await resolveChapterPages(detail, chapter);
      readerImages(resolved.pages, resolved.ref);
    } catch (e) {
      var body = readerEl && $('#rdRBody', readerEl);
      if (body) body.innerHTML = '<div class="rd-empty" style="margin:60px auto;max-width:520px">This chapter could not be loaded natively from ' +
        esc(sourceName(detail.source)) + '.<br><span style="font-size:12px;color:#6f7681">No external browser is opened. Try another chapter or retry in a moment.</span><br><br>' +
        '<button class="rd-btn gold" type="button" id="rdRClose">Back to chapters</button></div>';
      var b = readerEl && $('#rdRClose', readerEl);
      if (b) b.onclick = function () { closeReader(); };
    }
  }


  var toastTimer = 0;
  function toast(msg) {
    var el = document.getElementById('rdToast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'rdToast';
      el.className = 'rd-toast';
      document.body.appendChild(el);
    }
    el.textContent = String(msg || '');
    el.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('on'); }, 2800);
  }

  /* ------------------------------------------------------------------ css */
  function style() {
    if (document.getElementById('sbReaderCss')) return;
    var s = document.createElement('style');
    s.id = 'sbReaderCss';
    s.textContent = [
      '.rd-shell{width:100%;max-width:none;margin:0;padding:4px 0 68px;animation:rdFadeUp .22s cubic-bezier(0.22,1,0.36,1) both}',
      '@keyframes rdFadeUp{from{opacity:0;transform:translate3d(0,8px,0)}to{opacity:1;transform:translate3d(0,0,0)}}',
      '.rd-head-glass{display:flex;flex-direction:column;gap:10px;margin:0 0 18px;padding:12px 16px;border-radius:20px;background:linear-gradient(155deg,rgba(16,20,34,.74),rgba(10,13,24,.84));border:1px solid rgba(255,255,255,.14);box-shadow:0 16px 40px rgba(0,0,0,.32),inset 0 1px 0 rgba(255,255,255,.14)}',
      '.rd-shell.rd-adult .rd-head-glass{background:linear-gradient(155deg,rgba(36,14,26,.82),rgba(14,10,20,.88));border-color:rgba(255,77,125,.26)}',
      '.rd-toolbar-r1{display:flex;align-items:center;gap:12px;flex-wrap:wrap;justify-content:space-between}',
      '.rd-title-compact{display:flex;align-items:center;gap:10px;flex:0 0 auto}',
      '.rd-title-compact h1{font-size:20px;line-height:1.1;letter-spacing:-.025em;margin:0;font-weight:850;white-space:nowrap}',
      '.rd-title-compact h1 em{font-style:normal;color:#f5c518}',
      '.rd-shell.rd-adult .rd-title-compact h1 em{color:#ff5c8a}',
      '.rd-mode-switch{display:inline-flex;gap:3px;padding:3px;border-radius:11px;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.12)}',
      '.rd-mode-switch button{border:0;background:transparent;color:#cbd5e1;font-weight:750;font-size:11.5px;padding:5px 11px;border-radius:8px;cursor:pointer;white-space:nowrap;transition:transform .16s cubic-bezier(0.22,1,0.36,1),background .16s ease-out,color .16s ease-out}',
      '.rd-mode-switch button:hover{color:#fff;background:rgba(255,255,255,.08)}',
      '.rd-mode-switch button.on{background:linear-gradient(135deg,#f5c518,#ff9f1c);color:#0b0c0f;box-shadow:0 4px 12px rgba(245,197,24,.22)}',
      '.rd-shell.rd-adult .rd-mode-switch button.on{background:linear-gradient(135deg,#ff4d7d,#d946ef);color:#fff}',
      '.rd-book-status-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:-4px 0 14px}',
      '.rd-book-status-pill{display:inline-flex;align-items:center;gap:6px;padding:5px 12px;border-radius:999px;font-size:11.5px;font-weight:700;color:#fcd34d;background:rgba(245,197,24,.10);border:1px solid rgba(245,197,24,.26);backdrop-filter:blur(12px)}',
      '.rd-book-stage{width:100%;min-height:100%;padding:78px 20px 110px;display:flex;flex-direction:column;align-items:center;gap:18px;box-sizing:border-box}',
      '.rd-book-stage.single-mode{justify-content:center;min-height:100%}',
      '.rd-pdf-page-slot{position:relative;display:flex;align-items:center;justify-content:center;background:rgba(16,20,30,.72);border:1px solid rgba(255,255,255,.10);border-radius:10px;box-shadow:0 20px 54px rgba(0,0,0,.62);overflow:hidden;min-height:240px}',
      '.rd-pdf-canvas{display:block;background:#fff;border-radius:8px}',
      '.rd-pdf-page-num{position:absolute;right:10px;bottom:8px;padding:3px 8px;border-radius:999px;font-size:10.5px;font-weight:750;color:#e2e8f0;background:rgba(8,10,16,.76);border:1px solid rgba(255,255,255,.12);pointer-events:none}',
      '.rd-book-loading{margin:110px auto;max-width:460px;padding:24px 26px;border-radius:20px;background:rgba(15,19,30,.90);border:1px solid rgba(255,255,255,.14);backdrop-filter:blur(22px);box-shadow:0 22px 60px rgba(0,0,0,.55);display:flex;flex-direction:column;gap:14px;color:#eef2fa}',
      '.rd-book-load-top{display:flex;align-items:center;gap:14px}',
      '.rd-book-loading b{display:block;font-size:14.5px;font-weight:800;margin-bottom:4px}',
      '.rd-book-loading span{display:block;font-size:12px;color:#94a3b8;font-variant-numeric:tabular-nums}',
      '.rd-book-prog-track{width:100%;height:6px;border-radius:999px;background:rgba(255,255,255,.10);overflow:hidden}',
      '.rd-book-prog-bar{display:block;height:100%;width:12%;border-radius:999px;background:linear-gradient(90deg,#f5c518,#ff9f1c);transition:width .2s ease}',
      '.rd-book-load-actions{display:flex;justify-content:flex-end}',
      '.rd-book-verify-btn{border:1px solid rgba(245,197,24,.45);background:linear-gradient(135deg,#f5c518,#ff9f1c);color:#0b0c0f;border-radius:999px;padding:4px 12px;font-size:11px;font-weight:800;cursor:pointer;margin-left:6px}',
      '.rd-book-verify-btn:hover{filter:brightness(1.06)}',
      '.rd-book-err-card{margin:96px auto;max-width:540px;padding:28px;border-radius:22px;background:linear-gradient(155deg,rgba(20,24,38,.92),rgba(10,12,20,.95));border:1px solid rgba(255,255,255,.15);backdrop-filter:blur(24px);box-shadow:0 26px 70px rgba(0,0,0,.66);text-align:center;color:#eef2fa}',
      '.rd-book-err-card h3{margin:0 0 8px;font-size:18px;font-weight:850}',
      '.rd-book-err-card p{margin:0 0 18px;font-size:13px;color:#94a3b8;line-height:1.55}',
      '.rd-book-err-actions{display:flex;gap:10px;justify-content:center;flex-wrap:wrap}',
      '.rd-book-alt-list{margin-top:16px;display:flex;flex-direction:column;gap:8px;text-align:left}',
      '.rd-book-alt-item{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 14px;border-radius:12px;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.10);color:#eef2fa;cursor:pointer;font-size:12.5px;text-align:left;transition:background .16s,border-color .16s}',
      '.rd-book-alt-item:hover{background:rgba(245,197,24,.12);border-color:rgba(245,197,24,.42)}',
      '.rd-page-jump{display:inline-flex;align-items:center;gap:5px}',
      '.rd-page-jump input{width:52px;padding:3px 6px;border-radius:8px;border:1px solid rgba(255,255,255,.16);background:rgba(8,10,18,.82);color:#fff;font-size:11.5px;font-weight:800;text-align:center;outline:none;font-variant-numeric:tabular-nums}',
      '.rd-page-jump input:focus{border-color:#f5c518}',
      '.rd-epub-wrap{max-width:740px;margin:0 auto;padding:82px 24px 96px;color:#e7ecf5;font-size:16.5px;line-height:1.78}',
      '.rd-epub-wrap h2{font-size:24px;margin:0 0 18px;color:#fff;letter-spacing:-.02em}',
      '.rd-epub-wrap p{margin:0 0 14px;color:#d6deec}',
      '.rd-toolbar-r2{display:flex;align-items:center;gap:8px;min-width:0}',
      '.rd-source{display:inline-flex;align-items:center;flex-wrap:wrap;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.11);border-radius:12px;padding:3px;gap:3px;min-width:0}',
      '.rd-source button{border:0;background:transparent;color:#cbd5e1;font-weight:700;font-size:12px;padding:6px 11px;border-radius:9px;cursor:pointer;white-space:nowrap;transition:transform .16s cubic-bezier(0.22,1,0.36,1),background .16s ease-out,color .16s ease-out}',
      '.rd-source button:hover{color:#fff;background:rgba(255,255,255,.08)}',
      '.rd-source button:active{transform:scale(.97)}',
      '.rd-source button.on{background:linear-gradient(135deg,#f5c518,#ff9f1c);color:#0b0c0f;box-shadow:0 4px 14px rgba(245,197,24,.24)}',
      '.rd-shell.rd-adult .rd-source button.on{background:linear-gradient(135deg,#ff4d7d,#d946ef);color:#fff;box-shadow:0 4px 16px rgba(255,77,125,.3)}',
      '.rd-source select{border:1px solid rgba(255,255,255,.12);background:rgba(12,15,24,.82);color:#eef2fa;font-weight:700;font-size:11.5px;padding:6px 10px;border-radius:9px;cursor:pointer;outline:none;max-width:155px}',
      '.rd-source select option{background:#121419;color:#eceef2}',
      '.rd-tabs{display:inline-flex;gap:3px;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.11);border-radius:11px;padding:3px;flex:0 0 auto}',
      '.rd-tabs button{border:0;background:transparent;color:#9aa0aa;font-weight:700;font-size:11.5px;padding:6px 11px;border-radius:8px;cursor:pointer;transition:background .16s ease-out,color .16s ease-out}',
      '.rd-tabs button.on{background:#2a1b1b;color:#ff8b7a;box-shadow:inset 0 0 0 1px #5c2b2b}',
      '.rd-adult-badge{border:1px solid #5a2424;background:#1c1111;color:#ff9a8b;border-radius:999px;padding:6px 11px;font-size:11px;font-weight:800;letter-spacing:.04em;text-transform:uppercase;flex:0 0 auto;white-space:nowrap}',
      '.rd-filters-inline{display:flex;align-items:center;gap:6px;flex:0 0 auto}',
      '.rd-filters-inline label{display:inline-flex;align-items:center;gap:6px;background:rgba(255,255,255,.045);border:1px solid rgba(255,255,255,.11);border-radius:10px;padding:5px 9px;font-size:10px;font-weight:800;color:#94a3b8;letter-spacing:.04em;text-transform:uppercase;white-space:nowrap}',
      '.rd-filters-inline select{background:transparent;border:0;color:#eceef2;font-size:12px;font-weight:650;outline:none;max-width:128px;cursor:pointer}',
      '.rd-filters-inline select option{background:#121419;color:#eceef2}',
      '.rd-filters-inline .rd-btn{padding:6px 11px;font-size:11.5px;border-radius:10px}',
      '.rd-show-cont-btn.hidden{display:none!important}',
      '.rd-search{flex:1 1 230px;max-width:360px;min-width:190px;display:flex;align-items:center;gap:6px;padding:4px 4px 4px 12px;border-radius:12px;background:rgba(8,10,18,.68);border:1px solid rgba(255,255,255,.14);transition:border-color .18s ease-out,box-shadow .18s ease-out}',
      '.rd-search:focus-within{border-color:rgba(245,197,24,.55);box-shadow:0 0 0 3px rgba(245,197,24,.12)}',
      '.rd-shell.rd-adult .rd-search:focus-within{border-color:rgba(255,77,125,.58);box-shadow:0 0 0 3px rgba(255,77,125,.14)}',
      '.rd-search input{flex:1;background:transparent;border:0;color:#fff;padding:5px 2px;font-size:13px;outline:none;min-width:0}',
      '.rd-btn{border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.06);color:#eef1f8;border-radius:10px;padding:7px 13px;font-size:12px;font-weight:750;cursor:pointer;white-space:nowrap;transition:transform .16s cubic-bezier(0.22,1,0.36,1),background .16s ease-out,border-color .16s ease-out}',
      '.rd-btn:hover{border-color:rgba(255,255,255,.26);background:rgba(255,255,255,.12);transform:translateY(-1px)}',
      '.rd-btn:active{transform:scale(.97)}',
      '.rd-btn.gold{background:linear-gradient(135deg,#f5c518,#ff9f1c);border-color:transparent;color:#0b0c0f;box-shadow:0 4px 14px rgba(245,197,24,.22)}',
      '.rd-shell.rd-adult .rd-btn.gold{background:linear-gradient(135deg,#ff4d7d,#d946ef);color:#fff;box-shadow:0 4px 16px rgba(255,77,125,.28)}',
      '.rd-btn.ghost{background:rgba(255,255,255,.045)}',
      '.rd-rating{display:inline-flex;gap:4px;flex:0 0 auto}',
      '.rd-rating button{border:1px solid rgba(255,255,255,.12);background:rgba(255,255,255,.045);color:#cbd5e1;border-radius:999px;padding:6px 11px;font-size:11.5px;font-weight:750;cursor:pointer;white-space:nowrap;transition:transform .16s cubic-bezier(0.22,1,0.36,1),background .16s ease-out,border-color .16s ease-out,color .16s ease-out}',
      '.rd-rating button:active{transform:scale(.97)}',
      '.rd-rating button.on{border-color:rgba(245,197,24,.48);color:#0b0c0f;background:linear-gradient(135deg,#f5c518,#ff9f1c)}',
      '.rd-chips{flex:1 1 auto;min-width:0;display:flex;align-items:center;gap:6px;flex-wrap:nowrap;overflow-x:auto;overflow-y:hidden;scrollbar-width:none;-ms-overflow-style:none;padding:2px 24px 2px 2px;mask-image:linear-gradient(90deg,#000 0%,#000 calc(100% - 28px),transparent 100%);-webkit-mask-image:linear-gradient(90deg,#000 0%,#000 calc(100% - 28px),transparent 100%)}',
      '.rd-chips::-webkit-scrollbar{display:none;width:0;height:0}',
      '.rd-chips button{flex:0 0 auto;border:1px solid rgba(255,255,255,.11);background:rgba(255,255,255,.05);color:#cbd5e1;border-radius:999px;padding:6px 12px;font-size:11.5px;font-weight:650;cursor:pointer;white-space:nowrap;transition:transform .16s cubic-bezier(0.22,1,0.36,1),background .16s ease-out,color .16s ease-out,border-color .16s ease-out}',
      '.rd-chips button:hover{border-color:rgba(255,255,255,.24);color:#fff;transform:translateY(-1px)}',
      '.rd-chips button:active{transform:scale(.97)}',
      '.rd-chips button.on{background:linear-gradient(135deg,#f5c518,#ff9f1c);border-color:transparent;color:#0b0c0f;font-weight:800}',
      '.rd-shell.rd-adult .rd-chips button.on{background:linear-gradient(135deg,#ff4d7d,#d946ef);color:#fff}',
      '.rd-sec{display:flex;align-items:center;justify-content:space-between;gap:14px;margin:0 0 12px}',
      '.rd-sec h2{font-size:17px;font-weight:800;letter-spacing:-.015em;margin:0}',
      '.rd-sec .muted{color:#868e9f;font-size:12px}',
      '.rd-card-wrap{position:relative;display:flex;flex-direction:column;width:100%;min-width:0}',
      '.rd-card-dl{position:absolute;top:8px;right:8px;z-index:4;width:30px;height:30px;border-radius:50%;border:1px solid rgba(255,255,255,.22);background:rgba(10,14,24,.84);backdrop-filter:blur(10px);color:#f5c518;font-size:13px;font-weight:900;line-height:1;display:grid;place-items:center;cursor:pointer;box-shadow:0 6px 16px rgba(0,0,0,.45);transition:transform .16s cubic-bezier(0.22,1,0.36,1),background .16s ease-out,border-color .16s ease-out}',
      '.rd-card-dl:hover{background:linear-gradient(135deg,#f5c518,#ff9f1c);color:#0b0c0f;border-color:transparent;transform:scale(1.08)}',
      '.rd-shell.rd-adult .rd-card-dl{color:#ff80a8}',
      '.rd-shell.rd-adult .rd-card-dl:hover{background:linear-gradient(135deg,#ff4d7d,#d946ef);color:#fff}',
      '.rd-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(168px,1fr));gap:20px;align-items:start}',
      '.rd-card{display:flex;flex-direction:column;width:100%;align-items:stretch;text-align:left;border:0;background:transparent;color:inherit;cursor:pointer;padding:0;min-width:0;transition:transform .2s cubic-bezier(0.22,1,0.36,1)}',
      '.rd-card:hover{transform:translate3d(0,-5px,0)}',
      '.rd-card:active{transform:scale(.98)}',
      '.rd-cover{position:relative;display:block;width:100%;aspect-ratio:2/3;min-height:220px;border-radius:14px;overflow:hidden;background:linear-gradient(155deg,#191e30,#0e111c);border:1px solid rgba(255,255,255,.10);box-shadow:0 10px 24px rgba(0,0,0,.38);transition:border-color .18s ease-out,box-shadow .2s ease-out}',
      '.rd-cover img{position:relative;z-index:1;width:100%;height:100%;object-fit:cover;display:block;transition:transform .24s cubic-bezier(0.22,1,0.36,1),opacity .2s ease-out}',
      '.rd-cover-fallback{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:14px;text-align:center;gap:8px;background:radial-gradient(circle at 25% 20%,rgba(99,102,241,.28),transparent 60%),linear-gradient(155deg,#181f38,#0c101d);color:#f1f5f9;pointer-events:none}',
      '.rd-cover-fallback b{font-size:28px;font-weight:850;letter-spacing:.05em;color:#f5c518;line-height:1;height:auto;margin:0;white-space:nowrap;overflow:visible}',
      '.rd-cover-fallback span{font-size:10px;font-weight:750;letter-spacing:.12em;text-transform:uppercase;color:#94a3b8;line-height:1.25;height:auto;max-width:100%;overflow:hidden;text-overflow:ellipsis}',
      '.rd-card:hover .rd-cover img{transform:scale(1.04)}',
      '.rd-card:hover .rd-cover{border-color:rgba(245,197,24,.5);box-shadow:0 18px 36px rgba(0,0,0,.56),0 0 20px rgba(245,197,24,.14)}',
      '.rd-shell.rd-adult .rd-card:hover .rd-cover{border-color:rgba(255,77,125,.55);box-shadow:0 18px 36px rgba(0,0,0,.6),0 0 20px rgba(255,77,125,.2)}',
      '.rd-badge{position:absolute;left:8px;top:8px;z-index:2;background:rgba(8,10,16,.84);border:1px solid rgba(255,255,255,.14);border-radius:7px;padding:3px 7px;font-size:9.5px;font-weight:800;letter-spacing:.08em;color:#f5c518}',
      '.rd-badge.green{color:#41e88a;border-color:rgba(65,232,138,.32)}',
      '.rd-badge.native{color:#f5c518;border-color:rgba(245,197,24,.34)}',
      '.rd-badge.adult{color:#ff7fa3;border-color:rgba(255,77,125,.42)}',
      '.rd-card > b{display:block;font-size:13px;font-weight:750;line-height:1.35;height:18px;margin:8px 0 2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.rd-card > span:not(.rd-cover){display:block;color:#858d9e;font-size:11.5px;line-height:1.35;height:16px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.rd-skel .rd-cover{background:linear-gradient(110deg,#12151f 25%,#1e2434 45%,#12151f 65%);background-size:220% 100%;animation:rdShim 1.35s ease-in-out infinite}',
      '@keyframes rdShim{0%{background-position:100% 0}100%{background-position:-120% 0}}',
      '.rd-empty{color:#9199aa;padding:42px 16px;text-align:center;border:1px dashed rgba(255,255,255,.12);border-radius:20px;background:rgba(255,255,255,.025)}',
      '.rd-empty-sub{display:inline-block;margin-top:6px;font-size:12px;color:#788196}',
      '.rd-more{display:flex;justify-content:center;margin:26px 0 0}',
      '.rd-cont-wrap{margin:0 0 18px}',
      '.rd-row{display:flex;gap:14px;overflow-x:auto;padding:4px 0 12px;scrollbar-width:thin;scrollbar-color:rgba(255,255,255,.22) transparent}',
      '.rd-row::-webkit-scrollbar{height:5px}',
      '.rd-row::-webkit-scrollbar-track{background:transparent}',
      '.rd-row::-webkit-scrollbar-thumb{background:rgba(255,255,255,.2);border-radius:999px}',
      '.rd-row::-webkit-scrollbar-thumb:hover{background:rgba(255,255,255,.36)}',
      '.rd-row .rd-item{flex:0 0 132px}',
      '.rd-row .rd-cover{width:100%;aspect-ratio:2/3;min-height:196px}',
      '.rd-item{display:flex;flex-direction:column;width:100%;align-items:stretch;text-align:left;border:0;background:transparent;color:inherit;cursor:pointer;padding:0;min-width:0;transition:transform .28s cubic-bezier(0.22,1,0.36,1)}',
      '.rd-item:hover{transform:translateY(-4px)}',
      '.rd-item .rd-cover{position:relative;border-radius:12px;overflow:hidden;background:#14161b;border:1px solid rgba(255,255,255,.09)}',
      '.rd-item .rd-cover img{width:100%;height:100%;object-fit:cover;display:block}',
      '.rd-item > b{display:block;font-size:12.5px;font-weight:700;margin:8px 0 2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.rd-item > span:not(.rd-cover){display:block;color:#858d9e;font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.rd-detail{max-width:1200px;margin:0 auto;padding:4px 0 40px;animation:rdFadeUp .34s cubic-bezier(0.22,1,0.36,1) both}',
      '.rd-back{border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.06);backdrop-filter:blur(14px);color:#eef1f8;border-radius:12px;padding:9px 15px;font-size:12.5px;font-weight:750;cursor:pointer;margin:0 0 20px;transition:transform .2s cubic-bezier(0.22,1,0.36,1),background .2s ease}',
      '.rd-back:hover{background:rgba(255,255,255,.12);transform:translateY(-1px)}',
      '.rd-dhead{display:flex;gap:26px;align-items:flex-start;flex-wrap:wrap;margin:0 0 26px}',
      '.rd-dcover{flex:0 0 210px;max-width:210px;aspect-ratio:2/3;border-radius:18px;overflow:hidden;border:1px solid rgba(255,255,255,.12);box-shadow:0 22px 54px rgba(0,0,0,.55);background:#14161b}',
      '.rd-dcover img{width:100%;height:100%;object-fit:cover;display:block}',
      '.rd-dinfo{flex:1 1 420px;min-width:260px}',
      '.rd-dinfo h1{font-size:clamp(26px,3.4vw,42px);letter-spacing:-.03em;line-height:1.05;margin:0 0 8px}',
      '.rd-dinfo .by{color:#a8aeb9;font-size:13px;margin:0 0 12px}',
      '.rd-dmeta{display:flex;gap:7px;flex-wrap:wrap;margin:0 0 14px}',
      '.rd-dmeta span{border:1px solid rgba(255,255,255,.1);background:rgba(255,255,255,.05);backdrop-filter:blur(10px);color:#c2c9d6;border-radius:999px;padding:5px 11px;font-size:11px}',
      '.rd-desc{color:#b4bac4;font-size:13.5px;line-height:1.65;margin:0 0 18px;max-width:760px;max-height:150px;overflow:auto}',
      '.rd-dactions{display:flex;gap:9px;flex-wrap:wrap;margin:0 0 22px}',
      '.rd-chapbar{display:flex;gap:10px;align-items:center;justify-content:space-between;flex-wrap:wrap;margin:0 0 12px}',
      '.rd-chapbar h2{font-size:17px;margin:0}',
      '.rd-chapsearch{background:#11151f;border:1px solid rgba(255,255,255,.12);color:#e8eaee;border-radius:12px;padding:9px 12px;font-size:12.5px;outline:none;min-width:200px}',
      '.rd-chaps{border:1px solid rgba(255,255,255,.1);border-radius:20px;overflow:hidden;background:rgba(14,17,25,.84);backdrop-filter:blur(20px)}',
      '.rd-chap-row{display:flex;align-items:center;border-bottom:1px solid rgba(255,255,255,.06)}',
      '.rd-chap-row:last-child{border-bottom:0}',
      '.rd-chap{display:flex;align-items:center;gap:13px;flex:1 1 auto;min-width:0;text-align:left;border:0;background:transparent;color:inherit;padding:12px 16px;cursor:pointer;transition:background .16s ease}',
      '.rd-chap:hover{background:rgba(255,255,255,.06)}',
      '.rd-chap-dl{flex:0 0 auto;width:36px;height:36px;margin-right:10px;border-radius:10px;border:1px solid rgba(255,255,255,.12);background:rgba(255,255,255,.06);color:#eef1f8;font-size:14px;font-weight:800;cursor:pointer;display:grid;place-items:center;transition:background .18s ease,border-color .18s ease,color .18s ease}',
      '.rd-chap-dl:hover{background:rgba(245,197,24,.18);border-color:rgba(245,197,24,.55);color:#f5c518}',
      '.rd-dl-modal{position:fixed;inset:0;z-index:260;display:grid;place-items:center;padding:20px;background:rgba(4,6,12,.72);backdrop-filter:blur(14px)}',
      '.rd-dl-card{width:min(540px,94vw);max-height:82vh;display:flex;flex-direction:column;gap:12px;padding:18px;border-radius:22px;background:linear-gradient(155deg,rgba(18,22,34,.9),rgba(10,12,20,.94));border:1px solid rgba(255,255,255,.16);box-shadow:0 28px 80px rgba(0,0,0,.68);color:#eef1f8}',
      '.rd-dl-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px}',
      '.rd-dl-head h3{margin:0;font-size:17px}',
      '.rd-dl-head span{font-size:12px;color:#939bad}',
      '.rd-dl-x{width:32px;height:32px;border-radius:10px;border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.06);color:#eef1f8;font-size:18px;cursor:pointer}',
      '.rd-dl-tools,.rd-dl-tabs{display:flex;gap:6px;flex-wrap:wrap}',
      '.rd-dl-tab{border:1px solid rgba(255,255,255,.12);background:rgba(255,255,255,.05);color:#cbd5e1;border-radius:999px;padding:4px 10px;font-size:11.5px;font-weight:750;cursor:pointer}',
      '.rd-dl-tab.on{background:#f5c518;color:#0b0c0f;border-color:transparent}',
      '.rd-dl-list{flex:1 1 auto;overflow:auto;display:flex;flex-direction:column;gap:4px;max-height:46vh;padding-right:4px}',
      '.rd-dl-row{display:flex;align-items:center;gap:10px;padding:8px 10px;border-radius:10px;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.07);font-size:12.5px;cursor:pointer}',
      '.rd-dl-foot{display:flex;align-items:center;justify-content:space-between;gap:10px;padding-top:6px;border-top:1px solid rgba(255,255,255,.09);font-size:12px;color:#939bad}',
      '.rd-chap.current{background:rgba(245,197,24,.12)}',
      '.rd-chap .n{flex:0 0 78px;color:#f5c518;font-weight:800;font-size:12.5px;letter-spacing:.02em}',
      '.rd-chap .t{flex:1;min-width:0;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.rd-chap .g{flex:0 0 140px;color:#7d8698;font-size:11.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-align:right}',
      '.rd-chap .d{flex:0 0 92px;color:#6c7486;font-size:11px;text-align:right}',
      '.rd-chap .done{color:#2ee88a;font-size:12px;font-weight:800;flex:0 0 auto}',
      '.rd-loading{padding:40px 0;text-align:center;color:#8b919c;font-size:13px}',
      '.rd-spin{display:inline-block;width:18px;height:18px;border:2px solid rgba(255,255,255,.15);border-top-color:#f5c518;border-radius:50%;animation:rdSpin .8s linear infinite;vertical-align:-4px;margin-right:9px}',
      '@keyframes rdSpin{to{transform:rotate(360deg)}}',
      /* Auto-Hiding Floating Multi-Mode Reader Overlay & Chapter Drawer */
      '.rd-reader{position:fixed;inset:0;z-index:160;background:#080a10;display:flex;flex-direction:column;animation:rdIn .28s cubic-bezier(0.22,1,0.36,1) both;overflow:hidden}',
      '@keyframes rdIn{from{opacity:0;transform:scale(.99)}to{opacity:1;transform:none}}',
      '.rd-rbar{position:absolute;top:12px;left:16px;right:16px;z-index:14;display:flex;align-items:center;gap:10px;padding:9px 14px;border-radius:20px;background:rgba(12,15,24,.84);border:1px solid rgba(255,255,255,.12);backdrop-filter:blur(28px) saturate(180%);-webkit-backdrop-filter:blur(28px) saturate(180%);box-shadow:0 14px 40px rgba(0,0,0,.55);transition:opacity .28s ease,transform .34s cubic-bezier(0.22,1,0.36,1)}',
      '.rd-reader.hud-hidden .rd-rbar{opacity:0;transform:translate3d(0,-120%,0);pointer-events:none}',
      '.rd-rbar button,.rd-toolbar button{border:1px solid rgba(255,255,255,.11);background:rgba(255,255,255,.06);color:#eef1f8;border-radius:11px;min-width:36px;height:36px;font-size:13px;font-weight:750;line-height:1;cursor:pointer;padding:0 11px;transition:transform .2s cubic-bezier(0.22,1,0.36,1),background .18s ease,border-color .18s ease,color .18s ease}',
      '.rd-rbar button:hover,.rd-toolbar button:hover{background:rgba(255,255,255,.14);border-color:rgba(255,255,255,.22)}',
      '.rd-rbar button:disabled,.rd-toolbar button:disabled{opacity:.32;cursor:default}',
      '.rd-toolbar button.on{background:linear-gradient(135deg,#f5c518,#ff9f1c);color:#0b0c0f;border-color:transparent}',
      '.rd-rtitle{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}',
      '.rd-rtitle b{font-size:13.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.rd-rtitle span{font-size:11px;color:#939bad;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.rd-rpages{font-size:11.5px;font-weight:750;font-variant-numeric:tabular-nums;color:#d6dce8;padding:4px 10px;border-radius:999px;background:rgba(255,255,255,.07);white-space:nowrap}',
      '.rd-rbody{flex:1 1 auto;overflow:auto;-webkit-overflow-scrolling:touch;background:#080a10;position:relative}',
      /* Webtoon Vertical Continuous */
      '.rd-strip{margin:0 auto;padding:70px 0 96px;display:flex;flex-direction:column;align-items:center;transition:width .2s ease}',
      '.rd-strip img{display:block;width:100%;height:auto;background:#0d1018;min-height:120px}',
      '.rd-strip.fit-height img{width:auto;max-width:100%;max-height:92vh;object-fit:contain;margin-bottom:8px}',
      /* Single Page & 2-Page Spread Stage */
      '.rd-paged-stage{min-height:100%;display:flex;align-items:center;justify-content:center;padding:74px 20px 104px;position:relative}',
      '.rd-page-frame{display:flex;align-items:center;justify-content:center;gap:10px;max-width:100%;animation:rdPageSlide .28s cubic-bezier(0.22,1,0.36,1) both}',
      '@keyframes rdPageSlide{from{opacity:0;transform:translate3d(16px,0,0) scale(.985)}to{opacity:1;transform:translate3d(0,0,0) scale(1)}}',
      '.rd-page-frame img{display:block;border-radius:6px;background:#0d1018;box-shadow:0 18px 50px rgba(0,0,0,.65);transition:width .2s ease,max-height .2s ease}',
      '.rd-paged-stage.fit-width .rd-page-frame img{width:100%;height:auto;max-width:940px}',
      '.rd-paged-stage.fit-height .rd-page-frame img{max-height:calc(100vh - 150px);width:auto;max-width:96vw;object-fit:contain}',
      '.rd-paged-stage.mode-spread .rd-page-frame img{max-width:46vw;max-height:calc(100vh - 150px);width:auto;object-fit:contain}',
      '.rd-paged-stage.mode-spread.fit-width .rd-page-frame img{max-width:48vw;max-height:none;width:47vw;height:auto}',
      '.rd-nav-zone{position:fixed;top:76px;bottom:92px;width:20%;z-index:8;cursor:pointer;background:transparent;border:0;opacity:0}',
      '.rd-nav-zone.prev{left:0}',
      '.rd-nav-zone.next{right:0}',
      '.rd-strip img.rd-on,.rd-page-frame img.rd-on{opacity:1}',
      '.rd-strip img.rd-fail,.rd-page-frame img.rd-fail{min-height:220px;opacity:1}',
      '.rd-rend{max-width:820px;margin:0 auto;padding:24px 20px 110px;text-align:center;color:#939bad;font-size:13px}',
      '.rd-rend button{margin:12px 6px 0}',
      /* Floating Bottom Reader Toolbar */
      '.rd-toolbar{position:absolute;left:50%;bottom:18px;transform:translate3d(-50%,0,0);z-index:15;display:flex;align-items:center;gap:6px;flex-wrap:wrap;justify-content:center;max-width:calc(100vw - 24px);padding:8px 12px;border-radius:22px;background:rgba(12,15,24,.88);border:1px solid rgba(255,255,255,.14);backdrop-filter:blur(28px) saturate(180%);-webkit-backdrop-filter:blur(28px) saturate(180%);box-shadow:0 18px 48px rgba(0,0,0,.68);transition:opacity .28s ease,transform .34s cubic-bezier(0.22,1,0.36,1)}',
      '.rd-reader.hud-hidden .rd-toolbar{opacity:0;transform:translate3d(-50%,130%,0);pointer-events:none}',
      '.rd-tb-group{display:inline-flex;align-items:center;gap:4px;padding:3px;border-radius:12px;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.07)}',
      '.rd-tb-group button{height:30px;min-width:30px;padding:0 10px;font-size:11.5px;border:0;background:transparent}',
      '.rd-tb-sep{width:1px;height:20px;background:rgba(255,255,255,.12);margin:0 2px}',
      '.rd-zoom-lbl{font-size:11px;font-weight:800;font-variant-numeric:tabular-nums;color:#d6dce8;min-width:40px;text-align:center}',
      '.rd-page-scrub{display:inline-flex;align-items:center;gap:6px;padding:0 6px}',
      '.rd-page-scrub input{width:96px;accent-color:#f5c518;cursor:pointer}',
      /* Slide-Out Chapter Drawer */
      '.rd-drawer-bg{position:absolute;inset:0;z-index:20;background:rgba(6,8,14,.62);backdrop-filter:blur(10px);opacity:0;pointer-events:none;transition:opacity .26s ease}',
      '.rd-drawer-bg.open{opacity:1;pointer-events:auto}',
      '.rd-drawer{position:absolute;top:12px;right:12px;bottom:12px;width:min(360px,calc(100vw - 24px));z-index:22;display:flex;flex-direction:column;border-radius:24px;background:rgba(14,17,26,.94);border:1px solid rgba(255,255,255,.14);backdrop-filter:blur(28px) saturate(180%);-webkit-backdrop-filter:blur(28px) saturate(180%);box-shadow:-20px 0 60px rgba(0,0,0,.72);transform:translate3d(110%,0,0);transition:transform .38s cubic-bezier(0.22,1,0.36,1);overflow:hidden}',
      '.rd-drawer.open{transform:translate3d(0,0,0)}',
      '.rd-drawer-head{display:flex;align-items:center;justify-content:space-between;padding:16px 16px 12px;border-bottom:1px solid rgba(255,255,255,.08)}',
      '.rd-drawer-head b{font-size:15px;font-weight:850}',
      '.rd-drawer-search{margin:10px 14px;background:#0d1018;border:1px solid rgba(255,255,255,.12);color:#fff;border-radius:12px;padding:9px 12px;font-size:12.5px;outline:none}',
      '.rd-drawer-list{flex:1 1 auto;overflow-y:auto;padding:4px 10px 14px}',
      '.rd-drawer-item{display:flex;align-items:center;gap:10px;width:100%;text-align:left;border:1px solid transparent;background:transparent;color:#dce2ef;padding:10px 11px;border-radius:11px;font-size:12.5px;cursor:pointer;margin-bottom:4px;transition:background .16s ease,border-color .16s ease}',
      '.rd-drawer-item:hover{background:rgba(255,255,255,.06)}',
      '.rd-drawer-item.on{background:rgba(245,197,24,.14);border-color:rgba(245,197,24,.45);color:#f5c518;font-weight:750}',
      '.rd-drawer-item span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.rd-rprog{position:absolute;left:0;right:0;bottom:0;height:3px;background:rgba(255,255,255,.08);z-index:16}',
      '.rd-rprog i{display:block;height:100%;width:0%;background:linear-gradient(90deg,#f5c518,#2ee88a);transition:width .16s linear}',
      '.rd-toast{position:fixed;left:50%;bottom:28px;transform:translate(-50%,14px);z-index:260;background:rgba(20,24,35,.92);backdrop-filter:blur(22px) saturate(180%);border:1px solid rgba(255,255,255,.16);color:#f0f2f5;padding:11px 17px;border-radius:14px;font-size:12.5px;opacity:0;pointer-events:none;transition:opacity .24s ease,transform .28s cubic-bezier(0.22,1,0.36,1);max-width:88vw;text-align:center}',
      '.rd-toast.on{opacity:1;transform:translate(-50%,0)}',
      'body.rd-lock{overflow:hidden!important}',
      '.rd-cont-sec{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}',
      '.rd-cont-sec-l{display:flex;align-items:baseline;gap:10px}',
      '.rd-cont-actions{display:flex;align-items:center;gap:6px}',
      '.rd-mini-btn{border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.06);backdrop-filter:blur(14px);color:#cfd6e6;border-radius:999px;padding:5px 11px;font-size:11px;font-weight:700;cursor:pointer;transition:transform .2s cubic-bezier(0.22,1,0.36,1),background .2s,border-color .2s,color .2s}',
      '.rd-mini-btn:hover{background:rgba(255,255,255,.12);border-color:rgba(255,255,255,.26);color:#fff}',
      '.rd-mini-btn:active{transform:scale(.96)}',
      '.rd-mini-btn.danger:hover{background:rgba(255,92,114,.16);border-color:rgba(255,92,114,.46);color:#ff8fa0}',
      '.rd-item-wrap{position:relative;flex:0 0 140px;width:140px}',
      '.rd-item-wrap .rd-item{width:100%;margin:0}',
      '.rd-item-rm{position:absolute;top:6px;right:6px;z-index:4;width:24px;height:24px;border-radius:50%;border:1px solid rgba(255,255,255,.22);background:rgba(10,12,18,.78);backdrop-filter:blur(12px);color:#eef2fa;font-size:14px;line-height:1;display:grid;place-items:center;cursor:pointer;opacity:.84;transition:transform .2s cubic-bezier(0.22,1,0.36,1),background .2s,border-color .2s,opacity .2s}',
      '.rd-item-wrap:hover .rd-item-rm{opacity:1}',
      '.rd-item-rm:hover{background:rgba(255,92,114,.88);border-color:rgba(255,92,114,.95);color:#fff;transform:scale(1.08)}',
      '.rd-item-rm:active{transform:scale(.92)}',
      '.rd-search .ai-search-pill{display:inline-flex;align-items:center;gap:4px;padding:4px 9px;border-radius:999px;font-size:10px;font-weight:750;letter-spacing:.03em;color:#f5c518;background:rgba(245,197,24,.11);border:1px solid rgba(245,197,24,.26);backdrop-filter:blur(14px) saturate(165%);-webkit-backdrop-filter:blur(14px) saturate(165%);white-space:nowrap;flex:0 0 auto;pointer-events:none}',
      '@media(max-width:720px){.rd-hero{padding:14px 16px}.rd-grid{grid-template-columns:repeat(auto-fill,minmax(122px,1fr));gap:10px}.rd-paged-stage.mode-spread .rd-page-frame img{max-width:94vw}.rd-rbar{top:8px;left:8px;right:8px;padding:7px 10px}.rd-toolbar{bottom:10px;padding:6px 8px}.rd-tb-sep,.rd-page-scrub,.rd-search .ai-search-pill{display:none}}',
      '@media(prefers-reduced-motion:reduce){.rd-shell,.rd-detail,.rd-reader,.rd-page-frame,.rd-rbar,.rd-toolbar,.rd-drawer,.rd-card,.rd-cover img,.rd-item,.rd-btn,.rd-source button,.rd-chips button,.rd-mini-btn,.rd-item-rm,.rd-skel .rd-cover,.rd-spin,.rd-toast{animation:none!important;transition:none!important}}'
    ].join('\n');
    document.head.appendChild(s);
  }

  /* ----------------------------------------------------------------- paint */
  function optionHtml(list, value) {
    return list.map(function (o) {
      return '<option value="' + esc(o.c) + '"' + (o.c === value ? ' selected' : '') + '>' + esc(o.n) + '</option>';
    }).join('');
  }
  function modeSwitchHtml() {
    return '<div class="rd-mode-switch" role="tablist" aria-label="Reading library mode">' +
      '<button type="button" data-rd-libmode="manga" class="' + (state.mode !== 'books' ? 'on' : '') + '">Manga &amp; Comics</button>' +
      '<button type="button" data-rd-libmode="books" class="' + (state.mode === 'books' ? 'on' : '') + '">Books &amp; PDFs</button>' +
      '</div>';
  }
  function booksSourceBtnsHtml() {
    return activeBookSources().map(function (b) {
      return '<button data-rd-book-src="' + b.id + '" role="tab" aria-selected="' + (state.bookSource === b.id) +
        '" class="' + (state.bookSource === b.id ? 'on' : '') + '">' + esc(b.name) + '</button>';
    }).join('');
  }
  function shellHtml() {
    var native = isNativeSource(state.source);
    var isBooks = state.mode === 'books';
    var safeList = safeProviders();
    var quickNative = safeList.slice(0, 4);
    var moreNative = safeList.slice(4);
    var nativeOpts = moreNative.map(function (p) {
      return '<option value="' + p.id + '"' + (state.source === p.id ? ' selected' : '') + '>' + esc(p.name) + '</option>';
    }).join('');
    var placeholder = isBooks
      ? 'Search books, authors, PDF/EPUB...'
      : (state.source === 'md' ? 'Search manga, manhwa, titles...'
        : state.source === 'wt' ? 'Search WEBTOON series...'
          : 'Search ' + sourceName(state.source) + '...');
    var langFilter = native
      ? '<label>Language<select id="rdLang" aria-label="Reading language" disabled><option>English</option></select></label>'
      : '<label>Language<select id="rdLang" aria-label="Reading language">' + optionHtml(LANGUAGES, state.lang) + '</select></label>';
    if (state.adultMode) {
      var ap = providerById(state.source) || ADULT_PROVIDERS[0];
      var srcBtns = isBooks ? booksSourceBtnsHtml() : ADULT_PROVIDERS.map(function (x) {
        return '<button data-rd-source="' + x.id + '" role="tab" aria-selected="' + (state.source === x.id) +
          '" class="' + (state.source === x.id ? 'on' : '') + '">' + esc(x.name) + '</button>';
      }).join('');
      var tabBtns = isBooks ? '' : (ap.tabs || []).map(function (t) {
        return '<button type="button" data-rd-tab="' + t.c + '" class="' + (state.tab === t.c ? 'on' : '') + '">' + esc(t.n) + '</button>';
      }).join('');
      return '<div class="rd-shell rd-adult">' +
        '<div class="rd-head-glass">' +
          '<div class="rd-toolbar-r1">' +
            '<div class="rd-title-compact"><h1>18+ <em>Reading</em></h1>' + modeSwitchHtml() + '</div>' +
            '<div class="rd-source" role="tablist">' + srcBtns + '</div>' +
            '<form class="rd-search" id="rdForm" data-scoped-search="adult-reading">' +
              '<input id="rdSearch" type="search" autocomplete="off" placeholder="' + esc(placeholder) + '" value="' + esc(state.q) + '">' +
              '<button class="rd-btn gold" type="submit">Search</button>' +
            '</form>' +
          '</div>' +
          '<div class="rd-toolbar-r2">' +
            (tabBtns ? '<div class="rd-tabs" role="group" aria-label="Catalogue">' + tabBtns + '</div>' : '') +
            '<div class="rd-filters-inline">' +
              (isBooks ? '<span class="rd-badge adult" style="position:static">Private Books</span>' : langFilter) +
              '<button type="button" class="rd-btn ghost" id="rdReset">Reset</button>' +
              '<button type="button" class="rd-btn ghost rd-show-cont-btn hidden" id="rdShowContBtn" data-rd-show-cont="1">Continue</button>' +
              '<span class="rd-adult-badge">18+</span>' +
            '</div>' +
            '<div class="rd-chips" id="rdChips"></div>' +
          '</div>' +
        '</div>' +
        '<div id="rdBody"></div></div>';
    }
    return '<div class="rd-shell" data-reading-mode="safe">' +
      '<div class="rd-head-glass">' +
        '<div class="rd-toolbar-r1">' +
          '<div class="rd-title-compact"><h1>Reading <em>Room</em></h1>' + modeSwitchHtml() + '</div>' +
          '<div class="rd-source" role="tablist" aria-label="Reading sources">' +
            (isBooks ? booksSourceBtnsHtml() : (
              '<button data-rd-source="md" role="tab" aria-selected="' + (state.source === 'md') + '" class="' + (state.source === 'md' ? 'on' : '') + '">MangaDex</button>' +
              '<button data-rd-source="wt" role="tab" aria-selected="' + (state.source === 'wt') + '" class="' + (state.source === 'wt' ? 'on' : '') + '">WEBTOON</button>' +
              quickNative.map(function (p) {
                return '<button data-rd-source="' + p.id + '" role="tab" aria-selected="' + (state.source === p.id) + '" class="' + (state.source === p.id ? 'on' : '') + '">' + esc(p.name) + '</button>';
              }).join('') +
              '<select id="rdSourceSel" aria-label="More reading sources"><option value="">More…</option>' + nativeOpts + '</select>'
            )) +
          '</div>' +
          '<form class="rd-search" id="rdForm" data-scoped-search="reading">' +
            '<input id="rdSearch" type="search" autocomplete="off" placeholder="' + esc(placeholder) + '" value="' + esc(state.q) + '">' +
            '<button class="rd-btn gold" type="submit">Search</button>' +
          '</form>' +
        '</div>' +
        '<div class="rd-toolbar-r2">' +
          (isBooks
            ? ('<div class="rd-filters-inline"><span class="rd-empty-sub" style="margin:0;color:#cbd5e1">PDF Room · PDF Drive · OceanofPDF · ReadAnyBook · Native PDF.js Reader</span><button type="button" class="rd-btn ghost" id="rdReset">Reset</button></div><div class="rd-chips" id="rdChips"></div>')
            : ('<div class="rd-rating" role="group" aria-label="Reading filter">' +
                '<button data-rd-rating="safe" class="' + (state.rating === 'safe' ? 'on' : '') + '">All ages</button>' +
                '<button data-rd-rating="teen" class="' + (state.rating === 'teen' ? 'on' : '') + '">Teen</button>' +
              '</div>' +
              '<div class="rd-filters-inline">' +
                langFilter +
                '<label>' + (state.source === 'md' ? 'Type' : 'Format') + '<select id="rdType" aria-label="Title type"' + (native ? ' disabled' : '') + '>' + optionHtml(typesForSource(), state.type) + '</select></label>' +
                '<button type="button" class="rd-btn ghost" id="rdReset">Reset</button>' +
                '<button type="button" class="rd-btn ghost rd-show-cont-btn hidden" id="rdShowContBtn" data-rd-show-cont="1">Continue</button>' +
              '</div>' +
              '<div class="rd-chips" id="rdChips"></div>')) +
        '</div>' +
      '</div>' +
      '<div id="rdBody"></div></div>';
  }

  function genreChips() {
    if (state.mode === 'books') {
      if (!state.adultMode && (state.bookSource === 'all' || state.bookSource === 'pdfroom')) {
        return BOOK_NORMAL_CATS;
      }
      return [];
    }
    if (state.adultMode) {
      var ap = providerById(state.source);
      return [{ g: '', n: 'All genres' }].concat((ap && ap.genres) || []);
    }
    if (state.source === 'md') {
      var list = MD_TAGS ? MD_GENRES.filter(function (g) {
        return MD_TAGS.some(function (t) { return t.n.toLowerCase() === g.toLowerCase(); });
      }) : [];
      return [{ g: '', n: 'All genres' }].concat(list.map(function (g) { return { g: g, n: g }; }));
    }
    if (state.source === 'wt') {
      return [{ g: '', n: 'All genres' }].concat(WT_GENRES.map(function (g) { return { g: g.s, n: g.n }; }));
    }
    return [];
  }
  function paintChips() {
    var box = root && $('#rdChips', root);
    if (!box) return;
    var list = genreChips();
    var activeVal = state.mode === 'books' ? (state.bookCategory || '') : state.genre;
    box.innerHTML = list.map(function (g) {
      return '<button type="button" data-rd-genre="' + esc(g.g) + '" class="' + (activeVal === g.g ? 'on' : '') + '">' + esc(g.n) + '</button>';
    }).join('');
  }

  /* Local MiniLM reranking for the Reading catalogue. The engine stays
     strictly partitioned: general Reading only ever touches the safe index,
     while the 18+ vault searches its own isolated index. */
  function readAiKey(it) {
    if (!it) return '';
    return String(it.source || '') + ':' + String(it.id || it.url || it.title || '');
  }
  async function readAiRank(q, items, isolated) {
    if (!q || !window.SBAI || typeof window.SBAI.searchText !== 'function') return null;
    var candidates = (items || []).slice(0, 160);
    if (!candidates.length) return null;
    var hits = [];
    try {
      hits = await window.SBAI.searchText(q, {
        partition: isolated ? 'isolated' : 'safe',
        scope: isolated ? 'read18' : 'read',
        candidates: candidates,
        limit: 40
      });
    } catch (e) { return null; }
    if (!Array.isArray(hits) || !hits.length) return null;
    var seen = {}, out = [];
    hits.forEach(function (h) {
      var k = readAiKey(h);
      if (!k || seen[k]) return;
      seen[k] = 1;
      var base = candidates.filter(function (x) { return readAiKey(x) === k; })[0] || h;
      out.push(Object.assign({}, base, {
        match: h.match || base.match,
        score: h.score,
        aiHit: true
      }));
    });
    candidates.forEach(function (it) {
      var k = readAiKey(it);
      if (!k || seen[k]) return;
      seen[k] = 1;
      out.push(it);
    });
    return out;
  }

  function coverFallbackHtml(title, label, visible) {
    var words = String(title || 'SB').trim().split(/\s+/).filter(Boolean);
    var mono = ((words[0] ? words[0][0] : 'S') + (words[1] ? words[1][0] : (words[0] && words[0][1] ? words[0][1] : 'B'))).toUpperCase();
    return '<span class="rd-cover-fallback" style="display:' + (visible ? 'flex' : 'none') + '">' +
      '<b>' + esc(mono) + '</b>' +
      '<span>' + esc(label || 'Reading') + '</span>' +
      '</span>';
  }
  function coverImgHtml(rawUrl, ref, title, label) {
    var proxied = rawUrl ? img(rawUrl, ref) : '';
    if (!proxied) return coverFallbackHtml(title, label, true);
    return '<img loading="lazy" decoding="async" src="' + esc(proxied) + '" alt="' + esc(title) + '" ' +
      'onload="if(this.naturalWidth<=2){this.style.display=\'none\';var f=this.nextElementSibling;if(f&&f.classList.contains(\'rd-cover-fallback\'))f.style.display=\'flex\';}" ' +
      'onerror="this.style.display=\'none\';var f=this.nextElementSibling;if(f&&f.classList.contains(\'rd-cover-fallback\'))f.style.display=\'flex\';">' +
      coverFallbackHtml(title, label, false);
  }
  function cardHtml(it) {
    var isBook = !!(it._isBook || isBookSource(it.source));
    var native = !isBook && isNativeSource(it.source);
    var badge = isBook
      ? ((it.format || 'PDF') + ' · ' + sourceShort(it.source))
      : (it.source === 'md' ? 'MD' : it.source === 'wt' ? (it.adult ? '18+' : 'WT') : sourceShort(it.source));
    var sub = isBook
      ? [it.author || sourceName(it.source), it.genre || it.format || 'PDF'].filter(Boolean).join(' · ')
      : it.source === 'md'
        ? [it.year, it.status, (it.tags || []).slice(0, 2).join(' · ')].filter(Boolean).join(' · ')
        : it.source === 'wt'
          ? (it.genre || it.author || 'WEBTOON')
          : [sourceName(it.source), it.adult ? '18+' : 'English'].filter(Boolean).join(' · ');
    if (isBook) {
      return '<div class="rd-card-wrap" data-rd-book-card="1">' +
        '<button class="rd-card" type="button" data-rd-open="' + it.source + ':' + esc(it.id) + '">' +
        '<span class="rd-cover">' + coverImgHtml(it.cover, it.ref || nativeRef(it.source), it.title, sourceName(it.source)) +
        '<span class="rd-badge native">' + esc(badge) + '</span></span>' +
        '<b>' + esc(it.title) + '</b><span>' + esc(sub || ' ') + '</span></button>' +
        '<button class="rd-card-dl" type="button" data-rd-dl-card="' + it.source + ':' + esc(it.id) + '" title="Download ' + esc(it.format || 'PDF') + '" aria-label="Download ' + esc(it.title) + '">\u2193</button>' +
        '</div>';
    }
    return '<button class="rd-card" type="button" data-rd-open="' + it.source + ':' + esc(it.id) + '">' +
      '<span class="rd-cover">' + coverImgHtml(it.cover, it.ref || nativeRef(it.source), it.title, sourceName(it.source)) +
      '<span class="rd-badge' + (it.source === 'wt' ? ' green' : native ? ' native' : '') + '">' + esc(badge) + '</span>' +
      (it.match ? '<span class="rd-match">' + esc(it.match) + '</span>' : '') + '</span>' +
      '<b>' + esc(it.title) + '</b><span>' + esc(sub || ' ') + '</span></button>';
  }
  function skeletonHtml(n) {
    var out = '';
    for (var i = 0; i < n; i++) out += '<div class="rd-card rd-skel"><span class="rd-cover"></span><b>&nbsp;</b><span>&nbsp;</span></div>';
    return out;
  }
  function historyRow() {
    /* General Reading never surfaces an adult title, cover or source, even
       from the continue-reading shelf. Collapses cleanly with zero whitespace
       when hidden or empty. */
    var list = visibleHistory();
    if (!list.length || isContinueHidden()) return '';
    return '<section class="rd-cont-wrap" aria-label="Continue reading">' +
      '<div class="rd-sec rd-cont-sec">' +
      '<div class="rd-cont-sec-l"><h2>Continue reading</h2><span class="muted">' + list.length + ' title' + (list.length === 1 ? '' : 's') + '</span></div>' +
      '<div class="rd-cont-actions">' +
      '<button type="button" class="rd-mini-btn" data-rd-hide-cont="1" title="Hide Continue Reading shelf">Hide</button>' +
      '<button type="button" class="rd-mini-btn danger" data-rd-clear-cont="1" title="Clear all Continue Reading items">Clear All</button>' +
      '</div></div>' +
      '<div class="rd-row">' + list.map(function (h) {
        var key = h.source + ':' + h.id;
        return '<div class="rd-item-wrap">' +
          '<button class="rd-item-rm" type="button" data-rd-rm-hist="' + esc(key) + '" aria-label="Remove ' + esc(h.title) + ' from Continue Reading" title="Remove">×</button>' +
          '<button class="rd-item" type="button" data-rd-hist="' + esc(key) + '">' +
          '<span class="rd-cover">' + coverImgHtml(h.cover, nativeRef(h.source), h.title, sourceName(h.source)) + '</span>' +
          '<b>' + esc(h.title) + '</b><span>' + esc(h.chapterLabel || ('Episode ' + (h.ep || ''))) + '</span></button></div>';
      }).join('') + '</div></section>';
  }

  function paintBody() {
    var body = root && $('#rdBody', root);
    if (!body) return;
    if (state.view === 'detail') { paintDetail(body); return; }
    syncContinueToggle();
    var isBooks = state.mode === 'books';
    var native = !isBooks && isNativeSource(state.source);
    var label = isBooks ? sourceName(state.bookSource || 'all') : sourceName(state.source);
    var head = isBooks ? '' : historyRow();
    if (state.loading && !state.items.length) {
      body.innerHTML = head + '<div class="rd-sec"><h2>' + esc(label + ' catalogue') + '</h2><span class="muted">Loading · ' + esc(isBooks ? 'Books & PDFs' : (native ? 'English' : langLabel(state.lang))) + '</span></div><div class="rd-grid">' + skeletonHtml(12) + '</div>';
      return;
    }
    if (!state.items.length) {
      var blockedSrcObj = isBooks && (state.bookSources || []).filter(function (s) { return s && s.blocked; })[0];
      var blockedId = (isBooks && (state.bookBlockedSource || (blockedSrcObj && blockedSrcObj.id))) || '';
      var filtered = !!(state.q || state.genre || state.type || (!isBooks && !native && state.lang !== 'en'));
      var why = blockedId
        ? (esc(sourceName(blockedId)) + ' needs a quick in-app Cloudflare check')
        : isBooks
          ? (state.q ? ('No books matched "' + esc(state.q) + '" right now.') : 'No books returned from ' + esc(label) + ' right now.')
          : (state.q
            ? 'Nothing matched that search' + (native ? ' on ' + esc(label) : ' in ' + esc(langLabel(state.lang))) + '.'
            : native
              ? 'No titles are visible on ' + esc(label) + ' right now.'
              : 'No ' + esc(langLabel(state.lang)) + ' titles for this filter yet.');
      var subHint = blockedId
        ? 'Click Verify Source in App to complete the 1-tap check, then your catalog will load automatically.'
        : isBooks
          ? 'Try All Books, PDF Room, PDF Drive, or search a title (some mirrors apply Cloudflare checks).'
          : (native ? 'Try the search above or pick another provider.' : 'Try another language, type or genre.');
      body.innerHTML = head + '<div class="rd-empty">' + why +
        '<br><span class="rd-empty-sub">' + subHint + '</span>' +
        '<div class="rd-more" style="gap:8px">' +
        (blockedId ? '<button class="rd-btn gold" type="button" data-rd-verify-book="' + esc(blockedId) + '">Verify Source in App</button>' : '') +
        '<button class="rd-btn' + (blockedId ? '' : ' gold') + '" type="button" data-rd-retry="1">Retry</button>' +
        (isBooks && state.bookSource !== 'all' ? '<button class="rd-btn" type="button" data-rd-book-fallback-all="1">Show All Books</button>' : '') +
        (filtered ? '<button class="rd-btn" type="button" data-rd-reset="1">Reset filters</button>' : '') + '</div>' +
        '</div>';
      return;
    }
    var heading;
    if (isBooks) {
      heading = state.q
        ? ('Book Results for “' + esc(state.q) + '”')
        : ((state.adultMode ? '18+ ' : '') + (state.bookSource === 'all' ? 'Books & PDFs' : sourceName(state.bookSource)) + ' · Library');
    } else if (state.q) heading = 'Results for “' + esc(state.q) + '”';
    else if (state.source === 'md') heading = ['Popular on MangaDex', state.type ? typeLabel(state.type) : '', esc(state.genre || ''), state.lang !== 'en' ? langLabel(state.lang) : ''].filter(Boolean).join(' · ');
    else if (state.source === 'wt') heading = ['WEBTOON', state.type === 'canvas' ? 'Canvas' : 'Originals', esc(state.genre || ''), WT_LOCALES[state.lang] ? langLabel(state.lang) : 'English'].filter(Boolean).join(' · ');
    else heading = esc(label + ' · English catalogue' + (state.genre ? ' · ' + state.genre : ''));
    var aiKeyNow = state.source + '|' + state.q + '|' + (state.adultMode ? '18' : 'safe') + '|' +
      state.items.length + '|' + String((state.items[0] && (state.items[0].id || state.items[0].url)) || '');
    var shown = state.items, aiOk = false;
    if (state.q && !state.loading) {
      if (state.aiFor === aiKeyNow && Array.isArray(state.aiItems)) {
        shown = state.aiItems;
        aiOk = true;
      } else if (state.aiPending !== aiKeyNow) {
        state.aiPending = aiKeyNow;
        readAiRank(state.q, state.items, !!state.adultMode).then(function (ranked) {
          if (state.aiPending !== aiKeyNow) return;
          state.aiPending = '';
          state.aiFor = aiKeyNow;
          state.aiItems = ranked || null;
          if (ranked && root && state.view === 'browse') paintBody();
        });
      }
    }
    var statusHtml = '';
    if (isBooks && Array.isArray(state.bookSources) && state.bookSources.length) {
      var badSrcs = state.bookSources.filter(function (s) { return s && !s.ok; });
      if (badSrcs.length && state.items.length) {
        var verifyBtns = badSrcs.filter(function (s) { return s.blocked && s.verifyUrl; }).map(function (s) {
          return '<button type="button" class="rd-book-verify-btn" data-rd-verify-book="' + esc(s.id) + '">Verify ' + esc(sourceName(s.id)) + ' in App</button>';
        }).join('');
        var badNames = badSrcs.map(function (s) { return sourceName(s.id); }).join(', ');
        statusHtml = '<div class="rd-book-status-row"><span class="rd-book-status-pill">' +
          esc(badNames) + ' temporarily unreachable — showing other sources</span>' + verifyBtns + '</div>';
      }
    }
    body.innerHTML = head +
      '<div class="rd-sec"><h2>' + heading + '</h2>' +
      (aiOk ? '<span class="ai-smart-badge" title="Local all-MiniLM-L6-v2 semantic reranking">\u2726 AI Smart Search</span>' : '') +
      '<span class="muted">' + (state.total ? state.total + ' titles' : shown.length + ' titles') + '</span></div>' +
      statusHtml +
      '<div class="rd-grid">' + shown.map(cardHtml).join('') + '</div>' +
      (state.loading ? '<div class="rd-loading"><span class="rd-spin"></span>Loading more</div>' : '') +
      (state.more ? '<div class="rd-more"><button class="rd-btn" type="button" id="rdMore">Load more</button></div>' : '');
    var more = $('#rdMore', body);
    if (more) more.onclick = function () {
      if (state.loading) return;
      if (state.mode === 'books') booksLoad(true);
      else if (state.source === 'md') mdLoad(true);
      else if (state.source === 'wt') toast('Open a genre on WEBTOON for the full list');
      else nativeLoad(true);
    };
  }

  /* ---------------------------------------------------------------- detail */
  function detailUnit(d) {
    return d.source === 'md' || isNativeSource(d.source) ? 'Chapters' : 'Episodes';
  }
  function detailActions() {
    var d = state.detail;
    if (!d) return '';
    var native = isNativeSource(d.source);
    var prog = progressOf(d.source, d.id);
    var label = '';
    if (prog && prog.chapterLabel && (d.source === 'md' || native)) label = 'Continue · ' + prog.chapterLabel;
    if (prog && prog.ep && d.source === 'wt') label = 'Continue · Episode ' + prog.ep;
    return '<div class="rd-dactions">' +
      (label ? '<button class="rd-btn gold" type="button" data-rd-continue="1">' + esc(label) + '</button>' : '') +
      '<button class="rd-btn" type="button" data-rd-first="1">' + (d.source === 'wt' ? 'Read episode 1' : 'Read first chapter') + '</button>' +
      '<button class="rd-btn" type="button" data-rd-dl="1">\u2193 Download</button>' +
      '</div>';
  }
  async function queueBookDownload(d, fmt) {
    try {
      var B = await base();
      var chosen = String(fmt || d.format || 'PDF').toLowerCase() === 'epub' ? 'epub' : 'pdf';
      var r = await fetch(withToken(B + '/api/dl/book'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: d.title,
          author: d.author || '',
          url: d.url,
          source: d.source,
          format: chosen,
          cover: d.cover || '',
          ref: d.ref || d.url,
          adult: !!state.adultMode || !!d.adult
        })
      });
      var j = await r.json();
      if (!j || !j.ok) throw new Error((j && j.error) || 'Failed to queue book');
      toast('Downloading ' + chosen.toUpperCase() + ' · ' + d.title + (state.adultMode ? ' (Private Downloads)' : ''));
    } catch (e) {
      toast('Book download failed: ' + String((e && e.message) || e));
    }
  }
  var bookSession = null;
  var bookKeyHandler = null;
  function cleanupBookSession() {
    if (bookKeyHandler) {
      document.removeEventListener('keydown', bookKeyHandler);
      bookKeyHandler = null;
    }
    if (!bookSession) return;
    bookSession.active = false;
    try { if (bookSession.ctl) bookSession.ctl.abort(); } catch (e) {}
    try { if (bookSession.observer) bookSession.observer.disconnect(); } catch (e) {}
    if (Array.isArray(bookSession.renderTasks)) {
      bookSession.renderTasks.forEach(function (t) { try { if (t && t.cancel) t.cancel(); } catch (e) {} });
    }
    if (bookSession.pdfDoc) {
      try { bookSession.pdfDoc.destroy(); } catch (e) {}
    }
    bookSession = null;
  }

  function renderBookErrorCard(body, d, chosen, offlineInfo, errMsg) {
    if (!body) return;
    body.innerHTML =
      '<div class="rd-book-err-card" id="rdBookError">' +
      '<h3>Could not load “' + esc(d.title || 'Book') + '”</h3>' +
      '<p>' + esc(errMsg || 'The upstream source did not return a verified PDF or EPUB file.') + '</p>' +
      '<div class="rd-book-err-actions">' +
      '<button class="rd-btn gold" type="button" id="rdBookRetry">Retry</button>' +
      (chosen === 'epub' ? '<button class="rd-btn" type="button" id="rdTryPdf">Try PDF Format</button>' : '') +
      (!offlineInfo ? '<button class="rd-btn" type="button" id="rdBookAltSrc">Try Alternate Source</button>' : '') +
      '</div>' +
      '<div class="rd-book-alt-list" id="rdBookAltList"></div>' +
      '</div>';
    var retryBtn = $('#rdBookRetry', body);
    if (retryBtn) retryBtn.onclick = function () { openBookInApp(d, chosen, offlineInfo); };
    var pdfBtn = $('#rdTryPdf', body);
    if (pdfBtn) pdfBtn.onclick = function () { openBookInApp(d, 'pdf', offlineInfo); };
    var altBtn = $('#rdBookAltSrc', body);
    if (altBtn) altBtn.onclick = async function () {
      altBtn.disabled = true;
      altBtn.textContent = 'Searching alternate sources…';
      var listBox = $('#rdBookAltList', body);
      try {
        var B = await base();
        var q = String(d.title || '').replace(/\([^)]*\)/g, '').trim();
        var url = withToken(B + '/api/books/browse?source=all&q=' + enc(q) + '&page=1&adult=' + ((state.adultMode || d.adult) ? '1' : '0'));
        var r = await withTimeout(fetch(url, { cache: 'no-store' }), 14000);
        var j = await r.json();
        var alts = (j && Array.isArray(j.items) ? j.items : []).filter(function (it) {
          return it && it.url && it.url !== d.url;
        }).slice(0, 6);
        if (!alts.length) {
          if (listBox) listBox.innerHTML = '<div class="rd-empty-sub">No alternate matches found for “' + esc(q) + '”.</div>';
          altBtn.textContent = 'No alternates found';
          return;
        }
        if (listBox) {
          listBox.innerHTML = alts.map(function (it, idx) {
            return '<button type="button" class="rd-book-alt-item" data-bk-alt="' + idx + '">' +
              '<span><b>' + esc(it.title) + '</b> · ' + esc(sourceName(it.source)) + '</span>' +
              '<span style="color:#f5c518;font-weight:800">Open →</span></button>';
          }).join('');
          $$('[data-bk-alt]', listBox).forEach(function (btn) {
            btn.onclick = function () {
              var picked = alts[parseInt(btn.getAttribute('data-bk-alt'), 10)];
              if (picked) openBookInApp(Object.assign({}, picked, { _isBook: true }), picked.format || 'pdf', null);
            };
          });
        }
        altBtn.textContent = 'Select Alternate Below';
      } catch (e) {
        if (listBox) listBox.innerHTML = '<div class="rd-empty-sub">' + esc((e && e.message) || 'Search failed') + '</div>';
        altBtn.disabled = false;
        altBtn.textContent = 'Try Alternate Source';
      }
    };
  }

  function renderChaptersBook(body, d, chosen, offlineInfo, chapters) {
    if (!body || !readerEl) return;
    var chIdx = 0;
    var fontSize = (bookSession && bookSession.fontSize) || 17;
    var tb = $('#rdToolbar', readerEl);
    if (tb) {
      tb.style.display = 'flex';
      tb.innerHTML =
        '<div class="rd-tb-group" role="group" aria-label="Text size">' +
        '<button type="button" id="rdEpubFontDown" aria-label="Decrease font size">A−</button>' +
        '<span class="rd-zoom-lbl" id="rdEpubFontLbl">' + fontSize + 'px</span>' +
        '<button type="button" id="rdEpubFontUp" aria-label="Increase font size">A+</button>' +
        '</div>' +
        '<span class="rd-tb-sep"></span>' +
        '<div class="rd-tb-group" role="group" aria-label="Chapters">' +
        '<button type="button" id="rdEpubChPrev">‹ Prev</button>' +
        '<button type="button" id="rdEpubChNext">Next ›</button>' +
        '</div>';
    }
    var dbBtn = $('#rdDrawerBtn', readerEl);
    if (dbBtn) dbBtn.style.display = '';

    function showEpubChapter(idx) {
      if (idx < 0 || idx >= chapters.length || !readerEl) return;
      chIdx = idx;
      var ch = chapters[idx];
      var paragraphs = String(ch.text || '').split(/\n{2,}/).filter(Boolean).map(function (p) {
        return '<p>' + esc(p) + '</p>';
      }).join('');
      body.innerHTML = '<article class="rd-epub-wrap" style="font-size:' + fontSize + 'px"><h2>' + esc(ch.title || ('Chapter ' + (idx + 1))) + '</h2>' + paragraphs + '</article>';
      body.scrollTop = 0;
      var pg = $('#rdRPages', readerEl);
      if (pg) pg.textContent = 'Ch. ' + (idx + 1) + ' / ' + chapters.length;
      var bar = $('#rdRProg', readerEl);
      if (bar) bar.style.width = (((idx + 1) / Math.max(1, chapters.length)) * 100).toFixed(1) + '%';
      var prevBtn = $('#rdRPrev', readerEl);
      var nextBtn = $('#rdRNext', readerEl);
      var tbPrev = $('#rdEpubChPrev', readerEl);
      var tbNext = $('#rdEpubChNext', readerEl);
      [prevBtn, tbPrev].forEach(function (b) { if (b) { b.disabled = idx <= 0; b.onclick = function () { showEpubChapter(chIdx - 1); }; } });
      [nextBtn, tbNext].forEach(function (b) { if (b) { b.disabled = idx >= chapters.length - 1; b.onclick = function () { showEpubChapter(chIdx + 1); }; } });
      $$('#rdDrawerList .rd-drawer-item', readerEl).forEach(function (el, i) { el.classList.toggle('on', i === idx); });
    }

    var fd = $('#rdEpubFontDown', readerEl);
    var fu = $('#rdEpubFontUp', readerEl);
    var fl = $('#rdEpubFontLbl', readerEl);
    if (fd) fd.onclick = function () {
      fontSize = Math.max(13, fontSize - 2);
      if (bookSession) bookSession.fontSize = fontSize;
      if (fl) fl.textContent = fontSize + 'px';
      var art = $('.rd-epub-wrap', body);
      if (art) art.style.fontSize = fontSize + 'px';
    };
    if (fu) fu.onclick = function () {
      fontSize = Math.min(28, fontSize + 2);
      if (bookSession) bookSession.fontSize = fontSize;
      if (fl) fl.textContent = fontSize + 'px';
      var art = $('.rd-epub-wrap', body);
      if (art) art.style.fontSize = fontSize + 'px';
    };

    var listEl = $('#rdDrawerList', readerEl);
    if (listEl) {
      listEl.innerHTML = '';
      chapters.forEach(function (ch, idx) {
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'rd-drawer-item' + (idx === 0 ? ' on' : '');
        b.innerHTML = '<span>' + esc(ch.title || ('Chapter ' + (idx + 1))) + '</span>';
        b.onclick = function () { setChapterDrawer(false); showEpubChapter(idx); };
        listEl.appendChild(b);
      });
    }
    if (bookKeyHandler) document.removeEventListener('keydown', bookKeyHandler);
    bookKeyHandler = function (ev) {
      if (!readerEl || (ev.target && /input|textarea/i.test(ev.target.tagName))) return;
      if (ev.key === 'ArrowRight') { ev.preventDefault(); showEpubChapter(chIdx + 1); }
      else if (ev.key === 'ArrowLeft') { ev.preventDefault(); showEpubChapter(chIdx - 1); }
    };
    document.addEventListener('keydown', bookKeyHandler);
    showEpubChapter(0);
  }

  var NSFW_BOOK_RE = /(?:^|[^a-z0-9])(?:savita|savita[-_\s]*bhabhi|velamma|kirtu|miss[-_\s]*ritu|guddi|rosy|bhabhi|indian[-_\s]*porn|kamasutra|kama[-_\s]*sutra|erotica|erotic|smut|porn|porn[-_\s]*comics?|hentai|doujin|doujinshi|ecchi|xxx|nsfw|18\+|adult[-_\s]*only|bdsm|milf|incest|taboo|uncensored|playboy|penthouse|fetish|explicit[-_\s]*sex|sex[-_\s]*positions|sex[-_\s]*stories|naughty[-_\s]*or[-_\s]*nice|shamelessly|dark[-_\s]*erotica|incognitymous)(?:$|[^a-z0-9])/i;
  function isAdultBookEntry(it) {
    if (!it) return false;
    var rawUrl = String(it.url || '');
    var slug = String(it.slug || rawUrl).replace(/[-_/]+/g, ' ');
    var hay = [it.title, it.slug, slug, it.author, it.genre, it.desc, rawUrl, Array.isArray(it.tags) ? it.tags.join(' ') : ''].filter(Boolean).join(' ');
    return NSFW_BOOK_RE.test(hay);
  }
  var verifyingBookSource = false;
  async function verifyBookSource(srcId, isAuto) {
    if (verifyingBookSource) return;
    verifyingBookSource = true;
    var src = String(srcId || state.bookSource || 'oceanofpdf').toLowerCase();
    try {
      toast('Complete the quick check in the verification window to unlock ' + sourceName(src) + '.');
      var B = await base();
      var r = await fetch(withToken(B + '/api/books/verify?source=' + enc(src) + '&adult=' + (state.adultMode ? '1' : '0')), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: src, adult: state.adultMode ? 1 : 0 })
      });
      var j = await r.json();
      if (j && j.verified) {
        if (Array.isArray(j.items) && j.items.length > 0) {
          var filtered = j.items.filter(function (it) {
            return state.adultMode ? true : !isAdultBookEntry(it);
          }).map(function (it) {
            return Object.assign({}, it, { _isBook: true });
          });
          state.bookBlockedSource = '';
          state.bookVerifyUrl = '';
          state.loading = false;
          state.items = filtered;
          state.total = filtered.length;
          state.more = filtered.length >= 6;
          if (Array.isArray(state.bookSources)) {
            state.bookSources = state.bookSources.map(function (s) {
              return s && s.id === src ? Object.assign({}, s, { ok: true, blocked: false, verifyUrl: '', count: filtered.length, error: '' }) : s;
            });
          }
          toast(sourceName(src) + ' verified!');
          paintBody();
        } else {
          toast(sourceName(src) + ' verified! Loading books…');
          booksLoad(false);
        }
      } else if (j && j.headless) {
        if (!isAuto) toast(sourceName(src) + ' requires verification.');
      } else if (j && j.cancelled) {
        if (!isAuto) toast('Verification cancelled.');
      }
    } catch (e) {
      if (!isAuto) toast('Verification failed: ' + String((e && e.message) || e));
    } finally {
      verifyingBookSource = false;
    }
  }

  function formatMb(bytes) {
    var mb = (Number(bytes) || 0) / 1048576;
    return mb.toFixed(1) + ' MB';
  }

  async function openBookInApp(d, fmt, offlineInfo) {
    var chosen = String(fmt || d.format || 'PDF').toLowerCase();
    if (chosen !== 'epub' && chosen !== 'html') chosen = 'pdf';
    var B = (offlineInfo && offlineInfo.apiBase) ? String(offlineInfo.apiBase).replace(/\/+$/, '') : await base();
    readerKey = 'book:' + (d.id || d.url) + ':' + chosen;
    readerShell(
      d.title || 'Book Reader',
      (d.author ? d.author + ' · ' : '') + sourceName(d.source) + ' · ' + chosen.toUpperCase(),
      null,
      null,
      'Loading…',
      { book: d, offline: !!offlineInfo }
    );
    cleanupBookSession();
    var sess = {
      active: true,
      ctl: new AbortController(),
      pdfDoc: null,
      numPages: 0,
      page: 1,
      viewMode: lsGet('sb.book.view', 'scroll') === 'single' ? 'single' : 'scroll',
      zoom: 100,
      fitWidth: true,
      fontSize: 17,
      observer: null,
      renderTasks: [],
      renderedPages: new Set()
    };
    bookSession = sess;

    var tb = readerEl && $('#rdToolbar', readerEl);
    if (tb) tb.style.display = 'none';
    var dbBtn = readerEl && $('#rdDrawerBtn', readerEl);
    if (dbBtn) dbBtn.style.display = 'none';
    var rdl = readerEl && $('#rdRDownload', readerEl);
    if (rdl && !offlineInfo) {
      rdl.onclick = function () { queueBookDownload(d, chosen); };
    }
    var body = readerEl && $('#rdRBody', readerEl);
    if (!body) return;

    body.innerHTML =
      '<div class="rd-book-loading" id="bookReaderLoading">' +
      '<div class="rd-book-load-top"><span class="rd-spin"></span>' +
      '<div><b id="rdBookStatusTitle">Fetching book pages…</b>' +
      '<span id="rdBookStatusText">Resolving PDF link…</span></div></div>' +
      '<div class="rd-book-prog-track"><i class="rd-book-prog-bar" id="rdBookLoadBar"></i></div>' +
      '<div class="rd-book-load-actions"><button type="button" class="rd-btn ghost" id="rdBookCancel">Cancel</button></div>' +
      '</div>';
    var cancelBtn = $('#rdBookCancel', body);
    if (cancelBtn) cancelBtn.onclick = function () { closeReader(); };
    var setLoadStatus = function (msg, pct) {
      if (!sess.active || !readerEl) return;
      var stEl = $('#rdBookStatusText', body);
      if (stEl) stEl.textContent = msg;
      var barEl = $('#rdBookLoadBar', body);
      if (barEl && typeof pct === 'number' && isFinite(pct)) {
        barEl.style.width = Math.max(5, Math.min(100, Math.round(pct))) + '%';
      }
    };

    if (chosen === 'pdf') {
      try {
        var streamUrl = '';
        if (offlineInfo && offlineInfo.playUrl) {
          streamUrl = B + offlineInfo.playUrl;
          setLoadStatus('Opening offline PDF…', 65);
        } else {
          setLoadStatus('Resolving PDF link…', 10);
          var prepRes = await withTimeout(fetch(withToken(B + '/api/books/prepare'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: sess.ctl.signal,
            body: JSON.stringify({
              source: d.source || 'pdfroom',
              url: d.url || '',
              title: d.title || 'Book',
              format: 'pdf',
              adult: !!(state.adultMode || d.adult)
            })
          }), 16000);
          var prep = await prepRes.json();
          if (!sess.active || !readerEl) return;
          if (!prep || !prep.ok) throw new Error((prep && prep.error) || 'Failed to prepare book');

          if (!prep.ready) {
            var pollStart = Date.now();
            while (sess.active && readerEl && (Date.now() - pollStart) < 95000) {
              await new Promise(function (r) { setTimeout(r, 250); });
              if (!sess.active || !readerEl) return;
              var stRes = await withTimeout(fetch(withToken(B + '/api/books/status/' + enc(prep.jobId)), {
                cache: 'no-store',
                signal: sess.ctl.signal
              }), 8000);
              var st = await stRes.json();
              if (!sess.active || !readerEl) return;
              if (!st || !st.ok) throw new Error((st && st.error) || 'Book preparation failed');
              if (st.stage === 'error') throw new Error(st.error || 'Could not retrieve verified PDF');
              if (st.stage === 'resolving') {
                setLoadStatus('Resolving PDF link…', 15);
              } else if (st.stage === 'downloading') {
                if (st.totalBytes > 0) {
                  setLoadStatus('Downloading book: ' + formatMb(st.receivedBytes) + ' / ' + formatMb(st.totalBytes) + ' (' + st.percent + '%)', Math.max(18, st.percent * 0.9));
                } else if (st.receivedBytes > 0) {
                  setLoadStatus('Downloading book: ' + formatMb(st.receivedBytes) + '…', 45);
                } else {
                  setLoadStatus('Connecting to book mirror…', 20);
                }
              }
              if (st.ready || st.stage === 'ready') {
                prep = st;
                break;
              }
            }
            if (!prep.ready && prep.stage !== 'ready') {
              throw new Error('Book preparation timed out');
            }
          }

          if (prep.format === 'html' || prep.format === 'epub') {
            var chapApiUrl = prep.chaptersUrl
              ? withToken(B + prep.chaptersUrl)
              : withToken(B + '/api/books/epub?cacheId=' + enc(prep.jobId || prep.id));
            var chRes = await withTimeout(fetch(chapApiUrl, { cache: 'no-store', signal: sess.ctl.signal }), 20000);
            var chJson = await chRes.json();
            if (!sess.active || !readerEl) return;
            if (!chJson || !chJson.ok || !Array.isArray(chJson.chapters) || !chJson.chapters.length) {
              throw new Error((chJson && chJson.error) || 'Could not extract book chapters');
            }
            renderChaptersBook(body, d, prep.format, offlineInfo, chJson.chapters);
            return;
          }
          streamUrl = withToken(B + prep.streamUrl);
          setLoadStatus('Streaming PDF pages…', 92);
        }

        var pdfjs = await loadPdfJs();
        if (!sess.active || !readerEl) return;
        var cMapUrl = new URL('./vendor/pdfjs/cmaps/', window.location.href).href;
        var standardFontDataUrl = new URL('./vendor/pdfjs/standard_fonts/', window.location.href).href;
        var isLargeRange = !!(prep && Number(prep.bytes) > 6 * 1024 * 1024);
        var loadTask = pdfjs.getDocument({
          url: streamUrl,
          length: (prep && prep.bytes > 0) ? prep.bytes : undefined,
          rangeChunkSize: 524288,
          disableAutoFetch: isLargeRange,
          disableStream: isLargeRange,
          cMapUrl: cMapUrl,
          cMapPacked: true,
          standardFontDataUrl: standardFontDataUrl
        });
        loadTask.onProgress = function (prog) {
          if (!sess.active || !prog) return;
          if (prog.total > 0) {
            var p = Math.min(99, Math.round((prog.loaded / prog.total) * 100));
            setLoadStatus('Streaming PDF: ' + formatMb(prog.loaded) + ' / ' + formatMb(prog.total) + ' (' + p + '%)', Math.max(92, p));
          }
        };
        var pdfDoc = await loadTask.promise;
        if (!sess.active || !readerEl) { try { pdfDoc.destroy(); } catch (e) {} return; }
        sess.pdfDoc = pdfDoc;
        sess.numPages = pdfDoc.numPages || 1;
        sess.page = 1;

        // Wire top bar page indicator + quick jump
        var pgWrap = $('#rdRPages', readerEl);
        if (pgWrap) {
          pgWrap.innerHTML =
            '<span class="rd-page-jump">Page <input id="rdBookPageInput" type="number" min="1" max="' + sess.numPages + '" value="1" aria-label="Jump to page"> / ' + sess.numPages + '</span>';
        }
        if (tb) {
          tb.style.display = 'flex';
          tb.innerHTML =
            '<div class="rd-tb-group" role="group" aria-label="PDF layout">' +
            '<button type="button" data-bk-mode="scroll" class="' + (sess.viewMode === 'scroll' ? 'on' : '') + '">Continuous</button>' +
            '<button type="button" data-bk-mode="single" class="' + (sess.viewMode === 'single' ? 'on' : '') + '">Single Page</button>' +
            '</div>' +
            '<span class="rd-tb-sep"></span>' +
            '<div class="rd-tb-group" role="group" aria-label="Zoom">' +
            '<button type="button" data-bk-zoom="-15" aria-label="Zoom out">−</button>' +
            '<button type="button" id="rdBookZoomLbl" title="Reset to 100%">100%</button>' +
            '<button type="button" data-bk-zoom="15" aria-label="Zoom in">+</button>' +
            '<button type="button" id="rdBookFitWidth" class="on">Fit Width</button>' +
            '</div>' +
            '<span class="rd-tb-sep"></span>' +
            '<div class="rd-tb-group" role="group" aria-label="Page step">' +
            '<button type="button" id="rdBkPrev" aria-label="Previous page">‹</button>' +
            '<button type="button" id="rdBkNext" aria-label="Next page">›</button>' +
            '</div>';
        }

        // Populate outline drawer if PDF has bookmarks
        try {
          var outline = await pdfDoc.getOutline();
          if (outline && outline.length && dbBtn && readerEl) {
            dbBtn.style.display = '';
            var olList = $('#rdDrawerList', readerEl);
            if (olList) {
              olList.innerHTML = '';
              outline.slice(0, 120).forEach(function (entry) {
                var b = document.createElement('button');
                b.type = 'button';
                b.className = 'rd-drawer-item';
                b.innerHTML = '<span>' + esc(entry.title || 'Section') + '</span>';
                b.onclick = async function () {
                  setChapterDrawer(false);
                  try {
                    var dest = typeof entry.dest === 'string' ? await pdfDoc.getDestination(entry.dest) : entry.dest;
                    if (Array.isArray(dest) && dest[0]) {
                      var idx = await pdfDoc.getPageIndex(dest[0]);
                      goToBookPage(idx + 1);
                    }
                  } catch (e) {}
                };
                olList.appendChild(b);
              });
            }
          }
        } catch (e) {}

        function syncBookControls() {
          if (!readerEl || !sess.active) return;
          var inp = $('#rdBookPageInput', readerEl);
          if (inp && document.activeElement !== inp) inp.value = String(sess.page);
          var bar = $('#rdRProg', readerEl);
          if (bar) bar.style.width = ((sess.page / Math.max(1, sess.numPages)) * 100).toFixed(1) + '%';
          var pBtns = [$('#rdRPrev', readerEl), $('#rdBkPrev', readerEl)];
          var nBtns = [$('#rdRNext', readerEl), $('#rdBkNext', readerEl)];
          pBtns.forEach(function (b) { if (b) b.disabled = sess.page <= 1; });
          nBtns.forEach(function (b) { if (b) b.disabled = sess.page >= sess.numPages; });
          var zl = $('#rdBookZoomLbl', readerEl);
          if (zl) zl.textContent = sess.zoom + '%';
          var fw = $('#rdBookFitWidth', readerEl);
          if (fw) fw.classList.toggle('on', !!sess.fitWidth);
          $$('[data-bk-mode]', readerEl).forEach(function (b) {
            b.classList.toggle('on', b.getAttribute('data-bk-mode') === sess.viewMode);
          });
        }

        async function renderPdfPageToCanvas(pageNum, canvas, slot) {
          if (!sess.active || !sess.pdfDoc || !canvas) return;
          try {
            var page = await sess.pdfDoc.getPage(pageNum);
            if (!sess.active) return;
            var baseVp = page.getViewport({ scale: 1 });
            var availW = Math.max(320, (body.clientWidth || window.innerWidth || 960) - 56);
            var targetW = sess.fitWidth
              ? Math.min(availW, 920) * (sess.zoom / 100)
              : (baseVp.width * 1.35 * (sess.zoom / 100));
            var cssScale = Math.max(0.35, Math.min(4, targetW / baseVp.width));
            var vp = page.getViewport({ scale: cssScale });
            var dpr = Math.min(window.devicePixelRatio || 1, 2.5);
            canvas.width = Math.max(1, Math.floor(vp.width * dpr));
            canvas.height = Math.max(1, Math.floor(vp.height * dpr));
            canvas.style.width = Math.floor(vp.width) + 'px';
            canvas.style.height = Math.floor(vp.height) + 'px';
            if (slot) {
              slot.style.width = Math.floor(vp.width) + 'px';
              slot.style.minHeight = Math.floor(vp.height) + 'px';
            }
            var ctx = canvas.getContext('2d', { alpha: false });
            var task = page.render({
              canvasContext: ctx,
              viewport: vp,
              transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null
            });
            sess.renderTasks.push(task);
            await task.promise;
            sess.renderedPages.add(pageNum);
          } catch (err) {
            if (err && /RenderingCancelled/i.test(String(err.name || err.message || ''))) return;
          }
        }

        async function mountBookStage() {
          if (!sess.active || !readerEl) return;
          if (sess.observer) { try { sess.observer.disconnect(); } catch (e) {} sess.observer = null; }
          if (Array.isArray(sess.renderTasks)) {
            sess.renderTasks.forEach(function (t) { try { if (t && t.cancel) t.cancel(); } catch (e) {} });
            sess.renderTasks = [];
          }
          sess.renderedPages.clear();
          body.onscroll = null;

          if (sess.viewMode === 'single') {
            body.innerHTML =
              '<div class="rd-book-stage single-mode" id="rdBookStage">' +
              '<div class="rd-pdf-page-slot" data-page="' + sess.page + '">' +
              '<canvas class="rd-pdf-canvas" id="bookReaderCanvas" data-page="' + sess.page + '"></canvas>' +
              '<span class="rd-pdf-page-num">' + sess.page + ' / ' + sess.numPages + '</span>' +
              '</div></div>';
            body.scrollTop = 0;
            syncBookControls();
            var cvs = $('#bookReaderCanvas', body);
            var slot = $('.rd-pdf-page-slot', body);
            await renderPdfPageToCanvas(sess.page, cvs, slot);
            return;
          }

          var firstPage = await sess.pdfDoc.getPage(1);
          if (!sess.active) return;
          var fpVp = firstPage.getViewport({ scale: 1 });
          var availW = Math.max(320, (body.clientWidth || window.innerWidth || 960) - 56);
          var estW = Math.floor(sess.fitWidth ? Math.min(availW, 920) * (sess.zoom / 100) : (fpVp.width * 1.35 * (sess.zoom / 100)));
          var estH = Math.max(240, Math.floor((fpVp.height / Math.max(1, fpVp.width)) * estW));

          var slotsHtml = '';
          for (var p = 1; p <= sess.numPages; p++) {
            slotsHtml +=
              '<div class="rd-pdf-page-slot" id="rdPdfSlot-' + p + '" data-page="' + p + '" style="width:' + estW + 'px;min-height:' + estH + 'px">' +
              '<canvas class="rd-pdf-canvas" ' + (p === 1 ? 'id="bookReaderCanvas" ' : '') + 'data-page="' + p + '" width="' + estW + '" height="' + estH + '"></canvas>' +
              '<span class="rd-pdf-page-num">' + p + '</span>' +
              '</div>';
          }
          body.innerHTML = '<div class="rd-book-stage" id="rdBookStage">' + slotsHtml + '</div>';
          syncBookControls();

          var slots = $$('.rd-pdf-page-slot', body);
          if ('IntersectionObserver' in window) {
            sess.observer = new IntersectionObserver(function (entries) {
              entries.forEach(function (en) {
                if (!en.isIntersecting) return;
                var pn = parseInt(en.target.getAttribute('data-page'), 10);
                if (!pn || sess.renderedPages.has(pn)) return;
                var c = $('canvas', en.target);
                if (c) renderPdfPageToCanvas(pn, c, en.target);
              });
            }, { root: body, rootMargin: '420px 0px' });
            slots.forEach(function (sl) { sess.observer.observe(sl); });
          }

          var scrollTick = false;
          body.onscroll = function () {
            if (scrollTick || !sess.active) return;
            scrollTick = true;
            requestAnimationFrame(function () {
              scrollTick = false;
              if (!sess.active) return;
              var mid = body.scrollTop + (body.clientHeight * 0.35);
              var cur = sess.page;
              for (var i = 0; i < slots.length; i++) {
                if (slots[i].offsetTop <= mid) cur = i + 1;
                else break;
              }
              if (cur !== sess.page) {
                sess.page = cur;
                syncBookControls();
              }
            });
          };

          // Immediately render page 1 and page 2 without waiting for IntersectionObserver tick
          await renderPdfPageToCanvas(1, $('#bookReaderCanvas', body), $('#rdPdfSlot-1', body));
          if (sess.numPages >= 2 && sess.active) {
            var c2 = $('#rdPdfSlot-2 canvas', body);
            if (c2) renderPdfPageToCanvas(2, c2, $('#rdPdfSlot-2', body));
          }
        }

        async function goToBookPage(target) {
          if (!sess.active) return;
          var next = Math.max(1, Math.min(sess.numPages, parseInt(target, 10) || 1));
          sess.page = next;
          syncBookControls();
          if (sess.viewMode === 'single') {
            await mountBookStage();
          } else {
            var slot = $('#rdPdfSlot-' + next, body);
            if (slot) {
              body.scrollTo({ top: Math.max(0, slot.offsetTop - 72), behavior: 'smooth' });
              var c = $('canvas', slot);
              if (c && !sess.renderedPages.has(next)) await renderPdfPageToCanvas(next, c, slot);
            }
          }
        }

        var inp = $('#rdBookPageInput', readerEl);
        if (inp) {
          inp.onchange = function () { goToBookPage(inp.value); };
          inp.onkeydown = function (ev) { if (ev.key === 'Enter') { ev.preventDefault(); goToBookPage(inp.value); } };
        }
        [$('#rdRPrev', readerEl), $('#rdBkPrev', readerEl)].forEach(function (b) {
          if (b) b.onclick = function () { goToBookPage(sess.page - 1); };
        });
        [$('#rdRNext', readerEl), $('#rdBkNext', readerEl)].forEach(function (b) {
          if (b) b.onclick = function () { goToBookPage(sess.page + 1); };
        });
        $$('[data-bk-mode]', readerEl).forEach(function (b) {
          b.onclick = function () {
            var m = b.getAttribute('data-bk-mode') === 'single' ? 'single' : 'scroll';
            if (m === sess.viewMode) return;
            sess.viewMode = m;
            lsSet('sb.book.view', m);
            mountBookStage();
          };
        });
        $$('[data-bk-zoom]', readerEl).forEach(function (b) {
          b.onclick = function () {
            var dZoom = parseInt(b.getAttribute('data-bk-zoom'), 10) || 0;
            sess.zoom = Math.max(55, Math.min(220, sess.zoom + dZoom));
            sess.fitWidth = false;
            mountBookStage();
          };
        });
        var zReset = $('#rdBookZoomLbl', readerEl);
        if (zReset) zReset.onclick = function () {
          sess.zoom = 100;
          sess.fitWidth = true;
          mountBookStage();
        };
        var fwBtn = $('#rdBookFitWidth', readerEl);
        if (fwBtn) fwBtn.onclick = function () {
          sess.fitWidth = true;
          sess.zoom = 100;
          mountBookStage();
        };

        bookKeyHandler = function (ev) {
          if (!readerEl || !sess.active) return;
          if (ev.target && /input|textarea/i.test(ev.target.tagName)) return;
          if (ev.key === 'ArrowRight' || ev.key === 'PageDown') { ev.preventDefault(); goToBookPage(sess.page + 1); }
          else if (ev.key === 'ArrowLeft' || ev.key === 'PageUp') { ev.preventDefault(); goToBookPage(sess.page - 1); }
        };
        document.addEventListener('keydown', bookKeyHandler);

        await mountBookStage();
      } catch (e) {
        if (!sess.active || !readerEl) return;
        renderBookErrorCard(body, d, chosen, offlineInfo, String((e && e.message) || e));
      }
      return;
    }

    try {
      var epUrl = (offlineInfo && offlineInfo.id)
        ? withToken(B + '/api/books/epub?offlineId=' + enc(offlineInfo.id))
        : withToken(B + '/api/books/epub?source=' + enc(d.source || 'oceanofpdf') + '&url=' + enc(d.url || '') + '&format=' + enc(chosen) + '&title=' + enc(d.title || ''));
      var resp2 = await withTimeout(fetch(epUrl, { cache: 'no-store', signal: sess.ctl.signal }), 32000);
      var j = await resp2.json();
      if (!sess.active || !readerEl) return;
      if (!j || !j.ok || !Array.isArray(j.chapters) || !j.chapters.length) {
        throw new Error((j && j.error) || 'Could not extract EPUB chapters');
      }
      renderChaptersBook(body, d, chosen, offlineInfo, j.chapters);
    } catch (e) {
      if (!sess.active || !readerEl) return;
      renderBookErrorCard(body, d, chosen, offlineInfo, String((e && e.message) || e));
    }
  }
  function paintDetail(body) {
    var d = state.detail;
    if (!d) { state.view = 'browse'; paintBody(); return; }
    if (d._isBook || isBookSource(d.source)) {
      var fmts = Array.isArray(d.formats) && d.formats.length ? d.formats : [d.format || 'PDF'];
      body.innerHTML = '<div class="rd-detail"><button class="rd-back" type="button" id="rdBack">← Back to books</button>' +
        '<div class="rd-dhead"><div class="rd-dcover" style="position:relative">' + coverImgHtml(d.cover, d.ref || '', d.title, sourceName(d.source)) + '</div>' +
        '<div class="rd-dinfo"><h1>' + esc(d.title) + '</h1>' +
        '<p class="by">' + esc(d.author || sourceName(d.source)) + (d.genre ? ' · ' + esc(d.genre) : '') + '</p>' +
        '<div class="rd-dmeta">' + fmts.map(function (f) { return '<span>' + esc(f) + '</span>'; }).join('') +
        '<span>' + esc(sourceName(d.source)) + '</span>' + (state.adultMode ? '<span>Private</span>' : '') + '</div>' +
        (d.desc ? '<p class="rd-desc">' + esc(d.desc) + '</p>' : '') +
        '<div class="rd-dactions">' +
          '<button class="rd-btn gold" type="button" data-rd-book-read="' + esc(fmts[0]) + '">▶ Read ' + esc(fmts[0]) + ' In App</button>' +
          (fmts[1] ? '<button class="rd-btn" type="button" data-rd-book-read="' + esc(fmts[1]) + '">Read ' + esc(fmts[1]) + '</button>' : '') +
          fmts.map(function (f) {
            return '<button class="rd-btn" type="button" data-rd-book-dl="' + esc(f) + '">\u2193 Download ' + esc(f) + '</button>';
          }).join('') +
        '</div></div></div></div>';
      var bBack = $('#rdBack', body);
      if (bBack) bBack.onclick = function () { state.view = 'browse'; state.detail = null; paint(); };
      $$('[data-rd-book-read]', body).forEach(function (btn) {
        btn.onclick = function () { openBookInApp(d, btn.getAttribute('data-rd-book-read')); };
      });
      $$('[data-rd-book-dl]', body).forEach(function (btn) {
        btn.onclick = function () { queueBookDownload(d, btn.getAttribute('data-rd-book-dl')); };
      });
      return;
    }
    var native = isNativeSource(d.source);
    var tags = (d.tags || []).map(function (t) { return '<span>' + esc(t) + '</span>'; }).join('');
    body.innerHTML = '<div class="rd-detail"><button class="rd-back" type="button" id="rdBack">← Back to reading</button>' +
      '<div class="rd-dhead"><div class="rd-dcover" style="position:relative">' + coverImgHtml(d.cover, d.ref || nativeRef(d.source), d.title, sourceName(d.source)) + '</div>' +
      '<div class="rd-dinfo"><h1>' + esc(d.title) + '</h1>' +
      '<p class="by">' + esc(d.author || sourceName(d.source)) + (d.genre ? ' · ' + esc(d.genre) : '') + '</p>' +
      '<div class="rd-dmeta">' + (d.year ? '<span>' + esc(d.year) + '</span>' : '') + (d.status ? '<span>' + esc(d.status) + '</span>' : '') +
      '<span>' + esc(sourceName(d.source)) + '</span>' + (native ? '<span>English</span>' : '') + '</div>' +
      (d.desc ? '<p class="rd-desc">' + esc(d.desc) + '</p>' : '') +
      (tags ? '<div class="rd-dmeta">' + tags + '</div>' : '') +
      detailActions() + '</div></div>' +
      '<div class="rd-chapbar"><h2>' + detailUnit(d) + '</h2>' +
      '<input class="rd-chapsearch" id="rdChapSearch" type="search" placeholder="Filter ' + detailUnit(d).toLowerCase() + '..." /></div>' +
      '<div id="rdChapList"></div></div>';
    var back = $('#rdBack', body);
    if (back) back.onclick = function () { state.view = 'browse'; state.detail = null; paint(); };
    var first = $('[data-rd-first]', body);
    if (first) first.onclick = function () { openFirst(d); };
    var dlAll = $('[data-rd-dl]', body);
    if (dlAll) dlAll.onclick = function () { openChapterDownloadPicker(d); };
    var cont = $('[data-rd-continue]', body);
    if (cont) cont.onclick = function () { continueReading(d); };
    var filter = $('#rdChapSearch', body);
    if (filter) filter.oninput = function () { paintChapters(filter.value); };
    if (d.source === 'md') {
      if (!d.chapters) {
        $('#rdChapList', body).innerHTML = '<div class="rd-loading"><span class="rd-spin"></span>Loading chapters</div>';
        mdFeed(d, 0, false).then(function () {
          paintChapters('');
        }).catch(function () {
          $('#rdChapList', body).innerHTML = '<div class="rd-empty">Chapters could not be loaded. Try again in a moment.</div>';
        });
      } else paintChapters('');
    } else if (native) {
      paintChapters('');
    } else {
      paintChapters('');
    }
  }
  function paintChapters(filter) {
    var body = root && $('#rdBody', root);
    var host = body && $('#rdChapList', body);
    if (!host) return;
    var d = state.detail;
    var prog = progressOf(d.source, d.id);
    var f = String(filter || '').toLowerCase();
    if (d.source === 'md') {
      if (d.emptyFeed) {
        host.innerHTML = '<div class="rd-empty">No ' + esc(langLabel(d.feedLang || state.lang)) + ' chapters available.</div>';
        return;
      }
      var list = (d.chapters || []).filter(function (c) {
        if (!f) return true;
        return ('ch ' + c.chapter + ' ' + c.title + ' ' + c.group).toLowerCase().indexOf(f) >= 0;
      });
      host.innerHTML = '<div class="rd-chaps">' + list.slice(0, 400).map(function (c) {
        var label = c.chapter ? 'Ch. ' + c.chapter : 'Oneshot';
        var done = prog && prog.chapterId === c.id;
        return '<div class="rd-chap-row"><button class="rd-chap" type="button" data-rd-chap="' + esc(c.id) + '">' +
          '<span class="n">' + esc(label) + '</span><span class="t">' + esc(c.title || 'Chapter ' + c.chapter) + '</span>' +
          '<span class="g">' + esc((c.group ? c.group + ' · ' : '') + String(c.lang || 'en').toUpperCase()) + '</span><span class="d">' + esc(fmtDate(c.date)) + '</span>' +
          (done ? '<span class="done">✓</span>' : '') + '</button>' +
          '<button class="rd-chap-dl" type="button" data-rd-dl-chap="' + esc(c.id) + '" title="Download ' + esc(label) + '" aria-label="Download ' + esc(label) + '">\u2193</button></div>';
      }).join('') + '</div>' +
        (list.length > 400 ? '<div class="rd-loading">Showing the newest 400. Use the filter to find older chapters.</div>' : '') +
        (d.feedOffset < d.feedTotal ? '<div class="rd-more"><button class="rd-btn" type="button" id="rdMoreChap">Load older chapters</button></div>' : '');
      var more = $('#rdMoreChap', host);
      if (more) more.onclick = function () {
        more.disabled = true;
        more.textContent = 'Loading...';
        mdFeed(d, d.feedOffset || 0, true).then(function () { paintChapters(filter); }).catch(function () { more.disabled = false; more.textContent = 'Retry'; });
      };
    } else if (d.source === 'wt') {
      var eps = (d.episodes || []).filter(function (e) {
        if (!f) return true;
        return ('ep ' + e.no + ' ' + e.title).toLowerCase().indexOf(f) >= 0;
      });
      host.innerHTML = '<div class="rd-chaps">' + eps.map(function (e) {
        var done = prog && Number(prog.ep) === Number(e.no);
        return '<div class="rd-chap-row"><button class="rd-chap" type="button" data-rd-ep="' + e.no + '">' +
          '<span class="n">EP ' + e.no + '</span><span class="t">' + esc(e.title) + '</span>' +
          '<span class="g">WEBTOON</span><span class="d">' + esc(e.date || '') + '</span>' +
          (done ? '<span class="done">✓</span>' : '') + '</button>' +
          '<button class="rd-chap-dl" type="button" data-rd-dl-ep="' + e.no + '" title="Download EP ' + e.no + '" aria-label="Download EP ' + e.no + '">\u2193</button></div>';
      }).join('') + '</div>' +
        (d.more ? '<div class="rd-more"><button class="rd-btn" type="button" id="rdMoreEp">Load older episodes</button></div>' : '');
      var more = $('#rdMoreEp', host);
      if (more) more.onclick = function () {
        more.disabled = true;
        more.textContent = 'Loading...';
        wtMoreEpisodes(d).then(function () { paintChapters(filter); }).catch(function () { more.disabled = false; more.textContent = 'Retry'; });
      };
    } else {
      var chapters = (d.chapters || []).filter(function (c) {
        if (!f) return true;
        return ('ch ' + (c.no || '') + ' ' + (c.title || '')).toLowerCase().indexOf(f) >= 0;
      });
      if (!chapters.length) {
        host.innerHTML = '<div class="rd-empty">' +
          ((d.chapters && d.chapters.length) ? 'No chapters match that filter.' : 'No English chapters available.') +
          '</div>';
        return;
      }
      host.innerHTML = '<div class="rd-chaps">' + chapters.map(function (c) {
        var done = prog && (prog.chapterId === c.url || prog.chapterId === c.id);
        var no = c.no && c.no < 1e9 ? 'Ch. ' + c.no : 'Ch.';
        var t = String(c.title || '').replace(/^(?:chapter|ch\.?)\s*[\d.]+\s*[-:·]?\s*/i, '') || 'English release';
        return '<div class="rd-chap-row"><button class="rd-chap" type="button" data-rd-nchap="' + esc(c.url || c.id) + '">' +
          '<span class="n">' + esc(no) + '</span><span class="t">' + esc(t) + '</span>' +
          '<span class="g">EN</span><span class="d">' + esc(sourceShort(d.source)) + '</span>' +
          (done ? '<span class="done">✓</span>' : '') + '</button>' +
          '<button class="rd-chap-dl" type="button" data-rd-dl-nchap="' + esc(c.url || c.id) + '" title="Download ' + esc(no) + '" aria-label="Download ' + esc(no) + '">\u2193</button></div>';
      }).join('') + '</div>';
    }
    host.onclick = function (e) {
      var dlMd = e.target.closest('[data-rd-dl-chap]');
      if (dlMd && d.source === 'md') {
        e.stopPropagation();
        var cid = dlMd.getAttribute('data-rd-dl-chap');
        var chObj = (d.chapters || []).filter(function (c) { return c.id === cid; })[0];
        if (chObj) queueReadingDownload(d, chObj);
        return;
      }
      var dlWt = e.target.closest('[data-rd-dl-ep]');
      if (dlWt && d.source === 'wt') {
        e.stopPropagation();
        var eno = parseInt(dlWt.getAttribute('data-rd-dl-ep'), 10);
        var epObj = (d.episodes || []).filter(function (x) { return Number(x.no) === eno; })[0] || { no: eno, title: 'Episode ' + eno };
        queueReadingDownload(d, epObj);
        return;
      }
      var dlNat = e.target.closest('[data-rd-dl-nchap]');
      if (dlNat && isNativeSource(d.source)) {
        e.stopPropagation();
        var cu0 = dlNat.getAttribute('data-rd-dl-nchap');
        var nc0 = (d.chapters || []).filter(function (x) { return (x.url || x.id) === cu0; })[0];
        if (nc0) queueReadingDownload(d, nc0);
        return;
      }
      var b = e.target.closest('[data-rd-chap]');
      if (b && d.source === 'md') {
        var id = b.getAttribute('data-rd-chap');
        var ch = (d.chapters || []).filter(function (c) { return c.id === id; })[0];
        if (ch) openMdChapter(d, ch);
        return;
      }
      var epb = e.target.closest('[data-rd-ep]');
      if (epb && d.source === 'wt') {
        var no = parseInt(epb.getAttribute('data-rd-ep'), 10);
        var ep = (d.episodes || []).filter(function (x) { return Number(x.no) === no; })[0];
        if (ep) openWtChapter(d, ep);
        return;
      }
      var nb = e.target.closest('[data-rd-nchap]');
      if (nb && isNativeSource(d.source)) {
        var cu = nb.getAttribute('data-rd-nchap');
        var nc = (d.chapters || []).filter(function (x) { return (x.url || x.id) === cu; })[0];
        if (nc) openNativeChapter(d, nc);
      }
    };
  }

  function openFirst(d) {
    if (d.source === 'md') {
      if (!d.chapters || !d.chapters.length) { toast('Chapters are still loading'); return; }
      var ch = d.chapters[d.chapters.length - 1];
      openMdChapter(d, ch);
    } else if (d.source === 'wt') {
      var ep = { no: 1, title: 'Episode 1', url: wtSeriesUrlFrom(d.url, 1) };
      openWtChapter(d, ep);
    } else {
      if (!d.chapters || !d.chapters.length) { toast('No English chapters available.'); return; }
      openNativeChapter(d, d.chapters[0]);
    }
  }
  function continueReading(d) {
    var p = progressOf(d.source, d.id);
    if (!p) { openFirst(d); return; }
    if (d.source === 'md') {
      var ch = (d.chapters || []).filter(function (c) { return c.id === p.chapterId; })[0];
      if (ch) { openMdChapter(d, ch); return; }
      toast('Chapter list is still loading');
      if (d.chapters) { openFirst(d); return; }
      mdFeed(d, 0, false).then(function () { continueReading(d); }).catch(function () { openFirst(d); });
    } else if (d.source === 'wt') {
      var ep = (d.episodes || []).filter(function (e) { return Number(e.no) === Number(p.ep); })[0] ||
        { no: Number(p.ep) || 1, title: 'Episode ' + (p.ep || 1), url: wtSeriesUrlFrom(d.url, p.ep || 1) };
      openWtChapter(d, ep);
    } else {
      var nc = (d.chapters || []).filter(function (c) { return (c.url || c.id) === p.chapterId; })[0];
      if (nc) openNativeChapter(d, nc);
      else openFirst(d);
    }
  }
  function openFromHistory(key) {
    var parts = String(key || '').split(':');
    var source = parts[0];
    var id = parts.slice(1).join(':');
    var h = history().filter(function (x) { return x.source === source && x.id === id; })[0];
    if (!h) return;
    if (source === 'md') {
      state.detail = {
        source: 'md', id: h.id, title: h.title, cover: h.cover, desc: h.desc || '',
        tags: h.tags || [], year: h.year || '', status: h.status || '', author: h.author || ''
      };
    } else if (source === 'wt') {
      state.detail = {
        source: 'wt', id: h.id, title: h.title, cover: h.cover, desc: h.desc || '',
        tags: [], url: h.seriesUrl, episodes: [], more: false, page: 1
      };
    } else if (isNativeSource(source)) {
      state.detail = {
        source: source, id: h.id, title: h.title, cover: h.cover, desc: h.desc || '',
        tags: [], url: h.seriesUrl || '', ref: nativeRef(source), chapters: [], chapterMode: 'native'
      };
    } else return;
    state.view = 'detail';
    paint();
    if (source === 'wt' && h.seriesUrl) {
      wtSeries(h.seriesUrl).then(function (s) {
        s.id = h.id;
        state.detail = s;
        if (state.view === 'detail') paint();
      }).catch(function () {});
    } else if (isNativeSource(source)) {
      nativeDetail(state.detail).then(function (d) {
        d.id = h.id;
        if (state.view === 'detail') { state.detail = d; paint(); }
      }).catch(function () {});
    }
  }

  /* ---------------------------------------------------------------- reader */
  /* MangaDex feeds arrive newest-first. "Next" therefore walks toward a
     higher chapter number (a lower index) and "Prev" walks back. */
  function readerNav(d, idx) {
    var chs = d.chapters || [];
    if (idx >= 0 && idx < chs.length - 1) {
      return { label: '‹ Prev', run: function () { openMdChapter(d, chs[idx + 1]); } };
    }
    return null;
  }
  function readerNext(d, idx) {
    var chs = d.chapters || [];
    if (idx > 0) {
      return { label: 'Next ›', run: function () { openMdChapter(d, chs[idx - 1]); } };
    }
    return null;
  }
  var readerSession = { urls: [], ref: '', pageIdx: 0, prev: null, next: null, hudTimer: 0, drawerOpen: false };
  var readerKeyHandler = null;

  function buildSpreadPairs(total) {
    var pairs = [];
    if (total <= 0) return pairs;
    pairs.push([0]);
    for (var i = 1; i < total; i += 2) {
      if (i + 1 < total) pairs.push([i, i + 1]);
      else pairs.push([i]);
    }
    return pairs;
  }

  function showReaderHud(keepOpen) {
    if (!readerEl) return;
    readerEl.classList.remove('hud-hidden');
    clearTimeout(readerSession.hudTimer);
    if (!keepOpen && !readerSession.drawerOpen) {
      readerSession.hudTimer = setTimeout(function () {
        if (readerEl && !readerSession.drawerOpen) readerEl.classList.add('hud-hidden');
      }, 3000);
    }
  }
  function toggleReaderHud() {
    if (!readerEl) return;
    if (readerEl.classList.contains('hud-hidden')) showReaderHud(false);
    else {
      clearTimeout(readerSession.hudTimer);
      readerEl.classList.add('hud-hidden');
    }
  }
  function setChapterDrawer(open) {
    if (!readerEl) return;
    readerSession.drawerOpen = !!open;
    var bg = $('#rdDrawerBg', readerEl);
    var dr = $('#rdChapDrawer', readerEl);
    if (bg) bg.classList.toggle('open', !!open);
    if (dr) dr.classList.toggle('open', !!open);
    if (open) {
      showReaderHud(true);
      renderDrawerChapters('');
    } else {
      showReaderHud(false);
    }
  }
  function renderDrawerChapters(filter) {
    if (!readerEl || !state.detail) return;
    var listEl = $('#rdDrawerList', readerEl);
    if (!listEl) return;
    var d = state.detail;
    var f = String(filter || '').toLowerCase();
    var items = [];
    if (d.source === 'md') {
      items = (d.chapters || []).map(function (c) {
        return {
          key: c.id,
          label: (c.chapter ? 'Ch. ' + c.chapter : 'Oneshot') + (c.title ? ' · ' + c.title : ''),
          active: readerKey === c.id,
          run: function () { setChapterDrawer(false); openMdChapter(d, c); }
        };
      });
    } else if (d.source === 'wt') {
      items = (d.episodes || []).map(function (ep) {
        return {
          key: 'ep' + ep.no,
          label: 'Ep. ' + ep.no + (ep.title ? ' · ' + ep.title : ''),
          active: readerKey === ('ep' + ep.no),
          run: function () { setChapterDrawer(false); openWtChapter(d, ep); }
        };
      });
    } else {
      items = (d.chapters || []).map(function (c) {
        return {
          key: c.url || c.id,
          label: (c.no && c.no < 1e9 ? 'Ch. ' + c.no + ' · ' : '') + (c.title || 'Chapter'),
          active: readerKey === (c.url || c.id),
          run: function () { setChapterDrawer(false); openNativeChapter(d, c); }
        };
      });
    }
    var filtered = items.filter(function (x) { return !f || x.label.toLowerCase().indexOf(f) >= 0; });
    if (!filtered.length) {
      listEl.innerHTML = '<div class="rd-empty" style="padding:24px 10px">No chapters match.</div>';
      return;
    }
    listEl.innerHTML = '';
    filtered.slice(0, 300).forEach(function (it) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'rd-drawer-item' + (it.active ? ' on' : '');
      b.innerHTML = '<span>' + esc(it.label) + '</span>';
      b.onclick = it.run;
      listEl.appendChild(b);
    });
  }

  function readerShell(title, sub, prev, next, pages, meta) {
    closeReader();
    style();
    readerSession = { urls: [], ref: '', pageIdx: 0, prev: prev || null, next: next || null, hudTimer: 0, drawerOpen: false, meta: meta || null };
    readerEl = document.createElement('div');
    readerEl.className = 'rd-reader';
    readerEl.setAttribute('data-reader-mode', state.readerMode);
    var isOfflineSession = !!(meta && meta.offline);
    readerEl.innerHTML =
      '<div class="rd-rbar" id="rdRTop">' +
      '<button type="button" id="rdRBack" aria-label="Back">←</button>' +
      '<div class="rd-rtitle"><b>' + esc(title) + '</b><span>' + esc(sub) + '</span></div>' +
      '<div class="rd-rpages" id="rdRPages">' + esc(pages || 'Loading…') + '</div>' +
      (isOfflineSession ? '' : '<button type="button" id="rdRDownload" title="Download Chapter">\u2193 Download</button>') +
      '<button type="button" id="rdDrawerBtn" title="Chapters Drawer">Chapters</button>' +
      '<button type="button" id="rdRPrev"' + (prev ? '' : ' disabled') + ' title="Previous Chapter">‹</button>' +
      '<button type="button" id="rdRNext"' + (next ? '' : ' disabled') + ' title="Next Chapter">›</button>' +
      '</div>' +
      '<div class="rd-rbody" id="rdRBody"><div class="rd-loading" style="padding-top:110px"><span class="rd-spin"></span>Loading pages</div></div>' +
      '<div class="rd-toolbar" id="rdToolbar" role="toolbar" aria-label="Reader controls">' +
      '<div class="rd-tb-group" role="group" aria-label="Reading mode">' +
      '<button type="button" data-rd-mode="webtoon" class="' + (state.readerMode === 'webtoon' ? 'on' : '') + '">Webtoon</button>' +
      '<button type="button" data-rd-mode="single" class="' + (state.readerMode === 'single' ? 'on' : '') + '">Single</button>' +
      '<button type="button" data-rd-mode="spread" class="' + (state.readerMode === 'spread' ? 'on' : '') + '">2-Page</button>' +
      '</div>' +
      '<span class="rd-tb-sep"></span>' +
      '<div class="rd-tb-group" role="group" aria-label="Fit mode">' +
      '<button type="button" data-rd-fit="width" class="' + (state.fitMode === 'width' ? 'on' : '') + '">Fit Width</button>' +
      '<button type="button" data-rd-fit="height" class="' + (state.fitMode === 'height' ? 'on' : '') + '">Fit Height</button>' +
      '</div>' +
      '<span class="rd-tb-sep"></span>' +
      '<div class="rd-tb-group" role="group" aria-label="Zoom">' +
      '<button type="button" data-rd-zoom="-15" aria-label="Zoom out">−</button>' +
      '<span class="rd-zoom-lbl" id="rdZoomLbl">' + state.zoom + '%</span>' +
      '<button type="button" data-rd-zoom="15" aria-label="Zoom in">+</button>' +
      '</div>' +
      '<span class="rd-page-scrub hidden" id="rdScrubWrap">' +
      '<button type="button" id="rdPgPrev" aria-label="Previous page">‹</button>' +
      '<input type="range" id="rdPgRange" min="1" max="1" value="1" aria-label="Page slider">' +
      '<button type="button" id="rdPgNext" aria-label="Next page">›</button>' +
      '</span>' +
      '</div>' +
      '<div class="rd-drawer-bg" id="rdDrawerBg"></div>' +
      '<aside class="rd-drawer" id="rdChapDrawer" aria-label="Chapter drawer">' +
      '<div class="rd-drawer-head"><b>Chapters</b><button type="button" id="rdDrawerClose" aria-label="Close drawer">×</button></div>' +
      '<input type="search" class="rd-drawer-search" id="rdDrawerSearch" placeholder="Jump to chapter…" autocomplete="off" />' +
      '<div class="rd-drawer-list" id="rdDrawerList"></div>' +
      '</aside>' +
      '<div class="rd-rprog"><i id="rdRProg"></i></div>';
    document.body.appendChild(readerEl);
    document.body.classList.add('rd-lock');

    $('#rdRBack', readerEl).onclick = closeReader;
    var rdl = $('#rdRDownload', readerEl);
    if (rdl) rdl.onclick = function () {
      var m = readerSession.meta;
      if (m && m.detail && m.chapter) {
        var pre = (readerSession.urls && readerSession.urls.length) ? { pages: readerSession.urls, ref: readerSession.ref || '' } : null;
        queueReadingDownload(m.detail, m.chapter, pre);
      } else {
        toast('Pages are still loading.');
      }
    };
    if (prev) $('#rdRPrev', readerEl).onclick = prev.run;
    if (next) $('#rdRNext', readerEl).onclick = next.run;
    $('#rdDrawerBtn', readerEl).onclick = function () { setChapterDrawer(!readerSession.drawerOpen); };
    $('#rdDrawerClose', readerEl).onclick = function () { setChapterDrawer(false); };
    $('#rdDrawerBg', readerEl).onclick = function () { setChapterDrawer(false); };
    $('#rdDrawerSearch', readerEl).oninput = function () { renderDrawerChapters(this.value); };

    $$('[data-rd-mode]', readerEl).forEach(function (b) {
      b.onclick = function () {
        state.readerMode = b.getAttribute('data-rd-mode') || 'webtoon';
        savePrefs();
        syncReaderToolbar();
        renderReaderPages();
        try { window.dispatchEvent(new CustomEvent('sb:reader-mode', { detail: { mode: state.readerMode, fit: state.fitMode, zoom: state.zoom } })); } catch (e) {}
      };
    });
    $$('[data-rd-fit]', readerEl).forEach(function (b) {
      b.onclick = function () {
        state.fitMode = b.getAttribute('data-rd-fit') || 'width';
        savePrefs();
        syncReaderToolbar();
        renderReaderPages();
      };
    });
    $$('[data-rd-zoom]', readerEl).forEach(function (b) {
      b.onclick = function () {
        var delta = parseInt(b.getAttribute('data-rd-zoom'), 10) || 0;
        state.zoom = Math.max(60, Math.min(180, (state.zoom || 100) + delta));
        syncReaderToolbar();
        applyReaderZoom();
      };
    });
    $('#rdPgPrev', readerEl).onclick = function () { stepReaderPage(-1); };
    $('#rdPgNext', readerEl).onclick = function () { stepReaderPage(1); };
    $('#rdPgRange', readerEl).oninput = function () {
      var v = Math.max(0, (parseInt(this.value, 10) || 1) - 1);
      readerSession.pageIdx = v;
      renderReaderPages();
    };

    var body = $('#rdRBody', readerEl);
    body.addEventListener('click', function (ev) {
      if (ev.target.closest('button, input, a')) return;
      toggleReaderHud();
    });
    /* Swipe left/right to page in single/spread modes. */
    var swX = 0, swY = 0, swT = 0;
    body.addEventListener('pointerdown', function (ev) {
      swX = ev.clientX; swY = ev.clientY; swT = Date.now();
    });
    body.addEventListener('pointerup', function (ev) {
      if (state.readerMode === 'webtoon') return;
      var dx = ev.clientX - swX, dy = ev.clientY - swY;
      if (Date.now() - swT > 800 || Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 1.4) return;
      stepReaderPage(dx < 0 ? 1 : -1);
    });
    readerEl.addEventListener('mousemove', function (ev) {
      if (ev.clientY < 86 || ev.clientY > window.innerHeight - 104) showReaderHud(false);
    });
    [$('#rdRTop', readerEl), $('#rdToolbar', readerEl)].forEach(function (bar) {
      if (!bar) return;
      bar.addEventListener('mouseenter', function () { showReaderHud(true); });
      bar.addEventListener('mouseleave', function () { showReaderHud(false); });
    });

    readerKeyHandler = function (ev) {
      if (!readerEl) return;
      if (ev.key === 'ArrowRight' && state.readerMode !== 'webtoon') { ev.preventDefault(); stepReaderPage(1); }
      else if (ev.key === 'ArrowLeft' && state.readerMode !== 'webtoon') { ev.preventDefault(); stepReaderPage(-1); }
      else if (ev.key === 'c' || ev.key === 'C') { setChapterDrawer(!readerSession.drawerOpen); }
    };
    document.addEventListener('keydown', readerKeyHandler);
    showReaderHud(false);
    return readerEl;
  }

  function syncReaderToolbar() {
    if (!readerEl) return;
    readerEl.setAttribute('data-reader-mode', state.readerMode);
    $$('[data-rd-mode]', readerEl).forEach(function (b) {
      b.classList.toggle('on', b.getAttribute('data-rd-mode') === state.readerMode);
    });
    $$('[data-rd-fit]', readerEl).forEach(function (b) {
      b.classList.toggle('on', b.getAttribute('data-rd-fit') === state.fitMode);
    });
    var zl = $('#rdZoomLbl', readerEl);
    if (zl) zl.textContent = (state.zoom || 100) + '%';
    var scrub = $('#rdScrubWrap', readerEl);
    if (scrub) scrub.classList.toggle('hidden', state.readerMode === 'webtoon' || !readerSession.urls.length);
  }
  function applyReaderZoom() {
    if (!readerEl) return;
    var z = (state.zoom || 100) / 100;
    var strip = $('.rd-strip', readerEl);
    if (strip) strip.style.maxWidth = Math.round(820 * z) + 'px';
    var frame = $('.rd-page-frame', readerEl);
    if (frame) frame.style.transform = z === 1 ? '' : ('scale(' + z.toFixed(2) + ')');
  }
  function stepReaderPage(delta) {
    var urls = readerSession.urls || [];
    if (!urls.length) return;
    if (state.readerMode === 'spread') {
      var pairs = buildSpreadPairs(urls.length);
      var nextIdx = readerSession.pageIdx + delta;
      if (nextIdx < 0) { if (readerSession.prev) readerSession.prev.run(); return; }
      if (nextIdx >= pairs.length) { if (readerSession.next) readerSession.next.run(); else toast('End of chapter'); return; }
      readerSession.pageIdx = nextIdx;
    } else {
      var nxt = readerSession.pageIdx + delta;
      if (nxt < 0) { if (readerSession.prev) readerSession.prev.run(); return; }
      if (nxt >= urls.length) { if (readerSession.next) readerSession.next.run(); else toast('End of chapter'); return; }
      readerSession.pageIdx = nxt;
    }
    renderReaderPages();
  }
  function renderReaderPages() {
    if (!readerEl) return;
    var body = $('#rdRBody', readerEl);
    var urls = readerSession.urls || [];
    var ref = readerSession.ref || '';
    if (!body || !urls.length) return;
    syncReaderToolbar();
    var pagesEl = $('#rdRPages', readerEl);
    var progBar = $('#rdRProg', readerEl);

    if (state.readerMode === 'webtoon') {
      body.innerHTML = '<div class="rd-strip fit-' + state.fitMode + '">' + urls.map(function (u, i) {
        return '<img loading="' + (i < 3 ? 'eager' : 'lazy') + '" decoding="async" src="' + esc(img(u, ref)) +
          '" alt="Page ' + (i + 1) + '" data-pg="' + (i + 1) + '" class="rd-on" onerror="this.classList.add(\'rd-fail\');this.alt=\'Page ' + (i + 1) + ' failed to load\'">';
      }).join('') + '</div><div class="rd-rend" id="rdREnd">' +
        '<div>End of chapter</div>' +
        (readerSession.prev ? '<button class="rd-btn" type="button" id="rdEndPrev">‹ Previous</button>' : '') +
        (readerSession.next ? '<button class="rd-btn gold" type="button" id="rdEndNext">Next Chapter ›</button>' : '') +
        '</div>';
      if ($('#rdEndPrev', body) && readerSession.prev) $('#rdEndPrev', body).onclick = readerSession.prev.run;
      if ($('#rdEndNext', body) && readerSession.next) $('#rdEndNext', body).onclick = readerSession.next.run;
      if (pagesEl) pagesEl.textContent = urls.length + ' pages';
      applyReaderZoom();
      bindReaderScroll(readerKey);
      return;
    }

    body.onscroll = null;
    body.scrollTop = 0;
    var isSpread = state.readerMode === 'spread';
    var pairs = isSpread ? buildSpreadPairs(urls.length) : urls.map(function (_, i) { return [i]; });
    if (readerSession.pageIdx >= pairs.length) readerSession.pageIdx = pairs.length - 1;
    if (readerSession.pageIdx < 0) readerSession.pageIdx = 0;
    var slice = pairs[readerSession.pageIdx] || [0];
    var pgLabel = slice.length === 2
      ? ('Pages ' + (slice[0] + 1) + '–' + (slice[1] + 1) + ' / ' + urls.length)
      : ('Page ' + (slice[0] + 1) + ' / ' + urls.length);
    if (pagesEl) pagesEl.textContent = pgLabel;
    if (progBar) progBar.style.width = (((readerSession.pageIdx + 1) / Math.max(1, pairs.length)) * 100).toFixed(1) + '%';
    var rng = $('#rdPgRange', readerEl);
    if (rng) { rng.max = String(pairs.length); rng.value = String(readerSession.pageIdx + 1); }

    body.innerHTML =
      '<div class="rd-paged-stage mode-' + state.readerMode + ' fit-' + state.fitMode + '">' +
      '<button type="button" class="rd-nav-zone prev" aria-label="Previous page"></button>' +
      '<div class="rd-page-frame">' +
      slice.map(function (idx) {
        return '<img class="rd-on" decoding="async" src="' + esc(img(urls[idx], ref)) + '" alt="Page ' + (idx + 1) + '" onerror="this.classList.add(\'rd-fail\')">';
      }).join('') +
      '</div>' +
      '<button type="button" class="rd-nav-zone next" aria-label="Next page"></button>' +
      '</div>';
    var zPrev = $('.rd-nav-zone.prev', body);
    var zNext = $('.rd-nav-zone.next', body);
    if (zPrev) zPrev.onclick = function (e) { e.stopPropagation(); stepReaderPage(-1); };
    if (zNext) zNext.onclick = function (e) { e.stopPropagation(); stepReaderPage(1); };
    applyReaderZoom();
    // Prefetch next spread/page
    var nextSlice = pairs[readerSession.pageIdx + 1] || [];
    nextSlice.forEach(function (ni) { try { new Image().src = img(urls[ni], ref); } catch (e) {} });
  }

  function closeReader() {
    cleanupBookSession();
    if (!readerEl) return false;
    clearTimeout(readerSession.hudTimer);
    if (readerKeyHandler) { document.removeEventListener('keydown', readerKeyHandler); readerKeyHandler = null; }
    try { readerEl.remove(); } catch (e) {}
    readerEl = null;
    document.body.classList.remove('rd-lock');
    if (state.view === 'detail') paint();
    return true;
  }
  function bindReaderScroll(key) {
    var body = $('#rdRBody', readerEl);
    var bar = $('#rdRProg', readerEl);
    if (!body) return;
    var saved = lsGet(readPosKey(state.detail && state.detail.source, key), null);
    var ticking = false;
    body.onscroll = function () {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(function () {
        ticking = false;
        var max = Math.max(1, body.scrollHeight - body.clientHeight);
        if (bar) bar.style.width = Math.min(100, (body.scrollTop / max) * 100) + '%';
        clearTimeout(scrollSaveTimer);
        scrollSaveTimer = setTimeout(function () {
          lsSet(readPosKey(state.detail && state.detail.source, key), { y: body.scrollTop, at: Date.now() });
        }, 500);
      });
    };
    if (saved && saved.y > 30) {
      [220, 900, 1900].forEach(function (delay) {
        setTimeout(function () {
          if (body.scrollTop < 30) { try { body.scrollTop = saved.y; } catch (e) {} }
        }, delay);
      });
    }
  }
  function readerImages(urls, ref) {
    readerSession.urls = Array.isArray(urls) ? urls : [];
    readerSession.ref = ref || '';
    readerSession.pageIdx = 0;
    for (var i = 0; i < Math.min(readerSession.urls.length, 4); i++) {
      try { new Image().src = img(readerSession.urls[i], ref); } catch (e) {}
    }
    renderReaderPages();
  }

  var readerKey = '';

  async function openMdChapter(manga, chapter) {
    state.detail = manga;
    manga.chapters = manga.chapters || [];
    var idx = manga.chapters.findIndex(function (c) { return c.id === chapter.id; });
    var label = chapter.chapter ? 'Chapter ' + chapter.chapter : 'Oneshot';
    var prev = readerNav(manga, idx);
    var next = readerNext(manga, idx);
    readerKey = chapter.id;
    readerShell(manga.title, label + (chapter.title ? ' · ' + chapter.title : ''), prev, next, '', { detail: manga, chapter: chapter });
    saveProgress({
      source: 'md', id: manga.id, title: manga.title, cover: manga.cover, desc: manga.desc,
      tags: manga.tags, year: manga.year, status: manga.status, author: manga.author,
      chapterId: chapter.id, chapterLabel: label, page: 0
    });
    try {
      var resolved = await resolveChapterPages(manga, chapter);
      readerImages(resolved.pages, resolved.ref);
    } catch (e) {
      var body = readerEl && $('#rdRBody', readerEl);
      if (body) body.innerHTML = '<div class="rd-empty" style="margin:60px auto;max-width:520px">This chapter could not be loaded.<br><br>' +
        '<button class="rd-btn gold" type="button" id="rdRClose">Back to chapters</button></div>';
      var b = readerEl && $('#rdRClose', readerEl);
      if (b) b.onclick = function () { closeReader(); };
    }
  }

  async function openWtChapter(series, ep) {
    state.detail = series;
    series.episodes = series.episodes || [];
    if (!ep.url) ep.url = wtSeriesUrlFrom(series.url, ep.no);
    var idx = series.episodes.findIndex(function (x) { return Number(x.no) === Number(ep.no); });
    /* Episode numbers are the navigation key, not list position: page one of
       a series only lists the newest ten episodes, yet Prev/Next must still
       walk through older numbers. */
    var prev = ep.no > 1 ? {
      label: '‹ Prev',
      run: function () {
        openWtChapter(series, series.episodes.filter(function (x) { return Number(x.no) === Number(ep.no) - 1; })[0] ||
          { no: Number(ep.no) - 1, title: 'Episode ' + (Number(ep.no) - 1), url: wtSeriesUrlFrom(series.url, Number(ep.no) - 1) });
      }
    } : null;
    var next = {
      label: 'Next ›',
      run: function () {
        var nxt = idx > 0 ? series.episodes[idx - 1] : null;
        if (!nxt || Number(nxt.no) !== Number(ep.no) + 1) {
          nxt = { no: Number(ep.no) + 1, title: 'Episode ' + (Number(ep.no) + 1), url: wtSeriesUrlFrom(series.url, Number(ep.no) + 1) };
        }
        openWtChapter(series, nxt);
      }
    };
    readerKey = 'ep' + ep.no;
    readerShell(series.title, 'Episode ' + ep.no + (ep.title && ep.title !== ('Episode ' + ep.no) ? ' · ' + ep.title : ''), prev, next, '', { detail: series, chapter: ep });
    saveProgress({
      source: 'wt', id: series.id, title: series.title, cover: series.cover, desc: series.desc,
      seriesUrl: series.url, ep: ep.no, chapterLabel: 'Episode ' + ep.no
    });
    try {
      var resolved = await resolveChapterPages(series, ep);
      readerImages(resolved.pages, resolved.ref);
    } catch (e) {
      var body = readerEl && $('#rdRBody', readerEl);
      if (body) body.innerHTML = '<div class="rd-empty" style="margin:60px auto;max-width:520px">This episode could not be loaded.<br><br>' +
        '<button class="rd-btn gold" type="button" id="rdRClose">Back to episodes</button></div>';
      var b = readerEl && $('#rdRClose', readerEl);
      if (b) b.onclick = function () { closeReader(); };
    }
  }

  /* ------------------------------------------------------------- opening */
  async function openDetail(item) {
    state.view = 'detail';
    state.detail = item;
    paint();
    if (item._isBook || isBookSource(item.source)) {
      try {
        var B = await base();
        var r = await withTimeout(fetch(withToken(B + '/api/books/detail?source=' + enc(item.source) + '&url=' + enc(item.url) + '&adult=' + (state.adultMode ? '1' : '0')), { cache: 'no-store' }), 15000);
        var j = await r.json();
        if (j && j.ok && state.view === 'detail') {
          state.detail = Object.assign({}, item, j, { _isBook: true });
          paint();
        }
      } catch (e) {}
      return;
    }
    if (item.source === 'md' && (!Array.isArray(item.chapters) || !item.chapters.length || /^[0-9a-f-]{20,}$/i.test(String(item.id || '')))) {
      // Refresh metadata + first feed page; browsing data may be stale.
      try {
        var j = await api('https://api.mangadex.org/manga/' + item.id + '?includes[]=cover_art&includes[]=author');
        if (j && j.data) {
          var fresh = mdCard(j.data);
          fresh.chapters = item.chapters;
          state.detail = fresh;
          if (state.view === 'detail') paint();
        }
      } catch (e) {}
      try {
        await mdFeed(state.detail, 0, false);
        if (state.view === 'detail') paint();
      } catch (e) {
        if (state.view === 'detail') paint();
      }
    } else if (item.source === 'wt') {
      try {
        var s = await wtSeries(item.url);
        s.id = item.id || s.id;
        state.detail = s;
        if (state.view === 'detail') paint();
      } catch (e) {}
    } else if (isNativeSource(item.source)) {
      try {
        var nd = await nativeDetail(item);
        nd.id = item.id || nd.id;
        state.detail = nd;
        if (state.view === 'detail') paint();
      } catch (e) {
        if (state.view === 'detail') {
          state.detail.chapters = [];
          state.detail.loadError = true;
          paint();
          toast(sourceName(item.source) + ' could not load this title');
        }
      }
    }
  }

  function paint() {
    if (!root) return;
    style();
    root.innerHTML = shellHtml();
    paintChips();
    bind();
    paintBody();
  }

  function bind() {
    if (!root) return;
    function reload() { reloadSource(); }
    function resetFilters() {
      state.q = '';
      state.genre = '';
      state.bookCategory = '';
      state.type = '';
      state.lang = 'en';
      state.bookPage = 1;
      savePrefs();
      paint();
      reload();
    }
    $$('[data-rd-libmode]', root).forEach(function (b) {
      b.onclick = function () {
        var m = b.getAttribute('data-rd-libmode');
        if (!m || m === state.mode) return;
        if (state.ctl) { try { state.ctl.abort(); } catch (e) {} state.ctl = null; }
        state.req++;
        state.loading = false;
        state.view = 'browse';
        state.detail = null;
        state.mode = m === 'books' ? 'books' : 'manga';
        state.bookSource = 'all';
        state.bookCategory = '';
        state.items = [];
        state.q = '';
        state.genre = '';
        state.bookPage = 1;
        paint();
        reload();
      };
    });
    $$('[data-rd-book-src]', root).forEach(function (b) {
      b.onclick = function () {
        var s = b.getAttribute('data-rd-book-src');
        if (!s || s === state.bookSource) return;
        if (state.ctl) { try { state.ctl.abort(); } catch (e) {} state.ctl = null; }
        state.req++;
        state.loading = false;
        state.bookSource = s;
        state.bookCategory = '';
        state.items = [];
        state.bookPage = 1;
        paint();
        reload();
      };
    });
    $$('[data-rd-source]', root).forEach(function (b) {
      b.onclick = function () {
        var s = b.getAttribute('data-rd-source');
        if (!s || s === state.source) return;
        state.source = s;
        state.items = [];
        state.offset = 0;
        state.page = 1;
        state.genre = '';
        state.q = '';
        var np = providerById(s);
        state.tab = np && np.tabs ? np.tabs[0].c : '';
        state.type = typeForSource(state.type);
        if (state.adultMode) lsSet('sb.read.adult.src', s);
        savePrefs();
        paint();
        reload();
      };
    });
    $$('[data-rd-tab]', root).forEach(function (b) {
      b.onclick = function () {
        var t = b.getAttribute('data-rd-tab');
        if (!t || t === state.tab) return;
        state.tab = t;
        state.items = [];
        state.page = 1;
        state.genre = '';
        state.q = '';
        var inp = $('#rdSearch', root);
        if (inp) inp.value = '';
        paint();
        reload();
      };
    });
    var sourceSel = $('#rdSourceSel', root);
    if (sourceSel) sourceSel.onchange = function () {
      var s = sourceSel.value;
      if (!s || s === state.source) return;
      if (!providerById(s)) return;
      state.source = s;
      state.items = [];
      state.offset = 0;
      state.genre = '';
      state.q = '';
      state.type = '';
      savePrefs();
      paint();
      reload();
    };
    var form = $('#rdForm', root);
    if (form) form.onsubmit = function (e) {
      e.preventDefault();
      state.q = String($('#rdSearch', root).value || '').trim();
      state.genre = '';
      savePrefs();
      paintChips();
      reload();
    };
    var input = $('#rdSearch', root);
    if (input) input.oninput = function () {
      clearTimeout(searchTimer);
      var v = input.value.trim();
      if (!v) return;
      searchTimer = setTimeout(function () {
        state.q = v;
        state.genre = '';
        savePrefs();
        paintChips();
        reload();
      }, 180);
    };
    var langSel = $('#rdLang', root);
    if (langSel) langSel.onchange = function () {
      state.lang = langSel.value || 'en';
      state.items = [];
      state.offset = 0;
      savePrefs();
      paint();
      reload();
    };
    var typeSel = $('#rdType', root);
    if (typeSel) typeSel.onchange = function () {
      state.type = typeForSource(typeSel.value);
      state.items = [];
      state.offset = 0;
      savePrefs();
      paint();
      reload();
    };
    var reset = $('#rdReset', root);
    if (reset) reset.onclick = resetFilters;
    $$('[data-rd-rating]', root).forEach(function (b) {
      b.onclick = function () {
        var r = b.getAttribute('data-rd-rating');
        if (r !== 'safe' && r !== 'teen') return;
        if (r === state.rating) return;
        state.rating = r;
        state.items = [];
        state.offset = 0;
        paint();
        reload();
      };
    });
    root.onclick = function (e) {
      var rmHist = e.target.closest('[data-rd-rm-hist]');
      if (rmHist) {
        e.preventDefault();
        e.stopPropagation();
        var rawK = String(rmHist.getAttribute('data-rd-rm-hist') || '');
        var sp = rawK.indexOf(':');
        if (sp > 0) removeHistoryItem(rawK.slice(0, sp), rawK.slice(sp + 1));
        toast('Removed from Continue Reading');
        return;
      }
      if (e.target.closest('[data-rd-hide-cont]')) {
        setContinueHidden(true);
        toast('Continue Reading shelf hidden');
        return;
      }
      if (e.target.closest('[data-rd-show-cont]')) {
        setContinueHidden(false);
        toast('Continue Reading shelf restored');
        return;
      }
      if (e.target.closest('[data-rd-clear-cont]')) {
        clearHistory();
        toast('Continue Reading cleared');
        return;
      }
      if (e.target.closest('[data-rd-reset]')) { resetFilters(); return; }
      if (e.target.closest('[data-rd-retry]')) { reload(); return; }
      var verifyBtn = e.target.closest('[data-rd-verify-book]');
      if (verifyBtn) {
        verifyBookSource(verifyBtn.getAttribute('data-rd-verify-book'), false);
        return;
      }
      if (e.target.closest('[data-rd-book-fallback-all]')) {
        state.bookSource = 'all';
        state.bookCategory = '';
        state.bookPage = 1;
        paint();
        reload();
        return;
      }
      var dlCard = e.target.closest('[data-rd-dl-card]');
      if (dlCard) {
        e.preventDefault();
        e.stopPropagation();
        var dparts = String(dlCard.getAttribute('data-rd-dl-card')).split(':');
        var dkey = dparts[0] + ':' + dparts.slice(1).join(':');
        var dItem = state.items.filter(function (x) { return x.source + ':' + x.id === dkey; })[0];
        if (dItem) queueBookDownload(dItem, dItem.format || 'PDF');
        return;
      }
      var chip = e.target.closest('[data-rd-genre]');
      if (chip) {
        var gv = chip.getAttribute('data-rd-genre') || '';
        if (state.mode === 'books') state.bookCategory = gv;
        state.genre = gv;
        state.q = '';
        state.bookPage = 1;
        savePrefs();
        paintChips();
        var inp = $('#rdSearch', root);
        if (inp) inp.value = '';
        reload();
        return;
      }
      var open = e.target.closest('[data-rd-open]');
      if (open) {
        var parts = String(open.getAttribute('data-rd-open')).split(':');
        var key = parts[0] + ':' + parts.slice(1).join(':');
        var item = state.items.filter(function (x) { return x.source + ':' + x.id === key; })[0];
        if (item) openDetail(item);
        return;
      }
      var hist = e.target.closest('[data-rd-hist]');
      if (hist) { openFromHistory(hist.getAttribute('data-rd-hist')); return; }
    };
  }

  /* ---------------------------------------------------------------- public */
  async function testProvider(source, query) {
    var p = providerById(source);
    if (!p) return { source: source, ok: false, error: 'unknown provider' };
    var out = { source: source, name: p.name };
    try {
      var list;
      if (p.catalog) {
        var got0 = await p.catalog(query || 'solo leveling');
        list = (got0 && got0.items) || got0 || [];
      } else {
        list = parseNativeCatalog(await nativeSnapshot(p, query && p.search ? p.search(query) : p.home, 'catalog'), p);
      }
      list = (list || []).filter(function (x) { return x && x.url; });
      out.catalog = list.length;
      out.sample = list[0] ? { title: list[0].title, cover: !!list[0].cover, url: list[0].url } : null;
      if (!list.length) throw new Error('empty catalog');
      var item = list[0];
      var detail = await nativeDetail(item);
      out.title = detail.title;
      out.coverOk = !!detail.cover;
      out.chapters = (detail.chapters || []).length;
      if (!out.chapters) throw new Error('no chapters');
      var chs = detail.chapters || [];
      var ch = chs[Math.min(2, chs.length - 1)];
      out.chapter = ch.title;
      var urls = null;
      if (p.chapter) {
        try { urls = await p.chapter(detail, ch); }
        catch (e1) { out.hookError = String((e1 && e1.message) || e1); }
      }
      if (!urls || !urls.length) {
        urls = parseNativeChapter(await nativeSnapshot(p, ch.url, 'chapter'), p, ch.url);
      }
      out.pages = (urls || []).length;
      out.pageSample = (urls || [])[0] || '';
      out.ok = out.catalog > 0 && out.chapters > 0 && out.pages > 0;
    } catch (e) {
      out.ok = false;
      out.error = String((e && e.message) || e);
    }
    return out;
  }

  var VERIFY = false;
  try { VERIFY = /(^|[?&])sbverify=1(&|$)/.test(location.search) || localStorage.getItem('sb:verify') === '1'; } catch (e) {}
  var publicApi = {
    render: function (host, opts) {
      root = host || root;
      if (state.ctl) { try { state.ctl.abort(); } catch (e) {} state.ctl = null; }
      state.req++;
      state.loading = false;
      var wantAdult = !!(opts && opts.adult);
      var modeChanged = wantAdult !== state.adultMode;
      state.adultMode = wantAdult;
      if (modeChanged || wantAdult) {
        state.mode = (opts && opts.mode === 'books') ? 'books' : 'manga';
        state.bookSource = 'all';
        state.bookCategory = '';
        state.q = '';
        state.genre = '';
        state.bookPage = 1;
      }
      if (wantAdult) {
        state.source = (opts && (opts.source === 'nhentai' || opts.source === 'hentai20' || opts.source === 'md18'))
          ? opts.source : (lsGet('sb.read.adult.src', 'hentai20') || 'hentai20');
        if (!providerById(state.source)) state.source = 'hentai20';
        if (opts && opts.query) state.q = opts.query;
        state.lang = 'en';
        state.rating = 'mature';
        state.page = 1;
        var np = providerById(state.source);
        state.tab = np && np.tabs && np.tabs.length ? np.tabs[0].c : '';
      } else {
        if (isAdultSourceId(state.source)) state.source = 'md';
        if (state.rating === 'mature') state.rating = 'safe';
      }
      state.view = 'browse';
      state.detail = null;
      state.items = [];
      style();
      base().then(function () {
        if (!root) return;
        paint();
        mdTags().then(function () {
          if (root && !state.adultMode && state.source === 'md' && state.view === 'browse') paintChips();
        });
        reloadSource();
      });
    },
    renderAdult: function (host, opts) {
      opts = opts || {};
      publicApi.render(host, { adult: true, source: opts.source, query: opts.query });
    },
    registerAdultAdapter: function (id, adapter) {
      if (id && adapter) adultAdapters[id] = adapter;
    },
    openChapterPages: function (title, sub, urls, ref, prev, next) {
      readerKey = 'custom:' + Date.now();
      readerShell(title || 'Reader', sub || '', prev || null, next || null, (urls || []).length + ' pages');
      readerImages(urls || [], ref || '');
    },
    openOfflineBook: function (item, apiBase) {
      if (!item || !item.playUrl) {
        toast('Offline book file is missing.');
        return;
      }
      style();
      var fmt = String(item.format || (/\.epub(?:[?#]|$)/i.test(item.playUrl) ? 'epub' : /\.html?(?:[?#]|$)/i.test(item.playUrl) ? 'html' : 'pdf')).toLowerCase();
      openBookInApp(item, fmt, {
        id: item.id,
        playUrl: item.playUrl,
        apiBase: apiBase || ''
      });
    },
    openOffline: function (manifest, apiBase) {
      if (manifest && manifest.kind === 'book') {
        publicApi.openOfflineBook(manifest, apiBase);
        return;
      }
      if (!manifest || !Array.isArray(manifest.pages) || !manifest.pages.length) {
        toast('Offline chapter pages missing.');
        return;
      }
      style();
      var prefix = String(apiBase || '').replace(/\/+$/, '');
      var urls = manifest.pages.map(function (p) {
        return prefix + '/offline/reading/' + manifest.id + '/' + p;
      });
      readerKey = 'offline:' + manifest.id;
      readerShell(manifest.seriesTitle || manifest.title || 'Offline Chapter', (manifest.chapterTitle || 'Offline') + ' \u00B7 Offline', null, null, urls.length + ' pages', { offline: true });
      readerImages(urls, '');
    },
    openDownloadPicker: openChapterDownloadPicker,
    downloadChapter: queueReadingDownload,
    close: function () {
      if (readerEl) { closeReader(); return; }
      state.view = 'browse';
      state.detail = null;
    },
    back: function () {
      if (readerEl) return closeReader();
      if (state.view === 'detail') {
        state.view = 'browse';
        state.detail = null;
        paint();
        return true;
      }
      return false;
    },
    open: openDetail,
    source: function () { return state.source; },
    isContinueHidden: isContinueHidden,
    setContinueHidden: setContinueHidden,
    removeHistoryItem: removeHistoryItem,
    clearHistory: clearHistory,
    buildSpreadPairs: buildSpreadPairs,
    version: '2.0.0'
  };
  if (VERIFY) {
    publicApi.probe = {
      readNet: readNet, readNetJSON: readNetJSON, renderSnap: renderSnap, page: page,
      nativeSnapshot: nativeSnapshot, parseNativeCatalog: parseNativeCatalog, tsApi: tsApi,
      mdFeed: mdFeed
    };
    publicApi.testProvider = testProvider;
  }
  window.READER = publicApi;
})();
