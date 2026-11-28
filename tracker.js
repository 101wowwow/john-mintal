/**
 * tracker.js - screen-time tracker for John Mintal (Electron main process, Windows + macOS).
 *
 * How it works
 *  - ONE long-lived, hidden child prints "processName|windowTitle" for the
 *    foreground window every POLL_MS; we read its stdout line by line.
 *    Windows: powershell.exe with a tiny P/Invoke type compiled once.
 *    macOS: osascript running JavaScript for Automation (app name always;
 *    window title only once the Accessibility permission is granted).
 *  - Each sample is credited with the REAL time since the previous sample
 *    (capped at 2x POLL_MS so sleep/hibernate gaps never count). Idle time
 *    (no input for IDLE_THRESHOLD_S), a locked screen and suspend are skipped.
 *  - Shell surfaces (start menu, search, desktop/taskbar, lock screen) and John
 *    Mintal's own windows are not counted. UWP apps that all run inside
 *    ApplicationFrameHost are named from their window title ("Settings").
 *  - Totals live in memory and are written to disk only when something changed,
 *    atomically (tmp file + rename), every FLUSH_MS and on stop().
 *  - If the data file exists but can't be read (EBUSY/EPERM from AV, OneDrive,
 *    an indexer...), it is NEVER overwritten: samples go to a per-session side
 *    file, the read is retried every FLUSH_MS, and once it succeeds everything
 *    is merged back. A file that can't be parsed is backed up (.corrupt-<ts>)
 *    before a fresh start.
 *  - On anything other than Windows/macOS the sampler is simply not started;
 *    the IPC API still answers (with empty days).
 *
 * File: <userData>/screentime-data.json
 * {
 *   "2026-11-24": {                       // LOCAL calendar day
 *     "work": 1234.5,                     // seconds
 *     "casual": 567,                      // seconds
 *     "byApp": { "chrome": 900, "Code": 300 },          // seconds per process
 *     "byAppCategory": { "chrome": "casual", "Code": "work" }  // last sample's category
 *   },
 *   "__config": { "targetHours": { "work": 8, "casual": 2 }, "appGroups": { "youtube": "casual" } }
 * }
 * Older files (UTC day keys, no byAppCategory) load fine.
 *
 * IPC (contract #1):
 *   'screentime-get-today'          -> DaySummary
 *   'screentime-get-history', days  -> DaySummary[] (oldest -> newest, exactly `days` local days)
 *   'screentime-get-config'         -> { targetHours:{work,casual}, appGroups:{keyword:'work'|'casual'} }
 *   'screentime-save-config', cfg   -> saved cfg (appGroups REPLACES the stored map)
 *   'screentime-reset-config'       -> default cfg
 *   DaySummary = { date, tracked, work, casual, byApp, byAppCategory } (hours, 2dp)
 */

'use strict';

const electron = require('electron');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const ipcMain = electron && electron.ipcMain;

// ─── Tunables ────────────────────────────────────────────────────────────────

const POLL_MS = 5000;                 // sample interval
const MAX_CREDIT_MS = POLL_MS * 2;    // most time one sample may be credited with
const FLUSH_MS = 30000;               // how often dirty data is written
const SAVE_DEBOUNCE_MS = 500;         // config saves are written shortly after
const IDLE_THRESHOLD_S = 60;          // no input this long -> not counted
const RETAIN_DAYS = 120;              // older day records are pruned
const RESTART_BASE_MS = 5000;         // sampler restart backoff: 5s, 10s, 20s, 40s, 60s...
const RESTART_MAX_MS = 60000;
const STALL_MS = Math.max(60000, POLL_MS * 12); // no output this long -> restart sampler
const DATA_FILE = 'screentime-data.json';
const CONFIG_KEY = '__config';
const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

// Built-in "work" detection, used after the user's own rules.
// Process names (lowercase, no ".exe") are matched EXACTLY, so short names like
// "git", "bash" or "atom" never fire on window titles such as "digit" or "anatomy".
const WORK_PROCESSES = new Set([
  // editors / IDEs
  'code', 'code - insiders', 'cursor', 'devenv', 'idea64', 'idea', 'pycharm64', 'pycharm',
  'webstorm64', 'webstorm', 'rider64', 'clion64', 'goland64', 'phpstorm64', 'studio64',
  'sublime_text', 'atom', 'notepad++', 'eclipse', 'zed', 'vim', 'gvim', 'nvim-qt',
  // office
  'winword', 'excel', 'powerpnt', 'outlook', 'olk', 'onenote', 'msaccess', 'mspub', 'visio',
  'teams', 'ms-teams',
  // productivity
  'notion', 'obsidian', 'figma', 'slack', 'zoom', 'linear', 'acrobat', 'acrord32',
  // terminals / dev tools
  'cmd', 'powershell', 'pwsh', 'windowsterminal', 'wt', 'bash', 'git', 'git-bash',
  'mintty', 'conhost', 'githubdesktop', 'postman', 'docker desktop', 'wsl',
  // macOS app names (what the Mac calls the frontmost app)
  'visual studio code', 'xcode', 'intellij idea', 'pycharm', 'webstorm', 'android studio', 'sublime text',
  'nova', 'bbedit', 'terminal', 'iterm2', 'warp', 'ghostty', 'github desktop', 'docker',
  'microsoft word', 'microsoft excel', 'microsoft powerpoint', 'microsoft outlook', 'microsoft onenote',
  'microsoft teams', 'pages', 'numbers', 'keynote', 'zoom.us',
]);

