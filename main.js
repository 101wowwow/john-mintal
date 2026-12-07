// ============================================================================
// John Mintal — main process
// - frameless main window (mainpage.html and friends): small / medium / large,
//   which zoom the 480x480 layout; dragged by the home page or a page's top bar;
//   a thin strip on top holds its minimize button (frame.js draws it)
// - desktop John (buddy.html): always on screen, drag him anywhere, double-click
//   opens the main window. He talks in a speech bubble (bubble.html) next to
//   wherever he is: when poked, and more often the higher the burnout score
// - task timer windows (timer.html), one per task, opened from the schedule
// - screen-time tracker (tracker.js) and music player (music-player.js:
//   YouTube Music + SoundCloud in a hidden window, Spotify via spotify.js)
// ============================================================================
'use strict';

const { app, BrowserWindow, Menu, ipcMain, screen, shell } = require('electron');
const path = require('path');
const fs = require('fs');

// Everything John saves (check-ins, streak, hats, screen time, settings,
// music sign-ins) lives in a folder Electron names after package.json's
// "name". The app was called "milpitas-hack-3" first, so keep using that
// folder: renaming the app must never look like a fresh install. Runs before
// anything reads or writes it. (Skipped if a folder was already chosen, e.g.
// by a test with its own throwaway profile.)
const DATA_FOLDER = 'milpitas-hack-3';
if (app.getPath('userData') === path.join(app.getPath('appData'), app.getName())) {
  app.setPath('userData', path.join(app.getPath('appData'), DATA_FOLDER));
}

const tracker = require('./tracker');
const musicPlayer = require('./music-player');

// Windows installer (Squirrel) launches the app during install/uninstall; bail out then.
let squirrelEvent = false;
try { squirrelEvent = !!require('electron-squirrel-startup'); } catch (_) { /* not installed via squirrel */ }

// Every page is laid out for 480x480. The bigger sizes zoom that layout, so
// nothing reflows and the pixel art keeps its proportions.
const BASE_SIZE = 480;
// Windows (except the John popup) can have a wood frame this wide around the
// page (theme.css --frame). With it on, windows are 2 x FRAME bigger than
// their layout, so the pages inside keep their exact size. Toggled in settings.
const FRAME = 8;
const WINDOW_SIZES = { small: 1, medium: 1.25, large: 1.5 };
const DEFAULT_WINDOW_SIZE = 'small';
// The main window is this much taller than its layout: a strip across the top
// with the minimize button (theme.css --titlebar must match).
const TITLEBAR = 24;
// Desktop John's window (layout px, zoomed like everything else): room for the
// small bust plus the tallest/widest hat. Only John himself catches the mouse.
const BUDDY_SIZE = { width: 96, height: 136 };
const BUDDY_MARGIN = 16;
// Throwing John: let go while moving and he glides on, bouncing off screen
// edges, until friction stops him. Speeds in screen px per second.
const FLING = {
  sampleMs: 80,        // release speed = cursor movement over this last stretch of the drag
  minSpeed: 400,       // slower than this on release: just put him down
  maxSpeed: 4500,
  drag: 2.2,           // exponential slow-down per second (air/floor friction)
  decel: 250,          // plus a steady slow-down, so he comes to a clean stop
  stopSpeed: 25,       // below this he's stopped
  bounce: 0.55,        // speed kept after hitting a screen edge
  ouchSpeed: 350,      // hitting an edge at least this fast makes him wince (> <)
};
// Speech bubble window: fixed width, height fits the line (bubble.html reports it).
const BUBBLE_WIDTH = 210;
const BUBBLE_GUESS_HEIGHT = 110;      // to decide above/below before the text is known
// John and his bubble stay above every other window. 'screen-saver' is the
// highest level macOS has (above full-screen apps and the Dock); Windows only
// has "topmost", and other topmost windows (full-screen video, pinned apps)
// can still land on top of him, so every so often he's lifted back up.
const ON_TOP_LEVEL = 'screen-saver';
const ON_TOP_EVERY_MS = 2000;
const TIMER_LAYOUT = { width: 320, height: 400 };   // timer.html layout, zoomed like the main window
const FIRST_POPUP_DELAY_MS = 10 * 1000;
const BG_COLOR = '#d7f0cc';           // theme.css --bg, avoids a white flash
// Taskbar / title-bar icon: John's head. Windows wants the .ico (it
// holds every size, so the taskbar picks a crisp one); other platforms the png.
// (macOS ignores window icons: the packaged app uses img/icon.icns, and
// `npm start` sets the Dock icon below.)
const APP_ICON = path.join(__dirname, 'img', process.platform === 'win32' ? 'icon.ico' : 'icon.png');

let mainWindow = null;
let buddyWindow = null;               // desktop John
let bubbleWindow = null;              // his speech bubble, while he's talking
const timerWindows = new Map();       // schedule card id -> its timer BrowserWindow
let mascotTimer = null;
let onTopTimer = null;                // keeps desktop John above other windows
let mascotCycleStartedAt = 0;         // when the current "John says hi" countdown began
let lastBurnoutScore = 0;
let windowSize = DEFAULT_WINDOW_SIZE;
let frameOn = true;                   // wood window frame (settings)
let dialogueOn = true;                // John's speech bubbles (settings)
let buddyOn = true;                   // desktop John shown at all (settings)
let bounceOn = true;                  // throwing him sends him flying (settings)
let floatOn = true;                   // his gentle idle bob (settings)
let hurtOn = true;                    // red flash + sparks when he bonks an edge hard (settings)
let startAtLogin = null;              // start with the computer (settings); null: never set yet, so it gets turned on
let throws = 0;                       // throws that sent desktop John into a screen edge (unlocks window borders)
let border = 'wood';                  // window border look (john's closet), drawn when the frame is on
let buddyPos = null;                  // where desktop John was left ({x, y}, screen px)
let buddyTop = 40;                    // layout px from his window's top to the top of his head/hat
let buddyGaps = { left: 14, right: 14, bottom: 2 };   // layout px from his window's sides/bottom to John himself (buddy.html)
let buddyDrag = null;                 // { dx, dy, timer, moved, samples } while he's being dragged
let buddyFling = null;                // { x, y, vx, vy, last, timer } while he's flying after a throw
let mainZoom = 1;                     // zoom actually applied (smaller if the screen is)

/** Frame width in layout px (0 when the frame is off). */
const frameWidth = () => (frameOn ? FRAME : 0);
/** Main window edge in layout px, frame included. */
const outerSize = () => BASE_SIZE + 2 * frameWidth();
let shuttingDown = false;

