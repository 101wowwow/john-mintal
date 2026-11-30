/* Wood window frame on/off (Settings > window frame), and the main window's
   top strip with its minimize button.
   Load in <head>, right after theme.css, so the page is styled correctly
   before its first paint. main.js owns the settings and sizes the windows;
   theme.css draws the frame unless <html> has the class "no-frame", and makes
   room for the strip when <html> has "has-titlebar". */
(function () {
  'use strict';
  const root = document.documentElement;
  const apply = on => root.classList.toggle('no-frame', on === false);
  let ipc = null;
  try {
    ipc = require('electron').ipcRenderer;
    apply(ipc.sendSync('window-get-frame'));
    ipc.on('window-frame', (_e, on) => apply(on));
  } catch (_) { /* not in the app: keep the frame */ }

  // Only the main window has the strip (timers have their own buttons).
  let titlebar = false;
  try { titlebar = !!ipc && ipc.sendSync('window-has-titlebar') === true; } catch (_) { /* older main.js */ }
  if (!titlebar) return;
  root.classList.add('has-titlebar');
  // Added right now, from <head>, so it's there in the page's very first
  // paint. (Waiting for the page to load showed the empty background in its
  // place for a moment on every page switch: a light flash.) It goes straight
  // into <html>, outside <body>, so it never scrolls with the page.
  const bar = document.createElement('div');
  bar.id = 'jm-titlebar';
  bar.innerHTML = '<button type="button" class="tb-min" title="Minimize" aria-label="Minimize">'
    + '<span class="under"></span><span class="face"></span></button>';
  bar.querySelector('button').addEventListener('click', () => ipc.send('window-minimize'));
  root.appendChild(bar);
})();
