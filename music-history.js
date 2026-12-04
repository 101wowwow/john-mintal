// ============================================================================
// John Mintal — music listening history (main process), for the music recap
// (music-recap.html).
//
// music-player.js calls sample() every time it checks what's playing (about
// every second; every 3s for Spotify). Time spent actually playing is added
// to that song, for that day and hour. A song counts as a "play" once it has
// been listened to for 30 seconds (Spotify's rule); playing it again from the
// top counts again. Paused time, ads and gaps (app closed, computer asleep)
// don't count.
//
// Saved only on this computer, in the app's data folder (music-history.json):
//   { v: 1,
//     tracks: { key: { title, artist, album, artwork, source } },
//     days:   { 'YYYY-MM-DD': { t: { key: [seconds, plays] }, h: [24 x seconds by hour] } } }
// ============================================================================
'use strict';

const fs = require('fs');
const path = require('path');

const MIN_PLAY_SEC = 30;
const SAVE_EVERY_MS = 30 * 1000;
const RANGES = new Set(['week', 'month', 'year', 'all']);

let file = null;
let data = null;
let dirty = false;
let saveTimer = null;
let saveGen = 0;         // bumped by every write, so an older async save can tell it's stale
let saving = false;      // an async save is still on its way to the disk
let cur = null;          // the listen in progress: { key, listened, counted, lastAt, lastPos }

const pad2 = (n) => String(n).padStart(2, '0');
/** Local calendar day, like common.js localDate(). */
const localDay = (d = new Date()) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const blank = () => ({ v: 1, tracks: {}, days: {} });
const clean = (s, n) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, n) : '');
const keyOf = (source, title, artist) => [source, title, artist].map((s) => clean(s, 300).toLowerCase()).join('|');

function init(userDataDir) {
  file = path.join(userDataDir, 'music-history.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    data = parsed && parsed.v === 1 && parsed.tracks && parsed.days ? parsed : blank();
  } catch (_) {
    data = blank();      // first run, or an unreadable file: start fresh
  }
}

/**
 * What the player sees right now.
 * @param {{ source, title, artist, album, artwork, playing, position }} s
 * @param {number} maxGapSec  longest stretch one sample may stand for (about 3 polls)
 */