// ── Persisted mascot state (so the popup cadence survives restarts) ─────────

function statePath() {
  return path.join(app.getPath('userData'), 'mascot-state.json');
}
function loadMascotState() {
  try {
    const data = JSON.parse(fs.readFileSync(statePath(), 'utf8'));
    const n = Number(data && data.lastBurnoutScore);
    lastBurnoutScore = Number.isFinite(n) ? clampScore(n) : 0;
  } catch (_) {
    lastBurnoutScore = 0;
  }
}
function saveMascotState() {
  const body = JSON.stringify({ lastBurnoutScore, savedAt: new Date().toISOString() });
  fs.promises.writeFile(statePath(), body, 'utf8').catch((err) => {
    console.warn('[main] could not save mascot state:', err.message);
  });
}

// ── Persisted window size + frame ───────────────────────────────────────────

function windowPrefsPath() {
  return path.join(app.getPath('userData'), 'window-prefs.json');
}
function loadWindowPrefs() {
  let data = null;
  try { data = JSON.parse(fs.readFileSync(windowPrefsPath(), 'utf8')); } catch (_) { /* first run */ }
  windowSize = WINDOW_SIZES[data && data.size] ? data.size : DEFAULT_WINDOW_SIZE;
  frameOn = !(data && data.frame === false);
  dialogueOn = !(data && data.dialogue === false);
  buddyOn = !(data && data.buddyShown === false);
  bounceOn = !(data && data.bounce === false);
  floatOn = !(data && data.float === false);
  hurtOn = !(data && data.hurt === false);
  startAtLogin = data && typeof data.login === 'boolean' ? data.login : null;
  const n = Number(data && data.throws);
  throws = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  // a border that isn't unlocked (anymore) goes back to wood: y2k needed 100
  // throws in 1.5.1, it needs 200 now
  border = borderUnlocked(data && data.border) ? data.border : 'wood';
  const b = data && data.buddy;
  buddyPos = b && Number.isFinite(b.x) && Number.isFinite(b.y) ? { x: Math.round(b.x), y: Math.round(b.y) } : null;
}
function saveWindowPrefs() {
  const body = JSON.stringify({
    size: windowSize, frame: frameOn, dialogue: dialogueOn, buddyShown: buddyOn, bounce: bounceOn, float: floatOn, hurt: hurtOn,
    login: startAtLogin, throws, border, buddy: buddyPos,
  });
  fs.promises.writeFile(windowPrefsPath(), body, 'utf8').catch((err) => {
    console.warn('[main] could not save window prefs:', err.message);
  });
}
/**
 * Main window size in px (frame + top strip included) for the current preset,
 * shrunk if the screen is too small for it (never below 1x), and its zoom.
 */
function mainPixels(workArea) {
  const outer = outerSize();
  const tall = outer + TITLEBAR;
  const want = WINDOW_SIZES[windowSize] || 1;
  const zoom = Math.max(1, Math.min(want, workArea.width / outer, workArea.height / tall));
  const width = Math.round(outer * zoom);
  return { width, height: Math.round(tall * zoom), zoom: width / outer };
}
const clamp = (n, lo, hi) => Math.max(lo, Math.min(n, hi));
/** Move a rectangle so it sits fully inside the work area of the screen it's (mostly) on. */
function keepOnScreen(b) {
  const area = screen.getDisplayMatching(b).workArea;
  return {
    x: Math.round(clamp(b.x, area.x, area.x + area.width - b.width)),
    y: Math.round(clamp(b.y, area.y, area.y + area.height - b.height)),
    width: b.width,
    height: b.height,
  };
}

/**
 * Desktop John's window is see-through room around him (his hat, the bob).
 * His own edges inside it, in screen px: the gaps from each window edge.
 */
function buddyInsets() {
  return {
    left: buddyGaps.left * mainZoom,
    right: buddyGaps.right * mainZoom,
    top: Math.max(0, buddyTop - 2) * mainZoom,     // - his 2px rim
    bottom: buddyGaps.bottom * mainZoom,
  };
}
/** Like keepOnScreen, but for John: he stays on screen, his empty window margin may not. */
function keepBuddyOnScreen(b) {
  const i = buddyInsets();
  const area = screen.getDisplayMatching(b).workArea;
  return {
    x: Math.round(clamp(b.x, area.x - i.left, area.x + area.width - b.width + i.right)),
    y: Math.round(clamp(b.y, area.y - i.top, area.y + area.height - b.height + i.bottom)),
    width: b.width,
    height: b.height,
  };
}

function clampScore(n) {
  return Math.max(0, Math.min(100, n));
}

// ── Local-only window hardening ─────────────────────────────────────────────
// Our windows run with nodeIntegration, so they must never navigate to remote
// content. Local page-to-page links are fine; web links go to the browser.

function keepLocal(win) {
  const wc = win.webContents;
  wc.on('will-navigate', (e, url) => {
    if (url.startsWith('file:')) return;
    e.preventDefault();
    if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
  });
  wc.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
}

const LOCAL_WEB_PREFS = {
  contextIsolation: false,
  nodeIntegration: true,
  spellcheck: false,
};

// On Windows a frameless, non-resizable window keeps an invisible resize
// border that eats into its size (a 480x480 window came out 455x469), which
// crops the zoomed layout. Dropping the thick frame makes sizes exact.
const EXACT_SIZE = { thickFrame: false };

// ── Start with the computer ─────────────────────────────────────────────────
// On by default (the first launch of the installed app turns it on), off in
// settings. Started at login, the main window opens minimized (hidden on a
// Mac) so it doesn't pop up on every boot; desktop John is out as usual.
// Only the installed app does this: `npm start` would register Electron itself.

const AT_LOGIN_ARG = '--at-login';
/**
 * Windows: the installer keeps each version in its own app-x.y.z folder, so
 * the login item starts Update.exe, which runs whichever version is newest.
 */
