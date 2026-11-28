// stats.js — Stats page.
// Merges daily check-ins (localStorage) with tracked screen time (tracker.js
// over IPC) into one per-day series, then draws the burnout panel, today's
// screen time and three charts. Works without IPC (plain browser): the
// screen-time parts just say there's no tracking data yet.
(function () {
  'use strict';

  const { ipc, localDate, daysAgo, shortDate, readJSON, writeJSON, esc, KEYS, toScore } = window.JM;

  const HISTORY_DAYS = 30;
  const REFRESH_MS = 30000;
  const VIEW_KEY = 'statsView';            // remembered toggles (per-viewer convenience)

  const METRICS = {
    mood:       { field: 'mood',         label: 'mood',       good: 'high' },
    stress:     { field: 'stress',       label: 'stress',     good: 'low'  },
    sleep:      { field: 'sleepQuality', label: 'sleep',      good: 'high' },
    confidence: { field: 'confidence',   label: 'confidence', good: 'high' },
  };
  const X_LABELS = { total: 'all screen time', work: 'work screen time', casual: 'casual screen time' };

  // ── State ──────────────────────────────────────────────────────────────────
  const saved = readJSON(VIEW_KEY, {});
  const view = {
    range:  [7, 14, 30].includes(saved.range) ? saved.range : 14,
    metric: METRICS[saved.metric] ? saved.metric : 'mood',
    x:      X_LABELS[saved.x] ? saved.x : 'total',
  };
  let config = { targetHours: { work: 8, casual: 2 }, appGroups: {} };
  let history = [];      // DaySummary[] from the tracker (may be empty)
  let days = [];         // merged per-day stats, oldest -> newest, HISTORY_DAYS long
  const charts = {};
  let refreshTimer = null;

  const $ = id => document.getElementById(id);

  // ── Small helpers ──────────────────────────────────────────────────────────
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);

  function fmtHours(h) {
    if (!Number.isFinite(h) || h <= 0) return '0m';
    const mins = Math.round(h * 60);
    if (mins < 60) return `${mins}m`;
    return `${Math.floor(mins / 60)}h ${String(mins % 60).padStart(2, '0')}m`;
  }

  function classifyApp(name) {
    const n = String(name).toLowerCase();
    for (const [kw, group] of Object.entries(config.appGroups || {})) {
      if (kw && (group === 'work' || group === 'casual') && n.includes(kw.toLowerCase())) return group;
    }
    return null;
  }

  function cssVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }

  // ── Data ───────────────────────────────────────────────────────────────────
  async function loadConfig() {
    if (!ipc) return;
    try {
      const c = await ipc.invoke('screentime-get-config');
      if (c && typeof c === 'object') {
        config = {
          targetHours: {
            work:   Number.isFinite(c.targetHours?.work)   ? c.targetHours.work   : config.targetHours.work,
            casual: Number.isFinite(c.targetHours?.casual) ? c.targetHours.casual : config.targetHours.casual,
          },
          appGroups: c.appGroups && typeof c.appGroups === 'object' ? c.appGroups : {},
        };
      }
    } catch (e) { console.warn('[stats] config unavailable:', e.message); }
  }

  async function loadHistory() {
    if (!ipc) return [];
    try {
      const h = await ipc.invoke('screentime-get-history', HISTORY_DAYS);
      return Array.isArray(h) ? h : [];
    } catch (e) { console.warn('[stats] history unavailable:', e.message); return []; }
  }

  /** Last check-in entry per local day (later entries in the array win). */
  function checkinsByDate() {
    const list = readJSON(KEYS.questionnaires, []);
    const map = new Map();
    if (Array.isArray(list)) list.forEach(q => { if (q && q.date) map.set(q.date, q); });
    return map;
  }

  function buildDays() {
    const qMap = checkinsByDate();
    const stMap = new Map(history.map(d => [d.date, d]));
    const out = [];
    for (let i = HISTORY_DAYS - 1; i >= 0; i--) {
      const date = localDate(daysAgo(i));
      const q = qMap.get(date);
      const st = stMap.get(date);
      const tracked = !!(st && st.tracked);
      const day = { date, tracked,
        work:   tracked ? num(st.work) ?? 0 : null,
        casual: tracked ? num(st.casual) ?? 0 : null,
        byApp: tracked && st.byApp ? st.byApp : {},
        byAppCategory: tracked && st.byAppCategory ? st.byAppCategory : {},
      };
      for (const [key, m] of Object.entries(METRICS)) day[key] = q ? toScore(m.field, q[m.field]) : null;
      day.hasCheckin = Object.keys(METRICS).some(k => day[k] != null);
      out.push(day);
    }
    return out;
  }

  const inRange = () => days.slice(-view.range);
  const today = () => days[days.length - 1];

  // ── Burnout score ──────────────────────────────────────────────────────────
  let riskLineKey = null;      // which john-dialogue.txt section the risk line shows
  // Weighted mix of whatever inputs actually exist (weights renormalised over
  // the present ones) plus a 7-day trend bump. Returns null with no inputs.
  const WEIGHTS = { stress: 18, mood: 16, sleep: 12, confidence: 12, work: 14 };
  const SCREEN_ONLY_CAP = 60;   // top of the "toasty" band (high starts at 70)

  function computeBurnout() {
    const latest = [...days].reverse().find(d => d.hasCheckin) || null;
    const t = today();
    const parts = [];
    const reasons = [];

    if (latest) {
      if (latest.stress != null)     parts.push([WEIGHTS.stress, latest.stress / 10]);
      if (latest.mood != null)       parts.push([WEIGHTS.mood, 1 - latest.mood / 10]);
      if (latest.sleep != null)      parts.push([WEIGHTS.sleep, 1 - latest.sleep / 10]);
      if (latest.confidence != null) parts.push([WEIGHTS.confidence, 1 - latest.confidence / 10]);
      if (latest.stress != null && latest.stress >= 7)         reasons.push('stress is high');
      if (latest.mood != null && latest.mood <= 4)             reasons.push('mood is low');
      if (latest.sleep != null && latest.sleep <= 4)           reasons.push('sleep was rough');
      if (latest.confidence != null && latest.confidence <= 4) reasons.push('confidence dipped');
    }
    if (t.tracked) {
      parts.push([WEIGHTS.work, clamp(t.work / 8, 0, 1)]);
      const goal = config.targetHours.work;
      if (t.work >= 8 || (goal > 0 && t.work > goal)) reasons.push('lots of work screen time');
    }
    if (!parts.length) return null;

    const wSum = parts.reduce((a, [w]) => a + w, 0);
    let score = (100 * parts.reduce((a, [w, v]) => a + w * v, 0)) / wSum;

    // trend over the last 7 days: falling mood / rising stress add risk
    const week = days.slice(-7);
    const ends = key => {
      const vals = week.map(d => d[key]).filter(v => v != null);
      return vals.length >= 2 ? [vals[0], vals[vals.length - 1]] : null;
    };
    const m = ends('mood'), s = ends('stress');
    if (m) {
      const bump = clamp(-(m[1] - m[0]) / 10, 0, 1) * 10;
      score += bump;
      if (bump >= 2) reasons.push('mood sliding this week');
    }
    if (s) {
      const bump = clamp((s[1] - s[0]) / 10, 0, 1) * 12;
      score += bump;
      if (bump >= 2.4) reasons.push('stress creeping up');
    }

    // Screen time alone is a weak signal (it's just work hours / 8), so without
    // any check-in never claim more than the "toasty" band.
    score = clamp(score, 0, 100);
    if (!latest) score = Math.min(score, SCREEN_ONLY_CAP);

    return { score: Math.round(score), reasons, latest, usedScreen: t.tracked };
  }

  function renderBurnout() {
    const r = computeBurnout();
    const has = !!r;
    $('risk-content').classList.toggle('hidden', !has);
    $('risk-reasons').classList.toggle('hidden', !has);
    $('risk-src').classList.toggle('hidden', !has);
    $('risk-empty').classList.toggle('hidden', has);
    // nudge toward a check-in whenever the score isn't based on one (the
    // full-empty box has its own button)
    $('risk-cta').classList.toggle('hidden', !has || !!r.latest);
    if (!has) return;

    const { score } = r;
    const lvl = score >= 70 ? 'high' : score >= 40 ? 'mid' : 'low';
    const meter = $('risk-meter');
    meter.classList.toggle('lvl-mid', lvl === 'mid');
    meter.classList.toggle('lvl-high', lvl === 'high');
    $('risk-fill').style.width = score + '%';
    $('risk-score').textContent = String(score);

    const chip = $('risk-level');
    chip.className = 'chip' + (lvl === 'mid' ? ' chip--peach' : lvl === 'high' ? ' chip--pink' : '');
    chip.textContent = lvl === 'high' ? 'crispy' : lvl === 'mid' ? 'toasty' : 'chillin';

    // John's lines: john-dialogue.txt [stats.*]. Only re-pick when the
    // situation changes, so a section with several lines doesn't flicker on refresh.
    const lineKey = !r.latest
      ? (lvl === 'low' ? 'stats.no-checkin-chill' : 'stats.no-checkin-busy')
      : 'stats.' + lvl;
    if (riskLineKey !== lineKey) { riskLineKey = lineKey; $('risk-line').textContent = JM.line(lineKey); }

    const reasons = r.reasons.length ? r.reasons : ['no big red flags'];
    $('risk-reasons').innerHTML = reasons
      .map(x => `<span class="chip${r.reasons.length ? ' chip--pink' : ''}">${esc(x)}</span>`).join('');

    const src = [];
    if (r.latest) src.push(r.latest.date === today().date ? "today's check-in" : `check-in from ${shortDate(r.latest.date)}`);
    if (r.usedScreen) src.push("today's screen time");
    $('risk-src').textContent = 'based on ' + src.join(' + ') + (r.latest ? '' : ' only');

    if (ipc) ipc.send('burnout-score', score);
  }

  // ── Today panel ────────────────────────────────────────────────────────────
  function meterRow(kind, label, hours, goal) {
    const over = goal > 0 && hours > goal;
    const pct = goal > 0 ? clamp((hours / goal) * 100, 0, 100) : clamp((hours / 8) * 100, 0, 100);
    const goalText = goal > 0 ? `of ${fmtHours(goal)}` : 'no goal set';
    return `
      <div class="bar-row">
        <div class="bar-row-head">
          <span class="label">${label}</span>
          <span><b>${fmtHours(hours)}</b> <span class="muted">${goalText}${over ? ' — over!' : ''}</span></span>
        </div>
        <div class="meter meter--${kind}${over ? ' is-over' : ''}"><span style="width:${pct}%"></span></div>
      </div>`;
  }

  function renderToday() {
    const t = today();
    const body = $('today-body');
    if (!t.tracked) {
      $('today-total').textContent = '';
      body.innerHTML = `<p class="muted" style="margin:0">no tracking data yet. john counts your screen time while the app is running, so check back in a bit!</p>`;
      return;
    }
    $('today-total').textContent = fmtHours(t.work + t.casual) + ' total';

    const apps = Object.entries(t.byApp)
      .filter(([, h]) => Number.isFinite(h) && h > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5);
    const list = apps.map(([name, h]) => {
      const cat = t.byAppCategory[name] || classifyApp(name) || 'other';
      const cls = cat === 'work' ? 'chip' : cat === 'casual' ? 'chip chip--pink' : 'chip chip--locked';
      return `<li><span class="app-name" title="${esc(name)}">${esc(name)}</span>`
        + `<span class="${cls}">${esc(cat)}</span><span class="app-hrs">${fmtHours(h)}</span></li>`;
    }).join('');

    body.innerHTML =
      meterRow('work', 'work', t.work, config.targetHours.work) +
      meterRow('casual', 'casual', t.casual, config.targetHours.casual) +
      (list ? `<span class="label">top apps</span><ul class="apps">${list}</ul>` : '');
  }

  // ── Charts ─────────────────────────────────────────────────────────────────
  let C = {};   // resolved theme colors

  // Dashed horizontal goal line drawn on top of the bar chart.
  const goalLine = {
    id: 'goalLine',
    afterDatasetsDraw(chart, _args, opts) {
      const v = opts && opts.value;
      if (!Number.isFinite(v) || v <= 0 || !chart.scales.y) return;
      const y = Math.round(chart.scales.y.getPixelForValue(v)) + 0.5;
      const { left, right, top } = chart.chartArea;
      if (y < top) return;
      const ctx = chart.ctx;
      ctx.save();
      ctx.strokeStyle = C.ink;
      ctx.lineWidth = 3;
      ctx.setLineDash([6, 4]);
      ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(right, y); ctx.stroke();
      ctx.restore();
    },
  };

  // Canvas text ignores CSS font-variant-ligatures, and Pixelify Sans' "fi"
  // ligature reads as a capital A ("conAdence") in tooltips/axis titles.
  // textRendering 'optimizeSpeed' turns ligatures off. It's context state, and
  // a canvas resize wipes that state, so set it again before every update/draw.
  const noLigatures = {
    id: 'noLigatures',
    beforeUpdate(chart) { if ('textRendering' in chart.ctx) chart.ctx.textRendering = 'optimizeSpeed'; },
    beforeDraw(chart)   { if ('textRendering' in chart.ctx) chart.ctx.textRendering = 'optimizeSpeed'; },
  };

  // Pin each chart's empty-state overlay (#<name>-empty next to #<name>-chart)
  // to the plot area, so it never covers tick labels or axis titles. Runs after
  // every layout pass, including resizes.
  const emptyOverlay = {
    id: 'emptyOverlay',
    afterLayout(chart) {
      const canvas = chart.canvas;
      const el = canvas && $(canvas.id.replace(/-chart$/, '-empty'));
      const a = chart.chartArea;
      if (!el || !a) return;
      Object.assign(el.style, {
        inset: 'auto',
        top: canvas.offsetTop + a.top + 'px',
        left: canvas.offsetLeft + a.left + 'px',
        width: (a.right - a.left) + 'px',
        height: (a.bottom - a.top) + 'px',
      });
    },
  };

  function baseOptions() {
    return {
      responsive: true,
      maintainAspectRatio: false,
      animation: { duration: 200, easing: 'linear' },
      layout: { padding: { right: 8 } },
      plugins: {
        legend: { display: false },
        tooltip: {
          backgroundColor: C.paper,
          titleColor: C.ink,
          bodyColor: C.ink,
          borderColor: C.ink,
          borderWidth: 2,
          cornerRadius: 0,
          caretSize: 5,
          padding: 8,
          boxPadding: 4,
          usePointStyle: true,
          titleFont: { weight: '700' },
        },
      },
    };
  }

  function catX() {
    return {
      grid: { display: false },
      border: { color: C.ink, width: 2 },
      ticks: { color: C.inkSoft, autoSkip: true, maxTicksLimit: 6, maxRotation: 0, minRotation: 0 },
    };
  }
  function linearY(extra) {
    return Object.assign({
      grid: { color: C.grid, lineWidth: 1 },
      border: { color: C.ink, width: 2 },
      ticks: { color: C.inkSoft },
    }, extra);
  }
  const axisTitle = text => ({ display: true, text, color: C.ink, font: { family: cssVar('--font-label'), size: 10 } });

  function createCharts() {
    C = {
      ink: cssVar('--ink'), inkSoft: cssVar('--ink-soft'), paper: cssVar('--paper'),
      grid: cssVar('--chart-grid'), c1: cssVar('--chart-1'), c2: cssVar('--chart-2'), c3: cssVar('--chart-3'),
    };
    Chart.defaults.font.family = cssVar('--font');
    Chart.defaults.font.size = 12;
    Chart.defaults.color = C.inkSoft;
    Chart.register(noLigatures, emptyOverlay);

    // 1. check-in trend line
    charts.trend = new Chart($('trend-chart'), {
      type: 'line',
      data: { labels: [], datasets: [{
        data: [], spanGaps: false, tension: 0,
        borderColor: C.c3, backgroundColor: C.c3, borderWidth: 3,
        pointStyle: 'rect', pointRadius: 4, pointHoverRadius: 6,
        pointBackgroundColor: C.c3, pointBorderColor: C.ink, pointBorderWidth: 2,
      }] },
      options: Object.assign(baseOptions(), {
        interaction: { mode: 'index', intersect: false },
        // offset: keep the first/last square markers clear of the axis lines
        scales: {
          x: Object.assign(catX(), { offset: true }),
          y: linearY({ min: 0, max: 10, ticks: { color: C.inkSoft, stepSize: 2 } }),
        },
      }),
    });
    charts.trend.options.plugins.tooltip.callbacks = {
      label: ctx => ctx.parsed.y == null ? 'no check-in' : ` ${METRICS[view.metric].label}: ${ctx.parsed.y}/10`,
    };

    // 2. stacked screen-time bars + dashed goal line
    const barSet = color => ({
      data: [], backgroundColor: color, borderColor: C.ink, borderWidth: 2,
      borderSkipped: false, borderRadius: 0, categoryPercentage: 0.8, barPercentage: 0.9, maxBarThickness: 26,
      pointStyle: 'rect',
    });
    charts.screen = new Chart($('screen-chart'), {
      type: 'bar',
      data: { labels: [], datasets: [
        Object.assign(barSet(C.c1), { label: 'work' }),
        Object.assign(barSet(C.c2), { label: 'casual' }),
      ] },
      options: Object.assign(baseOptions(), {
        interaction: { mode: 'index', intersect: false },
        scales: {
          x: Object.assign(catX(), { stacked: true }),
          y: linearY({ stacked: true, beginAtZero: true, ticks: { color: C.inkSoft, precision: 0, callback: v => v + 'h' } }),
        },
      }),
      plugins: [goalLine],
    });
    Object.assign(charts.screen.options.plugins, { goalLine: { value: 0 } });
    charts.screen.options.plugins.tooltip.filter = item => item.parsed.y != null;
    charts.screen.options.plugins.tooltip.callbacks = {
      label: ctx => ` ${ctx.dataset.label}: ${fmtHours(ctx.parsed.y)}`,
    };

    // 3. screen time vs check-in scatter
    charts.scatter = new Chart($('scatter-chart'), {
      type: 'scatter',
      data: { datasets: [{
        data: [], pointStyle: 'rect', pointRadius: 5, pointHoverRadius: 7,
        backgroundColor: C.c3, borderColor: C.ink, borderWidth: 2,
      }] },
      options: Object.assign(baseOptions(), {
        scales: {
          x: linearY({ beginAtZero: true, title: axisTitle('hours'), ticks: { color: C.inkSoft, maxTicksLimit: 6, callback: v => v + 'h' } }),
          y: linearY({ min: 0, max: 10, title: axisTitle('mood'), ticks: { color: C.inkSoft, stepSize: 2 } }),
        },
      }),
    });
    charts.scatter.options.plugins.tooltip.callbacks = {
      title: items => items.length ? shortDate(items[0].raw.date) : '',
      label: ctx => ` ${fmtHours(ctx.raw.x)} · ${METRICS[view.metric].label} ${ctx.raw.y}/10`,
    };
  }

  function updateTrend() {
    const ds = inRange();
    const key = view.metric;
    const vals = ds.map(d => d[key]);
    const chart = charts.trend;
    chart.data.labels = ds.map(d => shortDate(d.date));
    chart.data.datasets[0].data = vals;
    chart.data.datasets[0].label = METRICS[key].label;
    chart.update();

    const present = vals.filter(v => v != null);
    $('trend-empty').classList.toggle('hidden', present.length > 0);
    if (!present.length) { $('trend-note').textContent = ''; return; }
    const avg = present.reduce((a, b) => a + b, 0) / present.length;
    const hint = METRICS[key].good === 'low' ? 'lower is better' : 'higher is better';
    $('trend-note').textContent =
      `avg ${avg.toFixed(1)}/10 over ${present.length} check-in${present.length === 1 ? '' : 's'} (${hint}).`;
  }

  function updateScreen() {
    const ds = inRange();
    const chart = charts.screen;
    chart.data.labels = ds.map(d => shortDate(d.date));
    chart.data.datasets[0].data = ds.map(d => (d.tracked ? d.work : null));
    chart.data.datasets[1].data = ds.map(d => (d.tracked ? d.casual : null));
    const goal = config.targetHours.work;
    chart.options.plugins.goalLine.value = goal;
    chart.options.scales.y.suggestedMax = goal > 0 ? Math.ceil(goal + 1) : undefined;
    chart.update();
    $('screen-empty').classList.toggle('hidden', ds.some(d => d.tracked));
  }

  function pearson(pts) {
    const n = pts.length;
    const mx = pts.reduce((a, p) => a + p.x, 0) / n, my = pts.reduce((a, p) => a + p.y, 0) / n;
    let sxy = 0, sxx = 0, syy = 0;
    pts.forEach(p => { sxy += (p.x - mx) * (p.y - my); sxx += (p.x - mx) ** 2; syy += (p.y - my) ** 2; });
    return sxx && syy ? sxy / Math.sqrt(sxx * syy) : 0;
  }

  function updateScatter() {
    const key = view.metric, xKey = view.x;
    const pts = inRange()
      .filter(d => d.tracked && d[key] != null)
      .map(d => ({ x: +(xKey === 'total' ? d.work + d.casual : d[xKey]).toFixed(2), y: d[key], date: d.date }));
    const chart = charts.scatter;
    const enough = pts.length >= 3;
    chart.data.datasets[0].data = enough ? pts : [];
    chart.options.scales.x.title.text = X_LABELS[xKey] + ' (hours)';
    chart.options.scales.x.suggestedMax = enough ? undefined : 8;
    chart.options.scales.y.title.text = METRICS[key].label;
    chart.update();

    $('scatter-empty').classList.toggle('hidden', enough);
    const label = METRICS[key].label;
    if (!enough) {
      $('scatter-empty-text').textContent = pts.length
        ? `need ${3 - pts.length} more day${3 - pts.length === 1 ? '' : 's'} with a check-in + screen time!`
        : 'need 3 days with a check-in + screen time!';
      $('scatter-note').textContent = '';
      return;
    }
    const r = pearson(pts);
    let msg = r >= 0.3 ? `looks like more screen time = higher ${label} for you.`
      : r <= -0.3 ? `looks like more screen time = lower ${label} for you.`
      : `no clear pattern between screen time and ${label} yet.`;
    if (pts.length < 7) msg += ' (still early, keep checking in!)';
    $('scatter-note').textContent = `${pts.length} days. ${msg}`;
  }

  function updateCharts() { updateTrend(); updateScreen(); updateScatter(); }

  // ── Toggles ────────────────────────────────────────────────────────────────
  function syncToggles() {
    const mark = (groupId, attr, value) => {
      $(groupId).querySelectorAll('button').forEach(b => {
        const on = b.dataset[attr] === String(value);
        b.classList.toggle('is-selected', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
    };
    mark('range-toggles', 'range', view.range);
    mark('metric-toggles', 'metric', view.metric);
    mark('x-toggles', 'x', view.x);
  }

  function bindToggles() {
    const bind = (groupId, attr, parse, apply) => {
      $(groupId).addEventListener('click', e => {
        const b = e.target.closest('button');
        if (!b) return;
        const v = parse(b.dataset[attr]);
        if (view[attr] === v) return;
        view[attr] = v;
        writeJSON(VIEW_KEY, view);
        syncToggles();
        apply();
      });
    };
    bind('range-toggles', 'range', Number, updateCharts);
    bind('metric-toggles', 'metric', String, () => { updateTrend(); updateScatter(); });
    bind('x-toggles', 'x', String, updateScatter);
  }

  // ── Live refresh of today's numbers (only while visible) ───────────────────
  async function refreshToday() {
    if (!ipc || document.visibilityState !== 'visible') return;
    try {
      const t = await ipc.invoke('screentime-get-today');
      if (!t || !t.date) return;
      const i = history.findIndex(d => d.date === t.date);
      if (i >= 0) history[i] = t; else history.push(t);
      if (t.date !== today().date) history = history.slice(-HISTORY_DAYS);   // day rolled over
      days = buildDays();
      renderToday();
      renderBurnout();
      // all three charts: after midnight `days` covers a new window, and the
      // trend chart's x axis must move with the other two
      updateCharts();
    } catch (e) { console.warn('[stats] refresh failed:', e.message); }
  }

  function onVisibility() { if (document.visibilityState === 'visible') refreshToday(); }

  function onStorage(e) {
    if (e.key !== KEYS.questionnaires) return;
    days = buildDays();
    renderBurnout();
    updateCharts();
  }

  function teardown() {
    clearInterval(refreshTimer);
    refreshTimer = null;
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('storage', onStorage);
    Object.values(charts).forEach(c => c.destroy());
  }

  // ── Boot ───────────────────────────────────────────────────────────────────
  async function init() {
    window.JM.watchHat($('risk-hat'), 'bust');
    $('risk-line').textContent = JM.line('stats.thinking');
    $('risk-empty-text').textContent = JM.line('stats.no-data');
    syncToggles();
    bindToggles();

    const [, h] = await Promise.all([loadConfig(), loadHistory()]);
    history = h;
    days = buildDays();
    renderBurnout();
    renderToday();

    // Canvases don't wait for webfonts, so make sure the pixel font is ready
    // before the first draw (otherwise ticks render in a fallback font).
    try {
      await Promise.all([document.fonts.load('400 12px "Pixelify Sans"'), document.fonts.load('400 10px "Silkscreen"')]);
      await document.fonts.ready;
    } catch (_) { /* fall through with whatever font is available */ }

    if (typeof Chart === 'undefined') {
      console.error('[stats] Chart.js failed to load');
      return;
    }
    createCharts();
    updateCharts();

    if (ipc) {
      refreshTimer = setInterval(refreshToday, REFRESH_MS);
      document.addEventListener('visibilitychange', onVisibility);
    }
    window.addEventListener('storage', onStorage);
    window.addEventListener('pagehide', teardown, { once: true });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
