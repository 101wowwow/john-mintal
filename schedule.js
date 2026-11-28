/* Schedule board: Trello-style buckets holding tasks. Tasks have a title,
   description, due date (+ optional time) and custom labels, and can be
   dragged between buckets; buckets can be dragged to reorder them.
   Needs common.js (window.JM) loaded first.

   Stored in localStorage under KEYS.board:
     { version: 1,
       labels:  [{ id, name, color }],
       buckets: [{ id, name, cards: [{ id, title, desc, due, time, done, labels: [labelId], timeSpent, createdAt }] }] }
   due  = local 'YYYY-MM-DD' or ''      time = 'HH:MM' (24h) or ''
   timeSpent = whole seconds logged by the task timer (timer.html adds to it)
   (due + time are what a future "agenda" view will sort a day's tasks by.) */
(function () {
  'use strict';

  const { KEYS, esc, readJSON, writeJSON, localDate, parseLocalDate, daysBetween } = window.JM;
  const $ = id => document.getElementById(id);

  // Label colors on offer (a custom color picker sits after these).
  const PALETTE = [
    '#9fe08c', '#4f9c45', '#a8dcff', '#4f8fc0', '#b79cff', '#7a5cc4',
    '#ff86b8', '#c2477e', '#ffc891', '#f0954a', '#ffe066', '#e0565b',
  ];
  const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const TIME_RE = /^\d{2}:\d{2}$/;
  const COLOR_RE = /^#[0-9a-f]{6}$/i;

  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');

  // ── Storage ────────────────────────────────────────────────────────────────
  function newCard(title, extra) {
    return { id: uid(), title, desc: '', due: '', time: '', done: false, labels: [],
             createdAt: new Date().toISOString(), ...extra };
  }
  function defaultBoard() {
    const labels = [
      { id: uid(), name: 'school',    color: '#a8dcff' },
      { id: uid(), name: 'work',      color: '#ffc891' },
      { id: uid(), name: 'fun',       color: '#ff86b8' },
      { id: uid(), name: 'self-care', color: '#9fe08c' },
      { id: uid(), name: 'urgent',    color: '#e0565b' },
    ];
    const hello = newCard("drag me into 'doing'!", {
      desc: 'click a task to change its title, description, due date and labels.',
      due: localDate(),
      labels: [labels[2].id],
    });
    return {
      version: 1,
      labels,
      buckets: [
        { id: uid(), name: 'to do', cards: [hello] },
        { id: uid(), name: 'doing', cards: [] },
        { id: uid(), name: 'done',  cards: [] },
      ],
    };
  }
  /** Validate whatever is stored; anything malformed is dropped, never thrown on. */
  function normalize(raw) {
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.buckets)) return defaultBoard();
    const labels = (Array.isArray(raw.labels) ? raw.labels : [])
      .filter(l => l && typeof l.id === 'string')
      .map(l => ({ id: l.id, name: str(l.name, 40), color: COLOR_RE.test(l.color) ? l.color.toLowerCase() : PALETTE[0] }));
    const labelIds = new Set(labels.map(l => l.id));
    const seen = new Set();
    const fresh = x => x && typeof x.id === 'string' && !seen.has(x.id) && seen.add(x.id);
    const buckets = raw.buckets.filter(fresh).map(b => ({
      id: b.id,
      name: str(b.name, 60) || 'untitled',
      cards: (Array.isArray(b.cards) ? b.cards : []).filter(fresh).map(c => {
        const due = DATE_RE.test(c.due) ? c.due : '';
        return {
          id: c.id,
          title: str(c.title, 200) || 'untitled task',
          desc: str(c.desc, 4000),
          due,
          time: due && TIME_RE.test(c.time) ? c.time : '',
          done: !!c.done,
          labels: (Array.isArray(c.labels) ? c.labels : []).filter(id => labelIds.has(id)),
          timeSpent: Number(c.timeSpent) > 0 ? Math.floor(Number(c.timeSpent)) : 0,
          createdAt: str(c.createdAt, 40) || new Date().toISOString(),
        };
      }),
    }));
    return { version: 1, labels, buckets };
  }
  function load() {
    const raw = readJSON(KEYS.board, null);
    const b = normalize(raw);
    if (!raw) writeJSON(KEYS.board, b);       // first visit: keep the starter board
    return b;
  }
  let board = load();
  function save() {
    if (!writeJSON(KEYS.board, board)) console.warn('[schedule] could not save the board');
  }

  const findBucket = id => board.buckets.find(b => b.id === id);
  const labelById = id => board.labels.find(l => l.id === id);
  function findCard(id) {
    for (const bucket of board.buckets) {
      const index = bucket.cards.findIndex(c => c.id === id);
      if (index >= 0) return { bucket, card: bucket.cards[index], index };
    }
    return null;
  }

  // ── Colors + dates ─────────────────────────────────────────────────────────
  /** Ink or white, whichever reads better on a label color. */
  function textOn(hex) {
    const n = parseInt(hex.slice(1), 16);
    const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(v => {
      v /= 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    const L = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const INK_L = 0.0344;                                  // --ink #1d3a28
    return (L + 0.05) / (INK_L + 0.05) >= 1.05 / (L + 0.05) ? 'var(--ink)' : '#fff';
  }
  // colors are validated hex, so this is safe inside a style attribute
  const labelStyle = l => `--c:${l.color};--fg:${textOn(l.color)}`;

  function fmtTime(t) {
    const [h, m] = t.split(':').map(Number);
    return `${((h + 11) % 12) + 1}${m ? ':' + String(m).padStart(2, '0') : ''}${h < 12 ? 'am' : 'pm'}`;
  }
  /** Badge text + state: done | late | today | soon (tomorrow) | later. */
  function dueInfo(card, now) {
    if (!card.due) return null;
    now = now || new Date();
    const diff = daysBetween(localDate(now), card.due);    // >0 = in the future
    let state;
    if (card.done) state = 'done';
    else if (diff < 0) state = 'late';
    else if (diff === 0) {
      state = 'today';
      if (card.time) {
        const [h, m] = card.time.split(':').map(Number);
        if (now.getHours() * 60 + now.getMinutes() > h * 60 + m) state = 'late';
      }
    } else state = diff === 1 ? 'soon' : 'later';

    const d = parseLocalDate(card.due);
    let text = diff === 0 ? 'today' : diff === 1 ? 'tmrw' : diff === -1 ? 'yesterday'
      : `${MONTHS[d.getMonth()]} ${d.getDate()}${d.getFullYear() !== now.getFullYear() ? " '" + String(d.getFullYear()).slice(2) : ''}`;
    if (card.time) text += ' ' + fmtTime(card.time);
    const full = `${DAYS[d.getDay()]} ${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}${card.time ? ' at ' + fmtTime(card.time) : ''}`;
    return { state, text, full };
  }

  // ── Board rendering ────────────────────────────────────────────────────────
  const boardEl = $('board');

  /** Tasks in the "doing" bucket get a "start timer" button. */
  const isDoing = bucket => bucket.name.trim().toLowerCase() === 'doing';

  function fmtSpent(sec) {
    if (sec < 60) return `${sec}s`;
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
    return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`;
  }

  function cardHTML(card, bucket) {
    const labels = card.labels.map(labelById).filter(Boolean);
    const due = dueInfo(card);
    const timerBtn = isDoing(bucket)
      ? '<button type="button" class="timer-btn" data-timer title="open a timer for this task"><svg class="ico ico--tiny"><use href="#i-play" /></svg>start timer</button>'
      : '';
    const labelsHTML = labels.length
      ? `<div class="card-labels">${labels.map(l => `<span class="lbl" style="${labelStyle(l)}" title="${esc(l.name)}">${esc(l.name)}</span>`).join('')}</div>`
      : '';
    // labels on the left, the timer button pinned to the top-right corner
    const top = timerBtn ? `<div class="card-top">${labelsHTML || '<div class="card-labels"></div>'}${timerBtn}</div>` : labelsHTML;
    const spent = card.timeSpent
      ? `<span class="spent" title="time spent on this task: ${fmtSpent(card.timeSpent)}"><svg class="ico ico--tiny"><use href="#i-hourglass" /></svg>${fmtSpent(card.timeSpent)}</span>`
      : '';
    const descIcon = card.desc
      ? '<svg class="ico ico--xs" role="img" aria-label="has a description"><title>has a description</title><use href="#i-desc" /></svg>'
      : '';
    const dueBadge = due
      ? `<button type="button" class="due due--${due.state}" data-due title="due ${esc(due.full)}. click to mark ${card.done ? 'not done' : 'done'}"><svg class="ico ico--tiny"><use href="#i-${due.state === 'done' ? 'check' : 'clock'}" /></svg><span class="t">${esc(due.text)}</span></button>`
      : '';
    return `<div class="card${card.done ? ' is-done' : ''}" draggable="true" tabindex="0" role="button" data-card="${esc(card.id)}">` +
      `${top}<div class="card-title">${esc(card.title)}</div><div class="card-foot">${descIcon}${spent}${dueBadge}</div></div>`;
  }

  const X_ICON = '<svg class="ico ico--tiny"><use href="#i-x" /></svg>';
  const ADD_CARD_BTN = '<button type="button" class="add-card" data-add-card><svg class="ico ico--xs"><use href="#i-plus" /></svg>add a task</button>';
  const nameBtnHTML = b => `<button type="button" class="bucket-name" data-rename title="rename">${esc(b.name)}</button>`;

  function bucketHTML(b) {
    return `<section class="bucket" data-bucket="${esc(b.id)}">
      <header class="bucket-head" draggable="true" title="drag to move this bucket">
        ${nameBtnHTML(b)}
        <span class="bucket-count" title="${b.cards.length} task${b.cards.length === 1 ? '' : 's'}">${b.cards.length}</span>
        <button type="button" class="flat-btn" data-del-bucket title="delete bucket">${X_ICON}</button>
      </header>
      <div class="card-list">${b.cards.map(c => cardHTML(c, b)).join('')}</div>
      <div class="bucket-foot">${ADD_CARD_BTN}</div>
    </section>`;
  }

  const bucketEl = id => boardEl.querySelector(`.bucket[data-bucket="${CSS.escape(id)}"]`);

  function render() {
    // keep each bucket's scroll spot and any half-typed new task
    const scrolls = {};
    boardEl.querySelectorAll('.bucket').forEach(el => { scrolls[el.dataset.bucket] = el.querySelector('.card-list').scrollTop; });
    const ta = boardEl.querySelector('.composer textarea');
    const pending = ta ? ta.value : '';
    const hadFocus = !!ta && document.activeElement === ta;

    boardEl.innerHTML = board.buckets.map(bucketHTML).join('') +
      '<button type="button" class="bucket-add" data-add-bucket><svg class="ico ico--xs"><use href="#i-plus" /></svg>add a bucket</button>' +
      '<div class="board-end"></div>';

    boardEl.querySelectorAll('.bucket').forEach(el => {
      const top = scrolls[el.dataset.bucket];
      if (top) el.querySelector('.card-list').scrollTop = top;
    });
    if (composer) openComposer(composer, pending, hadFocus);
  }

  // ── New-task composer (inline, at the bottom of a bucket) ─────────────────
  let composer = null;                  // id of the bucket it's open in

  function openComposer(bucketId, text, focus) {
    const el = bucketEl(bucketId);
    if (!el) { composer = null; return; }
    composer = bucketId;
    const foot = el.querySelector('.bucket-foot');
    foot.innerHTML = `<div class="composer">
        <textarea rows="2" maxlength="200" placeholder="what needs doing?" aria-label="New task title"></textarea>
        <div class="composer-actions">
          <button type="button" class="btn btn--sm btn--mint" data-composer-add>add task</button>
          <button type="button" class="flat-btn" data-composer-cancel title="cancel (esc)"><svg class="ico ico--tiny"><use href="#i-x" /></svg></button>
        </div>
      </div>`;
    const ta = foot.querySelector('textarea');
    ta.value = text || '';
    ta.addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); addFromComposer(); }
      else if (e.key === 'Escape') { e.preventDefault(); closeComposer(); }
    });
    ta.addEventListener('blur', () => setTimeout(() => {
      // clicking away from an empty composer closes it (like Trello)
      if (composer === bucketId && !foot.contains(document.activeElement) && !ta.value.trim()) closeComposer();
    }, 0));
    if (focus) {
      ta.focus();
      el.querySelector('.card-list').scrollTop = 1e6;
    }
  }
  /** Swap the composer back to its button in place (no full redraw, so the
      click that blurred it still lands on whatever was clicked). */
  function closeComposer() {
    const el = composer && bucketEl(composer);
    composer = null;
    if (el) el.querySelector('.bucket-foot').innerHTML = ADD_CARD_BTN;
  }
  function addFromComposer() {
    const ta = boardEl.querySelector('.composer textarea');
    const bucket = composer && findBucket(composer);
    if (!ta || !bucket) return;
    const title = ta.value.trim().replace(/\s+/g, ' ');
    if (!title) { ta.focus(); return; }
    bucket.cards.push(newCard(title));
    save();
    ta.value = '';
    render();                           // reopens the composer, focused, ready for the next one
    const list = bucketEl(bucket.id).querySelector('.card-list');
    list.scrollTop = list.scrollHeight;
  }

  // ── Buckets: add / rename / delete ─────────────────────────────────────────
  function addBucket() {
    const b = { id: uid(), name: 'new bucket', cards: [] };
    board.buckets.push(b);
    save();
    composer = null;
    render();
    boardEl.scrollLeft = boardEl.scrollWidth;
    startRename(b.id);
  }

  function startRename(bucketId) {
    const b = findBucket(bucketId);
    const el = bucketEl(bucketId);
    if (!b || !el) return;
    const head = el.querySelector('.bucket-head');
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'bucket-name-input';
    input.maxLength = 60;
    input.value = b.name;
    input.setAttribute('aria-label', 'Bucket name');
    head.draggable = false;             // so you can select text in the field
    el.querySelector('.bucket-name').replaceWith(input);
    input.focus();
    input.select();
    let finished = false;
    const finish = commit => {
      if (finished) return;
      finished = true;
      const name = input.value.trim().replace(/\s+/g, ' ');
      const now = findBucket(bucketId) || b;     // the board may have been reloaded meanwhile
      if (commit && name && name !== now.name) {
        now.name = name;
        save();
        render();                       // "doing" decides which tasks get a timer button
        return;
      }
      // swap the button back in place, so a click elsewhere isn't swallowed
      head.draggable = true;
      if (input.isConnected) input.outerHTML = nameBtnHTML(now);
    };
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    });
    input.addEventListener('blur', () => finish(true));
  }

  function deleteBucket(btn, bucketId) {
    const b = findBucket(bucketId);
    if (!b) return;
    // a bucket with tasks in it needs a second tap
    if (b.cards.length && !btn.classList.contains('is-armed')) {
      btn.classList.add('is-armed');
      btn.textContent = 'sure?';
      btn.title = `delete "${b.name}" and its ${b.cards.length} task${b.cards.length === 1 ? '' : 's'}`;
      setTimeout(() => { btn.classList.remove('is-armed'); btn.innerHTML = X_ICON; btn.title = 'delete bucket'; }, 3000);
      return;
    }
    board.buckets = board.buckets.filter(x => x.id !== bucketId);
    if (composer === bucketId) composer = null;
    save();
    render();
  }

  // ── Board clicks ───────────────────────────────────────────────────────────
  boardEl.addEventListener('click', e => {
    const t = e.target;
    if (t.closest('[data-add-bucket]')) { addBucket(); return; }

    const bucket = t.closest('.bucket');
    const bucketId = bucket && bucket.dataset.bucket;
    if (t.closest('[data-rename]')) { startRename(bucketId); return; }
    const del = t.closest('[data-del-bucket]');
    if (del) { deleteBucket(del, bucketId); return; }
    if (t.closest('[data-add-card]')) { closeComposer(); openComposer(bucketId, '', true); return; }
    if (t.closest('[data-composer-add]')) { addFromComposer(); return; }
    if (t.closest('[data-composer-cancel]')) { closeComposer(); return; }

    const card = t.closest('.card');
    if (!card) return;
    if (t.closest('[data-timer]')) {
      if (JM.ipc) JM.ipc.send('open-task-timer', card.dataset.card);
      return;
    }
    if (t.closest('[data-due]')) {
      const f = findCard(card.dataset.card);
      if (f) { f.card.done = !f.card.done; save(); render(); }
      return;
    }
    openEditor(card.dataset.card);
  });
  boardEl.addEventListener('keydown', e => {
    const card = e.target.classList && e.target.classList.contains('card') ? e.target : null;
    if (card && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openEditor(card.dataset.card); }
  });

  // Plain mouse wheel scrolls the board sideways, unless a bucket's own list can scroll.
  boardEl.addEventListener('wheel', e => {
    if (e.ctrlKey || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
    const list = e.target.closest('.card-list');
    if (list && list.scrollHeight > list.clientHeight) return;
    if (e.target.closest('textarea')) return;
    boardEl.scrollLeft += e.deltaY;
    e.preventDefault();
  }, { passive: false });

  // ── Drag and drop ──────────────────────────────────────────────────────────
  // The dragged element is hidden and a dashed placeholder marks where it will
  // land. The model only changes on drop; a cancelled drag just re-renders.
  const DRAG_TYPE = 'application/x-jm-schedule';
  let drag = null;                      // { kind: 'card' | 'bucket', id, el, ph }

  function placeholder(cls, height) {
    const ph = document.createElement('div');
    ph.className = cls;
    ph.style.height = height + 'px';
    return ph;
  }

  boardEl.addEventListener('dragstart', e => {
    const card = e.target.closest && e.target.closest('.card');
    const head = !card && e.target.closest && e.target.closest('.bucket-head');
    if (!card && !head) return;
    composer = null;
    let el;
    if (card) {
      el = card;
      drag = { kind: 'card', id: card.dataset.card, el, ph: placeholder('card-ph', card.offsetHeight) };
    } else {
      el = head.closest('.bucket');
      drag = { kind: 'bucket', id: el.dataset.bucket, el, ph: placeholder('bucket-ph', el.offsetHeight) };
      const r = el.getBoundingClientRect();
      e.dataTransfer.setDragImage(el, e.clientX - r.left, e.clientY - r.top);
    }
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData(DRAG_TYPE, drag.id);
    el.addEventListener('dragend', endDrag, { once: true });
    // hide the original only after the browser has taken its drag picture
    setTimeout(() => {
      if (!drag || drag.el !== el) return;
      el.after(drag.ph);
      el.classList.add('is-dragging');
      document.body.classList.add('is-dragging');
    }, 0);
  });

  function edgeScroll(el, pos, axis) {
    const r = el.getBoundingClientRect();
    const lo = axis === 'x' ? r.left : r.top;
    const hi = axis === 'x' ? r.right : r.bottom;
    const ZONE = 36, STEP = 14;
    const d = pos < lo + ZONE ? -STEP : pos > hi - ZONE ? STEP : 0;
    if (!d) return;
    if (axis === 'x') el.scrollLeft += d; else el.scrollTop += d;
  }

  /** First visible element in `items` whose middle is past `pos`, or null. */
  function firstPast(items, pos, axis) {
    for (const el of items) {
      if (el.classList.contains('is-dragging')) continue;
      const r = el.getBoundingClientRect();
      const mid = axis === 'x' ? r.left + r.width / 2 : r.top + r.height / 2;
      if (pos < mid) return el;
    }
    return null;
  }

  boardEl.addEventListener('dragover', e => {
    if (!drag) return;                  // ignore files etc. dragged in from outside
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    edgeScroll(boardEl, e.clientX, 'x');
    const ph = drag.ph;

    if (drag.kind === 'card') {
      const bucket = e.target.closest('.bucket');
      if (!bucket) return;              // over a gap: leave the placeholder where it is
      const list = bucket.querySelector('.card-list');
      edgeScroll(list, e.clientY, 'y');
      const before = firstPast(list.querySelectorAll('.card'), e.clientY, 'y');
      if (before) { if (ph.nextElementSibling !== before) list.insertBefore(ph, before); }
      else if (list.lastElementChild !== ph) list.appendChild(ph);
    } else {
      const before = firstPast(boardEl.querySelectorAll('.bucket'), e.clientX, 'x') || boardEl.querySelector('.bucket-add');
      if (before && ph.nextElementSibling !== before) boardEl.insertBefore(ph, before);
    }
  });

  boardEl.addEventListener('drop', e => {
    if (!drag) return;
    e.preventDefault();
    const { kind, id, ph } = drag;
    if (ph.isConnected) {
      if (kind === 'card') {
        const list = ph.parentElement;
        const target = findBucket(list.closest('.bucket').dataset.bucket);
        const from = findCard(id);
        if (target && from) {
          // index among the cards that stay put, i.e. after removing the dragged one
          let index = 0;
          for (let n = ph.previousElementSibling; n; n = n.previousElementSibling) {
            if (n.classList.contains('card') && !n.classList.contains('is-dragging')) index++;
          }
          from.bucket.cards.splice(from.index, 1);
          target.cards.splice(index, 0, from.card);
          save();
        }
      } else {
        const from = board.buckets.findIndex(b => b.id === id);
        if (from >= 0) {
          let index = 0;
          for (let n = ph.previousElementSibling; n; n = n.previousElementSibling) {
            if (n.classList.contains('bucket') && !n.classList.contains('is-dragging')) index++;
          }
          const [moved] = board.buckets.splice(from, 1);
          board.buckets.splice(index, 0, moved);
          save();
        }
      }
    }
    endDrag();
  });

  function endDrag() {
    if (!drag) return;
    drag = null;
    document.body.classList.remove('is-dragging');
    render();
  }

  // ── Task editor dialog ─────────────────────────────────────────────────────
  const cardDlg = $('card-dialog');
  const labelsDlg = $('labels-dialog');
  let editingId = null;
  let originalTitle = '';

  function editing() { return editingId ? findCard(editingId) : null; }

  /** Apply a change to the open task, save, and redraw the board behind the dialog. */
  function updateCard(fn) {
    const f = editing();
    if (!f) return;
    fn(f.card, f);
    save();
    render();
  }

  function renderEditorLabels() {
    const f = editing();
    if (!f) return;
    $('card-labels').innerHTML = board.labels.length
      ? board.labels.map(l => {
          const on = f.card.labels.includes(l.id);
          return `<button type="button" class="lbl-pick${on ? ' is-on' : ''}" style="${labelStyle(l)}" data-pick="${esc(l.id)}" aria-pressed="${on}" title="${on ? 'remove' : 'add'} label">` +
            `<svg class="ico ico--tiny"><use href="#i-check" /></svg><span>${esc(l.name) || '&nbsp;&nbsp;&nbsp;&nbsp;'}</span></button>`;
        }).join('')
      : '<p class="empty">no labels yet. hit "edit labels" to make some.</p>';
  }

  function renderEditorBuckets() {
    const f = editing();
    if (!f) return;
    $('card-bucket').innerHTML = board.buckets
      .map(b => `<option value="${esc(b.id)}"${b.id === f.bucket.id ? ' selected' : ''}>${esc(b.name)}</option>`).join('');
  }

  function openEditor(cardId) {
    const f = findCard(cardId);
    if (!f) return;
    composer = null;
    editingId = cardId;
    originalTitle = f.card.title;
    $('card-title').value = f.card.title;
    $('card-desc').value = f.card.desc;
    $('card-due').value = f.card.due;
    $('card-time').value = f.card.time;
    $('card-done').checked = f.card.done;
    disarmDelete();
    renderEditorBuckets();
    renderEditorLabels();
    showDialog(cardDlg);
    $('card-title').blur();             // don't land in the title with the caret on open
  }

  $('card-title').addEventListener('input', e => updateCard(c => { c.title = e.target.value.slice(0, 200); }));
  // leaving the title blank puts the old one back (also done on close)
  $('card-title').addEventListener('change', e => updateCard(c => {
    c.title = c.title.trim().replace(/\s+/g, ' ') || originalTitle || 'untitled task';
    e.target.value = c.title;
  }));
  $('card-desc').addEventListener('input', e => updateCard(c => { c.desc = e.target.value.slice(0, 4000); }));
  $('card-done').addEventListener('change', e => updateCard(c => { c.done = e.target.checked; }));
  $('card-due').addEventListener('change', e => updateCard(c => {
    c.due = DATE_RE.test(e.target.value) ? e.target.value : '';
    if (!c.due) { c.time = ''; $('card-time').value = ''; }
  }));
  $('card-time').addEventListener('change', e => updateCard(c => {
    c.time = TIME_RE.test(e.target.value) ? e.target.value : '';
    if (c.time && !c.due) { c.due = localDate(); $('card-due').value = c.due; }   // a time alone means today
  }));
  $('card-due-clear').addEventListener('click', () => updateCard(c => {
    c.due = ''; c.time = '';
    $('card-due').value = ''; $('card-time').value = '';
  }));
  $('card-bucket').addEventListener('change', e => updateCard((c, f) => {
    const to = findBucket(e.target.value);
    if (!to || to === f.bucket) return;
    f.bucket.cards.splice(f.index, 1);
    to.cards.push(c);
  }));
  $('card-labels').addEventListener('click', e => {
    const pick = e.target.closest('[data-pick]');
    if (!pick) return;
    const id = pick.dataset.pick;
    updateCard(c => { c.labels = c.labels.includes(id) ? c.labels.filter(x => x !== id) : [...c.labels, id]; });
    renderEditorLabels();
    const again = $('card-labels').querySelector(`[data-pick="${CSS.escape(id)}"]`);
    if (again) again.focus();
  });
  $('card-edit-labels').addEventListener('click', openLabels);

  // delete: tap twice
  const delBtn = $('card-delete');
  let delTimer = null;
  function disarmDelete() {
    clearTimeout(delTimer);
    delBtn.dataset.armed = '';
    delBtn.textContent = 'delete task';
  }
  delBtn.addEventListener('click', () => {
    if (!delBtn.dataset.armed) {
      delBtn.dataset.armed = '1';
      delBtn.textContent = 'tap again!';
      delTimer = setTimeout(disarmDelete, 3000);
      return;
    }
    disarmDelete();
    const f = editing();
    if (f) { f.bucket.cards.splice(f.index, 1); save(); }
    editingId = null;
    cardDlg.close();
    render();
  });

  cardDlg.addEventListener('close', () => {
    const f = editing();
    if (f) {
      const title = f.card.title.trim().replace(/\s+/g, ' ');
      f.card.title = title || originalTitle || 'untitled task';
      save();
    }
    editingId = null;
    disarmDelete();
    render();
  });

  // ── Label manager dialog ───────────────────────────────────────────────────
  let openSwatch = null;                // label whose color palette is showing

  function paletteHTML(l) {
    const custom = !PALETTE.includes(l.color);
    return `<div class="palette">${PALETTE.map(c =>
        `<button type="button" class="sw${c === l.color ? ' is-on' : ''}" style="--c:${c}" data-color="${c}" title="${c}" aria-label="color ${c}"></button>`).join('')}` +
      `<label class="sw sw--custom${custom ? ' is-on' : ''}" title="pick any color"><input type="color" value="${l.color}" data-custom-color aria-label="custom color" /></label></div>`;
  }

  function renderLabelList() {
    $('label-list').innerHTML = board.labels.length
      ? board.labels.map(l => `<li data-label="${esc(l.id)}">
          <div class="label-row">
            <button type="button" class="swatch" style="--c:${l.color}" data-swatch aria-expanded="${openSwatch === l.id}" title="change color"></button>
            <input type="text" value="${esc(l.name)}" maxlength="40" placeholder="(no name)" data-label-name aria-label="Label name" />
            <button type="button" class="flat-btn" data-del-label title="delete label">${X_ICON}</button>
          </div>
          ${openSwatch === l.id ? paletteHTML(l) : ''}
        </li>`).join('')
      : '<li><p class="empty">no labels yet. make one below!</p></li>';
  }

  /** Something about the labels changed: save + redraw everything that shows them. */
  function labelsChanged() {
    save();
    render();
    renderEditorLabels();
  }

  function openLabels() {
    composer = null;
    openSwatch = null;
    renderLabelList();
    showDialog(labelsDlg);
  }
  $('open-labels').addEventListener('click', openLabels);

  const labelList = $('label-list');
  const labelOf = el => { const li = el.closest('li[data-label]'); return li && labelById(li.dataset.label); };

  labelList.addEventListener('click', e => {
    const t = e.target;
    const l = labelOf(t);
    if (!l) return;
    if (t.closest('[data-swatch]')) {
      openSwatch = openSwatch === l.id ? null : l.id;
      renderLabelList();
      const sw = labelList.querySelector(`li[data-label="${CSS.escape(l.id)}"] [data-swatch]`);
      if (sw) sw.focus();
      return;
    }
    const color = t.closest('[data-color]');
    if (color) {
      l.color = color.dataset.color;
      labelsChanged();
      renderLabelList();
      const again = labelList.querySelector(`li[data-label="${CSS.escape(l.id)}"] [data-color="${l.color}"]`);
      if (again) again.focus();
      return;
    }
    const del = t.closest('[data-del-label]');
    if (del) {
      const uses = board.buckets.reduce((n, b) => n + b.cards.filter(c => c.labels.includes(l.id)).length, 0);
      if (uses && !del.classList.contains('is-armed')) {
        del.classList.add('is-armed');
        del.textContent = 'sure?';
        del.title = `remove "${l.name || 'this label'}" from ${uses} task${uses === 1 ? '' : 's'}`;
        setTimeout(() => { del.classList.remove('is-armed'); del.innerHTML = X_ICON; del.title = 'delete label'; }, 3000);
        return;
      }
      board.labels = board.labels.filter(x => x.id !== l.id);
      board.buckets.forEach(b => b.cards.forEach(c => { c.labels = c.labels.filter(id => id !== l.id); }));
      if (openSwatch === l.id) openSwatch = null;
      labelsChanged();
      renderLabelList();
    }
  });
  labelList.addEventListener('input', e => {
    const l = labelOf(e.target);
    if (!l) return;
    if (e.target.matches('[data-label-name]')) {
      l.name = e.target.value.slice(0, 40);
      labelsChanged();
    } else if (e.target.matches('[data-custom-color]') && COLOR_RE.test(e.target.value)) {
      // live preview while the picker is open; the list itself redraws on 'change'
      l.color = e.target.value.toLowerCase();
      e.target.closest('li').querySelector('[data-swatch]').style.setProperty('--c', l.color);
      labelsChanged();
    }
  });
  labelList.addEventListener('change', e => {
    if (e.target.matches('[data-custom-color]')) renderLabelList();
    if (e.target.matches('[data-label-name]')) {
      const l = labelOf(e.target);
      if (l) { l.name = l.name.trim().replace(/\s+/g, ' '); e.target.value = l.name; labelsChanged(); }
    }
  });

  $('label-add').addEventListener('click', () => {
    const used = new Set(board.labels.map(l => l.color));
    const color = PALETTE.find(c => !used.has(c)) || PALETTE[board.labels.length % PALETTE.length];
    const l = { id: uid(), name: '', color };
    board.labels.push(l);
    labelsChanged();
    renderLabelList();
    const input = labelList.querySelector(`li[data-label="${CSS.escape(l.id)}"] [data-label-name]`);
    if (input) { input.focus(); input.scrollIntoView({ block: 'nearest' }); }
  });

  labelsDlg.addEventListener('close', () => {
    openSwatch = null;
    renderEditorLabels();
  });

  // ── Dialog plumbing ────────────────────────────────────────────────────────
  // (schedule.css switches the window-drag top bar off while one is open.)
  function showDialog(dlg) {
    if (!dlg.open) dlg.showModal();
  }
  [cardDlg, labelsDlg].forEach(dlg => {
    dlg.addEventListener('click', e => { if (e.target.closest('[data-close]')) dlg.close(); });
    // click on the dimmed backdrop closes (only if the press started there too,
    // so dragging a text selection out of a field doesn't)
    const outside = e => {
      const r = dlg.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let downOutside = false;
    dlg.addEventListener('mousedown', e => { downOutside = outside(e); });
    dlg.addEventListener('click', e => { if (downOutside && outside(e)) dlg.close(); });
  });

  // ── Keep due badges current ────────────────────────────────────────────────
  // "today" turns "late" once its time passes, and the day rolls over at midnight.
  const busy = () => drag || boardEl.querySelector('.bucket-name-input');
  setInterval(() => { if (!busy()) render(); }, 60 * 1000);
  window.addEventListener('focus', () => { if (!busy()) render(); });
  // The timer window writes logged time into the board. Always take the new
  // data (lookups go by id, so open dialogs keep working), or our next save
  // would overwrite it; only the redraw waits while something is mid-edit.
  window.addEventListener('storage', e => {
    if (e.key !== KEYS.board) return;
    board = load();
    if (!busy()) render();
    if (cardDlg.open) { renderEditorBuckets(); renderEditorLabels(); }
  });

  render();
})();