function sample(s, maxGapSec) {
  if (!data) return;
  const now = Date.now();
  const title = clean(s && s.title, 300);
  if (!s || !s.playing || !title || !s.source) {
    if (cur) cur.lastAt = 0;     // paused/stopped: when it resumes, time starts from then
    return;
  }
  const artist = clean(s.artist, 300);
  const key = keyOf(s.source, title, artist);
  const pos = Number(s.position) || 0;
  const restarted = cur && cur.key === key && pos + 5 < cur.lastPos;   // same song from the top again
  if (!cur || cur.key !== key || restarted) cur = { key, listened: 0, counted: false, lastAt: 0, lastPos: pos };

  const gap = cur.lastAt ? (now - cur.lastAt) / 1000 : 0;
  const dt = gap > 0 && gap <= maxGapSec ? gap : 0;    // longer: the app or computer was away, don't count it
  cur.lastAt = now;
  cur.lastPos = pos;

  // newest details win, but don't lose artwork/album the site stopped showing
  const old = data.tracks[key] || {};
  data.tracks[key] = {
    title, artist,
    album: clean(s.album, 300) || old.album || '',
    artwork: (/^https:\/\//i.test(s.artwork || '') ? String(s.artwork).slice(0, 2048) : '') || old.artwork || '',
    source: s.source,
  };
  if (!dt) return;

  cur.listened += dt;
  const day = data.days[localDay()] || (data.days[localDay()] = { t: {}, h: new Array(24).fill(0) });
  const t = day.t[key] || (day.t[key] = [0, 0]);
  t[0] = Math.round((t[0] + dt) * 10) / 10;
  const hour = new Date().getHours();
  day.h[hour] = Math.round((day.h[hour] + dt) * 10) / 10;
  if (!cur.counted && cur.listened >= MIN_PLAY_SEC) { cur.counted = true; t[1] += 1; }
  markDirty();
}

// ── Saving ─────────────────────────────────────────────────────────────────

function markDirty() {
  dirty = true;
  if (!saveTimer) saveTimer = setTimeout(() => { saveTimer = null; save(); }, SAVE_EVERY_MS);
}
function save() {
  if (!dirty || !file || !data) return;
  dirty = false;
  const gen = ++saveGen;
  saving = true;
  const tmp = file + '.tmp';
  fs.promises.writeFile(tmp, JSON.stringify(data), 'utf8')
    // a newer write (flush on quit, or "forget everything") already reached
    // the disk: don't put this older copy over it
    .then(() => (gen === saveGen ? fs.promises.rename(tmp, file) : null))
    .catch((err) => { if (gen === saveGen) dirty = true; console.warn('[music-history] could not save:', err.message); })
    .finally(() => { if (gen === saveGen) saving = false; });
}
/** On quit: write now, synchronously, so the last minutes aren't lost. */
function flush() {
  clearTimeout(saveTimer);
  saveTimer = null;
  if ((!dirty && !saving) || !file || !data) return;
  saveGen++;             // a save still in flight is now stale (see save())
  saving = false;
  try { fs.writeFileSync(file, JSON.stringify(data), 'utf8'); dirty = false; } catch (_) { /* best effort */ }
}
function clear() {
  data = blank();
  cur = null;
  dirty = true;
  flush();
}

// ── The recap ──────────────────────────────────────────────────────────────

/** First day of the range (inclusive), as 'YYYY-MM-DD', or '' for all time. */
function rangeStart(range, now = new Date()) {
  if (range === 'week') { const d = new Date(now); d.setHours(12, 0, 0, 0); d.setDate(d.getDate() - 6); return localDay(d); }
  if (range === 'month') return localDay(new Date(now.getFullYear(), now.getMonth(), 1));
  if (range === 'year') return localDay(new Date(now.getFullYear(), 0, 1));
  return '';
}

/** "A, B" -> ["A", "B"] (Spotify joins artists like that). */
const splitArtists = (a) => String(a || '').split(/\s*,\s*/).map((x) => x.trim()).filter(Boolean);

/**
 * Totals for one range: 'week' (last 7 days), 'month' (this month),
 * 'year' (this year) or 'all'.
 */
function stats(range) {
  if (!RANGES.has(range)) range = 'week';
  const from = rangeStart(range);
  const today = localDay();
  const days = data ? Object.keys(data.days).filter((d) => (!from || d >= from) && d <= today).sort() : [];

  const byTrack = new Map();          // key -> { seconds, plays }
  const hours = new Array(24).fill(0);
  const sources = { youtube: 0, soundcloud: 0, spotify: 0 };
  let seconds = 0, plays = 0, daysListened = 0;
  let topDay = null;
  for (const d of days) {
    const day = data.days[d];
    let daySec = 0;
    for (const [key, [sec, n]] of Object.entries(day.t || {})) {
      const t = byTrack.get(key) || { seconds: 0, plays: 0 };
      t.seconds += sec; t.plays += n;
      byTrack.set(key, t);
      daySec += sec; plays += n;
      const src = (data.tracks[key] || {}).source;
      if (src in sources) sources[src] += sec;
    }
    (day.h || []).forEach((s, h) => { if (h < 24) hours[h] += s || 0; });
    seconds += daySec;
    if (daySec >= 60) daysListened++;
    if (!topDay || daySec > topDay.seconds) topDay = { date: d, seconds: daySec };
  }

  const tracks = [...byTrack].map(([key, t]) => ({ ...(data.tracks[key] || {}), seconds: t.seconds, plays: t.plays }))
    .filter((t) => t.title && t.seconds >= 1)
    .sort((a, b) => b.seconds - a.seconds || b.plays - a.plays);

  const byArtist = new Map();
  for (const t of tracks) {
    for (const name of splitArtists(t.artist)) {
      const a = byArtist.get(name.toLowerCase()) || { artist: name, seconds: 0, plays: 0, artwork: t.artwork || '', topSeconds: 0 };
      a.seconds += t.seconds; a.plays += t.plays;
      if (t.seconds > a.topSeconds && t.artwork) { a.artwork = t.artwork; a.topSeconds = t.seconds; }   // their biggest song's art
      byArtist.set(name.toLowerCase(), a);
    }
  }
  const artists = [...byArtist.values()].sort((a, b) => b.seconds - a.seconds || b.plays - a.plays)
    .map(({ topSeconds, ...a }) => a);

  const firstDay = data ? Object.keys(data.days).sort()[0] || '' : '';
  return {
    range, from: from || firstDay, to: today, firstDay,
    seconds: Math.round(seconds), plays, daysListened,
    songs: tracks.length, artistCount: artists.length,
    topTracks: tracks.slice(0, 5),
    topArtists: artists.slice(0, 5),
    hours: hours.map(Math.round),
    sources: Object.fromEntries(Object.entries(sources).map(([k, v]) => [k, Math.round(v)])),
    topDay: topDay && topDay.seconds >= 60 ? { date: topDay.date, seconds: Math.round(topDay.seconds) } : null,
  };
}

module.exports = { init, sample, stats, clear, flush, _internals: { keyOf, rangeStart, localDay } };
