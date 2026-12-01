// ============================================================================
// John Mintal — Spotify (main process)
//
// Spotify can't play inside the app (its web player needs Widevine DRM, which
// stock Electron doesn't ship), so this remote-controls the Spotify app the
// user already runs, through the Spotify Web API:
//   - sign-in: Authorization Code + PKCE in the user's own browser, redirect
//     to a one-shot local server on REDIRECT_URI (no client secret needed)
//   - playlists: GET /me/playlists
//   - control: /me/player (play a playlist, pause, next, previous, seek, volume)
//
// The Web API needs a "Client ID" from a free developer app the user makes at
// developer.spotify.com (Development Mode: the app owner needs Premium, max 5
// users, and REDIRECT_URI must be added in the app's settings). Settings shows
// the steps. The ID and tokens live in <userData>/spotify.json; tokens are
// encrypted with Electron safeStorage when the OS supports it.
// ============================================================================
'use strict';

const { app, shell, safeStorage } = require('electron');
const crypto = require('crypto');
const http = require('http');
const path = require('path');
const fs = require('fs');

const REDIRECT_PORT = 43821;
const REDIRECT_URI = `http://127.0.0.1:${REDIRECT_PORT}/callback`;   // loopback IP: Spotify rejects "localhost"
const SCOPES = [
  'playlist-read-private', 'playlist-read-collaborative',
  'user-read-playback-state', 'user-modify-playback-state', 'user-read-currently-playing',
].join(' ');
const API = 'https://api.spotify.com/v1';
const AUTH_TIMEOUT_MS = 5 * 60 * 1000;
const CLIENT_ID_RE = /^[0-9a-f]{32}$/i;

let store = null;            // { clientId, tokens: { access, refresh, expiresAt }, name }
let pendingAuth = null;      // { server, timer, reject }

// ── Storage ─────────────────────────────────────────────────────────────────

const storePath = () => path.join(app.getPath('userData'), 'spotify.json');

function load() {
  if (store) return store;
  store = { clientId: '', tokens: null, name: '' };
  try {
    const raw = JSON.parse(fs.readFileSync(storePath(), 'utf8'));
    store.clientId = CLIENT_ID_RE.test(raw.clientId || '') ? raw.clientId : '';
    store.name = typeof raw.name === 'string' ? raw.name.slice(0, 100) : '';
    if (raw.tokens) store.tokens = decodeTokens(raw.tokens);
  } catch (_) { /* first run */ }
  return store;
}

function save() {
  const s = load();
  const body = { clientId: s.clientId, name: s.name, tokens: s.tokens ? encodeTokens(s.tokens) : null };
  try { fs.writeFileSync(storePath(), JSON.stringify(body), 'utf8'); }
  catch (e) { console.warn('[spotify] could not save:', e.message); }
}

function encodeTokens(t) {
  const json = JSON.stringify(t);
  if (safeStorage.isEncryptionAvailable()) return { enc: safeStorage.encryptString(json).toString('base64') };
  return { plain: json };
}
function decodeTokens(stored) {
  try {
    const json = stored.enc ? safeStorage.decryptString(Buffer.from(stored.enc, 'base64')) : stored.plain;
    const t = JSON.parse(json);
    return t && t.refresh ? t : null;
  } catch (_) { return null; }
}

// ── Status ──────────────────────────────────────────────────────────────────

/** What Settings shows. */
function status() {
  const s = load();
  return {
    configured: !!s.clientId,
    connected: !!(s.clientId && s.tokens),
    clientId: s.clientId,
    name: s.name,
    waiting: !!pendingAuth,
    redirectUri: REDIRECT_URI,
  };
}

// ── Sign-in (PKCE in the user's browser) ────────────────────────────────────

const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function cancelPending(reason) {
  if (!pendingAuth) return;
  const p = pendingAuth;
  pendingAuth = null;
  clearTimeout(p.timer);
  try { p.server.close(); } catch (_) { /* already closed */ }
  if (reason) p.reject(new Error(reason));
}

const PAGE = (title, text) => `<!doctype html><meta charset="utf-8"><title>${title}</title>
<body style="font-family:system-ui,sans-serif;background:#d7f0cc;color:#1d3a28;display:grid;place-items:center;height:100vh;margin:0">
<div style="background:#fbfff2;border:3px solid #1d3a28;border-radius:6px;padding:24px 28px;max-width:420px;text-align:center">
<h2 style="margin:0 0 8px">${title}</h2><p style="margin:0">${text}</p></div></body>`;

/**
 * Open Spotify's sign-in in the user's browser and wait for the redirect.
 * Resolves with status() once signed in; rejects with a friendly message.
 */
