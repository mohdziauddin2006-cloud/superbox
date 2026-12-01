/* dl-pickers.js — Quality Selector Sheet + Season Batch Episode Downloader
   Shared cleanly across Desktop, Android Phone, and Android TV. */
(function () {
  'use strict';
  if (window.SBPick) return;

  var PREF_Q_KEY = 'sb.dl.prefQuality';
  var PREF_REMEMBER_KEY = 'sb.dl.rememberQuality';
  var sessionWatched = {};
  var styleInjected = false;

  function clamp(n, a, b) { return Math.max(a, Math.min(b, n)); }
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function humanBytes(n) {
    n = Number(n) || 0;
    if (n <= 0) return '';
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
    return (n / 1073741824).toFixed(2) + ' GB';
  }
  function normTitle(s) {
    return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  }
  function parseHeight(v) {
    if (!v) return 0;
    if (typeof v === 'number') return v;
    var m = String(v).match(/(\d{3,4})/);
    return m ? Number(m[1]) : 0;
  }
  function friendlyQualityLabel(hOrLbl) {
    var h = typeof hOrLbl === 'number' ? hOrLbl : parseHeight(hOrLbl);
    if (h >= 2160) return '4K Ultra HD';
    if (h >= 1080) return '1080p Full HD';
    if (h >= 720) return '720p HD';
    if (h >= 480) return '480p SD';
    if (h >= 360) return '360p Data Saver';
    if (h > 0) return h + 'p';
    var s = String(hOrLbl || '').trim();
    if (!s || /^auto/i.test(s) || /^original/i.test(s)) return 'Auto (Best)';
    return s;
  }
  function shortQualityTag(hOrLbl) {
    var h = typeof hOrLbl === 'number' ? hOrLbl : parseHeight(hOrLbl);
    if (h > 0) return h + 'p';
    return 'Auto';
  }
  function estimateEpBytes(qualityH) {
    var h = parseHeight(qualityH) || 720;
    if (h >= 2160) return 2200 * 1024 * 1024;
    if (h >= 1080) return 1100 * 1024 * 1024;
    if (h >= 720) return 540 * 1024 * 1024;
    if (h >= 480) return 280 * 1024 * 1024;
    return 170 * 1024 * 1024;
  }

  function injectStyles() {
    if (styleInjected || document.getElementById('sbPickStyles')) return;
    styleInjected = true;
    var css = [
      '.sbp-backdrop{position:fixed;inset:0;z-index:1260;background:rgba(6,8,12,.72);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);display:flex;align-items:center;justify-content:center;padding:16px;animation:sbpFade .18s ease}',
      'html[data-theme="light"] .sbp-backdrop,body[data-theme="light"] .sbp-backdrop{background:rgba(15,23,42,.38)}',
      '.sbp-card{position:relative;width:100%;max-width:460px;max-height:88vh;display:flex;flex-direction:column;border-radius:22px;background:rgba(20,22,29,.94);color:#f5f6fa;box-shadow:0 24px 64px rgba(0,0,0,.55),inset 0 1px 0 rgba(255,255,255,.08);overflow:hidden}',
      '.sbp-card.sbp-batch{max-width:620px}',
      'html[data-theme="light"] .sbp-card,body[data-theme="light"] .sbp-card{background:rgba(255,255,255,.97);color:#0f172a;box-shadow:0 24px 64px rgba(15,23,42,.18),0 0 0 1px rgba(15,23,42,.08)}',
      '.sbp-head{display:flex;align-items:center;gap:14px;padding:18px 20px 14px;border-bottom:1px solid rgba(255,255,255,.07)}',
      'html[data-theme="light"] .sbp-head,body[data-theme="light"] .sbp-head{border-bottom-color:rgba(15,23,42,.08)}',
      '.sbp-poster{width:46px;height:66px;border-radius:10px;overflow:hidden;flex:0 0 auto;background:rgba(255,255,255,.06);display:flex;align-items:center;justify-content:center;font-weight:700;font-size:15px}',
      '.sbp-poster img{width:100%;height:100%;object-fit:cover}',
      '.sbp-htext{flex:1;min-width:0;padding-right:34px}',
      '.sbp-title{font-size:16px;font-weight:700;line-height:1.25;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.sbp-sub{font-size:12.5px;opacity:.68;margin-top:4px}',
      '.sbp-x{position:absolute;top:14px;right:14px;width:32px;height:32px;border-radius:50%;border:0;background:rgba(255,255,255,.08);color:inherit;font-size:20px;line-height:1;cursor:pointer;display:flex;align-items:center;justify-content:center}',
      'html[data-theme="light"] .sbp-x,body[data-theme="light"] .sbp-x{background:rgba(15,23,42,.07)}',
      '.sbp-body{flex:1;overflow-y:auto;padding:14px 20px;display:flex;flex-direction:column;gap:10px}',
      '.sbp-opt{display:flex;align-items:center;justify-content:space-between;gap:12px;width:100%;text-align:left;padding:13px 15px;border-radius:14px;border:0;background:rgba(255,255,255,.05);color:inherit;cursor:pointer;transition:background .15s,transform .12s}',
      'html[data-theme="light"] .sbp-opt,body[data-theme="light"] .sbp-opt{background:rgba(15,23,42,.045)}',
      '.sbp-opt:hover{background:rgba(255,255,255,.1)}',
      '.sbp-opt.on{background:rgba(255,193,5,.14);box-shadow:inset 0 0 0 1.5px rgba(255,193,5,.75)}',
      'html[data-theme="light"] .sbp-opt.on,body[data-theme="light"] .sbp-opt.on{background:rgba(245,158,11,.14);box-shadow:inset 0 0 0 1.5px #d97706}',
      '.sbp-opt-l{display:flex;align-items:center;gap:11px;min-width:0}',
      '.sbp-radio{width:18px;height:18px;border-radius:50%;border:2px solid rgba(255,255,255,.35);flex:0 0 auto;display:flex;align-items:center;justify-content:center}',
      'html[data-theme="light"] .sbp-radio,body[data-theme="light"] .sbp-radio{border-color:rgba(15,23,42,.3)}',
      '.sbp-opt.on .sbp-radio{border-color:#ffc105;background:#ffc105}',
      '.sbp-opt.on .sbp-radio::after{content:"";width:6px;height:6px;border-radius:50%;background:#111}',
      '.sbp-qname{font-size:14.5px;font-weight:600;display:block}',
      '.sbp-qmeta{font-size:12px;opacity:.68;display:block;margin-top:2px}',
      '.sbp-size{font-size:12.5px;font-weight:600;opacity:.85;white-space:nowrap}',
      '.sbp-rem{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 20px;font-size:13px;opacity:.9}',
      '.sbp-rem input{accent-color:#ffc105;width:16px;height:16px;cursor:pointer}',
      '.sbp-foot{padding:14px 20px 18px;border-top:1px solid rgba(255,255,255,.07);display:flex;flex-direction:column;gap:11px}',
      'html[data-theme="light"] .sbp-foot,body[data-theme="light"] .sbp-foot{border-top-color:rgba(15,23,42,.08)}',
      '.sbp-foot-row{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}',
      '.sbp-btn-sec{padding:10px 16px;border-radius:12px;border:0;background:rgba(255,255,255,.08);color:inherit;font-size:13.5px;font-weight:600;cursor:pointer}',
      'html[data-theme="light"] .sbp-btn-sec,body[data-theme="light"] .sbp-btn-sec{background:rgba(15,23,42,.08)}',
      '.sbp-btn-pri{flex:1;min-width:150px;padding:11px 18px;border-radius:12px;border:0;background:#ffc105;color:#111;font-size:14px;font-weight:700;cursor:pointer}',
      '.sbp-btn-pri:disabled{opacity:.42;cursor:not-allowed}',
      '.sbp-seasons{display:flex;gap:8px;overflow-x:auto;padding-bottom:2px}',
      '.sbp-stab{padding:7px 13px;border-radius:999px;border:0;background:rgba(255,255,255,.07);color:inherit;font-size:12.5px;font-weight:600;white-space:nowrap;cursor:pointer}',
      'html[data-theme="light"] .sbp-stab,body[data-theme="light"] .sbp-stab{background:rgba(15,23,42,.06)}',
      '.sbp-stab.on{background:#ffc105;color:#111}',
      '.sbp-tools{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.sbp-tool{padding:6px 11px;border-radius:999px;border:0;background:rgba(255,255,255,.07);color:inherit;font-size:12px;font-weight:600;cursor:pointer}',
      'html[data-theme="light"] .sbp-tool,body[data-theme="light"] .sbp-tool{background:rgba(15,23,42,.06)}',
      '.sbp-ep-list{display:flex;flex-direction:column;gap:6px}',
      '.sbp-ep{display:flex;align-items:center;gap:12px;width:100%;text-align:left;padding:10px 12px;border-radius:12px;border:0;background:rgba(255,255,255,.045);color:inherit;cursor:pointer}',
      'html[data-theme="light"] .sbp-ep,body[data-theme="light"] .sbp-ep{background:rgba(15,23,42,.04)}',
      '.sbp-ep.on{background:rgba(255,193,5,.13)}',
      '.sbp-chk{width:19px;height:19px;border-radius:6px;border:2px solid rgba(255,255,255,.32);flex:0 0 auto;display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:800;color:#111}',
      'html[data-theme="light"] .sbp-chk,body[data-theme="light"] .sbp-chk{border-color:rgba(15,23,42,.28)}',
      '.sbp-ep.on .sbp-chk{border-color:#ffc105;background:#ffc105}',
      '.sbp-ep-txt{flex:1;min-width:0;font-size:13.5px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.sbp-ep-tag{font-size:11px;font-weight:700;padding:3px 8px;border-radius:999px;background:rgba(52,211,153,.16);color:#34d399;white-space:nowrap}',
      '.sbp-ep-tag.q{background:rgba(255,193,5,.18);color:#fbbf24}',
      '.sbp-qstrip{display:flex;gap:6px;flex-wrap:wrap;align-items:center}',
      '.sbp-qpill{padding:5px 10px;border-radius:999px;border:0;background:rgba(255,255,255,.08);color:inherit;font-size:12px;font-weight:600;cursor:pointer}',
      'html[data-theme="light"] .sbp-qpill,body[data-theme="light"] .sbp-qpill{background:rgba(15,23,42,.07)}',
      '.sbp-qpill.on{background:#ffc105;color:#111}',
      '@media (max-width:520px){.sbp-backdrop{align-items:flex-end;padding:0}.sbp-card{max-width:100%;max-height:86vh;border-radius:22px 22px 0 0}}',
      '@keyframes sbpFade{from{opacity:0}to{opacity:1}}'
    ].join('\n');
    var st = document.createElement('style');
    st.id = 'sbPickStyles';
    st.textContent = css;
    document.head.appendChild(st);
  }

  function closeModal() {
    var cur = document.getElementById('dlPickerBackdrop');
    if (cur && cur.parentNode) cur.parentNode.removeChild(cur);
    if (closeModal._esc) {
      document.removeEventListener('keydown', closeModal._esc);
      closeModal._esc = null;
    }
  }

  function buildBackdrop(cardClass) {
    injectStyles();
    closeModal();
    var bd = document.createElement('div');
    bd.id = 'dlPickerBackdrop';
    bd.className = 'sbp-backdrop';
    bd.setAttribute('role', 'dialog');
    bd.setAttribute('aria-modal', 'true');
    var card = document.createElement('div');
    card.className = 'sbp-card' + (cardClass ? ' ' + cardClass : '');
    bd.appendChild(card);
    bd.addEventListener('click', function (e) { if (e.target === bd) closeModal(); });
    closeModal._esc = function (e) {
      if (e.key === 'Escape' || e.key === 'Back') {
        e.preventDefault();
        closeModal();
      }
    };
    document.addEventListener('keydown', closeModal._esc);
    document.body.appendChild(bd);
    return { backdrop: bd, card: card };
  }

  function getSavedQuality() {
    try {
      return {
        remember: localStorage.getItem(PREF_REMEMBER_KEY) === '1',
        quality: Number(localStorage.getItem(PREF_Q_KEY)) || 0
      };
    } catch (e) { return { remember: false, quality: 0 }; }
  }
  function saveQualityPref(remember, height) {
    try {
      localStorage.setItem(PREF_REMEMBER_KEY, remember ? '1' : '0');
      if (height) localStorage.setItem(PREF_Q_KEY, String(height));
    } catch (e) {}
  }
  function resetQualityPref() {
    try {
      localStorage.setItem(PREF_REMEMBER_KEY, '0');
    } catch (e) {}
  }

  function markWatched(seriesTitle, se, ep) {
    var key = normTitle(seriesTitle) + ':s' + (Number(se) || 0) + 'e' + (Number(ep) || 0);
    sessionWatched[key] = true;
  }
  function isSessionWatched(seriesTitle, se, ep) {
    var key = normTitle(seriesTitle) + ':s' + (Number(se) || 0) + 'e' + (Number(ep) || 0);
    return !!sessionWatched[key];
  }

  function getExistingMap(dlItems, seriesTitle) {
    var map = {};
    var want = normTitle(seriesTitle);
    (dlItems || []).forEach(function (it) {
      if (!it || it.status === 'cancelled' || it.status === 'error') return;
      var st = it.seriesTitle ? normTitle(it.seriesTitle) : normTitle(String(it.title || '').split('·')[0]);
      if (want && st && st !== want && st.indexOf(want) !== 0) return;
      var se = Number(it.season) || 0;
      var ep = Number(it.episode) || 0;
      if (ep > 0) {
        var key = se + ':' + ep;
        var done = it.status === 'completed' || it.status === 'done';
        if (!map[key] || done) map[key] = done ? 'completed' : it.status;
      }
    });
    return map;
  }

  function normalizeVariants(rawList, fallbackUrl, ref, kindHint) {
    var list = [];
    var seen = {};
    (rawList || []).forEach(function (q) {
      if (!q || !q.url) return;
      var u = /^\/\//.test(q.url) ? 'https:' + q.url : String(q.url);
      var h = Number(q.height) || parseHeight(q.label || q.quality || q.resolution);
      var fmt = String(q.format || ((/hls/i.test(String(q.kind || '')) || /\.m3u8/i.test(u)) ? 'HLS' : 'MP4')).toUpperCase();
      var k = String(h || '') + '|' + u;
      if (seen[k]) return;
      seen[k] = 1;
      var dur = Number(q.duration) || 0;
      var sz = Number(q.size) || 0;
      var estSz = sz > 0 ? sz : (Number(q.bandwidth) > 0 && dur > 0 ? Math.round((Number(q.bandwidth) / 8) * dur) : 0);
      list.push({
        url: u,
        ref: q.ref || ref || '',
        kind: fmt === 'HLS' || /\.m3u8/i.test(u) ? 'hls' : (q.kind || kindHint || 'mp4'),
        format: fmt,
        height: h,
        bandwidth: Number(q.bandwidth) || 0,
        label: friendlyQualityLabel(h || q.label || q.quality),
        shortLabel: shortQualityTag(h || q.label || q.quality),
        size: estSz,
        sizeHuman: estSz > 0 ? ((sz > 0 ? '' : '~') + humanBytes(estSz)) : (q.sizeHuman || ''),
        audio: String(q.audio || q.lanName || '').trim()
      });
    });
    if (!list.length && fallbackUrl) {
      var u0 = /^\/\//.test(fallbackUrl) ? 'https:' + fallbackUrl : String(fallbackUrl);
      var hls0 = /hls/i.test(String(kindHint || '')) || /\.m3u8/i.test(u0);
      list.push({
        url: u0,
        ref: ref || '',
        kind: hls0 ? 'hls' : 'mp4',
        format: hls0 ? 'HLS' : 'MP4',
        height: 0,
        bandwidth: 0,
        label: 'Auto (Best)',
        shortLabel: 'Auto',
        size: 0,
        sizeHuman: '',
        audio: ''
      });
    }
    list.sort(function (a, b) {
      if (b.height !== a.height) return (b.height || 0) - (a.height || 0);
      return (b.bandwidth || 0) - (a.bandwidth || 0);
    });
    if (list.length > 1 && !list.some(function (x) { return x.shortLabel === 'Auto'; })) {
      var top = list[0];
      list.push({
        url: fallbackUrl && /\.m3u8/i.test(fallbackUrl) ? fallbackUrl : top.url,
        ref: ref || top.ref || '',
        kind: top.kind,
        format: top.format,
        height: 0,
        bandwidth: 0,
        label: 'Auto (Best)',
        shortLabel: 'Auto',
        size: top.size || 0,
        sizeHuman: top.sizeHuman ? ('Up to ' + top.sizeHuman.replace(/^~/, '')) : '',
        audio: top.audio || ''
      });
    }
    return list;
  }

  function matchPreferredVariant(list, prefHeight) {
    if (!list || !list.length) return null;
    if (!prefHeight) return list[0];
    var exact = null, lower = null;
    for (var i = 0; i < list.length; i++) {
      var h = list[i].height || 0;
      if (h === prefHeight) { exact = list[i]; break; }
      if (h > 0 && h <= prefHeight && (!lower || h > lower.height)) lower = list[i];
    }
    return exact || lower || list[0];
  }

  async function defaultProbe(baseUrl, url, ref, kind, headers) {
    var prefix = baseUrl ? String(baseUrl).replace(/\/+$/, '') : '';
    var r = await fetch(prefix + '/api/dl/probe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: url, ref: ref || '', kind: kind || '', headers: headers || undefined })
    });
    if (!r || !r.ok) return null;
    return await r.json();
  }

  async function openQualityPicker(opts) {
    opts = opts || {};
    var variants = normalizeVariants(opts.variants, opts.url, opts.ref, opts.kind);
    if (!opts.skipProbe && variants.length <= 1 && (opts.url || (variants[0] && variants[0].url))) {
      try {
        var pUrl = opts.url || variants[0].url;
        var pRef = opts.ref || (variants[0] && variants[0].ref) || '';
        var pKind = opts.kind || (variants[0] && variants[0].kind) || '';
        var probeRes = opts.probe ? await opts.probe(pUrl, pRef, pKind, opts.headers) : await defaultProbe(opts.apiBase, pUrl, pRef, pKind, opts.headers);
        if (probeRes && Array.isArray(probeRes.variants) && probeRes.variants.length) {
          variants = normalizeVariants(probeRes.variants.map(function (pv) {
            return Object.assign({}, pv, { ref: pRef, audio: opts.audio || '' });
          }), pUrl, pRef, probeRes.kind || pKind);
        }
      } catch (e) {}
    }

    var pref = getSavedQuality();
    if (!opts.forcePrompt && pref.remember && pref.quality > 0 && variants.length) {
      var autoPick = matchPreferredVariant(variants, pref.quality);
      if (autoPick && typeof opts.onConfirm === 'function') {
        opts.onConfirm(autoPick);
        return autoPick;
      }
    }

    return new Promise(function (resolve) {
      var dlg = buildBackdrop('');
      var card = dlg.card;
      var selectedIdx = 0;

      var head = document.createElement('div');
      head.className = 'sbp-head';
      var posterBox = document.createElement('div');
      posterBox.className = 'sbp-poster';
      if (opts.poster) {
        var im = document.createElement('img');
        im.src = opts.poster;
        im.alt = '';
        posterBox.appendChild(im);
      } else {
        posterBox.textContent = String(opts.title || 'S').trim().charAt(0).toUpperCase();
      }
      var ht = document.createElement('div');
      ht.className = 'sbp-htext';
      var hTitle = document.createElement('div');
      hTitle.className = 'sbp-title';
      hTitle.textContent = opts.title || 'Choose quality';
      var hSub = document.createElement('div');
      hSub.className = 'sbp-sub';
      hSub.textContent = 'Select video quality for offline download';
      ht.appendChild(hTitle);
      ht.appendChild(hSub);
      var xBtn = document.createElement('button');
      xBtn.className = 'sbp-x';
      xBtn.type = 'button';
      xBtn.setAttribute('aria-label', 'Close');
      xBtn.innerHTML = '&#215;';
      xBtn.onclick = function () { closeModal(); resolve(null); };
      head.appendChild(posterBox);
      head.appendChild(ht);
      head.appendChild(xBtn);
      card.appendChild(head);

      var body = document.createElement('div');
      body.className = 'sbp-body';
      var optBtns = [];
      variants.forEach(function (v, idx) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'sbp-opt' + (idx === selectedIdx ? ' on' : '');
        var metaParts = [v.format || 'MP4'];
        if (v.audio) metaParts.push(v.audio);
        btn.innerHTML =
          '<span class="sbp-opt-l"><span class="sbp-radio"></span>' +
          '<span><span class="sbp-qname">' + esc(v.label) + '</span>' +
          '<span class="sbp-qmeta">' + esc(metaParts.join(' · ')) + '</span></span></span>' +
          '<span class="sbp-size">' + esc(v.sizeHuman || 'Ready') + '</span>';
        btn.onclick = function () {
          selectedIdx = idx;
          optBtns.forEach(function (b, j) { b.classList.toggle('on', j === idx); });
        };
        optBtns.push(btn);
        body.appendChild(btn);
      });
      card.appendChild(body);

      var remRow = document.createElement('label');
      remRow.className = 'sbp-rem';
      remRow.innerHTML = '<span>Remember my preferred quality</span><input id="sbpRemember" type="checkbox"' + (pref.remember ? ' checked' : '') + ' />';
      card.appendChild(remRow);

      var foot = document.createElement('div');
      foot.className = 'sbp-foot';
      var row = document.createElement('div');
      row.className = 'sbp-foot-row';
      var cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'sbp-btn-sec';
      cancelBtn.textContent = 'Cancel';
      cancelBtn.onclick = function () { closeModal(); resolve(null); };
      var goBtn = document.createElement('button');
      goBtn.type = 'button';
      goBtn.className = 'sbp-btn-pri';
      goBtn.textContent = 'Download';
      goBtn.onclick = function () {
        var chosen = variants[selectedIdx] || variants[0];
        var remEl = document.getElementById('sbpRemember');
        var remOn = !!(remEl && remEl.checked);
        saveQualityPref(remOn, chosen ? (chosen.height || 720) : 720);
        closeModal();
        if (chosen && typeof opts.onConfirm === 'function') opts.onConfirm(chosen);
        resolve(chosen);
      };
      row.appendChild(cancelBtn);
      row.appendChild(goBtn);
      foot.appendChild(row);
      card.appendChild(foot);
    });
  }

  function openBatchEpisodePicker(opts) {
    opts = opts || {};
    var seasons = (opts.seasons || []).map(function (s) {
      return {
        season: Number(s.season != null ? s.season : (s.n != null ? s.n : s.se)) || 1,
        name: s.name || ('Season ' + (s.season || s.n || s.se || 1)),
        episodes: Array.isArray(s.episodes) ? s.episodes.slice() : null,
        maxEp: Number(s.maxEp || s.episode_count || (s.episodes && s.episodes.length) || 0)
      };
    });
    if (!seasons.length) {
      seasons = [{ season: 1, name: 'Season 1', episodes: opts.episodes || [], maxEp: (opts.episodes || []).length }];
    }
    var activeSeason = Number(opts.initialSeason) || seasons[0].season;
    var existingMap = getExistingMap(opts.existingDownloads || [], opts.seriesTitle || '');
    var selectedMap = {}; // "se:ep" -> epObj
    var pref = getSavedQuality();
    var chosenQuality = pref.quality >= 360 ? pref.quality : (Number(opts.initialQuality) || 720);
    var qualities = [
      { h: 1080, label: '1080p' },
      { h: 720, label: '720p' },
      { h: 480, label: '480p' },
      { h: 360, label: '360p' }
    ];

    var dlg = buildBackdrop('sbp-batch');
    var card = dlg.card;

    var head = document.createElement('div');
    head.className = 'sbp-head';
    var posterBox = document.createElement('div');
    posterBox.className = 'sbp-poster';
    if (opts.poster) {
      var im = document.createElement('img');
      im.src = opts.poster;
      im.alt = '';
      posterBox.appendChild(im);
    } else {
      posterBox.textContent = String(opts.seriesTitle || 'S').trim().charAt(0).toUpperCase();
    }
    var ht = document.createElement('div');
    ht.className = 'sbp-htext';
    var hTitle = document.createElement('div');
    hTitle.className = 'sbp-title';
    hTitle.textContent = 'Select Episodes to Download';
    var hSub = document.createElement('div');
    hSub.className = 'sbp-sub';
    hSub.textContent = opts.seriesTitle || 'Series';
    ht.appendChild(hTitle);
    ht.appendChild(hSub);
    var xBtn = document.createElement('button');
    xBtn.className = 'sbp-x';
    xBtn.type = 'button';
    xBtn.setAttribute('aria-label', 'Close');
    xBtn.innerHTML = '&#215;';
    xBtn.onclick = closeModal;
    head.appendChild(posterBox);
    head.appendChild(ht);
    head.appendChild(xBtn);
    card.appendChild(head);

    var body = document.createElement('div');
    body.className = 'sbp-body';

    var seasonBar = document.createElement('div');
    seasonBar.className = 'sbp-seasons';
    if (seasons.length > 1) body.appendChild(seasonBar);

    var tools = document.createElement('div');
    tools.className = 'sbp-tools';
    var btnAll = document.createElement('button');
    btnAll.type = 'button';
    btnAll.className = 'sbp-tool';
    btnAll.textContent = 'Select All in Season';
    var btnUnwatched = document.createElement('button');
    btnUnwatched.type = 'button';
    btnUnwatched.className = 'sbp-tool';
    btnUnwatched.textContent = 'Select Unwatched';
    var btnClear = document.createElement('button');
    btnClear.type = 'button';
    btnClear.className = 'sbp-tool';
    btnClear.textContent = 'Clear';
    tools.appendChild(btnAll);
    tools.appendChild(btnUnwatched);
    tools.appendChild(btnClear);
    body.appendChild(tools);

    var epListHost = document.createElement('div');
    epListHost.className = 'sbp-ep-list';
    body.appendChild(epListHost);
    card.appendChild(body);

    var foot = document.createElement('div');
    foot.className = 'sbp-foot';
    var qStrip = document.createElement('div');
    qStrip.className = 'sbp-qstrip';
    qStrip.appendChild(document.createTextNode('Quality: '));
    var qBtns = [];
    qualities.forEach(function (q) {
      var qb = document.createElement('button');
      qb.type = 'button';
      qb.className = 'sbp-qpill' + (q.h === chosenQuality ? ' on' : '');
      qb.textContent = q.label;
      qb.onclick = function () {
        chosenQuality = q.h;
        qBtns.forEach(function (b, j) { b.classList.toggle('on', qualities[j].h === chosenQuality); });
        updateFooter();
      };
      qBtns.push(qb);
      qStrip.appendChild(qb);
    });
    foot.appendChild(qStrip);

    var footRow = document.createElement('div');
    footRow.className = 'sbp-foot-row';
    var countInfo = document.createElement('div');
    countInfo.className = 'sbp-sub';
    countInfo.style.marginTop = '0';
    var goBtn = document.createElement('button');
    goBtn.type = 'button';
    goBtn.className = 'sbp-btn-pri';
    footRow.appendChild(countInfo);
    footRow.appendChild(goBtn);
    foot.appendChild(footRow);
    card.appendChild(foot);

    function keyOf(se, ep) { return se + ':' + ep; }

    function currentSeasonObj() {
      return seasons.filter(function (x) { return x.season === activeSeason; })[0] || seasons[0];
    }

    function ensureSeasonEpisodes(sn) {
      if (Array.isArray(sn.episodes) && sn.episodes.length) return sn.episodes;
      var out = [];
      for (var i = 1; i <= (sn.maxEp || 0); i++) {
        out.push({ season: sn.season, episode: i, title: 'Episode ' + i });
      }
      return out;
    }

    function updateFooter() {
      var list = Object.keys(selectedMap).map(function (k) { return selectedMap[k]; });
      var n = list.length;
      var estTotal = n * estimateEpBytes(chosenQuality);
      countInfo.textContent = n + ' episode' + (n === 1 ? '' : 's') + ' selected' + (n > 0 ? (' · ~' + humanBytes(estTotal)) : '');
      goBtn.textContent = n > 0 ? ('Download ' + n + ' Episode' + (n === 1 ? '' : 's')) : 'Select episodes';
      goBtn.disabled = n === 0;
    }

    function renderSeasons() {
      seasonBar.innerHTML = '';
      seasons.forEach(function (sn) {
        var tb = document.createElement('button');
        tb.type = 'button';
        tb.className = 'sbp-stab' + (sn.season === activeSeason ? ' on' : '');
        tb.textContent = 'Season ' + sn.season;
        tb.onclick = function () {
          activeSeason = sn.season;
          renderSeasons();
          loadAndPaintEpisodes();
        };
        seasonBar.appendChild(tb);
      });
    }

    function paintEpisodes() {
      var sn = currentSeasonObj();
      var eps = ensureSeasonEpisodes(sn);
      epListHost.innerHTML = '';
      if (!eps.length) {
        epListHost.innerHTML = '<div class="sbp-sub">No episodes found for this season.</div>';
        return;
      }
      eps.forEach(function (ep) {
        var sNum = Number(ep.season != null ? ep.season : sn.season) || sn.season;
        var eNum = Number(ep.episode != null ? ep.episode : (ep.episode_number || ep.n)) || 1;
        var k = keyOf(sNum, eNum);
        var state = existingMap[k] || '';
        var row = document.createElement('button');
        row.type = 'button';
        row.className = 'sbp-ep' + (selectedMap[k] ? ' on' : '');
        var tagHtml = state === 'completed'
          ? '<span class="sbp-ep-tag">&#10003; Offline</span>'
          : (state ? '<span class="sbp-ep-tag q">' + esc(state) + '</span>' : '');
        var epTitle = ep.title || ep.name || ('Episode ' + eNum);
        var label = /^episode\s+\d+$/i.test(epTitle.trim()) ? ('S' + sNum + ' · E' + eNum) : ('S' + sNum + 'E' + eNum + ' · ' + epTitle);
        row.innerHTML =
          '<span class="sbp-chk">' + (selectedMap[k] ? '&#10003;' : '') + '</span>' +
          '<span class="sbp-ep-txt">' + esc(label) + '</span>' + tagHtml;
        row.onclick = function () {
          if (selectedMap[k]) delete selectedMap[k];
          else selectedMap[k] = Object.assign({}, ep, { season: sNum, episode: eNum, title: epTitle });
          paintEpisodes();
          updateFooter();
        };
        epListHost.appendChild(row);
      });
    }

    async function loadAndPaintEpisodes() {
      var sn = currentSeasonObj();
      if ((!sn.episodes || !sn.episodes.length) && typeof opts.fetchSeason === 'function') {
        epListHost.innerHTML = '<div class="sbp-sub">Loading Season ' + sn.season + ' episodes…</div>';
        try {
          var loaded = await opts.fetchSeason(sn.season);
          if (Array.isArray(loaded) && loaded.length) sn.episodes = loaded;
        } catch (e) {}
      }
      paintEpisodes();
      updateFooter();
    }

    btnAll.onclick = function () {
      var sn = currentSeasonObj();
      ensureSeasonEpisodes(sn).forEach(function (ep) {
        var sNum = Number(ep.season != null ? ep.season : sn.season) || sn.season;
        var eNum = Number(ep.episode != null ? ep.episode : (ep.episode_number || ep.n)) || 1;
        selectedMap[keyOf(sNum, eNum)] = Object.assign({}, ep, { season: sNum, episode: eNum, title: ep.title || ep.name || ('Episode ' + eNum) });
      });
      paintEpisodes();
      updateFooter();
    };

    btnUnwatched.onclick = function () {
      var sn = currentSeasonObj();
      ensureSeasonEpisodes(sn).forEach(function (ep) {
        var sNum = Number(ep.season != null ? ep.season : sn.season) || sn.season;
        var eNum = Number(ep.episode != null ? ep.episode : (ep.episode_number || ep.n)) || 1;
        var k = keyOf(sNum, eNum);
        if (existingMap[k] || isSessionWatched(opts.seriesTitle, sNum, eNum)) {
          delete selectedMap[k];
        } else {
          selectedMap[k] = Object.assign({}, ep, { season: sNum, episode: eNum, title: ep.title || ep.name || ('Episode ' + eNum) });
        }
      });
      paintEpisodes();
      updateFooter();
    };

    btnClear.onclick = function () {
      selectedMap = {};
      paintEpisodes();
      updateFooter();
    };

    goBtn.onclick = function () {
      var list = Object.keys(selectedMap).map(function (k) { return selectedMap[k]; })
        .sort(function (a, b) { return (a.season - b.season) || (a.episode - b.episode); });
      if (!list.length) return;
      saveQualityPref(getSavedQuality().remember, chosenQuality);
      closeModal();
      if (typeof opts.onQueueEpisodes === 'function') {
        opts.onQueueEpisodes(list, chosenQuality);
      }
    };

    renderSeasons();
    loadAndPaintEpisodes();
  }

  window.SBPick = {
    openQualityPicker: openQualityPicker,
    openBatchEpisodePicker: openBatchEpisodePicker,
    friendlyQualityLabel: friendlyQualityLabel,
    normalizeVariants: normalizeVariants,
    matchPreferredVariant: matchPreferredVariant,
    getSavedQuality: getSavedQuality,
    saveQualityPref: saveQualityPref,
    resetQualityPref: resetQualityPref,
    markWatched: markWatched,
    isSessionWatched: isSessionWatched,
    getExistingMap: getExistingMap,
    closeModal: closeModal
  };
})();