function loginItemOptions() {
  if (process.platform !== 'win32') return {};
  return {
    path: path.resolve(path.dirname(process.execPath), '..', 'Update.exe'),
    args: ['--processStart', `"${path.basename(process.execPath)}"`, '--process-start-args', `"${AT_LOGIN_ARG}"`],
  };
}
function loginSupported() {
  if (!app.isPackaged) return false;
  if (process.platform === 'darwin') return true;
  return process.platform === 'win32' && fs.existsSync(loginItemOptions().path);
}
/** Whether it really starts at login (Windows: also off if turned off in Task Manager). */
function loginState() {
  if (!loginSupported()) return { supported: false, on: false };
  try {
    const s = app.getLoginItemSettings(loginItemOptions());
    const on = process.platform === 'win32' && typeof s.executableWillLaunchAtLogin === 'boolean'
      ? s.executableWillLaunchAtLogin : !!s.openAtLogin;
    return { supported: true, on };
  } catch (_) {
    return { supported: true, on: !!startAtLogin };
  }
}
function setStartAtLogin(on) {
  if (!loginSupported()) return loginState();
  try {
    app.setLoginItemSettings({ openAtLogin: !!on, ...loginItemOptions() });
    startAtLogin = !!on;
    saveWindowPrefs();
  } catch (err) {
    console.warn('[main] could not change start at login:', err.message);
  }
  return loginState();
}
/** This launch came from the computer starting up (not someone opening the app). */
function launchedAtLogin() {
  if (process.argv.includes(AT_LOGIN_ARG)) return true;
  if (process.platform !== 'darwin') return false;
  try { return !!app.getLoginItemSettings().wasOpenedAtLogin; } catch (_) { return false; }
}

// ── Main window ─────────────────────────────────────────────────────────────

function createMainWindow({ quiet = false } = {}) {
  const { width, height, zoom } = mainPixels(screen.getPrimaryDisplay().workArea);
  mainZoom = zoom;
  const win = new BrowserWindow({
    width,
    height,
    useContentSize: true,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    frame: false,
    ...EXACT_SIZE,
    show: false,
    title: 'John Mintal',
    icon: APP_ICON,
    backgroundColor: BG_COLOR,
    webPreferences: { ...LOCAL_WEB_PREFS },   // zoom: keepZoom (never a zoomFactor here)
  });
  mainWindow = win;
  keepLocal(win);
  // Page-to-page links must keep the chosen zoom.
  keepZoom(win);
  warpOnShowHide(win);
  win.once('ready-to-show', () => {
    if (win.isDestroyed()) return;
    if (quiet) {
      // started with the computer: wait in the taskbar (Mac: the Dock icon
      // brings it up), don't pop up over whatever's starting
      if (process.platform !== 'darwin') win.minimize();
      return;
    }
    warpIn(win);
  });
  win.loadFile(path.join(__dirname, 'mainpage.html'));
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
    // The main window is the app: closing it (e.g. Alt+F4) quits, even though the
    // hidden music player and the popup are still technically open.
    if (!shuttingDown) app.quit();
  });
  return win;
}

/**
 * Every window uses the main window's zoom, so the size setting scales them all.
 * Windows are never created with a zoomFactor web preference: that becomes
 * the window's fallback zoom, and Chromium drops a zoom equal to its own
 * default (1x) and falls back to it. So a window opened at medium or large
 * could never go back to small: it reported 1x but kept drawing its page
 * zoomed, cropped by the smaller window. Always set it, don't trust
 * getZoomFactor() (it reports what was asked for, not what's drawn).
 */
function applyZoom(win) {
  if (!win || win.isDestroyed()) return;
  win.webContents.setZoomFactor(mainZoom);
}
/** Set the zoom before the page's first paint, and again after every navigation or reload. */
function keepZoom(win) {
  applyZoom(win);
  win.webContents.on('did-navigate', () => applyZoom(win));
}

/** Switch the main window to a size preset, keeping it on its current screen. */
function setMainWindowSize(size) {
  if (!WINDOW_SIZES[size]) return windowSize;
  windowSize = size;
  saveWindowPrefs();
  relayoutWindows();
  return windowSize;
}

/** Turn the wood frame on/off: pages restyle themselves, windows grow/shrink to match. */
function setFrame(on) {
  frameOn = !!on;
  saveWindowPrefs();
  for (const win of [mainWindow, ...timerWindows.values()]) {
    if (win && !win.isDestroyed()) win.webContents.send('window-frame', frameOn);
  }
  relayoutWindows();
  return frameOn;
}

// ── Window borders (john's closet) and the throws that unlock them ──────────
// Every border is the same width (FRAME) with the same top strip, so picking
// one is only a restyle (theme.css html[data-border]); no window changes size.
// Throws needed for each: a throw counts once he hits a screen edge (once per throw).
// common.js BORDERS lists the same ids for the closet.
const BORDERS = { wood: 0, dialup: 100, y2k: 200 };
function borderUnlocked(id) {
  return Object.prototype.hasOwnProperty.call(BORDERS, id) && throws >= BORDERS[id];
}
/** Every window that draws the frame (main + timers). */
function framedWindows() {
  return [mainWindow, ...timerWindows.values()].filter(w => w && !w.isDestroyed());
}
function setBorder(id) {
  if (!borderUnlocked(id)) return { border, frame: frameOn };
  border = id;
  if (!frameOn) setFrame(true);              // a border needs the frame on to show
  saveWindowPrefs();
  for (const win of framedWindows()) win.webContents.send('window-border', border);
  return { border, frame: frameOn };
}
/** The count, the next goal (throws the next locked border needs, or null), and what's unlocked. */
function throwInfo() {
  const ids = Object.keys(BORDERS);
  const goals = ids.filter(id => !borderUnlocked(id)).map(id => BORDERS[id]);
  return { throws, unlockAt: goals.length ? Math.min(...goals) : null, unlocked: ids.filter(borderUnlocked) };
}
/** A throw just sent desktop John into a wall: count it, tell the pages, and cheer at an unlock. */
function countThrow() {
  throws += 1;
  saveWindowPrefs();
  const info = throwInfo();
  const fresh = Object.keys(BORDERS).filter(id => BORDERS[id] === throws);
  // the closet keeps score; desktop John flashes the count over his head
  for (const win of [...framedWindows(), buddyWindow]) {
    if (win && !win.isDestroyed()) win.webContents.send('buddy-throws', info);
  }
  if (fresh.length) sayAfterLanding = 'buddy.border-unlocked.' + fresh[fresh.length - 1];
}
let sayAfterLanding = null;                  // a line for desktop John once he stops flying

/** Resize the main window for the current size + frame (around its old center), then the rest. */
function relayoutWindows() {
  const win = mainWindow;
  if (!win || win.isDestroyed()) return;
  const old = win.getBounds();
  const { width, height, zoom } = mainPixels(screen.getDisplayMatching(old).workArea);
  mainZoom = zoom;
  // grow/shrink around the old center, then nudge back inside the screen
  win.setBounds(keepOnScreen({
    x: Math.round(old.x + (old.width - width) / 2),
    y: Math.round(old.y + (old.height - height) / 2),
    width,
    height,
  }));
  applyZoom(win);
  resizeOtherWindows();
}

