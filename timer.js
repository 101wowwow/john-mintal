/* Task timer window (timer.html?id=<card id>), opened from a task in the
   schedule's "doing" bucket. Counts up from when it opens; pause/resume, and
   "end task" closes it. Time is logged onto the task as card.timeSpent (whole
   seconds) in the schedule board in localStorage: on pause, on end/close and
   once a minute while running. Needs common.js (window.JM) loaded first. */
(function () {
  'use strict';

  const { KEYS, readJSON, writeJSON, ipc } = window.JM;
  const $ = id => document.getElementById(id);
  const cardId = new URLSearchParams(location.search).get('id') || '';

  // ── Board access (always re-read before writing, so we never clobber edits
  //    made on the schedule page meanwhile) ─────────────────────────────────
  function readBoard() {
    const b = readJSON(KEYS.board, null);
    return b && Array.isArray(b.buckets) ? b : null;
  }
  function findCard(board) {
    for (const bucket of board.buckets) {
      const card = bucket && Array.isArray(bucket.cards) && bucket.cards.find(c => c && c.id === cardId);
      if (card) return card;
    }
    return null;
  }
  const secondsOf = card => Math.max(0, Math.floor(Number(card && card.timeSpent) || 0));

  // ── Timer state ────────────────────────────────────────────────────────────
  let running = true;
  let segStart = Date.now();          // when the current running stretch began
  let banked = 0;                     // ms from finished stretches this session
  let savedMs = 0;                    // ms of this session already written to the task
  let storedSec = 0;                  // task's timeSpent as last read/written
  let taskTitle = '';
  let closing = false;

  const elapsed = () => banked + (running ? Date.now() - segStart : 0);

  /** Write any not-yet-logged whole seconds onto the task. */
  function flush() {
    const deltaSec = Math.floor((elapsed() - savedMs) / 1000);
    if (deltaSec <= 0) return;
    const board = readBoard();
    const card = board && findCard(board);
    if (!card) return;                // task was deleted: nowhere to log it
    card.timeSpent = secondsOf(card) + deltaSec;
    if (writeJSON(KEYS.board, board)) {
      savedMs += deltaSec * 1000;
      storedSec = card.timeSpent;
    }
  }

  // ── Display ────────────────────────────────────────────────────────────────
  const pad = n => String(n).padStart(2, '0');
  function clockText(ms) {
    const s = Math.floor(ms / 1000);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    return h ? `${h}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
  }
  function spentText(sec) {
    if (sec < 60) return `${sec}s`;
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
    return h ? `${h}h ${pad(m)}m` : `${m}m`;
  }

  function showTask() {
    const board = readBoard();
    const card = board && findCard(board);
    const desc = $('task-desc');
    if (!card) {
      taskTitle = 'task not found';
      $('task-title').textContent = 'this task is gone';
      desc.textContent = 'it was deleted from your schedule, so this time won\'t be saved anywhere.';
      desc.classList.add('is-empty');
      return;
    }
    taskTitle = card.title || 'untitled task';
    storedSec = secondsOf(card);
    $('task-title').textContent = taskTitle;
    $('task-title').title = taskTitle;
    desc.textContent = card.desc || 'no description';
    desc.classList.toggle('is-empty', !card.desc);
  }

  function tick() {
    const ms = elapsed();
    const text = clockText(ms);
    const el = $('time');
    if (el.textContent !== text) {
      el.textContent = text;
      el.classList.toggle('is-long', ms >= 3600 * 1000);
    }
    const total = storedSec + Math.floor((ms - savedMs) / 1000);
    $('total').textContent = total > 0 ? `total ${spentText(total)}` : '';
    document.title = `${text} · ${taskTitle}`;
  }

  function renderState() {
    document.body.classList.toggle('is-paused', !running);
    const state = $('state');
    state.textContent = running ? 'running' : 'paused';
    state.classList.toggle('chip--paused', !running);
    const btn = $('pause');
    btn.classList.toggle('btn--peach', running);
    btn.classList.toggle('btn--mint', !running);
    btn.querySelector('use').setAttribute('href', running ? '#i-pause' : '#i-play');
    btn.querySelector('span').textContent = running ? 'pause' : 'resume';
    btn.title = running ? 'Pause (space)' : 'Resume (space)';
  }

  // ── Actions ────────────────────────────────────────────────────────────────
  function togglePause() {
    if (running) {
      banked += Date.now() - segStart;
      running = false;
      flush();
    } else {
      segStart = Date.now();
      running = true;
    }
    renderState();
    tick();
  }

  /** Back to 0:00. Time this session already logged onto the task is taken
      off again, so a reset session doesn't count. Keeps running/paused as is. */
  function resetTimer() {
    const loggedSec = Math.floor(savedMs / 1000);
    if (loggedSec > 0) {
      const board = readBoard();
      const card = board && findCard(board);
      if (card) {
        card.timeSpent = Math.max(0, secondsOf(card) - loggedSec);
        if (writeJSON(KEYS.board, board)) storedSec = card.timeSpent;
      }
    }
    banked = 0;
    savedMs = 0;
    segStart = Date.now();
    tick();
  }

  // reset: tap twice (first tap arms it for 3 seconds)
  const resetBtn = $('reset');
  let resetTimerId = null;
  function disarmReset() {
    clearTimeout(resetTimerId);
    resetBtn.classList.remove('is-armed');
    resetBtn.querySelector('span').textContent = 'reset';
  }
  resetBtn.addEventListener('click', () => {
    if (!resetBtn.classList.contains('is-armed')) {
      resetBtn.classList.add('is-armed');
      resetBtn.querySelector('span').textContent = 'sure?';
      resetTimerId = setTimeout(disarmReset, 3000);
      return;
    }
    disarmReset();
    resetTimer();
  });

  function endTask() {
    if (closing) return;
    closing = true;
    if (running) { banked += Date.now() - segStart; running = false; }
    flush();
    if (ipc) ipc.send('timer-window-close');
    else window.close();
  }

  $('pause').addEventListener('click', togglePause);
  $('end').addEventListener('click', endTask);
  $('close').addEventListener('click', endTask);
  document.addEventListener('keydown', e => {
    if (e.code === 'Space' && !e.repeat && !e.target.closest('button')) { e.preventDefault(); togglePause(); }
  });

  // Closed some other way (Alt+F4, app quitting): still log the time.
  window.addEventListener('beforeunload', () => {
    if (closing) return;
    if (running) { banked += Date.now() - segStart; running = false; }
    flush();
  });

  // Title/description edits on the schedule page show up here.
  window.addEventListener('storage', e => {
    if (e.key === KEYS.board) { showTask(); tick(); }
  });

  showTask();
  renderState();
  tick();
  setInterval(tick, 250);
  setInterval(() => { if (running) flush(); }, 60 * 1000);
})();
