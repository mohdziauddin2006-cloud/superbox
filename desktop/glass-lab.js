/* glass-lab.js - Interactive WebGL2 Live Liquid Glass Playground
   ---------------------------------------------------------------------------
   Mounts inside Settings -> Interface & Glass (#liveGlassLab).
   Provides draggable [data-glass] lens cards, backdrop switcher
   (Glow / Stripes / Photo), real-time physics sliders (Bend, Rim, Rainbow,
   Zoom, Shine), and Reset — synced live with window.LiquidGlass. */
(function () {
  'use strict';
  if (window.SBGlassLab) return;

  var PHOTO_DATA_URL = '';

  function buildSamplePhotoUrl() {
    if (PHOTO_DATA_URL) return PHOTO_DATA_URL;
    try {
      var cv = document.createElement('canvas');
      cv.width = 960;
      cv.height = 540;
      var ctx = cv.getContext('2d');

      var sky = ctx.createLinearGradient(0, 0, 960, 540);
      sky.addColorStop(0, '#0c1428');
      sky.addColorStop(0.42, '#1f2b4d');
      sky.addColorStop(0.74, '#5a315d');
      sky.addColorStop(1, '#121520');
      ctx.fillStyle = sky;
      ctx.fillRect(0, 0, 960, 540);

      // Luminous sun/moon glow orb
      var sun = ctx.createRadialGradient(690, 170, 12, 690, 170, 210);
      sun.addColorStop(0, 'rgba(255, 224, 120, 0.96)');
      sun.addColorStop(0.32, 'rgba(245, 165, 36, 0.56)');
      sun.addColorStop(0.7, 'rgba(235, 76, 137, 0.18)');
      sun.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = sun;
      ctx.fillRect(0, 0, 960, 540);

      // Emerald aurora sweep
      var aur = ctx.createRadialGradient(240, 140, 10, 240, 140, 280);
      aur.addColorStop(0, 'rgba(46, 232, 138, 0.48)');
      aur.addColorStop(0.6, 'rgba(56, 189, 248, 0.16)');
      aur.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = aur;
      ctx.fillRect(0, 0, 960, 540);

      // Crisp geometric prism ribbons to showcase refraction & chromatic split
      ctx.save();
      ctx.translate(480, 270);
      ctx.rotate(-0.28);
      var colors = ['#f5c518', '#2ee88a', '#6366f1', '#f43f5e', '#38bdf8'];
      for (var i = -5; i <= 5; i++) {
        ctx.fillStyle = colors[Math.abs(i) % colors.length];
        ctx.globalAlpha = 0.24;
        ctx.fillRect(i * 78 - 14, -400, 28, 800);
      }
      ctx.restore();
      ctx.globalAlpha = 1;

      // Horizon skyline silhouettes
      ctx.fillStyle = '#090c14';
      ctx.beginPath();
      ctx.moveTo(0, 540);
      var heights = [410, 360, 390, 310, 375, 290, 340, 260, 355, 300, 385, 325, 405];
      for (var k = 0; k < heights.length; k++) {
        ctx.lineTo((k / (heights.length - 1)) * 960, heights[k]);
      }
      ctx.lineTo(960, 540);
      ctx.closePath();
      ctx.fill();

      PHOTO_DATA_URL = cv.toDataURL('image/png');
    } catch (e) {
      PHOTO_DATA_URL = '';
    }
    return PHOTO_DATA_URL;
  }

  function el(tag, cls, text) {
    var d = document.createElement(tag);
    if (cls) d.className = cls;
    if (text != null) d.textContent = text;
    return d;
  }

  function makeDraggable(card, stage) {
    var drag = { active: false, sx: 0, sy: 0, dx: 0, dy: 0 };
    card.addEventListener('pointerdown', function (ev) {
      drag.active = true;
      drag.sx = ev.clientX - drag.dx;
      drag.sy = ev.clientY - drag.dy;
      try { card.setPointerCapture(ev.pointerId); } catch (e) {}
      card.style.cursor = 'grabbing';
    });
    card.addEventListener('pointermove', function (ev) {
      if (!drag.active) return;
      var sr = stage.getBoundingClientRect();
      var cr = card.getBoundingClientRect();
      var maxX = Math.max(40, (sr.width - cr.width) * 0.45);
      var maxY = Math.max(24, (sr.height - cr.height) * 0.45);
      drag.dx = Math.max(-maxX, Math.min(maxX, ev.clientX - drag.sx));
      drag.dy = Math.max(-maxY, Math.min(maxY, ev.clientY - drag.sy));
      card.style.transform = 'translate3d(' + drag.dx + 'px,' + drag.dy + 'px,0)';
      if (window.LiquidGlass && window.LiquidGlass.refresh) window.LiquidGlass.refresh();
    });
    var end = function () {
      if (!drag.active) return;
      drag.active = false;
      card.style.cursor = 'grab';
      if (window.LiquidGlass && window.LiquidGlass.refresh) window.LiquidGlass.refresh();
    };
    card.addEventListener('pointerup', end);
    card.addEventListener('pointercancel', end);
  }

  function mount(container) {
    if (!container) return null;
    container.innerHTML = '';

    var lg = window.LiquidGlass || window.SBLiquidGlass;
    var cfg = (lg && lg.getConfig) ? lg.getConfig() : {
      tier: 'igpu', bend: 1.4, rim: 38, rainbow: 0.22, zoom: 1.06, shine: 0.9
    };

    var lab = el('section', 'glass-lab');
    lab.id = 'liveGlassLab';

    var head = el('div', 'glass-lab-head');
    var titleCol = el('div', 'glass-lab-title');
    titleCol.appendChild(el('span', 'box-kicker', 'WEBGL2 REFRACTION TUNING'));
    titleCol.appendChild(el('h3', null, 'Live Liquid Glass Lab'));
    head.appendChild(titleCol);

    var bgRow = el('div', 'glass-lab-modes');
    var photoUrl = buildSamplePhotoUrl();
    var previewActive = false;
    var liveBtn = el('button', 'discover-pill active', 'Vivid Color Shader');
    liveBtn.type = 'button';
    liveBtn.setAttribute('data-glass-bg', 'live');
    var photoBtn = el('button', 'discover-pill', 'Sample Photo Test');
    photoBtn.type = 'button';
    photoBtn.setAttribute('data-glass-bg', 'photo');

    liveBtn.onclick = function () {
      previewActive = false;
      liveBtn.classList.add('active');
      photoBtn.classList.remove('active');
      if (lg && lg.restoreBaseBackground) lg.restoreBaseBackground();
    };
    photoBtn.onclick = function () {
      previewActive = true;
      photoBtn.classList.add('active');
      liveBtn.classList.remove('active');
      if (lg && lg.set) lg.set({ background: photoUrl || buildSamplePhotoUrl() }, { transient: true, silentPersist: true });
    };
    var modeButtons = [liveBtn, photoBtn];
    bgRow.appendChild(liveBtn);
    bgRow.appendChild(photoBtn);
    head.appendChild(bgRow);
    lab.appendChild(head);

    // Controls Grid
    var grid = el('div', 'glass-lab-controls');
    var sliders = {};
    var specs = [
      { key: 'bend', label: 'Bend', min: 0, max: 4, step: 0.05, fmt: function (v) { return Number(v).toFixed(2); } },
      { key: 'rim', label: 'Edge / Rim', min: 6, max: 90, step: 1, fmt: function (v) { return Math.round(v) + 'px'; } },
      { key: 'rainbow', label: 'Rainbow', min: 0, max: 0.6, step: 0.01, fmt: function (v) { return Number(v).toFixed(2); } },
      { key: 'zoom', label: 'Zoom', min: 1, max: 1.3, step: 0.01, fmt: function (v) { return Number(v).toFixed(2) + 'x'; } },
      { key: 'shine', label: 'Shine', min: 0, max: 1.5, step: 0.05, fmt: function (v) { return Number(v).toFixed(2); } }
    ];

    specs.forEach(function (sp) {
      var row = el('label', 'glass-lab-slider');
      var top = el('div', 'glass-lab-slider-top');
      top.appendChild(el('span', null, sp.label));
      var valEl = el('b', null, sp.fmt(cfg[sp.key] != null ? cfg[sp.key] : 0));
      top.appendChild(valEl);
      var inp = document.createElement('input');
      inp.type = 'range';
      inp.min = String(sp.min);
      inp.max = String(sp.max);
      inp.step = String(sp.step);
      inp.value = String(cfg[sp.key] != null ? cfg[sp.key] : sp.min);
      inp.setAttribute('data-glass-param', sp.key);
      inp.oninput = function () {
        var v = Number(inp.value);
        valEl.textContent = sp.fmt(v);
        if (lg && lg.set) {
          var patch = {};
          patch[sp.key] = v;
          lg.set(patch);
        }
      };
      sliders[sp.key] = { inp: inp, valEl: valEl, fmt: sp.fmt };
      row.appendChild(top);
      row.appendChild(inp);
      grid.appendChild(row);
    });

    var resetWrap = el('div', 'glass-lab-reset-wrap');
    var resetBtn = el('button', 'ghost', 'Reset Defaults');
    resetBtn.type = 'button';
    resetBtn.id = 'glassLabReset';
    resetBtn.onclick = function () {
      if (lg && lg.reset) {
        var next = lg.reset();
        specs.forEach(function (sp) {
          var s = sliders[sp.key];
          if (s) {
            s.inp.value = String(next[sp.key]);
            s.valEl.textContent = s.fmt(next[sp.key]);
          }
        });
        modeButtons.forEach(function (b) {
          b.classList.toggle('active', b.getAttribute('data-glass-bg') === 'live');
        });
      }
    };
    resetWrap.appendChild(resetBtn);
    grid.appendChild(resetWrap);
    lab.appendChild(grid);

    // Interactive Preview Stage with Isolated Stage Canvas + Draggable Lens Cards
    var stage = el('div', 'glass-lab-stage');
    stage.id = 'liveGlassLabStage';
    var stageCanvas = document.createElement('canvas');
    stageCanvas.className = 'glass-lab-canvas';
    stageCanvas.setAttribute('aria-hidden', 'true');
    stage.appendChild(stageCanvas);

    var photoImg = null;
    function renderLabCanvas() {
      if (!stageCanvas.isConnected) return;
      var w = Math.max(320, Math.round(stage.clientWidth || 680));
      var h = Math.max(180, Math.round(stage.clientHeight || 210));
      if (stageCanvas.width !== w || stageCanvas.height !== h) {
        stageCanvas.width = w;
        stageCanvas.height = h;
      }
      var ctx = stageCanvas.getContext('2d');
      if (!ctx) return;
      if (previewActive && photoImg && photoImg.complete && photoImg.naturalWidth > 0) {
        ctx.drawImage(photoImg, 0, 0, w, h);
      } else {
        var g = ctx.createLinearGradient(0, 0, w, h);
        g.addColorStop(0, '#090d1f');
        g.addColorStop(0.45, '#192252');
        g.addColorStop(0.8, '#0b2b36');
        g.addColorStop(1, '#090c18');
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, w, h);
        var o1 = ctx.createRadialGradient(w * 0.22, h * 0.3, 8, w * 0.22, h * 0.3, w * 0.36);
        o1.addColorStop(0, 'rgba(138, 46, 219, 0.52)');
        o1.addColorStop(1, 'rgba(0, 0, 0, 0)');
        ctx.fillStyle = o1;
        ctx.fillRect(0, 0, w, h);
        var o2 = ctx.createRadialGradient(w * 0.78, h * 0.72, 8, w * 0.78, h * 0.72, w * 0.34);
        o2.addColorStop(0, 'rgba(13, 158, 138, 0.48)');
        o2.addColorStop(1, 'rgba(0, 0, 0, 0)');
        ctx.fillStyle = o2;
        ctx.fillRect(0, 0, w, h);
        var o3 = ctx.createRadialGradient(w * 0.55, h * 0.2, 6, w * 0.55, h * 0.2, w * 0.22);
        o3.addColorStop(0, 'rgba(245, 197, 24, 0.34)');
        o3.addColorStop(1, 'rgba(0, 0, 0, 0)');
        ctx.fillStyle = o3;
        ctx.fillRect(0, 0, w, h);
      }
    }

    var imgLoader = new Image();
    imgLoader.onload = function () { photoImg = imgLoader; renderLabCanvas(); };
    imgLoader.src = photoUrl;

    var prevLiveClick = liveBtn.onclick;
    liveBtn.onclick = function () { prevLiveClick(); renderLabCanvas(); };
    var prevPhotoClick = photoBtn.onclick;
    photoBtn.onclick = function () { prevPhotoClick(); renderLabCanvas(); };
    var prevResetClick = resetBtn.onclick;
    resetBtn.onclick = function () { previewActive = false; prevResetClick(); renderLabCanvas(); };

    var cardA = el('div', 'glass-lab-card');
    cardA.setAttribute('data-glass-lab', '');
    cardA.appendChild(el('b', null, 'SDF Rim Refraction'));
    cardA.appendChild(el('span', null, 'Drag me across the isolated Glass Lab canvas'));
    makeDraggable(cardA, stage);

    var cardB = el('div', 'glass-lab-card glass-lab-pill');
    cardB.setAttribute('data-glass-lab', '');
    cardB.appendChild(el('b', null, 'RGB Chromatic Lens'));
    cardB.appendChild(el('span', null, 'Dual-edge Fresnel & pointer shine'));
    makeDraggable(cardB, stage);

    stage.appendChild(cardA);
    stage.appendChild(cardB);
    lab.appendChild(stage);

    container.appendChild(lab);
    requestAnimationFrame(renderLabCanvas);
    if (lg && lg.refresh) setTimeout(function () { lg.refresh(); renderLabCanvas(); }, 30);
    return lab;
  }

  window.SBGlassLab = {
    mount: mount
  };
})();