/** After a size change: open timers and desktop John follow the new zoom. */
function resizeOtherWindows() {
  for (const timer of timerWindows.values()) {
    if (timer.isDestroyed()) continue;
    const old = timer.getBounds();
    const area = screen.getDisplayMatching(old).workArea;
    const { width, height } = timerPixels();
    // keep its top-left corner, nudged back inside the screen
    const x = Math.max(area.x, Math.min(old.x, area.x + area.width - width));
    const y = Math.max(area.y, Math.min(old.y, area.y + area.height - height));
    timer.setBounds({ x, y, width, height });
    applyZoom(timer);
  }
  if (buddyWindow && !buddyWindow.isDestroyed()) {
    closeBubble();
    stopBuddyFling(false);
    // John stands at the bottom middle of his window: keep him standing there
    const old = buddyWindow.getBounds();
    const { width, height } = buddySize();
    const b = keepBuddyOnScreen({
      x: Math.round(old.x + (old.width - width) / 2),
      y: old.y + old.height - height,
      width,
      height,
    });
    buddyWindow.setBounds(b);
    applyZoom(buddyWindow);
    buddyPos = { x: b.x, y: b.y };
    saveWindowPrefs();
  }
}

// ── The warp ────────────────────────────────────────────────────────────────
// The home page doesn't just pop up or vanish. A see-through window over its
// spot (warp.html) plays a picture of the page:
//  - in:  opening, or coming back from the taskbar. It warps out from the
//         middle, then the real window shows underneath and the picture goes.
//  - out: the minimize button, or closing. The picture covers the window, the
//         window hides, and the picture warps back into the middle.
// While it's minimized the window is see-through (opacity 0), so it never
// flashes up before its warp. If anything goes wrong (no picture, a slow
// page) it just shows / minimizes / closes the normal way.
// The retro borders (dial-up, y2k) turn on and off like an old TV instead.

const WARP_PAD = 0.03;          // room around the window for the overshoot, each side
const WARP_GIVE_UP_MS = 2500;   // never keep the app hidden longer than this
const WARP_HANDOFF_MS = 250;    // picture stays over the real window while it appears
const TV_BORDERS = ['dialup', 'y2k'];
let warping = false;            // one at a time: anything in the meantime happens plainly

/** How the warp looks: 'tv' with a retro border showing, 'plain' otherwise. */
function warpLook() {
  return frameOn && TV_BORDERS.includes(border) ? 'tv' : 'plain';
}

/** Make the main window plainly there. */
function revealNow(win) {
  if (!win || win.isDestroyed()) return;
  win.setOpacity(1);
  if (!win.isVisible()) win.show();
  win.focus();
}

/** A picture of the page (once its images and fonts are in), or null. */
async function snapPage(win) {
  try {
    const wc = win.webContents;
    if (wc.isLoading()) await new Promise((r) => wc.once('did-finish-load', r));
    await wc.executeJavaScript('document.fonts.ready.then(() => true)');
    const shot = await wc.capturePage(undefined, { stayHidden: true });
    return shot && !shot.isEmpty() ? shot : null;
  } catch (_) {
    return null;
  }
}

/**
 * Play the picture warping 'in' or 'out' over the window's spot. onCovered
 * runs once an 'out' picture is on screen over the window. Resolves when the
 * warp ends (or gives up) with a function that takes the picture away.
 */
function playWarp(win, shot, dir, onCovered) {
  return new Promise((resolve) => {
    const b = win.getContentBounds();
    const padX = Math.round(b.width * WARP_PAD);
    const padY = Math.round(b.height * WARP_PAD);
    const fx = new BrowserWindow({
      x: b.x - padX, y: b.y - padY,
      width: b.width + padX * 2, height: b.height + padY * 2,
      frame: false,
      ...EXACT_SIZE,
      transparent: true,
      hasShadow: false,
      alwaysOnTop: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      focusable: false,
      show: false,
      title: 'John Mintal',
      webPreferences: { ...LOCAL_WEB_PREFS },
    });
    fx.setIgnoreMouseEvents(true);
    let ended = false;
    let giveUp = null;
    const end = () => {
      if (ended) return;
      ended = true;
      clearTimeout(giveUp);
      resolve(() => { if (!fx.isDestroyed()) fx.destroy(); });
    };
    giveUp = setTimeout(end, WARP_GIVE_UP_MS);
    fx.webContents.ipc.once('warp-covered', () => { if (onCovered) onCovered(); });
    fx.webContents.ipc.once('warp-done', end);
    fx.webContents.once('did-finish-load', () => {
      if (ended || fx.isDestroyed()) return;
      // where the window is, measured from where this one actually landed
      const at = fx.getContentBounds();
      fx.showInactive();
      fx.webContents.send('warp-play', {
        src: shot.toDataURL(), dir, look: warpLook(),
        x: b.x - at.x, y: b.y - at.y, w: b.width, h: b.height,
      });
    });
    fx.loadFile(path.join(__dirname, 'warp.html')).catch(end);
  });
}

/** Bring the main window up with the warp (first show, or back from minimized). */
async function warpIn(win) {
  if (warping) return revealNow(win);
  warping = true;
  const shot = await snapPage(win);
  const remove = shot && !win.isDestroyed() ? await playWarp(win, shot, 'in') : null;
  warping = false;
  if (!win.isDestroyed() && !win.isMinimized()) revealNow(win);   // minimized meanwhile: waits for the next restore
  if (remove) setTimeout(remove, WARP_HANDOFF_MS);
}

/** Warp the main window away, then do(): minimize or close it. */
async function warpOut(win, then) {
  if (warping || win.isMinimized() || !win.isVisible() || win.getOpacity() < 1) return then();
  warping = true;
  const hide = () => { if (!win.isDestroyed()) win.setOpacity(0); };
  const shot = await snapPage(win);
  const remove = shot && !win.isDestroyed() ? await playWarp(win, shot, 'out', hide) : null;
  warping = false;
  hide();
  if (!win.isDestroyed()) then();
  if (remove) remove();   // it's shrunk to nothing: nothing left to cover
}

