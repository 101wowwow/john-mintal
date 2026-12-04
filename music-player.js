// ============================================================================
// John Mintal — music (main process)
//
// Three services:
//   - YouTube Music + SoundCloud play inside ONE hidden BrowserWindow (the
//     "player") on a persistent session, so sign-ins stick. Signing in opens
//     that site's own sign-in page in a window on the same session.
//   - Spotify can't play inside the app (DRM), so spotify.js remote-controls
//     the user's Spotify app through the Web API instead.
//
// Renderers drive it over IPC:
//   invoke 'music-command', { action, ... } -> MusicState (or an import result)
//   invoke 'music-get-state'                -> MusicState
//   broadcast 'music-state' (MusicState) to every app window on change
//
// MusicState = { active, playing, visible, title, artist, album, artwork,
//                position, duration, volume, url, error,
//                shuffle: bool, repeat: 'off' | 'all' | 'one',
//                source: '' | 'youtube' | 'soundcloud' | 'spotify',
//                accounts: { youtube: bool, soundcloud: bool, spotify: spotify.status() } }
//
// Google blocks sign-in from app-embedded Chromium, so the YouTube sign-in
// window passes itself off as Firefox (see firefoxUA() and
// music-signin-preload.js).
//
// Everything coming from a renderer is validated here; the player and sign-in
// pages are remote content, so they run sandboxed with no Node and context
// isolation.
// ============================================================================
'use strict';

const { app, BrowserWindow, ipcMain, session, shell } = require('electron');
const path = require('path');
const spotify = require('./spotify');
const history = require('./music-history');   // listening log for the music recap

// One browser profile for YouTube Music + SoundCloud. (The name predates
// SoundCloud; it's kept so existing YouTube sign-ins survive.)
const PARTITION = 'persist:ytmusic';
const YT_HOME = 'https://music.youtube.com/';

const SERVICES = {
  youtube: {
    label: 'YouTube Music',
    signin: 'https://accounts.google.com/ServiceLogin?service=youtube&passive=true&continue=' +
      encodeURIComponent('https://www.youtube.com/signin?action_handle_signin=true&app=desktop&next=' + encodeURIComponent(YT_HOME)),
    library: 'https://music.youtube.com/library/playlists',
    cookieQuery: { domain: 'youtube.com' },
    cookieDomain: /(^|\.)youtube\.com$/i,
    loginCookies: new Set(['SAPISID', '__Secure-3PAPISID', 'LOGIN_INFO']),
    // Google sends you to YouTube Music once you're in
    signInDone: (url) => hostOf(url) === 'music.youtube.com',
    disguise: true,                       // Google refuses embedded browsers: present as Firefox
    signOutDomains: [/(^|\.)youtube\.com$/i, /(^|\.)google\.com$/i],
    signOutOrigins: ['https://music.youtube.com', 'https://www.youtube.com', 'https://accounts.google.com'],
  },
  soundcloud: {
    label: 'SoundCloud',
    signin: 'https://soundcloud.com/signin',
    library: 'https://soundcloud.com/you/sets',
    cookieQuery: { domain: 'soundcloud.com' },
    cookieDomain: /(^|\.)soundcloud\.com$/i,
    loginCookies: new Set(['oauth_token']),
    signInDone: null,                     // no "done" page: the login cookie closes the window
    disguise: false,
    size: { width: 960, height: 760 },    // its sign-in page is laid out for a desktop browser
    signOutDomains: [/(^|\.)soundcloud\.com$/i],
    signOutOrigins: ['https://soundcloud.com', 'https://secure.soundcloud.com', 'https://m.soundcloud.com'],
  },
};

const POLL_MS = 1000;
const SPOTIFY_POLL_MS = 3000;
const AUTOPLAY_KICK_MS = 5000;     // if nothing is playing this long after a load, press play once
const AUTOPLAY_KICK_GIVE_UP_MS = 20000;
const IMPORT_TIMEOUT_MS = 30000;

let player = null;                 // BrowserWindow | null (YouTube Music / SoundCloud)
const signInWins = new Map();      // service -> sign-in BrowserWindow
const signInFinish = new Map();    // service -> function closing that window as "done"
let accountTimer = null;
let quitting = false;
let pollTimer = null;
let pollInFlight = false;
let spotifyTimer = null;
let spotifyPollBusy = false;
let spotifyVolTimer = null;
let lastBroadcast = '';
let desiredVolume = null;          // volume the user picked (re-applied after track changes)
let volumeSeq = 0;                 // bumped by every 'volume' command; a poll started before one is stale
let errorHoldUntil = 0;            // a fresh command error stays visible at least until this time
// Shuffle + repeat. want* is the user's choice (null: none yet, follow the
// site). After a load or a toggle it's pressed into the page, then checked
// (up to modesPending more tries); the rest of the time the page is the
// truth, so its own buttons (in the player window) work too.
const REPEAT_MODES = ['off', 'all', 'one'];
const MODES_SETTLE_MS = 1500;      // give a page (or Spotify) this long to react before reading it back
const MODES_TRIES = 3;
let wantShuffle = null;
let wantRepeat = null;
let modesPending = 0;
let modesAfterLoad = 0;            // pending because of a new page (when it loaded): wait for music, the site may still set its own
let modesHoldUntil = 0;            // until then, reads of shuffle/repeat are too early to trust
let kick = null;                   // { at, until } pending autoplay nudge
let initialized = false;

// accounts lives outside blankState(), so stopping the player doesn't forget it
let state = { ...blankState(), accounts: { youtube: false, soundcloud: false, spotify: null } };

function blankState() {
  return {
    active: false, playing: false, visible: false,
    title: '', artist: '', album: '', artwork: '',
    position: 0, duration: 0,
    volume: desiredVolume == null ? 60 : desiredVolume,
    shuffle: !!wantShuffle, repeat: wantRepeat || 'off',
    url: '', error: null, source: '',
  };
}

// ── URL handling ────────────────────────────────────────────────────────────

const YT_HOSTS = new Set(['music.youtube.com', 'www.youtube.com', 'youtube.com', 'm.youtube.com', 'youtu.be']);
const SC_HOSTS = new Set(['soundcloud.com', 'www.soundcloud.com', 'm.soundcloud.com', 'on.soundcloud.com']);
const LIST_ID_RE = /^[A-Za-z0-9_-]{2,80}$/;
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const BROWSE_ID_RE = /^[A-Za-z0-9_-]{2,80}$/;
const SC_SEGMENT_RE = /^[A-Za-z0-9_-]{1,100}$/;
const SPOTIFY_ID_RE = /^[A-Za-z0-9]{22}$/;
const SPOTIFY_TYPES = new Set(['playlist', 'album', 'track', 'artist']);
const BAD_LINK = "hmm, that doesn't look like a playlist link. paste one from youtube music, soundcloud or spotify (share > copy link)!";

function cleanListId(id) {
  id = String(id || '').trim();
  if (id.startsWith('VL')) id = id.slice(2);
  return LIST_ID_RE.test(id) ? id : null;
}

