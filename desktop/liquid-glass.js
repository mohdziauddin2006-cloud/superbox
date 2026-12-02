/* liquid-glass.js - DivveFlow-style WebGL2 Live Liquid Glass Engine for SuperBox
   ---------------------------------------------------------------------------
   Renders a single full-viewport fixed WebGL2 canvas behind transparent shell
   surfaces, sampling up to MAX=12 visible, non-nested [data-glass] element
   rectangles each frame and applying rounded-rectangle SDF convex rim lens
   refraction, 3-channel RGB chromatic dispersion, pointer-tracked dual-edge
   Fresnel specular highlights, highlight taming, and soft drop shadows. */
(function () {
  'use strict';
  if (window.LiquidGlass && window.SBLiquidGlass) return;

  var MAX_RECTS = 12;
  var STORAGE_PREFIX = 'sb.ui.liveGlass.';
  var DEFAULTS = {
    background: 'aurora',
    selector: '[data-glass]',
    bend: 1.4,
    rim: 38,
    rainbow: 0.22,
    zoom: 1.06,
    shine: 0.9,
    shadow: 0.4,
    maxDpr: 1.5
  };

  function clamp(v, a, b) {
    var n = Number(v);
    if (!isFinite(n)) return a;
    return Math.max(a, Math.min(b, n));
  }

  function isPresetBg(bg) {
    return bg === 'aurora' || bg === 'stripes' || bg === 'obsidian';
  }

  function readPersisted() {
    var out = {};
    try {
      var bg = localStorage.getItem(STORAGE_PREFIX + 'background');
      if (isPresetBg(bg)) out.background = bg;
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
      if (isPresetBg(cfg.baseBackground)) {
        localStorage.setItem(STORAGE_PREFIX + 'background', cfg.baseBackground);
      }
      localStorage.setItem(STORAGE_PREFIX + 'bend', String(cfg.bend));
      localStorage.setItem(STORAGE_PREFIX + 'rim', String(cfg.rim));
      localStorage.setItem(STORAGE_PREFIX + 'rainbow', String(cfg.rainbow));
      localStorage.setItem(STORAGE_PREFIX + 'zoom', String(cfg.zoom));
      localStorage.setItem(STORAGE_PREFIX + 'shine', String(cfg.shine));
    } catch (e) {}
  }

  var persisted = readPersisted();
  var cfg = {
    background: persisted.background || DEFAULTS.background,
    baseBackground: persisted.background || DEFAULTS.background,
    selector: DEFAULTS.selector,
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
    'uniform float uTime;',
    'uniform int uMode;',
    'uniform float uGlow;',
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
    'vec3 auroraBg(vec2 uv, float t, float glow) {',
    '  vec3 base = vec3(0.028, 0.032, 0.05);',
    '  vec2 p1 = vec2(0.22 + 0.14 * sin(t * 0.37), 0.18 + 0.12 * cos(t * 0.29));',
    '  vec2 p2 = vec2(0.82 + 0.12 * cos(t * 0.31), 0.22 + 0.14 * sin(t * 0.41));',
    '  vec2 p3 = vec2(0.52 + 0.18 * sin(t * 0.23 + 1.4), 0.84 + 0.10 * cos(t * 0.33));',
    '  vec2 p4 = vec2(0.16 + 0.10 * cos(t * 0.43), 0.72 + 0.14 * sin(t * 0.27));',
    '  float d1 = exp(-dot(uv - p1, uv - p1) * 4.6);',
    '  float d2 = exp(-dot(uv - p2, uv - p2) * 5.2);',
    '  float d3 = exp(-dot(uv - p3, uv - p3) * 4.4);',
    '  float d4 = exp(-dot(uv - p4, uv - p4) * 5.8);',
    '  vec3 c1 = vec3(0.96, 0.75, 0.10) * 0.24;',
    '  vec3 c2 = vec3(0.18, 0.90, 0.54) * 0.19;',
    '  vec3 c3 = vec3(0.39, 0.48, 0.98) * 0.24;',
    '  vec3 c4 = vec3(0.88, 0.32, 0.56) * 0.16;',
    '  return base + (d1 * c1 + d2 * c2 + d3 * c3 + d4 * c4) * glow;',
    '}',
    '',
    'vec3 stripesBg(vec2 uv, float t) {',
    '  vec3 base = vec3(0.028, 0.032, 0.05);',
    '  float wave = uv.x * 1.15 + uv.y * 0.85;',
    '  float b1 = 0.5 + 0.5 * sin(wave * 24.0 - t * 1.15);',
    '  float b2 = 0.5 + 0.5 * sin((uv.x * 0.7 - uv.y * 1.1) * 18.0 + t * 0.85);',
    '  float ridge = pow(b1, 3.2);',
    '  vec3 pal = mix(vec3(0.38, 0.45, 0.95), vec3(0.18, 0.88, 0.55), b2);',
    '  pal = mix(pal, vec3(0.96, 0.77, 0.12), smoothstep(0.65, 1.0, b1 * 0.7 + b2 * 0.3));',
    '  return base + pal * (0.07 + 0.34 * ridge);',
    '}',
    '',
    'vec3 imageBg(vec2 uv, vec2 vp) {',
    '  if (uTexReady < 0.5) return auroraBg(uv, uTime, 0.85);',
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
    '  return tex * 0.78;',
    '}',
    '',
    'vec3 bgCol(vec2 posCss, vec2 vp) {',
    '  vec2 uv = posCss / max(vp, vec2(1.0));',
    '  if (uMode == 1) return stripesBg(uv, uTime);',
    '  if (uMode == 2) return imageBg(uv, vp);',
    '  return auroraBg(uv, uTime, uGlow);',
    '}',
    '',
    'vec3 look(vec2 atCss, vec2 offCss, vec2 vp) {',
    '  float r = bgCol(atCss + offCss * (1.0 - uDisp), vp).r;',
    '  float g = bgCol(atCss + offCss, vp).g;',
    '  float b = bgCol(atCss + offCss * (1.0 + uDisp), vp).b;',
    '  return vec3(r, g, b);',
    '}',
    '',
    'void main() {',
    '  vec2 vp = uRes / max(uDpr, 0.5);',
    '  vec2 p = vec2(gl_FragCoord.x, uRes.y - gl_FragCoord.y) / max(uDpr, 0.5);',
    '  vec3 base = bgCol(p, vp);',
    '  vec3 outCol = base;',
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
    rafId: 0,
    startTs: performance.now(),
    dirty: true,
    rectsDirty: true,
    mouseX: 0,
    mouseY: 0,
    mouseActive: 0,
    trackedEls: new Set(),
    panelData: new Float32Array(MAX_RECTS * 4),
    radiiData: new Float32Array(MAX_RECTS),
    panelCount: 0,
    mutObs: null,
    resizeTimer: 0,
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

  function resolveRadiusPx(el, w, h) {
    try {
      var raw = window.getComputedStyle(el).borderTopLeftRadius || '18px';
      var val = parseFloat(raw);
      if (!isFinite(val)) return 18;
      if (String(raw).indexOf('%') >= 0) {
        return Math.min(w, h) * (val / 100);
      }
      return Math.min(val, Math.min(w, h) * 0.5);
    } catch (e) {
      return 18;
    }
  }

  function hasGlassAncestor(el, sel) {
    var p = el.parentElement;
    while (p && p !== document.documentElement) {
      if (p.matches && p.matches(sel)) return true;
      p = p.parentElement;
    }
    return false;
  }

  function isElementVisible(el, r) {
    if (!r || r.width < 8 || r.height < 8) return false;
    if (r.right <= 0 || r.bottom <= 0 || r.left >= window.innerWidth || r.top >= window.innerHeight) return false;
    try {
      var cs = window.getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) <= 0.01) return false;
    } catch (e) {}
    return true;
  }

  function clearInlineGlassStyle(el) {
    if (!el || !el.style) return;
    el.style.removeProperty('background');
    el.style.removeProperty('backdrop-filter');
    el.style.removeProperty('-webkit-backdrop-filter');
  }

  function collectGlassRects() {
    var sel = cfg.selector || '[data-glass]';
    var nodes = [];
    try {
      nodes = Array.prototype.slice.call(document.querySelectorAll(sel));
    } catch (e) { nodes = []; }

    var activeSet = new Set();
    var count = 0;

    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (!el || !el.isConnected) continue;
      if (hasGlassAncestor(el, sel)) {
        // Enforce non-nesting rule even if an element accidentally got tagged
        el.removeAttribute('data-glass');
        clearInlineGlassStyle(el);
        continue;
      }
      var r = el.getBoundingClientRect();
      if (!isElementVisible(el, r)) continue;
      if (count >= MAX_RECTS) break;

      activeSet.add(el);
      state.trackedEls.add(el);

      if (state.supported) {
        el.style.background = 'transparent';
        el.style.backdropFilter = 'none';
        el.style.webkitBackdropFilter = 'none';
      }

      var baseIdx = count * 4;
      state.panelData[baseIdx] = r.left;
      state.panelData[baseIdx + 1] = r.top;
      state.panelData[baseIdx + 2] = r.width;
      state.panelData[baseIdx + 3] = r.height;
      state.radiiData[count] = resolveRadiusPx(el, r.width, r.height);
      count++;
    }

    state.trackedEls.forEach(function (prevEl) {
      if (!prevEl.isConnected || !activeSet.has(prevEl)) {
        clearInlineGlassStyle(prevEl);
        state.trackedEls.delete(prevEl);
      }
    });

    state.panelCount = count;
    state.rectsDirty = false;
  }

  function loadImageTexture(url) {
    if (!url || !state.gl || !state.supported) return;
    if (state.texUrl === url && state.texReady) return;
    state.texUrl = url;
    state.texReady = false;

    var img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = function () {
      if (!state.gl || state.texUrl !== url) return;
      var gl = state.gl;
      try {
        if (!state.tex) state.tex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, state.tex);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
        state.texAspect = (img.naturalWidth && img.naturalHeight) ? (img.naturalWidth / img.naturalHeight) : (16 / 9);
        state.texReady = true;
        state.dirty = true;
      } catch (e) {
        state.texReady = false;
      }
    };
    img.onerror = function () {
      if (state.texUrl === url) {
        state.texReady = false;
        state.dirty = true;
      }
    };
    img.src = url;
  }

  function getModeNumber() {
    if (cfg.background === 'stripes') return 1;
    if (isPresetBg(cfg.background)) return 0;
    return 2;
  }

  function resizeCanvas() {
    if (!state.canvas || !state.gl) return;
    var dpr = Math.min(window.devicePixelRatio || 1, cfg.maxDpr || 1.5);
    var w = Math.max(1, Math.round(window.innerWidth * dpr));
    var h = Math.max(1, Math.round(window.innerHeight * dpr));
    if (state.canvas.width !== w || state.canvas.height !== h) {
      state.canvas.width = w;
      state.canvas.height = h;
      state.gl.viewport(0, 0, w, h);
      state.dirty = true;
      state.rectsDirty = true;
    }
  }

  function renderFrame(now) {
    state.rafId = 0;
    if (!state.initialized || !state.supported || !state.gl) return;
    if (document.hidden) return;

    var mode = getModeNumber();
    var isAnimated = (mode === 0 || mode === 1) && !state.reducedMotion;

    collectGlassRects();

    if (isAnimated || state.dirty) {
      var gl = state.gl;
      var u = state.uniforms;
      var dpr = Math.min(window.devicePixelRatio || 1, cfg.maxDpr || 1.5);
      var elapsed = state.reducedMotion ? 0.0 : ((now - state.startTs) * 0.001);

      gl.useProgram(state.program);
      gl.bindVertexArray(state.vao);

      gl.uniform2f(u.uRes, state.canvas.width, state.canvas.height);
      gl.uniform1f(u.uDpr, dpr);
      gl.uniform1f(u.uTime, elapsed);
      gl.uniform1i(u.uMode, mode);
      gl.uniform1f(u.uGlow, cfg.background === 'obsidian' ? 0.34 : 1.0);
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

    if (isAnimated) {
      state.rafId = requestAnimationFrame(renderFrame);
    }
  }

  function scheduleRender() {
    state.dirty = true;
    if (!state.initialized || !state.supported || document.hidden) return;
    if (!state.rafId) {
      state.rafId = requestAnimationFrame(renderFrame);
    }
  }

  function onPointerMove(e) {
    state.mouseX = e.clientX;
    state.mouseY = e.clientY;
    state.mouseActive = 1;
    state.dirty = true;
    scheduleRender();
  }

  function onScrollOrResize() {
    state.rectsDirty = true;
    resizeCanvas();
    scheduleRender();
  }

  function onVisibilityChange() {
    if (document.hidden) {
      if (state.rafId) {
        cancelAnimationFrame(state.rafId);
        state.rafId = 0;
      }
    } else {
      state.rectsDirty = true;
      scheduleRender();
    }
  }

  function applyTransparentRoot() {
    try {
      document.documentElement.style.background = 'transparent';
      if (document.body) document.body.style.background = 'transparent';
    } catch (e) {}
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
        uTime: gl.getUniformLocation(prog, 'uTime'),
        uMode: gl.getUniformLocation(prog, 'uMode'),
        uGlow: gl.getUniformLocation(prog, 'uGlow'),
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

      // Placeholder 1x1 dark texture so sampler2D is always complete
      var tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([12, 14, 22, 255]));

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
    window.addEventListener('resize', onScrollOrResize, { passive: true });
    window.addEventListener('scroll', onScrollOrResize, true);
    document.addEventListener('pointermove', onPointerMove, { passive: true });
    document.addEventListener('visibilitychange', onVisibilityChange);

    if (typeof MutationObserver !== 'undefined' && !state.mutObs) {
      var mutT = 0;
      state.mutObs = new MutationObserver(function () {
        if (mutT) return;
        mutT = setTimeout(function () {
          mutT = 0;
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

    applyTransparentRoot();

    var existing = document.querySelector('canvas.liquid-glass-canvas');
    var canvas = existing || document.createElement('canvas');
    canvas.className = 'liquid-glass-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    canvas.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;z-index:-1;pointer-events:none;display:block;';
    if (!canvas.parentNode) {
      document.body.insertBefore(canvas, document.body.firstChild);
    }
    state.canvas = canvas;
    state.supported = setupWebGL(canvas);

    if (state.supported) {
      document.documentElement.setAttribute('data-glass-engine', 'webgl2');
      document.documentElement.removeAttribute('data-glass-fallback');
      resizeCanvas();
      if (!isPresetBg(cfg.background)) loadImageTexture(cfg.background);
    } else {
      document.documentElement.setAttribute('data-glass-engine', 'css');
      document.documentElement.setAttribute('data-glass-fallback', 'css');
    }

    state.initialized = true;
    wireObservers();
    collectGlassRects();
    scheduleRender();
    return api;
  }

  function set(opts, internal) {
    if (!opts || typeof opts !== 'object') return getConfig();
    if (opts.background != null && String(opts.background).trim() !== '') {
      var bg = String(opts.background).trim();
      cfg.background = bg;
      if (isPresetBg(bg) && !(internal && internal.transient)) {
        cfg.baseBackground = bg;
      }
      if (!isPresetBg(bg) && state.supported) {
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

    try {
      document.documentElement.setAttribute('data-live-bg', isPresetBg(cfg.background) ? cfg.background : 'image');
    } catch (e) {}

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
    applyTransparentRoot();
    state.rectsDirty = true;
    collectGlassRects();
    scheduleRender();
  }

  function destroy() {
    if (state.rafId) {
      cancelAnimationFrame(state.rafId);
      state.rafId = 0;
    }
    window.removeEventListener('resize', onScrollOrResize);
    window.removeEventListener('scroll', onScrollOrResize, true);
    document.removeEventListener('pointermove', onPointerMove);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    if (state.mutObs) {
      try { state.mutObs.disconnect(); } catch (e) {}
      state.mutObs = null;
    }
    state.trackedEls.forEach(function (el) { clearInlineGlassStyle(el); });
    state.trackedEls.clear();
    if (state.canvas && state.canvas.parentNode) {
      state.canvas.parentNode.removeChild(state.canvas);
    }
    state.canvas = null;
    state.gl = null;
    state.program = null;
    state.initialized = false;
    state.supported = false;
  }

  function getConfig() {
    return {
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
      panelCount: state.panelCount
    };
  }

  function reset() {
    cfg.baseBackground = DEFAULTS.background;
    return set(Object.assign({}, DEFAULTS));
  }

  var api = {
    get supported() { return state.supported; },
    create: create,
    init: init,
    set: set,
    setConfig: set,
    setSettings: set,
    getConfig: getConfig,
    getSettings: getConfig,
    reset: reset,
    refresh: refresh,
    destroy: destroy,
    setTransientBackground: function (bgUrl) {
      if (bgUrl) return set({ background: bgUrl }, { transient: true, silentPersist: true });
      return set({ background: cfg.baseBackground }, { silentPersist: true });
    },
    restoreBaseBackground: function () {
      return set({ background: cfg.baseBackground }, { silentPersist: true });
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
