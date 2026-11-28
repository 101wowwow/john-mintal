// Preload for the YouTube Music sign-in window only (see music-player.js).
//
// Google refuses sign-ins from browsers it thinks are embedded in an app
// ("This browser or app may not be secure"). That window presents itself as
// Firefox (user agent set in music-player.js, Chromium client-hint headers
// stripped), so hide the few Chromium-only things the page could see that
// would contradict it. Runs in the page's own world before its scripts.
'use strict';

const { webFrame } = require('electron');

webFrame.executeJavaScript(`(() => {
  try { delete Navigator.prototype.userAgentData; } catch (_) {}
  try { Object.defineProperty(Navigator.prototype, 'vendor', { get: () => '', configurable: true }); } catch (_) {}
  try { delete window.chrome; } catch (_) {}
})()`);