// Window-title phrases (mostly browser tabs). Built-in keywords shorter than 7
// characters must stand alone as a word; longer ones match anywhere.
const WORK_TITLE_KEYWORDS = [
  'visual studio', 'github', 'gitlab', 'stack overflow', 'stackoverflow', 'jira',
  'confluence', 'trello', 'asana', 'google docs', 'google sheets', 'google slides',
  'docs.google.com', 'google drive', 'drive.google.com', 'google meet', 'meet.google.com',
  'gmail', 'outlook', 'microsoft word', 'excel', 'powerpoint', 'onenote', 'notion',
  'linear.app', 'overleaf', 'figma', 'claude', 'chatgpt', 'openai',
  'coursera', 'udemy', 'khan academy', 'khanacademy', 'edx', 'leetcode', 'hackerrank',
];

// Used only when no config has ever been saved.
const DEFAULT_CONFIG = Object.freeze({
  targetHours: Object.freeze({ work: 8, casual: 2 }),
  appGroups: Object.freeze({
    instagram: 'casual',
    'instagram.exe': 'casual',
    'google drive': 'work',
    'docs.google.com': 'work',
    'drive.google.com': 'work',
    'meet.google.com': 'work',
    notion: 'work',
    slack: 'work',
    discord: 'casual',
    youtube: 'casual',
    twitch: 'casual',
    twitter: 'casual',
    facebook: 'casual',
    spotify: 'casual',
    figma: 'work',
    zoom: 'work',
    teams: 'work',
    word: 'work',
    excel: 'work',
    powerpoint: 'work',
  }),
});

// Windows shell surfaces that are not "using an app" (start menu, search,
// lock screen, sign-in, on-screen keyboard...). Like idle time, never counted.
const SHELL_PROCESSES = new Set([
  'unknown', 'idle', 'lockapp', 'logonui', 'searchhost', 'searchapp', 'searchui',
  'startmenuexperiencehost', 'shellexperiencehost', 'shellhost', 'textinputhost',
  'screenclippinghost', 'credentialuibroker', 'consent',
  // macOS: login/lock screen, screen saver, Dock, menu-bar bits
  'loginwindow', 'screensaverengine', 'dock', 'control center', 'notification center', 'systemuiserver',
  'spotlight', 'universalaccessauthwarn', 'securityagent', 'coreservicesuiagent',
]);
// explorer.exe owns the desktop and taskbar too; only real folder windows count.
const EXPLORER_SHELL_TITLES = new Set(['', 'program manager', 'task switching', 'task view']);
// macOS: Finder with no window title is the desktop (or titles aren't allowed): don't count it.
const MAC_DESKTOP = 'finder';
// UWP apps (Settings, Calculator, Photos...) all run inside this host process.
const FRAME_HOST = 'applicationframehost';
const FRAME_HOST_FALLBACK = 'Windows app';
// The sampler prints this instead of a name when the foreground window is ours.
const SELF_MARK = ':self:';
// Packaged builds: our own exe name, as a second line of defence.
const SELF_NAMES = (() => {
  const names = new Set([SELF_MARK]);
  try {
    if (electron && electron.app && electron.app.isPackaged) {
      names.add(path.basename(process.execPath).toLowerCase().replace(/\.exe$/, ''));
    }
  } catch (_) { /* not in Electron */ }
  return names;
})();

const DATA_RETRY_ATTEMPTS = 4;        // startup read attempts for a busy/locked file
const DATA_RETRY_DELAY_MS = 150;

// ─── State ───────────────────────────────────────────────────────────────────

let dataFilePath = null;
let loadFailed = false;        // stored file exists but could not be read: never overwrite it
let configTouched = false;     // config changed during this session (wins on a late merge)
let mergedPending = [];        // other sessions' side files merged into memory, deleted after a main write
let ownPendingWritten = false; // this session wrote its side file
let sessionId = '0';           // names this run's side file; set in start()
let data = {};                 // day records keyed by YYYY-MM-DD (seconds)
let config = cloneDefaultConfig();
let configCustomized = false;  // true once a config has been saved (or loaded from disk)
let compiledRules = [];

let isTracking = false;
let dirty = false;
let flushTimer = null;
let saveTimer = null;

let child = null;
let stdoutBuf = '';
let restartTimer = null;
let restartAttempts = 0;
let lastLineAt = 0;

let lastSampleAt = null;       // ms timestamp of the previous counted sample
let paused = false;            // suspended or screen locked
let powerHandlers = null;

// ─── Small helpers ───────────────────────────────────────────────────────────

function pad2(n) { return String(n).padStart(2, '0'); }