function connect(clientId) {
  const id = String(clientId || '').trim();
  if (!CLIENT_ID_RE.test(id)) return Promise.reject(new Error("that client ID doesn't look right. it's 32 letters/numbers from your spotify developer app."));
  cancelPending('started over');
  const s = load();
  if (s.clientId !== id) { s.clientId = id; s.tokens = null; s.name = ''; save(); }

  const verifier = b64url(crypto.randomBytes(48));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  const state = b64url(crypto.randomBytes(16));

  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      const u = new URL(req.url, REDIRECT_URI);
      if (u.pathname !== '/callback') { res.writeHead(404); res.end(); return; }
      const finish = (ok, title, text) => {
        res.writeHead(ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8' });
        res.end(PAGE(title, text));
      };
      if (u.searchParams.get('state') !== state) { finish(false, 'hmm', "that sign-in link is old. try connecting again from john's settings."); return; }
      const err = u.searchParams.get('error');
      if (err) {
        finish(false, 'no worries', 'spotify sign-in was cancelled. you can close this tab.');
        cancelPending(err === 'access_denied' ? 'you cancelled the spotify sign-in.' : `spotify said: ${err}`);
        return;
      }
      try {
        await exchange({ grant_type: 'authorization_code', code: u.searchParams.get('code') || '', redirect_uri: REDIRECT_URI, code_verifier: verifier });
        finish(true, 'connected!', 'spotify is hooked up to john mintal. you can close this tab and go back to the app :D');
        const p = pendingAuth;
        pendingAuth = null;
        if (p) { clearTimeout(p.timer); try { p.server.close(); } catch (_) { /* closing */ } }
        try { const me = await api('GET', '/me'); load().name = (me && (me.display_name || me.id)) || ''; save(); } catch (_) { /* name is optional */ }
        resolve(status());
      } catch (e) {
        finish(false, 'uh oh', 'spotify sign-in failed. go back to john mintal for details.');
        cancelPending(e.message);
      }
    });
    server.on('error', (e) => {
      pendingAuth = null;
      reject(new Error(e.code === 'EADDRINUSE'
        ? `something else is using port ${REDIRECT_PORT}, so spotify can't send you back. close it and try again.`
        : `couldn't start the sign-in helper (${e.code || e.message}).`));
    });
    server.listen(REDIRECT_PORT, '127.0.0.1', () => {
      pendingAuth = { server, reject, timer: setTimeout(() => cancelPending('spotify sign-in timed out. try again?'), AUTH_TIMEOUT_MS) };
      const q = new URLSearchParams({
        client_id: id, response_type: 'code', redirect_uri: REDIRECT_URI,
        code_challenge_method: 'S256', code_challenge: challenge, state, scope: SCOPES,
      });
      shell.openExternal(`https://accounts.spotify.com/authorize?${q}`).catch(() => cancelPending("couldn't open your browser."));
    });
  });
}

function disconnect() {
  cancelPending(null);
  const s = load();
  s.tokens = null;
  s.name = '';
  save();
  return status();
}

/** Token request (code exchange or refresh). Stores the result. */
async function exchange(params) {
  const s = load();
  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: s.clientId, ...params }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    // Only a refused refresh token means "signed out"; a Spotify hiccup (5xx, 429) must not log you out.
    if (params.grant_type === 'refresh_token' && (data.error === 'invalid_grant' || data.error === 'invalid_client')) {
      s.tokens = null;
      save();
    }
    const why = data.error_description || data.error || res.status;
    if (params.grant_type === 'refresh_token') {
      throw new Error(load().tokens
        ? "spotify is having a moment. try again in a bit?"
        : 'spotify signed john out. connect it again in settings!');
    }
    throw new Error(/redirect/i.test(String(why))
      ? `spotify didn't accept the redirect address. add ${REDIRECT_URI} to your spotify app's settings.`
      : `spotify sign-in failed (${why}).`);
  }
  s.tokens = {
    access: data.access_token,
    refresh: data.refresh_token || (s.tokens && s.tokens.refresh),
    expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000,
  };
  save();
}

let refreshing = null;   // the one refresh in flight (Spotify rotates refresh tokens, so never run two)

async function accessToken() {
  const s = load();
  if (!s.tokens) throw notConnected();
  if (Date.now() > s.tokens.expiresAt - 60000) {
    if (!refreshing) {
      refreshing = exchange({ grant_type: 'refresh_token', refresh_token: s.tokens.refresh })
        .finally(() => { refreshing = null; });
    }
    await refreshing;
  }
  const t = load().tokens;
  if (!t) throw notConnected();          // disconnected (or refresh refused) meanwhile
  return t.access;
}

function notConnected() {
  const e = new Error('spotify isn\'t connected. connect it in settings first!');
  e.code = 'NOT_CONNECTED';
  return e;
}

// ── Web API ─────────────────────────────────────────────────────────────────

