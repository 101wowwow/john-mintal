/* ==========================================================================
   John Mintal — shared renderer helpers.  Load with <script src="common.js">
   before any page script. Exposes a single global: window.JM
   ========================================================================== */
(function () {
  'use strict';

  // ── Electron IPC (null when opened in a plain browser) ─────────────────────
  let ipc = null;
  try { ipc = require('electron').ipcRenderer; } catch (_) { /* not in Electron */ }

  // ── Dates — always LOCAL calendar days, never UTC ──────────────────────────
  // toISOString() is UTC, which rolls the date over in the afternoon/evening in
  // the Americas. Every date key in the app must come from localDate().
  function pad2(n) { return String(n).padStart(2, '0'); }
  function localDate(d) {
    d = d || new Date();
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }
  function parseLocalDate(key) {
    const [y, m, d] = String(key).split('-').map(Number);
    return new Date(y, (m || 1) - 1, d || 1);
  }
  function daysAgo(n) {
    const d = new Date();
    d.setHours(12, 0, 0, 0);            // noon avoids DST edge cases
    d.setDate(d.getDate() - n);
    return d;
  }
  function daysBetween(aKey, bKey) {
    const a = parseLocalDate(aKey), b = parseLocalDate(bKey);
    a.setHours(12); b.setHours(12);
    return Math.round((b - a) / 86400000);
  }
  function shortDate(key) {            // "11-24" -> "11/24"
    const d = parseLocalDate(key);
    return `${d.getMonth() + 1}/${d.getDate()}`;
  }

  // ── localStorage JSON helpers (never throw) ────────────────────────────────
  function readJSON(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (raw == null) return fallback;
      const v = JSON.parse(raw);
      return v == null ? fallback : v;
    } catch (_) { return fallback; }
  }
  function writeJSON(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch (_) { return false; }
  }

  // ── HTML escaping for anything user-typed that goes into innerHTML ────────
  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ESC[c]); }

  // ── Storage keys shared across pages ───────────────────────────────────────
  const KEYS = {
    questionnaires: 'dailyQuestionnaireEntries',
    checkinDraft:   'checkinDraft',             // check-in picks/notes not saved yet ({ date, ...fields }, today only)
    board:          'scheduleBoard',            // schedule page: buckets, tasks, labels
    streakCount:    'appStreakCount',
    streakDate:     'appStreakDate',
    // Unlocked hats + the rules they were unlocked under: { rules, owned: [id] }.
    // (Older copies kept them in "ownedHats" + "ownedHatsRulesVersion". Only
    // v1.3's list, built under today's rules, is carried over: see ownedHats().)
    hatUnlocks:     'hatUnlocks',
    legacyHats:     'ownedHats',
    legacyHatRules: 'ownedHatsRulesVersion',
    selectedHat:    'selectedHat',
    hatVariants:    'hatVariants',              // { hatId: variantId } for hats with looks to pick (ear muff band)
    playlists:      'musicPlaylists',
    recapRange:     'musicRecapRange',          // music recap page: last range picked ('week' | 'month' | 'year' | 'all')
    titleLogo:      'titleLogo',                // the home page's "Mint Condition" title: a LOGOS id (mainpage.html reads it before paint)
  };

  // ── Hats ───────────────────────────────────────────────────────────────────
  // Sprites live in img/ (trimmed to their visible pixels). HAT_FIT positions
  // each hat on each John sprite as percentages of the avatar box, so a hat
  // stays aligned at any avatar size:
  //   left/top  = hat's top-left corner, % of avatar width/height
  //   width     = hat width, % of avatar width
  //   rotate    = degrees
  //
  // Unlock rules, easiest first (this is also the closet's order):
  //   streak   = daily streak needed (days in a row the app was opened)
  //   checkins = days with a finished check-in needed (all time, 0 = none)
  const HATS = [
    { id: 'hat1', label: 'Sun hat',  src: 'img/hat1.png', streak: 5,  checkins: 0 },
    { id: 'hat3', label: 'Ball cap', src: 'img/hat3.png', streak: 15, checkins: 5 },
    { id: 'hat4', label: 'Ear muffs', src: 'img/hat4.png', streak: 20, checkins: 10,
      // pick-a-look: the first is the default; same size art, so one HAT_FIT fits all
      variants: { label: 'band', options: [
        { id: 'tan',   label: 'tan',   src: 'img/hat4.png',       swatch: '#ddbe81' },
        { id: 'white', label: 'white', src: 'img/hat4-white.png', swatch: '#f4f4f2' },
      ] } },
    { id: 'hat2', label: 'Shiesty',  src: 'img/hat2.png', streak: 30, checkins: 15 },
  ];
  // Bump when the rules above change: hats unlocked under older rules are
  // re-checked once against the new ones (otherwise unlocked hats stay
  // unlocked even if the streak later breaks).
  const HAT_RULES_VERSION = 3;
  // Tuned against screenshots: brim sits on the top of the head, above the
  // eyes, following the head's tilt. (Derived from head center/radius per
  // sprite and each hat's crown width + brim line, then checked by eye.)
  const HAT_FIT = {
    // img/john-wave.png (418x403): head is the circle at the upper right;
    // his face is tilted ~30deg; hats lean 14-22deg (the wide sun-hat brim
    // leans less so it stays off his face) and sit high enough to
    // clear his eyes (which are near the head's middle)
    wave: {
      hat1: { left: 57.3, top: -10,   width: 46.7, rotate: 14 },
      // hat2 is a shiesty (ski mask): it covers the whole head and its
      // transparent eye holes are solved to land on John's eyes
      hat2: { left: 49,   top: -9.9,  width: 41.9, rotate: 24.9 },
      hat3: { left: 55.7, top: -19.3, width: 42.2, rotate: 22 },
      // hat4 is ear muffs: band over the head, muffs on the ears, so it
      // tilts the full 30deg with his face (the bust fit, scaled and turned)
      hat4: { left: 48.8, top: -4.9,  width: 53.3, rotate: 30 },
    },
    // img/john-bust.png (320x440): head is the circle at the top, centered;
    // eyes are just above the head's middle, so brims stay above ~25%
    bust: {
      hat1: { left: -11.2, top: -19,   width: 130.1, rotate: 0 },
      hat2: { left: 0.8,   top: -11.8, width: 107.9, rotate: -4.5 },  // shiesty: eye holes on eyes
      hat3: { left: -13.4, top: -33.9, width: 111.8, rotate: 5 },
      // ear muffs: drawn on this sprite's own 8px pixel grid, so 1:1 here
      hat4: { left: -17.5, top: -5.5,  width: 135,   rotate: 0 },
    },
  };
  // ── Window borders (john's closet) ────────────────────────────────────────
  // Unlocked by throwing desktop John into a screen edge: throws = how many
  // throws have to hit a wall.
  // main.js owns the count and the pick (BORDERS there must match); frame.js
  // puts the pick on <html data-border> and theme.css draws it.
  const BORDERS = [
    { id: 'wood',   label: 'Wood',    throws: 0 },
    { id: 'dialup', label: 'Dial-up', throws: 100 },
    { id: 'y2k',    label: 'Y2K',     throws: 200 },
  ];

  // ── Home page title looks (john's closet; free, no unlock) ─────────────
  // logo-pixel.png is the logo redrawn as pixel art at half size, so it's
  // shown at exactly 2x with crisp pixels (mainpage.css .logo--pixel).
  const LOGOS = [
    { id: 'classic', label: 'Classic', src: 'img/logo.png' },
    { id: 'pixel',   label: 'Pixel',   src: 'img/logo-pixel.png', pixel: true },
  ];
  /** The picked title look (a LOGOS entry). */
  function titleLogo() {
    const id = localStorage.getItem(KEYS.titleLogo);
    return LOGOS.find(l => l.id === id) || LOGOS[0];
  }

  /** The equipped hat's id, or null. A hat that isn't unlocked can't be worn. */
  function getSelectedHat() {
    const id = localStorage.getItem(KEYS.selectedHat);
    if (!HATS.some(h => h.id === id)) return null;
    return ownedHats().includes(id) ? id : null;
  }
  /** Unlocked hat ids, as stored under the current rules (anything else counts as none yet). */
  function ownedHats() {
    let saved = readJSON(KEYS.hatUnlocks, null);
    // Upgrading from v1.3: it saved hats under these same rules in the old
    // keys, so keep them (else hats earned on a since-broken streak vanish).
    // A pre-v1.3 copy opened since would have changed the rules number, so
    // its looser unlocks don't come along.
    if (!saved && Number(localStorage.getItem(KEYS.legacyHatRules)) === HAT_RULES_VERSION) {
      saved = { rules: HAT_RULES_VERSION, owned: readJSON(KEYS.legacyHats, []) };
    }
    if (!saved || saved.rules !== HAT_RULES_VERSION || !Array.isArray(saved.owned)) return [];
    return saved.owned.filter(id => HATS.some(h => h.id === id));
  }
  /**
   * Position a hat <img> over an avatar. The hat element must be absolutely
   * positioned inside the same position:relative box as the avatar sprite.
   * @param {HTMLImageElement} hatEl
   * @param {'wave'|'bust'} kind  which John sprite the hat sits on
   * @param {string|null} [hatId] defaults to the equipped hat
   */
  /** The look picked for a hat with variants (the first one until something is picked), or null. */
  function hatVariant(hat) {
    if (!hat || !hat.variants) return null;
    const opts = hat.variants.options;
    const picked = readJSON(KEYS.hatVariants, {});
    return opts.find(o => picked && o.id === picked[hat.id]) || opts[0];
  }
  /** Image for a hat, in its picked look. */
  function hatSrc(hat) {
    const v = hatVariant(hat);
    return v ? v.src : hat.src;
  }
  function setHatVariant(hatId, variantId) {
    const hat = HATS.find(h => h.id === hatId);
    if (!hat || !hat.variants || !hat.variants.options.some(o => o.id === variantId)) return false;
    const picked = readJSON(KEYS.hatVariants, {});
    return writeJSON(KEYS.hatVariants, { ...(picked && typeof picked === 'object' ? picked : {}), [hatId]: variantId });
  }

  function applyHat(hatEl, kind, hatId) {
    if (!hatEl) return;
    const id = hatId === undefined ? getSelectedHat() : hatId;
    const hat = HATS.find(h => h.id === id);
    const fit = hat && HAT_FIT[kind] && HAT_FIT[kind][hat.id];
    if (!fit) { hatEl.classList.add('hidden'); hatEl.removeAttribute('src'); return; }
    const src = hatSrc(hat);
    if (hatEl.getAttribute('src') !== src) hatEl.src = src;
    hatEl.alt = hat.label;
    Object.assign(hatEl.style, {
      position: 'absolute',
      left: fit.left + '%',
      top: fit.top + '%',
      width: fit.width + '%',
      height: 'auto',
      transform: `rotate(${fit.rotate}deg)`,
      transformOrigin: '50% 100%',
      pointerEvents: 'none',
      imageRendering: 'pixelated',
    });
    hatEl.classList.remove('hidden');
  }
  /** Re-apply the hat whenever another window changes the selection. */
  function watchHat(hatEl, kind) {
    applyHat(hatEl, kind);
    window.addEventListener('storage', e => {
      if (e.key === KEYS.selectedHat || e.key === KEYS.hatVariants) applyHat(hatEl, kind);
    });
  }

  // ── Blinking (desktop John and the home page John) ────────────────────────
  // Like a person does, about 15-20 times a minute (random gaps, so it doesn't
  // feel like a timer); now and then a quick double blink. setShut(true) closes
  // his eyes, setShut(false) opens them.
  const BLINK_MS = 140;
  const BLINK_EVERY = [2e3, 6e3];                // min / max wait between blinks
  const DOUBLE_BLINK = 0.1;                      // chance a blink comes as a pair
  function startBlinking(setShut) {
    const blinkOnce = done => {
      setShut(true);
      setTimeout(() => { setShut(false); if (done) done(); }, BLINK_MS);
    };
    const next = () => setTimeout(() => {
      blinkOnce(() => { if (Math.random() < DOUBLE_BLINK) setTimeout(() => blinkOnce(), 180); });
      next();
    }, BLINK_EVERY[0] + Math.random() * (BLINK_EVERY[1] - BLINK_EVERY[0]));
    next();
  }

  // ── "Took a hit" red flash (desktop John on a hard bonk, home page John
  // when poked). Full red for a moment, then it fades back to his own colors
  // by easing an SVG feColorMatrix (the page's #hurt-red filter) toward "no
  // change". Muted red: light green -> #f29e9e, dark green -> #c76666, so his
  // face still reads. While it runs, `root` has the class "hurt" (apply the
  // filter) and, for the first moment, "hurt-rim" (a red rim; the page's CSS
  // fades it out). Returns flash(); a new flash starts over at full red.
  const HURT_HOLD_MS = 160, HURT_FADE_MS = 320;
  const NO_CHANGE = [1, 0, 0, 0, 0,  0, 1, 0, 0, 0,  0, 0, 1, 0, 0,  0, 0, 0, 1, 0];
  const HURT_RED  = [0.234, 0.468, 0.078, 0, 0.221,
                     0.303, 0.605, 0.101, 0, -0.323,
                     0.303, 0.605, 0.101, 0, -0.323,
                     0, 0, 0, 1, 0];
  function hurtFlasher(matrixEl, root) {
    let anim = 0;
    const setRedness = s => {
      if (matrixEl) matrixEl.setAttribute('values', NO_CHANGE.map((v, i) => (v + (HURT_RED[i] - v) * s).toFixed(3)).join(' '));
    };
    return function flash() {
      cancelAnimationFrame(anim);
      const t0 = performance.now();
      setRedness(1);
      root.classList.add('hurt', 'hurt-rim');
      const step = now => {
        const t = now - t0;
        if (t >= HURT_HOLD_MS) root.classList.remove('hurt-rim');
        const s = t < HURT_HOLD_MS ? 1 : Math.max(0, 1 - (t - HURT_HOLD_MS) / HURT_FADE_MS);
        setRedness(s * s);                       // eases out
        if (s > 0) { anim = requestAnimationFrame(step); return; }
        anim = 0;
        root.classList.remove('hurt');
      };
      anim = requestAnimationFrame(step);
    };
  }

  // ── Daily streak (counted when the app is opened, not when the store is) ──
  // Returns { count, status } where status is 'first' | 'same-day' | 'up' | 'reset'.
  function touchStreak() {
    const today = localDate();
    const last = localStorage.getItem(KEYS.streakDate);
    let count = Number(localStorage.getItem(KEYS.streakCount)) || 0;
    let status;
    if (!last) { count = 1; status = 'first'; }
    else {
      const gap = daysBetween(last, today);
      if (gap <= 0)      { count = Math.max(1, count); status = 'same-day'; }
      else if (gap === 1) { count = Math.max(1, count) + 1; status = 'up'; }
      else               { count = 1; status = 'reset'; }
    }
    localStorage.setItem(KEYS.streakCount, String(count));
    localStorage.setItem(KEYS.streakDate, today);
    unlockHats();
    return { count, status };
  }

  // ── Hat unlocks ────────────────────────────────────────────────────────────
  /** Current daily streak (as last counted on app open). */
  function currentStreak() {
    return Math.max(0, Number(localStorage.getItem(KEYS.streakCount)) || 0);
  }
  /** How many different days have a finished check-in (all time). */
  function checkinDays() {
    const list = readJSON(KEYS.questionnaires, []);
    if (!Array.isArray(list)) return 0;
    return new Set(list.filter(e => e && typeof e.date === 'string' && e.date).map(e => e.date)).size;
  }
  /** Does the current progress meet this hat's rules? */
  function meetsHat(hat, streak = currentStreak(), checkins = checkinDays()) {
    return streak >= hat.streak && checkins >= hat.checkins;
  }
  /**
   * Add every hat whose rules are met to the owned list (never re-locks).
   * Call after anything that can move progress: app open, a check-in.
   * Returns the owned set.
   */
  function unlockHats() {
    // nothing saved yet, or saved under other rules: start over from current progress
    const owned = new Set(ownedHats());
    const streak = currentStreak(), checkins = checkinDays();
    HATS.forEach(h => { if (meetsHat(h, streak, checkins)) owned.add(h.id); });
    writeJSON(KEYS.hatUnlocks, { rules: HAT_RULES_VERSION, owned: [...owned] });
    return owned;
  }

  // ── Check-in values: numbers 1-10 now; older entries stored words ─────────
  const LEGACY_SCALES = {
    stress:       { 'Very low': 1, 'Low': 3, 'Medium': 5, 'High': 8, 'Very high': 10 },
    mood:         { 'Very low': 1, 'Low': 3, 'Neutral': 5, 'Good': 8, 'Very good': 10 },
    sleepQuality: { 'Poor': 2, 'Fair': 4, 'Okay': 6, 'Good': 8, 'Great': 10 },
  };
  /** Convert a stored check-in value (number, numeric string or legacy word) to 1-10, or null. */
  function toScore(field, value) {
    if (value == null || value === '') return null;
    const n = Number(value);
    if (Number.isFinite(n)) return Math.max(0, Math.min(10, n));
    const scale = LEGACY_SCALES[field];
    return scale && scale[value] != null ? scale[value] : null;
  }

  // ── John's dialogue (john-dialogue.txt) ────────────────────────────────────
  // Plain text: "[section]" lines start a section, every other line is one
  // thing John can say (random pick if there are several), # = note.
  let dialogue = null;
  function loadDialogue() {
    if (dialogue) return dialogue;
    dialogue = Object.create(null);
    let text = '';
    try {
      const fs = require('fs');
      const { fileURLToPath } = require('url');
      text = fs.readFileSync(fileURLToPath(new URL('john-dialogue.txt', location.href)), 'utf8');
    } catch (e) { console.warn('[john] could not read john-dialogue.txt:', e.message); }
    let section = null;
    for (const raw of text.replace(/^﻿/, '').split(/\r?\n/)) {
      const ln = raw.trim();
      if (!ln || ln.startsWith('#')) continue;
      const head = /^\[([^\]]+)\]$/.exec(ln);
      if (head) { const k = head[1].trim(); section = dialogue[k] = dialogue[k] || []; continue; }
      if (section) section.push(ln);
    }
    return dialogue;
  }
  function pickLine(key) {
    const list = loadDialogue()[key];
    if (!list || !list.length) { console.warn(`[john] john-dialogue.txt has no [${key}] lines`); return `[${key}]`; }
    return list[Math.floor(Math.random() * list.length)];
  }
  const fillBlanks = (text, vars, wrap) =>
    text.replace(/\{([\w-]+)\}/g, (all, k) => (vars && vars[k] != null ? wrap(String(vars[k])) : all));
  /** One of John's lines from john-dialogue.txt, {blanks} filled in, as plain text. */
  function line(key, vars) { return fillBlanks(pickLine(key), vars, v => v); }
  /** Same, as safe HTML with the filled-in values in bold. */
  function lineHTML(key, vars) { return fillBlanks(esc(pickLine(key)), vars, v => `<b>${esc(v)}</b>`); }

  window.JM = {
    ipc, localDate, parseLocalDate, daysAgo, daysBetween, shortDate,
    readJSON, writeJSON, esc, KEYS,
    HATS, HAT_FIT, BORDERS, LOGOS, titleLogo, getSelectedHat, applyHat, watchHat, touchStreak,
    hatVariant, hatSrc, setHatVariant, startBlinking, hurtFlasher,
    currentStreak, checkinDays, meetsHat, unlockHats,
    toScore, line, lineHTML,
  };
})();