/** LOCAL calendar day key (never toISOString: that is UTC). */
function localKey(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** Local day key `offset` days from `base` (negative = past). DST-safe. */
function shiftedKey(offset, base = new Date()) {
  return localKey(new Date(base.getFullYear(), base.getMonth(), base.getDate() + offset));
}

function round2(n) { return Math.round((Number(n) || 0) * 100) / 100; }
function round3(n) { return Math.round((Number(n) || 0) * 1000) / 1000; }
function toHours(seconds) { return round2((Number(seconds) || 0) / 3600); }

function isPlainObject(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function hasOwn(obj, key) { return Object.prototype.hasOwnProperty.call(obj, key); }

/** Blocking pause (main process, startup only, used for a few hundred ms at most). */
function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch (_) { /* ignore */ }
}

function cloneDefaultConfig() {
  return {
    targetHours: { ...DEFAULT_CONFIG.targetHours },
    appGroups: { ...DEFAULT_CONFIG.appGroups },
  };
}

function cloneConfig(c) {
  return { targetHours: { ...c.targetHours }, appGroups: { ...c.appGroups } };
}

function escapeRegExp(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Process names become object keys: keep them short and harmless. */
function safeAppName(name) {
  let n = String(name || '').trim().slice(0, 128);
  if (!n) n = 'unknown';
  if (UNSAFE_KEYS.has(n)) n = `_${n}`;
  return n;
}

// ─── Classification ──────────────────────────────────────────────────────────

/**
 * A keyword matcher. With `wholeWord`, short keywords (< 7 chars) must be a
 * whole word in the subject ("word" matches "Doc1 - Word" but not "password").
 * Otherwise (and for longer keywords) it is a plain case-insensitive substring,
 * which is what Settings promises for the user's own rules ("git" -> "GitHub").
 */
function compileKeyword(keyword, wholeWord = false) {
  const kw = keyword.toLowerCase();
  if (!wholeWord || kw.length >= 7) return (s) => s.includes(kw);
  const re = new RegExp(`(?:^|[^\\p{L}\\p{N}])${escapeRegExp(kw)}(?:$|[^\\p{L}\\p{N}])`, 'u');
  return (s) => re.test(s);
}

const WORK_TITLE_MATCHERS = WORK_TITLE_KEYWORDS.map((kw) => compileKeyword(kw, true));

/** A rule that is exactly one of the shipped presets keeps the safe whole-word match. */
function isPresetRule(kw, group) {
  return hasOwn(DEFAULT_CONFIG.appGroups, kw) && DEFAULT_CONFIG.appGroups[kw] === group;
}

function compileRules() {
  // Longest (most specific) keyword wins, e.g. "docs.google.com" before "google".
  compiledRules = Object.entries(config.appGroups)
    .sort((a, b) => b[0].length - a[0].length || (a[0] < b[0] ? -1 : 1))
    .map(([kw, group]) => ({ test: compileKeyword(kw, isPresetRule(kw, group)), group }));
}

/** Drop bidi/zero-width marks Windows puts in some titles ("photo.jpg ‎- Photos"). */
function cleanTitle(title) {
  return String(title || '').replace(/[​-‏‪-‮⁦-⁩﻿]/g, '').trim();
}

/**
 * The app a foreground sample belongs to, or null if it should not count at all
 * (shell surfaces, the desktop/taskbar, John Mintal's own windows).
 * UWP apps hosted by ApplicationFrameHost are named after their window title's
 * last " - " part ("Settings", "Calculator", "Photos").
 */
function resolveApp(processName, windowTitle) {
  const proc = String(processName || '').trim();
  const lower = normalizeProcess(proc);
  if (!lower || SHELL_PROCESSES.has(lower) || SELF_NAMES.has(lower)) return null;

  const title = cleanTitle(windowTitle);
  if (lower === 'explorer' && EXPLORER_SHELL_TITLES.has(title.toLowerCase())) return null;
  if (lower === MAC_DESKTOP && !title) return null;
  if (lower === FRAME_HOST) {
    const parts = title.split(/\s+[-–—]\s+/);
    const name = cleanTitle(parts[parts.length - 1]).slice(0, 60);
    return safeAppName(name || FRAME_HOST_FALLBACK);
  }
  return safeAppName(proc);
}

function normalizeProcess(processName) {
  return String(processName || '').trim().toLowerCase().replace(/\.exe$/, '');
}

/**
 * 'work' | 'casual'. Order: user appGroups (against "process.exe title"),
 * then built-in work processes/titles, then casual.
 */
function classify(processName, windowTitle) {
  const proc = normalizeProcess(processName);
  const title = String(windowTitle || '').toLowerCase();
  const subject = `${proc}.exe ${title}`;

  for (const rule of compiledRules) {
    if (rule.test(subject)) return rule.group;
  }
  if (WORK_PROCESSES.has(proc)) return 'work';
  if (title) {
    for (const test of WORK_TITLE_MATCHERS) {
      if (test(title)) return 'work';
    }
  }
  return 'casual';
}

// ─── Config validation ───────────────────────────────────────────────────────

function sanitizeHours(value, fallback) {
  const n = Number(value);
  if (value === null || value === '' || !Number.isFinite(n)) return fallback;
  return Math.min(24, Math.max(0, round2(n)));
}

function sanitizeTargetHours(input, base) {
  const src = isPlainObject(input) ? input : {};
  return {
    work: sanitizeHours(src.work, base.work),
    casual: sanitizeHours(src.casual, base.casual),
  };
}

/** Returns a clean { keyword: 'work'|'casual' } map, or null if input is not a map. */
function sanitizeAppGroups(input) {
  if (!isPlainObject(input)) return null;
  const out = {};
  let count = 0;
  for (const [rawKey, rawGroup] of Object.entries(input)) {
    if (count >= 500) break;
    const key = String(rawKey).trim().toLowerCase().slice(0, 200);
    const group = String(rawGroup || '').trim().toLowerCase();
    if (!key || UNSAFE_KEYS.has(key)) continue;
    if (group !== 'work' && group !== 'casual') continue;
    if (!(key in out)) count++;
    out[key] = group;
  }
  return out;
}

function setConfig(next, customized) {
  config = next;
  configCustomized = customized;
  compileRules();
}

// ─── Persistence ─────────────────────────────────────────────────────────────

function sanitizeDay(rec) {
  if (!isPlainObject(rec)) return null;
  const day = {
    work: Math.max(0, Number(rec.work) || 0),
    casual: Math.max(0, Number(rec.casual) || 0),
    byApp: {},
    byAppCategory: {},
  };
  if (isPlainObject(rec.byApp)) {
    for (const [app, secs] of Object.entries(rec.byApp)) {
      const s = Number(secs);
      if (Number.isFinite(s) && s > 0) day.byApp[safeAppName(app)] = s;
    }
  }
  if (isPlainObject(rec.byAppCategory)) {
    for (const [app, cat] of Object.entries(rec.byAppCategory)) {
      if (cat === 'work' || cat === 'casual') day.byAppCategory[safeAppName(app)] = cat;
    }
  }
  return day;
}

function pruneOldDays() {
  const cutoff = shiftedKey(-RETAIN_DAYS);
  let removed = 0;
  for (const key of Object.keys(data)) {
    if (key < cutoff) { delete data[key]; removed++; }
  }
  if (removed) dirty = true;
  return removed;
}

/**
 * Keep a copy of an unparseable data file before it can ever be overwritten.
 * Returns true if a backup exists (moved, or copied when the move is refused).
 */
function backupCorruptFile(file, reason) {
  const backup = `${file}.corrupt-${Date.now()}`;
  try {
    fs.renameSync(file, backup);
    console.warn(`[tracker] ${path.basename(file)} unreadable (${reason}); moved to ${backup}.`);
    return true;
  } catch (_) { /* try a copy instead */ }
  try {
    fs.copyFileSync(file, backup);
    console.warn(`[tracker] ${path.basename(file)} unreadable (${reason}); copied to ${backup}.`);
    return true;
  } catch (e) {
    console.warn(`[tracker] ${path.basename(file)} unreadable (${reason}) and could not be backed up:`, e.message);
    return false;
  }
}

/**
 * Read + parse a store file.
 *   { status: 'ok', stored }   parsed object
 *   { status: 'missing' }      ENOENT (a fresh start is safe)
 *   { status: 'reset' }        was corrupt and is now backed up (a fresh start is safe)
 *   { status: 'failed', why }  could not read (EBUSY/EPERM...) or back up: do NOT overwrite
 * Busy/locked reads are retried `attempts` times, DATA_RETRY_DELAY_MS apart.
 */
function readStore(file, attempts = 1) {
  let raw = null;
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    if (i > 0) sleepSync(DATA_RETRY_DELAY_MS);
    try {
      raw = fs.readFileSync(file, 'utf8');
      break;
    } catch (e) {
      if (e.code === 'ENOENT') return { status: 'missing' };
      lastErr = e;
    }
  }
  if (raw === null) return { status: 'failed', why: lastErr ? lastErr.message : 'unknown error' };

  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!isPlainObject(parsed)) throw new Error('not an object');
    return { status: 'ok', stored: parsed };
  } catch (e) {
    return backupCorruptFile(file, e.message)
      ? { status: 'reset' }
      : { status: 'failed', why: `corrupt and not backed up (${e.message})` };
  }
}

