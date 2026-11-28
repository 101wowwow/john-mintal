/* Wood window frame on/off (Settings > window frame).
   Load in <head>, right after theme.css, so the page is styled correctly
   before its first paint. main.js owns the setting and sizes the windows;
   theme.css draws the frame unless <html> has the class "no-frame". */
(function () {
  'use strict';
  const root = document.documentElement;
  const apply = on => root.classList.toggle('no-frame', on === false);
  try {
    const { ipcRenderer } = require('electron');
    apply(ipcRenderer.sendSync('window-get-frame'));
    ipcRenderer.on('window-frame', (_e, on) => apply(on));
  } catch (_) { /* not in the app: keep the frame */ }
})();
