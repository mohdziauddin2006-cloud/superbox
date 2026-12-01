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
      '.sbp-ranges{display:flex;gap:6px;overflow-x:auto;padding:2px 0 4px;scrollbar-width:none;-webkit-overflow-scrolling:touch}',
      '.sbp-ranges::-webkit-scrollbar{display:none}',
      '.sbp-rtab{flex:0 0 auto;padding:5px 11px;border-radius:999px;border:1px solid rgba(255,255,255,.09);background:rgba(255,255,255,.055);color:inherit;font-size:11.5px;font-weight:700;font-variant-numeric:tabular-nums;white-space:nowrap;cursor:pointer}',
      'html[data-theme="light"] .sbp-rtab,body[data-theme="light"] .sbp-rtab{background:rgba(15,23,42,.05);border-color:rgba(15,23,42,.1)}',
      '.sbp-rtab.on{background:#ffc105;color:#111;border-color:transparent}',
      '.sbp-status{font-size:11.5px;opacity:.68;margin:0}',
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
    var EP_CHUNK_SIZE = clamp(Number(opts.chunkSize) || 100, 25, 250);
    var totalEpisodesHint = Math.max(0, Number(opts.totalEpisodes) || 0);
    var activeEpHint = opts.activeEpisode && typeof opts.activeEpisode === 'object' ? opts.activeEpisode : null;
    var playableShow = opts.playable !== false;
    function parseSeasonNum(v, fallback) {
      if (v === '' || v == null) return fallback;
      var n = Number(v);
      return isFinite(n) ? n : fallback;
    }
    function parseEpNum(v, fallback) {
      var n = Number(v);
      return isFinite(n) && n > 0 ? n : fallback;
    }
    var seasons = (opts.seasons || []).map(function (s, idx) {
      var seNum = parseSeasonNum(s.season != null ? s.season : (s.n != null ? s.n : s.se), idx + 1);
      var epsList = Array.isArray(s.episodes) && s.episodes.length ? s.episodes.slice() : null;
      var maxEp = Math.max(
        0,
        Number(s.maxEp) || 0,
        Number(s.episode_count) || 0,
        Number(s.totalEpisodes) || 0,
        epsList ? epsList.length : 0
      );
      return {
        season: seNum,
        name: s.name || (seNum === 0 ? 'Specials' : ('Season ' + seNum)),
        episodes: epsList,
        maxEp: maxEp
      };
    });
    if (!seasons.length) {
      var fallbackCount = Math.max(
        Array.isArray(opts.episodes) ? opts.episodes.length : 0,
        totalEpisodesHint,
        (activeEpHint && Number(activeEpHint.episode)) || 0
      );
      seasons = [{
        season: parseSeasonNum(opts.initialSeason, 1),
        name: parseSeasonNum(opts.initialSeason, 1) === 0 ? 'Specials' : 'Season 1',
        episodes: Array.isArray(opts.episodes) && opts.episodes.length ? opts.episodes.slice() : null,
        maxEp: fallbackCount
      }];
    }
    if (seasons.length === 1 && !seasons[0].maxEp && totalEpisodesHint > 0) {
      seasons[0].maxEp = totalEpisodesHint;
    }
    if (activeEpHint) {
      var ahSe = parseSeasonNum(activeEpHint.season, seasons[0].season);
      var ahEp = parseEpNum(activeEpHint.episode, 1);
      var ahSn = seasons.filter(function (x) { return x.season === ahSe; })[0];
      if (ahSn && ahSn.maxEp < ahEp && !(ahSn.episodes && ahSn.episodes.length >= ahEp)) {
        ahSn.maxEp = ahEp;
      }
    }
    var activeSeason = parseSeasonNum(opts.initialSeason, seasons[0].season);
    if (!seasons.some(function (x) { return x.season === activeSeason; })) activeSeason = seasons[0].season;
    var activeRange = 0;
    var loadGen = 0;
    var rowNodes = {}; // "se:ep" -> { row, chk }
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

    var syncNote = document.createElement('div');
    syncNote.className = 'sbp-status';
    syncNote.style.display = 'none';
    body.appendChild(syncNote);

    var rangeBar = document.createElement('div');
    rangeBar.className = 'sbp-ranges';
    rangeBar.setAttribute('role', 'tablist');
    rangeBar.setAttribute('aria-label', 'Episode ranges');
    rangeBar.style.display = 'none';
    body.appendChild(rangeBar);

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

    function normalizeEpisodeList(list, seasonNum) {
      var seen = {};
      var out = [];
      (list || []).forEach(function (ep, idx) {
        if (ep == null) return;
        var isObj = typeof ep === 'object';
        var sNum = isObj ? parseSeasonNum(ep.season != null ? ep.season : ep.season_number, seasonNum) : seasonNum;
        var eNum = isObj ? parseEpNum(ep.episode != null ? ep.episode : (ep.episode_number != null ? ep.episode_number : (ep.n != null ? ep.n : ep.ep)), idx + 1) : parseEpNum(ep, idx + 1);
        if (seen[eNum]) return;
        seen[eNum] = 1;
        var title = isObj ? (ep.title || ep.name || ep.t || ('Episode ' + eNum)) : ('Episode ' + eNum);
        out.push(isObj ? Object.assign({}, ep, { season: sNum, episode: eNum, title: title }) : { season: sNum, episode: eNum, title: title });
      });
      out.sort(function (a, b) { return a.episode - b.episode; });
      return out;
    }

    function ensureSeasonEpisodes(sn) {
      if (Array.isArray(sn.episodes) && sn.episodes.length) {
        return normalizeEpisodeList(sn.episodes, sn.season);
      }
      var count = Math.min(2000, Math.max(0, Number(sn.maxEp) || 0));
      var out = [];
      for (var i = 1; i <= count; i++) {
        out.push({ season: sn.season, episode: i, title: 'Episode ' + i });
      }
      return out;
    }

    function buildRanges(total) {
      var n = Math.max(0, Number(total) || 0);
      var out = [];
      for (var s = 1; s <= n; s += EP_CHUNK_SIZE) {
        var e = Math.min(n, s + EP_CHUNK_SIZE - 1);
        out.push({ start: s, end: e, fromIdx: s - 1, toIdx: e, label: s + '\u2013' + e });
      }
      return out;
    }

    function toggleRowVisual(row, chk, isOn) {
      if (!row) return;
      row.classList.toggle('on', !!isOn);
      if (chk) chk.innerHTML = isOn ? '&#10003;' : '';
    }

    function refreshVisibleSelectionVisuals() {
      Object.keys(rowNodes).forEach(function (k) {
        var ref = rowNodes[k];
        if (ref && ref.row) toggleRowVisual(ref.row, ref.chk, !!selectedMap[k]);
      });
    }

    function setSyncStatus(msg) {
      if (msg) {
        syncNote.textContent = msg;
        syncNote.style.display = 'block';
      } else {
        syncNote.textContent = '';
        syncNote.style.display = 'none';
      }
    }

    function updateFooter() {
      var list = Object.keys(selectedMap).map(function (k) { return selectedMap[k]; });
      var n = list.length;
      var estTotal = n * estimateEpBytes(chosenQuality);
      countInfo.textContent = n + ' episode' + (n === 1 ? '' : 's') + ' selected' + (n > 0 ? (' \u00B7 ~' + humanBytes(estTotal)) : '');
      goBtn.textContent = n > 0 ? ('Download ' + n + ' Episode' + (n === 1 ? '' : 's')) : 'Select episodes';
      goBtn.disabled = n === 0;
    }

    function renderSeasons() {
      seasonBar.innerHTML = '';
      seasons.forEach(function (sn) {
        var tb = document.createElement('button');
        tb.type = 'button';
        tb.className = 'sbp-stab' + (sn.season === activeSeason ? ' on' : '');
        tb.textContent = sn.season === 0 ? 'Specials' : ('Season ' + sn.season);
        tb.onclick = function () {
          activeSeason = sn.season;
          activeRange = 0;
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
      rowNodes = {};
      if (!eps.length) {
        rangeBar.innerHTML = '';
        rangeBar.style.display = 'none';
        epListHost.innerHTML = '<div class="sbp-sub">No episodes found for this season.</div>';
        return;
      }
      var ranges = buildRanges(eps.length);
      activeRange = clamp(activeRange, 0, Math.max(0, ranges.length - 1));
      if (ranges.length > 1) {
        rangeBar.innerHTML = '';
        rangeBar.style.display = 'flex';
        ranges.forEach(function (rg, rIdx) {
          var rb = document.createElement('button');
          rb.type = 'button';
          rb.className = 'sbp-rtab' + (rIdx === activeRange ? ' on' : '');
          rb.textContent = rg.label;
          rb.onclick = function () {
            activeRange = rIdx;
            paintEpisodes();
            try { body.scrollTop = 0; } catch (e) {}
          };
          rangeBar.appendChild(rb);
        });
      } else {
        rangeBar.innerHTML = '';
        rangeBar.style.display = 'none';
      }

      var curRange = ranges[activeRange] || { fromIdx: 0, toIdx: eps.length };
      var slice = eps.slice(curRange.fromIdx, curRange.toIdx);
      var frag = document.createDocumentFragment();
      slice.forEach(function (ep) {
        var sNum = parseSeasonNum(ep.season, sn.season);
        var eNum = parseEpNum(ep.episode != null ? ep.episode : (ep.episode_number || ep.n), 1);
        var k = keyOf(sNum, eNum);
        var state = existingMap[k] || '';
        var row = document.createElement('button');
        row.type = 'button';
        row.className = 'sbp-ep' + (selectedMap[k] ? ' on' : '');
        var tagHtml = state === 'completed'
          ? '<span class="sbp-ep-tag">&#10003; Offline</span>'
          : (state ? '<span class="sbp-ep-tag q">' + esc(state) + '</span>' : '');
        var epTitle = ep.title || ep.name || ('Episode ' + eNum);
        var label = /^episode\s+\d+$/i.test(epTitle.trim()) ? ('S' + sNum + ' \u00B7 E' + eNum) : ('S' + sNum + 'E' + eNum + ' \u00B7 ' + epTitle);
        var chk = document.createElement('span');
        chk.className = 'sbp-chk';
        chk.innerHTML = selectedMap[k] ? '&#10003;' : '';
        var txt = document.createElement('span');
        txt.className = 'sbp-ep-txt';
        txt.textContent = label;
        row.appendChild(chk);
        row.appendChild(txt);
        if (tagHtml) {
          var tmp = document.createElement('span');
          tmp.innerHTML = tagHtml;
          if (tmp.firstChild) row.appendChild(tmp.firstChild);
        }
        rowNodes[k] = { row: row, chk: chk };
        row.onclick = function () {
          var nextOn = !selectedMap[k];
          if (nextOn) selectedMap[k] = Object.assign({}, ep, { season: sNum, episode: eNum, title: epTitle });
          else delete selectedMap[k];
          toggleRowVisual(row, chk, nextOn);
          updateFooter();
        };
        frag.appendChild(row);
      });
      epListHost.appendChild(frag);
    }

    function applyFallbackEpisodes(sn) {
      var count = Math.max(
        sn.maxEp || 0,
        seasons.length === 1 ? totalEpisodesHint : 0,
        (activeEpHint && parseSeasonNum(activeEpHint.season, sn.season) === sn.season) ? parseEpNum(activeEpHint.episode, 1) : 0
      );
      if (count > 0) {
        sn.maxEp = count;
        return;
      }
      if (playableShow || activeEpHint) {
        var epNum = (activeEpHint && parseSeasonNum(activeEpHint.season, sn.season) === sn.season)
          ? parseEpNum(activeEpHint.episode, 1)
          : 1;
        var epTitle = (activeEpHint && activeEpHint.title) || ('Episode ' + epNum);
        sn.episodes = [{ season: sn.season, episode: epNum, title: epTitle }];
        sn.maxEp = Math.max(sn.maxEp, epNum);
      }
    }

    function syncSelectedTitles(sn) {
      (sn.episodes || []).forEach(function (ep) {
        var k = keyOf(sn.season, ep.episode);
        if (selectedMap[k]) {
          selectedMap[k] = Object.assign({}, selectedMap[k], ep, {
            season: sn.season,
            episode: ep.episode,
            title: ep.title || selectedMap[k].title
          });
        }
      });
    }

    async function loadAndPaintEpisodes() {
      var sn = currentSeasonObj();
      var myGen = ++loadGen;
      if (activeEpHint && parseSeasonNum(activeEpHint.season, sn.season) === sn.season && activeRange === 0) {
        var hintIdx = Math.floor(Math.max(0, parseEpNum(activeEpHint.episode, 1) - 1) / EP_CHUNK_SIZE);
        if (hintIdx > 0) activeRange = hintIdx;
      }

      /* Paint immediately (< 100 ms) from cache or known episode counts before network calls. */
      var immediateEps = ensureSeasonEpisodes(sn);
      if (immediateEps.length) {
        setSyncStatus((!sn.episodes || !sn.episodes.length) && typeof opts.fetchSeason === 'function'
          ? ('Refreshing ' + (sn.season === 0 ? 'Specials' : ('Season ' + sn.season)) + ' episode titles\u2026')
          : '');
        paintEpisodes();
        updateFooter();
      } else {
        setSyncStatus('');
        rangeBar.innerHTML = '';
        rangeBar.style.display = 'none';
        epListHost.innerHTML = '<div class="sbp-sub">Loading ' + (sn.season === 0 ? 'Specials' : ('Season ' + sn.season)) + ' episodes\u2026</div>';
        updateFooter();
      }

      if (!sn.episodes || !sn.episodes.length) {
        var loaded = null;
        if (typeof opts.fetchSeason === 'function') {
          try { loaded = await opts.fetchSeason(sn.season); } catch (e) { loaded = null; }
        }
        if (myGen !== loadGen) return;
        if ((!Array.isArray(loaded) || !loaded.length) && typeof opts.resolveEpisodes === 'function') {
          try { loaded = await opts.resolveEpisodes(sn.season); } catch (e) { loaded = null; }
        }
        if (myGen !== loadGen) return;

        if (Array.isArray(loaded) && loaded.length) {
          sn.episodes = normalizeEpisodeList(loaded, sn.season);
          sn.maxEp = Math.max(sn.maxEp, sn.episodes.length);
          syncSelectedTitles(sn);
        } else if (!ensureSeasonEpisodes(sn).length) {
          applyFallbackEpisodes(sn);
        }
      }

      if (myGen !== loadGen) return;
      setSyncStatus('');
      paintEpisodes();
      updateFooter();
    }

    btnAll.onclick = function () {
      var sn = currentSeasonObj();
      ensureSeasonEpisodes(sn).forEach(function (ep) {
        var sNum = parseSeasonNum(ep.season, sn.season);
        var eNum = parseEpNum(ep.episode != null ? ep.episode : (ep.episode_number || ep.n), 1);
        selectedMap[keyOf(sNum, eNum)] = Object.assign({}, ep, { season: sNum, episode: eNum, title: ep.title || ep.name || ('Episode ' + eNum) });
      });
      refreshVisibleSelectionVisuals();
      updateFooter();
    };

    btnUnwatched.onclick = function () {
      var sn = currentSeasonObj();
      ensureSeasonEpisodes(sn).forEach(function (ep) {
        var sNum = parseSeasonNum(ep.season, sn.season);
        var eNum = parseEpNum(ep.episode != null ? ep.episode : (ep.episode_number || ep.n), 1);
        var k = keyOf(sNum, eNum);
        if (existingMap[k] || isSessionWatched(opts.seriesTitle, sNum, eNum)) {
          delete selectedMap[k];
        } else {
          selectedMap[k] = Object.assign({}, ep, { season: sNum, episode: eNum, title: ep.title || ep.name || ('Episode ' + eNum) });
        }
      });
      refreshVisibleSelectionVisuals();
      updateFooter();
    };

    btnClear.onclick = function () {
      selectedMap = {};
      refreshVisibleSelectionVisuals();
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