/** Hook the warp to the main window's minimize / restore / close. */
function warpOnShowHide(win) {
  // see-through while minimized, so it comes back with the warp
  win.on('minimize', () => win.setOpacity(0));
  win.on('restore', () => { if (win.getOpacity() < 1) warpIn(win); });
  // Alt+F4 / the taskbar's "close window": warp out first. (Quitting the app
  // any other way, e.g. an update, closes it plainly.)
  let warpedOut = false;
  win.on('close', (e) => {
    if (shuttingDown || warpedOut) return;
    e.preventDefault();
    warpOut(win, () => { warpedOut = true; win.close(); });
  });
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow();      // shows itself on 'ready-to-show'
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

// ── Desktop John + his speech bubble ────────────────────────────────────────

/** Small see-through window that floats over everything, on every desktop. */
function floatingWindow(bounds, title) {
  const win = new BrowserWindow({
    ...bounds,
    useContentSize: true,
    frame: false,
    ...EXACT_SIZE,
    transparent: true,
    hasShadow: false,
    alwaysOnTop: true,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    focusable: false,                  // clicking him never steals focus from what you're typing in
    show: false,
    title,
    webPreferences: { ...LOCAL_WEB_PREFS },   // zoom: keepZoom (never a zoomFactor here)
  });
  keepLocal(win);
  keepZoom(win);
  win.setAlwaysOnTop(true, ON_TOP_LEVEL);
  // macOS: also over full-screen apps and on every desktop (Space)
  if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  return win;
}

/** Lift John (and his bubble) back above anything that got on top of him. Never takes focus. */
function keepBuddyOnTop() {
  if (shuttingDown || buddyDrag || buddyFling) return;   // he's moving: setBounds keeps him up anyway
  for (const win of [buddyWindow, bubbleWindow]) {
    if (!win || win.isDestroyed() || !win.isVisible()) continue;
    win.setAlwaysOnTop(true, ON_TOP_LEVEL);
    win.moveTop();
  }
}

function buddySize() {
  return { width: Math.round(BUDDY_SIZE.width * mainZoom), height: Math.round(BUDDY_SIZE.height * mainZoom) };
}

/** Where he was left (if that spot is still on a screen), else the bottom-right corner. */
function buddyBounds() {
  const { width, height } = buddySize();
  if (buddyPos) {
    const b = { ...buddyPos, width, height };
    const visible = screen.getAllDisplays().some(({ workArea: a }) =>
      b.x < a.x + a.width && b.x + width > a.x && b.y < a.y + a.height && b.y + height > a.y);
    if (visible) return keepBuddyOnScreen(b);
  }
  const a = screen.getPrimaryDisplay().workArea;   // respects the taskbar on any side
  return { x: a.x + a.width - width - BUDDY_MARGIN, y: a.y + a.height - height - BUDDY_MARGIN, width, height };
}

function createBuddy() {
  if (shuttingDown || !buddyOn) return null;
  if (buddyWindow && !buddyWindow.isDestroyed()) return buddyWindow;
  const win = floatingWindow(buddyBounds(), 'John');
  buddyWindow = win;
  // The see-through space around him lets clicks through to whatever is
  // underneath; buddy.html turns the mouse back on while it's over John.
  win.setIgnoreMouseEvents(true, { forward: true });
  win.once('ready-to-show', () => { if (!win.isDestroyed()) win.showInactive(); });
  win.loadFile(path.join(__dirname, 'buddy.html'));
  win.on('closed', () => {
    if (buddyWindow === win) buddyWindow = null;
    stopBuddyDrag();
    stopBuddyFling(false);
    closeBubble();
  });
  return win;
}

// Dragging: the page says when the button goes down/up, and while it's down
// it sends a tick every screen frame (buddy-drag-move). Each tick puts John
// under the cursor, read here (steady at any zoom or screen scaling). Frame
// ticks keep him smooth: a Node timer on Windows only fires every ~31ms,
// which made him stutter. The slow timer is just a backup.
function startBuddyDrag() {
  const win = buddyWindow;
  if (!win || win.isDestroyed()) return;
  stopBuddyDrag();
  stopBuddyFling(false);                     // caught him mid-flight
  const cursor = screen.getCursorScreenPoint();
  const start = win.getBounds();
  const drag = {
    dx: cursor.x - start.x, dy: cursor.y - start.y, x: start.x, y: start.y, moved: false, timer: null,
    samples: [{ t: performance.now(), x: cursor.x, y: cursor.y }],   // recent cursor positions, for the throw
  };
  buddyDrag = drag;
  drag.timer = setInterval(stepBuddyDrag, 50);
}
function stepBuddyDrag() {
  const drag = buddyDrag;
  if (!drag) return;
  if (!buddyWindow || buddyWindow.isDestroyed()) {   // he's gone: just end the drag
    clearInterval(drag.timer);
    buddyDrag = null;
    return;
  }
  const p = screen.getCursorScreenPoint();
  // every tick counts, even standing still: holding him still, then letting go, is no throw
  const now = performance.now();
  drag.samples.push({ t: now, x: p.x, y: p.y });
  while (drag.samples.length > 2 && now - drag.samples[1].t > FLING.sampleMs) drag.samples.shift();
  const x = p.x - drag.dx, y = p.y - drag.dy;
  if (x === drag.x && y === drag.y) return;
  drag.x = x;
  drag.y = y;
  if (!drag.moved) { drag.moved = true; closeBubble(); }
  const { width, height } = buddySize();
  buddyWindow.setBounds({ x, y, width, height });   // fixed size: no drift across screens with different scaling
}
/** Ends a drag; returns whether he actually moved (if not, the press was a click). */
function stopBuddyDrag() {
  if (!buddyDrag) return false;
  stepBuddyDrag();                           // land exactly where the button came up
  const drag = buddyDrag;
  if (!drag) return false;
  clearInterval(drag.timer);
  buddyDrag = null;
  const win = buddyWindow;
  if (!drag.moved || !win || win.isDestroyed()) return drag.moved;
  const { vx, vy } = releaseVelocity(drag.samples);
  if (!shuttingDown && bounceOn && Math.hypot(vx, vy) >= FLING.minSpeed) {
    startBuddyFling(vx, vy);                 // thrown: he lands (and is saved) when he stops
    return true;
  }
  settleBuddy();
  sayPending();
  return true;
}

/** Put him down inside the screen and remember the spot. */
function settleBuddy() {
  const win = buddyWindow;
  if (!win || win.isDestroyed()) return;
  const b = keepBuddyOnScreen(win.getBounds());   // never leave him half off-screen
  win.setBounds(b);
  buddyPos = { x: b.x, y: b.y };
  saveWindowPrefs();
}

/** Cursor speed (px/s) over the last bit of the drag, capped. */
function releaseVelocity(samples) {
  const last = samples[samples.length - 1];
  let first = last;
  for (let i = samples.length - 1; i >= 0 && last.t - samples[i].t <= FLING.sampleMs; i--) first = samples[i];
  const dt = (last.t - first.t) / 1000;
  if (dt < 0.012) return { vx: 0, vy: 0 };   // too short to tell
  let vx = (last.x - first.x) / dt, vy = (last.y - first.y) / dt;
  const speed = Math.hypot(vx, vy);
  if (speed > FLING.maxSpeed) { vx *= FLING.maxSpeed / speed; vy *= FLING.maxSpeed / speed; }
  return { vx, vy };
}

// Flying: like dragging, buddy.html sends a tick every screen frame while he's
// in the air (buddy-fling-step); the slow timer is the backup. Each step moves
// him by the time actually passed, so the throw is the same at any frame rate.
function startBuddyFling(vx, vy) {
  const win = buddyWindow;
  if (!win || win.isDestroyed()) return;
  stopBuddyFling(false);
  closeBubble();
  const b = win.getBounds();
  buddyFling = { x: b.x, y: b.y, vx, vy, last: performance.now(), hitWall: false, timer: setInterval(stepBuddyFling, 50) };
  win.webContents.send('buddy-fling', true);
}

const onAnyScreen = (px, py) => screen.getAllDisplays().some(({ workArea: a }) =>
  px >= a.x && px < a.x + a.width && py >= a.y && py < a.y + a.height);

/** One physics step; returns his speed for the page (or null once he's landed). */
function stepBuddyFling() {
  const f = buddyFling;
  if (!f) return null;
  const win = buddyWindow;
  if (!win || win.isDestroyed()) { stopBuddyFling(false); return null; }
  const now = performance.now();
  const dt = Math.min((now - f.last) / 1000, 0.05);   // a hiccup doesn't teleport him
  if (dt <= 0) return { vx: f.vx, vy: f.vy };
  f.last = now;

  // friction
  const speed = Math.hypot(f.vx, f.vy);
  const slowed = Math.max(0, speed * Math.exp(-FLING.drag * dt) - FLING.decel * dt);
  const k = speed ? slowed / speed : 0;
  f.vx *= k;
  f.vy *= k;

  // move, bouncing off any screen edge that has no other screen past it
  // (work areas: the taskbar/dock counts as an edge too). He bounces when
  // John himself (hat included) touches the edge while moving into it: his
  // see-through window margin may go past it. Moving away from an edge he's
  // already over (dragged there) is no hit, so it never counts.
  const { width, height } = buddySize();
  const i = buddyInsets();
  let x = f.x + f.vx * dt, y = f.y + f.vy * dt;
  const left = x + i.left, right = x + width - i.right, top = y + i.top, bottom = y + height - i.bottom;
  const cx = (left + right) / 2, cy = (top + bottom) / 2;
  const a = screen.getDisplayNearestPoint({ x: Math.round(cx), y: Math.round(cy) }).workArea;
  const vx0 = f.vx, vy0 = f.vy;
  if (vx0 < 0 && left < a.x && !onAnyScreen(left, cy)) {
    x = a.x - i.left; f.vx = -vx0 * FLING.bounce;
  } else if (vx0 > 0 && right > a.x + a.width && !onAnyScreen(right - 1, cy)) {
    x = a.x + a.width - width + i.right; f.vx = -vx0 * FLING.bounce;
  }
  if (vy0 < 0 && top < a.y && !onAnyScreen(cx, top)) {
    y = a.y - i.top; f.vy = -vy0 * FLING.bounce;
  } else if (vy0 > 0 && bottom > a.y + a.height && !onAnyScreen(cx, bottom - 1)) {
    y = a.y + a.height - height + i.bottom; f.vy = -vy0 * FLING.bounce;
  }
  f.x = x;
  f.y = y;
  win.setBounds({ x: Math.round(x), y: Math.round(y), width, height });
  // how hard he hit: his speed into whichever edge he bounced off. The page
  // gets the side too (his damage sparks fly off that side).
  const hitX = f.vx !== vx0 ? Math.abs(vx0) : 0;
  const hitY = f.vy !== vy0 ? Math.abs(vy0) : 0;
  const impact = Math.max(hitX, hitY);
  // the first wall John actually collides with makes this throw count toward the borders
  if ((f.vx !== vx0 || f.vy !== vy0) && !f.hitWall) { f.hitWall = true; countThrow(); }
  if (impact >= FLING.ouchSpeed) {
    const side = hitX >= hitY ? (vx0 < 0 ? 'left' : 'right') : (vy0 < 0 ? 'top' : 'bottom');
    win.webContents.send('buddy-ouch', { side, speed: Math.round(impact) });
  }

  if (Math.hypot(f.vx, f.vy) < FLING.stopSpeed) {
    stopBuddyFling(true);
    return null;
  }
  return { vx: f.vx, vy: f.vy };
}

/** He stopped (land = true: settle and save the spot) or was caught/closed. */
function stopBuddyFling(land) {
  const f = buddyFling;
  if (!f) return;
  clearInterval(f.timer);
  buddyFling = null;
  const win = buddyWindow;
  if (!win || win.isDestroyed()) return;
  win.webContents.send('buddy-fling', false);
  if (land) { settleBuddy(); sayPending(); }
}
/** Say the line saved for when he lands (an unlock), once he's on the ground. */
function sayPending() {
  if (!sayAfterLanding) return;
  const key = sayAfterLanding;
  sayAfterLanding = null;
  setTimeout(() => buddySay(key), 250);
}

/** Put John back where he belongs after the screens changed (e.g. a monitor unplugged). */
function relayoutBuddy() {
  if (!buddyWindow || buddyWindow.isDestroyed() || buddyDrag || buddyFling) return;
  const old = buddyWindow.getBounds();
  const b = buddyBounds();
  // this also fires for small things (taskbar auto-hiding): leave him and his bubble alone then
  if (b.x === old.x && b.y === old.y && b.width === old.width && b.height === old.height) return;
  closeBubble();
  buddyWindow.setBounds(b);
}

function closeBubble() {
  const win = bubbleWindow;
  bubbleWindow = null;
  if (win && !win.isDestroyed()) win.destroy();
}

/**
 * John says something (john-dialogue.txt [popup.*]) in a bubble next to
 * wherever he is: above him, or below if he's at the top of the screen.
 * Nothing when dialogue is off in settings.
 */
/** Desktop John talks: today's screen time, or one of his lines (a john-dialogue.txt section). */
function buddySay(lineKey) {
  if (shuttingDown || !dialogueOn || !buddyOn || buddyFling) return;   // no talking mid-air (or while hidden)
  const buddy = createBuddy();
  if (!buddy) return;
  closeBubble();

  const b = buddy.getBounds();
  const area = screen.getDisplayMatching(b).workArea;
  const width = Math.round(BUBBLE_WIDTH * mainZoom);
  const headY = b.y + Math.round(buddyTop * mainZoom);
  const above = headY - Math.round(BUBBLE_GUESS_HEIGHT * mainZoom) >= area.y;
  const x = Math.round(clamp(b.x + b.width / 2 - width / 2, area.x, area.x + area.width - width));
  const tail = Math.round((b.x + b.width / 2 - x) / mainZoom);   // John's middle, in bubble layout px

  const guess = Math.round(BUBBLE_GUESS_HEIGHT * mainZoom);
  const win = floatingWindow({ x, y: above ? headY - guess : b.y + b.height, width, height: guess }, 'John says');
  bubbleWindow = win;
  win.place = { above, x, width, headY, below: b.y + b.height, area };
  const query = { side: above ? 'above' : 'below', tail: String(tail) };
  if (typeof lineKey === 'string' && /^[\w.-]{1,64}$/.test(lineKey)) query.say = lineKey;
  win.loadFile(path.join(__dirname, 'bubble.html'), { query });
  win.on('closed', () => { if (bubbleWindow === win) bubbleWindow = null; });
}

/** bubble.html measured its text: fit the window to it, then show it. */
function placeBubble(win, layoutHeight) {
  if (!win || win.isDestroyed() || win !== bubbleWindow || !win.place) return;
  const { above, x, width, headY, below, area } = win.place;
  const height = Math.round(clamp(Number(layoutHeight) || BUBBLE_GUESS_HEIGHT, 20, 400) * mainZoom);
  const y = Math.round(clamp(above ? headY - height : below, area.y, area.y + area.height - height));
  win.setBounds({ x, y, width, height });
  win.showInactive();
}

// ── Desktop John settings (settings.html "desktop john") ──
function buddyPrefs() {
  return { visible: buddyOn, dialogue: dialogueOn, bounce: bounceOn, float: floatOn, hurt: hurtOn };
}
function setBuddyPref(key, on) {
  on = on === true;
  if (key === 'dialogue') {
    dialogueOn = on;
    if (!on) closeBubble();
  } else if (key === 'visible') {
    buddyOn = on;
    if (on) {
      createBuddy();
    } else {                                   // put him away: the window goes, his spot is kept
      stopBuddyDrag();
      stopBuddyFling(false);
      closeBubble();
      if (buddyWindow && !buddyWindow.isDestroyed()) buddyWindow.close();
    }
  } else if (key === 'bounce') {
    bounceOn = on;
    if (!on) stopBuddyFling(true);             // mid-flight: he lands right there
  } else if (key === 'float') {
    floatOn = on;
    if (buddyWindow && !buddyWindow.isDestroyed()) buddyWindow.webContents.send('buddy-float', on);
  } else if (key === 'hurt') {
    hurtOn = on;
    if (buddyWindow && !buddyWindow.isDestroyed()) buddyWindow.webContents.send('buddy-hurt', on);
  } else {
    return buddyPrefs();
  }
  saveWindowPrefs();
  return buddyPrefs();
}

/** Higher burnout score -> John checks in more often: 0-19 -> 5h ... 80-99 -> 1h, 100 -> 30min. */
function getMascotIntervalMs(score) {
  const normalized = clampScore(score);
  const step = Math.floor(normalized / 20);
  const hours = step >= 5 ? 0.5 : 5 - step;
  return Math.max(0.5, hours) * 60 * 60 * 1000;
}

/**
 * (Re)arm the "John says hi" timer. The countdown keeps its start time when
 * the score changes, so the home page re-sending its score on every visit
 * doesn't keep pushing the next hello further away.
 */
function scheduleMascotCycle({ restart = false } = {}) {
  if (mascotTimer) clearTimeout(mascotTimer);
  mascotTimer = null;
  if (shuttingDown) return;

  const now = Date.now();
  if (restart || !mascotCycleStartedAt) mascotCycleStartedAt = now;
  const remaining = Math.max(0, mascotCycleStartedAt + getMascotIntervalMs(lastBurnoutScore) - now);

  mascotTimer = setTimeout(() => {
    mascotTimer = null;
    buddySay();
    scheduleMascotCycle({ restart: true });
  }, remaining);
}

// ── Task timer windows ──────────────────────────────────────────────────────

/** Top-left for a w x h window right of the main window (or left if no room). */
function besideMainWindow(w, h) {
  if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()) return {};
  const b = mainWindow.getBounds();
  const area = screen.getDisplayMatching(b).workArea;
  const GAP = 12;
  let x = b.x + b.width + GAP;
  if (x + w > area.x + area.width) x = b.x - GAP - w;
  if (x < area.x) return {};                       // no room either side: let it center
  const y = Math.max(area.y, Math.min(b.y, area.y + area.height - h));
  return { x, y };
}