function daysFromStore(stored) {
  const out = {};
  if (!stored) return out;
  for (const [key, rec] of Object.entries(stored)) {
    if (!DAY_KEY_RE.test(key)) continue;
    const day = sanitizeDay(rec);
    if (day) out[key] = day;
  }
  return out;
}

function configFromStore(stored) {
  const storedCfg = stored && stored[CONFIG_KEY];
  if (!isPlainObject(storedCfg)) return null;
  const groups = sanitizeAppGroups(storedCfg.appGroups);
  return {
    targetHours: sanitizeTargetHours(storedCfg.targetHours, DEFAULT_CONFIG.targetHours),
    appGroups: groups || { ...DEFAULT_CONFIG.appGroups },
  };
}

/** Add one set of day records (seconds) onto another. Category: the newer set wins. */
function mergeDaysInto(target, extra) {
  for (const [key, rec] of Object.entries(extra)) {
    const day = target[key];
    if (!day) { target[key] = sanitizeDay(rec); continue; }
    day.work = round3(day.work + rec.work);
    day.casual = round3(day.casual + rec.casual);
    for (const [app, secs] of Object.entries(rec.byApp)) {
      day.byApp[app] = round3((hasOwn(day.byApp, app) ? day.byApp[app] : 0) + secs);
    }
    Object.assign(day.byAppCategory, rec.byAppCategory);
  }
  return target;
}

// While the main file is unreadable, samples go to a per-session side file
// ("screentime-data.json.pending-<session>.json") that the next successful
// load folds back in.
const PENDING_RE = /^(.+)\.pending-(\d+)\.json$/;

