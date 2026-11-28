// Preload for the hidden music player window (YouTube Music / SoundCloud).
//
// SoundCloud plays through an <audio> element it never puts in the page, so
// it can't be found with querySelector. Remember whichever media element last
// started playing (window.__jmMedia); music-player.js reads it for play/pause,
// position, seeking and volume on any site. Runs in the page's own world
// before its scripts.
'use strict';

const { webFrame } = require('electron');

webFrame.executeJavaScript(`(() => {
  if (window.__jmHooked) return;
  window.__jmHooked = true;
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    try { window.__jmMedia = this; } catch (_) {}
    return play.apply(this, arguments);
  };
})()`);
