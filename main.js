// ============================================================================
// John Mintal — main process
// - frameless main window (mainpage.html and friends): small / medium / large,
//   which zoom the 480x480 layout; dragged by the home page or a page's top bar
// - little always-on-top John popup (notifJohn.html), shown more often the
//   higher the last burnout score is
// - task timer windows (timer.html), one per task, opened from the schedule
// - screen-time tracker (tracker.js) and YouTube Music player (music-player.js)
// ============================================================================
'use strict';

const { app, BrowserWindow, Menu, ipcMain, screen, shell } = require('electron');
const path = require('path');
const fs = require('fs');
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
const FRAME = 14;
const WINDOW_SIZES = { small: 1, medium: 1.25, large: 1.5 };
const DEFAULT_WINDOW_SIZE = 'small';
const POPUP_SIZE = { width: 220, height: 230 };
const POPUP_MARGIN = 16;
const TIMER_LAYOUT = { width: 320, height: 400 };   // timer.html layout, zoomed like the main window
const FIRST_POPUP_DELAY_MS = 10 * 1000;
const BG_COLOR = '#d7f0cc';           // theme.css --bg, avoids a white flash
// Taskbar / title-bar icon: John's head. Windows wants the .ico (it
// holds every size, so the taskbar picks a crisp one); other platforms the png.
// (macOS ignores window icons: the packaged app uses img/icon.icns, and
// `npm start` sets the Dock icon below.)
const APP_ICON = path.join(__dirname, 'img', process.platform === 'win32' ? 'icon.ico' : 'icon.png');