function looksLikeBareListId(s) {
  return s === 'LM' || /^(VL)?(PL|OLAK5uy_|RD)[A-Za-z0-9_-]+$/.test(s);
}

/**
 * Turn whatever the user pasted into something we are willing to play.
 * @returns {{ url, source, uri? } | { error }}   uri = Spotify URI ("spotify:playlist:...")
 */
function resolveMusicUrl(input) {
  let raw = typeof input === 'string' ? input.trim() : '';
  if (!raw) return { error: 'paste a playlist link first!' };
  if (raw.length > 2048) return { error: BAD_LINK };

  // spotify:playlist:<id>
  const sp = /^spotify:(playlist|album|track|artist):([A-Za-z0-9]{22})$/.exec(raw);
  if (sp) return spotifyTarget(sp[1], sp[2]);

  if (looksLikeBareListId(raw)) {
    const id = cleanListId(raw);
    return id ? { url: `https://music.youtube.com/watch?list=${id}`, source: 'youtube' } : { error: BAD_LINK };
  }

  if (!/^[a-z]+:\/\//i.test(raw)) raw = 'https://' + raw;   // "music.youtube.com/playlist?list=..."
  let u;
  try { u = new URL(raw); } catch (_) { return { error: BAD_LINK }; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { error: BAD_LINK };
  const host = u.hostname.toLowerCase();

  // Spotify: open.spotify.com/(intl-xx/)playlist/<id>
  if (host === 'open.spotify.com') {
    const segs = u.pathname.split('/').filter(Boolean);
    if (segs[0] && /^intl-[a-z-]+$/i.test(segs[0])) segs.shift();
    if (SPOTIFY_TYPES.has(segs[0]) && SPOTIFY_ID_RE.test(segs[1] || '')) return spotifyTarget(segs[0], segs[1]);
    return { error: BAD_LINK };
  }

  // SoundCloud: soundcloud.com/<user>/sets/<name>, a track, a profile; on.soundcloud.com short links
  if (SC_HOSTS.has(host)) {
    const segs = u.pathname.split('/').filter(Boolean);
    if (!segs.length || segs.length > 4 || !segs.every((s) => SC_SEGMENT_RE.test(s))) return { error: BAD_LINK };
    const base = host === 'on.soundcloud.com' ? 'https://on.soundcloud.com/' : 'https://soundcloud.com/';
    return { url: base + segs.join('/'), source: 'soundcloud' };
  }

  if (!YT_HOSTS.has(host)) return { error: BAD_LINK };
  const listParam = u.searchParams.get('list');
  let videoId = host === 'youtu.be' ? u.pathname.slice(1).split('/')[0] : u.searchParams.get('v');
  if (!VIDEO_ID_RE.test(videoId || '')) videoId = null;

  if (listParam) {
    const id = cleanListId(listParam);
    if (!id) return { error: BAD_LINK };
    const v = videoId ? `v=${videoId}&` : '';
    return { url: `https://music.youtube.com/watch?${v}list=${id}`, source: 'youtube' };
  }
  if (videoId) return { url: `https://music.youtube.com/watch?v=${videoId}`, source: 'youtube' };

  // music.youtube.com/browse/<id> (albums, some playlists) can be loaded as-is.
  if (host === 'music.youtube.com') {
    const m = u.pathname.match(/^\/browse\/([^/]+)\/?$/);
    if (m && BROWSE_ID_RE.test(m[1])) {
      const id = m[1];
      // A "VL<playlist>" browse page is just a playlist: play it directly.
      if (id.startsWith('VL') && cleanListId(id)) return { url: `https://music.youtube.com/watch?list=${cleanListId(id)}`, source: 'youtube' };
      return { url: `https://music.youtube.com/browse/${id}`, source: 'youtube' };
    }
  }
  return { error: BAD_LINK };
}

function spotifyTarget(type, id) {
  return { url: `https://open.spotify.com/${type}/${id}`, source: 'spotify', uri: `spotify:${type}:${id}` };
}

// ── Navigation guard for the player, sign-in windows and their popups ────────

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch (_) { return ''; }
}
const endsWithHost = (h, d) => h === d || h.endsWith('.' + d);
function isAllowedNav(url) {
  let u;
  try { u = new URL(url); } catch (_) { return false; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return u.protocol === 'about:';
  const h = u.hostname.toLowerCase();
  return ['youtube.com', 'google.com', 'youtu.be', 'soundcloud.com'].some((d) => endsWithHost(h, d));
}
/** Sign-in popups the sites open ("continue with Google / Apple / Facebook"). */
function isAuthPopup(url) {
  const h = hostOf(url);
  return h === 'accounts.google.com' || h === 'accounts.youtube.com' || h === 'secure.soundcloud.com' ||
         h === 'appleid.apple.com' || h === 'www.facebook.com' || h === 'm.facebook.com';
}
function openOutside(url) {
  const proto = (() => { try { return new URL(url).protocol; } catch (_) { return ''; } })();
  if (proto === 'https:' || proto === 'http:') shell.openExternal(url).catch(() => {});
}

function guardContents(wc) {
  wc.on('will-navigate', (e, url) => {
    if (!isAllowedNav(url) && !isAuthPopup(url)) { e.preventDefault(); openOutside(url); }
  });
  wc.on('will-redirect', (e, url) => {
    if (!isAllowedNav(url) && !isAuthPopup(url)) e.preventDefault();
  });
  wc.setWindowOpenHandler(({ url }) => {
    if (isAuthPopup(url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 520, height: 680, autoHideMenuBar: true,
          webPreferences: { partition: PARTITION, contextIsolation: true, nodeIntegration: false, sandbox: true },
        },
      };
    }
    openOutside(url);
    return { action: 'deny' };
  });
  wc.on('did-create-window', (child) => guardContents(child.webContents));
}

// ── Session ─────────────────────────────────────────────────────────────────

/** Electron's UA contains "Electron/x" and the app name; the sites refuse those. */
function desktopChromeUA(ua) {
  return String(ua)
    .replace(/ (?!(?:Mozilla|AppleWebKit|Chrome|Safari)\/)[A-Za-z0-9_.+-]+\/\S+/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

let sessionReady = false;
function prepareSession() {
  const ses = session.fromPartition(PARTITION);
  if (sessionReady) return ses;
  sessionReady = true;
  ses.setUserAgent(desktopChromeUA(ses.getUserAgent()));
  const allowed = new Set(['fullscreen', 'clipboard-sanitized-write', 'speaker-selection']);
  ses.setPermissionRequestHandler((_wc, permission, cb) => cb(allowed.has(permission)));
  ses.setPermissionCheckHandler((_wc, permission) => allowed.has(permission));
  // Firefox doesn't send Chromium's client-hint headers; the YouTube sign-in window mustn't either.
  ses.webRequest.onBeforeSendHeaders((details, cb) => {
    if (!isDisguisedRequest(details)) { cb({}); return; }
    const requestHeaders = { ...details.requestHeaders };
    for (const name of Object.keys(requestHeaders)) if (/^sec-ch-ua/i.test(name)) delete requestHeaders[name];
    cb({ requestHeaders });
  });
  ses.webRequest.onHeadersReceived((details, cb) => {
    cb({});
    const kind = botBlockKind(details);
    if (kind) onBotBlock(details.webContentsId, kind);
  });
  // Catches every way of signing in or out (our windows, or the sites' own buttons).
  ses.cookies.on('changed', (_e, cookie) => {
    const svc = Object.values(SERVICES).find((s) => s.cookieDomain.test(cookie.domain || '') && s.loginCookies.has(cookie.name));
    if (!svc) return;
    clearTimeout(accountTimer);
    accountTimer = setTimeout(checkAccounts, 500);
  });
  return ses;
}

// ── SoundCloud's bot check ──────────────────────────────────────────────────
// SoundCloud runs a bot check (DataDome) in front of its pages. When it
// decides against this browser it answers 403 and shows "You have been
// blocked", and it remembers that verdict in its own "datadome" cookie, so
// one bad verdict (a few quick retries can be enough) blocks every later
// visit too. First time: forget just that cookie and load the page again,
// like clearing cookies in a browser. Still blocked: close the dead end and
// say what happened on the music page.

const BOT_BLOCKED = {
  signin: "soundcloud's bot check blocked the sign-in window :< this usually clears up by itself. "
    + 'turn off any vpn, wait a few minutes, then try signing in again. (public playlists play without signing in.)',
  player: "soundcloud's bot check is blocking the music player :< turn off any vpn, wait a few minutes and try again.",
};
const RETRY_QUIET_MS = 4000;       // ignore leftover 403s from the page being replaced
let botRetry = { win: null, at: 0 };

/** 'sure' = the bot check's own headers; 'page' = some SoundCloud page refused (sign-in window only). */
function botBlockKind(details) {
  if (details.statusCode !== 403 || !SERVICES.soundcloud.cookieDomain.test(hostOf(details.url))) return null;
  const headers = Object.keys(details.responseHeaders || {}).map((h) => h.toLowerCase());
  if (headers.some((h) => h.startsWith('x-datadome') || h.startsWith('x-dd-'))) return 'sure';
  return details.resourceType === 'mainFrame' || details.resourceType === 'subFrame' ? 'page' : null;
}

async function forgetBotVerdict() {
  const ses = prepareSession();
  try {
    const cookies = await ses.cookies.get({ name: 'datadome' });
    await Promise.all(cookies
      .filter((c) => SERVICES.soundcloud.cookieDomain.test(String(c.domain || '').replace(/^\./, '')))
      .map((c) => ses.cookies.remove(`https://${String(c.domain).replace(/^\./, '')}${c.path || '/'}`, c.name).catch(() => {})));
  } catch (_) { /* best effort */ }
}

async function onBotBlock(webContentsId, kind) {
  const win = signInWins.get('soundcloud');
  const inSignIn = !!(win && !win.isDestroyed() && win.webContents.id === webContentsId);
  const inPlayer = kind === 'sure' && playerAlive() && state.source === 'soundcloud' && player.webContents.id === webContentsId;
  if (!inSignIn && !inPlayer) return;
  if (Date.now() - botRetry.at < RETRY_QUIET_MS) return;
  if (inSignIn && botRetry.win !== win) {          // first block in this window: one fresh try
    botRetry = { win, at: Date.now() };
    await forgetBotVerdict();
    if (!win.isDestroyed()) win.loadURL(SERVICES.soundcloud.signin).catch(() => {});
    return;
  }
  botRetry.at = Date.now();
  errorHoldUntil = Date.now() + 20000;
  update({ error: inSignIn ? BOT_BLOCKED.signin : BOT_BLOCKED.player });
  if (inSignIn) {
    await forgetBotVerdict();                      // so the next try starts clean
    if (!win.isDestroyed()) win.close();
  }
}

// ── Accounts ────────────────────────────────────────────────────────────────

/** A current-looking desktop Firefox user agent for the YouTube sign-in window. */
function firefoxUA() {
  // Firefox ships every 4 weeks; 128 came out 2024-07-09. Stay one behind the
  // estimate so it's never a version that doesn't exist yet.
  const weeks4 = Math.floor((Date.now() - Date.UTC(2024, 6, 9)) / (28 * 864e5));
  const v = Math.max(128, 128 + weeks4 - 1);
  const os = process.platform === 'darwin' ? 'Macintosh; Intel Mac OS X 10.15'
    : process.platform === 'win32' ? 'Windows NT 10.0; Win64; x64'
    : 'X11; Linux x86_64';
  return `Mozilla/5.0 (${os}; rv:${v}.0) Gecko/20100101 Firefox/${v}.0`;
}
function isDisguisedRequest(details) {
  const win = signInWins.get('youtube');
  return !!(win && !win.isDestroyed() && details.webContentsId === win.webContents.id);
}

/** Re-read who's signed in where; updates state.accounts. */
async function checkAccounts() {
  const ses = prepareSession();
  const accounts = { ...state.accounts };
  for (const [id, svc] of Object.entries(SERVICES)) {
    try {
      const cookies = await ses.cookies.get(svc.cookieQuery);
      accounts[id] = cookies.some((c) => svc.loginCookies.has(c.name) && c.value);
    } catch (_) { /* session going away */ }
  }
  accounts.spotify = spotify.status();
  update({ accounts });
  // SoundCloud's sign-in has no "you're done" page: close its window once logged in.
  for (const [id, finish] of signInFinish) {
    if (accounts[id] && !SERVICES[id].signInDone) setTimeout(finish, 1200);
  }
  return accounts;
}

/** Reload the player so it picks up a new (or no) account. */
function reloadPlayer() {
  if (!playerAlive()) return;
  kick = { at: Date.now() + AUTOPLAY_KICK_MS, until: Date.now() + AUTOPLAY_KICK_GIVE_UP_MS };
  reapplyModes();
  player.webContents.reload();
}

function openSignIn(service) {
  const svc = SERVICES[service];
  if (!svc) return;
  const open = signInWins.get(service);
  if (open && !open.isDestroyed()) {
    if (open.isMinimized()) open.restore();
    open.show();
    open.focus();
    return;
  }
  prepareSession();
  const win = new BrowserWindow({
    width: 520,
    height: 700,
    ...svc.size,
    title: `Sign in to ${svc.label}`,
    icon: path.join(__dirname, 'img', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    autoHideMenuBar: true,
    backgroundColor: '#ffffff',
    webPreferences: {
      partition: PARTITION,          // same cookies as the player
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      preload: svc.disguise ? path.join(__dirname, 'music-signin-preload.js') : undefined,
    },
  });
  signInWins.set(service, win);
  if (svc.disguise) win.webContents.setUserAgent(firefoxUA());
  win.setMenu(null);
  guardContents(win.webContents);
  win.on('page-title-updated', (e) => e.preventDefault());

  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    checkAccounts().then((a) => { if (a[service] && state.source === service) reloadPlayer(); });
    if (!win.isDestroyed()) win.close();
  };
  signInFinish.set(service, finish);
  if (svc.signInDone) {
    win.webContents.on('did-navigate', (_e, url) => { if (svc.signInDone(url)) finish(); });
  }
  win.on('closed', () => {
    if (signInWins.get(service) === win) { signInWins.delete(service); signInFinish.delete(service); }
    checkAccounts();
  });
  win.loadURL(svc.signin).catch(() => { /* shows Chromium's own error page */ });
}

/** Forget one service's sign-in (only that site's cookies and storage). */
async function signOut(service) {
  const svc = SERVICES[service];
  if (!svc) return getState();
  const open = signInWins.get(service);
  if (open && !open.isDestroyed()) open.close();
  const ses = prepareSession();
  try {
    const cookies = await ses.cookies.get({});
    await Promise.all(cookies
      .filter((c) => svc.signOutDomains.some((re) => re.test(String(c.domain || '').replace(/^\./, ''))))
      .map((c) => ses.cookies.remove(`http${c.secure ? 's' : ''}://${String(c.domain).replace(/^\./, '')}${c.path || '/'}`, c.name).catch(() => {})));
    for (const origin of svc.signOutOrigins) {
      await ses.clearStorageData({ origin, storages: ['localstorage', 'indexdb', 'serviceworkers', 'cachestorage'] }).catch(() => {});
    }
  } catch (_) { /* best effort */ }
  await checkAccounts();
  if (state.source === service) reloadPlayer();
  return getState();
}

// ── The player window (YouTube Music / SoundCloud) ──────────────────────────

function playerAlive() {
  return !!(player && !player.isDestroyed() && !player.webContents.isDestroyed());
}

function ensurePlayer() {
  if (playerAlive()) return player;
  prepareSession();

  player = new BrowserWindow({
    width: 1100,
    height: 760,
    minWidth: 480,
    minHeight: 400,
    show: false,
    title: 'John Mintal - Music player',
    autoHideMenuBar: true,
    backgroundColor: '#030303',
    webPreferences: {
      partition: PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      autoplayPolicy: 'no-user-gesture-required',
      backgroundThrottling: false,
      spellcheck: false,
      preload: path.join(__dirname, 'music-player-preload.js'),
    },
  });
  player.setMenu(null);
  const win = player;
  const wc = win.webContents;
  guardContents(wc);

  // Keep the window title ours (the sites set their own as tracks change).
  win.on('page-title-updated', (e) => e.preventDefault());
  // While music plays, the sites ask "leave this page?" before unloading. In
  // a browser that's a pop-up; here it silently cancels the navigation, so
  // picking another playlist did nothing and the old one kept playing.
  // Switching playlists is always on purpose: always let the page go.
  wc.on('will-prevent-unload', (e) => e.preventDefault());

  // The window X only hides the player so music keeps going.
  win.on('close', (e) => {
    if (!quitting) { e.preventDefault(); win.hide(); }
  });
  win.on('show', () => update({ visible: true }));
  win.on('hide', () => update({ visible: false }));
  win.on('closed', () => {
    if (player === win) {
      player = null;
      stopPolling();
      if (!quitting) update({ ...blankState(), error: state.error });
    }
  });

  wc.on('did-fail-load', (_e, code, desc, _url, isMainFrame) => {
    if (!isMainFrame || code === -3 /* ERR_ABORTED: superseded by another navigation */) return;
    update({ playing: false, error: `couldn't reach ${serviceName()} (${desc || code}). are you online?` });
  });
  wc.on('render-process-gone', (_e, details) => {
    const reason = details && details.reason;
    if (reason === 'clean-exit') return;
    destroyPlayer();
    update({ ...blankState(), error: 'the music player crashed :< hit play on a playlist to try again.' });
  });
  wc.on('unresponsive', () => update({ error: 'the music player is being slow... hang on.' }));
  wc.on('responsive', () => { if (state.error && state.error.startsWith('the music player is being slow')) update({ error: null }); });

  return win;
}

const serviceName = () => (SERVICES[state.source] ? SERVICES[state.source].label.toLowerCase() : 'the music site');

function destroyPlayer() {
  stopPolling();
  const win = player;
  player = null;
  if (win && !win.isDestroyed()) win.destroy();
}

// ── Page-side scripting ─────────────────────────────────────────────────────
// Everything runs inside the player page, defensively: the page might still
// be loading, be a sign-in/consent page, or have changed its markup.
// window.__jmMedia is the media element that last started playing (see
// music-player-preload.js); SoundCloud's <audio> is never in the DOM.

const PAGE_PRELUDE = `
  const q = (s) => { try { return document.querySelector(s); } catch (_) { return null; } };
  const isSC = SRC === 'soundcloud';
  const v = window.__jmMedia || q('video.html5-main-video') || q('video') || q('audio');
  const mp = isSC ? null : q('#movie_player');
  const has = (o, f) => !!(o && typeof o[f] === 'function');
  const click = (...sels) => {
    for (const s of sels) { const el = q(s); if (el && !el.disabled) { el.click(); return true; } }
    return false;
  };
  const hasMedia = !!(v && (v.currentSrc || v.src));
  // Song position/length in seconds, as the site itself shows them. The media
  // element's own clock can't be trusted for this: YouTube Music plays a
  // playlist gaplessly on one stream, so after a while (or after the computer
  // wakes from sleep) the element reports the whole session (51:34 / 53:43)
  // instead of the song. The site's player always knows the current song.
  const clock = (s) => {
    const el = q(s); const t = el ? (el.textContent || '').trim() : '';
    if (!/^\\d+(:\\d{1,2}){1,2}$/.test(t)) return NaN;
    return t.split(':').reduce((acc, n) => acc * 60 + Number(n), 0);
  };
  const times = () => {
    if (has(mp, 'getCurrentTime') && has(mp, 'getDuration')) {
      const p = Number(mp.getCurrentTime()), d = Number(mp.getDuration());
      if (isFinite(p) && isFinite(d) && d > 0) return { pos: Math.max(0, Math.min(p, d)), dur: d };
    }
    if (isSC) {
      const p = clock('.playbackTimeline__timePassed span[aria-hidden="true"]');
      const d = clock('.playbackTimeline__duration span[aria-hidden="true"]');
      if (isFinite(p) && isFinite(d) && d > 0) return { pos: Math.min(p, d), dur: d };
    }
    return { pos: hasMedia ? v.currentTime : 0, dur: hasMedia && isFinite(v.duration) ? v.duration : 0 };
  };
  const mediaPlay = () => { const p = v.play(); if (p && p.catch) p.catch(() => {}); };
  const play = () => {
    if (isSC) {
      // SoundCloud's own button keeps its UI in sync; nothing loaded yet = the playlist's big play button
      if (hasMedia) { if (v.paused && !click('.playControl')) mediaPlay(); return true; }
      return click('.fullHero__playButton .sc-button-play', '.fullHero .sc-button-play', '.sc-button-play.sc-button-xlarge',
                   '.listenEngagement .sc-button-play', '.sc-button-play', '.playControl');
    }
    if (hasMedia) { if (v.paused) mediaPlay(); return true; }
    if (has(mp, 'playVideo')) { mp.playVideo(); return true; }
    return click('ytmusic-player-bar #play-pause-button',
                 'ytmusic-responsive-header-renderer ytmusic-play-button-renderer',
                 'ytmusic-detail-header-renderer ytmusic-play-button-renderer',
                 '#play-button button', '#play-button');
  };
  const pause = () => {
    if (hasMedia) { if (!v.paused && !(isSC && click('.playControl.playing'))) v.pause(); return true; }
    if (has(mp, 'pauseVideo')) { mp.pauseVideo(); return true; }
    return false;
  };
  // Shuffle/repeat buttons in the site's player bar. (YT Music's bar has a
  // second copy of repeat in its overflow menu: #expand-repeat.)
  const SHUFFLE_BTN = isSC ? 'button.shuffleControl' : 'ytmusic-player-bar .shuffle';
  const REPEAT_BTN = isSC ? 'button.repeatControl' : 'ytmusic-player-bar .repeat:not(#expand-repeat)';
  const REPEAT_ORDER = isSC ? ['off', 'one', 'all'] : ['off', 'all', 'one'];   // what each click steps through
  const readModes = () => {
    let shuffle = null, repeat = null;
    const sb = q(SHUFFLE_BTN), rb = q(REPEAT_BTN);
    if (isSC) {
      if (sb) shuffle = sb.classList.contains('m-shuffling');
      if (rb) repeat = rb.classList.contains('m-one') ? 'one' : rb.classList.contains('m-all') ? 'all' : 'off';
    } else {
      const bar = q('ytmusic-player-bar');
      if (bar && sb) shuffle = bar.hasAttribute('shuffle-on');
      const rm = bar && rb ? bar.getAttribute('repeat-mode') : null;
      if (rm) repeat = rm === 'ONE' ? 'one' : rm === 'ALL' ? 'all' : 'off';
    }
    return { shuffle, repeat };
  };
`;

function pageCommand(action, value) {
  switch (action) {
    case 'play':   return 'return play();';
    case 'pause':  return 'return pause();';
    case 'toggle': return 'return (hasMedia && !v.paused) ? pause() : play();';
    case 'next':
      return `return click('.skipControl__next', 'ytmusic-player-bar .next-button', 'tp-yt-paper-icon-button.next-button', '.next-button')
                 || (has(mp, 'nextVideo') && (mp.nextVideo(), true));`;
    case 'prev':
      return `return click('.skipControl__previous', 'ytmusic-player-bar .previous-button', 'tp-yt-paper-icon-button.previous-button', '.previous-button')
                 || (has(mp, 'previousVideo') && (mp.previousVideo(), true));`;
    case 'seek':
      return `if (!hasMedia) return false;
              const d = times().dur;
              const t = Math.max(0, Math.min(${value}, d ? d - 0.5 : ${value}));
              if (has(mp, 'seekTo')) mp.seekTo(t, true); else v.currentTime = t;
              return true;`;
    case 'volume':
      return `if (has(mp, 'setVolume')) { mp.setVolume(${value}); if (${value} > 0 && has(mp, 'unMute')) mp.unMute(); }
              if (v) { v.volume = ${value} / 100; if (${value} > 0) v.muted = false; }
              return !!(v || mp);`;
    case 'modes':   // value = { shuffle: bool | null, repeat: mode | null }; null = leave it
      return `const want = ${JSON.stringify(value)};
              const cur = readModes();
              let did = false;
              if (typeof want.shuffle === 'boolean' && cur.shuffle !== null && cur.shuffle !== want.shuffle) did = click(SHUFFLE_BTN) || did;
              if (want.repeat && cur.repeat !== null && cur.repeat !== want.repeat) {
                const n = (REPEAT_ORDER.indexOf(want.repeat) - REPEAT_ORDER.indexOf(cur.repeat) + 3) % 3;
                for (let i = 0; i < n; i++) did = click(REPEAT_BTN) || did;
              }
              return did;`;
    default: return 'return false;';
  }
}

const READ_STATE = `
  const md = (navigator.mediaSession && navigator.mediaSession.metadata) || null;
  const text = (s) => { const el = q(s); return el ? (el.getAttribute('title') || el.textContent || '').trim() : ''; };
  let title = md && md.title ? md.title : (text('ytmusic-player-bar .title') || text('.playbackSoundBadge__titleLink'));
  let artist = md && md.artist ? md.artist : '';
  let album = md && md.album ? md.album : '';
  if (!artist && isSC) artist = text('.playbackSoundBadge__lightLink');
  if (!artist && !isSC) {
    const parts = text('ytmusic-player-bar .byline').split(/\\s*\\u2022\\s*/);
    artist = parts[0] || '';
    if (!album && parts.length > 2) album = parts[1] || '';
  }
  if (/\\s(views?|likes?|plays?)$/i.test(album)) album = '';   // video bylines show counts, not albums
  let artwork = '';
  if (md && md.artwork && md.artwork.length) artwork = md.artwork[md.artwork.length - 1].src || '';
  if (!artwork) { const img = q('ytmusic-player-bar .image'); if (img && img.src) artwork = img.src; }
  if (!artwork && isSC) {
    const el = q('.playbackSoundBadge .sc-artwork span') || q('.playbackSoundBadge .sc-artwork');
    const m = el && /url\\(["']?([^"')]+)["']?\\)/.exec(getComputedStyle(el).backgroundImage || '');
    if (m) artwork = m[1];
  }
  let volume = null;
  if (has(mp, 'getVolume')) { volume = mp.getVolume(); if (has(mp, 'isMuted') && mp.isMuted()) volume = 0; }
  else if (v) volume = v.muted ? 0 : v.volume * 100;
  const ad = !isSC && !!((mp && mp.classList && mp.classList.contains('ad-showing')) || q('.ad-showing'));
  const tm = hasMedia ? times() : { pos: 0, dur: 0 };
  const modes = readModes();
  return {
    ad,
    hasMedia,
    shuffle: modes.shuffle,
    repeat: modes.repeat,
    paused: hasMedia ? v.paused : true,
    ended: hasMedia ? v.ended : false,
    position: tm.pos,
    duration: tm.dur,
    volume, title, artist, album, artwork,
  };
`;

async function runInPage(body) {
  if (!playerAlive()) return null;
  const wc = player.webContents;
  const code = `(() => { try { const SRC = ${JSON.stringify(state.source)}; ${PAGE_PRELUDE}\n${body} } catch (e) { return { __err: String(e && e.message || e) }; } })()`;
  try {
    // userGesture=true lets play() through even if autoplay is blocked.
    return await wc.executeJavaScript(code, true);
  } catch (_) {
    return null;   // page navigating / not ready
  }
}

// ── State polling + broadcast ───────────────────────────────────────────────

const clampStr = (s, n) => (typeof s === 'string' ? s : '').replace(/\s+/g, ' ').trim().slice(0, n);
const num = (x, lo, hi) => { const n = Number(x); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : lo; };
const httpsOnly = (s) => (/^https:\/\//i.test(s || '') ? String(s).slice(0, 2048) : '');

async function poll() {
  if (pollInFlight || !playerAlive() || state.source === 'spotify') return;
  pollInFlight = true;
  const seqAtStart = volumeSeq;
  try {
    const r = await runInPage(READ_STATE);
    if (!r || r.__err || !playerAlive()) return;

    const patch = {
      playing: !!r.hasMedia && !r.paused && !r.ended,
      title: r.ad ? 'quick ad break' : clampStr(r.title, 300),
      artist: r.ad ? 'your music is up next' : clampStr(r.artist, 300),
      album: r.ad ? '' : clampStr(r.album, 300),
      artwork: r.ad ? '' : httpsOnly(r.artwork),
      position: Math.round(num(r.position, 0, 1e6)),
      duration: Math.round(num(r.duration, 0, 1e6)),
    };
    // A volume command that ran while this read was in flight makes the read's
    // volume stale: don't report it, and don't mistake it for a slider change.
    if (r.volume != null && r.hasMedia && seqAtStart === volumeSeq) patch.volume = Math.round(num(r.volume, 0, 100));

    // The sites can reset volume when a new track starts; keep the user's choice.
    // Mid-track changes come from the user touching the site's own slider, so adopt those.
    if (desiredVolume != null && patch.volume != null && Math.abs(patch.volume - desiredVolume) > 1) {
      const newTrack = patch.title !== state.title || patch.position < 3;
      if (newTrack) { runInPage(pageCommand('volume', desiredVolume)); patch.volume = desiredVolume; }
      else desiredVolume = patch.volume;
    }

    // Shuffle/repeat (see wantShuffle): press the user's choice in once
    // something is playing, else follow the page.
    if (Date.now() >= modesHoldUntil && (r.shuffle != null || r.repeat != null)) {
      const differs = (wantShuffle != null && r.shuffle != null && r.shuffle !== wantShuffle)
        || (wantRepeat != null && r.repeat != null && r.repeat !== wantRepeat);
      if (modesPending > 0) {
        // (music never starting doesn't hold it up forever)
        if (r.hasMedia || Date.now() - modesAfterLoad > AUTOPLAY_KICK_GIVE_UP_MS) {
          if (differs) { modesPending--; pushModes(); } else modesPending = 0;
        }
      } else {
        if (r.shuffle != null) wantShuffle = !!r.shuffle;
        if (REPEAT_MODES.includes(r.repeat)) wantRepeat = r.repeat;
      }
    }
    patch.shuffle = !!wantShuffle;
    patch.repeat = wantRepeat || 'off';

    // One-time autoplay nudge after a load.
    if (kick && Date.now() >= kick.at) {
      if (patch.playing || Date.now() > kick.until) kick = null;
      else { kick.at = Date.now() + 4000; runInPage(pageCommand('play')); }
    }
    // Playback recovering clears an old error, but not one the user just caused.
    if (patch.playing && state.error && Date.now() >= errorHoldUntil) patch.error = null;
    update(patch);
    // the recap's listening log (an ad break isn't listening)
    history.sample({ ...state, playing: patch.playing && !r.ad }, 3 * POLL_MS / 1000);
  } finally {
    pollInFlight = false;
  }
}

/** Press the wanted shuffle/repeat into the player page (only the buttons that differ). */
function pushModes() {
  modesHoldUntil = Date.now() + MODES_SETTLE_MS;
  return runInPage(pageCommand('modes', { shuffle: wantShuffle, repeat: wantRepeat }));
}
/** A new page in the player: its buttons start however the site likes, so apply ours again. */
function reapplyModes() {
  modesPending = MODES_TRIES;
  modesAfterLoad = Date.now();
  modesHoldUntil = 0;
}

function startPolling() {
  if (pollTimer) return;
  pollTimer = setInterval(poll, POLL_MS);
}
function stopPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
  kick = null;
}

function update(patch) {
  state = { ...state, ...patch };
  if (playerAlive() && state.source !== 'spotify') state.visible = player.isVisible();
  broadcast();
}

function broadcast() {
  const json = JSON.stringify(state);
  if (json === lastBroadcast) return;
  lastBroadcast = json;
  const skip = new Set([player, ...signInWins.values()]);
  for (const win of BrowserWindow.getAllWindows()) {
    if (skip.has(win) || win.isDestroyed() || win.webContents.isDestroyed()) continue;
    // only the app's own pages (file://) get the state; sign-in popups and the like don't
    if (!win.webContents.getURL().startsWith('file:')) continue;
    try { win.webContents.send('music-state', state); } catch (_) { /* window closing */ }
  }
}

function getState() {
  return { ...state };
}

// ── Spotify (remote control of the Spotify app) ─────────────────────────────

function startSpotifyPolling() {
  if (!spotifyTimer) spotifyTimer = setInterval(spotifyPoll, SPOTIFY_POLL_MS);
}
function stopSpotifyPolling() {
  if (spotifyTimer) clearInterval(spotifyTimer);
  spotifyTimer = null;
}

async function spotifyPoll() {
  if (spotifyPollBusy || state.source !== 'spotify') return;
  spotifyPollBusy = true;
  try {
    const np = await spotify.nowPlaying();
    const patch = {
      playing: !!np.playing,
      title: clampStr(np.title, 300),
      artist: clampStr(np.artist, 300),
      album: clampStr(np.album, 300),
      artwork: httpsOnly(np.artwork),
      position: Math.round(num(np.position, 0, 1e6)),
      duration: Math.round(num(np.duration, 0, 1e6)),
    };
    if (np.volume != null && !spotifyVolTimer) patch.volume = Math.round(num(np.volume, 0, 100));
    // shuffle/repeat: follow the Spotify app (unless a toggle here is still on its way)
    if (Date.now() >= modesHoldUntil) {
      if (np.shuffle != null) wantShuffle = !!np.shuffle;
      if (REPEAT_MODES.includes(np.repeat)) wantRepeat = np.repeat;
      patch.shuffle = !!wantShuffle;
      patch.repeat = wantRepeat || 'off';
    }
    // follow the Spotify app if the user switches playlists there
    if (np.contextUri) { const r = resolveMusicUrl(np.contextUri); if (r.url) patch.url = r.url; }
    if (state.error && Date.now() >= errorHoldUntil) patch.error = null;
    if (state.source === 'spotify') {
      update(patch);
      history.sample(state, 2 * SPOTIFY_POLL_MS / 1000);   // the recap's listening log
    }
  } catch (e) {
    if (e.code === 'NOT_CONNECTED' && state.source === 'spotify') {
      // signed out (or Spotify revoked the login): stop polling and say so
      stopSpotifyPolling();
      update({ ...blankState(), error: e.message });
      checkAccounts();
    } else if (Date.now() >= errorHoldUntil && state.source === 'spotify') {
      update({ error: e.message });
    }
  } finally {
    spotifyPollBusy = false;
  }
}

async function loadSpotify(target) {
  destroyPlayer();                                   // stop whatever the in-app player was doing
  update({ ...blankState(), active: true, source: 'spotify', url: target.url, title: '', error: null });
  startSpotifyPolling();
  try {
    await spotify.play(target.uri);
    // carry the shuffle/repeat picked here over to the Spotify app
    modesHoldUntil = Date.now() + 2 * SPOTIFY_POLL_MS;
    if (wantShuffle != null) await spotify.shuffle(wantShuffle).catch(() => {});
    if (wantRepeat != null) await spotify.repeat(wantRepeat).catch(() => {});
  } catch (e) {
    errorHoldUntil = Date.now() + 8000;
    update({ error: e.message });
  }
  setTimeout(spotifyPoll, 800);
  return getState();
}

async function spotifyCommand(action, p) {
  try {
    switch (action) {
      case 'play':   await spotify.resume(); update({ playing: true }); break;
      case 'pause':  await spotify.pause(); update({ playing: false }); break;
      case 'toggle':
        if (state.playing) { await spotify.pause(); update({ playing: false }); }
        else { await spotify.resume(); update({ playing: true }); }
        break;
      case 'next':   await spotify.next(); break;
      case 'prev':   await spotify.previous(); break;
      case 'shuffle': case 'repeat':
        setModes(action, p.value);
        modesHoldUntil = Date.now() + 2 * SPOTIFY_POLL_MS;   // polls before Spotify catches up would undo it
        if (action === 'shuffle') await spotify.shuffle(wantShuffle);
        else await spotify.repeat(wantRepeat);
        break;
      case 'seek': {
        const t = Math.max(0, Math.min(Number(p.value) || 0, 1e6));
        await spotify.seek(t);
        update({ position: Math.round(t) });
        break;
      }
      case 'volume': {
        // the slider fires a lot while dragging; Spotify rate-limits, so send the last value only
        const vol = Math.round(Math.max(0, Math.min(100, Number(p.value) || 0)));
        update({ volume: vol });
        clearTimeout(spotifyVolTimer);
        spotifyVolTimer = setTimeout(() => {
          spotifyVolTimer = null;
          spotify.volume(vol).catch((e) => { errorHoldUntil = Date.now() + 6000; update({ error: e.message }); });
        }, 400);
        return getState();
      }
      default: return getState();
    }
    if (state.error) update({ error: null });
  } catch (e) {
    errorHoldUntil = Date.now() + 6000;
    update({ error: e.message });
  }
  setTimeout(spotifyPoll, 600);
  return getState();
}

// ── Import playlists from signed-in accounts ────────────────────────────────

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Runs in the library page; returns [{ id, name, url }]. Link-based, so small
// markup changes don't break it.
const COLLECT = {
  youtube: `(() => {
    const out = new Map();
    for (const a of document.querySelectorAll('a[href]')) {
      let u; try { u = new URL(a.getAttribute('href'), location.href); } catch (_) { continue; }
      if (u.hostname !== 'music.youtube.com' || u.searchParams.get('v')) continue;
      let id = u.searchParams.get('list') || '';
      const m = u.pathname.match(/^\\/browse\\/VL([A-Za-z0-9_-]+)/);
      if (!id && m) id = m[1];
      if (!/^[A-Za-z0-9_-]{2,80}$/.test(id)) continue;
      const card = a.closest('ytmusic-two-row-item-renderer, ytmusic-responsive-list-item-renderer');
      if (!card) continue;                       // library tiles only, not the sidebar
      const t = card.querySelector('.title');
      const name = ((t && (t.getAttribute('title') || t.textContent)) || a.getAttribute('title') || a.getAttribute('aria-label') || a.textContent || '').replace(/\\s+/g, ' ').trim();
      if (name && !out.has(id)) out.set(id, { id, name, url: 'https://music.youtube.com/playlist?list=' + id });
    }
    window.scrollTo(0, document.documentElement.scrollHeight);
    return [...out.values()];
  })()`,
  soundcloud: `(() => {
    const out = new Map();
    for (const a of document.querySelectorAll('a[href]')) {
      let u; try { u = new URL(a.getAttribute('href'), location.href); } catch (_) { continue; }
      if (!/(^|\\.)soundcloud\\.com$/.test(u.hostname)) continue;
      const m = u.pathname.match(/^\\/([A-Za-z0-9_-]+)\\/sets\\/([A-Za-z0-9_-]+)\\/?$/);
      if (!m || m[1] === 'you') continue;
      const id = m[1] + '/' + m[2];
      const name = (a.getAttribute('title') || a.textContent || '').replace(/\\s+/g, ' ').trim();
      const prev = out.get(id);
      if (!prev || (!prev.name && name)) out.set(id, { id, name, url: 'https://soundcloud.com/' + m[1] + '/sets/' + m[2] });
    }
    window.scrollTo(0, document.documentElement.scrollHeight);
    return [...out.values()].filter((p) => p.name);
  })()`,
};

/** Open the service's library page in a hidden window and read the playlists off it. */
async function scrapeLibrary(service) {
  const svc = SERVICES[service];
  prepareSession();
  const win = new BrowserWindow({
    show: false, width: 1100, height: 900,
    webPreferences: { partition: PARTITION, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false, spellcheck: false },
  });
  win.webContents.setAudioMuted(true);
  guardContents(win.webContents);
  try {
    await Promise.race([win.loadURL(svc.library).catch(() => {}), wait(20000)]);
    const deadline = Date.now() + IMPORT_TIMEOUT_MS;
    let items = [];
    let stable = 0;
    while (Date.now() < deadline) {
      await wait(1500);
      if (win.isDestroyed()) break;
      const host = hostOf(win.webContents.getURL());
      if (host === 'accounts.google.com' || /\/signin/.test(win.webContents.getURL())) {
        throw new Error(`you're not signed in to ${svc.label.toLowerCase()} anymore. sign in again in settings.`);
      }
      const got = await win.webContents.executeJavaScript(COLLECT[service]).catch(() => null);
      if (!Array.isArray(got)) continue;
      // keep scrolling until the list stops growing (lazy-loaded libraries)
      if (got.length && got.length === items.length) { if (++stable >= 2) break; } else stable = 0;
      items = got;
    }
    return items.slice(0, 300).map((p) => ({ name: clampStr(p.name, 100), url: p.url }));
  } finally {
    if (!win.isDestroyed()) win.destroy();
  }
}

/** Playlists from every connected account: { playlists: [{ service, name, url }], errors: { service: msg } }. */
async function importPlaylists() {
  const accounts = await checkAccounts();
  const result = { playlists: [], errors: {}, services: [] };
  const jobs = [];
  for (const service of Object.keys(SERVICES)) {
    if (!accounts[service]) continue;
    result.services.push(service);
    jobs.push(scrapeLibrary(service)
      .then((list) => list.forEach((p) => result.playlists.push({ service, ...p })))
      .catch((e) => { result.errors[service] = e.message; }));
  }
  if (accounts.spotify && accounts.spotify.connected) {
    result.services.push('spotify');
    jobs.push(spotify.playlists()
      .then((list) => list.forEach((p) => result.playlists.push({ service: 'spotify', ...p })))
      .catch((e) => { result.errors.spotify = e.message; }));
  }
  await Promise.all(jobs);
  return result;
}

// ── Commands ────────────────────────────────────────────────────────────────

/** The shuffle/repeat buttons on the music page: remember the choice and show it right away. */
function setModes(action, value) {
  if (action === 'shuffle') wantShuffle = value === true;
  else wantRepeat = REPEAT_MODES.includes(value) ? value : 'off';
  update({ shuffle: !!wantShuffle, repeat: wantRepeat || 'off' });
}

function loadIntoPlayer(url, source) {
  if (state.source === 'spotify') { spotify.pause().catch(() => {}); stopSpotifyPolling(); }
  const win = ensurePlayer();
  kick = { at: Date.now() + AUTOPLAY_KICK_MS, until: Date.now() + AUTOPLAY_KICK_GIVE_UP_MS };
  reapplyModes();
  update({ active: true, playing: false, title: '', artist: '', album: '', artwork: '', position: 0, duration: 0, url, source, error: null });
  win.loadURL(url).catch(() => { /* did-fail-load reports real failures */ });
  startPolling();
}

async function command(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const action = typeof p.action === 'string' ? p.action : '';

  // account actions
  switch (action) {
    case 'signin':
      openSignIn(String(p.service || ''));
      return getState();
    case 'signout':
      return signOut(String(p.service || ''));
    case 'accounts':
      await checkAccounts();
      return getState();
    case 'spotify-connect':
      try {
        await spotify.connect(p.clientId);
        await checkAccounts();
        return { ...getState(), ok: true };
      } catch (e) {
        await checkAccounts();
        return { ...getState(), ok: false, message: e.message };
      }
    case 'spotify-disconnect':
      spotify.disconnect();
      if (state.source === 'spotify') { stopSpotifyPolling(); update({ ...blankState() }); }
      await checkAccounts();
      return getState();
    case 'import':
      return importPlaylists();
    default: break;
  }

  if (action === 'load') {
    const res = resolveMusicUrl(p.url);
    if (res.error) {
      errorHoldUntil = Date.now() + 6000;
      update({ error: res.error });
      return getState();
    }
    if (res.source === 'spotify') {
      if (!(state.accounts.spotify && state.accounts.spotify.connected)) {
        errorHoldUntil = Date.now() + 6000;
        update({ error: 'connect spotify in settings first, then this playlist will play in your spotify app!' });
        return getState();
      }
      return loadSpotify(res);
    }
    loadIntoPlayer(res.url, res.source);
    return getState();
  }

  if (action === 'stop') {
    kick = null;
    if (state.source === 'spotify') { stopSpotifyPolling(); spotify.pause().catch(() => {}); }
    destroyPlayer();
    update({ ...blankState(), error: null });
    return getState();
  }

  // Spotify playing: the controls drive the Spotify app
  if (state.source === 'spotify') {
    if (action === 'show') { shell.openExternal('spotify:').catch(() => {}); return getState(); }
    if (action === 'hide') return getState();
    return spotifyCommand(action, p);
  }

  switch (action) {
    case 'show': {
      if (!playerAlive()) {
        // Nothing loaded yet: open YT Music's home page so the user can browse.
        ensurePlayer();
        reapplyModes();
        update({ active: true, url: YT_HOME, source: 'youtube', error: null });
        player.loadURL(YT_HOME).catch(() => {});
        startPolling();
      }
      player.show();
      player.focus();
      update({ visible: true });
      return getState();
    }
    case 'hide':
      if (playerAlive()) player.hide();
      update({ visible: false });
      return getState();
    case 'play': case 'pause': case 'toggle': case 'next': case 'prev': {
      if (!playerAlive()) {
        if (action === 'pause') return getState();
        errorHoldUntil = Date.now() + 6000;
        update({ error: 'pick a playlist first and i\'ll spin it for you!' });
        return getState();
      }
      if (action !== 'play') kick = null;      // the user is driving now
      const ok = await runInPage(pageCommand(action));
      if (ok === true) {
        if (state.error) update({ error: null });
        if (action === 'play' || action === 'pause' || action === 'toggle') {
          const playing = action === 'play' ? true : action === 'pause' ? false : !state.playing;
          update({ playing });
        }
      }
      setTimeout(poll, 250);
      return getState();
    }
    case 'seek': {
      const value = Number(p.value);
      if (!Number.isFinite(value) || !playerAlive()) return getState();
      const t = Math.max(0, Math.min(value, 1e6));
      const ok = await runInPage(pageCommand('seek', t));
      if (ok === true) update({ position: Math.round(state.duration ? Math.min(t, state.duration) : t) });
      return getState();
    }
    case 'shuffle': case 'repeat':
      // nothing playing yet: just remembered, and applied to whatever plays next
      setModes(action, p.value);
      if (playerAlive()) {
        // the next polls check it took (still loading: once music starts, as after any load)
        if (modesPending === 0) modesAfterLoad = 0;
        modesPending = MODES_TRIES;
        await pushModes();
      }
      return getState();
    case 'volume': {
      const value = Number(p.value);
      if (!Number.isFinite(value)) return getState();
      const vol = Math.round(Math.max(0, Math.min(100, value)));
      desiredVolume = vol;
      const seq = ++volumeSeq;
      if (playerAlive()) await runInPage(pageCommand('volume', vol));
      // Report this command's own value (a poll may have touched desiredVolume during
      // the await), unless a newer volume command has already taken over.
      if (seq === volumeSeq) update({ volume: vol });
      return getState();
    }
    default:
      return getState();
  }
}

// ── Lifecycle ───────────────────────────────────────────────────────────────

function init() {
  if (initialized) return;
  initialized = true;
  ipcMain.handle('music-command', (_e, payload) => command(payload));
  ipcMain.handle('music-get-state', () => getState());
  // music recap (music-recap.html): totals for a range, and "forget my history"
  history.init(app.getPath('userData'));
  ipcMain.handle('music-stats', (_e, range) => history.stats(String(range || '')));
  ipcMain.handle('music-stats-clear', () => { history.clear(); return true; });
  app.on('before-quit', () => { quitting = true; });
  state.accounts.spotify = spotify.status();
  checkAccounts();
}

function dispose() {
  quitting = true;
  history.flush();                 // the last few minutes of listening
  clearTimeout(accountTimer);
  clearTimeout(spotifyVolTimer);
  stopSpotifyPolling();
  spotify.dispose();
  for (const win of signInWins.values()) if (!win.isDestroyed()) win.destroy();
  signInWins.clear();
  destroyPlayer();
}

module.exports = { init, dispose, getState, command, resolveMusicUrl };

// Test hooks (non-enumerable so the public shape stays the same).
Object.defineProperty(module.exports, '_internals', {
  enumerable: false,
  value: { SERVICES, PARTITION, scrapeLibrary, loadIntoPlayer, checkAccounts },
});
