// John Mintal — Music page (music.html). Talks to music-player.js over IPC.
(function () {
  'use strict';

  const { ipc, KEYS } = JM;
  const $ = (id) => document.getElementById(id);

  const el = {
    chip: $('status-chip'),
    art: $('art'), artImg: $('art-img'), artEmpty: $('art-empty'),
    title: $('np-title'), artist: $('np-artist'), album: $('np-album'),
    seek: $('seek'), seekFill: $('seek-fill'), tPos: $('t-pos'), tDur: $('t-dur'),
    prev: $('btn-prev'), play: $('btn-play'), next: $('btn-next'),
    playIcon: document.querySelector('#btn-play use'),
    vol: $('vol'), volNum: $('vol-num'),
    shuffle: $('btn-shuffle'), repeat: $('btn-repeat'), repeatText: $('repeat-text'),
    show: $('btn-show'), showText: $('btn-show-text'), stop: $('btn-stop'),
    err: $('np-error'),
    form: $('add-form'), url: $('pl-url'), name: $('pl-name'), addMsg: $('add-msg'),
    list: $('pl-list'), empty: $('pl-empty'),
    importBtn: $('btn-import'), importMsg: $('import-msg'),
  };

  let state = {
    active: false, playing: false, visible: false, title: '', artist: '', album: '',
    artwork: '', position: 0, duration: 0, volume: 60, url: '', error: null, source: '',
    shuffle: false, repeat: 'off',
    accounts: { youtube: false, soundcloud: false, spotify: null },
  };
  // repeat button: each press steps to the next mode (like the music apps do)
  const REPEAT_NEXT = { off: 'all', all: 'one', one: 'off' };
  const REPEAT_TEXT = { off: 'repeat', all: 'repeat all', one: 'repeat one' };
  const MAX_PLAYLISTS = 300;
  const SERVICE_NAMES = { youtube: 'yt music', soundcloud: 'soundcloud', spotify: 'spotify' };
  let volumeDragging = false;

  // ── helpers ────────────────────────────────────────────────────────────────

  function fmt(sec) {
    sec = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    const ss = String(s).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
  }

  const YT_HOSTS = ['music.youtube.com', 'www.youtube.com', 'youtube.com', 'm.youtube.com', 'youtu.be'];
  const SC_HOSTS = ['soundcloud.com', 'www.soundcloud.com', 'm.soundcloud.com', 'on.soundcloud.com'];
  const ID_RE = /^[A-Za-z0-9_-]{2,80}$/;
  const SC_SEGMENT_RE = /^[A-Za-z0-9_-]{1,100}$/;
  const SPOTIFY_TYPES = ['playlist', 'album', 'track', 'artist'];

  const spotifyLink = (type, id) => ({
    url: `https://open.spotify.com/${type}/${id}`, key: `sp:${type}:${id}`,
    kind: type === 'track' ? 'song' : type, service: 'spotify',
  });

  /**
   * Client-side sanity check (main re-validates everything).
   * @returns {{ url, key, kind, service } | { error }}  key = stable id used to spot duplicates / the current one
   */
  function parseLink(raw) {
    raw = String(raw || '').trim();
    if (!raw) return { error: 'paste a link first! (or a playlist id)' };
    const sp = /^spotify:(playlist|album|track|artist):([A-Za-z0-9]{22})$/.exec(raw);
    if (sp) return spotifyLink(sp[1], sp[2]);
    if (raw === 'LM' || /^(VL)?(PL|OLAK5uy_|RD)[A-Za-z0-9_-]+$/.test(raw)) {
      const id = raw.replace(/^VL/, '');
      if (!ID_RE.test(id)) return { error: 'that playlist id looks broken... copy the link again?' };
      return { url: `https://music.youtube.com/playlist?list=${id}`, key: 'list:' + id, kind: id.startsWith('OLAK5uy_') ? 'album' : 'playlist', service: 'youtube' };
    }
    let u;
    try { u = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : 'https://' + raw); } catch (_) { u = null; }
    const host = u ? u.hostname.toLowerCase() : '';
    if (!u || !/^https?:$/.test(u.protocol)) return { error: "that's not a music link :< try share > copy link" };

    if (host === 'open.spotify.com') {
      const segs = u.pathname.split('/').filter(Boolean);
      if (segs[0] && /^intl-[a-z-]+$/i.test(segs[0])) segs.shift();
      if (SPOTIFY_TYPES.includes(segs[0]) && /^[A-Za-z0-9]{22}$/.test(segs[1] || '')) return spotifyLink(segs[0], segs[1]);
      return { error: "i can't find a playlist in that spotify link. try share > copy link to playlist!" };
    }
    if (SC_HOSTS.includes(host)) {
      const segs = u.pathname.split('/').filter(Boolean);
      if (!segs.length || segs.length > 4 || !segs.every((s) => SC_SEGMENT_RE.test(s))) {
        return { error: 'that soundcloud link looks off... copy it again?' };
      }
      const short = host === 'on.soundcloud.com';
      return {
        url: (short ? 'https://on.soundcloud.com/' : 'https://soundcloud.com/') + segs.join('/'),
        key: 'sc:' + (short ? 'on/' : '') + segs.join('/').toLowerCase(),
        kind: segs[1] === 'sets' ? 'playlist' : segs.length === 1 && !short ? 'artist' : 'track',
        service: 'soundcloud',
      };
    }
    if (!YT_HOSTS.includes(host)) {
      return { error: "that's not a youtube music, soundcloud or spotify link :< try share > copy link" };
    }
    const list = (u.searchParams.get('list') || '').replace(/^VL/, '');
    if (list) {
      if (!ID_RE.test(list)) return { error: 'that playlist link looks broken... copy it again?' };
      return { url: u.href, key: 'list:' + list, kind: list.startsWith('OLAK5uy_') ? 'album' : list.startsWith('RD') ? 'mix' : 'playlist', service: 'youtube' };
    }
    const browse = host === 'music.youtube.com' && u.pathname.match(/^\/browse\/([A-Za-z0-9_-]+)\/?$/);
    if (browse) {
      const id = browse[1].replace(/^VL/, '');
      return { url: u.href, key: browse[1].startsWith('VL') ? 'list:' + id : 'browse:' + id, kind: browse[1].startsWith('MPRE') ? 'album' : 'playlist', service: 'youtube' };
    }
    const v = host === 'youtu.be' ? u.pathname.slice(1).split('/')[0] : u.searchParams.get('v');
    if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return { url: u.href, key: 'v:' + v, kind: 'song', service: 'youtube' };
    return { error: "i can't find a playlist in that link. it should have list= in it!" };
  }

  /** Same key for whatever URL the player is on, so we can highlight the playing row. */
  function keyOfUrl(url) {
    const p = parseLink(url);
    return p.key || null;
  }

  function send(action, extra) {
    if (!ipc) return Promise.resolve(state);
    return ipc.invoke('music-command', Object.assign({ action }, extra))
      .then((s) => { if (s) render(s); return s; })
      .catch(() => state);
  }

  // ── now playing ────────────────────────────────────────────────────────────

  function render(s) {
    state = Object.assign({}, state, s);
    const st = state;
    const onHome = st.active && !st.title && /^https:\/\/music\.youtube\.com\/?$/.test(st.url || '');

    // status chip
    el.chip.textContent = !st.active ? 'off' : st.playing ? 'on air' : st.title ? 'paused' : 'tuning...';
    el.chip.classList.toggle('chip--live', st.active && st.playing);

    // text
    if (!st.active) {
      el.title.textContent = 'nothing yet';
      el.artist.textContent = playlists().length ? 'hit play on a playlist below!' : 'add a playlist below!';
      el.album.textContent = '';
    } else if (!st.title) {
      el.title.textContent = onHome ? 'youtube music is open' : 'tuning in...';
      el.artist.textContent = onHome ? 'pick something in the player window' : 'give it a sec';
      el.album.textContent = '';
    } else {
      el.title.textContent = st.title;
      el.artist.textContent = st.artist || '';
      el.album.textContent = st.album || '';
    }
    el.title.title = el.title.textContent;

    // artwork (https only; falls back to the pixel note)
    const art = /^https:\/\//i.test(st.artwork || '') ? st.artwork : '';
    if (art) {
      if (el.artImg.getAttribute('src') !== art) el.artImg.setAttribute('src', art);
    } else {
      el.artImg.removeAttribute('src');
      showArt(false);
    }
    el.art.classList.toggle('is-playing', !!st.playing);

    // progress
    const dur = Math.max(0, Number(st.duration) || 0);
    const pos = Math.min(dur || Infinity, Math.max(0, Number(st.position) || 0));
    el.seekFill.style.width = dur ? `${(pos / dur) * 100}%` : '0%';
    el.seek.classList.toggle('is-off', !(st.active && dur));
    el.seek.setAttribute('aria-valuemax', String(Math.round(dur)));
    el.seek.setAttribute('aria-valuenow', String(Math.round(pos)));
    el.tPos.textContent = fmt(pos);
    el.tDur.textContent = fmt(dur);

    // controls
    el.playIcon.setAttribute('href', st.playing ? '#i-pause' : '#i-play');
    el.play.title = st.playing ? 'Pause' : 'Play';
    el.prev.disabled = el.next.disabled = !st.active;
    el.stop.disabled = !st.active;
    el.play.disabled = !ipc;
    el.show.disabled = !ipc;
    el.showText.textContent = st.source === 'spotify' ? 'open spotify' : st.visible ? 'hide player' : 'show player';
    const shuffle = !!st.shuffle;
    const repeat = REPEAT_TEXT[st.repeat] ? st.repeat : 'off';
    el.shuffle.classList.toggle('is-selected', shuffle);
    el.shuffle.setAttribute('aria-pressed', String(shuffle));
    el.shuffle.title = `Shuffle: ${shuffle ? 'on' : 'off'}`;
    el.repeat.classList.toggle('is-selected', repeat !== 'off');
    el.repeat.setAttribute('aria-pressed', String(repeat !== 'off'));
    el.repeatText.textContent = REPEAT_TEXT[repeat];
    el.repeat.title = `Repeat: ${{ off: 'off', all: 'the whole playlist', one: 'this song' }[repeat]} (click to change)`;
    el.shuffle.disabled = el.repeat.disabled = !ipc;
    if (!volumeDragging && Number.isFinite(Number(st.volume))) {
      el.vol.value = String(Math.round(st.volume));
      el.volNum.textContent = String(Math.round(st.volume));
    }

    // error
    const msg = !ipc ? "music only works inside the john mintal app, sorry!" : st.error;
    el.err.textContent = msg || '';
    el.err.classList.toggle('hidden', !msg);

    markCurrent();
  }

  function showArt(hasImage) {
    el.artImg.classList.toggle('hidden', !hasImage);
    el.artEmpty.classList.toggle('hidden', hasImage);
  }
  el.artImg.addEventListener('load', () => showArt(true));
  el.artImg.addEventListener('error', () => showArt(false));

  el.play.addEventListener('click', () => {
    if (state.active) return send('toggle');
    const first = playlists()[0];
    if (first) return playPlaylist(first);
    render({ error: JM.line('music.nothing-to-play') });
    el.url.focus();
  });
  el.prev.addEventListener('click', () => send('prev'));
  el.next.addEventListener('click', () => send('next'));
  el.stop.addEventListener('click', () => send('stop'));
  // Shuffle/repeat: show the change at once; main applies it (or keeps it for the next playlist).
  el.shuffle.addEventListener('click', () => {
    const value = !state.shuffle;
    render({ shuffle: value });
    send('shuffle', { value });
  });
  el.repeat.addEventListener('click', () => {
    const value = REPEAT_NEXT[state.repeat] || 'all';
    render({ repeat: value });
    send('repeat', { value });
  });
  el.show.addEventListener('click', () => send(state.visible ? 'hide' : 'show'));

  el.seek.addEventListener('click', (e) => {
    if (!state.active || !state.duration) return;
    const r = el.seek.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    send('seek', { value: Math.round(frac * state.duration) });
  });

  // Volume: update the label live, send at most every ~120ms while dragging.
  let volTimer = null;
  el.vol.addEventListener('input', () => {
    volumeDragging = true;
    el.volNum.textContent = el.vol.value;
    if (volTimer) return;
    volTimer = setTimeout(() => { volTimer = null; send('volume', { value: Number(el.vol.value) }); }, 120);
  });
  el.vol.addEventListener('change', () => {
    volumeDragging = false;
    send('volume', { value: Number(el.vol.value) });
  });

  // ── playlists ──────────────────────────────────────────────────────────────

  function playlists() {
    const list = JM.readJSON(KEYS.playlists, []);
    return Array.isArray(list) ? list.filter((p) => p && typeof p.url === 'string') : [];
  }
  function savePlaylists(list) { JM.writeJSON(KEYS.playlists, list); }

  function say(msg, bad) {
    el.addMsg.textContent = msg;
    el.addMsg.classList.toggle('notice--bad', !!bad);
    el.addMsg.classList.remove('hidden');
    clearTimeout(say.t);
    say.t = setTimeout(() => el.addMsg.classList.add('hidden'), 4000);
  }

  function playPlaylist(p) {
    if (!ipc) return render({});
    send('load', { url: p.url });
  }

  function iconSvg(id, cls) {
    return `<svg class="ico ${cls || ''}" aria-hidden="true"><use href="#${id}" /></svg>`;
  }

  function renderPlaylists() {
    const list = playlists();
    el.empty.classList.toggle('hidden', list.length > 0);
    el.list.innerHTML = list.map((p) => {
      const info = parseLink(p.url);
      const kind = info.kind || 'playlist';
      const svc = info.service ? `<span class="svc svc--${info.service}">${JM.esc(SERVICE_NAMES[info.service])}</span>` : '';
      return `<li class="pl" data-id="${JM.esc(p.id)}" data-key="${JM.esc(info.key || '')}">
        <button class="btn btn--mint btn--icon" type="button" data-act="play" data-name="${JM.esc(p.name)}" title="Play ${JM.esc(p.name)}">${iconSvg('i-play')}</button>
        <div class="pl-name"><b>${JM.esc(p.name)}</b><span class="label">${svc}<span data-role="kind">${JM.esc(kind)}</span></span></div>
        <button class="btn btn--icon btn--sm" type="button" data-act="remove" title="Remove">${iconSvg('i-x', 'ico--xs')}</button>
      </li>`;
    }).join('');
    markCurrent();
  }

  /** Highlight the row the player is on; its button becomes play/pause for it. */
  function markCurrent() {
    const cur = state.active ? keyOfUrl(state.url) : null;
    const loading = state.active && !state.playing && !state.title;
    el.list.querySelectorAll('.pl').forEach((li) => {
      const on = !!cur && li.dataset.key === cur;
      li.classList.toggle('is-current', on);
      const kind = li.querySelector('[data-role="kind"]');
      if (kind) {
        if (!kind.dataset.base) kind.dataset.base = kind.textContent;
        kind.textContent = !on ? kind.dataset.base
          : state.playing ? 'playing now' : loading ? 'loading...' : 'paused';
      }
      const btn = li.querySelector('button[data-act="play"]');
      if (btn) {
        const pause = on && state.playing;
        btn.querySelector('use').setAttribute('href', pause ? '#i-pause' : '#i-play');
        btn.title = `${pause ? 'Pause' : 'Play'} ${btn.dataset.name}`;
      }
    });
  }

  el.list.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const id = btn.closest('.pl').dataset.id;
    const list = playlists();
    const p = list.find((x) => String(x.id) === id);
    if (!p) return;
    if (btn.dataset.act === 'play') {
      // The current row pauses/resumes instead of restarting the playlist.
      // (Still loading or stuck? Clicking it loads it again.)
      if (btn.closest('.pl').classList.contains('is-current') && state.title) send('toggle');
      else playPlaylist(p);
    }
    else if (btn.dataset.act === 'remove') {
      savePlaylists(list.filter((x) => x !== p));
      renderPlaylists();
      render({});
      say(JM.line('music.removed', { name: p.name }));
    }
  });

  el.form.addEventListener('submit', (e) => {
    e.preventDefault();
    const parsed = parseLink(el.url.value);
    if (parsed.error) { say(parsed.error, true); el.url.focus(); return; }
    const list = playlists();
    if (list.some((p) => parseLink(p.url).key === parsed.key)) { say(JM.line('music.already-saved'), true); return; }
    if (list.length >= MAX_PLAYLISTS) { say(JM.line('music.too-many'), true); return; }
    const name = el.name.value.replace(/\s+/g, ' ').trim().slice(0, 40) || `${parsed.kind} #${list.length + 1}`;
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    list.push({ id, name, url: parsed.url });
    savePlaylists(list);
    el.url.value = '';
    el.name.value = '';
    renderPlaylists();
    render({});
    say(JM.line('music.saved', { name }));
  });

  // ── import from signed-in accounts (accounts are set up in settings) ───────

  function importSay(msg, bad) {
    el.importMsg.textContent = msg;
    el.importMsg.classList.toggle('notice--bad', !!bad);
    el.importMsg.classList.remove('hidden');
    clearTimeout(importSay.t);
    importSay.t = setTimeout(() => el.importMsg.classList.add('hidden'), 8000);
  }

  el.importBtn.addEventListener('click', async () => {
    if (!ipc) { importSay('importing only works inside the app.', true); return; }
    const acc = state.accounts || {};
    if (!acc.youtube && !acc.soundcloud && !(acc.spotify && acc.spotify.connected)) {
      importSay(JM.line('music.import-none'), true);
      return;
    }
    const label = el.importBtn.textContent;
    el.importBtn.disabled = true;
    el.importBtn.textContent = 'importing...';
    importSay(JM.line('music.importing'));
    try {
      const res = await ipc.invoke('music-command', { action: 'import' });
      const list = playlists();
      const keys = new Set(list.map((p) => parseLink(p.url).key));
      let added = 0;
      for (const p of (res && res.playlists) || []) {
        const parsed = parseLink(p.url);
        if (parsed.error || keys.has(parsed.key) || list.length >= MAX_PLAYLISTS) continue;
        keys.add(parsed.key);
        const name = String(p.name || '').replace(/\s+/g, ' ').trim().slice(0, 40) || `${parsed.kind} #${list.length + 1}`;
        list.push({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name, url: parsed.url, imported: true });
        added++;
      }
      savePlaylists(list);
      renderPlaylists();
      render({});
      const errors = Object.entries((res && res.errors) || {}).map(([s, m]) => `${SERVICE_NAMES[s] || s}: ${m}`);
      const head = added ? JM.line('music.imported', { count: `${added} playlist${added === 1 ? '' : 's'}` }) : JM.line('music.import-nothing-new');
      importSay([head, ...errors].join(' '), errors.length > 0 && !added);
    } catch (e) {
      console.warn('[music] import failed:', e);
      importSay("import broke :< try again?", true);
    } finally {
      el.importBtn.disabled = false;
      el.importBtn.textContent = label;
    }
  });

  // Another window (or a future version) may edit the list.
  window.addEventListener('storage', (e) => { if (e.key === KEYS.playlists) { renderPlaylists(); render({}); } });

  // ── boot ───────────────────────────────────────────────────────────────────

  JM.watchHat($('empty-hat'), 'bust');
  $('pl-empty-text').textContent = JM.line('music.no-playlists');   // john-dialogue.txt [music.*]
  renderPlaylists();
  render({});
  if (ipc) {
    ipc.on('music-state', (_e, s) => render(s));
    ipc.invoke('music-get-state').then((s) => s && render(s)).catch(() => {});
  }
})();