function pendingPath(id = sessionId) {
  return `${dataFilePath}.pending-${id}.json`;
}

/** Other sessions' side files, oldest first. */
function listPendingFiles() {
  if (!dataFilePath) return [];
  let names;
  try { names = fs.readdirSync(path.dirname(dataFilePath)); } catch (_) { return []; }
  const base = path.basename(dataFilePath);
  return names
    .map((n) => ({ n, m: PENDING_RE.exec(n) }))
    .filter(({ m }) => m && m[1] === base && m[2] !== sessionId)
    .sort((a, b) => Number(a.m[2]) - Number(b.m[2]))
    .map(({ n }) => path.join(path.dirname(dataFilePath), n));
}

/** Fold readable side files into `data`/config. Unreadable ones are left for later. */
function mergePendingFiles() {
  for (const file of listPendingFiles()) {
    if (mergedPending.includes(file)) continue;
    const res = readStore(file);
    if (res.status === 'failed' || res.status === 'missing') continue;
    if (res.status === 'ok') {
      mergeDaysInto(data, daysFromStore(res.stored));
      const cfg = configFromStore(res.stored);
      if (cfg) setConfig(cfg, true);
      console.log('[tracker] Recovered samples from', path.basename(file));
    }
    mergedPending.push(file);   // deleted once the main file holds its contents
    dirty = true;
  }
}

/** Startup load. A file that exists but cannot be read is never overwritten. */
function loadData() {
  data = {};
  dirty = false;
  loadFailed = false;
  configTouched = false;
  mergedPending = [];
  setConfig(cloneDefaultConfig(), false);
  if (!dataFilePath) return;

  const res = readStore(dataFilePath, DATA_RETRY_ATTEMPTS);
  if (res.status === 'failed') {
    loadFailed = true;
    console.warn(`[tracker] Could not read ${dataFilePath} (${res.why}). It will not be overwritten; ` +
      'new samples go to a side file until it can be read.');
    return;
  }
  if (res.status === 'ok') {
    data = daysFromStore(res.stored);
    const cfg = configFromStore(res.stored);
    if (cfg) setConfig(cfg, true);
  }
  mergePendingFiles();
  pruneOldDays();
}

/**
 * The main file became readable again: load it, fold in older side files, then
 * this session's samples and (if changed this session) config on top.
 * Returns true once the store is healthy.
 */
function retryLoad(attempts = 1) {
  if (!loadFailed) return true;
  const res = readStore(dataFilePath, attempts);
  if (res.status === 'failed') return false;

  const sessionDays = data;
  const sessionConfig = configTouched ? cloneConfig(config) : null;

  data = res.status === 'ok' ? daysFromStore(res.stored) : {};
  const cfg = res.status === 'ok' ? configFromStore(res.stored) : null;
  setConfig(cfg || cloneDefaultConfig(), !!cfg);
  mergePendingFiles();
  mergeDaysInto(data, sessionDays);
  if (sessionConfig) setConfig(sessionConfig, true);

  loadFailed = false;
  dirty = true;
  pruneOldDays();
  console.log('[tracker] Data file readable again; merged this session\'s samples.');
  return true;
}

function serialize() {
  const out = { ...data };
  if (configCustomized) out[CONFIG_KEY] = cloneConfig(config);
  return JSON.stringify(out);
}