let mainWindow = null;
let mascotWindow = null;
const timerWindows = new Map();       // schedule card id -> its timer BrowserWindow
let mascotTimer = null;
let mascotCycleStartedAt = 0;         // when the current popup countdown began
let lastBurnoutScore = 0;
let windowSize = DEFAULT_WINDOW_SIZE;
let frameOn = true;                   // wood window frame (settings)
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
  try {
    const data = JSON.parse(fs.readFileSync(windowPrefsPath(), 'utf8'));
    windowSize = WINDOW_SIZES[data && data.size] ? data.size : DEFAULT_WINDOW_SIZE;
    frameOn = !(data && data.frame === false);
  } catch (_) {
    windowSize = DEFAULT_WINDOW_SIZE;
    frameOn = true;
  }
}
function saveWindowPrefs() {
  const body = JSON.stringify({ size: windowSize, frame: frameOn });
  fs.promises.writeFile(windowPrefsPath(), body, 'utf8').catch((err) => {
    console.warn('[main] could not save window prefs:', err.message);
  });
}
/** Window edge in px (frame included) for a preset, shrunk if the screen is too small for it. */
function pixelsFor(size, workArea) {
  const outer = outerSize();
  const px = Math.round(outer * (WINDOW_SIZES[size] || 1));
  return Math.max(outer, Math.min(px, workArea.width, workArea.height));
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

// ── Main window ─────────────────────────────────────────────────────────────

function createMainWindow() {
  const px = pixelsFor(windowSize, screen.getPrimaryDisplay().workArea);
  mainZoom = px / outerSize();
  const win = new BrowserWindow({
    width: px,
    height: px,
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
    webPreferences: { ...LOCAL_WEB_PREFS, zoomFactor: mainZoom },
  });
  mainWindow = win;
  keepLocal(win);
  // Page-to-page links must keep the chosen zoom.
  keepZoom(win);
  win.once('ready-to-show', () => {
    if (win.isDestroyed()) return;
    win.show();
    win.focus();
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

/** Every window uses the main window's zoom, so the size setting scales them all. */
function applyZoom(win) {
  if (!win || win.isDestroyed()) return;
  if (win.webContents.getZoomFactor() !== mainZoom) win.webContents.setZoomFactor(mainZoom);
}
/** A navigation or reload resets zoom to the window's starting value; re-apply it. */
function keepZoom(win) {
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

/** Resize the main window for the current size + frame (around its old center), then the rest. */
function relayoutWindows() {
  const win = mainWindow;
  if (!win || win.isDestroyed()) return;
  const old = win.getBounds();
  const area = screen.getDisplayMatching(old).workArea;
  const px = pixelsFor(windowSize, area);
  mainZoom = px / outerSize();
  // grow/shrink around the old center, then nudge back inside the screen
  let x = Math.round(old.x + (old.width - px) / 2);
  let y = Math.round(old.y + (old.height - px) / 2);
  x = Math.max(area.x, Math.min(x, area.x + area.width - px));
  y = Math.max(area.y, Math.min(y, area.y + area.height - px));
  win.setBounds({ x, y, width: px, height: px });
  applyZoom(win);
  resizeOtherWindows();
}

/** After a size change: open timers and the John popup follow the new zoom. */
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
  if (mascotWindow && !mascotWindow.isDestroyed()) {
    mascotWindow.setBounds(popupBounds());
    applyZoom(mascotWindow);
  }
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

// ── Mascot popup ────────────────────────────────────────────────────────────

/** Bottom-right corner, scaled by the window-size setting like everything else. */
function popupBounds() {
  const { x, y, width, height } = screen.getPrimaryDisplay().workArea;  // respects the taskbar on any side
  const w = Math.round(POPUP_SIZE.width * mainZoom);
  const h = Math.round(POPUP_SIZE.height * mainZoom);
  return {
    x: Math.round(x + width - w - POPUP_MARGIN),
    y: Math.round(y + height - h - POPUP_MARGIN),
    width: w,
    height: h,
  };
}

function createMascotPopup() {
  if (shuttingDown) return;

  // Reuse an open popup: move it back to the corner and replay it.
  if (mascotWindow && !mascotWindow.isDestroyed()) {
    mascotWindow.setBounds(popupBounds());
    applyZoom(mascotWindow);
    mascotWindow.webContents.reload();
    mascotWindow.showInactive();
    return;
  }

  const win = new BrowserWindow({
    ...popupBounds(),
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
    show: false,
    title: 'John',
    webPreferences: { ...LOCAL_WEB_PREFS, zoomFactor: mainZoom },
  });
  mascotWindow = win;
  keepLocal(win);
  keepZoom(win);                       // it reloads each time it pops up again
  win.setAlwaysOnTop(true, 'floating');
  // macOS: also pop up over full-screen apps and on every desktop (Space)
  if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  // showInactive: pop up without stealing focus from whatever the user is typing in.
  win.once('ready-to-show', () => { if (!win.isDestroyed()) win.showInactive(); });
  win.loadFile(path.join(__dirname, 'notifJohn.html'));
  win.on('closed', () => {
    if (mascotWindow === win) mascotWindow = null;
  });
}

/** Higher burnout score -> John checks in more often: 0-19 -> 5h ... 80-99 -> 1h, 100 -> 30min. */
function getMascotIntervalMs(score) {
  const normalized = clampScore(score);
  const step = Math.floor(normalized / 20);
  const hours = step >= 5 ? 0.5 : 5 - step;
  return Math.max(0.5, hours) * 60 * 60 * 1000;
}

/**
 * (Re)arm the popup timer. The countdown keeps its start time when the score
 * changes, so the home page re-sending its score on every visit doesn't keep
 * pushing the next popup further away.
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
    createMascotPopup();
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
    webPreferences: { ...LOCAL_WEB_PREFS, zoomFactor: mainZoom },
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

// Clicking John in the popup opens the app. (It used to toggle: a main window
// that was open but buried behind other windows counted as "visible", so the
// first click hid it and only the second one brought it up.)
ipcMain.on('toggle-main-window', () => showMainWindow());

ipcMain.on('burnout-score', (_event, score) => {
  const n = Number(score);
  const normalized = Number.isFinite(n) ? clampScore(n) : 0;
  const changed = normalized !== lastBurnoutScore;
  lastBurnoutScore = normalized;
  if (changed) saveMascotState();
  // Only re-arm once the first popup has been shown (or if the interval changed).
  if (mascotCycleStartedAt && changed) scheduleMascotCycle();
});

ipcMain.on('show-mascot-popup', () => {
  createMascotPopup();
});

ipcMain.on('open-task-timer', (_event, cardId) => openTaskTimer(cardId));

// Frameless timer windows close themselves through this (never the main window).
ipcMain.on('timer-window-close', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win && win !== mainWindow && win !== mascotWindow && !win.isDestroyed()) win.close();
});

// ── App lifecycle ───────────────────────────────────────────────────────────

if (squirrelEvent || !app.requestSingleInstanceLock()) {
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
    tracker.start(app.getPath('userData'));
    musicPlayer.init();
    createMainWindow();

    // First hello shortly after launch, then on the burnout-based cadence.
    mascotTimer = setTimeout(() => {
      mascotTimer = null;
      createMascotPopup();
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
    tracker.stop();
    musicPlayer.dispose();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
