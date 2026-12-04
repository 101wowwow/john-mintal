// John Mintal — Music recap page (music-recap.html).
// Asks music-player.js ('music-stats') for totals from music-history.js and
// draws them: minutes, top songs + artists, hour of day, and which service.
(function () {
  'use strict';

  const { ipc, KEYS, esc } = JM;
  const $ = (id) => document.getElementById(id);

  const RANGES = ['week', 'month', 'year', 'all'];
  const SOURCES = [
    ['youtube', 'youtube music'],
    ['soundcloud', 'soundcloud'],
    ['spotify', 'spotify'],
  ];
  const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

  let range = JM.readJSON(KEYS.recapRange, 'week');
  if (!RANGES.includes(range)) range = 'week';

  // ── formatting ─────────────────────────────────────────────────────────────

  const num = (n) => Math.round(n).toLocaleString();
  const minutes = (sec) => Math.round(sec / 60);
  /** 45 sec -> "<1 min", 1500 -> "25 min", 7500 -> "2.1 hr" */
  function dur(sec) {
    if (sec < 60) return '<1 min';
    if (sec < 3600) return `${minutes(sec)} min`;
    return `${(sec / 3600).toFixed(sec < 36000 ? 1 : 0)} hr`;
  }
  const hourName = (h) => `${h % 12 || 12}${h < 12 ? 'am' : 'pm'}`;
  function dayName(key) {
    const d = JM.parseLocalDate(key);
    return `${MONTHS[d.getMonth()]} ${d.getDate()}`;
  }
  function rangeText(s) {
    if (s.range === 'week') return 'last 7 days';
    if (s.range === 'month') return `${MONTHS[new Date().getMonth()]} so far`;
    if (s.range === 'year') return `${new Date().getFullYear()} so far`;
    return s.firstDay ? `since ${dayName(s.firstDay)}, ${JM.parseLocalDate(s.firstDay).getFullYear()}` : 'all time';
  }
  /** Morning 5-12, afternoon 12-17, evening 17-22, night 22-5. */
  function partOfDay(hours) {
    const parts = { morning: 0, afternoon: 0, evening: 0, night: 0 };
    hours.forEach((s, h) => {
      const p = h >= 5 && h < 12 ? 'morning' : h >= 12 && h < 17 ? 'afternoon' : h >= 17 && h < 22 ? 'evening' : 'night';
      parts[p] += s;
    });
    return Object.entries(parts).sort((a, b) => b[1] - a[1])[0][0];
  }

  // ── drawing ────────────────────────────────────────────────────────────────

  function thumb(src, round, icon) {
    const img = /^https:\/\//i.test(src || '')
      ? `<img src="${esc(src)}" alt="" referrerpolicy="no-referrer" loading="lazy" />`
      : `<svg class="ico"><use href="#${icon}" /></svg>`;
    return `<span class="thumb${round ? ' thumb--round' : ''}">${img}</span>`;
  }
  function topRow(i, art, name, sub, amount, unit) {
    return `<li><span class="rank">${i + 1}</span>${art}` +
      `<span class="top-name"><b>${esc(name)}</b>${sub ? `<span>${esc(sub)}</span>` : ''}</span>` +
      `<span class="top-num"><b>${esc(amount)}</b><span class="label">${esc(unit)}</span></span></li>`;
  }
  /** A broken artwork link shows the note icon instead of a blank box. */
  function fixBrokenArt(list) {
    list.querySelectorAll('.thumb img').forEach((img) => {
      img.addEventListener('error', () => {
        const icon = img.closest('.thumb').classList.contains('thumb--round') ? 'i-person' : 'i-note';
        img.outerHTML = `<svg class="ico"><use href="#${icon}" /></svg>`;
      }, { once: true });
    });
  }

  function render(s) {
    document.querySelectorAll('#range .btn').forEach((b) => {
      const on = b.dataset.range === s.range;
      b.classList.toggle('is-selected', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    $('range-dates').textContent = rangeText(s);

    const empty = s.seconds < 60;
    $('minutes').textContent = num(minutes(s.seconds));
    $('minutes-sub').textContent = s.seconds >= 3600 ? `that's ${(s.seconds / 3600).toFixed(1)} hours!` : '';
    $('t-plays').textContent = num(s.plays);
    $('t-songs').textContent = num(s.songs);
    $('t-artists').textContent = num(s.artistCount);
    $('t-days').textContent = num(s.daysListened);
    $('details').classList.toggle('hidden', empty);

    const topSong = s.topTracks[0];
    const topArtist = s.topArtists[0];
    $('john-line').innerHTML = empty || !topSong
      ? JM.lineHTML('recap.empty')
      : JM.lineHTML('recap.hello', {
        minutes: num(minutes(s.seconds)),
        artist: (topArtist && topArtist.artist) || topSong.title,
        song: topSong.title,
      });
    if (empty) return;

    // top songs + artists
    const songs = $('top-songs');
    songs.innerHTML = s.topTracks.map((t, i) =>
      topRow(i, thumb(t.artwork, false, 'i-note'), t.title, t.artist, dur(t.seconds), `${t.plays} play${t.plays === 1 ? '' : 's'}`)
    ).join('');
    fixBrokenArt(songs);
    const artists = $('top-artists');
    artists.innerHTML = s.topArtists.length
      ? s.topArtists.map((a, i) =>
        topRow(i, thumb(a.artwork, true, 'i-person'), a.artist, '', dur(a.seconds), `${a.plays} play${a.plays === 1 ? '' : 's'}`)
      ).join('')
      : '<li class="muted">no artist names yet</li>';
    fixBrokenArt(artists);

    // hour of day
    const max = Math.max(...s.hours);
    const peak = s.hours.indexOf(max);
    $('hours').innerHTML = s.hours.map((sec, h) => {
      const pct = max ? Math.max(3, Math.round((sec / max) * 100)) : 0;
      const cls = sec < 30 ? 'is-empty' : h === peak ? 'is-peak' : '';
      return `<i class="${cls}" style="height:${sec < 30 ? 3 : pct}%" title="${hourName(h)}: ${dur(sec)}"></i>`;
    }).join('');
    $('hours').setAttribute('aria-label', `Most listening at ${hourName(peak)}`);
    $('peak').textContent = `peak: ${hourName(peak)}`;
    $('when-line').textContent = JM.line(`recap.when.${partOfDay(s.hours)}`);

    // which service
    const total = SOURCES.reduce((n, [k]) => n + (s.sources[k] || 0), 0) || 1;
    const used = SOURCES.filter(([k]) => s.sources[k] >= 1);
    $('src-bar').innerHTML = used.map(([k, name]) =>
      `<span class="src--${k}" style="width:${(s.sources[k] / total) * 100}%" title="${name}"></span>`).join('');
    $('src-legend').innerHTML = used.map(([k, name]) =>
      `<span><i class="src--${k}"></i>${name} · ${Math.round((s.sources[k] / total) * 100)}%</span>`).join('');
    $('top-day').textContent = s.topDay ? `best day: ${dayName(s.topDay.date)}` : '';
  }

  // ── loading ────────────────────────────────────────────────────────────────

  let asked = 0;
  async function load() {
    const ticket = ++asked;
    let s = null;
    try { s = ipc && await ipc.invoke('music-stats', range); } catch (e) { console.warn('[recap] could not load stats:', e); }
    if (ticket !== asked) return;      // a newer range was picked meanwhile
    render(s || {
      range, firstDay: '', seconds: 0, plays: 0, songs: 0, artistCount: 0, daysListened: 0,
      topTracks: [], topArtists: [], hours: new Array(24).fill(0), sources: {}, topDay: null,
    });
  }

  $('range').addEventListener('click', (e) => {
    const b = e.target.closest('[data-range]');
    if (!b || b.dataset.range === range) return;
    range = b.dataset.range;
    JM.writeJSON(KEYS.recapRange, range);
    load();
  });

  // Two presses to forget: the first arms it, the second wipes.
  const forget = $('btn-forget');
  let armed = null;
  forget.addEventListener('click', async () => {
    if (!armed) {
      forget.textContent = 'sure? press again';
      armed = setTimeout(() => { armed = null; forget.textContent = 'forget everything'; }, 4000);
      return;
    }
    clearTimeout(armed);
    armed = null;
    forget.textContent = 'forget everything';
    try { if (ipc) await ipc.invoke('music-stats-clear'); } catch (e) { console.warn('[recap] could not clear:', e); }
    forget.closest('details').open = false;
    load();
  });

  // ── boot ───────────────────────────────────────────────────────────────────

  JM.watchHat($('hero-hat'), 'bust');
  load();
  // keep counting up while music plays with the page open
  setInterval(() => { if (!document.hidden) load(); }, 30 * 1000);
})();
