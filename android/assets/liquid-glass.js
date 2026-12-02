/* liquid-glass.js - SuperBox Android Optical WebGL2 + Canvas2D Liquid Glass Engine
   ---------------------------------------------------------------------------
   1:1 visual parity with desktop/liquid-glass.js:
     * uMode == 0 : Vivid Rich Color Silk-Mesh (royal indigo, electric violet,
                    emerald-teal, sapphire blue & warm golden-amber ribbons over
                    deep midnight-indigo #060811).
     * uMode == 1 : Cover-mapped Backdrop Image (Detail split-pane or Glass Lab).
   Stationary [data-glass] allowlist (#topbar, #tabbar, #v2Rail, .v2-detail-right)
   samples rounded-box SDF normals, dual-edge Fresnel reflection, pointer/focus
   shine, zoom magnification, and RGB chromatic dispersion without ever blurring
   individual scrolling poster cards.
   If WebGL2 context creation fails, seamlessly engages a GPU-composited Canvas2D
   Vivid Silk-Mesh renderer + CSS frosted Liquid Glass (never flat black). */
(function () {
  'use strict';
  if (window.LiquidGlass && window.SBLiquidGlass) return;

  var MAX_RECTS = 16;
  var STORAGE_KEY = 'sb.liquidGlass.v2';
  var PRESET_KEY = 'sb.ui.glassPreset';
  var SHADER_ANIM_KEY = 'sb.ui.shaderAnim';
  var ALLOWLIST_SELECTOR = '#topbar, #tabbar, #v2Rail, .v2-detail-right';
  var DEFAULTS = {
    bend: 1.4,
    rim: 38,
    rainbow: 0.22,
    zoom: 1.06,
    shine: 0.9
  };

  function isTvMode() {
    try {
      if (document.documentElement && document.documentElement.classList.contains('tv-mode')) return true;
      return !!(window.SBAndroid && window.SBAndroid.isTv && window.SBAndroid.isTv());
    } catch (e) {
      return false;
    }
  }

  function readPreset() {
    try {
      return localStorage.getItem(PRESET_KEY) === 'balanced' ? 'balanced' : 'full';
    } catch (e) {
      return 'full';
    }
  }

  function readShaderAnim() {
    try {
      return localStorage.getItem(SHADER_ANIM_KEY) !== '0';
    } catch (e) {
      return true;
    }
  }

  var state = {
    inited: false,
    destroyed: false,
    canvas: null,
    gl: null,
    ctx2d: null,
    prog: null,
    vao: null,
    uniforms: {},
    cfg: {
      bend: DEFAULTS.bend,
      rim: DEFAULTS.rim,
      rainbow: DEFAULTS.rainbow,
      zoom: DEFAULTS.zoom,
      shine: DEFAULTS.shine,
      engine: 'webgl2',
      preset: readPreset(),
      shaderAnim: readShaderAnim(),
      background: 'vivid',
      baseBackground: 'vivid',
      maxDpr: 1.25,
      animSpeed: 1.0,
      reducedMotion: false
    },
    rects: new Float32Array(MAX_RECTS * 4),
    radii: new Float32Array(MAX_RECTS * 4),
    tints: new Float32Array(MAX_RECTS * 4),
    activeRects: [],
    count: 0,
    nodes: [],
    mouse: { x: 0.5, y: 0.35 },
    res: { w: 390, h: 844, dpr: 1, rawDpr: 1 },
    startTs: performance.now(),
    last2dTs: 0,
    rafId: 0,
    paused: false,
    winFocused: true,
    playerOpen: false,
    imgTex: null,
    imgEl: null,
    imgSize: { w: 1, h: 1 },
    imgReady: false,
    pendingImgUrl: '',
    needsFrame: true,
    mo: null,
    ro: null,
    scrollHosts: [],
    resizeTimer: 0,
    nodeDirty: true
  };

  function clamp(v, a, b) {
    v = Number(v);
    if (!Number.isFinite(v)) return a;
    return v < a ? a : (v > b ? b : v);
  }

  function readPersisted() {
    var out = {};
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        var p = JSON.parse(raw);
        if (p && typeof p === 'object') out = p;
      }
      ['bend', 'rim', 'rainbow', 'zoom', 'shine'].forEach(function (k) {
        var v = localStorage.getItem('sb.ui.liveGlass.' + k);
        if (v != null && v !== '') out[k] = Number(v);
      });
    } catch (e) {}
    return out;
  }

  function writePersisted() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        bend: state.cfg.bend,
        rim: state.cfg.rim,
        rainbow: state.cfg.rainbow,
        zoom: state.cfg.zoom,
        shine: state.cfg.shine
      }));
      localStorage.setItem('sb.ui.liveGlass.bend', String(state.cfg.bend));
      localStorage.setItem('sb.ui.liveGlass.rim', String(state.cfg.rim));
      localStorage.setItem('sb.ui.liveGlass.rainbow', String(state.cfg.rainbow));
      localStorage.setItem('sb.ui.liveGlass.zoom', String(state.cfg.zoom));
      localStorage.setItem('sb.ui.liveGlass.shine', String(state.cfg.shine));
      localStorage.setItem(PRESET_KEY, state.cfg.preset);
      localStorage.setItem(SHADER_ANIM_KEY, state.cfg.shaderAnim ? '1' : '0');
    } catch (e) {}
  }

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
    'uniform vec2 uCanvasSize;',
    'uniform float uTime;',
    'uniform vec2 uMouse;',
    'uniform int uMode;',
    'uniform int uCount;',
    'uniform vec4 uRects[' + MAX_RECTS + '];',
    'uniform vec4 uRadii[' + MAX_RECTS + '];',
    'uniform vec4 uTints[' + MAX_RECTS + '];',
    'uniform sampler2D uImage;',
    'uniform vec2 uImageSize;',
    'uniform float uBend;',
    'uniform float uRim;',
    'uniform float uRainbow;',
    'uniform float uZoom;',
    'uniform float uShine;',
    '',
    'float sdRoundRect4(vec2 p, vec2 b, vec4 r) {',
    '  r.xy = (p.x > 0.0) ? r.yw : r.xz;',
    '  r.x  = (p.y > 0.0) ? r.y  : r.x;',
    '  vec2 q = abs(p) - b + r.x;',
    '  return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r.x;',
    '}',
    '',
    'vec2 boxNormal(vec2 p, vec2 b, vec4 r) {',
    '  float eps = 1.5;',
    '  float dx = sdRoundRect4(p + vec2(eps, 0.0), b, r) - sdRoundRect4(p - vec2(eps, 0.0), b, r);',
    '  float dy = sdRoundRect4(p + vec2(0.0, eps), b, r) - sdRoundRect4(p - vec2(0.0, eps), b, r);',
    '  vec2 n = vec2(dx, dy);',
    '  float len = length(n);',
    '  return len > 1e-4 ? (n / len) : vec2(0.0);',
    '}',
    '',
    'float waveField(vec2 uv, float t) {',
    '  vec2 q = vec2(',
    '    sin(uv.x * 2.1 + uv.y * 1.4 + t * 0.42),',
    '    cos(uv.y * 2.3 - uv.x * 1.2 + t * 0.36)',
    '  );',
    '  vec2 r = vec2(',
    '    sin(uv.x * 3.4 - uv.y * 2.0 + q.y * 1.35 + t * 0.28),',
    '    cos(uv.y * 3.1 + uv.x * 2.2 - q.x * 1.25 - t * 0.31)',
    '  );',
    '  return 0.5 + 0.28 * sin(uv.x * 2.4 + r.x * 1.8 + t * 0.22) + 0.22 * cos(uv.y * 2.6 + r.y * 1.7 - t * 0.19);',
    '}',
    '',
    'vec3 silkMeshScene(vec2 px) {',
    '  vec2 uv = (px - 0.5 * uRes) / max(uRes.y, 1.0);',
    '  float t = uTime * 0.55;',
    '  vec2 mp = (uMouse - 0.5) * vec2(uRes.x / max(uRes.y, 1.0), 1.0);',
    '  float mDist = length(uv - mp * 0.45);',
    '  vec2 warp = vec2(',
    '    sin(uv.y * 1.85 + t * 0.35 + uv.x * 0.9),',
    '    cos(uv.x * 1.75 - t * 0.31 - uv.y * 0.85)',
    '  ) * 0.34;',
    '  float f1 = waveField(uv + warp, t);',
    '  float f2 = waveField(uv * 1.28 - warp * 0.85 + vec2(1.7, -0.9), t * 0.85 + 2.1);',
    '  float f3 = waveField(uv * 0.88 + warp * 1.15 - vec2(0.8, 1.4), t * 0.72 + 4.4);',
    '',
    '  vec3 baseObsidian = vec3(0.024, 0.030, 0.068);',
    '  vec3 royalIndigo  = vec3(0.18, 0.23, 0.72);',
    '  vec3 elecViolet   = vec3(0.54, 0.18, 0.86);',
    '  vec3 emeraldTeal  = vec3(0.05, 0.62, 0.54);',
    '  vec3 sapphire     = vec3(0.09, 0.42, 0.90);',
    '  vec3 warmGold     = vec3(0.92, 0.66, 0.14);',
    '',
    '  float rIndigo  = smoothstep(0.24, 0.86, f1);',
    '  float rViolet  = smoothstep(0.32, 0.92, f2) * smoothstep(-0.7, 0.8, uv.x + 0.25 * warp.x);',
    '  float rTeal    = smoothstep(0.34, 0.90, f3) * smoothstep(-0.75, 0.75, -uv.x + 0.35 * warp.y);',
    '  float rSapph   = pow(clamp(sin((uv.x * 1.4 + uv.y * 1.7 + warp.x) * 2.2 + t * 0.35) * 0.5 + 0.5, 0.0, 1.0), 2.2);',
    '  float goldGlow = exp(-2.8 * length(uv - vec2(0.42 * sin(t * 0.23), 0.26 * cos(t * 0.19)))) * (0.45 + 0.55 * f1);',
    '  float curGlow  = exp(-3.4 * mDist) * 0.24;',
    '',
    '  vec3 col = baseObsidian;',
    '  col += royalIndigo * rIndigo * 0.54;',
    '  col += elecViolet  * rViolet * 0.48;',
    '  col += emeraldTeal * rTeal   * 0.46;',
    '  col += sapphire    * rSapph  * 0.36;',
    '  col += warmGold    * (goldGlow * 0.32 + curGlow * 0.28);',
    '  col += mix(emeraldTeal, sapphire, f2) * curGlow * 0.35;',
    '',
    '  float vig = 1.0 - smoothstep(0.38, 1.38, length(uv * vec2(0.74, 1.0)));',
    '  col *= mix(0.68, 1.0, vig);',
    '  col = col / (1.0 + col * 0.36);',
    '  return clamp(col, vec3(0.015), vec3(0.62));',
    '}',
    '',
    'vec3 imageScene(vec2 px) {',
    '  vec2 uv = px / max(uRes, vec2(1.0));',
    '  uv.y = 1.0 - uv.y;',
    '  float canvasAsp = uRes.x / max(uRes.y, 1.0);',
    '  float imgAsp = uImageSize.x / max(uImageSize.y, 1.0);',
    '  vec2 scale = vec2(1.0);',
    '  if (canvasAsp > imgAsp) scale.y = imgAsp / canvasAsp;',
    '  else scale.x = canvasAsp / imgAsp;',
    '  vec2 cuv = (uv - 0.5) * scale + 0.5;',
    '  vec3 tex = texture(uImage, clamp(cuv, 0.002, 0.998)).rgb;',
    '  return mix(tex, vec3(0.03, 0.04, 0.08), 0.26);',
    '}',
    '',
    'vec3 sampleScene(vec2 px) {',
    '  if (uMode == 1) return imageScene(px);',
    '  return silkMeshScene(px);',
    '}',
    '',
    'void main() {',
    '  vec2 fragUv = gl_FragCoord.xy / max(uCanvasSize, vec2(1.0));',
    '  vec2 px = vec2(fragUv.x * uRes.x, (1.0 - fragUv.y) * uRes.y);',
    '  vec3 base = sampleScene(px);',
    '  vec3 outCol = base;',
    '  vec2 mousePx = uMouse * uRes;',
    '',
    '  for (int i = 0; i < ' + MAX_RECTS + '; i++) {',
    '    if (i >= uCount) break;',
    '    vec4 rc = uRects[i];',
    '    vec2 halfSize = rc.zw * 0.5;',
    '    if (halfSize.x < 1.0 || halfSize.y < 1.0) continue;',
    '    vec2 center = rc.xy + halfSize;',
    '    vec2 local = px - center;',
    '    vec4 rad = uRadii[i];',
    '    float d = sdRoundRect4(local, halfSize, rad);',
    '    if (d > 2.0) continue;',
    '',
    '    float mask = 1.0 - smoothstep(-1.5, 1.2, d);',
    '    float rimPx = max(uRim, 4.0);',
    '    float edge = clamp((-d) / rimPx, 0.0, 1.0);',
    '    float bevel = pow(1.0 - edge, 1.85);',
    '    vec2 n = boxNormal(local, halfSize, rad);',
    '',
    '    vec2 zoomOff = local * (1.0 / max(uZoom, 1.0) - 1.0);',
    '    vec2 refractOff = n * (bevel * uBend * 22.0);',
    '    vec2 samplePx = px + zoomOff - refractOff;',
    '',
    '    float split = bevel * uRainbow * 18.0;',
    '    vec2 disp = n * split;',
    '    float r = sampleScene(samplePx + disp).r;',
    '    float g = sampleScene(samplePx).g;',
    '    float b = sampleScene(samplePx - disp).b;',
    '    vec3 refracted = vec3(r, g, b);',
    '',
    '    vec3 blurSum = refracted;',
    '    float blurRad = mix(5.5, 2.2, bevel);',
    '    blurSum += sampleScene(samplePx + vec2(blurRad, 0.0));',
    '    blurSum += sampleScene(samplePx - vec2(blurRad, 0.0));',
    '    blurSum += sampleScene(samplePx + vec2(0.0, blurRad));',
    '    blurSum += sampleScene(samplePx - vec2(0.0, blurRad));',
    '    vec3 glassBg = blurSum * 0.2;',
    '',
    '    vec4 tint = uTints[i];',
    '    vec3 tinted = mix(glassBg, tint.rgb, tint.a);',
    '',
    '    float fresnel = pow(1.0 - edge, 3.2);',
    '    float directional = clamp(0.55 - 0.45 * (n.x + n.y), 0.15, 1.0);',
    '    float ptr = exp(-length(px - mousePx) / 260.0) * (0.28 + 0.72 * fresnel);',
    '    float crispBorder = smoothstep(2.2, 0.0, abs(d + 0.7));',
    '    vec3 rimCol = mix(vec3(0.86, 0.92, 1.0), vec3(1.0, 0.93, 0.76), clamp(n.x * 0.5 + 0.5, 0.0, 1.0));',
    '',
    '    tinted += rimCol * (fresnel * directional * 0.26 * uShine + ptr * 0.18 * uShine);',
    '    tinted += vec3(0.95, 0.97, 1.0) * (crispBorder * 0.22 * max(uShine, 0.4));',
    '    outCol = mix(outCol, tinted, mask);',
    '  }',
    '',
    '  fragColor = vec4(outCol, 1.0);',
    '}'
  ].join('\n');

  function compileShader(gl, type, src) {
    var s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      var err = gl.getShaderInfoLog(s) || 'shader compile failed';
      gl.deleteShader(s);
      throw new Error(err);
    }
    return s;
  }

  function createProgram(gl) {
    var vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
    var fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
    var p = gl.createProgram();
    gl.attachShader(p, vs);
    gl.attachShader(p, fs);
    gl.linkProgram(p);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      var err = gl.getProgramInfoLog(p) || 'program link failed';
      gl.deleteProgram(p);
      throw new Error(err);
    }
    return p;
  }

  function resolveRadiusFromCache(desc, w, h) {
    var maxR = Math.max(0, Math.min(w, h) * 0.5);
    return [
      clamp(desc[0], 0, maxR),
      clamp(desc[1], 0, maxR),
      clamp(desc[2], 0, maxR),
      clamp(desc[3], 0, maxR)
    ];
  }

  function readTintForNode(el) {
    if (el.classList.contains('v2-detail-right')) {
      return [0.055, 0.070, 0.135, 0.40];
    }
    if (el.id === 'topbar' || el.id === 'tabbar') {
      return [0.06, 0.075, 0.145, 0.42];
    }
    return [0.055, 0.070, 0.125, 0.44];
  }

  function hasGlassAncestor(el, sel) {
    var p = el.parentElement;
    while (p) {
      if (p.matches && p.matches(sel)) return true;
      p = p.parentElement;
    }
    return false;
  }

  function clearInlineGlassStyles() {
    for (var i = 0; i < state.nodes.length; i++) {
      var el = state.nodes[i] && state.nodes[i].el;
      if (el && el.style && el.style.background === 'transparent') {
        el.style.background = '';
      }
    }
  }

  function ensureResizeObserver() {
    if (state.ro || typeof ResizeObserver === 'undefined') return state.ro;
    try {
      state.ro = new ResizeObserver(function () {
        state.needsFrame = true;
        requestImmediateDraw();
      });
    } catch (e) {
      state.ro = null;
    }
    return state.ro;
  }

  function tagAllowlistedNodes() {
    var els = document.querySelectorAll(ALLOWLIST_SELECTOR);
    for (var i = 0; i < els.length; i++) {
      if (!els[i].hasAttribute('data-glass')) {
        els[i].setAttribute('data-glass', '');
      }
    }
  }

  function rebuildNodeCache() {
    tagAllowlistedNodes();
    var rawList = Array.from(document.querySelectorAll('[data-glass]'));
    var next = [];
    var isGl = state.cfg.engine === 'webgl2';
    var ro = ensureResizeObserver();
    if (ro) {
      try { ro.disconnect(); } catch (e) {}
    }
    for (var i = 0; i < rawList.length; i++) {
      var el = rawList[i];
      if (!el || !el.isConnected) continue;
      if ((el.closest && el.closest('#liveGlassLab')) || !el.matches(ALLOWLIST_SELECTOR)) {
        try {
          el.removeAttribute('data-glass');
          if (el.style && el.style.background === 'transparent') el.style.background = '';
        } catch (e) {}
        continue;
      }
      if (hasGlassAncestor(el, ALLOWLIST_SELECTOR)) continue;
      if (isGl) {
        if (el.style.background !== 'transparent') el.style.background = 'transparent';
      } else if (el.style.background === 'transparent') {
        el.style.background = '';
      }
      var cs = getComputedStyle(el);
      next.push({
        el: el,
        radii: [
          parseFloat(cs.borderTopLeftRadius) || 18,
          parseFloat(cs.borderTopRightRadius) || 18,
          parseFloat(cs.borderBottomLeftRadius) || 18,
          parseFloat(cs.borderBottomRightRadius) || 18
        ],
        tint: readTintForNode(el),
        pos: cs.position || ''
      });
      if (ro) {
        try { ro.observe(el); } catch (e) {}
      }
    }
    state.nodes = next;
    state.nodeDirty = false;
  }

  function measureRects() {
    if (state.nodeDirty) rebuildNodeCache();
    var vw = state.res.w || window.innerWidth || 390;
    var vh = state.res.h || window.innerHeight || 844;
    var cnt = 0;
    var active = [];
    for (var i = 0; i < state.nodes.length && cnt < MAX_RECTS; i++) {
      var entry = state.nodes[i];
      var el = entry.el;
      if (!el || el.isConnected !== true) continue;
      if (el.closest && el.closest('.hidden, [hidden], [aria-hidden="true"], #liveGlassLab')) continue;
      var cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) <= 0.02) continue;
      var r = el.getBoundingClientRect();
      if (r.width < 24 || r.height < 24) continue;
      if (r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh) continue;

      var rad = resolveRadiusFromCache(entry.radii, r.width, r.height);
      var off = cnt * 4;
      state.rects[off] = r.left;
      state.rects[off + 1] = r.top;
      state.rects[off + 2] = r.width;
      state.rects[off + 3] = r.height;

      state.radii[off] = rad[0];
      state.radii[off + 1] = rad[1];
      state.radii[off + 2] = rad[2];
      state.radii[off + 3] = rad[3];

      state.tints[off] = entry.tint[0];
      state.tints[off + 1] = entry.tint[1];
      state.tints[off + 2] = entry.tint[2];
      state.tints[off + 3] = entry.tint[3];

      active.push({
        index: cnt,
        id: el.id || '',
        className: typeof el.className === 'string' ? el.className : '',
        tag: el.tagName ? el.tagName.toLowerCase() : '',
        left: r.left,
        top: r.top,
        width: r.width,
        height: r.height,
        right: r.right,
        bottom: r.bottom,
        radii: rad.slice()
      });
      cnt++;
    }
    for (var j = cnt; j < MAX_RECTS; j++) {
      var zOff = j * 4;
      state.rects[zOff] = 0; state.rects[zOff + 1] = 0; state.rects[zOff + 2] = 0; state.rects[zOff + 3] = 0;
      state.radii[zOff] = 0; state.radii[zOff + 1] = 0; state.radii[zOff + 2] = 0; state.radii[zOff + 3] = 0;
      state.tints[zOff] = 0; state.tints[zOff + 1] = 0; state.tints[zOff + 2] = 0; state.tints[zOff + 3] = 0;
    }
    state.count = cnt;
    state.activeRects = active;
  }

  function loadImageTexture(url) {
    if (!url) return;
    if (state.pendingImgUrl === url && state.imgReady) return;
    state.pendingImgUrl = url;
    var img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = function () {
      if (state.destroyed || state.pendingImgUrl !== url) return;
      state.imgEl = img;
      state.imgSize.w = img.naturalWidth || img.width || 1280;
      state.imgSize.h = img.naturalHeight || img.height || 720;
      if (state.gl) {
        var gl = state.gl;
        if (!state.imgTex) state.imgTex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, state.imgTex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        try {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
          state.imgReady = true;
          state.needsFrame = true;
          requestImmediateDraw();
        } catch (e) {
          state.imgReady = false;
        }
      } else {
        state.imgReady = true;
        state.needsFrame = true;
        requestImmediateDraw();
      }
    };
    img.onerror = function () {
      if (state.pendingImgUrl === url) state.imgReady = false;
    };
    img.src = url;
  }

  function isPlayerOpen() {
    var pv = document.getElementById('player');
    return !!(pv && !pv.classList.contains('hidden') && getComputedStyle(pv).display !== 'none');
  }

  function isAnimationSuspended() {
    return state.destroyed || state.paused || !state.cfg.shaderAnim || document.hidden || !state.winFocused || state.playerOpen;
  }

  function effectiveMaxDpr() {
    if (state.cfg.preset === 'balanced') return 0.75;
    return isTvMode() ? 1.0 : 1.25;
  }

  function resizeCanvas() {
    if (!state.canvas) return;
    var w = Math.max(1, Math.round(window.innerWidth || 390));
    var h = Math.max(1, Math.round(window.innerHeight || 844));
    var rawDpr = window.devicePixelRatio || 1;
    state.cfg.maxDpr = effectiveMaxDpr();
    var dpr = state.cfg.engine === 'webgl2'
      ? clamp(rawDpr, 0.5, state.cfg.maxDpr)
      : clamp(360 / Math.max(w, h), 0.25, 0.5);
    var pw = Math.max(120, Math.round(w * dpr));
    var ph = Math.max(120, Math.round(h * dpr));
    if (state.canvas.width !== pw || state.canvas.height !== ph || state.res.w !== w || state.res.h !== h || state.res.rawDpr !== rawDpr) {
      state.canvas.width = pw;
      state.canvas.height = ph;
      state.res.w = w;
      state.res.h = h;
      state.res.dpr = dpr;
      state.res.rawDpr = rawDpr;
      if (state.gl) state.gl.viewport(0, 0, pw, ph);
      state.nodeDirty = true;
      state.needsFrame = true;
    }
  }

  function draw2dFrame(tSec) {
    var ctx = state.ctx2d;
    var cv = state.canvas;
    if (!ctx || !cv) return;
    var w = cv.width;
    var h = cv.height;
    var useImg = (state.cfg.background && state.cfg.background !== 'vivid' && state.imgReady && state.imgEl);
    if (useImg) {
      ctx.fillStyle = '#060811';
      ctx.fillRect(0, 0, w, h);
      var iw = state.imgSize.w || w;
      var ih = state.imgSize.h || h;
      var sc = Math.max(w / iw, h / ih);
      var dw = iw * sc;
      var dh = ih * sc;
      ctx.globalAlpha = 0.74;
      ctx.drawImage(state.imgEl, (w - dw) * 0.5, (h - dh) * 0.5, dw, dh);
      ctx.globalAlpha = 1;
      ctx.fillStyle = 'rgba(6, 8, 17, 0.36)';
      ctx.fillRect(0, 0, w, h);
      state.needsFrame = false;
      return;
    }

    var t = tSec * 0.55;
    var bg = ctx.createLinearGradient(0, 0, w, h);
    bg.addColorStop(0, '#060812');
    bg.addColorStop(0.5, '#0b1026');
    bg.addColorStop(1, '#060913');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    var maxDim = Math.max(w, h);
    var blobs = [
      {
        x: w * (0.24 + 0.14 * Math.sin(t * 0.42)),
        y: h * (0.26 + 0.14 * Math.cos(t * 0.36)),
        r: maxDim * 0.62,
        c0: 'rgba(46, 58, 184, 0.60)',
        c1: 'rgba(46, 58, 184, 0.18)'
      },
      {
        x: w * (0.78 + 0.12 * Math.cos(t * 0.31 + 1.4)),
        y: h * (0.28 + 0.16 * Math.sin(t * 0.28 + 0.8)),
        r: maxDim * 0.56,
        c0: 'rgba(138, 46, 219, 0.54)',
        c1: 'rgba(138, 46, 219, 0.14)'
      },
      {
        x: w * (0.22 + 0.15 * Math.sin(t * 0.26 + 2.3)),
        y: h * (0.78 + 0.12 * Math.cos(t * 0.34 + 1.1)),
        r: maxDim * 0.58,
        c0: 'rgba(13, 158, 138, 0.50)',
        c1: 'rgba(13, 158, 138, 0.12)'
      },
      {
        x: w * (0.72 + 0.13 * Math.cos(t * 0.37 + 3.1)),
        y: h * (0.72 + 0.13 * Math.sin(t * 0.29 + 2.2)),
        r: maxDim * 0.52,
        c0: 'rgba(23, 107, 230, 0.44)',
        c1: 'rgba(23, 107, 230, 0.10)'
      },
      {
        x: w * (0.52 + 0.20 * Math.sin(t * 0.23)),
        y: h * (0.42 + 0.18 * Math.cos(t * 0.19)),
        r: maxDim * 0.36,
        c0: 'rgba(235, 168, 36, 0.26)',
        c1: 'rgba(235, 168, 36, 0.05)'
      }
    ];
    ctx.globalCompositeOperation = 'lighter';
    for (var i = 0; i < blobs.length; i++) {
      var b = blobs[i];
      var g = ctx.createRadialGradient(b.x, b.y, 0, b.x, b.y, b.r);
      g.addColorStop(0, b.c0);
      g.addColorStop(0.55, b.c1);
      g.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);
    }
    ctx.globalCompositeOperation = 'source-over';

    var vig = ctx.createRadialGradient(w * 0.5, h * 0.46, maxDim * 0.18, w * 0.5, h * 0.5, maxDim * 0.85);
    vig.addColorStop(0, 'rgba(0, 0, 0, 0)');
    vig.addColorStop(1, 'rgba(4, 6, 14, 0.42)');
    ctx.fillStyle = vig;
    ctx.fillRect(0, 0, w, h);
    state.needsFrame = false;
  }

  function drawFrame(now) {
    if (state.destroyed) return;
    var liveW = Math.max(1, Math.round(window.innerWidth || 390));
    var liveH = Math.max(1, Math.round(window.innerHeight || 844));
    var liveDpr = window.devicePixelRatio || 1;
    if (state.res.w !== liveW || state.res.h !== liveH || state.res.rawDpr !== liveDpr) {
      resizeCanvas();
    }
    var tSec = state.cfg.shaderAnim
      ? ((now - state.startTs) * 0.001) * (state.cfg.reducedMotion ? 0.25 : state.cfg.animSpeed)
      : 2.4;

    if (state.cfg.engine === 'webgl2' && state.gl && state.prog) {
      measureRects();
      var gl = state.gl;
      var u = state.uniforms;
      gl.viewport(0, 0, state.canvas.width, state.canvas.height);
      gl.useProgram(state.prog);
      gl.bindVertexArray(state.vao);

      var useImg = (state.cfg.background && state.cfg.background !== 'vivid' && state.imgReady) ? 1 : 0;
      gl.uniform2f(u.uRes, state.res.w, state.res.h);
      gl.uniform2f(u.uCanvasSize, state.canvas.width, state.canvas.height);
      gl.uniform1f(u.uTime, tSec);
      gl.uniform2f(u.uMouse, state.mouse.x, state.mouse.y);
      gl.uniform1i(u.uMode, useImg);
      gl.uniform1i(u.uCount, state.count);
      gl.uniform4fv(u.uRects, state.rects);
      gl.uniform4fv(u.uRadii, state.radii);
      gl.uniform4fv(u.uTints, state.tints);

      if (useImg && state.imgTex) {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, state.imgTex);
        gl.uniform1i(u.uImage, 0);
        gl.uniform2f(u.uImageSize, state.imgSize.w, state.imgSize.h);
      } else {
        gl.uniform2f(u.uImageSize, 1.0, 1.0);
      }

      gl.uniform1f(u.uBend, state.cfg.bend);
      gl.uniform1f(u.uRim, state.cfg.rim);
      gl.uniform1f(u.uRainbow, state.cfg.rainbow);
      gl.uniform1f(u.uZoom, state.cfg.zoom);
      gl.uniform1f(u.uShine, state.cfg.shine);

      gl.drawArrays(gl.TRIANGLES, 0, 3);
      state.needsFrame = false;
      return;
    }

    if (state.cfg.engine === 'canvas2d' && state.ctx2d) {
      if (state.needsFrame || !state.last2dTs || (now - state.last2dTs) >= 32) {
        state.last2dTs = now;
        draw2dFrame(tSec);
      }
    }
  }

  function tick(now) {
    state.rafId = 0;
    if (state.destroyed) return;
    drawFrame(now);
    if (!isAnimationSuspended()) {
      state.rafId = requestAnimationFrame(tick);
    }
  }

  function scheduleRender(forceOnce) {
    if (forceOnce) state.needsFrame = true;
    if (state.destroyed) return;
    if (!state.rafId) {
      state.rafId = requestAnimationFrame(tick);
    }
  }

  function requestImmediateDraw() {
    state.needsFrame = true;
    if (!state.rafId && !state.destroyed) {
      state.rafId = requestAnimationFrame(tick);
    }
  }

  function pauseLoop() {
    if (state.rafId) {
      cancelAnimationFrame(state.rafId);
      state.rafId = 0;
    }
  }

  function applyRootAttrs() {
    var root = document.documentElement;
    if (!root) return;
    root.removeAttribute('data-theme');
    if (document.body) document.body.removeAttribute('data-theme');
    root.setAttribute('data-glass-engine', state.cfg.engine);
    root.setAttribute('data-glass-preset', state.cfg.preset);
    root.setAttribute('data-live-bg', (state.cfg.background && state.cfg.background !== 'vivid') ? 'image' : 'vivid');
    if (state.cfg.engine !== 'webgl2') root.setAttribute('data-glass-fallback', 'css');
    else root.removeAttribute('data-glass-fallback');
    if (state.canvas) {
      state.canvas.style.opacity = (state.cfg.engine === 'webgl2' || state.cfg.engine === 'canvas2d') ? '1' : '0';
    }
  }

  function setupWebGL(canvas) {
    var gl = null;
    try {
      gl = canvas.getContext('webgl2', {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        powerPreference: 'high-performance'
      });
    } catch (e) {
      gl = null;
    }
    if (!gl) return false;
    try {
      var prog = createProgram(gl);
      var vao = gl.createVertexArray();
      gl.useProgram(prog);
      state.gl = gl;
      state.prog = prog;
      state.vao = vao;
      state.uniforms = {
        uRes: gl.getUniformLocation(prog, 'uRes'),
        uCanvasSize: gl.getUniformLocation(prog, 'uCanvasSize'),
        uTime: gl.getUniformLocation(prog, 'uTime'),
        uMouse: gl.getUniformLocation(prog, 'uMouse'),
        uMode: gl.getUniformLocation(prog, 'uMode'),
        uCount: gl.getUniformLocation(prog, 'uCount'),
        uRects: gl.getUniformLocation(prog, 'uRects[0]'),
        uRadii: gl.getUniformLocation(prog, 'uRadii[0]'),
        uTints: gl.getUniformLocation(prog, 'uTints[0]'),
        uImage: gl.getUniformLocation(prog, 'uImage'),
        uImageSize: gl.getUniformLocation(prog, 'uImageSize'),
        uBend: gl.getUniformLocation(prog, 'uBend'),
        uRim: gl.getUniformLocation(prog, 'uRim'),
        uRainbow: gl.getUniformLocation(prog, 'uRainbow'),
        uZoom: gl.getUniformLocation(prog, 'uZoom'),
        uShine: gl.getUniformLocation(prog, 'uShine')
      };
      return true;
    } catch (e) {
      return false;
    }
  }

  function setupCanvas2dFallback(oldCanvas) {
    try {
      var cv = oldCanvas;
      if (state.gl) {
        var fresh = document.createElement('canvas');
        fresh.id = oldCanvas.id;
        fresh.className = oldCanvas.className;
        fresh.setAttribute('aria-hidden', 'true');
        fresh.style.cssText = oldCanvas.style.cssText;
        if (oldCanvas.parentNode) oldCanvas.parentNode.replaceChild(fresh, oldCanvas);
        cv = fresh;
        state.canvas = cv;
        state.gl = null;
        state.prog = null;
        state.vao = null;
      }
      var ctx = cv.getContext('2d', { alpha: false });
      if (!ctx) return false;
      state.ctx2d = ctx;
      return true;
    } catch (e) {
      return false;
    }
  }

  function onPointerMove(e) {
    var w = state.res.w || 390;
    var h = state.res.h || 844;
    state.mouse.x = clamp(e.clientX / w, 0, 1);
    state.mouse.y = clamp(e.clientY / h, 0, 1);
  }

  function onScrollOrLayout() {
    if (state.cfg.engine === 'webgl2') {
      drawFrame(performance.now());
    }
  }

  function onTransitionEnd(e) {
    if (e && e.target && e.target.closest && e.target.closest('#liveGlassLab')) return;
    state.nodeDirty = true;
    requestImmediateDraw();
  }

  function onResize() {
    clearTimeout(state.resizeTimer);
    state.resizeTimer = setTimeout(function () {
      resizeCanvas();
      state.nodeDirty = true;
      requestImmediateDraw();
    }, 30);
  }

  function onVisibilityChange() {
    if (document.hidden) pauseLoop();
    else scheduleRender(true);
  }

  function onWindowBlur() {
    state.winFocused = false;
    pauseLoop();
  }

  function onWindowFocus() {
    state.winFocused = true;
    scheduleRender(true);
  }

  function bindScrollHosts() {
    var ids = ['view', 'detail'];
    for (var i = 0; i < ids.length; i++) {
      var el = document.getElementById(ids[i]);
      if (el && state.scrollHosts.indexOf(el) < 0) {
        el.addEventListener('scroll', onScrollOrLayout, { passive: true });
        state.scrollHosts.push(el);
      }
    }
  }

  function wireObservers() {
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('scroll', onScrollOrLayout, { passive: true, capture: true });
    window.addEventListener('transitionend', onTransitionEnd, { passive: true, capture: true });
    window.addEventListener('resize', onResize, { passive: true });
    window.addEventListener('load', refresh, { once: true });
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('focus', onWindowFocus);
    bindScrollHosts();

    try {
      state.mo = new MutationObserver(function (muts) {
        var playerChanged = false;
        var treeChanged = false;
        for (var i = 0; i < muts.length; i++) {
          var m = muts[i];
          if (m.target === state.canvas) continue;
          if (m.target && m.target.closest && m.target.closest('#liveGlassLab')) continue;
          if (m.target && m.target.id === 'player') playerChanged = true;
          if (m.type === 'childList') {
            treeChanged = true;
          } else if (m.type === 'attributes') {
            if (m.attributeName === 'style' && m.target && m.target.hasAttribute && m.target.hasAttribute('data-glass') && m.target.style && m.target.style.background === 'transparent') {
              continue;
            }
            if (m.attributeName === 'data-glass' || m.attributeName === 'class' || m.attributeName === 'hidden' || m.attributeName === 'aria-hidden' || m.attributeName === 'style') {
              treeChanged = true;
            }
          }
        }
        if (playerChanged) {
          state.playerOpen = isPlayerOpen();
          if (state.playerOpen) pauseLoop();
          else scheduleRender(true);
        }
        if (treeChanged) {
          state.nodeDirty = true;
          requestImmediateDraw();
        }
      });
      state.mo.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-glass', 'class', 'hidden', 'aria-hidden', 'style']
      });
    } catch (e) {}
  }

  function init(options) {
    if (state.inited && !state.destroyed) {
      if (options) set(options, { silentPersist: true });
      return getConfig();
    }
    options = options || {};
    var saved = readPersisted();
    state.cfg.bend = clamp(options.bend != null ? options.bend : (saved.bend != null ? saved.bend : DEFAULTS.bend), 0, 4);
    state.cfg.rim = clamp(options.rim != null ? options.rim : (saved.rim != null ? saved.rim : DEFAULTS.rim), 4, 100);
    state.cfg.rainbow = clamp(options.rainbow != null ? options.rainbow : (saved.rainbow != null ? saved.rainbow : DEFAULTS.rainbow), 0, 0.8);
    state.cfg.zoom = clamp(options.zoom != null ? options.zoom : (saved.zoom != null ? saved.zoom : DEFAULTS.zoom), 1, 1.4);
    state.cfg.shine = clamp(options.shine != null ? options.shine : (saved.shine != null ? saved.shine : DEFAULTS.shine), 0, 1.8);
    state.cfg.preset = options.preset === 'balanced' ? 'balanced' : readPreset();
    state.cfg.shaderAnim = options.shaderAnim !== undefined ? !!options.shaderAnim : readShaderAnim();
    if (options.background) {
      state.cfg.background = options.background;
      state.cfg.baseBackground = options.background;
    }
    try {
      state.cfg.reducedMotion = !!options.reducedMotion || !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch (e) {}

    var canvas = document.getElementById('liquidGlassCanvas');
    if (!canvas) {
      canvas = document.createElement('canvas');
      canvas.id = 'liquidGlassCanvas';
      canvas.setAttribute('aria-hidden', 'true');
      document.body.insertBefore(canvas, document.body.firstChild);
    }
    canvas.className = 'liquid-glass-canvas';
    canvas.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;pointer-events:none;z-index:0;display:block;';
    state.canvas = canvas;
    state.winFocused = true;
    state.playerOpen = isPlayerOpen();

    var hasGl = setupWebGL(canvas);
    state.inited = true;
    state.destroyed = false;

    if (hasGl) {
      state.cfg.engine = 'webgl2';
    } else if (setupCanvas2dFallback(canvas)) {
      state.cfg.engine = 'canvas2d';
      clearInlineGlassStyles();
    } else {
      state.cfg.engine = 'css';
      clearInlineGlassStyles();
    }

    state.cfg.maxDpr = effectiveMaxDpr();
    state.cfg.animSpeed = isTvMode() ? 0.85 : 1.0;
    applyRootAttrs();
    resizeCanvas();
    wireObservers();
    if (state.cfg.background && state.cfg.background !== 'vivid') {
      loadImageTexture(state.cfg.background);
    }
    state.nodeDirty = true;
    drawFrame(performance.now());
    if (!isAnimationSuspended()) scheduleRender(true);
    return getConfig();
  }

  function set(opts, flags) {
    if (!opts || typeof opts !== 'object') return getConfig();
    flags = flags || {};
    if (opts.bend != null) state.cfg.bend = clamp(opts.bend, 0, 4);
    if (opts.rim != null) state.cfg.rim = clamp(opts.rim, 4, 100);
    if (opts.rainbow != null) state.cfg.rainbow = clamp(opts.rainbow, 0, 0.8);
    if (opts.zoom != null) state.cfg.zoom = clamp(opts.zoom, 1, 1.4);
    if (opts.shine != null) state.cfg.shine = clamp(opts.shine, 0, 1.8);
    if (opts.preset === 'balanced' || opts.preset === 'full') {
      state.cfg.preset = opts.preset;
      resizeCanvas();
    }
    if (opts.shaderAnim !== undefined) {
      state.cfg.shaderAnim = !!opts.shaderAnim;
    }

    if (opts.background !== undefined) {
      var bg = opts.background || 'vivid';
      state.cfg.background = bg;
      if (!flags.transient) state.cfg.baseBackground = bg;
      if (bg === 'vivid') {
        state.imgReady = false;
        state.pendingImgUrl = '';
      } else {
        loadImageTexture(bg);
      }
    }
    applyRootAttrs();
    if (!flags.silentPersist) writePersisted();
    state.needsFrame = true;
    drawFrame(performance.now());
    if (isAnimationSuspended()) pauseLoop();
    else scheduleRender(true);
    return getConfig();
  }

  function restoreBaseBackground() {
    var baseBg = state.cfg.baseBackground || 'vivid';
    if (state.cfg.background === baseBg) return getConfig();
    state.cfg.background = baseBg;
    if (state.cfg.background === 'vivid') {
      state.imgReady = false;
      state.pendingImgUrl = '';
    } else {
      loadImageTexture(state.cfg.background);
    }
    applyRootAttrs();
    state.needsFrame = true;
    drawFrame(performance.now());
    if (!isAnimationSuspended()) scheduleRender(true);
    return getConfig();
  }

  function create(target, options) {
    var el = typeof target === 'string' ? document.querySelector(target) : target;
    if (!el || !el.matches(ALLOWLIST_SELECTOR)) return null;
    if (!el.hasAttribute('data-glass')) el.setAttribute('data-glass', '');
    if (options && typeof options === 'object') set(options, { silentPersist: true });
    refresh();
    return el;
  }

  function setTransientBackground(url) {
    return set({ background: url || 'vivid' }, { transient: true, silentPersist: true });
  }

  function refresh() {
    bindScrollHosts();
    resizeCanvas();
    state.nodeDirty = true;
    state.needsFrame = true;
    if (state.cfg.engine === 'webgl2') measureRects();
    drawFrame(performance.now());
    if (!isAnimationSuspended()) scheduleRender(true);
  }

  function debugRects() {
    resizeCanvas();
    state.nodeDirty = true;
    measureRects();
    return state.activeRects.map(function (r) {
      return {
        index: r.index, id: r.id, className: r.className, tag: r.tag,
        left: r.left, top: r.top, width: r.width, height: r.height,
        right: r.right, bottom: r.bottom, radii: r.radii.slice()
      };
    });
  }

  function setPaused(paused) {
    state.paused = !!paused;
    if (state.paused) pauseLoop();
    else scheduleRender(true);
  }

  function getConfig() {
    return {
      bend: state.cfg.bend,
      rim: state.cfg.rim,
      rainbow: state.cfg.rainbow,
      zoom: state.cfg.zoom,
      shine: state.cfg.shine,
      engine: state.cfg.engine,
      preset: state.cfg.preset,
      shaderAnim: state.cfg.shaderAnim,
      maxDpr: state.cfg.maxDpr,
      background: state.cfg.background,
      activeCount: state.count,
      paused: isAnimationSuspended()
    };
  }

  function reset() {
    return set({
      bend: DEFAULTS.bend,
      rim: DEFAULTS.rim,
      rainbow: DEFAULTS.rainbow,
      zoom: DEFAULTS.zoom,
      shine: DEFAULTS.shine,
      preset: 'full',
      shaderAnim: true,
      background: 'vivid'
    });
  }

  function destroy() {
    state.destroyed = true;
    pauseLoop();
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('scroll', onScrollOrLayout, { passive: true, capture: true });
    window.removeEventListener('transitionend', onTransitionEnd, { passive: true, capture: true });
    window.removeEventListener('resize', onResize);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('blur', onWindowBlur);
    window.removeEventListener('focus', onWindowFocus);
    for (var i = 0; i < state.scrollHosts.length; i++) {
      try { state.scrollHosts[i].removeEventListener('scroll', onScrollOrLayout); } catch (e) {}
    }
    state.scrollHosts = [];
    if (state.ro) { try { state.ro.disconnect(); } catch (e) {} state.ro = null; }
    if (state.mo) { try { state.mo.disconnect(); } catch (e) {} state.mo = null; }
  }

  var api = {
    get supported() { return !!state.gl || !!state.ctx2d; },
    get webgl2() { return !!state.gl; },
    init: init,
    set: set,
    create: create,
    refresh: refresh,
    debugRects: debugRects,
    setPaused: setPaused,
    getConfig: getConfig,
    reset: reset,
    destroy: destroy,
    restoreBaseBackground: restoreBaseBackground,
    setTransientBackground: setTransientBackground
  };

  window.LiquidGlass = api;
  window.SBLiquidGlass = api;
})();
