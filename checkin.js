/* Daily check-in page: John's questionnaire and recent check-ins.
   (Tasks live on the schedule page.) Needs common.js (window.JM) loaded first. */
(function () {
  'use strict';

  const { KEYS, esc, readJSON, writeJSON, localDate, shortDate, toScore } = window.JM;
  const $ = id => document.getElementById(id);

  const METRICS = [
    { key: 'mood',         short: 'mood',   q: "how's your mood right now?",                             lo: 'awful',  hi: 'amazing' },
    { key: 'stress',       short: 'stress', q: 'how stressed are you?',                                  lo: 'chill',  hi: 'on fire' },
    { key: 'sleepQuality', short: 'sleep',  q: 'how well did you sleep?',                                lo: 'zombie', hi: 'like a baby' },
    { key: 'confidence',   short: 'sure',   q: "how sure are you that you'll get everything done today?", lo: 'nope',   hi: 'totally' },
  ];

  let today = localDate();

  // ── Storage ────────────────────────────────────────────────────────────────
  const loadCheckins = () => {
    const v = readJSON(KEYS.questionnaires, []);
    return Array.isArray(v) ? v.filter(e => e && typeof e === 'object') : [];
  };
  const todaysCheckin = () => loadCheckins().filter(e => e.date === today).pop() || null;

  // Draft: whatever is picked/typed but not saved yet, so leaving the page
  // doesn't lose it. Today's only (yesterday's numbers say nothing about today).
  function readDraft() {
    const d = readJSON(KEYS.checkinDraft, null);
    return d && typeof d === 'object' && d.date === today ? d : null;
  }
  function saveDraft() {
    const data = new FormData($('checkin-form'));
    const draft = { date: today, notes: String(data.get('notes') || '') };
    METRICS.forEach(m => { const v = data.get(m.key); if (v) draft[m.key] = String(v); });
    writeJSON(KEYS.checkinDraft, draft);
  }
  function clearDraft() {
    try { localStorage.removeItem(KEYS.checkinDraft); } catch (_) { /* storage off */ }
  }
  /** Does the draft say anything the saved check-in (if any) doesn't? */
  function draftDiffers(draft, saved) {
    const val = (e, k) => (e && e[k] != null ? String(e[k]) : '');
    return METRICS.some(m => val(draft, m.key) !== val(saved, m.key))
      || val(draft, 'notes').trim() !== val(saved, 'notes').trim();
  }

  // ── Little helpers ─────────────────────────────────────────────────────────
  function flash(el, text, kind) {
    el.textContent = text;
    el.classList.toggle('notice--warn', kind === 'warn');
    clearTimeout(el._t);
    if (kind !== 'sticky') el._t = setTimeout(() => { el.textContent = ''; }, 3500);
  }

  /** Mirror radio state onto the two-layer button labels (selected = pressed). */
  function syncPicks(root) {
    root.querySelectorAll('label.btn').forEach(lbl => {
      const input = lbl.querySelector('input');
      const on = !!(input && input.checked);
      lbl.classList.toggle('is-selected', on);
      lbl.classList.toggle('is-pressed', on);
    });
  }

  // ── Stress suggestion (John's lines: john-dialogue.txt [checkin.stress-*]) ─
  function stressSuggestionText(stress) {
    const value = toScore('stress', stress);
    if (value == null) return null;
    if (value >= 9) return JM.line('checkin.stress-very-high');
    if (value >= 7) return JM.line('checkin.stress-high');
    if (value > 4)  return JM.line('checkin.stress-medium');
    return null;
  }
  function renderSuggestion(stress) {
    const box = $('stress-suggestion');
    const msg = stressSuggestionText(stress);
    box.textContent = msg || '';
    box.classList.toggle('hidden', !msg);
  }

  // ── Check-in form ──────────────────────────────────────────────────────────
  function buildRatingGroups() {
    const nums = Array.from({ length: 10 }, (_, i) => i + 1);
    $('rating-groups').innerHTML = METRICS.map(m => `
      <fieldset data-metric="${m.key}">
        <legend>${esc(m.q)}</legend>
        <div class="scale-ends"><span class="label">1 = ${esc(m.lo)}</span><span class="label">10 = ${esc(m.hi)}</span></div>
        <div class="rate-row">
          ${nums.map(n => `<label class="btn btn--sm rate"><input type="radio" name="${m.key}" value="${n}" aria-label="${n}" />${n}</label>`).join('')}
        </div>
      </fieldset>`).join('');
  }

  function fillForm(entry) {
    const form = $('checkin-form');
    form.reset();
    if (entry) {
      METRICS.forEach(m => {
        const score = toScore(m.key, entry[m.key]);
        if (score == null) return;
        const input = form.querySelector(`input[name="${m.key}"][value="${Math.round(Math.max(1, score))}"]`);
        if (input) input.checked = true;
      });
      $('checkin-notes').value = entry.notes || '';
    }
    form.querySelectorAll('fieldset').forEach(f => f.classList.remove('is-missing'));
    syncPicks(form);
  }

  function renderStatus() {
    const done = !!todaysCheckin();
    $('status-chip').classList.toggle('hidden', !done);
    $('form-title').textContent = done ? "edit today's check-in" : "how's today going?";
    $('checkin-submit').textContent = done ? "update today's check-in" : 'save check-in';
    $('bubble-text').textContent = JM.line(done ? 'checkin.done' : 'checkin.hello');
    $('bubble-sub').textContent = JM.line(done ? 'checkin.done-small' : 'checkin.hello-small');
  }

  function saveCheckin(event) {
    event.preventDefault();
    const form = $('checkin-form');
    const data = new FormData(form);
    const missing = METRICS.filter(m => !data.get(m.key));
    form.querySelectorAll('fieldset').forEach(f => f.classList.toggle('is-missing', missing.some(m => m.key === f.dataset.metric)));
    if (missing.length) {
      flash($('checkin-notice'), JM.line('checkin.missing', { missing: missing.map(m => m.short).join(', ') }), 'warn');
      form.querySelector(`fieldset[data-metric="${missing[0].key}"]`).scrollIntoView({ block: 'center' });
      return;
    }

    today = localDate();
    const previous = todaysCheckin();
    const entry = {
      date: today,
      mood: String(data.get('mood')),
      stress: String(data.get('stress')),
      sleepQuality: String(data.get('sleepQuality')),
      confidence: String(data.get('confidence')),
      notes: String(data.get('notes') || '').trim(),
      createdAt: new Date().toISOString(),
    };
    // One check-in per day: replace any entries already saved for today.
    const all = loadCheckins().filter(e => e.date !== today);
    all.push(entry);
    if (!writeJSON(KEYS.questionnaires, all)) {
      flash($('checkin-notice'), JM.line('checkin.save-failed'), 'warn');
      return;
    }
    clearDraft();      // it's saved for real now
    JM.unlockHats();   // check-ins count toward some hats
    flash($('checkin-notice'), JM.line(previous ? 'checkin.updated' : 'checkin.saved'));
    renderStatus();
    renderHistory();
    renderSuggestion(entry.stress);
    $('stress-suggestion').scrollIntoView({ block: 'nearest' });
  }

  // ── Recent check-ins ───────────────────────────────────────────────────────
  function renderHistory() {
    const list = $('history');
    // Latest entry per day, newest day first (older data may have duplicates).
    const byDate = new Map();
    loadCheckins().forEach(e => { if (typeof e.date === 'string' && e.date) byDate.set(e.date, e); });
    const recent = [...byDate.values()].sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, 5);

    if (!recent.length) {
      list.innerHTML = '<li><p class="empty">no check-ins yet. fill out the form above and i\'ll start keeping track!</p></li>';
      return;
    }
    list.innerHTML = recent.map(e => {
      const valid = /^\d{4}-\d{2}-\d{2}$/.test(e.date);
      const name = e.date === today ? 'today'
        : !valid ? esc(e.date)
        : e.date.slice(0, 4) === today.slice(0, 4) ? shortDate(e.date)
        : `${shortDate(e.date)}/${e.date.slice(2, 4)}`;
      const metrics = METRICS.map(m => {
        const s = toScore(m.key, e[m.key]);
        const shown = s == null ? '-' : String(Math.round(s));
        return `<div>
            <div class="metric-top"><span class="label">${m.short}</span><b>${shown}</b></div>
            <div class="mini"><span class="c-${m.key}" style="width:${s == null ? 0 : s * 10}%"></span></div>
          </div>`;
      }).join('');
      const notes = e.notes ? `<p class="hist-notes">"${esc(e.notes)}"</p>` : '';
      return `<li>
          <div class="hist-date"><b>${name}</b>${e.date === today ? `<span class="label">${shortDate(e.date)}</span>` : ''}</div>
          <div class="metrics">${metrics}</div>${notes}
        </li>`;
    }).join('');
  }

  // ── Hat headroom ───────────────────────────────────────────────────────────
  // Tall hats poke well above John's head. Measure how far
  // the equipped hat sticks up past the sprite (rotation included) and give
  // the hero that much top padding, so the sticky topbar never covers it.
  const BOB_PX = 6;          // theme.css .bob rises 6px
  const MIN_ROOM = 14;
  function fitHatRoom() {
    const hero = document.querySelector('.hero');
    const john = hero.querySelector('img.john');
    const hat = $('john-hat');
    let overhang = 0;
    if (!hat.classList.contains('hidden') && hat.complete && hat.naturalWidth && john.complete) {
      overhang = Math.max(0, john.getBoundingClientRect().top - hat.getBoundingClientRect().top);
    }
    // the topbar's own bottom margin already gives some room
    const topbar = document.querySelector('.topbar');
    const barGap = topbar ? parseFloat(getComputedStyle(topbar).marginBottom) || 0 : 0;
    const room = Math.max(MIN_ROOM, Math.ceil(overhang + BOB_PX + 4 - barGap));
    hero.style.setProperty('--hat-room', room + 'px');
  }

  // ── Boot ───────────────────────────────────────────────────────────────────
  function refreshAll() {
    renderStatus();
    renderHistory();
    const t = todaysCheckin();
    // unsaved picks from earlier today come back (over the saved check-in, if any)
    let draft = readDraft();
    if (draft && !draftDiffers(draft, t)) { clearDraft(); draft = null; }
    fillForm(draft || t);
    if (draft) flash($('checkin-notice'), "your picks from earlier are back! they're not saved yet, so hit save when you're ready.", 'sticky');
    renderSuggestion(t ? t.stress : null);
  }

  buildRatingGroups();
  JM.watchHat($('john-hat'), 'bust');
  $('john-hat').addEventListener('load', fitHatRoom);
  document.querySelector('.hero img.john').addEventListener('load', fitHatRoom);
  fitHatRoom();
  $('checkin-form').addEventListener('change', e => {
    syncPicks($('checkin-form'));
    const fs = e.target.closest('fieldset');
    if (fs) fs.classList.remove('is-missing');
    saveDraft();
  });
  $('checkin-notes').addEventListener('input', saveDraft);   // notes too, as you type
  $('checkin-form').addEventListener('submit', saveCheckin);
  refreshAll();

  // If the app stays open past midnight, roll over to the new day.
  window.addEventListener('focus', () => {
    if (localDate() !== today) { today = localDate(); refreshAll(); }
  });
  // Other windows writing check-ins (e.g. a second page instance).
  window.addEventListener('storage', e => {
    if (e.key === KEYS.questionnaires) { renderStatus(); renderHistory(); }
    if (e.key === KEYS.selectedHat) fitHatRoom();   // runs after watchHat re-applies it
  });
})();
