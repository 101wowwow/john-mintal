/* Settings page: window size, screen-time targets and app/site grouping rules.
   The window size lives in the main process (it resizes + zooms the window).
   The tracker (main process) owns the config and its defaults; this page only
   reads/writes it over IPC. Needs common.js (window.JM) loaded first. */
(function () {
  'use strict';

  const { ipc, esc } = window.JM;
  const $ = id => document.getElementById(id);

  let config = { targetHours: { work: 0, casual: 0 }, appGroups: {} };
  let loaded = false;   // never overwrite the stored config with this empty placeholder

  function flash(el, text, warn) {
    el.textContent = text;
    el.classList.toggle('notice--warn', !!warn);
    clearTimeout(el._t);
    el._t = setTimeout(() => { el.textContent = ''; }, 3500);
  }

  function normalize(cfg) {
    const t = (cfg && cfg.targetHours) || {};
    const groups = (cfg && cfg.appGroups && typeof cfg.appGroups === 'object') ? cfg.appGroups : {};
    return {
      targetHours: { work: Number(t.work) || 0, casual: Number(t.casual) || 0 },
      appGroups: Object.fromEntries(Object.entries(groups).filter(([, g]) => g === 'work' || g === 'casual')),
    };
  }

  function syncPicks(root) {
    root.querySelectorAll('label.chip-pick').forEach(lbl => {
      const on = lbl.querySelector('input').checked;
      lbl.classList.toggle('is-selected', on);
      lbl.classList.toggle('is-pressed', on);
    });
  }

  /**
   * Save a candidate config (appGroups replaces the stored map, so removals
   * stick). `config` only changes when the tracker accepts it, so a failed
   * save never leaves an unsaved edit in memory for the next save to carry.
   */
  async function save(next) {
    if (!ipc) return { ok: false, msg: 'settings save when running in the app.' };
    if (!loaded) return { ok: false, msg: "couldn't load your settings, so i won't overwrite them." };
    try {
      const saved = await ipc.invoke('screentime-save-config', next);
      config = normalize(saved || next);
      return { ok: true };
    } catch (e) {
      console.warn('[settings] save failed:', e);
      return { ok: false, msg: "hmm, that didn't save. try again?" };
    }
  }

  function renderTargets() {
    $('target-work').value = config.targetHours.work;
    $('target-casual').value = config.targetHours.casual;
  }

  function renderRules() {
    const entries = Object.entries(config.appGroups).sort(([a], [b]) => a.localeCompare(b));
    $('rules-count').textContent = `${entries.length} rule${entries.length === 1 ? '' : 's'}`;
    if (!entries.length) {
      $('rules-list').innerHTML = '<li><p class="empty">no rules yet. add a keyword above!</p></li>';
      return;
    }
    $('rules-list').innerHTML = entries.map(([kw, group]) => `
      <li>
        <span class="kw" title="${esc(kw)}">${esc(kw)}</span>
        <span class="chip${group === 'casual' ? ' chip--pink' : ''}">${group}</span>
        <button type="button" class="btn btn--sm btn--danger" data-keyword="${esc(kw)}" aria-label="Remove ${esc(kw)}">remove</button>
      </li>`).join('');
  }

  // ── Window size ────────────────────────────────────────────────────────────
  function renderSize(size) {
    $('size-picks').querySelectorAll('input').forEach(i => { i.checked = i.value === size; });
    syncPicks($('size-picks'));
  }
  $('size-picks').addEventListener('change', async event => {
    const size = event.target.value;
    syncPicks($('size-picks'));
    if (!ipc) { flash($('size-notice'), 'window size only works in the app.', true); return; }
    try {
      const res = await ipc.invoke('window-set-size', size);
      renderSize(res && res.size);
    } catch (e) {
      console.warn('[settings] resize failed:', e);
      flash($('size-notice'), "couldn't resize the window. try again?", true);
    }
  });

  // ── Window frame (frame.js already applied it to this page) ───────────────
  function renderFrame(on) {
    $('frame-picks').querySelectorAll('input').forEach(i => { i.checked = i.value === (on ? 'on' : 'off'); });
    syncPicks($('frame-picks'));
  }
  $('frame-picks').addEventListener('change', async event => {
    const on = event.target.value === 'on';
    syncPicks($('frame-picks'));
    if (!ipc) { flash($('frame-notice'), 'the frame only changes in the app.', true); return; }
    try {
      const res = await ipc.invoke('window-set-frame', on);
      renderFrame(!!(res && res.frame));
    } catch (e) {
      console.warn('[settings] frame toggle failed:', e);
      flash($('frame-notice'), "couldn't change the frame. try again?", true);
      renderFrame(!document.documentElement.classList.contains('no-frame'));
    }
  });
  renderFrame(!document.documentElement.classList.contains('no-frame'));

  // ── Start with the computer (main.js asks the OS) ──────────────────────────
  const loginPicks = $('login-picks');
  function renderLogin(res) {
    const supported = !!(res && res.supported);
    loginPicks.querySelectorAll('input').forEach(i => {
      i.checked = supported && i.value === (res.on ? 'on' : 'off');
      i.disabled = !supported;
    });
    loginPicks.querySelectorAll('label').forEach(l => l.classList.toggle('is-disabled', !supported));
    syncPicks(loginPicks);
  }
  loginPicks.addEventListener('change', async event => {
    const want = event.target.value === 'on';
    syncPicks(loginPicks);
    if (!ipc) { flash($('login-notice'), 'this only works in the app.', true); return; }
    try {
      const res = await ipc.invoke('login-set', want);
      renderLogin(res);
      // Windows: turned off in Task Manager > Startup apps, which wins over this
      if (res && res.supported && res.on !== want) flash($('login-notice'), 'windows is blocking it. turn john on in task manager > startup apps.', true);
    } catch (e) {
      console.warn('[settings] start at login failed:', e);
      flash($('login-notice'), "couldn't change that. try again?", true);
    }
  });
  renderLogin(null);
  if (ipc) {
    ipc.invoke('login-get').then(res => {
      renderLogin(res);
      // stays up (not a flash): running from source, there's nothing to set
      if (res && !res.supported) $('login-notice').textContent = 'this only works in the installed app.';
    }).catch(() => {});
  }

  // ── Desktop John (main.js owns these: showing him, his speech bubbles, throwing) ──
  const johnPanel = $('john-panel');
  let johnPrefs = { visible: true, dialogue: true, bounce: true, float: true, hurt: true };
  function renderJohn() {
    johnPanel.querySelectorAll('.chip-row[data-pref]').forEach(row => {
      const key = row.dataset.pref;
      const off = key !== 'visible' && !johnPrefs.visible;   // hidden: his other options wait
      row.querySelectorAll('input').forEach(i => {
        i.checked = i.value === (johnPrefs[key] ? 'on' : 'off');
        i.disabled = off;
      });
      row.querySelectorAll('label').forEach(l => l.classList.toggle('is-disabled', off));
      row.closest('.opt-row').classList.toggle('is-off', off);
      syncPicks(row);
    });
  }
  johnPanel.addEventListener('change', async event => {
    const row = event.target.closest('.chip-row[data-pref]');
    if (!row) return;
    syncPicks(row);
    if (!ipc) { flash($('john-notice'), 'this only changes in the app.', true); return; }
    try {
      const res = await ipc.invoke('buddy-set-pref', { key: row.dataset.pref, on: event.target.value === 'on' });
      if (res) johnPrefs = res;
    } catch (e) {
      console.warn('[settings] desktop john toggle failed:', e);
      flash($('john-notice'), "couldn't change that. try again?", true);
    }
    renderJohn();
  });
  renderJohn();
  if (ipc) ipc.invoke('buddy-get-prefs').then(res => { if (res) { johnPrefs = res; renderJohn(); } }).catch(() => {});

  // ── Music accounts (music-player.js / spotify.js own them) ────────────────
  let accounts = { youtube: false, soundcloud: false, spotify: null };
  let spotifyWaiting = false;
  let spotifyTry = 0;           // only the latest connect attempt reports back
  const armedOut = new Map();   // service -> timer while "tap again" is showing

  function renderAccounts() {
    const sp = accounts.spotify || {};
    const status = {
      youtube: accounts.youtube, soundcloud: accounts.soundcloud, spotify: !!sp.connected,
    };
    document.querySelectorAll('.acct-row').forEach(row => {
      const service = row.dataset.service;
      const on = !!status[service];
      const chip = row.querySelector('[data-role="chip"]');
      const btn = row.querySelector('[data-role="btn"]');
      chip.textContent = on ? (service === 'spotify' && sp.name ? `connected: ${sp.name}` : service === 'spotify' ? 'connected' : 'signed in') : 'not connected';
      chip.classList.toggle('chip--on', on);
      btn.classList.toggle('btn--pink', !on);
      btn.disabled = !ipc;
      // while waiting on the browser, pressing again starts over (closed the tab? no 5 minute wait)
      btn.textContent = on
        ? (armedOut.has(service) ? 'tap again!' : service === 'spotify' ? 'disconnect' : 'sign out')
        : (service === 'spotify' ? (spotifyWaiting ? 'try again' : 'connect') : 'sign in');
    });
    const client = $('sp-client');
    if (sp.clientId && !client.value && document.activeElement !== client) client.value = sp.clientId;
    if (sp.redirectUri) $('sp-redirect').textContent = sp.redirectUri;
  }

  function applyMusicState(s) {
    if (s && s.accounts) { accounts = s.accounts; renderAccounts(); }
  }

  $('music-accounts').addEventListener('click', async event => {
    const btn = event.target.closest('.acct-row [data-role="btn"]');
    if (!btn || !ipc) return;
    const service = btn.closest('.acct-row').dataset.service;
    const on = service === 'spotify' ? !!(accounts.spotify && accounts.spotify.connected) : !!accounts[service];
    const notice = $('acct-notice');

    if (on) {   // sign out / disconnect: needs a second tap
      if (!armedOut.has(service)) {
        armedOut.set(service, setTimeout(() => { armedOut.delete(service); renderAccounts(); }, 3000));
        renderAccounts();
        return;
      }
      clearTimeout(armedOut.get(service));
      armedOut.delete(service);
      applyMusicState(await ipc.invoke('music-command', { action: service === 'spotify' ? 'spotify-disconnect' : 'signout', service }));
      flash(notice, service === 'spotify' ? 'spotify disconnected.' : 'signed out.');
      return;
    }

    if (service !== 'spotify') {
      applyMusicState(await ipc.invoke('music-command', { action: 'signin', service }));
      flash(notice, 'finish signing in in the window that just opened!');
      return;
    }

    // Spotify: needs the client ID from the setup steps
    const clientId = $('sp-client').value.trim();
    if (!/^[0-9a-f]{32}$/i.test(clientId)) {
      $('sp-setup').open = true;
      flash(notice, clientId ? "that client ID doesn't look right. it's 32 letters/numbers." : 'follow the spotify setup steps below first, then paste your client ID!', true);
      $('sp-client').focus();
      return;
    }
    const attempt = ++spotifyTry;
    spotifyWaiting = true;
    renderAccounts();
    notice.textContent = 'say yes to john in the browser tab that just opened... (closed it? press try again)';
    notice.classList.remove('notice--warn');
    clearTimeout(notice._t);
    try {
      const res = await ipc.invoke('music-command', { action: 'spotify-connect', clientId });
      if (attempt !== spotifyTry) return;          // a newer attempt took over
      applyMusicState(res);
      flash(notice, res && res.ok ? 'spotify connected! :D now hit import on the music page.' : (res && res.message) || "spotify didn't connect. try again?", !(res && res.ok));
    } catch (e) {
      if (attempt === spotifyTry) flash(notice, "spotify didn't connect. try again?", true);
    } finally {
      if (attempt === spotifyTry) { spotifyWaiting = false; renderAccounts(); }
    }
  });

  $('sp-copy').addEventListener('click', () => {
    const text = $('sp-redirect').textContent;
    let ok = false;
    try { require('electron').clipboard.writeText(text); ok = true; } catch (_) { /* fall back below */ }
    if (!ok && navigator.clipboard) navigator.clipboard.writeText(text).then(() => {}, () => {});
    flash($('acct-notice'), 'copied the redirect URI!');
  });

  if (ipc) {
    ipc.invoke('music-command', { action: 'accounts' }).then(applyMusicState).catch(() => {});
    ipc.on('music-state', (_e, s) => applyMusicState(s));
  }
  renderAccounts();

  // ── macOS: window titles need the Accessibility permission ────────────────
  function renderMac(status) {
    if (!status || !status.supported) return;
    $('mac-panel').classList.remove('hidden');
    $('mac-text').textContent = status.allowed
      ? "john can see window titles, so browser tabs count right (github = work, youtube = casual)."
      : "john can see which app you're using, but not which tab. to tell work tabs from casual ones, let john read window titles: press allow, then switch on john mintal in System Settings > Privacy & Security > Accessibility.";
    $('mac-allow').classList.toggle('hidden', !!status.allowed);
  }
  if (ipc) {
    ipc.invoke('screentime-mac-titles').then(renderMac).catch(() => {});
    $('mac-allow').addEventListener('click', async () => {
      renderMac(await ipc.invoke('screentime-mac-titles-ask'));
      flash($('mac-notice'), 'switch john mintal on in the list that opened. john notices within 30 seconds!');
      // pick up the change when the user comes back from System Settings
      window.addEventListener('focus', () => ipc.invoke('screentime-mac-titles').then(renderMac).catch(() => {}), { once: true });
    });
  }

  // ── Targets ────────────────────────────────────────────────────────────────
  $('goals-form').addEventListener('submit', async event => {
    event.preventDefault();
    const work = parseFloat($('target-work').value);
    const casual = parseFloat($('target-casual').value);
    const ok = v => Number.isFinite(v) && v >= 0 && v <= 24;
    if (!ok(work) || !ok(casual)) {
      flash($('goals-notice'), 'targets need to be between 0 and 24 hours!', true);
      return;
    }
    const res = await save({ ...config, targetHours: { work, casual } });
    // on failure keep what they typed so they can retry; the notice says it didn't stick
    if (res.ok) renderTargets();
    flash($('goals-notice'), res.ok ? 'targets saved! :)' : res.msg, !res.ok);
  });

  // ── Rules ──────────────────────────────────────────────────────────────────
  $('rule-form').addEventListener('change', () => syncPicks($('rule-form')));
  $('rule-form').addEventListener('submit', async event => {
    event.preventDefault();
    const keyword = $('rule-keyword').value.trim().toLowerCase().replace(/\s+/g, ' ');
    const group = new FormData($('rule-form')).get('group') === 'casual' ? 'casual' : 'work';
    if (!keyword) {
      flash($('rule-notice'), 'type a keyword first!', true);
      $('rule-keyword').focus();
      return;
    }
    const existed = config.appGroups[keyword];
    const res = await save({ ...config, appGroups: { ...config.appGroups, [keyword]: group } });
    renderRules();
    if (!res.ok) { flash($('rule-notice'), res.msg, true); return; }
    $('rule-keyword').value = '';
    flash($('rule-notice'), existed ? `updated "${keyword}" to ${group}.` : `"${keyword}" now counts as ${group}.`);
  });

  $('rules-list').addEventListener('click', async event => {
    const btn = event.target.closest('button[data-keyword]');
    if (!btn) return;
    const keyword = btn.dataset.keyword;
    if (!(keyword in config.appGroups)) return;
    const groups = { ...config.appGroups };
    delete groups[keyword];
    const res = await save({ ...config, appGroups: groups });
    renderRules();
    flash($('rule-notice'), res.ok ? `removed "${keyword}".` : res.msg, !res.ok);
  });

  // ── Reset (tap twice, no blocking confirm dialog) ─────────────────────────
  (function () {
    const btn = $('reset-defaults');
    const label = btn.textContent;
    let armed = false, timer = null;
    btn.addEventListener('click', async () => {
      if (!ipc) { flash($('reset-notice'), 'settings save when running in the app.', true); return; }
      if (!armed) {
        armed = true;
        btn.textContent = 'tap again to reset!';
        timer = setTimeout(() => { armed = false; btn.textContent = label; }, 3000);
        return;
      }
      clearTimeout(timer);
      armed = false;
      btn.textContent = label;
      try {
        config = normalize(await ipc.invoke('screentime-reset-config'));
        loaded = true;
        renderTargets();
        renderRules();
        flash($('reset-notice'), 'presets are back!');
      } catch (e) {
        console.warn('[settings] reset failed:', e);
        flash($('reset-notice'), "couldn't reset right now. try again?", true);
      }
    });
  })();

  // ── Boot ───────────────────────────────────────────────────────────────────
  async function load() {
    if (!ipc) {
      $('ipc-notice').classList.remove('hidden');
    } else {
      ipc.invoke('window-get-size').then(r => renderSize(r && r.size)).catch(() => {});
      try {
        config = normalize(await ipc.invoke('screentime-get-config'));
        loaded = true;
      } catch (e) {
        console.warn('[settings] load failed:', e);
        $('ipc-notice').textContent = "couldn't load your settings. try reopening this page.";
        $('ipc-notice').classList.remove('hidden');
      }
    }
    renderTargets();
    renderRules();
  }
  load();
})();