function timerPixels() {
  return {
    width: Math.round((TIMER_LAYOUT.width + 2 * frameWidth()) * mainZoom),
    height: Math.round((TIMER_LAYOUT.height + 2 * frameWidth()) * mainZoom),
  };
}

function openTaskTimer(cardId) {
  const id = String(cardId || '');
  if (shuttingDown || !/^[a-z0-9]{1,64}$/i.test(id)) return;

  // One timer per task: a second click just brings it back up.
  const open = timerWindows.get(id);
  if (open && !open.isDestroyed()) {
    if (open.isMinimized()) open.restore();
    open.show();
    open.focus();
    return;
  }

  const { width, height } = timerPixels();
  const win = new BrowserWindow({
    width,
    height,
    ...besideMainWindow(width, height),
    useContentSize: true,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    frame: false,
    ...EXACT_SIZE,
    show: false,
    title: 'Task timer',
    icon: APP_ICON,
    backgroundColor: BG_COLOR,
    webPreferences: { ...LOCAL_WEB_PREFS },   // zoom: keepZoom (never a zoomFactor here)
  });
  timerWindows.set(id, win);
  keepLocal(win);
  keepZoom(win);
  win.once('ready-to-show', () => {
    if (win.isDestroyed()) return;
    win.show();
    win.focus();
  });
  win.loadFile(path.join(__dirname, 'timer.html'), { query: { id } });
  win.on('closed', () => {
    if (timerWindows.get(id) === win) timerWindows.delete(id);
  });
}

