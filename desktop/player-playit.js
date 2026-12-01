/* player-playit.js — PLAYit-Class Internal Cinema Player HUD, Gestures & Slide-Over Drawer
   Shared cleanly across SuperBox Desktop, Android Mobile, and Android TV. */
(function () {
  'use strict';
  if (window.SBPlayit) return;

  var ASPECTS = ['Fit', 'Fill', 'Crop', '16:9', '4:3', '100%'];
  var SPEEDS = [0.25, 0.5, 0.75, 1.0, 1.25, 1.5, 2.0, 2.5, 3.0];

  var ST = {
    attached: false,
    platform: 'desktop',
    root: null,
    stage: null,
    video: null,
    hudTop: null,
    hudBottom: null,
    seekInput: null,
    aspect: 0,
    speed: 1,
    boost: 1,
    bright: 1,
    zoom: 1,
    panX: 0,
    panY: 0,
    locked: false,
    bg: false,
    loopOne: false,
    night: false,
    subSize: 'md',
    subOffset: 0,
    a: null,
    b: null,
    sleepAt: 0,
    sleepT: null,
    remainMode: false,
    drawerOpen: false,
    hold2x: false,
    savedSpeed: 1,
    subUrl: '',
    hudTimer: null,
    clockTimer: null,
    opts: {}
  };

  var UI = {};

  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
  function num(v, d) { var n = Number(v); return isFinite(n) ? n : (d || 0); }
  function fmtTime(sec) {
    var s = Math.max(0, Math.floor(num(sec, 0)));
    var h = Math.floor(s / 3600);
    var m = Math.floor((s % 3600) / 60);
    var r = s % 60;
    return (h ? h + ':' + (m < 10 ? '0' : '') + m : m) + ':' + (r < 10 ? '0' : '') + r;
  }
  function notify(msg) {
    if (ST.opts && typeof ST.opts.toast === 'function') { ST.opts.toast(msg); return; }
  }
  function mk(tag, cls, html) {
    var d = document.createElement(tag);
    if (cls) d.className = cls;
    if (html != null) d.innerHTML = html;
    return d;
  }

  /* ------------------------------------------------ Web Audio 0-200% GainNode */
  function ensureGainNode() {
    var v = ST.video;
    if (!v) return null;
    if (v.__sbGain) return v.__sbGain;
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      var ctx = v.__sbAc || new AC();
      v.__sbAc = ctx;
      var src = ctx.createMediaElementSource(v);
      var gain = ctx.createGain();
      gain.gain.value = 1;
      src.connect(gain);
      gain.connect(ctx.destination);
      v.__sbGain = gain;
    } catch (e) { v.__sbGain = null; }
    return v.__sbGain;
  }

  function applyBoost(val, quiet) {
    var b = clamp(num(val, 1), 0, 2);
    ST.boost = b;
    var v = ST.video;
    if (v) {
      if (b <= 1.01) {
        try { v.volume = clamp(b, 0, 1); v.muted = b <= 0.005; } catch (e) {}
        if (v.__sbGain) { try { v.__sbGain.gain.value = 1; } catch (e) {} }
      } else {
        try { v.volume = 1; v.muted = false; } catch (e) {}
        var g = ensureGainNode();
        try { if (v.__sbAc && v.__sbAc.state === 'suspended') v.__sbAc.resume(); } catch (e) {}
        if (g) { try { g.gain.value = b; } catch (e) {} }
      }
    }
    syncVolumeInputs();
    if (!quiet) showVertHud('vol', Math.round(b * 100));
  }

  function syncVolumeInputs() {
    var v = ST.video;
    var volSlider = document.getElementById('pVol');
    if (volSlider && v && !volSlider.dataset.dragging) {
      volSlider.value = String(v.muted ? 0 : clamp(v.volume, 0, 1));
    }
    var muteBtn = document.getElementById('pMute');
    if (muteBtn && v) {
      muteBtn.innerHTML = (v.muted || v.volume === 0 || ST.boost <= 0.005)
        ? '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 5 6 9H2v6h4l5 4V5z"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>'
        : '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>';
    }
  }

  /* --------------------------------------------------- Visual / Aspect / Zoom */
  function applyLook() {
    var v = ST.video;
    if (!v) return;
    var aName = ASPECTS[ST.aspect] || 'Fit';
    v.setAttribute('data-pi-aspect', aName);

    var f = [];
    if (ST.night) f.push('sepia(0.32)', 'saturate(0.82)');
    if (ST.bright > 1.01) f.push('brightness(' + ST.bright.toFixed(2) + ')');
    v.style.filter = f.join(' ');

    if (UI.brightScrim) {
      var dimOpacity = ST.bright < 1 ? clamp(1 - ST.bright, 0, 0.78) : 0;
      UI.brightScrim.style.opacity = dimOpacity.toFixed(3);
    }

    var baseScale = aName === '100%' ? 1.18 : 1;
    var totalScale = clamp(baseScale * ST.zoom, 1, 3.6);
    if (ST.zoom <= 1.02) { ST.panX = 0; ST.panY = 0; }
    v.style.objectFit = (aName === 'Fill' || aName === '4:3') ? 'fill' : (aName === 'Crop' || aName === '16:9' || aName === '100%' ? 'cover' : 'contain');
    v.style.transform = (totalScale > 1.01 || ST.panX || ST.panY)
      ? 'translate3d(' + ST.panX.toFixed(1) + 'px,' + ST.panY.toFixed(1) + 'px,0) scale(' + totalScale.toFixed(3) + ')'
      : 'none';

    if (UI.zoomPill) {
      var showZ = ST.zoom > 1.06;
      UI.zoomPill.classList.toggle('show', showZ);
      if (showZ) UI.zoomPill.textContent = ST.zoom.toFixed(1) + 'x \u00B7 Reset Zoom';
    }
    var aspDesk = document.getElementById('pAspect');
    var aspMob = document.getElementById('pAspectLabel');
    if (aspDesk) aspDesk.textContent = aName;
    if (aspMob) aspMob.textContent = aName;
    if (ST.root) ST.root.setAttribute('data-pi-sub', ST.subSize);
    applySubtitleStyle();
  }

  function applySubtitleStyle() {
    try {
      var raw = localStorage.getItem('sb.player.subStyle');
      var cfg = raw ? JSON.parse(raw) : {};
      var font = cfg.fontFamily || 'system-ui, -apple-system, sans-serif';
      var sizePx = Math.max(14, Math.min(34, Number(cfg.fontSizePx) || 20));
      var color = cfg.color || '#ffffff';
      var bgAlpha = cfg.bgOpacity != null ? Math.max(0, Math.min(1, Number(cfg.bgOpacity) / 100)) : 0.65;
      var pos = cfg.position || 'bottom';

      var st = document.getElementById('sbSubStyle');
      if (!st) {
        st = document.createElement('style');
        st.id = 'sbSubStyle';
        document.head.appendChild(st);
      }
      st.textContent = '#pVideo::cue{font-family:' + font + ';font-size:' + sizePx + 'px;color:' + color +
        ';background-color:rgba(8,10,16,' + bgAlpha.toFixed(2) + ');text-shadow:0 2px 6px rgba(0,0,0,0.85);}';
      var v = ST.video;
      if (v && v.textTracks) {
        var lineVal = pos === 'top' ? 10 : (pos === 'raised' ? 78 : -2);
        for (var i = 0; i < v.textTracks.length; i++) {
          var cues = v.textTracks[i].cues;
          if (!cues) continue;
          for (var j = 0; j < cues.length; j++) {
            try { cues[j].line = lineVal; } catch (e2) {}
          }
        }
      }
    } catch (e) {}
  }

  function setBrightness(level, quiet) {
    var b = clamp(num(level, 1), 0.15, 1.35);
    ST.bright = b;
    try {
      if (window.SBAndroid && window.SBAndroid.setScreenBrightness) {
        window.SBAndroid.setScreenBrightness(clamp(b / 1.15, 0.04, 1));
      }
    } catch (e) {}
    applyLook();
    if (!quiet) showVertHud('bright', Math.round(clamp((b - 0.15) / 1.0, 0, 1) * 100));
  }

  function cycleAspect() {
    ST.aspect = (ST.aspect + 1) % ASPECTS.length;
    applyLook();
    showCenterPill('Aspect: ' + ASPECTS[ST.aspect]);
    if (ST.drawerOpen) renderDrawer();
  }

  function setAspectIndex(idx) {
    ST.aspect = ((idx % ASPECTS.length) + ASPECTS.length) % ASPECTS.length;
    applyLook();
    if (ST.drawerOpen) renderDrawer();
  }

  function setSpeed(sp, quiet) {
    var s = clamp(num(sp, 1), 0.25, 3.0);
    ST.speed = s;
    if (ST.video && !ST.hold2x) {
      try { ST.video.playbackRate = s; } catch (e) {}
    }
    var spMob = document.getElementById('pSpeedLabel');
    if (spMob) spMob.textContent = s + 'x';
    if (UI.topSpeedPill) UI.topSpeedPill.textContent = s + 'x';
    if (!quiet) showCenterPill('Speed ' + s + 'x');
    if (ST.drawerOpen) renderDrawer();
  }

  function resetZoom() {
    ST.zoom = 1; ST.panX = 0; ST.panY = 0;
    applyLook();
  }

  /* --------------------------------------------------- Overlay HUD Helpers */
  var HUD_IDLE_MS = 2500;

  function isHudPinned() {
    var v = ST.video;
    if (!v || v.paused || v.ended) return true;
    if (ST.drawerOpen || ST.scrubbing) return true;
    var menu = document.getElementById('pMenu');
    if (menu && !menu.classList.contains('hidden')) return true;
    var sheet = document.getElementById('sheet');
    if (sheet && sheet.classList.contains('open')) return true;
    if (ST.opts && typeof ST.opts.isPinned === 'function' && ST.opts.isPinned()) return true;
    var ae = document.activeElement;
    if (ae && (ae.id === 'pSeason' || ae.id === 'pEp' || (ae.closest && (ae.closest('#pMenu') || ae.closest('.pi-drawer'))))) return true;
    return false;
  }

  function showHud(keepAlive) {
    if (!ST.root || ST.locked) return;
    ST.root.classList.remove('pi-hud-idle');
    var ui = document.getElementById('pUi');
    if (ui) ui.classList.remove('hide');
    clearTimeout(ST.hudTimer);
    if (keepAlive || isHudPinned()) return;
    ST.hudTimer = setTimeout(function () {
      if (ST.root && !ST.locked && !isHudPinned()) {
        ST.root.classList.add('pi-hud-idle');
        var ui2 = document.getElementById('pUi');
        if (ui2) ui2.classList.add('hide');
      }
    }, HUD_IDLE_MS);
  }

  function hideHud() {
    if (isHudPinned()) { showHud(); return; }
    clearTimeout(ST.hudTimer);
    if (ST.root) ST.root.classList.add('pi-hud-idle');
    var ui = document.getElementById('pUi');
    if (ui) ui.classList.add('hide');
  }

  function toggleHud() {
    if (!ST.root) return;
    if (ST.locked) {
      pulseUnlockBanner();
      return;
    }
    if (ST.root.classList.contains('pi-hud-idle') || isHudPinned()) showHud();
    else hideHud();
  }

  function pulseUnlockBanner() {
    var un = document.getElementById('pUnlock');
    if (!un) return;
    un.classList.remove('hidden');
    un.classList.add('pi-unlock-pop');
    clearTimeout(un._t);
    un._t = setTimeout(function () {
      if (ST.locked) un.classList.remove('pi-unlock-pop');
    }, 2200);
  }

  function toggleLock() {
    ST.locked = !ST.locked;
    if (ST.root) ST.root.classList.toggle('p-locked', ST.locked);
    if (ST.stage) ST.stage.classList.toggle('p-locked', ST.locked);
    var un = document.getElementById('pUnlock');
    if (un) un.classList.toggle('hidden', !ST.locked);
    if (UI.edgeLock) UI.edgeLock.classList.toggle('on', ST.locked);
    var lockBtn = document.getElementById('pLock');
    if (lockBtn) lockBtn.classList.toggle('on', ST.locked);
    if (ST.locked) {
      hideHud();
      pulseUnlockBanner();
    } else {
      showHud();
    }
    if (ST.drawerOpen) renderDrawer();
  }

  function showCenterPill(txt) {
    var pill = UI.seekHud || document.getElementById('pGauge') || document.getElementById('pGesture');
    if (!pill) return;
    pill.textContent = txt;
    pill.classList.add('show');
    clearTimeout(pill._t);
    pill._t = setTimeout(function () { pill.classList.remove('show'); }, 850);
  }

  function showVertHud(kind, pct) {
    if (!UI.vertHud) return;
    var p = clamp(Math.round(pct), 0, 200);
    var isBoost = kind === 'vol' && p > 100;
    UI.vertHud.setAttribute('data-kind', kind);
    UI.vertHud.classList.toggle('boost', isBoost);
    var icon = kind === 'bright'
      ? '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.1"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M2 12h2m16 0h2M4.9 19.1l1.4-1.4m11.4-11.4 1.4-1.4"/></svg>'
      : '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.1"><path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>';
    UI.vertIcon.innerHTML = icon;
    var maxScale = kind === 'vol' ? 200 : 100;
    var fillPct = clamp((p / maxScale) * 100, 0, 100);
    UI.vertFill.style.height = fillPct + '%';
    UI.vertLabel.textContent = p + '%' + (isBoost ? ' Boost' : '');
    UI.vertHud.classList.add('show');
    clearTimeout(UI.vertHud._t);
    UI.vertHud._t = setTimeout(function () { UI.vertHud.classList.remove('show'); }, 900);
  }

  var dblState = { lastT: 0, lastZone: '', accum: 0, timer: null, resetT: null };
  function triggerDoubleTapSeek(side) {
    var v = ST.video;
    if (!v) return;
    var delta = side === 'left' ? -10 : 10;
    var d = isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
    var cur = num(v.currentTime, 0);
    var nt = d > 0 ? clamp(cur + delta, 0, d - 0.15) : Math.max(0, cur + delta);
    try { v.currentTime = nt; } catch (e) {}
    dblState.accum = (dblState.lastZone === side ? dblState.accum : 0) + 10;
    dblState.lastZone = side;
    clearTimeout(dblState.resetT);
    dblState.resetT = setTimeout(function () { dblState.accum = 0; }, 850);

    var rip = side === 'left' ? UI.rippleL : UI.rippleR;
    if (rip) {
      rip.innerHTML = side === 'left'
        ? '<span>\u00AB ' + dblState.accum + 's</span>'
        : '<span>' + dblState.accum + 's \u00BB</span>';
      rip.classList.remove('show');
      void rip.offsetWidth;
      rip.classList.add('show');
      clearTimeout(rip._t);
      rip._t = setTimeout(function () { rip.classList.remove('show'); }, 650);
    }
    syncTimelineUI();
  }

  /* --------------------------------------------------- Timeline & Buffered Bar */
  function syncTimelineUI() {
    var v = ST.video;
    if (!v) return;
    var cur = num(v.currentTime, 0);
    var dur = isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
    var playPct = dur > 0 ? clamp((cur / dur) * 100, 0, 100) : 0;

    var bufEnd = 0;
    try {
      if (v.buffered && v.buffered.length) {
        for (var i = 0; i < v.buffered.length; i++) {
          var bs = v.buffered.start(i), be = v.buffered.end(i);
          if (cur >= bs - 0.5 && be > bufEnd) bufEnd = be;
          else if (be > bufEnd) bufEnd = be;
        }
      }
    } catch (e) {}
    var bufPct = dur > 0 ? clamp((bufEnd / dur) * 100, 0, 100) : 0;

    if (UI.seekFill) UI.seekFill.style.width = playPct.toFixed(2) + '%';
    if (UI.seekBuf) UI.seekBuf.style.width = bufPct.toFixed(2) + '%';

    // Update desktop & mobile time displays if remaining toggle active
    if (ST.remainMode && dur > 0) {
      var remTxt = '-' + fmtTime(Math.max(0, dur - cur));
      var pDurEl = document.getElementById('pDur');
      if (pDurEl) pDurEl.textContent = remTxt;
      var pTimeEl = document.getElementById('pTime');
      if (pTimeEl) pTimeEl.textContent = fmtTime(cur) + ' / ' + remTxt;
    }
  }

  function updateMobileStatusClock() {
    if (!UI.clockEl) return;
    var now = new Date();
    var hh = now.getHours();
    var mm = now.getMinutes();
    var timeStr = (hh < 10 ? '0' : '') + hh + ':' + (mm < 10 ? '0' : '') + mm;
    var batStr = '';
    try {
      if (window.SBAndroid && window.SBAndroid.getBatteryPct) {
        var bp = window.SBAndroid.getBatteryPct();
        if (bp >= 0) batStr = ' \u00B7 ' + bp + '%';
      }
    } catch (e) {}
    UI.clockEl.textContent = timeStr + batStr;
  }

  /* --------------------------------------------------- Screenshot, PiP, BG, A-B */
  function takeScreenshot() {
    var v = ST.video;
    if (!v) return;
    if (UI.flash) {
      UI.flash.classList.remove('snap');
      void UI.flash.offsetWidth;
      UI.flash.classList.add('snap');
    }
    try {
      var c = document.createElement('canvas');
      c.width = v.videoWidth || 1280;
      c.height = v.videoHeight || 720;
      c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
      var url = c.toDataURL('image/png');
      var fname = 'SuperBox-' + Date.now() + '.png';
      if (window.SB && window.SB.saveScreenshot) {
        window.SB.saveScreenshot(url, fname);
      } else if (window.SBAndroid && window.SBAndroid.saveScreenshot) {
        window.SBAndroid.saveScreenshot(url, fname);
      } else {
        var a = document.createElement('a');
        a.href = url;
        a.download = fname;
        a.click();
      }
      notify('Screenshot saved');
    } catch (e) {
      notify('Screenshot unavailable for this stream');
    }
  }

  function togglePip() {
    var v = ST.video;
    try {
      if (window.SBAndroid && window.SBAndroid.pip) { window.SBAndroid.pip(); return; }
    } catch (e) {}
    try {
      if (document.pictureInPictureElement) { document.exitPictureInPicture(); return; }
      if (document.pictureInPictureEnabled && v && v.requestPictureInPicture) {
        v.requestPictureInPicture();
        return;
      }
    } catch (e) {}
    notify('Picture-in-Picture is not supported for this stream');
  }

  function toggleBgAudio(nextState) {
    ST.bg = nextState == null ? !ST.bg : !!nextState;
    try { if (window.SBAndroid && window.SBAndroid.keepAudio) window.SBAndroid.keepAudio(ST.bg); } catch (e) {}
    if (UI.topBgBtn) UI.topBgBtn.classList.toggle('on', ST.bg);
    notify(ST.bg ? 'Background Play on \u00B7 Audio keeps playing minimized' : 'Background Play off');
    if (ST.drawerOpen) renderDrawer();
  }

  function toggleLoopOne() {
    ST.loopOne = !ST.loopOne;
    if (ST.video) ST.video.loop = ST.loopOne;
    notify(ST.loopOne ? 'Repeat video enabled' : 'Repeat video off');
    if (ST.drawerOpen) renderDrawer();
  }

  function markAB(which) {
    var v = ST.video;
    if (!v) return;
    if (which === 'a') {
      ST.a = num(v.currentTime, 0);
      ST.b = null;
      notify('A set at ' + fmtTime(ST.a));
    } else if (which === 'b') {
      if (ST.a == null) { notify('Set Point A first'); return; }
      var t = num(v.currentTime, 0);
      if (t <= ST.a) { ST.b = ST.a; ST.a = t; } else ST.b = t;
      notify('A\u2013B loop ' + fmtTime(ST.a) + ' \u2013 ' + fmtTime(ST.b));
    } else {
      ST.a = null; ST.b = null;
      notify('A\u2013B loop cleared');
    }
    if (ST.drawerOpen) renderDrawer();
  }

  function setSleep(min) {
    clearTimeout(ST.sleepT);
    ST.sleepT = null;
    ST.sleepAt = 0;
    if (!min) {
      notify('Sleep timer off');
      if (ST.drawerOpen) renderDrawer();
      return;
    }
    ST.sleepAt = Date.now() + min * 60000;
    ST.sleepT = setTimeout(function () {
      ST.sleepAt = 0;
      if (ST.video) { try { ST.video.pause(); } catch (e) {} }
      notify('Sleep timer paused playback');
      if (ST.drawerOpen) renderDrawer();
    }, min * 60000);
    notify('Playback will pause in ' + min + ' min');
    if (ST.drawerOpen) renderDrawer();
  }

  /* --------------------------------------------------- Subtitles Loader + Sync */
  function shiftSubOffset(deltaSec) {
    var v = ST.video;
    if (!v || !v.textTracks) return;
    if (deltaSec === 0) deltaSec = -ST.subOffset;
    var next = Math.round((ST.subOffset + deltaSec) * 10) / 10;
    var diff = Math.round((next - ST.subOffset) * 10) / 10;
    if (!diff) return;
    ST.subOffset = next;
    try {
      for (var i = 0; i < v.textTracks.length; i++) {
        var tr = v.textTracks[i];
        if (!tr.cues) continue;
        for (var j = 0; j < tr.cues.length; j++) {
          var c = tr.cues[j];
          c.startTime = Math.max(0, c.startTime + diff);
          c.endTime = Math.max(c.startTime + 0.2, c.endTime + diff);
        }
      }
    } catch (e) {}
    notify('Subtitle sync: ' + (ST.subOffset > 0 ? '+' : '') + ST.subOffset.toFixed(1) + 's');
    if (ST.drawerOpen) renderDrawer();
  }

  function loadLocalSubtitle() {
    var v = ST.video;
    if (!v) return;
    var input = document.createElement('input');
    input.type = 'file';
    input.accept = '.vtt,.srt,text/vtt,text/plain';
    input.onchange = function () {
      var file = input.files && input.files[0];
      if (!file) return;
      var reader = new FileReader();
      reader.onload = function () {
        var text = String(reader.result || '');
        if (!/^WEBVTT/i.test(text)) {
          text = 'WEBVTT\n\n' + text
            .replace(/\r/g, '')
            .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2')
            .replace(/(\d{2}:\d{2}),(\d{3})/g, '00:$1.$2');
        }
        try {
          if (ST.subUrl) URL.revokeObjectURL(ST.subUrl);
          ST.subUrl = URL.createObjectURL(new Blob([text], { type: 'text/vtt' }));
          var old = v.querySelector('track[data-sb-sub]');
          if (old) old.remove();
          var tr = document.createElement('track');
          tr.kind = 'subtitles';
          tr.label = file.name.replace(/\.(srt|vtt)$/i, '');
          tr.srclang = 'und';
          tr.src = ST.subUrl;
          tr.setAttribute('data-sb-sub', '1');
          tr.default = true;
          v.appendChild(tr);
          setTimeout(function () {
            try {
              for (var i = 0; i < v.textTracks.length - 1; i++) v.textTracks[i].mode = 'disabled';
              v.textTracks[v.textTracks.length - 1].mode = 'showing';
              if (ST.opts && typeof ST.opts.syncUI === 'function') ST.opts.syncUI();
            } catch (e) {}
            if (ST.drawerOpen) renderDrawer();
          }, 140);
          notify('Loaded subtitle: ' + tr.label);
        } catch (e) { notify('Could not parse subtitle file'); }
      };
      reader.readAsText(file);
    };
    input.click();
  }

  /* --------------------------------------------------- Slide-Over Utility Drawer */
  function openDrawer() {
    ST.drawerOpen = true;
    showHud(true);
    renderDrawer();
    if (UI.drawerBack) {
      UI.drawerBack.classList.remove('hidden');
      requestAnimationFrame(function () {
        if (UI.drawerBack) UI.drawerBack.classList.add('open');
      });
    }
  }

  function closeDrawer() {
    ST.drawerOpen = false;
    if (UI.drawerBack) {
      UI.drawerBack.classList.remove('open');
      setTimeout(function () {
        if (!ST.drawerOpen && UI.drawerBack) UI.drawerBack.classList.add('hidden');
      }, 240);
    }
    showHud();
  }

  function renderDrawer() {
    if (!UI.drawerBody) return;
    var v = ST.video;
    var body = UI.drawerBody;
    body.innerHTML = '';

    function section(title) {
      var sec = mk('div', 'pi-dr-sec');
      sec.appendChild(mk('div', 'pi-dr-lbl', title));
      return sec;
    }

    // 1. Quality / Source tracks if available
    var quals = (ST.opts.getQualities && ST.opts.getQualities()) || [];
    if (quals.length) {
      var qSec = section('Quality');
      var qRow = mk('div', 'pi-chips');
      quals.forEach(function (q) {
        var b = mk('button', 'pi-chip' + (q.active ? ' on' : ''));
        b.type = 'button';
        b.textContent = q.label;
        b.onclick = function () { if (q.select) q.select(); renderDrawer(); };
        qRow.appendChild(b);
      });
      qSec.appendChild(qRow);
      body.appendChild(qSec);
    }

    // 2. Speed Grid
    var spSec = section('Playback Speed');
    var spRow = mk('div', 'pi-chips');
    var curSp = v ? num(v.playbackRate, ST.speed) : ST.speed;
    SPEEDS.forEach(function (sp) {
      var b = mk('button', 'pi-chip' + (Math.abs(curSp - sp) < 0.02 ? ' on' : ''));
      b.type = 'button';
      b.textContent = sp === 1 ? '1.0x' : (sp + 'x');
      b.onclick = function () { setSpeed(sp); };
      spRow.appendChild(b);
    });
    spSec.appendChild(spRow);
    body.appendChild(spSec);

    // 3. Audio Tracks + Boost
    var aSec = section('Audio & Volume Boost');
    var aTracks = (ST.opts.getAudioTracks && ST.opts.getAudioTracks()) || [];
    if (aTracks.length > 1) {
      var aRow = mk('div', 'pi-chips');
      aTracks.forEach(function (a) {
        var b = mk('button', 'pi-chip' + (a.active ? ' on' : ''));
        b.type = 'button';
        b.textContent = a.label;
        b.onclick = function () { if (a.select) a.select(); renderDrawer(); };
        aRow.appendChild(b);
      });
      aSec.appendChild(aRow);
    }
    var bRow = mk('div', 'pi-chips');
    [1, 1.25, 1.5, 1.75, 2].forEach(function (bv) {
      var pct = Math.round(bv * 100);
      var curP = Math.round(ST.boost * 100);
      var b = mk('button', 'pi-chip' + (Math.abs(curP - pct) <= 6 ? ' on' : ''));
      b.type = 'button';
      b.textContent = pct + '%';
      b.onclick = function () { applyBoost(bv, false); renderDrawer(); };
      bRow.appendChild(b);
    });
    aSec.appendChild(bRow);
    body.appendChild(aSec);

    // 4. Subtitles + Delay Sync
    var subSec = section('Subtitles & Sync');
    var sRow = mk('div', 'pi-chips');
    var tts = (v && v.textTracks) ? v.textTracks : [];
    var anySubOn = false;
    for (var ti = 0; ti < tts.length; ti++) { if (tts[ti].mode === 'showing') anySubOn = true; }
    var offB = mk('button', 'pi-chip' + (!anySubOn ? ' on' : ''), 'Off');
    offB.type = 'button';
    offB.onclick = function () {
      for (var k = 0; k < tts.length; k++) tts[k].mode = 'disabled';
      if (ST.opts.syncUI) ST.opts.syncUI();
      renderDrawer();
    };
    sRow.appendChild(offB);
    for (var tj = 0; tj < tts.length; tj++) {
      (function (idx) {
        var t = tts[idx];
        var tb = mk('button', 'pi-chip' + (t.mode === 'showing' ? ' on' : ''), t.label || t.language || ('Track ' + (idx + 1)));
        tb.type = 'button';
        tb.onclick = function () {
          for (var k = 0; k < tts.length; k++) tts[k].mode = k === idx ? 'showing' : 'disabled';
          if (ST.opts.syncUI) ST.opts.syncUI();
          renderDrawer();
        };
        sRow.appendChild(tb);
      })(tj);
    }
    var loadS = mk('button', 'pi-chip', '+ Load .srt/.vtt');
    loadS.type = 'button';
    loadS.onclick = loadLocalSubtitle;
    sRow.appendChild(loadS);
    subSec.appendChild(sRow);

    var szRow = mk('div', 'pi-row-inline');
    szRow.appendChild(mk('span', '', 'Size'));
    var szGrp = mk('div', 'pi-chips');
    [['sm', 'Small'], ['md', 'Medium'], ['lg', 'Large']].forEach(function (p) {
      var b = mk('button', 'pi-chip' + (ST.subSize === p[0] ? ' on' : ''), p[1]);
      b.type = 'button';
      b.onclick = function () { ST.subSize = p[0]; applyLook(); renderDrawer(); };
      szGrp.appendChild(b);
    });
    szRow.appendChild(szGrp);
    subSec.appendChild(szRow);

    var synRow = mk('div', 'pi-row-inline');
    synRow.appendChild(mk('span', '', 'Delay (' + (ST.subOffset > 0 ? '+' : '') + ST.subOffset.toFixed(1) + 's)'));
    var synGrp = mk('div', 'pi-chips');
    [-0.5, -0.1, 0, 0.1, 0.5].forEach(function (dv) {
      var b = mk('button', 'pi-chip', dv === 0 ? 'Reset' : ((dv > 0 ? '+' : '') + dv + 's'));
      b.type = 'button';
      b.onclick = function () { shiftSubOffset(dv); };
      synGrp.appendChild(b);
    });
    synRow.appendChild(synGrp);
    subSec.appendChild(synRow);
    body.appendChild(subSec);

    // 5. Display & Aspect Ratio
    var dSec = section('Screen & Aspect');
    var aList = mk('div', 'pi-chips');
    ASPECTS.forEach(function (a, i) {
      var b = mk('button', 'pi-chip' + (ST.aspect === i ? ' on' : ''), a);
      b.type = 'button';
      b.onclick = function () { setAspectIndex(i); };
      aList.appendChild(b);
    });
    dSec.appendChild(aList);
    var dispBtns = mk('div', 'pi-chips');
    var nBtn = mk('button', 'pi-chip' + (ST.night ? ' on' : ''), 'Night Filter');
    nBtn.type = 'button';
    nBtn.onclick = function () { ST.night = !ST.night; applyLook(); renderDrawer(); };
    dispBtns.appendChild(nBtn);
    if (ST.zoom > 1.05) {
      var rzBtn = mk('button', 'pi-chip on', 'Reset Zoom (' + ST.zoom.toFixed(1) + 'x)');
      rzBtn.type = 'button';
      rzBtn.onclick = function () { resetZoom(); renderDrawer(); };
      dispBtns.appendChild(rzBtn);
    }
    dSec.appendChild(dispBtns);
    body.appendChild(dSec);

    // 6. Playback Tools
    var tSec = section('Player Tools');
    var toolsGrid = mk('div', 'pi-tool-grid');
    function addTool(label, active, fn) {
      var b = mk('button', 'pi-tool' + (active ? ' on' : ''), label);
      b.type = 'button';
      b.onclick = fn;
      toolsGrid.appendChild(b);
    }
    addTool('Background Play', ST.bg, function () { toggleBgAudio(); });
    addTool('Floating PiP', false, function () { closeDrawer(); togglePip(); });
    addTool('Repeat Video', ST.loopOne, toggleLoopOne);
    addTool('Screenshot', false, function () { closeDrawer(); takeScreenshot(); });
    addTool(ST.locked ? 'Unlock Touch' : 'Lock Screen', ST.locked, function () { closeDrawer(); toggleLock(); });
    addTool('Sleep ' + (ST.sleepAt ? Math.max(1, Math.round((ST.sleepAt - Date.now()) / 60000)) + 'm' : 'Timer'), !!ST.sleepAt, function () {
      var nextMin = ST.sleepAt ? 0 : 30;
      setSleep(nextMin);
    });
    tSec.appendChild(toolsGrid);

    var abRow = mk('div', 'pi-row-inline');
    abRow.appendChild(mk('span', '', ST.a != null ? ('Loop: ' + fmtTime(ST.a) + ' \u2013 ' + (ST.b != null ? fmtTime(ST.b) : '\u2026')) : 'A\u2013B Repeat'));
    var abGrp = mk('div', 'pi-chips');
    var bA = mk('button', 'pi-chip' + (ST.a != null ? ' on' : ''), 'Set A'); bA.type = 'button'; bA.onclick = function () { markAB('a'); };
    var bB = mk('button', 'pi-chip' + (ST.b != null ? ' on' : ''), 'Set B'); bB.type = 'button'; bB.onclick = function () { markAB('b'); };
    var bC = mk('button', 'pi-chip', 'Clear'); bC.type = 'button'; bC.onclick = function () { markAB('clear'); };
    abGrp.appendChild(bA); abGrp.appendChild(bB); abGrp.appendChild(bC);
    abRow.appendChild(abGrp);
    tSec.appendChild(abRow);
    body.appendChild(tSec);

    // 7. Stream Technical Info
    var iSec = section('Stream Details');
    var res = (v && v.videoWidth) ? (v.videoWidth + ' \u00D7 ' + v.videoHeight) : 'Resolving';
    var bufAhead = 0;
    try {
      if (v && v.buffered && v.buffered.length) {
        var cur = num(v.currentTime, 0);
        for (var bi = 0; bi < v.buffered.length; bi++) {
          if (cur >= v.buffered.start(bi) - 1 && cur <= v.buffered.end(bi) + 1) {
            bufAhead = Math.max(0, Math.round(v.buffered.end(bi) - cur));
          }
        }
      }
    } catch (e) {}
    var info = ST.opts.getStreamInfo ? ST.opts.getStreamInfo() : {};
    var line = [res, info.format || 'Stream', 'Buffer ' + bufAhead + 's', 'Vol ' + Math.round(ST.boost * 100) + '%'].join(' \u00B7 ');
    iSec.appendChild(mk('div', 'pi-stream-info', line));
    body.appendChild(iSec);
  }

  /* --------------------------------------------------- Overlay Injection */
  function buildOverlays() {
    if (!ST.stage || ST.stage.querySelector('.pi-bright-scrim')) return;

    UI.brightScrim = mk('div', 'pi-bright-scrim');
    UI.flash = mk('div', 'pi-flash');
    UI.pill2x = mk('div', 'pi-2x-pill', '\u26A1 2.0x Speed \u00BB');
    UI.zoomPill = mk('button', 'pi-zoom-pill', '1.0x \u00B7 Reset Zoom');
    UI.zoomPill.type = 'button';
    UI.zoomPill.onclick = function (e) { e.stopPropagation(); resetZoom(); };

    UI.seekHud = mk('div', 'pi-seek-hud');
    UI.rippleL = mk('div', 'pi-ripple left');
    UI.rippleR = mk('div', 'pi-ripple right');

    UI.vertHud = mk('div', 'pi-vert-hud');
    UI.vertIcon = mk('div', 'pi-vert-ico');
    var barWrap = mk('div', 'pi-vert-track');
    UI.vertFill = mk('div', 'pi-vert-fill');
    barWrap.appendChild(UI.vertFill);
    UI.vertLabel = mk('div', 'pi-vert-val', '100%');
    UI.vertHud.appendChild(UI.vertIcon);
    UI.vertHud.appendChild(barWrap);
    UI.vertHud.appendChild(UI.vertLabel);

    // Floating Left Edge Lock
    UI.edgeLock = mk('button', 'pi-edge-btn pi-edge-lock');
    UI.edgeLock.type = 'button';
    UI.edgeLock.setAttribute('aria-label', 'Lock screen controls');
    UI.edgeLock.title = 'Lock Screen (L)';
    UI.edgeLock.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>';
    UI.edgeLock.onclick = function (e) { e.stopPropagation(); toggleLock(); };

    // Floating Right Edge Screenshot + Rotate (Mobile)
    UI.edgeRight = mk('div', 'pi-edge-right');
    UI.edgeShot = mk('button', 'pi-edge-btn');
    UI.edgeShot.type = 'button';
    UI.edgeShot.setAttribute('aria-label', 'Take screenshot');
    UI.edgeShot.title = 'Screenshot (S)';
    UI.edgeShot.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>';
    UI.edgeShot.onclick = function (e) { e.stopPropagation(); takeScreenshot(); };
    UI.edgeRight.appendChild(UI.edgeShot);

    if (ST.platform === 'mobile' && window.SBAndroid && window.SBAndroid.toggleOrientation) {
      UI.edgeRotate = mk('button', 'pi-edge-btn');
      UI.edgeRotate.type = 'button';
      UI.edgeRotate.setAttribute('aria-label', 'Rotate screen');
      UI.edgeRotate.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><path d="M23 4v6h-6"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>';
      UI.edgeRotate.onclick = function (e) {
        e.stopPropagation();
        try { window.SBAndroid.toggleOrientation(); } catch (err) {}
      };
      UI.edgeRight.appendChild(UI.edgeRotate);
    }

    ST.stage.appendChild(UI.brightScrim);
    ST.stage.appendChild(UI.flash);
    ST.stage.appendChild(UI.pill2x);
    ST.stage.appendChild(UI.zoomPill);
    ST.stage.appendChild(UI.seekHud);
    ST.stage.appendChild(UI.rippleL);
    ST.stage.appendChild(UI.rippleR);
    ST.stage.appendChild(UI.vertHud);
    ST.stage.appendChild(UI.edgeLock);
    ST.stage.appendChild(UI.edgeRight);

    // Buffered + Active Amber Progress overlay under seek range input
    if (ST.seekInput && ST.seekInput.parentNode) {
      var wrap = mk('div', 'pi-seek-wrap');
      ST.seekInput.parentNode.insertBefore(wrap, ST.seekInput);
      var rail = mk('div', 'pi-seek-rail');
      UI.seekBuf = mk('div', 'pi-seek-buf');
      UI.seekFill = mk('div', 'pi-seek-fill');
      rail.appendChild(UI.seekBuf);
      rail.appendChild(UI.seekFill);
      wrap.appendChild(rail);
      wrap.appendChild(ST.seekInput);
    }

    // Top bar enhancements: Background Audio Headphones + Clock/Battery on Mobile
    if (ST.hudTop) {
      UI.topBgBtn = mk('button', 'pi-top-pill' + (ST.bg ? ' on' : ''));
      UI.topBgBtn.type = 'button';
      UI.topBgBtn.setAttribute('aria-label', 'Background audio play');
      UI.topBgBtn.title = 'Background Audio Play';
      UI.topBgBtn.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 18v-6a9 9 0 0 1 18 0v6"/><path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z"/></svg>';
      UI.topBgBtn.onclick = function (e) { e.stopPropagation(); toggleBgAudio(); };

      var moreBtn = document.getElementById('pMore') || document.getElementById('pFull');
      if (moreBtn && moreBtn.parentNode === ST.hudTop) {
        ST.hudTop.insertBefore(UI.topBgBtn, moreBtn);
      } else {
        ST.hudTop.appendChild(UI.topBgBtn);
      }

      if (ST.platform === 'mobile') {
        UI.clockEl = mk('span', 'pi-status-meta', '');
        ST.hudTop.insertBefore(UI.clockEl, UI.topBgBtn);
        updateMobileStatusClock();
      }
    }

    // Slide-Over Utility Drawer
    UI.drawerBack = mk('div', 'pi-drawer-backdrop hidden');
    UI.drawerBack.setAttribute('role', 'dialog');
    UI.drawerBack.setAttribute('aria-modal', 'true');
    UI.drawerBack.setAttribute('aria-label', 'Player Controls');
    UI.drawer = mk('aside', 'pi-drawer');
    var dHead = mk('div', 'pi-drawer-head');
    dHead.appendChild(mk('h3', '', 'Player Controls'));
    var closeD = mk('button', 'pi-drawer-x', '\u00D7');
    closeD.type = 'button';
    closeD.setAttribute('aria-label', 'Close drawer');
    closeD.onclick = closeDrawer;
    dHead.appendChild(closeD);
    UI.drawer.appendChild(dHead);
    UI.drawerBody = mk('div', 'pi-drawer-body');
    UI.drawer.appendChild(UI.drawerBody);
    UI.drawerBack.appendChild(UI.drawer);
    UI.drawerBack.onclick = function (e) { if (e.target === UI.drawerBack) closeDrawer(); };
    ST.root.appendChild(UI.drawerBack);
  }

  /* --------------------------------------------------- Gestures + Pinch Zoom */
  function wireGestures() {
    var surf = ST.opts.gestureSurface || ST.stage;
    var v = ST.video;
    if (!surf || !v || surf.dataset.piGestWired) return;
    surf.dataset.piGestWired = '1';

    var G = {
      active: false, x: 0, y: 0, t: 0, mode: '', moved: false, wasIdle: false, pointerType: 'mouse',
      startT: 0, startBoost: 1, startBright: 1, startPanX: 0, startPanY: 0,
      seekTo: null, holdT: null
    };
    var PINCH = { active: false, d0: 0, z0: 1 };

    function isUiTarget(el) {
      return !!(el && el.closest && el.closest('#pControls, .pbar, .p-top, .p-bottom, .p-center-skip, .p-big, .pi-edge-btn, .pi-zoom-pill, .pi-drawer, .pi-drawer-backdrop, #pMenu, #pSeason, #pEp, .p-unlock, .p-error, .p-similar-tray, .player-below, button, input, select, label'));
    }

    function cancelHold2x() {
      clearTimeout(G.holdT);
      G.holdT = null;
      if (ST.hold2x) {
        ST.hold2x = false;
        try { v.playbackRate = ST.savedSpeed || ST.speed || 1; } catch (e) {}
        if (UI.pill2x) UI.pill2x.classList.remove('show');
      }
    }

    surf.addEventListener('touchstart', function (e) {
      if (ST.locked || isUiTarget(e.target)) return;
      if (e.touches && e.touches.length === 2) {
        G.active = false;
        cancelHold2x();
        var dx = e.touches[0].clientX - e.touches[1].clientX;
        var dy = e.touches[0].clientY - e.touches[1].clientY;
        PINCH.active = true;
        PINCH.d0 = Math.max(10, Math.hypot(dx, dy));
        PINCH.z0 = ST.zoom;
      }
    }, { passive: true });

    surf.addEventListener('touchmove', function (e) {
      if (!PINCH.active || !e.touches || e.touches.length !== 2) return;
      var dx = e.touches[0].clientX - e.touches[1].clientX;
      var dy = e.touches[0].clientY - e.touches[1].clientY;
      var scale = Math.hypot(dx, dy) / PINCH.d0;
      ST.zoom = clamp(PINCH.z0 * scale, 1.0, 3.0);
      applyLook();
    }, { passive: true });

    surf.addEventListener('touchend', function (e) {
      if (PINCH.active && (!e.touches || e.touches.length < 2)) PINCH.active = false;
    }, { passive: true });

    surf.addEventListener('pointerdown', function (e) {
      if (e.button && e.button !== 0) return;
      if (isUiTarget(e.target)) { showHud(); return; }
      if (ST.locked) { pulseUnlockBanner(); return; }
      if (PINCH.active) return;

      G.active = true;
      G.x = e.clientX;
      G.y = e.clientY;
      G.t = Date.now();
      G.mode = '';
      G.moved = false;
      G.wasIdle = !!(ST.root && ST.root.classList.contains('pi-hud-idle'));
      G.pointerType = e.pointerType || 'mouse';
      G.seekTo = null;
      G.startT = num(v.currentTime, 0);
      G.startBoost = ST.boost;
      G.startBright = ST.bright;
      G.startPanX = ST.panX;
      G.startPanY = ST.panY;

      clearTimeout(G.holdT);
      if (ST.zoom <= 1.04) {
        G.holdT = setTimeout(function () {
          if (!G.active || G.moved || ST.locked || PINCH.active) return;
          ST.hold2x = true;
          ST.savedSpeed = ST.speed || 1;
          try { v.playbackRate = 2.0; } catch (err) {}
          if (UI.pill2x) UI.pill2x.classList.add('show');
        }, 420);
      }
    });

    surf.addEventListener('pointermove', function (e) {
      if (!ST.locked && e.pointerType === 'mouse' && !isUiTarget(e.target)) showHud();
      if (!G.active || ST.locked || PINCH.active) return;
      var dx = e.clientX - G.x;
      var dy = e.clientY - G.y;

      if (!G.mode && (Math.abs(dx) > 18 || Math.abs(dy) > 18)) {
        G.moved = true;
        clearTimeout(G.holdT);
        if (ST.hold2x) return;
        if (ST.zoom > 1.06) {
          G.mode = 'pan';
        } else {
          var rect = surf.getBoundingClientRect();
          var relX = e.clientX - rect.left;
          G.mode = Math.abs(dx) > Math.abs(dy) ? 'seek' : (relX > rect.width * 0.5 ? 'vol' : 'bright');
        }
        if (!ST.locked) showHud(true);
      }
      if (G.mode === 'pan') {
        ST.panX = clamp(G.startPanX + dx, -260, 260);
        ST.panY = clamp(G.startPanY + dy, -200, 200);
        applyLook();
      } else if (G.mode === 'seek') {
        var d = isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
        var tgt = d > 0 ? clamp(G.startT + dx / 5.5, 0, d - 0.15) : Math.max(0, G.startT + dx / 5.5);
        G.seekTo = tgt;
        showCenterPill((dx >= 0 ? '+' : '\u2212') + fmtTime(Math.abs(tgt - G.startT)) + ' \u00B7 ' + fmtTime(tgt));
      } else if (G.mode === 'vol') {
        applyBoost(G.startBoost - dy / 170, false);
      } else if (G.mode === 'bright') {
        setBrightness(G.startBright - dy / 220, false);
      }
    });

    function endPointer(e) {
      var was2x = ST.hold2x;
      cancelHold2x();
      if (!G.active) return;
      G.active = false;
      if (G.mode === 'seek' && G.seekTo != null) {
        try { v.currentTime = G.seekTo; } catch (err) {}
        syncTimelineUI();
      }
      var wasMoved = G.moved;
      var wasIdle = G.wasIdle;
      var ptrType = G.pointerType;
      G.mode = '';
      G.seekTo = null;
      if (wasMoved && !ST.locked) showHud();

      if (!wasMoved && !was2x && !PINCH.active && !ST.locked && e && e.type === 'pointerup') {
        var now = Date.now();
        var rect = surf.getBoundingClientRect();
        var rx = (e.clientX - rect.left) / Math.max(1, rect.width);
        var zone = rx < 0.35 ? 'left' : (rx > 0.65 ? 'right' : 'center');
        if (now - dblState.lastT < 280) {
          clearTimeout(dblState.timer);
          dblState.lastT = 0;
          if (zone === 'left' || zone === 'right') {
            triggerDoubleTapSeek(zone);
            showHud();
          } else {
            if (ST.platform === 'desktop' && ST.opts.toggleFullscreen) {
              ST.opts.toggleFullscreen();
              showHud();
            } else {
              if (v.paused) { var pr = v.play(); if (pr && pr.catch) pr.catch(function () {}); }
              else v.pause();
              showHud();
            }
          }
        } else {
          dblState.lastT = now;
          clearTimeout(dblState.timer);
          dblState.timer = setTimeout(function () {
            if (wasIdle && (ST.platform !== 'desktop' || ptrType !== 'mouse')) {
              showHud();
            } else if (ST.platform === 'desktop' && ptrType === 'mouse') {
              if (v.paused) { var pr = v.play(); if (pr && pr.catch) pr.catch(function () {}); }
              else v.pause();
              showHud();
            } else if (wasIdle) {
              showHud();
            } else if (isHudPinned()) {
              showHud();
            } else {
              hideHud();
            }
          }, 220);
        }
      }
      setTimeout(function () { G.moved = false; }, 60);
    }

    surf.addEventListener('pointerup', endPointer);
    surf.addEventListener('pointercancel', endPointer);

    // Prevent legacy double-listeners from colliding when SBPlayit handles gestures
    surf.addEventListener('wheel', function (e) {
      if (!ST.opts.isOpen || !ST.opts.isOpen() || ST.locked) return;
      if (e.ctrlKey) {
        e.preventDefault();
        ST.zoom = clamp(ST.zoom + (e.deltaY < 0 ? 0.15 : -0.15), 1, 3);
        applyLook();
      }
    }, { passive: false });
  }

  /* --------------------------------------------------- Keyboard + TV D-Pad */
  function wireKeys() {
    if (document.documentElement.dataset.piKeysWired) return;
    document.documentElement.dataset.piKeysWired = '1';
    document.addEventListener('keydown', function (e) {
      if (!ST.opts.isOpen || !ST.opts.isOpen()) return;
      if (e.target && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
      var frameOn = ST.platform === 'desktop' && document.getElementById('pFrame') && !document.getElementById('pFrame').classList.contains('hidden');
      if (frameOn && !/^(Escape|f|F|l|L)$/.test(e.key)) return;

      var k = e.key;
      if (ST.drawerOpen) {
        if (k === 'Escape' || k === 'Backspace' || k === 'GoBack') { e.preventDefault(); e.stopImmediatePropagation(); closeDrawer(); }
        return;
      }
      if (ST.locked) {
        if (k === 'l' || k === 'L' || k === 'Escape' || k === 'Enter' || k === ' ') {
          e.preventDefault(); e.stopImmediatePropagation(); toggleLock();
        }
        return;
      }
      var v = ST.video;
      if (!v) return;
      showHud();
      if (k === 'ArrowLeft' || k === 'j' || k === 'J') {
        e.preventDefault();
        var s1 = e.shiftKey ? 60 : 10;
        try { v.currentTime = Math.max(0, num(v.currentTime, 0) - s1); } catch (err) {}
        showCenterPill('\u2212' + s1 + 's');
        syncTimelineUI();
      } else if (k === 'ArrowRight' || k === 'l' || k === 'L') {
        if (k === 'l' || k === 'L') { e.preventDefault(); toggleLock(); return; }
        e.preventDefault();
        var s2 = e.shiftKey ? 60 : 10;
        var d = isFinite(v.duration) ? v.duration : 1e9;
        try { v.currentTime = Math.min(d, num(v.currentTime, 0) + s2); } catch (err) {}
        showCenterPill('+' + s2 + 's');
        syncTimelineUI();
      } else if (k === 'ArrowUp' || k === 'ArrowDown') {
        e.preventDefault();
        applyBoost(ST.boost + (k === 'ArrowUp' ? 0.1 : -0.1), false);
      } else if (k === ' ' || k === 'k' || k === 'K' || k === 'MediaPlayPause') {
        e.preventDefault();
        if (v.paused) { var pr = v.play(); if (pr && pr.catch) pr.catch(function () {}); }
        else v.pause();
      } else if (k === 'm' || k === 'M') {
        e.preventDefault();
        try { v.muted = !v.muted; } catch (err) {}
        syncVolumeInputs();
        showCenterPill(v.muted ? 'Muted' : 'Sound on');
      } else if (k === 'f' || k === 'F') {
        e.preventDefault();
        if (ST.opts.toggleFullscreen) ST.opts.toggleFullscreen();
      } else if (k === 'z' || k === 'Z') {
        e.preventDefault();
        cycleAspect();
      } else if (k === '[') {
        e.preventDefault();
        setSpeed(ST.speed - 0.25);
      } else if (k === ']') {
        e.preventDefault();
        setSpeed(ST.speed + 0.25);
      } else if (k === 'c' || k === 'C') {
        e.preventDefault();
        var cc = document.getElementById('pCC') || document.getElementById('pSubs');
        if (cc) cc.click();
      } else if (k === 's' || k === 'S') {
        e.preventDefault();
        takeScreenshot();
      } else if (k === 'p' || k === 'P') {
        e.preventDefault();
        togglePip();
      } else if (k === 'n' || k === 'N') {
        e.preventDefault();
        ST.night = !ST.night; applyLook();
        notify(ST.night ? 'Night filter on' : 'Night filter off');
      } else if (k === 'a' || k === 'A') {
        e.preventDefault();
        markAB('a');
      } else if (k === 'b' || k === 'B') {
        e.preventDefault();
        markAB('b');
      } else if (k === 'Escape' || k === 'Backspace' || k === 'GoBack') {
        e.preventDefault();
        if (ST.opts.onClose) ST.opts.onClose();
      }
    }, true);
  }

  /* --------------------------------------------------- Video Event Hooks */
  function attach(opts) {
    ST.opts = opts || {};
    ST.platform = opts.platform || 'desktop';
    ST.root = opts.root || document.getElementById('playerView') || document.getElementById('player');
    ST.stage = opts.stage || document.getElementById('pStage') || (ST.root && ST.root.querySelector('.player-stage'));
    ST.video = opts.video || document.getElementById('pVideo') || document.getElementById('video');
    ST.hudTop = opts.hudTop || (ST.root && (ST.root.querySelector('.pbar') || ST.root.querySelector('.p-top')));
    ST.hudBottom = opts.hudBottom || document.getElementById('pControls') || (ST.root && ST.root.querySelector('.p-bottom'));
    ST.seekInput = opts.seekInput || document.getElementById('pSeek');

    if (!ST.root || !ST.stage || !ST.video) return;
    ST.attached = true;
    ST.root.classList.add('pi-player-active');

    buildOverlays();
    wireGestures();
    wireKeys();

    var v = ST.video;
    if (!v.dataset.piVideoWired) {
      v.dataset.piVideoWired = '1';
      v.addEventListener('timeupdate', function () {
        syncTimelineUI();
        if (ST.a != null && ST.b != null && v.currentTime > ST.b + 0.05) {
          try { v.currentTime = ST.a; } catch (e) {}
        }
      });
      v.addEventListener('progress', syncTimelineUI);
      v.addEventListener('loadedmetadata', function () {
        try { v.playbackRate = ST.speed; } catch (e) {}
        syncTimelineUI();
        applyLook();
      });
      v.addEventListener('play', function () { showHud(); syncTimelineUI(); });
      v.addEventListener('pause', function () { clearTimeout(ST.hudTimer); showHud(true); syncTimelineUI(); });
    }

    if (ST.seekInput && !ST.seekInput.dataset.piSeekWired) {
      ST.seekInput.dataset.piSeekWired = '1';
      ST.seekInput.addEventListener('pointerdown', function (e) { e.stopPropagation(); ST.scrubbing = true; showHud(true); });
      ST.seekInput.addEventListener('touchstart', function (e) { e.stopPropagation(); ST.scrubbing = true; showHud(true); }, { passive: true });
      ST.seekInput.addEventListener('input', function () { ST.scrubbing = true; syncTimelineUI(); showHud(true); });
      ST.seekInput.addEventListener('change', function () { ST.scrubbing = false; syncTimelineUI(); showHud(); });
    }
    var volIn = document.getElementById('pVol');
    if (volIn && !volIn.dataset.piVolWired) {
      volIn.dataset.piVolWired = '1';
      volIn.addEventListener('pointerdown', function (e) { e.stopPropagation(); ST.scrubbing = true; showHud(true); });
      volIn.addEventListener('input', function () { showHud(true); });
      volIn.addEventListener('change', function () { ST.scrubbing = false; showHud(); });
    }
    if (!window.__piScrubResetWired) {
      window.__piScrubResetWired = true;
      var releaseScrub = function () { if (ST.scrubbing) { ST.scrubbing = false; showHud(); } };
      window.addEventListener('pointerup', releaseScrub, { passive: true });
      window.addEventListener('pointercancel', releaseScrub, { passive: true });
      window.addEventListener('touchend', releaseScrub, { passive: true });
    }

    // Prevent HUD clicks/taps from bubbling up to stage and refresh 2.5s timer cleanly
    function wireHudChrome(el, hoverPin) {
      if (!el || el.dataset.piChromeWired) return;
      el.dataset.piChromeWired = '1';
      ['pointerdown', 'click', 'dblclick'].forEach(function (evName) {
        el.addEventListener(evName, function (e) {
          e.stopPropagation();
          showHud();
        });
      });
      el.addEventListener('touchstart', function (e) {
        e.stopPropagation();
        showHud();
      }, { passive: true });
      el.addEventListener('input', function () { showHud(); });
      el.addEventListener('change', function () { showHud(); });
      if (hoverPin) {
        el.addEventListener('pointerenter', function (e) { if (e.pointerType === 'mouse') showHud(true); });
        el.addEventListener('pointerleave', function (e) { if (e.pointerType === 'mouse') showHud(); });
      }
    }
    wireHudChrome(ST.hudTop, true);
    wireHudChrome(ST.hudBottom, true);
    wireHudChrome(document.getElementById('pMenu'), false);
    wireHudChrome(document.querySelector('#pUi .p-center'), false);

    // Duration / Remaining toggle
    var durTap = document.getElementById('pDur') || document.getElementById('pTime');
    if (durTap && !durTap.dataset.piRemWired) {
      durTap.dataset.piRemWired = '1';
      durTap.style.cursor = 'pointer';
      durTap.title = 'Click to toggle elapsed / remaining time';
      durTap.addEventListener('click', function (e) {
        e.stopPropagation();
        ST.remainMode = !ST.remainMode;
        syncTimelineUI();
      });
    }

    // Wire existing Drawer trigger buttons (#pSet on Desktop, #pMore on Mobile)
    var drawerBtn = document.getElementById('pSet') || document.getElementById('pMore');
    if (drawerBtn && !drawerBtn.dataset.piDrWired) {
      drawerBtn.dataset.piDrWired = '1';
      drawerBtn.onclick = function (e) {
        e.stopPropagation();
        if (ST.drawerOpen) closeDrawer();
        else openDrawer();
      };
    }

    // Also wire edge lock / shot / pip / aspect buttons
    var asp = document.getElementById('pAspect');
    if (asp && !asp.dataset.piWired) { asp.dataset.piWired = '1'; asp.onclick = function (e) { e.stopPropagation(); cycleAspect(); }; }
    var lck = document.getElementById('pLock');
    if (lck && !lck.dataset.piWired) { lck.dataset.piWired = '1'; lck.onclick = function (e) { e.stopPropagation(); toggleLock(); }; }
    var sht = document.getElementById('pShot');
    if (sht && !sht.dataset.piWired) { sht.dataset.piWired = '1'; sht.onclick = function (e) { e.stopPropagation(); takeScreenshot(); }; }
    var pip = document.getElementById('pPip');
    if (pip && !pip.dataset.piWired) { pip.dataset.piWired = '1'; pip.onclick = function (e) { e.stopPropagation(); togglePip(); }; }
    var un = document.getElementById('pUnlock');
    if (un && !un.dataset.piWired) { un.dataset.piWired = '1'; un.onclick = function (e) { e.stopPropagation(); toggleLock(); }; }

    applyLook();
  }

  function onSessionOpen() {
    ST.zoom = 1; ST.panX = 0; ST.panY = 0; ST.hold2x = false;
    ST.a = null; ST.b = null; ST.subOffset = 0;
    if (ST.drawerOpen) closeDrawer();
    applyLook();
    showHud();
    clearInterval(ST.clockTimer);
    if (UI.clockEl) {
      updateMobileStatusClock();
      ST.clockTimer = setInterval(updateMobileStatusClock, 15000);
    }
  }

  function onSessionClose() {
    clearTimeout(ST.hudTimer);
    clearInterval(ST.clockTimer);
    ST.clockTimer = null;
    if (ST.drawerOpen) closeDrawer();
    if (ST.locked) toggleLock();
    ST.zoom = 1; ST.panX = 0; ST.panY = 0; ST.hold2x = false;
    try {
      if (window.SBAndroid && window.SBAndroid.setScreenBrightness) {
        window.SBAndroid.setScreenBrightness(-1);
      }
    } catch (e) {}
  }

  function handleBack() {
    if (ST.drawerOpen) { closeDrawer(); return true; }
    if (ST.locked) { toggleLock(); return true; }
    return false;
  }

  window.SBPlayit = {
    attach: attach,
    onOpen: onSessionOpen,
    onClose: onSessionClose,
    handleBack: handleBack,
    state: function () { return ST; },
    aspect: cycleAspect,
    boost: applyBoost,
    lock: toggleLock,
    ab: markAB,
    clearAB: function () { markAB('clear'); },
    sleep: setSleep,
    screenshot: takeScreenshot,
    pip: togglePip,
    bg: toggleBgAudio,
    speed: setSpeed,
    night: function () { ST.night = !ST.night; applyLook(); },
    look: applyLook,
    openDrawer: openDrawer,
    closeDrawer: closeDrawer,
    showHud: showHud,
    hideHud: hideHud,
    toggleHud: toggleHud,
    resetTimer: function () { showHud(); },
    isPinned: isHudPinned,
    resetZoom: resetZoom,
    subSync: shiftSubOffset,
    subFile: loadLocalSubtitle,
    applySubStyle: applySubtitleStyle,
    syncTimeline: syncTimelineUI
  };
})();
