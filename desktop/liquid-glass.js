/* liquid-glass.js - Real Optical Liquid Glass Engine for SuperBox Desktop
   ---------------------------------------------------------------------------
   Generates procedural Rounded-Rectangle Signed Distance Field (SDF) bevel
   displacement maps + Fresnel rim specular maps on offscreen <canvas>, and
   injects per-surface SVG filters (<filter color-interpolation-filters="sRGB">)
   performing optical edge bending + 3-channel RGB chromatic aberration at
   60/120 FPS on Chromium's GPU compositor. */
(function () {
  'use strict';
  if (window.SBLiquidGlass) return;

  var SVG_NS = 'http://www.w3.org/2000/svg';
  var XLINK_NS = 'http://www.w3.org/1999/xlink';

  var KEYS = {
    mode: 'sb.ui.glass.mode',
    refraction: 'sb.ui.glass.refraction',
    prism: 'sb.ui.glass.prism'
  };

  function clamp(v, a, b) {
    return Math.max(a, Math.min(b, v));
  }

  function readSettings() {
    var mode = 'optical';
    var refraction = 65;
    var prism = 55;
    try {
      var m = localStorage.getItem(KEYS.mode);
      if (m === 'frosted' || m === 'optical') mode = m;
      var r = localStorage.getItem(KEYS.refraction);
      if (r !== null && r !== '') refraction = clamp(Number(r), 0, 100);
      var p = localStorage.getItem(KEYS.prism);
      if (p !== null && p !== '') prism = clamp(Number(p), 0, 100);
    } catch (e) {}
    return { mode: mode, refraction: refraction, prism: prism };
  }

  function saveSettings(s) {
    try {
      localStorage.setItem(KEYS.mode, s.mode);
      localStorage.setItem(KEYS.refraction, String(s.refraction));
      localStorage.setItem(KEYS.prism, String(s.prism));
    } catch (e) {}
  }

  var settings = readSettings();
  var svgRoot = null;
  var seq = 0;
  var tracked = new Map(); // Element -> { id, w, h, r, timer, specUrl, dispUrl }
  var resizeObs = null;
  var mutObs = null;
  var sheenRaf = 0;
  var pendingSheen = null;

  function ensureSvgRoot() {
    if (svgRoot && svgRoot.isConnected) return svgRoot;
    var existing = document.getElementById('sbLiquidGlassSvg');
    if (existing) {
      svgRoot = existing;
      return svgRoot;
    }
    var svg = document.createElementNS(SVG_NS, 'svg');
    svg.id = 'sbLiquidGlassSvg';
    svg.setAttribute('aria-hidden', 'true');
    svg.style.cssText = 'position:fixed;width:0;height:0;overflow:hidden;pointer-events:none;opacity:0;z-index:-1;';
    var defs = document.createElementNS(SVG_NS, 'defs');
    svg.appendChild(defs);
    (document.body || document.documentElement).appendChild(svg);
    svgRoot = svg;
    return svgRoot;
  }

  function computeScales(el) {
    var overrideRef = el.getAttribute('data-lg-refraction');
    var refPct = overrideRef != null ? clamp(Number(overrideRef), 0, 100) : settings.refraction;
    var overridePrism = el.getAttribute('data-lg-prism');
    var prismPct = overridePrism != null ? clamp(Number(overridePrism), 0, 100) : settings.prism;

    if (refPct <= 0) return { base: 0, r: 0, g: 0, b: 0 };
    var base = 12 + (refPct / 100) * 22; // 12..34 px displacement
    var spread = 0.18 * (prismPct / 55);  // 0.18 at default 55%
    return {
      base: base,
      r: Number((base * (1 + spread)).toFixed(2)),
      g: Number(base.toFixed(2)),
      b: Number((base * Math.max(0.4, 1 - spread)).toFixed(2))
    };
  }

  /**
   * Generates both the SDF Rounded-Rectangle Displacement Map PNG and a
   * matching Fresnel Rim Specular PNG for exact (width, height, borderRadius).
   */
  function generateMaps(width, height, radius, bevelPx) {
    var maxDim = 420;
    var scale = Math.min(1, maxDim / Math.max(width, height, 1));
    var w = Math.max(24, Math.round(width * scale));
    var h = Math.max(24, Math.round(height * scale));
    var r = clamp(radius * scale, 0, Math.min(w, h) * 0.49);
    var bevel = clamp((bevelPx || 20) * scale, 4, Math.min(w, h) * 0.45);

    var dispCanvas = document.createElement('canvas');
    dispCanvas.width = w;
    dispCanvas.height = h;
    var dCtx = dispCanvas.getContext('2d');
    var dImg = dCtx.createImageData(w, h);
    var dd = dImg.data;

    var specCanvas = document.createElement('canvas');
    specCanvas.width = w;
    specCanvas.height = h;
    var sCtx = specCanvas.getContext('2d');
    var sImg = sCtx.createImageData(w, h);
    var sd = sImg.data;

    var cx = w * 0.5;
    var cy = h * 0.5;
    var hx = Math.max(0, cx - r);
    var hy = Math.max(0, cy - r);

    for (var y = 0; y < h; y++) {
      var py = (y + 0.5) - cy;
      var sgnY = py < 0 ? -1 : 1;
      var qy = Math.abs(py) - hy;

      for (var x = 0; x < w; x++) {
        var idx = (y * w + x) * 4;
        var px = (x + 0.5) - cx;
        var sgnX = px < 0 ? -1 : 1;
        var qx = Math.abs(px) - hx;

        var ax = Math.max(qx, 0);
        var ay = Math.max(qy, 0);
        var outDist = Math.hypot(ax, ay);
        var inDist = Math.min(Math.max(qx, qy), 0);
        var sdf = outDist + inDist - r; // negative inside rounded rect
        var distIn = -sdf;

        if (distIn <= 0 || distIn >= bevel) {
          // Neutral interior zone: R=128, G=128 -> zero pixel displacement
          dd[idx] = 128;
          dd[idx + 1] = 128;
          dd[idx + 2] = 0;
          dd[idx + 3] = 255;

          sd[idx] = 255;
          sd[idx + 1] = 255;
          sd[idx + 2] = 255;
          sd[idx + 3] = 0;
          continue;
        }

        // Outward surface normal of rounded rectangle
        var nx = 0;
        var ny = 0;
        if (qx > 0 && qy > 0) {
          var inv = 1 / (outDist || 1);
          nx = ax * inv * sgnX;
          ny = ay * inv * sgnY;
        } else if (qx > qy) {
          nx = sgnX;
          ny = 0;
        } else {
          nx = 0;
          ny = sgnY;
        }

        // Smooth convex lens slope: strongest at outer edge (t=0), zero at inner bevel (t=1)
        var t = distIn / bevel;
        var slope = 0.5 * (1 + Math.cos(t * Math.PI));
        // Snell-inspired edge accentuation
        var lensMag = Math.pow(slope, 0.85);

        // Inward optical normal (-nx, -ny) bends image inward around rim
        var vx = -nx * lensMag;
        var vy = -ny * lensMag;

        dd[idx] = clamp(Math.round(128 + vx * 127), 0, 255);
        dd[idx + 1] = clamp(Math.round(128 + vy * 127), 0, 255);
        dd[idx + 2] = 0;
        dd[idx + 3] = 255;

        // Fresnel rim specular map: crisp top-left cool glint + subtle bottom-right warm gold bounce
        var rimFactor = Math.pow(1 - t, 2.2);
        var tlDot = clamp((-nx - ny) * 0.5, 0, 1);
        var brDot = clamp((nx + ny) * 0.5, 0, 1);
        var alpha = clamp(Math.round(rimFactor * (0.14 + tlDot * 0.42 + brDot * 0.2) * 255), 0, 190);
        if (brDot > tlDot) {
          sd[idx] = 248;
          sd[idx + 1] = 216;
          sd[idx + 2] = 128;
        } else {
          sd[idx] = 255;
          sd[idx + 1] = 255;
          sd[idx + 2] = 255;
        }
        sd[idx + 3] = alpha;
      }
    }

    dCtx.putImageData(dImg, 0, 0);
    sCtx.putImageData(sImg, 0, 0);

    return {
      dispUrl: dispCanvas.toDataURL('image/png'),
      specUrl: specCanvas.toDataURL('image/png')
    };
  }

  function createOrUpdateFilter(id, dispUrl, scales) {
    var svg = ensureSvgRoot();
    var defs = svg.querySelector('defs');
    var filterId = 'sb-lg-' + id;
    var filter = document.getElementById(filterId);

    if (!filter) {
      filter = document.createElementNS(SVG_NS, 'filter');
      filter.id = filterId;
      filter.setAttribute('color-interpolation-filters', 'sRGB');
      filter.setAttribute('x', '0%');
      filter.setAttribute('y', '0%');
      filter.setAttribute('width', '100%');
      filter.setAttribute('height', '100%');
      filter.setAttribute('primitiveUnits', 'objectBoundingBox');

      var feImg = document.createElementNS(SVG_NS, 'feImage');
      feImg.setAttribute('x', '0');
      feImg.setAttribute('y', '0');
      feImg.setAttribute('width', '100%');
      feImg.setAttribute('height', '100%');
      feImg.setAttribute('preserveAspectRatio', 'none');
      feImg.setAttribute('result', 'dispMap');

      var feBlur = document.createElementNS(SVG_NS, 'feGaussianBlur');
      feBlur.setAttribute('in', 'SourceGraphic');
      feBlur.setAttribute('stdDeviation', '0.0022');
      feBlur.setAttribute('result', 'soft');

      var dispR = document.createElementNS(SVG_NS, 'feDisplacementMap');
      dispR.setAttribute('in', 'soft');
      dispR.setAttribute('in2', 'dispMap');
      dispR.setAttribute('xChannelSelector', 'R');
      dispR.setAttribute('yChannelSelector', 'G');
      dispR.setAttribute('result', 'dispR');

      var dispG = document.createElementNS(SVG_NS, 'feDisplacementMap');
      dispG.setAttribute('in', 'soft');
      dispG.setAttribute('in2', 'dispMap');
      dispG.setAttribute('xChannelSelector', 'R');
      dispG.setAttribute('yChannelSelector', 'G');
      dispG.setAttribute('result', 'dispG');

      var dispB = document.createElementNS(SVG_NS, 'feDisplacementMap');
      dispB.setAttribute('in', 'soft');
      dispB.setAttribute('in2', 'dispMap');
      dispB.setAttribute('xChannelSelector', 'R');
      dispB.setAttribute('yChannelSelector', 'G');
      dispB.setAttribute('result', 'dispB');

      var matR = document.createElementNS(SVG_NS, 'feColorMatrix');
      matR.setAttribute('in', 'dispR');
      matR.setAttribute('type', 'matrix');
      matR.setAttribute('values', '1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0');
      matR.setAttribute('result', 'chanR');

      var matG = document.createElementNS(SVG_NS, 'feColorMatrix');
      matG.setAttribute('in', 'dispG');
      matG.setAttribute('type', 'matrix');
      matG.setAttribute('values', '0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0');
      matG.setAttribute('result', 'chanG');

      var matB = document.createElementNS(SVG_NS, 'feColorMatrix');
      matB.setAttribute('in', 'dispB');
      matB.setAttribute('type', 'matrix');
      matB.setAttribute('values', '0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0');
      matB.setAttribute('result', 'chanB');

      var compRG = document.createElementNS(SVG_NS, 'feComposite');
      compRG.setAttribute('in', 'chanR');
      compRG.setAttribute('in2', 'chanG');
      compRG.setAttribute('operator', 'arithmetic');
      compRG.setAttribute('k1', '0');
      compRG.setAttribute('k2', '1');
      compRG.setAttribute('k3', '1');
      compRG.setAttribute('k4', '0');
      compRG.setAttribute('result', 'chanRG');

      var compRGB = document.createElementNS(SVG_NS, 'feComposite');
      compRGB.setAttribute('in', 'chanRG');
      compRGB.setAttribute('in2', 'chanB');
      compRGB.setAttribute('operator', 'arithmetic');
      compRGB.setAttribute('k1', '0');
      compRGB.setAttribute('k2', '1');
      compRGB.setAttribute('k3', '1');
      compRGB.setAttribute('k4', '0');
      compRGB.setAttribute('result', 'prism');

      filter.appendChild(feImg);
      filter.appendChild(feBlur);
      filter.appendChild(dispR);
      filter.appendChild(dispG);
      filter.appendChild(dispB);
      filter.appendChild(matR);
      filter.appendChild(matG);
      filter.appendChild(matB);
      filter.appendChild(compRG);
      filter.appendChild(compRGB);
      defs.appendChild(filter);
    }

    var imgNode = filter.querySelector('feImage');
    var blurNode = filter.querySelector('feGaussianBlur');
    var dNodes = filter.querySelectorAll('feDisplacementMap');

    if (imgNode && dispUrl) {
      imgNode.setAttribute('href', dispUrl);
      try { imgNode.setAttributeNS(XLINK_NS, 'xlink:href', dispUrl); } catch (e) {}
    }

    // Use userSpaceOnUse pixels for crisp pixel-exact blur & displacement scale
    filter.setAttribute('primitiveUnits', 'userSpaceOnUse');
    if (blurNode) blurNode.setAttribute('stdDeviation', '1.4');
    if (dNodes.length === 3) {
      dNodes[0].setAttribute('scale', String(scales.r));
      dNodes[1].setAttribute('scale', String(scales.g));
      dNodes[2].setAttribute('scale', String(scales.b));
    }
    return filterId;
  }

  function applySurface(el, forceMaps) {
    if (!el || !el.isConnected) return;
    var rec = tracked.get(el);
    if (!rec) {
      seq++;
      rec = { id: el.id ? el.id.replace(/[^a-zA-Z0-9_-]/g, '') + '-' + seq : String(seq), w: 0, h: 0, r: 0, timer: 0, dispUrl: '', specUrl: '' };
      tracked.set(el, rec);
      if (resizeObs) resizeObs.observe(el);
    }

    if (settings.mode !== 'optical') {
      el.style.removeProperty('--lg-filter');
      el.style.removeProperty('--lg-spec');
      el.setAttribute('data-lg-active', 'frosted');
      return;
    }

    var rect = el.getBoundingClientRect();
    var w = Math.round(rect.width);
    var h = Math.round(rect.height);
    if (w < 12 || h < 12) return;

    var cs = window.getComputedStyle(el);
    var rad = parseFloat(cs.borderTopLeftRadius) || 18;
    var bevel = clamp(Math.min(w, h) * 0.2, 14, 24);

    if (forceMaps || !rec.dispUrl || Math.abs(rec.w - w) > 2 || Math.abs(rec.h - h) > 2 || Math.abs(rec.r - rad) > 1) {
      var maps = generateMaps(w, h, rad, bevel);
      rec.w = w;
      rec.h = h;
      rec.r = rad;
      rec.dispUrl = maps.dispUrl;
      rec.specUrl = maps.specUrl;
    }

    var scales = computeScales(el);
    var filterId = createOrUpdateFilter(rec.id, rec.dispUrl, scales);
    el.style.setProperty('--lg-filter', 'url(#' + filterId + ') saturate(165%) brightness(1.04)');
    if (rec.specUrl) {
      el.style.setProperty('--lg-spec', 'url("' + rec.specUrl + '")');
    }
    el.setAttribute('data-lg-active', 'optical');
  }

  function cleanupDisconnected() {
    tracked.forEach(function (rec, el) {
      if (!el.isConnected) {
        if (rec.timer) clearTimeout(rec.timer);
        if (resizeObs) try { resizeObs.unobserve(el); } catch (e) {}
        var f = document.getElementById('sb-lg-' + rec.id);
        if (f && f.parentNode) f.parentNode.removeChild(f);
        tracked.delete(el);
      }
    });
  }

  function refreshAll(forceMaps) {
    if (document.documentElement) {
      document.documentElement.setAttribute('data-glass-mode', settings.mode);
    }
    cleanupDisconnected();
    var els = document.querySelectorAll('[data-liquid-glass]');
    for (var i = 0; i < els.length; i++) {
      applySurface(els[i], !!forceMaps);
    }
  }

  function wireObservers() {
    if (!resizeObs && typeof ResizeObserver !== 'undefined') {
      resizeObs = new ResizeObserver(function (entries) {
        for (var i = 0; i < entries.length; i++) {
          (function (target) {
            var rec = tracked.get(target);
            if (!rec) return;
            if (rec.timer) clearTimeout(rec.timer);
            rec.timer = setTimeout(function () {
              rec.timer = 0;
              applySurface(target, true);
            }, 80);
          })(entries[i].target);
        }
      });
    }

    if (!mutObs && typeof MutationObserver !== 'undefined') {
      var mutTimer = 0;
      mutObs = new MutationObserver(function () {
        if (mutTimer) return;
        mutTimer = setTimeout(function () {
          mutTimer = 0;
          refreshAll(false);
        }, 40);
      });
      mutObs.observe(document.body || document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-liquid-glass', 'class']
      });
    }

    // Cursor-tracked specular sheen strictly on hovered [data-liquid-glass] surface
    document.addEventListener('pointermove', function (e) {
      if (settings.mode !== 'optical') return;
      var target = e.target && e.target.closest ? e.target.closest('[data-liquid-glass]') : null;
      if (!target) return;
      pendingSheen = { el: target, x: e.clientX, y: e.clientY };
      if (!sheenRaf) {
        sheenRaf = requestAnimationFrame(function () {
          sheenRaf = 0;
          if (!pendingSheen || !pendingSheen.el.isConnected) return;
          var r = pendingSheen.el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) {
            var px = clamp(((pendingSheen.x - r.left) / r.width) * 100, 0, 100).toFixed(1) + '%';
            var py = clamp(((pendingSheen.y - r.top) / r.height) * 100, 0, 100).toFixed(1) + '%';
            pendingSheen.el.style.setProperty('--lg-mx', px);
            pendingSheen.el.style.setProperty('--lg-my', py);
          }
          pendingSheen = null;
        });
      }
    }, { passive: true });
  }

  function init() {
    ensureSvgRoot();
    wireObservers();
    refreshAll(true);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }

  function getCfgCopy() {
    return {
      mode: settings.mode,
      refraction: settings.refraction,
      prism: settings.prism,
      chromatic: settings.prism
    };
  }

  function updateCfg(patch) {
    if (!patch || typeof patch !== 'object') return getCfgCopy();
    if (patch.mode === 'optical' || patch.mode === 'liquid') settings.mode = 'optical';
    else if (patch.mode === 'frosted') settings.mode = 'frosted';
    if (patch.refraction != null) settings.refraction = clamp(Number(patch.refraction), 0, 100);
    var pr = patch.prism != null ? patch.prism : patch.chromatic;
    if (pr != null) settings.prism = clamp(Number(pr), 0, 100);
    saveSettings(settings);
    refreshAll(false);
    return getCfgCopy();
  }

  window.SBLiquidGlass = {
    getSettings: getCfgCopy,
    setSettings: updateCfg,
    getConfig: getCfgCopy,
    setConfig: updateCfg,
    refresh: function (forceMaps) { refreshAll(!!forceMaps); },
    register: function (el) { if (el) applySurface(el, true); },
    generateMaps: generateMaps
  };
})();