// ── IPC ─────────────────────────────────────────────────────────────────────

ipcMain.on('app-close', () => {
  app.quit();
});

ipcMain.handle('window-get-size', () => ({ size: windowSize }));
ipcMain.handle('window-set-size', (_event, size) => ({ size: setMainWindowSize(String(size)) }));
// Sync on purpose: frame.js asks in each page's <head>, before anything is drawn.
ipcMain.on('window-get-frame', (event) => { event.returnValue = frameOn; });
ipcMain.handle('window-set-frame', (_event, on) => ({ frame: setFrame(on === true) }));
// Sync on purpose, like the frame: frame.js asks in each page's <head>.
ipcMain.on('window-get-border', (event) => { event.returnValue = border; });
ipcMain.handle('window-set-border', (_event, id) => setBorder(String(id)));
ipcMain.handle('buddy-get-throws', () => throwInfo());
ipcMain.handle('login-get', () => loginState());
ipcMain.handle('login-set', (_event, on) => setStartAtLogin(on === true));
// Also sync, also from frame.js: only the main window gets the strip with the minimize button.
const isMain = (event) => !!(mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents);
ipcMain.on('window-has-titlebar', (event) => { event.returnValue = isMain(event); });
ipcMain.on('window-minimize', (event) => {
  if (!isMain(event)) return;
  const win = mainWindow;
  warpOut(win, () => win.minimize());
});

