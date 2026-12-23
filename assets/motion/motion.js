/* MattrixToppers waitlist — motion module MT-WL-01 ("How far up?")
   Vanilla JS, no framework. One cancellable rAF timeline on a monotonic
   clock; pose is a pure function of elapsed time, so pause / resize /
   replay all recompute from t. See README.md for the DOM contract. */
(function (global) {
  'use strict';

  var VERSION = '1.0.0';
  var DURATION = 11.0;               // seconds, first eligible visit
  var CONTACT = 1.625;               // feet contact (sound tap)
  var SEEN_KEY = 'mt:intro-seen:v1';
  var SCRIPT_SRC = (typeof document !== 'undefined' && document.currentScript)
    ? document.currentScript.src : '';

  /* ---------- pure timeline maths (also exported for node tests) ---------- */

  var STATES = [
    [0.00, 'intro'], [1.15, 'jump'], [1.85, 'reply'], [3.45, 'look'],
    [4.80, 'chase'], [7.35, 'catch'], [8.80, 'reveal'], [11.00, 'settled']
  ];
  function stateAt(t) {
    var s = 'intro';
    for (var i = 0; i < STATES.length; i++) if (t >= STATES[i][0]) s = STATES[i][1];
    return s;
  }

  // Brief §3 speed readout keyframes. Smooth acceleration, sharper brake.
  var SPEED_KEYS = [
    [4.80, 0.0], [5.18, 0.5], [5.52, 1.0], [5.85, 2.5],
    [6.20, 5.0], [6.50, 5.0], [6.90, 1.5], [7.35, 0.0]
  ];
  function speedAt(t) {
    if (t <= SPEED_KEYS[0][0] || t >= SPEED_KEYS[SPEED_KEYS.length - 1][0]) return 0;
    for (var i = 1; i < SPEED_KEYS.length; i++) {
      if (t <= SPEED_KEYS[i][0]) {
        var t0 = SPEED_KEYS[i - 1][0], v0 = SPEED_KEYS[i - 1][1];
        var t1 = SPEED_KEYS[i][0], v1 = SPEED_KEYS[i][1];
        var u = (t - t0) / (t1 - t0);
        // braking segments (v falling) ease out hard; accelerating ease in-out
        var e = v1 < v0 ? 1 - Math.pow(1 - u, 3) : u * u * (3 - 2 * u);
        return v0 + (v1 - v0) * e;
      }
    }
    return 0;
  }

  // Travel distance derived from the speed curve (trapezoid, 1 ms steps),
  // normalised 0..1 over the chase so it can be fitted to the measured rail.
  var DIST = (function () {
    var step = 0.001, table = [], acc = 0, prev = speedAt(4.80);
    for (var t = 4.80; t <= 7.3501; t += step) {
      var v = speedAt(Math.min(t, 7.35));
      acc += (prev + v) / 2 * step; prev = v;
      table.push(acc);
    }
    var total = acc || 1;
    return table.map(function (d) { return d / total; });
  })();
  function distanceAt(t) {
    if (t <= 4.80) return 0;
    if (t >= 7.35) return 1;
    var idx = (t - 4.80) / 0.001, lo = Math.floor(idx);
    var a = DIST[lo], b = DIST[Math.min(lo + 1, DIST.length - 1)];
    return a + (b - a) * (idx - lo);
  }

  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
  function lerp(a, b, u) { return a + (b - a) * u; }
  function seg(t, a, b) { return clamp((t - a) / (b - a), 0, 1); }       // 0..1 across [a,b]
  function easeOut(u) { return 1 - Math.pow(1 - u, 3); }
  function easeInOut(u) { return u * u * (3 - 2 * u); }
  function bell(t, a, b) { var u = seg(t, a, b); return Math.sin(Math.PI * u); } // 0→1→0

  var api = { VERSION: VERSION, DURATION: DURATION, stateAt: stateAt,
              speedAt: speedAt, distanceAt: distanceAt, init: init };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.MTMotion = api;
  if (typeof document === 'undefined') return;

  /* ------------------------------ instance ------------------------------ */

  function init(root, opts) {
    opts = opts || {};
    if (!root) root = document.querySelector('#mt-stage');
    if (!root) return null;
    if (root.__mtMotion) return root.__mtMotion;

    var assetBase = opts.assetBase ||
      (SCRIPT_SRC ? SCRIPT_SRC.replace(/[^/]*$/, '') + 'assets/' : 'motion/assets/');
    var soundSrc = opts.soundSrc || assetBase + 'MT-Paper-Landing.mp3';

    var $ = function (sel) { return root.querySelector(sel); };
    var els = {
      mascot: $('.mt-mascot'), dot: $('.mt-dot'), rail: $('.mt-rail'),
      floor: $('.mt-floor'), q: $('.mt-line--q'), reply: $('.mt-line--reply'),
      howfar: $('.mt-line--howfar'), found: $('.mt-line--found'),
      head1: $('.mt-headline-1'), head2: $('.mt-headline-2'),
      speed: $('.mt-speed'), speedVal: $('.mt-speed-value'),
      ret: $('.mt-return'), retPath: $('.mt-return-path'),
      trail: $('.mt-nib-trail-path'),
      scraps: {
        notes: $('[data-scrap="notes"]'), batch: $('[data-scrap="batch"]'),
        internship: $('[data-scrap="internship"]')
      },
      btnSound: $('.mt-btn--sound'), btnPause: $('.mt-btn--pause'),
      btnSkip: $('.mt-btn--skip'), btnReplay: $('.mt-btn--replay')
    };
    if (!els.mascot) { // decorative mount is the one node we can create safely
      els.mascot = document.createElement('div');
      els.mascot.className = 'mt-mascot'; els.mascot.setAttribute('aria-hidden', 'true');
      root.appendChild(els.mascot);
    }

    var reduced = global.matchMedia('(prefers-reduced-motion: reduce)');
    var saveData = !!(navigator.connection && navigator.connection.saveData);
    var seen = false;
    try { seen = global.localStorage.getItem(SEEN_KEY) === '1'; } catch (e) { seen = true; }
    var hashJoin = global.location.hash === '#join';
    // Missed the startup window (slow bundle): stay settled, never cover a live form.
    var lateStart = !opts.force &&
      typeof performance !== 'undefined' && performance.now() > (opts.startupWindowMs || 5000);

    var S = {
      mode: 'idle',            // idle | playing | paused | settled
      t: 0, stamp: 0, raf: 0, state: '', expression: '',
      soundOn: false, mainCueDone: false, nibCueDone: false,
      autoPaused: false, hiddenAt: 0, scrollY0: 0, destroyed: false,
      W: 0, H: 0, size: 240, compact: false, retLen: 0
    };
    var audio = null, nibAudio = null;
    var svgCache = {}, svgFailed = false;

    /* ----- mascot art: inline SVG (tail pivot animatable), img fallback ----- */
    function loadSvg(name) {
      if (svgCache[name]) return Promise.resolve(svgCache[name]);
      return fetch(assetBase + name).then(function (r) {
        if (!r.ok) throw new Error(r.status);
        return r.text();
      }).then(function (txt) { svgCache[name] = txt; return txt; });
    }
    function setExpression(name) {
      if (S.expression === name) return;
      // site may server-inline mascot-dark.svg in the mount for instant curls
      if (name === 'dark' && !S.expression && els.mascot.querySelector('svg')) {
        S.expression = name; return;
      }
      S.expression = name;
      if (svgFailed) return;
      loadSvg('mascot-' + name + '.svg').then(function (txt) {
        if (S.expression !== name || S.destroyed) return;
        els.mascot.innerHTML = txt;
        var svg = els.mascot.querySelector('svg');
        if (svg) { svg.setAttribute('aria-hidden', 'true'); svg.removeAttribute('width'); svg.removeAttribute('height'); }
      }).catch(function () {
        if (els.mascot.querySelector('svg')) return;   // keep last good art
        svgFailed = true;
        els.mascot.innerHTML = '<img alt="" src="' + assetBase + 'mascot-dark-640.webp' +
          '" onerror="this.onerror=null;this.src=\'' + assetBase + 'mascot-dark-480.png\'">';
      });
    }
    function tailEl() { return els.mascot.querySelector('#Tail'); }

    /* ------------------------------- layout ------------------------------- */
    function measure() {
      var r = root.getBoundingClientRect();
      S.W = r.width; S.H = r.height;
      S.compact = S.W < 560;
      S.size = clamp(Math.min(S.W * 0.36, S.H * 0.54), 140, 340);
      if (els.retPath && els.retPath.getTotalLength) {
        try { S.retLen = els.retPath.getTotalLength(); } catch (e) { S.retLen = 0; }
      }
    }
    function geom() {
      return {
        railY: Math.max(56, S.H * 0.15),
        floorY: S.H * 0.88,
        homeX: S.W * (S.compact ? 0.38 : 0.30),
        catchX: S.W * (S.compact ? 0.58 : 0.62)
      };
    }

    /* ------------------------------- render ------------------------------- */
    // Nib tip in mascot-box fractions (viewBox -28 -42 1320; tip ≈ (236,651)
    // in source units, tail pivot (500,956) — rig Pivots.json).
    var NIB = { x: 0.200, y: 0.525 }, TAIL_PIVOT = { x: 0.400, y: 0.756 }, FEET = 0.915;

    function show(el, opacity, dy) {
      if (!el) return;
      el.style.opacity = opacity.toFixed(3);
      el.style.visibility = opacity <= 0.001 ? 'hidden' : 'visible';
      if (dy !== undefined) el.style.transform = 'translateY(' + dy.toFixed(1) + 'px)';
    }

    function render(t) {
      var g = geom(), W = S.W, H = S.H, size = S.size;
      var st = stateAt(t);
      if (st !== S.state) {
        S.state = st;
        root.setAttribute('data-mt-state', st);
        root.dispatchEvent(new CustomEvent('mt:introstate', { detail: { state: st, t: t } }));
      }

      /* dialogue + headline (opacity is a pure function of t) */
      show(els.q,      1 - seg(t, 3.30, 3.60), -8 * seg(t, 3.30, 3.60));
      show(els.reply,  seg(t, 1.95, 2.20) * (1 - seg(t, 3.45, 3.70)), 10 * (1 - seg(t, 1.95, 2.20)));
      show(els.howfar, seg(t, 3.55, 3.80) * (1 - seg(t, 4.80, 5.05)), 10 * (1 - seg(t, 3.55, 3.80)));
      show(els.found,  seg(t, 7.45, 7.70) * (1 - seg(t, 8.80, 9.05)), 10 * (1 - seg(t, 7.45, 7.70)));
      show(els.head1,  seg(t, 8.90, 9.30), 14 * (1 - seg(t, 8.90, 9.30)));
      show(els.head2,  seg(t, 9.50, 9.95), 10 * (1 - seg(t, 9.50, 9.95)));

      /* green dot: lifts from the question to the rail, waits, fades at chase */
      if (els.dot) {
        var lift = easeInOut(seg(t, 0.15, 1.00));
        var dotY = lerp(H * 0.34, g.railY, lift);
        var dotX = lerp(W * 0.16, g.homeX + size * 0.55, lift);
        els.dot.style.transform = 'translate(' + dotX.toFixed(1) + 'px,' + dotY.toFixed(1) + 'px)';
        els.dot.style.opacity = (1 - seg(t, 4.80, 5.10)).toFixed(3);
      }

      /* mascot pose */
      var x = g.homeX, feetY = g.floorY, lean = 0, sx = 1, sy = 1, tail = 0;
      var expr = 'dark', mSize = size, mOpacity = 1;
      var peekY = H - 26 + FEET * size;              // only the curls show
      var belowY = H + FEET * size + 12;             // fully under the stage

      if (t < 1.15) {                                // intro: curls peek in
        feetY = lerp(belowY, peekY, easeOut(seg(t, 0.55, 1.15)));
      } else if (t < 1.85) {                         // jump: anticipation/flight/recovery
        if (t < 1.27) { feetY = peekY; sy = 1 - 0.07 * seg(t, 1.15, 1.27); }
        else if (t < CONTACT) {
          var u = seg(t, 1.27, CONTACT);
          feetY = lerp(peekY, g.floorY, easeOut(u)) - Math.sin(Math.PI * u) * H * 0.16;
          lean = -4 * Math.sin(Math.PI * u); sy = 1 + 0.03 * Math.sin(Math.PI * u);
        } else {
          feetY = g.floorY; sy = 1 - 0.05 * bell(t, CONTACT, CONTACT + 0.14);
        }
        tail = -12 * bell(t, 1.27, CONTACT) + 9 * Math.exp(-(t - CONTACT) * 6) *
               Math.sin(Math.max(0, t - CONTACT) * 22) * (t >= CONTACT ? 1 : 0);
      } else if (t < 3.45) {                         // reply: eyes/lean up to the rail
        expr = 'serious'; lean = -3 * seg(t, 1.95, 2.30);
        feetY = g.floorY - 4 * bell(t, 1.95, 2.60);
        tail = 4 * Math.sin((t - 1.85) * 3.2);
      } else if (t < 4.80) {                         // look: sceptical, checks height, crouch
        expr = 'sceptical';
        lean = 4 * bell(t, 3.85, 4.45);
        sy = 1 - 0.10 * easeInOut(seg(t, 4.45, 4.80));
        tail = -3 * seg(t, 4.45, 4.80);
      } else if (t < 7.35) {                         // chase on the top rail
        expr = S.compact ? 'head' : 'serious';
        if (S.compact) mSize = size * 0.66;
        var d = distanceAt(t), spd = speedAt(t);
        var span = W + mSize;
        var travel = span + (g.catchX - g.homeX);    // one exit/re-entry, ends at catchX
        var raw = g.homeX + d * travel;
        x = ((raw + mSize / 2) % span + span) % span - mSize / 2;
        var hop = easeOut(seg(t, 4.80, 5.05));
        feetY = lerp(g.floorY, g.railY + 6, hop) -
                Math.abs(Math.sin(d * travel * 0.055)) * Math.min(11, 2 + spd * 2.2) * hop;
        lean = Math.min(9, spd * 1.8) * hop;
        tail = -Math.min(20, spd * 4.5);
        if (els.trail) {                             // compact decorative nib trail
          els.trail.style.strokeDashoffset = String(1 - d);
          els.trail.style.opacity = S.compact ? '0.9' : '0';
        }
      } else if (t < 8.80) {                         // catch: nib draws the return stroke
        expr = 'fine-print';
        var drop = easeInOut(seg(t, 7.35, 7.65));
        feetY = lerp(g.railY + 6, g.floorY, drop);
        x = g.catchX;
        tail = lerp(-6, 20, seg(t, 7.60, 7.90));
        var p = easeInOut(seg(t, 7.70, 8.65));
        if (els.retPath && S.retLen) {
          els.retPath.style.strokeDasharray = String(S.retLen);
          els.retPath.style.strokeDashoffset = String(S.retLen * (1 - p));
          if (els.ret) els.ret.style.opacity = p > 0 ? '1' : '0';
          // keep the stroke attached to the nib tip: shift the figure so the
          // (tail-rotated) nib tip x tracks the drawn point x.
          try {
            var pt = els.retPath.getPointAtLength(S.retLen * p);
            var rr = els.ret.getBoundingClientRect(), sr = root.getBoundingClientRect();
            var vb = els.ret.viewBox.baseVal;
            var px = (rr.left - sr.left) + (pt.x - vb.x) / vb.width * rr.width;
            var a = tail * Math.PI / 180;
            var nx = TAIL_PIVOT.x + (NIB.x - TAIL_PIVOT.x) * Math.cos(a) -
                     (NIB.y - TAIL_PIVOT.y) * Math.sin(a);
            if (p > 0 && p < 1) x = px - (nx - 0.5) * size;
          } catch (e) { /* geometry API unavailable: stroke still draws */ }
        }
      } else if (t < 11.00) {                        // reveal: wave once, leave form area
        expr = 'wave';
        x = lerp(g.catchX, W + size * 0.75, easeInOut(seg(t, 10.00, 10.85)));
        feetY = g.floorY - 10 * bell(t, 9.20, 9.75);
        lean = 5 * Math.sin(seg(t, 9.20, 10.00) * Math.PI * 2) * (1 - seg(t, 10.00, 10.40));
        tail = 6 * Math.sin((t - 8.80) * 4);
        if (els.ret) els.ret.style.opacity = '1';
        if (els.retPath && S.retLen) els.retPath.style.strokeDashoffset = '0';
      } else {                                       // settled still frame
        expr = 'wave'; mOpacity = 0; x = W + size; feetY = g.floorY;
        if (els.ret) els.ret.style.opacity = '1';
        if (els.retPath && S.retLen) els.retPath.style.strokeDashoffset = '0';
      }
      if (t < 7.70 && els.ret && t < 8.80) els.ret.style.opacity = '0';

      setExpression(expr);
      els.mascot.style.width = mSize.toFixed(1) + 'px';
      els.mascot.style.height = mSize.toFixed(1) + 'px';
      els.mascot.style.opacity = String(mOpacity);
      els.mascot.style.transform =
        'translate(' + (x - mSize / 2).toFixed(1) + 'px,' + (feetY - FEET * mSize).toFixed(1) + 'px)' +
        ' rotate(' + lean.toFixed(2) + 'deg) scale(' + sx.toFixed(3) + ',' + sy.toFixed(3) + ')';
      var tailNode = tailEl();
      if (tailNode && expr !== 'head') {
        tailNode.style.transformBox = 'view-box';
        tailNode.style.transformOrigin = '528px 998px'; // pivot (500,956), viewBox offset (-28,-42)
        tailNode.style.transform = 'rotate(' + tail.toFixed(2) + 'deg)';
      }

      /* floor line dip at contact */
      if (els.floor) {
        els.floor.style.transform = 'translateY(' + (4 * bell(t, CONTACT, CONTACT + 0.22)).toFixed(2) + 'px)';
        els.floor.style.opacity = String(seg(t, 1.15, 1.45) * (1 - seg(t, 8.80, 9.40)));
      }

      /* scraps of old conversation (parallax), lilac batch link caught on return */
      var dAll = distanceAt(t), spanAll = W + 260;
      function scrap(el, baseFrac, yOff, par, rot) {
        if (!el) return;
        var rawX = baseFrac * W - dAll * (W + size) * par;
        var sxp = ((rawX + 130) % spanAll + spanAll) % spanAll - 130;
        el.style.transform = 'translate(' + sxp.toFixed(1) + 'px,' + (g.railY + yOff).toFixed(1) +
          'px) rotate(' + rot + 'deg)';
        el.style.opacity = (seg(t, 4.90, 5.20) * (1 - seg(t, 7.00, 7.35))).toFixed(3);
      }
      scrap(els.scraps.notes, 0.85, -52, 0.55, -4);
      scrap(els.scraps.internship, 0.45, 34, 1.35, 3);
      if (els.scraps.batch) {
        var bx, by, bOp;
        if (t < 6.90) {                              // slips by ahead of the chase
          var bu = seg(t, 5.55, 6.90);
          bx = lerp(W * 1.05, g.catchX + size * 0.85, easeOut(bu));
          by = g.railY - 30; bOp = seg(t, 5.55, 5.85);
        } else {                                     // brake, caught on the return
          var cu = easeInOut(seg(t, 6.90, 7.35));
          bx = lerp(g.catchX + size * 0.85, g.catchX + size * 0.30, cu);
          by = lerp(g.railY - 30, g.railY + size * 0.10, cu);
          bOp = 1 - seg(t, 8.30, 8.70);              // handed over to the held slip
        }
        els.scraps.batch.style.transform = 'translate(' + bx.toFixed(1) + 'px,' + by.toFixed(1) + 'px) rotate(-3deg)';
        els.scraps.batch.style.opacity = bOp.toFixed(3);
      }

      /* speed readout (decorative; aria-hidden in markup) */
      if (els.speed) {
        els.speed.style.opacity = (seg(t, 4.80, 5.00) * (1 - seg(t, 7.35, 7.65))).toFixed(3);
        if (els.speedVal) {
          var label = speedAt(t).toFixed(1) + '×';
          if (els.speedVal.textContent !== label) els.speedVal.textContent = label;
        }
      }

      /* black warms to Ink during reveal */
      var warm = seg(t, 8.80, 10.40);
      root.style.backgroundColor = 'rgb(' + Math.round(lerp(0, 16, warm)) + ',' +
        Math.round(lerp(0, 46, warm)) + ',' + Math.round(lerp(0, 36, warm)) + ')';
    }

    /* ------------------------------- sound -------------------------------- */
    // The 2.8 s take is timeline-aligned: paper flick ≈1.15 s, tap ≈1.625 s.
    // Played from t=0 it lands on the jump; enabling mid-scene seeks to the
    // current t so only upcoming cues sound — never a delayed jump.
    function ensureAudio() {
      if (!audio) { audio = new Audio(soundSrc); audio.preload = 'auto'; }
      if (!nibAudio) { nibAudio = new Audio(soundSrc); nibAudio.preload = 'auto'; nibAudio.volume = 0.18; }
    }
    function stopAudio() {
      [audio, nibAudio].forEach(function (a) { if (a) { try { a.pause(); } catch (e) {} } });
    }
    function syncAudio(t) {
      if (!S.soundOn || S.mode !== 'playing') return;
      ensureAudio();
      if (!S.mainCueDone && t < 2.75) {
        S.mainCueDone = true;
        try { audio.currentTime = Math.max(0, t); audio.play().catch(function () {}); } catch (e) {}
      } else if (t >= 2.75) S.mainCueDone = true;
      if (!S.nibCueDone && t >= 7.62 && t < 7.95) {   // quiet flick reuse for the nib
        S.nibCueDone = true;
        try {
          nibAudio.currentTime = 1.08;
          nibAudio.play().catch(function () {});
        } catch (e) {}
      } else if (t >= 7.95) S.nibCueDone = true;
      if (S.nibCueDone && nibAudio && !nibAudio.paused && nibAudio.currentTime > 1.30) nibAudio.pause();
    }

    /* ------------------------------ controls ------------------------------ */
    function refreshControls() {
      var playing = S.mode === 'playing' || S.mode === 'paused';
      if (els.btnSkip) els.btnSkip.hidden = !playing;
      if (els.btnPause) {
        els.btnPause.hidden = !playing;
        els.btnPause.textContent = S.mode === 'paused' ? 'Resume' : 'Pause';
        els.btnPause.setAttribute('aria-pressed', S.mode === 'paused' ? 'true' : 'false');
      }
      if (els.btnReplay) {
        els.btnReplay.hidden = playing;
        els.btnReplay.textContent = S.soundOn ? 'Replay' : 'Replay with sound';
      }
      if (els.btnSound) {
        els.btnSound.textContent = S.soundOn ? 'Sound on' : 'Sound off';
        els.btnSound.setAttribute('aria-pressed', S.soundOn ? 'true' : 'false');
      }
      root.classList.toggle('mt-is-playing', playing);
      root.classList.toggle('mt-is-settled', S.mode === 'settled');
    }
    function markSeen() {
      try { global.localStorage.setItem(SEEN_KEY, '1'); } catch (e) { /* fail open */ }
    }
    function emit(name, detail) {
      root.dispatchEvent(new CustomEvent(name, { detail: detail || {} }));
    }

    /* ------------------------------ transport ----------------------------- */
    function frame(now) {
      if (S.destroyed || S.mode !== 'playing') return;
      var t = S.t + (now - S.stamp) / 1000;
      if (t - S.t > 30) { settle('long-absence'); return; }  // stale tab: go to form
      S.t = Math.min(t, DURATION); S.stamp = now;
      render(S.t); syncAudio(S.t);
      if (S.t >= DURATION) { finish('complete'); return; }
      S.raf = requestAnimationFrame(frame);
    }
    function play(fromT) {
      cancelAnimationFrame(S.raf);
      S.mode = 'playing'; S.autoPaused = false;
      S.t = fromT || 0; S.stamp = performance.now();
      S.scrollY0 = global.scrollY || 0;
      if (S.t === 0) { S.mainCueDone = false; S.nibCueDone = false; S.state = ''; }
      measure(); render(S.t); refreshControls(); syncAudio(S.t);
      S.raf = requestAnimationFrame(frame);
      emit('mt:introstart', { t: S.t });
    }
    function pause(auto) {
      if (S.mode !== 'playing') return;
      S.mode = 'paused'; S.autoPaused = !!auto;
      cancelAnimationFrame(S.raf); stopAudio(); refreshControls();
    }
    function resume() {
      if (S.mode !== 'paused') return;
      S.mode = 'playing'; S.autoPaused = false; S.stamp = performance.now();
      S.scrollY0 = global.scrollY || 0;
      refreshControls(); syncAudio(S.t);
      S.raf = requestAnimationFrame(frame);
    }
    function finish(reason) {
      cancelAnimationFrame(S.raf); stopAudio();
      S.mode = 'settled'; S.t = DURATION;
      measure(); render(DURATION); refreshControls(); markSeen();
      emit(reason === 'complete' ? 'mt:introcomplete' : 'mt:introskip', { reason: reason });
      emit('mt:settled', { reason: reason });
    }
    function settle(reason) { if (S.mode !== 'settled') finish(reason || 'skip'); }
    function replay(withSound) {
      if (reduced.matches) { settle('reduced-motion'); return; } // static scene
      if (withSound) setSound(true);
      emit('mt:introreplay', { sound: S.soundOn });
      play(0);
    }
    function setSound(on) {
      S.soundOn = !!on;
      if (S.soundOn) { ensureAudio(); syncAudio(S.t); } else stopAudio();
      refreshControls(); emit('mt:soundchange', { on: S.soundOn });
    }

    /* ------------------------------- events ------------------------------- */
    function onKey(e) {
      if (e.key === 'Escape' && (S.mode === 'playing' || S.mode === 'paused')) settle('escape');
    }
    function onScroll() {
      if (S.mode === 'playing' && Math.abs((global.scrollY || 0) - S.scrollY0) > 48) settle('scroll');
    }
    function onFocusIn(e) {
      if ((S.mode === 'playing' || S.mode === 'paused') &&
          e.target.closest && e.target.closest('form, #join, [data-mt-form]')) settle('form-focus');
    }
    function onVisibility() {
      if (document.hidden) {
        S.hiddenAt = performance.now();
        if (S.mode === 'playing') pause(true);
      } else if (S.mode === 'paused' && S.autoPaused) {
        if (performance.now() - S.hiddenAt > 30000) settle('long-absence');
        else resume();
      }
    }
    function onResize() { measure(); render(S.t); }

    if (els.btnSkip) els.btnSkip.addEventListener('click', function () { settle('skip'); });
    if (els.btnPause) els.btnPause.addEventListener('click', function () {
      S.mode === 'paused' ? resume() : pause(false);
    });
    if (els.btnSound) els.btnSound.addEventListener('click', function () { setSound(!S.soundOn); });
    if (els.btnReplay) els.btnReplay.addEventListener('click', function () { replay(!S.soundOn); });
    document.addEventListener('keydown', onKey);
    document.addEventListener('visibilitychange', onVisibility);
    document.addEventListener('focusin', onFocusIn);
    global.addEventListener('scroll', onScroll, { passive: true });
    global.addEventListener('resize', onResize);

    /* -------------------------------- boot -------------------------------- */
    measure();
    setExpression('dark');
    // warm the expression cache off the critical path
    var warm = function () {
      ['serious', 'sceptical', 'fine-print', 'wave', 'head'].forEach(function (n) {
        loadSvg('mascot-' + n + '.svg').catch(function () {});
      });
    };
    if (global.requestIdleCallback) requestIdleCallback(warm, { timeout: 1500 });
    else setTimeout(warm, 400);

    var eligible = !reduced.matches && !saveData && !hashJoin && !lateStart &&
                   (!seen || !!opts.force);
    if (eligible) play(0);
    else {
      S.mode = 'settled'; S.t = DURATION;
      render(DURATION); refreshControls();
      emit('mt:settled', { reason: reduced.matches ? 'reduced-motion' :
        saveData ? 'save-data' : hashJoin ? 'join-hash' : lateStart ? 'late-start' : 'seen' });
    }

    var instance = {
      play: function () { if (!reduced.matches) play(0); }, pause: function () { pause(false); },
      resume: resume, skip: function () { settle('skip'); },
      replay: function () { replay(!S.soundOn); }, settle: settle,
      setSound: setSound,
      getState: function () { return { mode: S.mode, t: S.t, state: S.state, soundOn: S.soundOn }; },
      destroy: function () {
        S.destroyed = true; cancelAnimationFrame(S.raf); stopAudio();
        document.removeEventListener('keydown', onKey);
        document.removeEventListener('visibilitychange', onVisibility);
        document.removeEventListener('focusin', onFocusIn);
        global.removeEventListener('scroll', onScroll);
        global.removeEventListener('resize', onResize);
        delete root.__mtMotion;
      }
    };
    root.__mtMotion = instance;
    return instance;
  }

  // Opt-in auto-init: <script src="motion.js" data-mt-auto></script>
  if (document.currentScript && document.currentScript.hasAttribute('data-mt-auto')) {
    if (document.readyState === 'loading')
      document.addEventListener('DOMContentLoaded', function () { init(); });
    else init();
  }
})(typeof window !== 'undefined' ? window : this);
