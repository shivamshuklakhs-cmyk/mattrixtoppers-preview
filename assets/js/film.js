/* MT-WL-02 "You're early." — 18s cinematic waitlist film (lane FILM/SOUND).
   VOICE STATUS: no TTS/recording was available in the build environment, so
   assets/audio/film-mix.* is SFX ONLY. Captions carry every spoken line.
   Drop a voiced mix at the same path (same cue timings) to complete brief 05.
   Coordinator: link assets/css/film.css + this file (defer). Set
   window.MT_GIFT_ACTIVE=true only while the 24h gift window is live.
   Wire the page "Replay with sound" button to MTFilm.replay(). */
(function () {
  'use strict';
  var SEEN = 'mt-wl-seen-v3', DUR = 18;
  var ASSET = '/assets/motion/assets/', AUDIO = '/assets/audio/film-mix.';
  var gift = function () { return window.MT_GIFT_ACTIVE === true; };
  var reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  var saveData = !!(navigator.connection && navigator.connection.saveData);
  var root = null, audio = null, raf = 0, cues = [], fired = {};
  var state = 'idle'; // idle|entry|playing|paused|done
  var t0 = 0, pausedAt = 0, pausedTotal = 0, withSound = true, els = {};

  function el(tag, cls, html) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (html != null) n.innerHTML = html;
    return n;
  }
  function img(src, cls, alt) {
    var i = el('img', cls); i.src = ASSET + src; i.alt = alt || ''; i.draggable = false; return i;
  }
  function caption(text, whisper) {
    els.caption.textContent = text;
    els.caption.className = 'mtf-caption on' + (whisper ? ' whisper' : '');
  }
  function scene(name) {
    Object.keys(els.scenes).forEach(function (k) {
      els.scenes[k].classList.toggle('on', k === name);
    });
    els.entry.style.display = name === 'entry' ? '' : 'none';
  }

  function build() {
    if (root) return;
    root = el('div', 'mt-film');
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', "MattrixToppers short film: You're early. 18 seconds.");
    var m = el('img', 'mtf-m'); m.src = '/assets/img/favicon.svg'; m.alt = ''; root.appendChild(m);

    /* Entry frame */
    els.entry = el('div', 'mtf-entry');
    var play = el('button', 'mtf-play');
    play.type = 'button';
    play.setAttribute('aria-label', 'Tap for a secret. Play with sound, 18 seconds.');
    play.appendChild(img('mascot-head.svg', 'mtf-peek'));
    play.appendChild(el('span', 'mtf-secret', 'Tap for a secret'));
    play.appendChild(el('span', 'mtf-soundline',
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3a4.5 4.5 0 0 0-2.5-4v8a4.5 4.5 0 0 0 2.5-4zM14 3.2v2.1a7 7 0 0 1 0 13.4v2.1a9 9 0 0 0 0-17.6z"/></svg>' +
      '<span>Play with sound · 18 sec</span>'));
    play.appendChild(el('span', 'mtf-dot mtf-entry-dot'));
    play.addEventListener('click', function () { start(true); });
    var silent = el('button', 'mtf-silent', 'Play silently'); silent.type = 'button';
    silent.addEventListener('click', function () { start(false); });
    els.entry.appendChild(play); els.entry.appendChild(silent);
    root.appendChild(els.entry); els.playBtn = play;

    /* Scenes */
    els.scenes = {};
    function mkScene(name, cls) {
      var s = el('div', 'mtf-scene ' + cls); els.scenes[name] = s; root.appendChild(s); return s;
    }
    var s1 = mkScene('s1', 'mtf-s1');
    s1.appendChild(img('mascot-dark.svg', 'mtf-mascot'));
    els.slip = el('div', 'mtf-slip', gift() ? '24' : '✉'); s1.appendChild(els.slip);

    var s2 = mkScene('s2', '');
    s2.innerHTML = '<div><p class="mtf-big">We’re still cooking<span class="stop">.</span></p></div>';
    s2.firstChild.appendChild(img('mascot-head.svg', 'mtf-curlpoke'));

    var s3 = mkScene('s3', '');
    s3.innerHTML = '<div><p class="mtf-big">We’re getting ready<span class="stop">.</span></p><div class="mtf-nibline"></div></div>';

    var s4 = mkScene('s4', '');
    s4.innerHTML = '<div><p class="mtf-big">Ever imagined getting everything you need for class…</p>' +
      '<p class="mtf-big mtf-q2">without—</p></div>';
    els.q2 = s4.querySelector('.mtf-q2');
    els.paw = el('div', 'mtf-paw',
      '<svg viewBox="0 0 120 120" aria-hidden="true"><ellipse cx="60" cy="78" rx="34" ry="28" fill="#FDE0B0"/>' +
      '<ellipse cx="26" cy="46" rx="12" ry="16" fill="#FDE0B0"/><ellipse cx="52" cy="34" rx="12" ry="17" fill="#FDE0B0"/>' +
      '<ellipse cx="78" cy="34" rx="12" ry="17" fill="#FDE0B0"/><ellipse cx="100" cy="50" rx="11" ry="15" fill="#FDE0B0"/></svg>');
    s4.appendChild(els.paw);

    var s5 = mkScene('s5', 'mtf-s5');
    els.meter = el('div', 'mtf-meter', '0.0×<small>SPEED</small>');
    var rw = el('div', 'mtf-rulerwrap');
    rw.appendChild(el('div', 'mtf-ruler'));
    els.runner = el('div', 'mtf-runner'); els.runner.appendChild(img('mascot-dark.svg'));
    rw.appendChild(els.runner);
    els.labels = el('div', 'mtf-labels');
    ['Class notes', 'Creator-led classes', 'Internships', 'Résumé tools', 'Learn. Grow. Earn.']
      .forEach(function (t) { els.labels.appendChild(el('span', 'mtf-label', t)); });
    els.envelope = el('div', 'mtf-envelope', (gift() ? '24' : 'for you') + '<span class="mtf-dot"></span>');
    s5.appendChild(els.meter); s5.appendChild(rw); s5.appendChild(els.labels); s5.appendChild(els.envelope);
    els.rulerWrap = rw;

    var s6 = mkScene('s6', 'mtf-s6');
    s6.appendChild(img('mascot-wave.svg', 'mtf-mascot'));
    s6.appendChild(el('p', 'mtf-big', '…without asking ‘send the link again?’'));
    els.aside = el('p', 'mtf-aside', gift() ? 'I saved you something.' : 'See you inside.');
    s6.appendChild(els.aside);

    mkScene('black', 'black');

    els.caption = el('div', 'mtf-caption');
    els.caption.setAttribute('aria-live', 'polite');
    root.appendChild(els.caption);

    /* Controls: Sound / Pause / exactly ONE Skip (same button, relabelled). */
    var bar = el('div', 'mtf-controls');
    els.skipBtn = el('button', 'mtf-skip', 'Skip to waitlist'); els.skipBtn.type = 'button';
    els.skipBtn.addEventListener('click', function () { finish('skipped'); });
    els.soundBtn = el('button', '', 'Sound on'); els.soundBtn.type = 'button';
    els.soundBtn.setAttribute('aria-pressed', 'true');
    els.soundBtn.addEventListener('click', toggleSound);
    els.pauseBtn = el('button', '', 'Pause'); els.pauseBtn.type = 'button';
    els.pauseBtn.addEventListener('click', togglePause);
    els.tryBtn = el('button', '', 'Try sound again'); els.tryBtn.type = 'button';
    els.tryBtn.style.display = 'none';
    els.tryBtn.addEventListener('click', function () { playAudio(); });
    bar.appendChild(els.skipBtn); bar.appendChild(els.tryBtn);
    bar.appendChild(els.soundBtn); bar.appendChild(els.pauseBtn);
    root.appendChild(bar);
    els.bar = bar;

    var tr = el('p', 'mtf-sr',
      'Transcript: Hiii! You’re early. We’re still cooking. We’re getting ready. ' +
      'Ever imagined getting everything you need for class… without— ' +
      'Let’s keep a little suspense. Class notes. Creator-led classes. Internships. ' +
      'Résumé tools. Learn. Grow. Earn. …without asking ‘send the link again?’ ' +
      'Oops. Join the waitlist. ' + (gift() ? 'I saved you something.' : 'See you inside.'));
    root.appendChild(tr);
    document.body.appendChild(root);
    document.addEventListener('visibilitychange', onVis);
  }

  function makeAudio() {
    if (audio) return audio;
    audio = new Audio();
    audio.preload = saveData ? 'none' : 'auto';
    audio.src = AUDIO + (audio.canPlayType('audio/mpeg') ? 'mp3' : 'wav');
    return audio;
  }
  function playAudio() {
    /* Called synchronously inside the tap handler — no awaits before play(). */
    var a = makeAudio();
    a.muted = !withSound;
    var p = a.play();
    if (p && p.catch) p.catch(function () {
      if (withSound) els.tryBtn.style.display = '';
    });
    els.tryBtn.style.display = 'none';
  }
  function toggleSound() {
    withSound = !withSound;
    if (audio) audio.muted = !withSound;
    els.soundBtn.textContent = withSound ? 'Sound on' : 'Sound off';
    els.soundBtn.setAttribute('aria-pressed', String(withSound));
    if (withSound && state === 'playing' && audio && audio.paused) playAudio();
  }
  function togglePause() {
    if (state === 'playing') pause();
    else if (state === 'paused') resume();
  }
  function pause() {
    state = 'paused'; pausedAt = performance.now();
    if (audio) audio.pause();
    els.pauseBtn.textContent = 'Resume';
    cancelAnimationFrame(raf);
  }
  function resume() {
    state = 'playing';
    pausedTotal += performance.now() - pausedAt;
    els.pauseBtn.textContent = 'Pause';
    if (withSound) playAudio();
    raf = requestAnimationFrame(tick);
  }
  function onVis() { if (document.hidden && state === 'playing') pause(); }

  var SPEED = [[10.4, 0], [10.85, .5], [11.4, 1], [11.95, 2], [12.5, 3.5], [13.05, 5], [13.55, 5], [14.35, 0]];
  function speedAt(t) {
    if (t <= SPEED[0][0]) return 0;
    for (var i = 1; i < SPEED.length; i++) {
      if (t <= SPEED[i][0]) {
        var a = SPEED[i - 1], b = SPEED[i], k = (t - a[0]) / (b[0] - a[0]);
        return a[1] + (b[1] - a[1]) * (k * k * (3 - 2 * k));
      }
    }
    return 0;
  }
  function defineCues() {
    var L = els.labels.children;
    cues = [
      [0.00, function () { scene('s1'); els.scenes.s1.classList.remove('drop'); }],
      [0.35, function () { caption('Hiii!'); }],
      [1.15, function () { caption('You’re early.'); }],
      [1.95, function () { els.scenes.s1.classList.add('drop'); }],
      [2.08, function () { scene('black'); els.caption.className = 'mtf-caption'; }],
      [2.20, function () { scene('s2'); caption('We’re still cooking.'); }],
      [4.10, function () { scene('s3'); caption('We’re getting ready.'); }],
      [6.00, function () { scene('s4'); caption('Ever imagined getting everything you need for class…'); }],
      [7.55, function () { els.q2.classList.add('on'); caption('without—'); }],
      [8.35, function () { els.paw.classList.add('on'); }],
      [9.00, function () { scene('s5'); caption('Let’s keep a little suspense.', true); }],
      [10.85, function () { L[0].classList.add('on'); }],
      [11.40, function () { L[1].classList.add('on'); }],
      [11.95, function () { L[2].classList.add('on'); }],
      [12.50, function () { L[3].classList.add('on'); }],
      [13.05, function () { L[4].classList.add('on'); }],
      [14.35, function () { els.runner.style.opacity = '0'; els.envelope.classList.add('on'); }],
      [14.80, function () { scene('s6'); caption('…without asking ‘send the link again?’'); }],
      [15.60, function () { caption('Oops. Join the waitlist.'); }],
      [16.50, function () { caption(gift() ? 'I saved you something.' : 'See you inside.'); }],
      [DUR, function () { finish('completed'); }]
    ];
  }
  function tick() {
    if (state !== 'playing') return;
    var t = (performance.now() - t0 - pausedTotal) / 1000;
    /* Resync to the audio clock if it drifts (one clock, audio is master). */
    if (withSound && audio && !audio.paused && Math.abs(audio.currentTime - t) > 0.35) {
      t0 += (t - audio.currentTime) * 1000; t = audio.currentTime;
    }
    cues.forEach(function (c, i) { if (!fired[i] && t >= c[0]) { fired[i] = 1; c[1](); } });
    if (t >= 9 && t < 14.8) {
      els.meter.innerHTML = speedAt(t).toFixed(1) + '×<small>SPEED</small>';
      var k = Math.min(1, Math.max(0, (t - 10.4) / 3.95));
      var w = els.rulerWrap.clientWidth, rw = els.runner.clientWidth;
      var x = (w - rw) * (k * k * (3 - 2 * k));
      if (t > 14.1 && t < 14.35) x += 6; /* brake overshoot */
      els.runner.style.transform = 'translateX(' + x + 'px)';
      els.runner.classList.toggle('running', speedAt(t) > 0.15);
    }
    if (state === 'playing') raf = requestAnimationFrame(tick);
  }
  function resetStage() {
    fired = {}; els.q2.classList.remove('on'); els.paw.classList.remove('on');
    els.envelope.classList.remove('on');
    Array.prototype.forEach.call(els.labels.children, function (n) { n.classList.remove('on'); });
    els.runner.style.opacity = ''; els.runner.style.transform = '';
    els.meter.innerHTML = '0.0×<small>SPEED</small>';
    els.caption.className = 'mtf-caption'; els.caption.textContent = '';
    els.slip.textContent = gift() ? '24' : '✉';
    els.aside.textContent = gift() ? 'I saved you something.' : 'See you inside.';
    root.classList.remove('settling');
  }
  function start(sound) {
    build(); defineCues(); resetStage();
    withSound = !!sound;
    els.soundBtn.textContent = withSound ? 'Sound on' : 'Sound off';
    els.soundBtn.setAttribute('aria-pressed', String(withSound));
    els.skipBtn.textContent = 'Skip';
    els.pauseBtn.textContent = 'Pause'; els.pauseBtn.style.display = '';
    els.soundBtn.style.display = '';
    var a = makeAudio(); a.currentTime = 0;
    playAudio(); /* synchronous in the tap handler */
    state = 'playing'; t0 = performance.now(); pausedTotal = 0;
    cancelAnimationFrame(raf); raf = requestAnimationFrame(tick);
    els.pauseBtn.focus({ preventScroll: true });
  }
  function finish(how) {
    if (state === 'done') return;
    state = 'done'; cancelAnimationFrame(raf);
    if (audio) { audio.pause(); audio.currentTime = 0; }
    try { localStorage.setItem(SEEN, '1'); } catch (e) {}
    if (root) {
      root.classList.add('settling');
      setTimeout(function () { if (root) root.remove(); root = null; }, reduced ? 0 : 460);
    }
    document.dispatchEvent(new CustomEvent('mt-film-done', { detail: { how: how } }));
    var target = document.querySelector('#join h2, #join-heading, #join');
    if (target) {
      if (!target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
      target.focus({ preventScroll: how !== 'skipped' });
      if (how === 'skipped') target.scrollIntoView();
    }
  }
  function showEntry() {
    build(); state = 'entry';
    if (!saveData) makeAudio(); /* preload mix so the tap starts sound at once */
    els.skipBtn.textContent = 'Skip to waitlist';
    els.pauseBtn.style.display = 'none'; els.soundBtn.style.display = 'none';
    scene('entry');
    els.playBtn.focus({ preventScroll: true });
  }
  function autoInit() {
    if (location.hash === '#join' || reduced || saveData) return; /* settled page */
    var seen = false;
    try { seen = localStorage.getItem(SEEN) === '1'; } catch (e) {}
    if (seen) return; /* repeat visitor: page shows its Replay button */
    showEntry();
  }
  window.MTFilm = {
    replay: function () { build(); start(true); },
    playSilently: function () { build(); start(false); },
    skip: function () { finish('skipped'); },
    showEntry: showEntry
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', autoInit);
  else autoInit();
})();