// ── Desktop John (buddy.html) and his bubble (bubble.html) ──
const fromBuddy = (event) => !!(buddyWindow && !buddyWindow.isDestroyed() && event.sender === buddyWindow.webContents);
// Mouse over John himself: catch clicks. Anywhere else in his window: let them through.
ipcMain.on('buddy-hit', (event, over) => {
  if (fromBuddy(event)) buddyWindow.setIgnoreMouseEvents(!over, { forward: true });
});
ipcMain.on('buddy-metrics', (event, m) => {
  if (!fromBuddy(event)) return;
  const top = Number(m && m.top);
  if (Number.isFinite(top)) buddyTop = clamp(top, 0, BUDDY_SIZE.height);
  const gap = (k, max) => { const n = Number(m && m[k]); return Number.isFinite(n) ? clamp(n, 0, max) : buddyGaps[k]; };
  buddyGaps = { left: gap('left', BUDDY_SIZE.width / 2), right: gap('right', BUDDY_SIZE.width / 2), bottom: gap('bottom', BUDDY_SIZE.height / 2) };
});
ipcMain.on('buddy-drag-start', (event) => { if (fromBuddy(event)) startBuddyDrag(); });
ipcMain.on('buddy-drag-move', (event) => { if (fromBuddy(event)) stepBuddyDrag(); });
// The page can't tell a drag from a click by itself (the window moves under
// the cursor), so main.js says whether he moved.
ipcMain.handle('buddy-drag-end', (event) => ({ moved: fromBuddy(event) ? stopBuddyDrag() : false }));
ipcMain.handle('buddy-fling-step', (event) => (fromBuddy(event) ? stepBuddyFling() : null));
// Double-click: the main window comes back on whatever page it was on.
ipcMain.on('buddy-open', (event) => { if (fromBuddy(event)) showMainWindow(); });
// Poking him (desktop John, or John on the home page) makes him talk.
ipcMain.on('buddy-say', () => buddySay());
ipcMain.on('bubble-size', (event, height) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win && win === bubbleWindow) placeBubble(win, height);
});
ipcMain.handle('buddy-get-prefs', () => buddyPrefs());
ipcMain.handle('buddy-set-pref', (_event, req) => setBuddyPref(req && String(req.key), !!(req && req.on === true)));

ipcMain.on('burnout-score', (_event, score) => {
  const n = Number(score);
  const normalized = Number.isFinite(n) ? clampScore(n) : 0;
  const changed = normalized !== lastBurnoutScore;
  lastBurnoutScore = normalized;
  if (changed) saveMascotState();
  // Only re-arm once John has said his first hello (or if the interval changed).
  if (mascotCycleStartedAt && changed) scheduleMascotCycle();
});

ipcMain.on('open-task-timer', (_event, cardId) => openTaskTimer(cardId));

// Frameless timer windows close themselves through this (never the main window).
ipcMain.on('timer-window-close', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win && !win.isDestroyed() && [...timerWindows.values()].includes(win)) win.close();
});

// ── App lifecycle ───────────────────────────────────────────────────────────

if (squirrelEvent || !app.requestSingleInstanceLock()) {
  // Being uninstalled: take John off the startup list too, or Windows would
  // keep trying to start an app that's gone.
  if (squirrelEvent && process.argv.includes('--squirrel-uninstall')) {
    try { app.setLoginItemSettings({ openAtLogin: false, ...loginItemOptions() }); } catch (_) { /* best effort */ }
  }
  app.quit();
} else {
  app.on('second-instance', () => showMainWindow());

  app.whenReady().then(() => {
    if (process.platform === 'darwin') {
      // macOS gets copy/paste/undo/select-all and Cmd+Q from the menu bar, so
      // keep a small standard one (without it those shortcuts do nothing).
      Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]));
      // `npm start` runs inside Electron's own app: show John in the Dock anyway
      if (!app.isPackaged && app.dock) app.dock.setIcon(path.join(__dirname, 'img', 'icon-512.png'));
    } else {
      Menu.setApplicationMenu(null);
    }
    loadMascotState();
    loadWindowPrefs();
    if (startAtLogin === null && loginSupported()) setStartAtLogin(true);   // on by default
    tracker.start(app.getPath('userData'));
    musicPlayer.init();
    createMainWindow({ quiet: launchedAtLogin() });
    createBuddy();
    onTopTimer = setInterval(keepBuddyOnTop, ON_TOP_EVERY_MS);
    // A screen was unplugged or rearranged: bring John back onto one.
    screen.on('display-removed', () => relayoutBuddy());
    screen.on('display-metrics-changed', () => relayoutBuddy());

    // First hello shortly after launch, then on the burnout-based cadence.
    mascotTimer = setTimeout(() => {
      mascotTimer = null;
      buddySay();
      scheduleMascotCycle({ restart: true });
    }, FIRST_POPUP_DELAY_MS);
  });

  // macOS: clicking the Dock icon brings John back (or reopens him)
  app.on('activate', () => showMainWindow());

  app.on('before-quit', () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (mascotTimer) clearTimeout(mascotTimer);
    mascotTimer = null;
    clearInterval(onTopTimer);
    onTopTimer = null;
    if (buddyDrag) clearInterval(buddyDrag.timer);
    buddyDrag = null;
    if (buddyFling) clearInterval(buddyFling.timer);
    buddyFling = null;
    tracker.stop();
    musicPlayer.dispose();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
