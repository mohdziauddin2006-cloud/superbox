/* tv-mode.js - 10-foot D-pad navigation for Android TV.
   ---------------------------------------------------------------------------
   MainActivity forwards every remote key into window.SBTVKey(); when a WebView
   still delivers native arrow keys, the document listener below feeds the same
   engine. Focus is always scoped to the topmost open surface (age gate,
   downloads, drawer, sheet, detail, search, home), so a remote can never tab
   into a hidden screen.

   The player keeps its own PLAYit key map (seek / boost / play-pause); in that
   state the engine synthesises the same keyboard events so both paths share
   one implementation. */
(function () {
  "use strict";

  var root = document.documentElement;
  var enabled = false;
  try { enabled = !!(window.SBAndroid && window.SBAndroid.isTv && window.SBAndroid.isTv()); } catch (e) {}
  if (!enabled) return;

  root.classList.add("tv-mode");
  if (document.body) document.body.classList.add("tv-mode");

  var SEL = 'button:not([disabled]),a[href],input:not([type="hidden"]):not([disabled]),' +
    'select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
  var player = document.getElementById("player");
  var sheet = document.getElementById("sheet");
  var dlDelModal = document.getElementById("dlDelModal");
  var drawer = document.getElementById("navDrawer");
  var vaultPassModal = document.getElementById("vaultPassModal");
  var ageGate = document.getElementById("ageGateModal");
  var detail = document.getElementById("detail");
  var searchPage = document.getElementById("searchPage");
  var view = document.getElementById("view");
  var boot = document.getElementById("boot");

  function state() {
    try { return (window.SBApp && window.SBApp.state) || {}; } catch (e) { return {}; }
  }

  function shown(el) {
    if (!el) return false;
    try {
      if (el.classList && el.classList.contains("hidden")) return false;
      if (el.getAttribute && el.getAttribute("aria-hidden") === "true") return false;
      var r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return false;
      var cs = window.getComputedStyle(el);
      return cs.display !== "none" && cs.visibility !== "hidden" && Number(cs.opacity) !== 0;
    } catch (e) {
      return false;
    }
  }

  function scope() {
    var bv = document.querySelector(".rd-book-viewer");
    if (shown(bv)) return bv;
    var pss = document.getElementById("pSourceSheet");
    if (shown(pss)) return pss;
    var picker = document.getElementById("dlPickerBackdrop");
    if (shown(picker)) return picker;
    if (shown(vaultPassModal)) return vaultPassModal;
    if (shown(ageGate)) return ageGate;
    if (shown(dlDelModal)) return dlDelModal;
    if (shown(drawer)) return drawer;
    if (shown(sheet)) return sheet;
    var S = state();
    if (S.playerOpen) return null;          /* player owns the D-pad */
    if (shown(detail)) return detail;
    if (shown(searchPage)) return searchPage;
    return document.getElementById("app") || view || document.body;
  }

  function focusables(el) {
    if (!el) return [];
    var out = [];
    var list = el.querySelectorAll(SEL);
    for (var i = 0; i < list.length; i++) {
      var node = list[i];
      if (node.closest && node.closest(".hidden")) continue;
      if (!shown(node)) continue;
      out.push(node);
    }
    return out;
  }

  function focusEl(el) {
    if (!el) return;
    try { el.focus({ preventScroll: true }); } catch (e) {
      try { el.focus(); } catch (e2) {}
    }
    try { el.scrollIntoView({ block: "nearest", inline: "center", behavior: "auto" }); } catch (e) {}
  }

  function first() {
    var list = focusables(scope());
    if (list.length) focusEl(list[0]);
  }

  function overlap(a1, a2, b1, b2, min) {
    var span = Math.min(a2, b2) - Math.max(a1, b1);
    var base = Math.min(a2 - a1, b2 - b1) || 1;
    return span > 0 && span / base >= (min || 0.18);
  }

  function move(dir) {
    var area = scope();
    if (!area) return;
    var list = focusables(area);
    if (!list.length) return;
    var cur = document.activeElement;
    if (!cur || cur === document.body || !area.contains(cur) || !shown(cur)) {
      focusEl(list[0]);
      return;
    }
    var cr = cur.getBoundingClientRect();
    var cx = cr.left + cr.width / 2;
    var cy = cr.top + cr.height / 2;
    var horizontal = dir === "left" || dir === "right";
    var best = null;
    var bestScore = Infinity;
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      if (el === cur || el.contains(cur) || cur.contains(el)) continue;
      var r = el.getBoundingClientRect();
      var ex = r.left + r.width / 2;
      var ey = r.top + r.height / 2;
      var dx = ex - cx;
      var dy = ey - cy;
      var ok = dir === "left" ? dx < -4
        : dir === "right" ? dx > 4
          : dir === "up" ? dy < -4
            : dy > 4;
      if (!ok) continue;
      /* Left/right must stay in the same visual row; otherwise the focus
         jumps into an unrelated section instead of scrolling the rail. */
      if (horizontal && !overlap(cr.top, cr.bottom, r.top, r.bottom, 0.25)) continue;
      var primary = Math.abs(horizontal ? dx : dy);
      var cross = Math.abs(horizontal ? dy : dx);
      var aligned = horizontal
        ? overlap(cr.top, cr.bottom, r.top, r.bottom, 0.5)
        : overlap(cr.left, cr.right, r.left, r.right, 0.5);
      var score = primary + cross * (aligned ? 0.7 : 2.4);
      if (score < bestScore) {
        bestScore = score;
        best = el;
      }
    }
    if (best) focusEl(best);
  }

  function synth(key) {
    try {
      document.dispatchEvent(new KeyboardEvent("keydown", {
        key: key,
        code: key,
        bubbles: true,
        cancelable: true
      }));
    } catch (e) {}
  }

  function clickId(id) {
    var el = document.getElementById(id);
    if (!el) return false;
    try { el.click(); } catch (e) { return false; }
    return true;
  }

  function inTextField(el) {
    var tag = (el && el.tagName) || "";
    return /^(INPUT|TEXTAREA|SELECT)$/.test(tag);
  }

  /* Called by MainActivity.dispatchKeyEvent() for every remote button. */
  window.SBTVKey = function (name) {
    var S = state();
    var playing = !!S.playerOpen;

    if (name === "menu") {
      if (playing) clickId("pMore"); else clickId("drawerBtn");
      return;
    }
    if (name === "playpause") {
      if (playing) clickId("pPlay");
      else if (document.activeElement && document.activeElement !== document.body) {
        try { document.activeElement.click(); } catch (e) {}
      }
      return;
    }
    if (name === "next") {
      if (playing) window.SBTVMedia.next();
      return;
    }
    if (name === "prev") {
      if (playing) clickId("pEps");
      return;
    }
    if (name === "forward" || name === "rewind") {
      if (playing) synth(name === "forward" ? "ArrowRight" : "ArrowLeft");
      return;
    }
    if (name === "channelup" || name === "channeldown") {
      if (!playing) {
        try { window.scrollBy({ top: name === "channelup" ? -640 : 640, behavior: "smooth" }); } catch (e) {}
      }
      return;
    }

    if (playing) {
      if (name === "left" || name === "right" || name === "up" || name === "down") {
        synth("Arrow" + name.charAt(0).toUpperCase() + name.slice(1));
      } else if (name === "enter") {
        synth("Enter");
      }
      return;
    }

    if (name === "left" || name === "right" || name === "up" || name === "down") {
      move(name);
      return;
    }
    if (name === "enter") {
      var active = document.activeElement;
      if (!active || active === document.body) { first(); return; }
      if (inTextField(active)) {
        if (active.id === "vaultPassInput") {
          var vSub = document.getElementById("vaultPassSubmit");
          if (vSub) { try { vSub.click(); } catch (e) {} return; }
        }
        if (active.form) {
          try {
            if (active.form.requestSubmit) active.form.requestSubmit();
            else active.form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
            return;
          } catch (e) {}
        }
        try { active.blur(); } catch (e) {}
        return;
      }
      try { active.click(); } catch (e) {}
    }
  };

  /* Hybrid Air-Mouse + D-Pad support: avoid stealing pointer focus back while moving an Air-Mouse. */
  var lastInputMode = "dpad";
  document.addEventListener("pointermove", function (e) {
    if (e.pointerType === "mouse") lastInputMode = "mouse";
  }, { passive: true });

  /* Media keys that some remotes deliver only to the Activity. */
  window.SBTVMedia = {
    next: function () {
      var S = state();
      if (!S.playerOpen) return false;
      clickId("pMore");
      setTimeout(function () {
        var row = document.querySelector('#sheetContent [data-act="next"]');
        if (row) row.click();
      }, 160);
      return true;
    },
    playpause: function () { clickId("pPlay"); },
    menu: function () { clickId("pMore"); }
  };

  /* Native arrow keys still arrive when the WebView keeps focus (emulators,
     keyboards, some OEM remotes). Feed them to the same engine. */
  document.addEventListener("keydown", function (e) {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    lastInputMode = "dpad";
    var map = {
      ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right",
      Enter: "enter", " ": "playpause", MediaPlayPause: "playpause"
    };
    var name = map[e.key];
    if (!name) return;
    var S = state();
    if (S.playerOpen && !S.sheetOpen && !shown(document.getElementById("dlPickerBackdrop"))) return;      /* app.js player handler */
    if (e.key === "Enter" && inTextField(document.activeElement)) return;
    if (e.key === " " && (document.activeElement && (document.activeElement.tagName === "BUTTON" || inTextField(document.activeElement)))) return;
    e.preventDefault();
    window.SBTVKey(name);
  }, false);

  /* Keep focus on the topmost surface as screens open and close. */
  var focusTimer = 0;
  function ensureFocus(force) {
    if (!force && lastInputMode === "mouse") return;
    clearTimeout(focusTimer);
    focusTimer = setTimeout(function () {
      var area = scope();
      if (!area) return;
      var list = focusables(area);
      if (!list.length) return;
      var active = document.activeElement;
      if (force || !active || active === document.body || !area.contains(active) || !shown(active)) {
        focusEl(list[0]);
      }
    }, 70);
  }

  function watchSurface(el) {
    if (!el || !window.MutationObserver) return;
    try {
      new MutationObserver(function () { ensureFocus(true); })
        .observe(el, { attributes: true, attributeFilter: ["class", "aria-hidden"] });
    } catch (e) {}
  }
  [vaultPassModal, ageGate, dlDelModal, drawer, sheet].forEach(watchSurface);

  if (view && window.MutationObserver) {
    try {
      new MutationObserver(function () { ensureFocus(false); })
        .observe(view, { childList: true, subtree: true });
    } catch (e) {}
  }

  /* Wait for the boot splash to clear, then land on the first real control. */
  var bootTries = 0;
  (function waitBoot() {
    if (!boot || !shown(boot)) { setTimeout(function () { ensureFocus(true); }, 380); return; }
    if (++bootTries < 50) setTimeout(waitBoot, 200);
  })();
})();