/** Spotify Web API call. Returns parsed JSON, or null for empty replies. */
async function api(method, route, body, retried) {
  const token = await accessToken();
  const res = await fetch(route.startsWith('http') ? route : API + route, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 && !retried) {
    const t = load().tokens;
    if (!t) throw notConnected();
    t.expiresAt = 0;                      // force a refresh, then try once more
    return api(method, route, body, true);
  }
  if (res.status === 204 || res.status === 202) return null;
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (_) { data = null; }
  if (!res.ok) {
    const reason = data && data.error && (data.error.reason || data.error.message);
    const e = new Error(friendlyError(res.status, reason));
    e.status = res.status;
    e.reason = reason;
    throw e;
  }
  return data;
}

function friendlyError(status, reason) {
  if (reason === 'NO_ACTIVE_DEVICE') return 'open the spotify app on this computer, then press play again!';
  if (reason === 'PREMIUM_REQUIRED') return 'spotify only lets apps control playback with premium :<';
  if (status === 403) return "spotify said no (403). is your spotify account added under 'User Management' in your developer app?";
  if (status === 404) return "spotify couldn't find that. is the spotify app open?";
  if (status === 429) return 'spotify says slow down. try again in a sec.';
  return `spotify error (${status}${reason ? ': ' + reason : ''}).`;
}

/** Every playlist in the user's library (theirs and followed). */
async function playlists() {
  const out = [];
  let next = '/me/playlists?limit=50';
  for (let page = 0; next && page < 20; page++) {
    const data = await api('GET', next);
    for (const p of (data && data.items) || []) {
      if (!p || !p.id) continue;
      out.push({ name: String(p.name || 'untitled').slice(0, 100), url: `https://open.spotify.com/playlist/${p.id}` });
    }
    next = data && data.next;
  }
  return out;
}

// ── Playback (in the user's Spotify app) ────────────────────────────────────

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** A device to play on: the active one, else this computer, else any. */
async function pickDevice() {
  const data = await api('GET', '/me/player/devices');
  const list = (data && data.devices) || [];
  return list.find((d) => d.is_active) || list.find((d) => d.type === 'Computer') || list[0] || null;
}

/**
 * Play a Spotify URI ("spotify:playlist:..." / album / track). If no Spotify
 * app is running, launch it and wait for it to show up as a device.
 */
async function play(uri) {
  let device = await pickDevice();
  if (!device) {
    await shell.openExternal(uri).catch(() => {});        // launches the Spotify app on that playlist
    for (let i = 0; i < 10 && !device; i++) { await wait(1000); device = await pickDevice(); }
    if (!device) throw Object.assign(new Error('open the spotify app on this computer, then press play again!'), { reason: 'NO_ACTIVE_DEVICE' });
  }
  const body = /^spotify:track:/.test(uri) ? { uris: [uri] } : { context_uri: uri };
  await api('PUT', `/me/player/play?device_id=${encodeURIComponent(device.id)}`, body);
}

const resume   = () => api('PUT', '/me/player/play');
const pause    = () => api('PUT', '/me/player/pause');
const next     = () => api('POST', '/me/player/next');
const previous = () => api('POST', '/me/player/previous');
const seek     = (sec) => api('PUT', `/me/player/seek?position_ms=${Math.max(0, Math.round(sec * 1000))}`);
const volume   = (pct) => api('PUT', `/me/player/volume?volume_percent=${Math.max(0, Math.min(100, Math.round(pct)))}`);
// repeat: ours is 'off' | 'all' | 'one'; Spotify calls them off / context / track
const REPEAT_TO_API = { off: 'off', all: 'context', one: 'track' };
const REPEAT_FROM_API = { off: 'off', context: 'all', track: 'one' };
const shuffle  = (on) => api('PUT', `/me/player/shuffle?state=${on ? 'true' : 'false'}`);
const repeat   = (mode) => api('PUT', `/me/player/repeat?state=${REPEAT_TO_API[mode] || 'off'}`);

/** What's playing right now, shaped like the music state. */
async function nowPlaying() {
  const p = await api('GET', '/me/player');
  if (!p) return { playing: false };
  const item = p.item || {};
  const images = (item.album && item.album.images) || (item.images) || [];
  return {
    playing: !!p.is_playing,
    title: String(item.name || ''),
    artist: ((item.artists || []).map((a) => a.name).join(', ')) || (item.show && item.show.name) || '',
    album: (item.album && item.album.name) || '',
    artwork: (images[0] && images[0].url) || '',
    position: Math.round((p.progress_ms || 0) / 1000),
    duration: Math.round((item.duration_ms || 0) / 1000),
    volume: p.device && Number.isFinite(p.device.volume_percent) ? p.device.volume_percent : null,
    shuffle: typeof p.shuffle_state === 'boolean' ? p.shuffle_state : null,
    repeat: REPEAT_FROM_API[p.repeat_state] || null,
    contextUri: (p.context && p.context.uri) || '',
  };
}

function dispose() { cancelPending(null); }

module.exports = {
  REDIRECT_URI, status, connect, disconnect, playlists,
  play, resume, pause, next, previous, seek, volume, shuffle, repeat, nowPlaying, dispose,
};