/** Atomic write: tmp file then rename (direct write if Windows refuses the rename). */
function writeFileAtomic(file, json) {
  const tmp = `${file}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, json, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    // Windows can refuse the rename while something (AV, indexer) holds the file.
    fs.writeFileSync(file, json, 'utf8');
    try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
  }
}

function removeQuietly(file) {
  try { fs.unlinkSync(file); } catch (e) {
    if (e.code !== 'ENOENT') console.warn('[tracker] Could not remove', path.basename(file), e.message);
  }
}

/**
 * Write dirty data. Returns true on success. While the main file could not be
 * loaded, everything goes to this session's side file instead, so stored days
 * and the saved config are never replaced by a near-empty snapshot.
 */
function flush(force = false) {
  if (!dataFilePath || (!dirty && !force)) return false;
  const target = loadFailed ? pendingPath() : dataFilePath;
  try {
    writeFileAtomic(target, serialize());
    dirty = false;
    if (loadFailed) ownPendingWritten = true;
  } catch (e) {
    console.warn(`[tracker] Could not save ${path.basename(target)}:`, e.message);
    return false;
  }
  if (!loadFailed) {
    // Everything those side files held is now in the main file.
    for (const file of mergedPending) removeQuietly(file);
    mergedPending = [];
    if (ownPendingWritten) { removeQuietly(pendingPath()); ownPendingWritten = false; }
  }
  return true;
}

function scheduleSave() {
  dirty = true;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { saveTimer = null; flush(); }, SAVE_DEBOUNCE_MS);
}

// ─── Sampling ────────────────────────────────────────────────────────────────

function getIdleSeconds() {
  try {
    const pm = electron && electron.powerMonitor;
    return pm && typeof pm.getSystemIdleTime === 'function' ? pm.getSystemIdleTime() : 0;
  } catch (_) {
    return 0;
  }
}

/**
 * Credit the time since the previous sample to this foreground window.
 * Returns the category credited, or null when nothing was counted.
 */
function recordSample(processName, windowTitle, now = Date.now()) {
  const prev = lastSampleAt;
  lastSampleAt = now;

  if (paused) return null;
  if (getIdleSeconds() >= IDLE_THRESHOLD_S) return null;

  const app = resolveApp(processName, windowTitle);
  if (!app) return null;            // shell surface, desktop, or John Mintal itself
  if (prev === null) return null;   // first sample only sets the baseline

  const elapsed = now - prev;
  if (!(elapsed > 0)) return null;
  const seconds = Math.min(elapsed, MAX_CREDIT_MS) / 1000;

  // Classify by the resolved name so a rule like "calculator" or "instagram.exe"
  // works for UWP apps that all run inside ApplicationFrameHost.
  const category = classify(app, windowTitle);
  const key = localKey(new Date(now));   // a sample spanning midnight goes to the new day
  let day = data[key];
  if (!day) {
    day = data[key] = { work: 0, casual: 0, byApp: {}, byAppCategory: {} };
  }
  day[category] = round3(day[category] + seconds);
  day.byApp[app] = round3((hasOwn(day.byApp, app) ? day.byApp[app] : 0) + seconds);
  day.byAppCategory[app] = category;
  dirty = true;
  return category;
}

/** Feed one "processName|windowTitle" line from the sampler. */
function handleLine(line, now = Date.now()) {
  const clean = String(line).replace(/^\uFEFF/, '').trim();
  if (!clean) return null;
  const sep = clean.indexOf('|');
  if (sep === -1) return null;
  return recordSample(clean.slice(0, sep), clean.slice(sep + 1), now);
}

/** Feed a raw stdout chunk; handles lines split across chunks. */
function handleChunk(chunk, now = Date.now()) {
  stdoutBuf += chunk;
  if (stdoutBuf.length > 65536 && stdoutBuf.indexOf('\n') === -1) stdoutBuf = '';
  let nl;
  while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
    const line = stdoutBuf.slice(0, nl);
    stdoutBuf = stdoutBuf.slice(nl + 1);
    lastLineAt = now;
    restartAttempts = 0;
    handleLine(line, now);
  }
}

/** The PowerShell sampler loop. Exits by itself if Electron goes away. */
function buildPsScript(parentPid = process.pid, pollMs = POLL_MS) {
  return `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class JMForeground {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
}
'@
$parentPid = ${Number(parentPid) | 0}
$buf = New-Object System.Text.StringBuilder 1024
while ($true) {
  try { [void][System.Diagnostics.Process]::GetProcessById($parentPid) } catch { exit 0 }
  $name = 'unknown'
  $title = ''
  try {
    $hwnd = [JMForeground]::GetForegroundWindow()
    if ($hwnd -ne [IntPtr]::Zero) {
      $procId = [uint32]0
      [void][JMForeground]::GetWindowThreadProcessId($hwnd, [ref]$procId)
      if ($procId -eq $parentPid) {
        $name = '${SELF_MARK}'
      } elseif ($procId -ne 0) {
        try {
          $p = [System.Diagnostics.Process]::GetProcessById([int]$procId)
          $name = $p.ProcessName
          $p.Dispose()
        } catch { }
      }
      [void]$buf.Clear()
      if ([JMForeground]::GetWindowText($hwnd, $buf, $buf.Capacity) -gt 0) { $title = $buf.ToString() }
    }
  } catch { }
  $name = $name -replace '[\\r\\n|]', ' '
  $title = $title -replace '[\\r\\n]', ' '
  try {
    [Console]::Out.Write($name + '|' + $title + [char]10)
    [Console]::Out.Flush()
  } catch { exit 0 }
  Start-Sleep -Milliseconds ${Number(pollMs) | 0}
}
`.trim();
}

function powershellPath() {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const full = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try { if (fs.existsSync(full)) return full; } catch (_) { /* ignore */ }
  return 'powershell.exe';
}

function psArgs() {
  const encoded = Buffer.from(buildPsScript(), 'utf16le').toString('base64');
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded];
}

// ─── macOS sampler ───────────────────────────────────────────────────────────
// osascript (built into macOS) running a JavaScript-for-Automation loop that
// prints the same "processName|windowTitle" lines. The frontmost app's name
// needs no permission. Window titles (browser tabs!) need the Accessibility
// permission, so they're only asked for once the user allowed it in Settings
// (macTitlesAllowed); otherwise the title is blank and apps are judged by name.
// When Electron goes away, the next write hits a closed pipe and osascript exits.

/** Has the user given John Mintal the Accessibility permission (macOS)? */
function macTitlesAllowed() {
  try {
    const sp = electron && electron.systemPreferences;
    return !!(sp && typeof sp.isTrustedAccessibilityClient === 'function' && sp.isTrustedAccessibilityClient(false));
  } catch (_) { return false; }
}

function buildMacScript(parentPid = process.pid, pollMs = POLL_MS, withTitles = false) {
  return `
ObjC.import('AppKit');
ObjC.import('Foundation');
const out = $.NSFileHandle.fileHandleWithStandardOutput;
const parentPid = ${Number(parentPid) | 0};
const withTitles = ${withTitles ? 'true' : 'false'};
const events = withTitles ? Application('System Events') : null;
const clean = (s) => String(s || '').replace(/[\\r\\n]/g, ' ');
while (true) {
  let name = 'unknown';
  let title = '';
  try {
    const front = $.NSWorkspace.sharedWorkspace.frontmostApplication;
    if (front && !front.isNil()) {
      if (Number(front.processIdentifier) === parentPid) {
        name = '${SELF_MARK}';
      } else {
        name = ObjC.unwrap(front.localizedName) || 'unknown';
        if (withTitles) {
          try { title = events.processes.whose({ frontmost: true })[0].windows[0].name() || ''; } catch (e) { title = ''; }
        }
      }
    }
  } catch (e) { }
  out.writeData($(clean(name).replace(/\\|/g, ' ') + '|' + clean(title) + '\\n').dataUsingEncoding($.NSUTF8StringEncoding));
  // spin the run loop while waiting, so NSWorkspace keeps noticing app switches
  $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(${(Number(pollMs) || POLL_MS) / 1000}));
}
`.trim();
}

let samplerTitles = false;   // macOS: did the running sampler start with window titles?

/** [command, args] for this platform's sampler, or null where there is none. */
function samplerCommand() {
  if (process.platform === 'win32') return [powershellPath(), psArgs()];
  if (process.platform === 'darwin') {
    samplerTitles = macTitlesAllowed();
    return ['/usr/bin/osascript', ['-l', 'JavaScript', '-e', buildMacScript(process.pid, POLL_MS, samplerTitles)]];
  }
  return null;
}
const SAMPLER_PLATFORMS = new Set(['win32', 'darwin']);

/** macOS: the Accessibility permission (window titles). Settings shows/asks for it. */
function macTitleStatus() {
  return { supported: process.platform === 'darwin', allowed: process.platform === 'darwin' && macTitlesAllowed() };
}
/** Opens macOS's "allow John Mintal to control your computer" prompt (Privacy > Accessibility). */
function askMacTitles() {
  if (process.platform !== 'darwin') return macTitleStatus();
  try { electron.systemPreferences.isTrustedAccessibilityClient(true); } catch (_) { /* not available */ }
  return macTitleStatus();
}
/** Restart the macOS sampler when the permission changes (checked every FLUSH_MS). */
function checkMacTitles() {
  if (process.platform !== 'darwin' || !child) return;
  if (macTitlesAllowed() !== samplerTitles) {
    console.log('[tracker] Accessibility permission changed; restarting the sampler.');
    stopSampler();
    startSampler();
  }
}

function startSampler() {
  if (!SAMPLER_PLATFORMS.has(process.platform) || child || !isTracking) return;

  let proc;
  try {
    const [command, args] = samplerCommand();
    proc = spawn(command, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    console.warn('[tracker] Could not start sampler:', e.message);
    scheduleRestart();
    return;
  }

  child = proc;
  stdoutBuf = '';
  lastSampleAt = null;
  lastLineAt = Date.now();

  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => handleChunk(chunk));

  let errLogged = 0;
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk) => {     // always drain so the pipe never blocks
    if (errLogged++ < 3) console.warn('[tracker] sampler stderr:', String(chunk).trim().slice(0, 300));
  });

  let ended = false;
  const onEnd = (why) => {
    if (ended) return;
    ended = true;
    if (child === proc) child = null;
    if (isTracking) {
      console.warn(`[tracker] Sampler ${why}; restarting.`);
      scheduleRestart();
    }
  };
  proc.on('error', (e) => onEnd(`error: ${e.message}`));
  proc.on('exit', (code, signal) => onEnd(`exited (code ${code}, signal ${signal})`));
}

function scheduleRestart() {
  if (!isTracking || restartTimer) return;
  const delay = Math.min(RESTART_MAX_MS, RESTART_BASE_MS * 2 ** restartAttempts);
  restartAttempts++;
  restartTimer = setTimeout(() => {
    restartTimer = null;
    startSampler();
  }, delay);
}

function stopSampler() {
  if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
  const proc = child;
  child = null;
  if (proc) {
    try { proc.stdout.removeAllListeners('data'); } catch (_) { /* ignore */ }
    try { proc.kill(); } catch (_) { /* ignore */ }
  }
  stdoutBuf = '';
  lastSampleAt = null;
}

/** Runs with the flush timer: restart a sampler that stopped talking. */
function checkStalled(now = Date.now()) {
  if (child && !paused && now - lastLineAt > STALL_MS) {
    console.warn('[tracker] Sampler stalled; restarting.');
    try { child.kill(); } catch (_) { /* exit handler restarts it */ }
  }
}

// ─── Power events ────────────────────────────────────────────────────────────

function attachPowerEvents() {
  const pm = electron && electron.powerMonitor;
  if (!pm || typeof pm.on !== 'function' || powerHandlers) return;
  const pause = () => { paused = true; lastSampleAt = null; };
  const resume = () => { paused = false; lastSampleAt = null; lastLineAt = Date.now(); };
  powerHandlers = {
    suspend: pause,
    'lock-screen': pause,
    resume,
    'unlock-screen': resume,
  };
  try {
    for (const [evt, fn] of Object.entries(powerHandlers)) pm.on(evt, fn);
  } catch (e) {
    console.warn('[tracker] powerMonitor events unavailable:', e.message);
  }
}

function detachPowerEvents() {
  const pm = electron && electron.powerMonitor;
  if (!powerHandlers) return;
  try {
    for (const [evt, fn] of Object.entries(powerHandlers)) pm.removeListener(evt, fn);
  } catch (_) { /* ignore */ }
  powerHandlers = null;
  paused = false;
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Start tracking. Call once after app 'ready'.
 * @param {string} userDataPath app.getPath('userData')
 */
function start(userDataPath) {
  if (isTracking) return;
  isTracking = true;
  restartAttempts = 0;

  dataFilePath = path.join(String(userDataPath || '.'), DATA_FILE);
  sessionId = String(Math.max(Date.now(), Number(sessionId) + 1));
  loadData();

  flushTimer = setInterval(() => {
    if (loadFailed) retryLoad();
    pruneOldDays();
    flush();
    checkStalled();
    checkMacTitles();
  }, FLUSH_MS);
  if (flushTimer.unref) flushTimer.unref();

  attachPowerEvents();

  if (SAMPLER_PLATFORMS.has(process.platform)) {
    startSampler();
    console.log('[tracker] Started. Data at:', dataFilePath);
  } else {
    console.log('[tracker] Foreground tracking is Windows/macOS only; serving stored data from', dataFilePath);
  }
}

function stop() {
  if (!isTracking) return;
  isTracking = false;
  if (flushTimer) { clearInterval(flushTimer); flushTimer = null; }
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  stopSampler();
  detachPowerEvents();
  if (loadFailed) retryLoad(DATA_RETRY_ATTEMPTS);
  flush();
  console.log('[tracker] Stopped and flushed.');
}

function summarize(key) {
  const day = data[key];
  if (!day) {
    return { date: key, tracked: false, work: 0, casual: 0, byApp: {}, byAppCategory: {} };
  }
  const byApp = {};
  const byAppCategory = {};
  for (const [app, secs] of Object.entries(day.byApp)) {
    byApp[app] = toHours(secs);
    byAppCategory[app] = hasOwn(day.byAppCategory, app) ? day.byAppCategory[app] : classify(app, '');
  }
  return {
    date: key,
    tracked: day.work + day.casual > 0,
    work: toHours(day.work),
    casual: toHours(day.casual),
    byApp,
    byAppCategory,
  };
}

/** DaySummary for today (local day). */
function getTodaySummary() {
  return summarize(localKey());
}

/** Exactly `days` (1..365) DaySummaries, oldest -> newest, ending today. */
function getHistory(days = 30) {
  let n = Math.round(Number(days));
  if (!Number.isFinite(n)) n = 30;
  n = Math.min(365, Math.max(1, n));
  const today = new Date();
  const result = new Array(n);
  for (let i = 0; i < n; i++) result[i] = summarize(shiftedKey(i - (n - 1), today));
  return result;
}

function getConfig() {
  return cloneConfig(config);
}

/**
 * Save settings from the renderer. Missing/invalid fields keep their current
 * value; a valid appGroups map REPLACES the stored one entirely.
 */
function saveConfig(newConfig) {
  const input = isPlainObject(newConfig) ? newConfig : {};
  const groups = sanitizeAppGroups(input.appGroups);
  setConfig({
    targetHours: sanitizeTargetHours(input.targetHours, config.targetHours),
    appGroups: groups || { ...config.appGroups },
  }, true);
  configTouched = true;
  scheduleSave();
  return cloneConfig(config);
}

/** Back to the built-in defaults (and persist that). */
function resetConfig() {
  setConfig(cloneDefaultConfig(), true);
  configTouched = true;
  scheduleSave();
  return cloneConfig(config);
}

// ─── IPC (registered once, at require time) ──────────────────────────────────

const IPC_HANDLERS = {
  'screentime-get-today': () => getTodaySummary(),
  'screentime-get-history': (_e, days) => getHistory(days),
  'screentime-get-config': () => getConfig(),
  'screentime-save-config': (_e, cfg) => saveConfig(cfg),
  'screentime-reset-config': () => resetConfig(),
  'screentime-mac-titles': () => macTitleStatus(),
  'screentime-mac-titles-ask': () => askMacTitles(),
};

function registerIpc() {
  if (!ipcMain || typeof ipcMain.handle !== 'function') return;
  for (const [channel, fn] of Object.entries(IPC_HANDLERS)) {
    try { ipcMain.removeHandler(channel); } catch (_) { /* none registered */ }
    ipcMain.handle(channel, fn);
  }
}

compileRules();
registerIpc();

module.exports = { start, stop, getTodaySummary, getHistory, getConfig, saveConfig, resetConfig };

// Test hooks (non-enumerable so the public shape stays exactly the contract).
Object.defineProperty(module.exports, '_internals', {
  enumerable: false,
  value: {
    classify, localKey, shiftedKey, handleLine, handleChunk, recordSample, buildPsScript, buildMacScript,
    psArgs, powershellPath, flush, loadData, retryLoad, pruneOldDays, resolveApp, pendingPath,
    POLL_MS, MAX_CREDIT_MS, IDLE_THRESHOLD_S, RETAIN_DAYS,
    get data() { return data; },
    get dataFilePath() { return dataFilePath; },
    set dataFilePath(p) { dataFilePath = p; },
    get dirty() { return dirty; },
    get loadFailed() { return loadFailed; },
    get child() { return child; },
    set lastSampleAt(v) { lastSampleAt = v; },
    set paused(v) { paused = v; },
  },
});
