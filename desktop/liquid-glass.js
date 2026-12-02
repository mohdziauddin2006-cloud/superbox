/* liquid-glass.js - Auto-GPU WebGL2 Live Liquid Glass Engine for SuperBox
   ---------------------------------------------------------------------------
   Replaces procedural aurora/stripes/starfield shaders with hardware-tiered
   Milky Way Live Video / Static Poster refraction:
   - tier: 'dedicated' -> Streams muted Milky Way live-bg.mp4 as WebGL2 uTex
                          texture on Home, pausing <video> & RAF automatically
                          when #playerView opens, window blurs, or hidden.
   - tier: 'igpu'      -> Loads static live-bg-poster.jpg into WebGL2 uTex
                          (maxDpr: 1.0, draws on dirty/pointer/resize only).
   - tier: 'low'       -> Disables WebGL2 & <video> completely; CSS renders
                          live-bg-poster.jpg + lightweight blur(14px) glass.
   On Movie/Series Detail view, setTransientBackground(url) smoothly transitions
   uTex to the TMDB backdrop, and restoreBaseBackground() returns cleanly. */
(function () {
  'use strict';
  if (window.LiquidGlass && window.SBLiquidGlass) return;

  var MAX_RECTS = 12;
  var STORAGE_PREFIX = 'sb.ui.liveGlass.';
  var DEFAULT_POSTER = 'assets/live-bg-poster.jpg';
  var DEFAULT_VIDEO = 'assets/live-bg.mp4';
  var DEFAULTS = {
    bend: 1.4,
    rim: 38,
    rainbow: 0.22,
    zoom: 1.06,
    shine: 0.9,
    shadow: 0.4,
    maxDpr: 1.25
  };

  function clamp(v, a, b) {
    var n = Number(v);
    if (!isFinite(n)) return a;
    return Math.max(a, Math.min(b, n));
  }

  function readPersisted() {
    var out = {};
    try {
      var bend = localStorage.getItem(STORAGE_PREFIX + 'bend');
      if (bend !== null && bend !== '') out.bend = clamp(bend, 0, 4);
      var rim = localStorage.getItem(STORAGE_PREFIX + 'rim');
      if (rim !== null && rim !== '') out.rim = clamp(rim, 6, 90);
      var rainbow = localStorage.getItem(STORAGE_PREFIX + 'rainbow');
      if (rainbow !== null && rainbow !== '') out.rainbow = clamp(rainbow, 0, 0.6);
      var zoom = localStorage.getItem(STORAGE_PREFIX + 'zoom');
      if (zoom !== null && zoom !== '') out.zoom = clamp(zoom, 1, 1.3);
      var shine = localStorage.getItem(STORAGE_PREFIX + 'shine');
      if (shine !== null && shine !== '') out.shine = clamp(shine, 0, 1.5);
    } catch (e) {}
    return out;
  }

  function writePersisted(cfg) {
    try {
      localStorage.setItem(STORAGE_PREFIX + 'bend', String(cfg.bend));
      localStorage.setItem(STORAGE_PREFIX + 'rim', String(cfg.rim));
      localStorage.setItem(STORAGE_PREFIX + 'rainbow', String(cfg.rainbow));
      localStorage.setItem(STORAGE_PREFIX + 'zoom', String(cfg.zoom));
      localStorage.setItem(STORAGE_PREFIX + 'shine', String(cfg.shine));
    } catch (e) {}
  }

  var persisted = readPersisted();
  var cfg = {
    selector: '[data-glass]',
    tier: 'igpu',
    detectedTier: 'igpu',
    gpuName: 'Detecting hardware…',
    totalMemGb: 0,
    videoUrl: DEFAULT_VIDEO,
    posterUrl: DEFAULT_POSTER,
    background: DEFAULT_POSTER,
    baseBackground: DEFAULT_POSTER,
    bend: persisted.bend != null ? persisted.bend : DEFAULTS.bend,
    rim: persisted.rim != null ? persisted.rim : DEFAULTS.rim,
    rainbow: persisted.rainbow != null ? persisted.rainbow : DEFAULTS.rainbow,
    zoom: persisted.zoom != null ? persisted.zoom : DEFAULTS.zoom,
    shine: persisted.shine != null ? persisted.shine : DEFAULTS.shine,
    shadow: DEFAULTS.shadow,
    maxDpr: DEFAULTS.maxDpr
  };

  var VERT_SRC = [
    '#version 300 es',
    'precision highp float;',
    'const vec2 POS[3] = vec2[3](vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));',
    'void main() {',
    '  gl_Position = vec4(POS[gl_VertexID], 0.0, 1.0);',
    '}'
  ].join('\n');

  var FRAG_SRC = [
    '#version 300 es',
    'precision highp float;',
    'out vec4 fragColor;',
    'uniform vec2 uRes;',
    'uniform float uDpr;',
    'uniform float uBend;',
    'uniform float uRim;',
    'uniform float uDisp;',
    'uniform float uZoom;',
    'uniform float uShine;',
    'uniform float uShadow;',
    'uniform vec3 uMouse;',
    'uniform int uCount;',
    'uniform vec4 uRects[12];',
    'uniform float uRadii[12];',
    'uniform sampler2D uTex;',
    'uniform float uTexAspect;',
    'uniform float uTexReady;',
    '',
    'float sdBox(vec2 p, vec2 b, float r) {',
    '  vec2 q = abs(p) - b + r;',
    '  return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;',
    '}',
    '',
    'vec3 imageBg(vec2 uv, vec2 vp) {',
    '  if (uTexReady < 0.5) return vec3(0.024, 0.028, 0.046);',
    '  float va = vp.x / max(vp.y, 1.0);',
    '  vec2 tuv = uv;',
    '  if (va > uTexAspect) {',
    '    float sy = uTexAspect / va;',
    '    tuv.y = (uv.y - 0.5) * sy + 0.5;',
    '  } else {',
    '    float sx = va / max(uTexAspect, 0.001);',
    '    tuv.x = (uv.x - 0.5) * sx + 0.5;',
    '  }',
    '  vec3 tex = texture(uTex, clamp(tuv, 0.001, 0.999)).rgb;',
    '  float vig = smoothstep(1.25, 0.25, length(uv - vec2(0.5, 0.45)));',
    '  return mix(vec3(0.022, 0.026, 0.044), tex * (0.64 + 0.16 * vig), 0.92);',
    '}',
    '',
    'vec3 look(vec2 atCss, vec2 offCss, vec2 vp) {',
    '  vec2 inv = 1.0 / max(vp, vec2(1.0));',
    '  float r = imageBg((atCss + offCss * (1.0 - uDisp)) * inv, vp).r;',
    '  float g = imageBg((atCss + offCss) * inv, vp).g;',
    '  float b = imageBg((atCss + offCss * (1.0 + uDisp)) * inv, vp).b;',
    '  return vec3(r, g, b);',
    '}',
    '',
    'void main() {',
    '  vec2 vp = uRes / max(uDpr, 0.5);',
    '  vec2 p = vec2(gl_FragCoord.x, uRes.y - gl_FragCoord.y) / max(uDpr, 0.5);',
    '  vec3 outCol = imageBg(p / max(vp, vec2(1.0)), vp);',
    '  vec2 mCss = uMouse.z > 0.5 ? uMouse.xy : vec2(vp.x * 0.28, vp.y * 0.20);',
    '',
    '  for (int i = 0; i < 12; i++) {',
    '    if (i >= uCount) break;',
    '    vec4 rect = uRects[i];',
    '    vec2 h = rect.zw * 0.5;',
    '    if (h.x < 1.0 || h.y < 1.0) continue;',
    '    vec2 c = rect.xy + h;',
    '    vec2 lp = p - c;',
    '    float r = min(uRadii[i], min(h.x, h.y));',
    '    float d = sdBox(lp, h, r);',
    '',
    '    if (d > 0.0 && d < 42.0 && uShadow > 0.0) {',
    '      float sh = exp(-d / 16.0) * 0.42 * uShadow;',
    '      outCol *= (1.0 - sh);',
    '    }',
    '',
    '    if (d < 1.2) {',
    '      float dist = max(0.0, -d);',
    '      float rim = max(6.0, min(uRim, min(h.x, h.y)));',
    '      float t = clamp(dist / rim, 0.0, 1.0);',
    '      float m = 1.0 - sqrt(max(0.0, 1.0 - (1.0 - t) * (1.0 - t)));',
    '      float sr = min(max(r, rim * 1.2), min(h.x, h.y));',
    '      float eps = 1.5;',
    '      vec2 n = normalize(vec2(',
    '        sdBox(lp + vec2(eps, 0.0), h, sr) - sdBox(lp - vec2(eps, 0.0), h, sr),',
    '        sdBox(lp + vec2(0.0, eps), h, sr) - sdBox(lp - vec2(0.0, eps), h, sr)',
    '      ) + vec2(1e-5));',
    '      vec2 off = -n * m * rim * uBend;',
    '      vec2 at = c + lp / max(uZoom, 1.0);',
    '      vec3 col = look(at, off, vp);',
    '      col -= max(col - 0.54, 0.0) * 0.74;',
    '      col = mix(col, vec3(0.032, 0.038, 0.062), 0.34);',
    '      vec2 L = normalize(mCss - p + vec2(1e-4));',
    '      float fres = pow(1.0 - t, 2.2);',
    '      float spec1 = pow(max(dot(n, L), 0.0), 5.0);',
    '      float spec2 = pow(max(dot(-n, L), 0.0), 5.0) * 0.4;',
    '      float edge = smoothstep(2.4, 0.0, dist);',
    '      col += (spec1 + spec2) * fres * uShine * vec3(0.95, 0.97, 1.0);',
    '      col += edge * 0.1 * (0.45 + 0.55 * uShine);',
    '      float aa = smoothstep(1.2, -1.0, d);',
    '      outCol = mix(outCol, col, aa);',
    '    }',
    '  }',
    '',
    '  fragColor = vec4(outCol, 1.0);',
    '}'
  ].join('\n');

  var state = {
    initialized: false,
    webglCapable: false,
    supported: false,
    canvas: null,
    gl: null,
    program: null,
    vao: null,
    uniforms: null,
    tex: null,
    texReady: false,
    texAspect: 16 / 9,
    texUrl: '',
    sourceMode: 'image', // 'video' | 'image' | 'low'
    transientActive: false,
    videoEl: null,
    videoSrc: '',
    videoReady: false,
    rafId: 0,
    lastVideoUploadMs: 0,
    dirty: true,
    rectsDirty: true,
    radiiDirty: true,
    windowBlurred: false,
    manualPaused: false,
    mouseX: 0,
    mouseY: 0,
    mouseActive: 0,
    trackedEls: new Set(),
    cachedNodes: [],
    panelData: new Float32Array(MAX_RECTS * 4),
    radiiData: new Float32Array(MAX_RECTS),
    panelCount: 0,
    mutObs: null,
    reducedMotion: false
  };

  function compileShader(gl, type, src) {
    var sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      var log = gl.getShaderInfoLog(sh) || 'shader compile error';
      gl.deleteShader(sh);
      throw new Error(log);
    }
    return sh;
  }

  function createProgram(gl) {
    var vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
    var fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
    var prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      var log = gl.getProgramInfoLog(prog) || 'program link error';
      gl.deleteProgram(prog);
      throw new Error(log);
    }
    return prog;
  }

  function readRadiusDescriptor(el) {
    try {
      var raw = window.getComputedStyle(el).borderTopLeftRadius || '18px';
      var val = parseFloat(raw);
      if (!isFinite(val)) return { pct: 0, px: 18 };
      if (String(raw).indexOf('%') >= 0) return { pct: val / 100, px: 0 };
      return { pct: 0, px: val };
    } catch (e) {
      return { pct: 0, px: 18 };
    }
  }

  function resolveRadiusFromCache(desc, w, h) {
    if (desc.pct > 0) return Math.min(w, h) * desc.pct;
    return Math.min(desc.px, Math.min(w, h) * 0.5);
  }

  function hasGlassAncestor(el, sel) {
    var p = el.parentElement;
    while (p && p !== document.documentElement) {
      if (p.matches && p.matches(sel)) return true;
      p = p.parentElement;
    }
    return false;
  }

  function clearInlineGlassStyle(el) {
    if (!el || !el.style) return;
    el.style.removeProperty('background');
    el.style.removeProperty('backdrop-filter');
    el.style.removeProperty('-webkit-backdrop-filter');
  }

  function rebuildNodeCache() {
    var sel = cfg.selector || '[data-glass]';
    var nodes = [];
    try {
      nodes = Array.prototype.slice.call(document.querySelectorAll(sel));
    } catch (e) { nodes = []; }

    var next = [];
    var activeSet = new Set();

    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (!el || !el.isConnected) continue;
      if (hasGlassAncestor(el, sel)) {
        el.removeAttribute('data-glass');
        clearInlineGlassStyle(el);
        continue;
      }
      var cs;
      try { cs = window.getComputedStyle(el); } catch (e) { cs = null; }
      if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) <= 0.01)) {
        continue;
      }
      var radDesc = readRadiusDescriptor(el);
      var isStatic = el.id === 'sideRail' || el.id === 'globalSearchForm';
      activeSet.add(el);
      state.trackedEls.add(el);
      if (state.supported && cfg.tier !== 'low') {
        el.style.background = 'transparent';
        el.style.backdropFilter = 'none';
        el.style.webkitBackdropFilter = 'none';
      } else {
        clearInlineGlassStyle(el);
      }
      next.push({ el: el, rad: radDesc, isStatic: isStatic });
      if (next.length >= MAX_RECTS) break;
    }

    state.trackedEls.forEach(function (prevEl) {
      if (!prevEl.isConnected || !activeSet.has(prevEl)) {
        clearInlineGlassStyle(prevEl);
        state.trackedEls.delete(prevEl);
      }
    });

    state.cachedNodes = next;
    state.radiiDirty = false;
    state.rectsDirty = true;
  }

  function measureRects(forceAll) {
    var count = 0;
    var vw = window.innerWidth;
    var vh = window.innerHeight;

    for (var i = 0; i < state.cachedNodes.length; i++) {
      var entry = state.cachedNodes[i];
      var el = entry.el;
      if (!el || !el.isConnected) continue;
      if (!forceAll && entry.isStatic && entry.rect) {
        var sr = entry.rect;
        var b0 = count * 4;
        state.panelData[b0] = sr.left;
        state.panelData[b0 + 1] = sr.top;
        state.panelData[b0 + 2] = sr.width;
        state.panelData[b0 + 3] = sr.height;
        state.radiiData[count] = resolveRadiusFromCache(entry.rad, sr.width, sr.height);
        count++;
        continue;
      }
      var r = el.getBoundingClientRect();
      if (!r || r.width < 8 || r.height < 8) continue;
      if (r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh) continue;
      entry.rect = { left: r.left, top: r.top, width: r.width, height: r.height };
      var baseIdx = count * 4;
      state.panelData[baseIdx] = r.left;
      state.panelData[baseIdx + 1] = r.top;
      state.panelData[baseIdx + 2] = r.width;
      state.panelData[baseIdx + 3] = r.height;
      state.radiiData[count] = resolveRadiusFromCache(entry.rad, r.width, r.height);
      count++;
      if (count >= MAX_RECTS) break;
    }
    state.panelCount = count;
    state.rectsDirty = false;
  }

  function uploadTextureSource(srcEl, w, h) {
    if (!state.gl || !state.supported || !srcEl) return false;
    var gl = state.gl;
    try {
      if (!state.tex) state.tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, state.tex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, srcEl);
      if (w > 0 && h > 0) state.texAspect = w / h;
      state.texReady = true;
      return true;
    } catch (e) {
      return false;
    }
  }

  function loadImageTexture(url) {
    if (!url || !state.gl || !state.supported) return;
    if (state.texUrl === url && state.texReady && state.sourceMode === 'image') return;
    state.texUrl = url;
    state.texReady = false;

    var img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = function () {
      if (!state.gl || state.texUrl !== url || state.sourceMode === 'video') return;
      if (uploadTextureSource(img, img.naturalWidth, img.naturalHeight)) {
        state.dirty = true;
        scheduleRender();
      } else {
        state.texReady = false;
      }
    };
    img.onerror = function () {
      if (state.texUrl === url) {
        if (url !== cfg.posterUrl && cfg.posterUrl) {
          loadImageTexture(cfg.posterUrl);
        } else {
          state.texReady = false;
          state.dirty = true;
          scheduleRender();
        }
      }
    };
    img.src = url;
  }

  function ensureVideoElement() {
    if (state.videoEl && state.videoEl.isConnected) return state.videoEl;
    var existing = document.getElementById('liveBgVideo');
    var v = existing || document.createElement('video');
    v.id = 'liveBgVideo';
    v.className = 'live-bg-video';
    v.muted = true;
    v.defaultMuted = true;
    v.loop = true;
    v.playsInline = true;
    v.autoplay = true;
    v.preload = 'auto';
    if (!v.parentNode && document.body) {
      document.body.insertBefore(v, document.body.firstChild);
    }
    if (!v.__sbGlassWired) {
      v.__sbGlassWired = true;
      v.addEventListener('loadeddata', function () {
        state.videoReady = true;
        state.dirty = true;
        if (state.sourceMode === 'video') {
          uploadTextureSource(v, v.videoWidth || 1920, v.videoHeight || 1080);
          scheduleRender();
        }
      });
      v.addEventListener('error', function () {
        if (state.videoSrc && state.videoSrc !== DEFAULT_VIDEO) {
          state.videoSrc = DEFAULT_VIDEO;
          v.src = DEFAULT_VIDEO;
          try { v.load(); v.play().catch(function () {}); } catch (e) {}
        } else {
          state.videoReady = false;
          state.sourceMode = 'image';
          loadImageTexture(cfg.posterUrl || DEFAULT_POSTER);
        }
      });
    }
    state.videoEl = v;
    return v;
  }

  function syncVideoPlayback() {
    var v = state.videoEl;
    var wantVideo = (
      cfg.tier === 'dedicated' &&
      state.supported &&
      !state.transientActive &&
      state.sourceMode === 'video' &&
      !isRenderPaused()
    );
    if (!wantVideo) {
      if (v) {
        try { v.pause(); } catch (e) {}
        if (cfg.tier !== 'dedicated') {
          v.classList.add('hidden');
          try { v.removeAttribute('src'); v.load(); } catch (e2) {}
          state.videoSrc = '';
          state.videoReady = false;
        }
      }
      return;
    }

    var el = ensureVideoElement();
    el.classList.remove('hidden');
    var targetSrc = cfg.videoUrl || DEFAULT_VIDEO;
    if (state.videoSrc !== targetSrc) {
      state.videoSrc = targetSrc;
      state.videoReady = false;
      el.src = targetSrc;
      try { el.load(); } catch (e) {}
    }
    if (el.paused) {
      try {
        var pr = el.play();
        if (pr && pr.catch) pr.catch(function () {});
      } catch (e) {}
    }
  }

  function isPlayerOpen() {
    var pv = document.getElementById('playerView');
    return !!(pv && !pv.classList.contains('hidden'));
  }

  function isRenderPaused() {
    return !!(document.hidden || state.windowBlurred || state.manualPaused || isPlayerOpen());
  }

  function resizeCanvas() {
    if (!state.canvas || !state.gl) return;
    var dpr = Math.min(window.devicePixelRatio || 1, cfg.maxDpr || 1.25);
    var w = Math.max(1, Math.round(window.innerWidth * dpr));
    var h = Math.max(1, Math.round(window.innerHeight * dpr));
    if (state.canvas.width !== w || state.canvas.height !== h) {
      state.canvas.width = w;
      state.canvas.height = h;
      state.gl.viewport(0, 0, w, h);
      state.dirty = true;
      state.rectsDirty = true;
      state.radiiDirty = true;
    }
  }

  function renderFrame(now) {
    state.rafId = 0;
    if (!state.initialized || !state.supported || !state.gl || cfg.tier === 'low') return;
    if (isRenderPaused()) {
      syncVideoPlayback();
      return;
    }

    if (state.radiiDirty) rebuildNodeCache();
    if (state.rectsDirty) measureRects(false);

    var isVideoActive = (
      state.sourceMode === 'video' &&
      cfg.tier === 'dedicated' &&
      !state.transientActive &&
      state.videoEl &&
      state.videoEl.readyState >= 2 &&
      !state.videoEl.paused
    );

    if (isVideoActive) {
      // Upload at up to ~30fps if vsync exceeds it cleanly, or every frame if smoother
      if (!state.lastVideoUploadMs || (now - state.lastVideoUploadMs) >= 15) {
        uploadTextureSource(state.videoEl, state.videoEl.videoWidth || 1920, state.videoEl.videoHeight || 1080);
        state.lastVideoUploadMs = now;
        state.dirty = true;
      }
    }

    if (state.dirty) {
      var gl = state.gl;
      var u = state.uniforms;
      var dpr = Math.min(window.devicePixelRatio || 1, cfg.maxDpr || 1.25);

      gl.useProgram(state.program);
      gl.bindVertexArray(state.vao);

      gl.uniform2f(u.uRes, state.canvas.width, state.canvas.height);
      gl.uniform1f(u.uDpr, dpr);
      gl.uniform1f(u.uBend, cfg.bend);
      gl.uniform1f(u.uRim, cfg.rim);
      gl.uniform1f(u.uDisp, cfg.rainbow);
      gl.uniform1f(u.uZoom, cfg.zoom);
      gl.uniform1f(u.uShine, cfg.shine);
      gl.uniform1f(u.uShadow, cfg.shadow);
      gl.uniform3f(u.uMouse, state.mouseX, state.mouseY, state.mouseActive);
      gl.uniform1i(u.uCount, state.panelCount);
      gl.uniform4fv(u.uRects, state.panelData);
      gl.uniform1fv(u.uRadii, state.radiiData);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, state.tex);
      gl.uniform1i(u.uTex, 0);
      gl.uniform1f(u.uTexAspect, state.texAspect);
      gl.uniform1f(u.uTexReady, state.texReady ? 1.0 : 0.0);

      gl.drawArrays(gl.TRIANGLES, 0, 3);
      state.dirty = false;
    }

    if (isVideoActive) {
      state.rafId = requestAnimationFrame(renderFrame);
    }
  }

  function scheduleRender() {
    state.dirty = true;
    if (!state.initialized || !state.supported || cfg.tier === 'low' || isRenderPaused()) return;
    if (!state.rafId) {
      state.rafId = requestAnimationFrame(renderFrame);
    }
  }

  function pauseLoop() {
    if (state.rafId) {
      cancelAnimationFrame(state.rafId);
      state.rafId = 0;
    }
    syncVideoPlayback();
  }

  function resumeLoop() {
    state.rectsDirty = true;
    syncVideoPlayback();
    scheduleRender();
  }

  function onPointerMove(e) {
    state.mouseX = e.clientX;
    state.mouseY = e.clientY;
    state.mouseActive = 1;
    state.dirty = true;
    scheduleRender();
  }

  function onScroll() {
    state.rectsDirty = true;
    scheduleRender();
  }

  function onResize() {
    state.radiiDirty = true;
    state.rectsDirty = true;
    resizeCanvas();
    if (state.supported && cfg.tier !== 'low') {
      rebuildNodeCache();
      measureRects(true);
    }
    scheduleRender();
  }

  function onVisibilityChange() {
    if (isRenderPaused()) pauseLoop();
    else resumeLoop();
  }

  function onWindowBlur() {
    state.windowBlurred = true;
    pauseLoop();
  }

  function onWindowFocus() {
    state.windowBlurred = false;
    if (!isRenderPaused()) resumeLoop();
  }

  function applyRootAttrs() {
    var html = document.documentElement;
    var effectiveLow = cfg.tier === 'low' || !state.webglCapable;
    if (effectiveLow) {
      state.supported = false;
      html.setAttribute('data-glass-tier', 'low');
      html.setAttribute('data-glass-engine', 'css');
      html.setAttribute('data-glass-fallback', 'css');
      html.removeAttribute('style');
      if (state.canvas) state.canvas.style.display = 'none';
      var appBg = document.getElementById('appBg');
      if (appBg) {
        appBg.style.backgroundImage = 'linear-gradient(180deg, rgba(6, 8, 15, 0.56), rgba(6, 8, 15, 0.82)), url("' + (cfg.posterUrl || DEFAULT_POSTER) + '")';
        appBg.style.backgroundSize = 'cover';
        appBg.style.backgroundPosition = 'center';
      }
    } else {
      state.supported = state.webglCapable;
      html.setAttribute('data-glass-tier', cfg.tier);
      html.setAttribute('data-glass-engine', 'webgl2');
      html.removeAttribute('data-glass-fallback');
      html.style.background = 'transparent';
      if (document.body) document.body.style.background = 'transparent';
      if (state.canvas) state.canvas.style.display = 'block';
    }
  }

  function setupWebGL(canvas) {
    var gl = canvas.getContext('webgl2', {
      alpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: 'high-performance',
      premultipliedAlpha: false
    });
    if (!gl) return false;
    try {
      var prog = createProgram(gl);
      var vao = gl.createVertexArray();
      gl.bindVertexArray(vao);

      var u = {
        uRes: gl.getUniformLocation(prog, 'uRes'),
        uDpr: gl.getUniformLocation(prog, 'uDpr'),
        uBend: gl.getUniformLocation(prog, 'uBend'),
        uRim: gl.getUniformLocation(prog, 'uRim'),
        uDisp: gl.getUniformLocation(prog, 'uDisp'),
        uZoom: gl.getUniformLocation(prog, 'uZoom'),
        uShine: gl.getUniformLocation(prog, 'uShine'),
        uShadow: gl.getUniformLocation(prog, 'uShadow'),
        uMouse: gl.getUniformLocation(prog, 'uMouse'),
        uCount: gl.getUniformLocation(prog, 'uCount'),
        uRects: gl.getUniformLocation(prog, 'uRects[0]'),
        uRadii: gl.getUniformLocation(prog, 'uRadii[0]'),
        uTex: gl.getUniformLocation(prog, 'uTex'),
        uTexAspect: gl.getUniformLocation(prog, 'uTexAspect'),
        uTexReady: gl.getUniformLocation(prog, 'uTexReady')
      };

      var tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([10, 12, 20, 255]));

      state.gl = gl;
      state.program = prog;
      state.vao = vao;
      state.uniforms = u;
      state.tex = tex;
      return true;
    } catch (e) {
      return false;
    }
  }

  function wireObservers() {
    window.addEventListener('resize', onResize, { passive: true });
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('blur', onWindowBlur, { passive: true });
    window.addEventListener('focus', onWindowFocus, { passive: true });
    document.addEventListener('pointermove', onPointerMove, { passive: true });
    document.addEventListener('visibilitychange', onVisibilityChange);

    if (typeof MutationObserver !== 'undefined' && !state.mutObs) {
      var mutT = 0;
      state.mutObs = new MutationObserver(function (records) {
        for (var i = 0; i < records.length; i++) {
          var t = records[i].target;
          if (t && t.id === 'playerView') {
            if (isRenderPaused()) pauseLoop();
            else resumeLoop();
          }
        }
        if (mutT) return;
        mutT = setTimeout(function () {
          mutT = 0;
          state.radiiDirty = true;
          state.rectsDirty = true;
          scheduleRender();
        }, 32);
      });
      state.mutObs.observe(document.body || document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['class', 'style', 'data-glass']
      });
    }
  }

  function applyHardwareTier(tier, opts) {
    opts = opts || {};
    var normalized = (tier === 'dedicated' || tier === 'low') ? tier : 'igpu';
    if (opts.respectReducedMotion && state.reducedMotion && normalized === 'dedicated') {
      normalized = 'igpu';
    }
    if (!state.webglCapable) normalized = 'low';

    cfg.tier = normalized;
    if (opts.detectedTier) cfg.detectedTier = opts.detectedTier;
    if (opts.gpuName) cfg.gpuName = String(opts.gpuName);
    if (opts.totalMemGb != null) cfg.totalMemGb = Number(opts.totalMemGb) || 0;
    if (opts.videoUrl) cfg.videoUrl = String(opts.videoUrl);
    if (opts.posterUrl) {
      cfg.posterUrl = String(opts.posterUrl);
      cfg.baseBackground = cfg.posterUrl;
    }
    cfg.maxDpr = normalized === 'dedicated' ? 1.25 : 1.0;

    applyRootAttrs();
    if (!state.initialized) return getConfig();

    if (normalized === 'low') {
      state.sourceMode = 'low';
      pauseLoop();
      rebuildNodeCache();
    } else if (normalized === 'dedicated' && !state.transientActive) {
      state.sourceMode = 'video';
      resizeCanvas();
      rebuildNodeCache();
      measureRects(true);
      // Warm static poster immediately so frame 0 has no dark flash before video decodes
      loadImageTexture(cfg.posterUrl || DEFAULT_POSTER);
      syncVideoPlayback();
      scheduleRender();
    } else {
      state.sourceMode = 'image';
      syncVideoPlayback();
      resizeCanvas();
      rebuildNodeCache();
      measureRects(true);
      loadImageTexture(state.transientActive ? cfg.background : (cfg.posterUrl || DEFAULT_POSTER));
    }

    try {
      window.dispatchEvent(new CustomEvent('sb:glasschange', { detail: getConfig() }));
    } catch (e) {}
    return getConfig();
  }

  function init(options) {
    if (options && typeof options === 'object') {
      set(options, { silentPersist: true });
    }
    if (state.initialized) {
      refresh();
      return api;
    }

    try {
      var mq = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)');
      state.reducedMotion = !!(mq && mq.matches);
    } catch (e) {}

    var existing = document.querySelector('canvas.liquid-glass-canvas');
    var canvas = existing || document.createElement('canvas');
    canvas.className = 'liquid-glass-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    canvas.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;z-index:-1;pointer-events:none;display:block;';
    if (!canvas.parentNode && document.body) {
      document.body.insertBefore(canvas, document.body.firstChild);
    }
    state.canvas = canvas;
    state.webglCapable = setupWebGL(canvas);

    applyRootAttrs();
    state.initialized = true;
    wireObservers();
    rebuildNodeCache();
    measureRects(true);

    if (state.supported && cfg.tier !== 'low') {
      resizeCanvas();
      loadImageTexture(cfg.posterUrl || DEFAULT_POSTER);
    }
    return api;
  }

  function set(opts, internal) {
    if (!opts || typeof opts !== 'object') return getConfig();
    if (opts.background != null && String(opts.background).trim() !== '') {
      var bg = String(opts.background).trim();
      cfg.background = bg;
      if (!(internal && internal.transient)) {
        cfg.baseBackground = bg;
      }
      if (state.supported && cfg.tier !== 'low') {
        state.sourceMode = 'image';
        syncVideoPlayback();
        loadImageTexture(bg);
      }
    }
    if (opts.selector) cfg.selector = String(opts.selector);
    if (opts.bend != null) cfg.bend = clamp(opts.bend, 0, 4);
    if (opts.rim != null) cfg.rim = clamp(opts.rim, 6, 90);
    if (opts.rainbow != null) cfg.rainbow = clamp(opts.rainbow, 0, 0.6);
    if (opts.zoom != null) cfg.zoom = clamp(opts.zoom, 1, 1.3);
    if (opts.shine != null) cfg.shine = clamp(opts.shine, 0, 1.5);
    if (opts.shadow != null) cfg.shadow = clamp(opts.shadow, 0, 1);
    if (opts.maxDpr != null) cfg.maxDpr = clamp(opts.maxDpr, 1, 3);

    if (!(internal && internal.silentPersist)) {
      writePersisted(cfg);
    }

    state.radiiDirty = true;
    state.rectsDirty = true;
    resizeCanvas();
    scheduleRender();
    try {
      window.dispatchEvent(new CustomEvent('sb:glasschange', { detail: getConfig() }));
    } catch (e) {}
    return getConfig();
  }

  function create(target, options) {
    if (options) set(options);
    if (!state.initialized) init();
    if (target && target.setAttribute && !hasGlassAncestor(target, cfg.selector)) {
      target.setAttribute('data-glass', '');
    }
    refresh();
    return {
      set: set,
      refresh: refresh,
      destroy: function () {
        if (target && target.removeAttribute) target.removeAttribute('data-glass');
        clearInlineGlassStyle(target);
        refresh();
      }
    };
  }

  function refresh() {
    if (!state.initialized) return init();
    applyRootAttrs();
    rebuildNodeCache();
    measureRects(true);
    scheduleRender();
  }

  function setPaused(paused) {
    state.manualPaused = !!paused;
    if (isRenderPaused()) pauseLoop();
    else resumeLoop();
  }

  function destroy() {
    pauseLoop();
    window.removeEventListener('resize', onResize);
    window.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('blur', onWindowBlur);
    window.removeEventListener('focus', onWindowFocus);
    document.removeEventListener('pointermove', onPointerMove);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    if (state.mutObs) {
      try { state.mutObs.disconnect(); } catch (e) {}
      state.mutObs = null;
    }
    state.trackedEls.forEach(function (el) { clearInlineGlassStyle(el); });
    state.trackedEls.clear();
    state.cachedNodes = [];
    if (state.canvas && state.canvas.parentNode) state.canvas.parentNode.removeChild(state.canvas);
    state.canvas = null;
    state.gl = null;
    state.program = null;
    state.initialized = false;
    state.supported = false;
  }

  function getConfig() {
    return {
      tier: cfg.tier,
      detectedTier: cfg.detectedTier,
      gpuName: cfg.gpuName,
      totalMemGb: cfg.totalMemGb,
      sourceMode: state.sourceMode,
      videoActive: !!(state.videoEl && !state.videoEl.paused && !state.videoEl.classList.contains('hidden') && cfg.tier === 'dedicated' && !state.transientActive && !isRenderPaused()),
      background: cfg.background,
      baseBackground: cfg.baseBackground,
      selector: cfg.selector,
      bend: cfg.bend,
      rim: cfg.rim,
      rainbow: cfg.rainbow,
      zoom: cfg.zoom,
      shine: cfg.shine,
      shadow: cfg.shadow,
      maxDpr: cfg.maxDpr,
      supported: state.supported,
      paused: isRenderPaused(),
      rafActive: !!state.rafId,
      panelCount: state.panelCount
    };
  }

  function reset() {
    state.transientActive = false;
    return applyHardwareTier(cfg.tier, {}) && set({
      bend: DEFAULTS.bend,
      rim: DEFAULTS.rim,
      rainbow: DEFAULTS.rainbow,
      zoom: DEFAULTS.zoom,
      shine: DEFAULTS.shine
    });
  }

  var api = {
    get supported() { return state.supported; },
    get paused() { return isRenderPaused(); },
    create: create,
    init: init,
    set: set,
    setConfig: set,
    setSettings: set,
    getConfig: getConfig,
    getSettings: getConfig,
    applyHardwareTier: applyHardwareTier,
    setPaused: setPaused,
    isPaused: isRenderPaused,
    reset: reset,
    refresh: refresh,
    destroy: destroy,
    setTransientBackground: function (bgUrl) {
      if (bgUrl) {
        state.transientActive = true;
        return set({ background: bgUrl }, { transient: true, silentPersist: true });
      }
      state.transientActive = false;
      return applyHardwareTier(cfg.tier, {});
    },
    restoreBaseBackground: function () {
      state.transientActive = false;
      if (cfg.tier === 'low') return getConfig();
      if (cfg.tier === 'dedicated') {
        state.sourceMode = 'video';
        syncVideoPlayback();
        scheduleRender();
        return getConfig();
      }
      state.sourceMode = 'image';
      cfg.background = cfg.posterUrl || DEFAULT_POSTER;
      loadImageTexture(cfg.background);
      return getConfig();
    }
  };

  window.LiquidGlass = api;
  window.SBLiquidGlass = api;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { init(); }, { once: true });
  } else {
    init();
  }
})();
