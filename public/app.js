'use strict';

/* ================================================================
 * msb-ui frontend — vanilla JS, zero dependencies.
 * Views: dashboard (landing), sandboxes, images, snapshots, security.
 * Drawer per sandbox: overview+security / metrics / exec / logs.
 * ================================================================ */

// ------------------------------------------------------- dom helpers

const $ = (sel) => document.querySelector(sel);

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
  }
  return el;
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ------------------------------------------------------- formatting

function fmtBytes(n) {
  if (n == null || isNaN(n)) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0; n = Number(n);
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n < 10 && i > 0 ? n.toFixed(1) : Math.round(n)} ${u[i]}`;
}
function fmtInt(n) { return n == null || isNaN(n) ? '—' : Number(n).toLocaleString(); }
function timeAgo(iso) {
  if (!iso) return '—';
  const t = new Date(iso).getTime();
  if (isNaN(t)) return '—';
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return `${Math.round(s)}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}
function timeHM(d = new Date()) {
  return d.toTimeString().slice(0, 8);
}
// Defensive field extraction — CLI JSON shapes may drift between versions.
function pick(obj, ...keys) {
  if (!obj) return undefined;
  for (const k of keys) {
    const v = obj[k];
    if (v !== undefined && v !== null) return v;
  }
  return undefined;
}
function sbName(sb) { return pick(sb, 'name'); }
function sbImage(sb) { return pick(sb, 'image'); }
function sbStatus(sb) { return pick(sb, 'status', 'state') || 'unknown'; }
function isRunning(sb) { return /run/i.test(sbStatus(sb)); }
function isStopped(sb) { return /stop/i.test(sbStatus(sb)); }

// ------------------------------------------------------- api

const state = {
  view: 'dashboard',
  cli: { installed: false, version: null },
  sandboxes: [],
  images: [],
  snapshots: [],
  netPolicies: {},
  policies: {},       // id -> policy object
  bindings: {},       // sandbox name -> { policyId, boundAt }
  metrics: {},        // name -> rolling array of samples
  aggBuf: [],         // dashboard aggregate samples {t, cpu, mem, memLimit}
  events: loadEvents(),
  lastStatuses: {},
  drawer: null,       // { name, tab }
  execHistory: loadExecHistory(),
  expandedSnapGroups: new Set(),
  snapCheckpoints: {}, // group -> data
};

function loadEvents() {
  try { return JSON.parse(localStorage.getItem('msbui.events') || '[]'); } catch { return []; }
}
function pushEvent(text, kind = 'info') {
  state.events.unshift({ ts: new Date().toISOString(), text, kind });
  state.events = state.events.slice(0, 300);
  try { localStorage.setItem('msbui.events', JSON.stringify(state.events)); } catch { /* full */ }
}
function loadExecHistory() {
  try { return JSON.parse(localStorage.getItem('msbui.execHistory') || '[]'); } catch { return []; }
}
function pushExecHistory(cmd) {
  cmd = cmd.trim();
  if (!cmd) return;
  state.execHistory = [cmd, ...state.execHistory.filter((c) => c !== cmd)].slice(0, 50);
  try { localStorage.setItem('msbui.execHistory', JSON.stringify(state.execHistory)); } catch { /* full */ }
}

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* no body */ }
  if (!res.ok) {
    const err = new Error((data && (data.message || data.error)) || `HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    if (data && data.error === 'MSB_NOT_INSTALLED') setCliStatus(false);
    throw err;
  }
  return data;
}

function toast(text, kind = 'info', ms = 4200) {
  const t = h('div', { class: `toast ${kind}` }, text);
  $('#toasts').appendChild(t);
  setTimeout(() => t.remove(), ms);
}

function setBusy(btn, busy, labelBusy = 'Working…') {
  if (!btn) return;
  if (busy) {
    btn.disabled = true;
    btn.dataset.origHtml = btn.innerHTML;
    btn.innerHTML = `<span class="spinner"></span> ${esc(labelBusy)}`;
  } else {
    btn.disabled = false;
    if (btn.dataset.origHtml) btn.innerHTML = btn.dataset.origHtml;
  }
}

// Two-step confirm for destructive actions.
function confirmAction(btn, label, fn) {
  if (btn.dataset.confirming) {
    delete btn.dataset.confirming;
    fn();
    return;
  }
  btn.dataset.confirming = '1';
  const orig = btn.innerHTML;
  btn.innerHTML = esc(label);
  btn.classList.add('danger');
  setTimeout(() => {
    if (btn.isConnected && btn.dataset.confirming) {
      delete btn.dataset.confirming;
      btn.innerHTML = orig;
      btn.classList.remove('danger');
    }
  }, 3500);
}

// ------------------------------------------------------- icons

const ICONS = {
  dashboard: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="1.5" y="1.5" width="5.5" height="5.5" rx="1"/><rect x="9" y="1.5" width="5.5" height="5.5" rx="1"/><rect x="1.5" y="9" width="5.5" height="5.5" rx="1"/><rect x="9" y="9" width="5.5" height="5.5" rx="1"/></svg>',
  sandbox: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M8 1.5 14 4v8l-6 2.5L2 12V4z"/><path d="M2 4l6 2.5L14 4M8 6.5V14"/></svg>',
  image: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="1.5" y="3" width="13" height="10" rx="1.5"/><circle cx="5.5" cy="7" r="1.2"/><path d="M2 12.5 6 9l3 2.5 3-3 2 2"/></svg>',
  upload: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M8 10.5V2.5M4.8 5.7 8 2.5l3.2 3.2"/><path d="M2.5 10.5v2a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-2"/></svg>',
  snapshot: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="8" cy="8" r="6.2"/><circle cx="8" cy="8" r="2.4"/><path d="M8 1.8v2M8 12.2v2M1.8 8h2M12.2 8h2"/></svg>',
  security: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M8 1.5 13.5 4v4c0 3.5-2.3 5.6-5.5 6.5C4.8 13.6 2.5 11.5 2.5 8V4z"/><path d="M5.8 8l1.6 1.6 3-3.2"/></svg>',
  play: '<svg viewBox="0 0 16 16" fill="currentColor"><path d="M4.5 2.8v10.4c0 .8.9 1.3 1.6.9l8-5.2c.6-.4.6-1.4 0-1.8l-8-5.2c-.7-.4-1.6.1-1.6.9z"/></svg>',
  stop: '<svg viewBox="0 0 16 16" fill="currentColor"><rect x="3.5" y="3.5" width="9" height="9" rx="1.5"/></svg>',
  trash: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M2.5 4h11M6.5 2h3M4 4l.7 9.5a1 1 0 0 0 1 .9h4.6a1 1 0 0 0 1-.9L12 4M6.5 7v4.5M9.5 7v4.5"/></svg>',
  fork: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="4" cy="3.5" r="1.8"/><circle cx="12" cy="3.5" r="1.8"/><circle cx="8" cy="12.5" r="1.8"/><path d="M4 5.3v1.2a2 2 0 0 0 2 2h4a2 2 0 0 0 2-2V5.3M8 8.5v2.2"/></svg>',
  camera: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M1.5 5.5a1.5 1.5 0 0 1 1.5-1.5h2l1-1.5h4l1 1.5h2A1.5 1.5 0 0 1 14.5 5.5v7A1.5 1.5 0 0 1 13 14H3a1.5 1.5 0 0 1-1.5-1.5z"/><circle cx="8" cy="9" r="2.6"/></svg>',
  restore: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M2.5 8a5.5 5.5 0 1 0 1.6-3.9L2.5 5.7"/><path d="M2.5 2.5v3.2h3.2"/></svg>',
  refresh: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9l1.6 1.6"/><path d="M13.5 2.5v3.2h-3.2"/></svg>',
  book: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M2.5 3A1.5 1.5 0 0 1 4 1.5h9.5v11H4a1.5 1.5 0 0 0-1.5 1.5z"/><path d="M2.5 3v11"/><path d="M4 12.5h9.5v2H4a1.5 1.5 0 0 1-1.5-1.5"/></svg>',
  policy: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="2.5" y="1.5" width="11" height="13" rx="1.5"/><path d="M5.5 5.5h5M5.5 8h5M5.5 10.5h3"/></svg>',
  rocket: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M9.5 2.5c2-1.2 4-1 4-1s.2 2-1 4c-1 1.7-3 3.4-4.6 4.4L5 12.6l-1.6-1.6-1.6-1.6 2.7-2.9C5.5 5 7.6 3.4 9.5 2.5z"/><circle cx="10.2" cy="5.8" r="1.1"/><path d="M4 12l-1.5 1.5M6.5 13.5 5 12"/></svg>',
  help: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="8" cy="8" r="6.2"/><path d="M6.2 6.2A1.9 1.9 0 0 1 8 5c1 0 1.9.8 1.9 1.8 0 1.2-1.1 1.5-1.6 2.1-.2.3-.3.6-.3 1"/><circle cx="8" cy="11.8" r=".7" fill="currentColor" stroke="none"/></svg>',
  logs: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M8 2a4 4 0 0 1 4 4v2.6l1.2 2.2H2.8L4 8.6V6a4 4 0 0 1 4-4z"/><path d="M6.5 13a1.6 1.6 0 0 0 3 0"/></svg>',
  pulse: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M1.5 8h3l1.8-4.5 3.4 9 1.8-4.5h3"/></svg>',
  chart: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M2.5 13.5h11"/><path d="M4 13.5V8.5"/><path d="M8 13.5V4"/><path d="M12 13.5V6.5"/></svg>',
  clock: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="8" cy="8" r="6.2"/><path d="M8 4.5V8l2.5 1.5"/></svg>',
};
function icon(name) {
  return h('span', { class: 'icon', html: ICONS[name] || '', style: 'display:inline-flex;width:14px;height:14px' });
}

// ------------------------------------------------------- css helpers

function cssVar(name, fallback) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

// ------------------------------------------------------- status pill

function statusPill(status) {
  const s = String(status || 'unknown').toLowerCase();
  let cls = 'stopped';
  if (/run/.test(s)) cls = 'running';
  else if (/crash|error|fail/.test(s)) cls = 'crashed';
  else if (/creat|start|pend|pull|init/.test(s)) cls = 'pending';
  return h('span', { class: `pill ${cls}` }, h('span', { class: 'dot' }), esc(status));
}

// ================================================================
//  Data polling
// ================================================================

async function refreshStatus() {
  try {
    const d = await api('/api/status');
    setCliStatus(!!d.installed, d.version);
  } catch { setCliStatus(false); }
}

function setCliStatus(installed, version) {
  state.cli = { installed, version: version || state.cli.version };
  const dot = $('#cli-dot'), txt = $('#cli-text');
  if (!dot) return;
  dot.className = 'dot ' + (installed ? 'ok' : 'bad');
  txt.textContent = installed ? `msb ${version || ''}`.trim() : 'msb not installed';
}

async function pollSandboxes() {
  try {
    const d = await api('/api/sandboxes');
    const list = Array.isArray(d.sandboxes) ? d.sandboxes : [];
    // lifecycle diffing -> event feed
    const next = {};
    for (const sb of list) {
      const name = sbName(sb);
      if (!name) continue;
      next[name] = sbStatus(sb);
      const prev = state.lastStatuses[name];
      if (prev === undefined) pushEvent(`Sandbox ${name} appeared (${sbStatus(sb)})`, 'info');
      else if (prev !== sbStatus(sb)) pushEvent(`${name}: ${prev} → ${sbStatus(sb)}`, sbStatus(sb));
    }
    for (const name of Object.keys(state.lastStatuses)) {
      if (!(name in next)) pushEvent(`Sandbox ${name} removed`, 'warn');
    }
    state.lastStatuses = next;
    state.sandboxes = list;
    renderNavBadges();
    if (state.view === 'dashboard') renderDashboardLive();
    if (state.view === 'sandboxes') renderSandboxTable();
    if (state.drawer) {
      const sb = list.find((s) => sbName(s) === state.drawer.name);
      if (!sb) closeDrawer();
      else updateDrawerHeaderStatus(sb);
    }
  } catch (e) {
    if (e.status !== 503) console.warn('pollSandboxes', e.message);
  }
}

async function pollMetrics() {
  const running = state.sandboxes.filter(isRunning);
  if (!running.length) { state.aggBuf = []; return; }
  let aggCpu = 0, aggMem = 0, aggLimit = 0, count = 0;
  await Promise.all(running.map(async (sb) => {
    const name = sbName(sb);
    try {
      const d = await api(`/api/sandboxes/${encodeURIComponent(name)}/metrics`);
      const m = d.metrics;
      if (!m) return;
      const buf = state.metrics[name] || (state.metrics[name] = []);
      buf.push({
        t: Date.now(),
        cpu: num(pick(m, 'cpu_percent')),
        mem: num(pick(m, 'memory_bytes')),
        memLimit: num(pick(m, 'memory_limit_bytes')),
        rx: num(pick(m, 'net_rx_bytes')),
        tx: num(pick(m, 'net_tx_bytes')),
        dr: num(pick(m, 'disk_read_bytes')),
        dw: num(pick(m, 'disk_write_bytes')),
        up: num(pick(m, 'uptime_secs')),
      });
      if (buf.length > 120) buf.splice(0, buf.length - 120);
      if (buf[0].cpu != null) { aggCpu += buf[buf.length - 1].cpu; aggMem += buf[buf.length - 1].mem; aggLimit += buf[buf.length - 1].memLimit || 0; count++; }
    } catch { /* sandbox may have stopped */ }
  }));
  if (count > 0) {
    state.aggBuf.push({ t: Date.now(), cpu: aggCpu, mem: aggMem, memLimit: aggLimit });
    if (state.aggBuf.length > 120) state.aggBuf.splice(0, state.aggBuf.length - 120);
    if (state.view === 'dashboard') renderAggCharts();
  }
  // drawer metrics
  if (state.drawer && state.drawer.tab === 'metrics') renderMetricsTab(true);
  else if (state.drawer && state.drawer.tab === 'overview') renderOverviewLive();
}

// Live metrics block on the sandbox drawer Overview tab.
function renderOverviewLive() {
  const el = document.getElementById('ov-live');
  if (!el || !state.drawer) return;
  const buf = state.metrics[state.drawer.name] || [];
  const last = buf[buf.length - 1];
  if (!last) {
    el.innerHTML = '';
    el.appendChild(h('div', { class: 'loading-row' }, h('span', { class: 'spinner' }), 'Waiting for metrics sample…'));
    return;
  }
  const prev = buf[buf.length - 2];
  const rate = (k) => (last[k] != null && prev && last[k] != null && prev[k] != null && last.t > prev.t
    ? Math.max(0, (last[k] - prev[k]) / ((last.t - prev.t) / 1000))
    : null);
  const fmtRate = (v) => (v == null ? '—' : v < 1024 ? `${v.toFixed(0)} B/s` : fmtBytes(v) + '/s');
  const tile = (label, val, sub) => h('div', { class: 'live-stat' },
    h('div', { class: 'live-stat-val' }, val),
    h('div', { class: 'live-stat-label' }, label, sub ? h('span', { class: 'faint' }, ` ${sub}`) : null),
  );
  el.innerHTML = '';
  el.appendChild(h('div', { class: 'live-stats' },
    tile('CPU', last.cpu != null ? last.cpu.toFixed(1) + '%' : '—'),
    tile('Memory', last.mem != null ? fmtBytes(last.mem) : '—', last.memLimit ? `/ ${fmtBytes(last.memLimit)}` : null),
    tile('Net ↓', fmtRate(rate('rx'))),
    tile('Net ↑', fmtRate(rate('tx'))),
    tile('Disk read', fmtRate(rate('dr'))),
    tile('Disk write', fmtRate(rate('dw'))),
  ));
  if (last.up != null) {
    el.appendChild(h('div', { class: 'faint small', style: 'margin-top:8px' },
      `uptime ${Math.floor(last.up / 60)}m ${Math.floor(last.up % 60)}s · state: ${state.sandboxes.find((s) => sbName(s) === state.drawer.name) ? sbStatus(state.sandboxes.find((s) => sbName(s) === state.drawer.name)) : 'unknown'}`));
  }
}

function num(v) { const n = Number(v); return isNaN(n) ? null : n; }

// per-second rates from cumulative counters
function rates(buf) {
  const out = { rxBps: [], txBps: [], drBps: [], dwBps: [] };
  for (let i = 0; i < buf.length; i++) {
    const cur = buf[i], prev = buf[i - 1];
    if (!prev || !cur || !prev.t || cur.t <= prev.t) { out.rxBps.push(null); out.txBps.push(null); out.drBps.push(null); out.dwBps.push(null); continue; }
    const dt = (cur.t - prev.t) / 1000;
    const rate = (a, b) => (a != null && b != null && a >= b) ? (a - b) / dt : null;
    out.rxBps.push(rate(cur.rx, prev.rx));
    out.txBps.push(rate(cur.tx, prev.tx));
    out.drBps.push(rate(cur.dr, prev.dr));
    out.dwBps.push(rate(cur.dw, prev.dw));
  }
  return out;
}

async function pollImages() {
  try {
    const d = await api('/api/images');
    state.images = Array.isArray(d.images) ? d.images : [];
  } catch { /* 503 handled globally */ }
}

async function pollSnapshots() {
  try {
    const d = await api('/api/snapshots');
    state.snapshots = Array.isArray(d.snapshots) ? d.snapshots : [];
    renderNavBadges();
    if (state.view === 'snapshots') renderSnapshots();
  } catch { /* ignore */ }
}

async function pollNetPolicies() {
  try {
    const d = await api('/api/net-policies');
    state.netPolicies = d.policies || {};
  } catch { /* ignore */ }
}

async function pollPolicies() {
  try {
    const d = await api('/api/policies');
    state.policies = d.policies || {};
    state.bindings = d.bindings || {};
  } catch { /* ignore */ }
}

async function pollAudit() {
  if (state.view !== 'logs' && state.view !== 'usage') return;
  try {
    const d = await api('/api/audit?limit=500');
    state.auditEntries = d.entries || [];
    if (state.view === 'logs') {
      renderAuditTable();
      renderLogsAlerts();
    } else {
      renderUsageBody();
    }
  } catch { /* ignore */ }
}

// ================================================================
//  Router / shell
// ================================================================

const VIEWS = [
  { id: 'dashboard', label: 'Dashboard', icon: 'dashboard' },
  { id: 'sandboxes', label: 'Sandboxes', icon: 'sandbox' },
  { id: 'images', label: 'Images', icon: 'image' },
  { id: 'snapshots', label: 'Snapshots', icon: 'snapshot' },
  { id: 'jobs', label: 'Jobs', icon: 'clock' },
];

// Governance area: policy definition, posture/credentials, and the audit trail.
const GOV_VIEWS = [
  { id: 'policies', label: 'Policies', icon: 'policy' },
  { id: 'security', label: 'Security', icon: 'security' },
  { id: 'logs', label: 'Logs & Alerts', icon: 'logs' },
];

// Insights area: usage analytics and telemetry export.
const INSIGHT_VIEWS = [
  { id: 'telemetry', label: 'Telemetry', icon: 'pulse' },
  { id: 'usage', label: 'Usage & egress', icon: 'chart' },
  { id: 'quotas', label: 'Quotas', icon: 'chart' },
  { id: 'reports', label: 'Reports', icon: 'chart' },
];

// Help section: onboarding, runbooks, FAQ — grouped under one nav label.
const HELP_VIEWS = [
  { id: 'getstarted', label: 'Get started', icon: 'rocket' },
  { id: 'guides', label: 'Guides', icon: 'book' },
  { id: 'agents', label: 'Agents & CLI', icon: 'book' },
  { id: 'faq', label: 'FAQ', icon: 'help' },
];

function renderNav() {
  const nav = $('#nav');
  nav.innerHTML = '';
  for (const v of VIEWS) {
    nav.appendChild(h('button', {
      class: 'nav-item' + (state.view === v.id ? ' active' : ''),
      onclick: () => setView(v.id),
    }, icon(v.icon), v.label, h('span', { class: 'nav-badge hidden', 'data-badge': v.id })));
  }
  nav.appendChild(h('div', { class: 'nav-section' }, 'Governance'));
  for (const v of GOV_VIEWS) {
    nav.appendChild(h('button', {
      class: 'nav-item' + (state.view === v.id ? ' active' : ''),
      onclick: () => setView(v.id),
    }, icon(v.icon), v.label));
  }
  nav.appendChild(h('div', { class: 'nav-section' }, 'Insights'));
  for (const v of INSIGHT_VIEWS) {
    nav.appendChild(h('button', {
      class: 'nav-item' + (state.view === v.id ? ' active' : ''),
      onclick: () => setView(v.id),
    }, icon(v.icon), v.label));
  }
  nav.appendChild(h('div', { class: 'nav-section' }, 'Help'));
  for (const v of HELP_VIEWS) {
    nav.appendChild(h('button', {
      class: 'nav-item nav-sub' + (state.view === v.id ? ' active' : ''),
      onclick: () => setView(v.id),
    }, icon(v.icon), v.label));
  }
  renderNavBadges();
}

function renderNavBadges() {
  const counts = {
    sandboxes: state.sandboxes.length,
    images: state.images.length,
    snapshots: state.snapshots.length,
  };
  for (const el of document.querySelectorAll('[data-badge]')) {
    const n = counts[el.dataset.badge];
    el.classList.toggle('hidden', !n);
    if (n) el.textContent = n;
  }
}

function setView(view) {
  state.view = view;
  stopViewTimers();
  renderNav();
  const main = $('#main');
  main.innerHTML = '';
  if (view === 'dashboard') renderDashboard(main);
  else if (view === 'sandboxes') renderSandboxes(main);
  else if (view === 'images') renderImages(main);
  else if (view === 'snapshots') renderSnapshots(main);
  else if (view === 'jobs') renderJobs(main);
  else if (view === 'policies') renderPolicies(main);
  else if (view === 'security') renderSecurity(main);
  else if (view === 'logs') renderLogs(main);
  else if (view === 'telemetry') renderTelemetry(main);
  else if (view === 'usage') renderUsage(main);
  else if (view === 'quotas') renderQuotas(main);
  else if (view === 'reports') renderReports(main);
  else if (view === 'getstarted') renderGetStarted(main);
  else if (view === 'guides') renderGuides(main);
  else if (view === 'agents') renderAgentDocs(main);
  else if (view === 'faq') renderFaq(main);
}

function viewHeader(title, sub, ...actions) {
  return h('div', { class: 'view-header' },
    h('h1', {}, title),
    sub ? h('span', { class: 'sub' }, sub) : null,
    h('span', { class: 'spacer' }),
    ...actions,
  );
}

let viewTimer = null;
function stopViewTimers() { if (viewTimer) { clearInterval(viewTimer); viewTimer = null; } }

// ================================================================
//  Dashboard
// ================================================================

function renderDashboard(main) {
  main.appendChild(viewHeader('Dashboard', 'overview of your microsandbox install',
    h('button', { class: 'btn', onclick: () => { pollSandboxes(); pollImages(); pollSnapshots(); loadDashExtras(true); } }, icon('refresh'), 'Refresh'),
    h('button', { class: 'btn primary', onclick: () => openCreateSlideOver() }, '+ New sandbox'),
  ));

  // host health strip — cached server-side, refreshed only via the Refresh button
  const hostStrip = h('div', { class: 'panel section', id: 'host-strip', style: 'padding:10px 14px' },
    h('span', { class: 'faint small' }, 'Checking host…'));
  main.appendChild(hostStrip);

  // stat cards
  const cards = h('div', { class: 'card-grid section dash-grid', id: 'dash-cards' });
  main.appendChild(cards);
  renderDashCards();

  // aggregate charts + recent activity
  const grid = h('div', { class: 'two-col section dash-two' });
  const chartPanel = h('div', { class: 'panel' },
    h('div', { class: 'panel-title' }, 'Aggregate resource usage', h('span', { class: 'spacer' }), h('span', { class: 'faint small', id: 'dash-running' })),
    h('div', { class: 'small muted', style: 'margin-bottom:4px' }, 'CPU — total % across running sandboxes'),
    h('canvas', { id: 'dash-cpu' }),
    h('div', { class: 'small muted', style: 'margin:10px 0 4px' }, 'Memory — total in use'),
    h('canvas', { id: 'dash-mem' }),
    h('div', { class: 'faint small', style: 'margin-top:8px' }, 'Sampled every 5s while sandboxes run · rolling 10-minute window'),
  );
  const activityPanel = h('div', { class: 'panel' },
    h('div', { class: 'panel-title' }, 'Recent activity', h('span', { class: 'spacer' }),
      h('button', { class: 'btn ghost sm', onclick: () => setView('logs') }, 'View all →')),
    h('div', { class: 'feed', id: 'activity-feed' }),
  );
  grid.appendChild(chartPanel);
  grid.appendChild(activityPanel);
  main.appendChild(grid);
  renderRecentActivity();

  // quick actions — jump links first, then pull/examples
  const qa = h('div', { class: 'panel section' },
    h('div', { class: 'panel-title' }, 'Quick actions'),
    h('div', { class: 'flex wrap', id: 'dash-jump', style: 'margin-bottom:14px' }),
    h('div', { class: 'form-row' },
      h('div', { class: 'field' },
        h('label', {}, 'Pull an image'),
        h('div', { class: 'flex' },
          h('input', { class: 'input mono', id: 'qa-pull', placeholder: 'e.g. alpine, python, ghcr.io/org/img:tag' }),
          h('button', { class: 'btn', onclick: quickPull }, 'Pull'),
        ),
        h('span', { class: 'form-hint' }, 'Private registries need credentials stored under Security → Registry credentials'),
      ),
      h('div', { class: 'field' },
        h('label', {}, 'Sandbox examples'),
        h('div', { class: 'flex wrap' },
          h('button', { class: 'btn sm', onclick: () => openCreateSlideOver({ image: 'ubuntu' }) }, 'ubuntu — general purpose'),
          h('button', { class: 'btn sm', onclick: () => openCreateSlideOver({ image: 'python' }) }, 'python — has python3'),
          h('button', { class: 'btn sm', onclick: () => openCreateSlideOver({ image: 'alpine' }) }, 'alpine — minimal'),
        ),
        h('span', { class: 'form-hint' }, 'Base ubuntu has no python3 — use the python image for Python work'),
      ),
    ),
    h('div', { id: 'qa-msg' }),
  );
  main.appendChild(qa);

  renderAggCharts();
  loadDashExtras(false);
  viewTimer = setInterval(renderDashCards, 5000);
}

// Host strip + audit-derived extras: fetched on mount (and by Refresh),
// never on the 5s stat poll — /api/host is cached server-side and the
// audit feed only needs to move when something happens.
async function loadDashExtras(force) {
  try {
    const d = await api('/api/host' + (force ? '?force=1' : ''));
    state.hostInfo = d;
    renderHostStrip();
  } catch (e) {
    const el = $('#host-strip');
    if (el) { el.innerHTML = ''; el.appendChild(h('span', { class: 'msg error' }, esc(e.message))); }
  }
  try {
    const d = await api('/api/audit?limit=200');
    state.auditEntries = d.entries || [];
    renderRecentActivity();
    renderDashCards();
  } catch { /* audit is a nice-to-have on the dashboard */ }
  try {
    state.versionInfo = await api('/api/version');
    renderHostStrip();
  } catch { /* version awareness is a nice-to-have */ }
}

function renderHostStrip() {
  const el = $('#host-strip');
  if (!el) return;
  const d = state.hostInfo;
  if (!d) return;
  el.innerHTML = '';
  const pill = (text, cls) => h('span', { class: 'pill ' + (cls || 'stopped') }, text);
  const chips = [h('span', { class: 'faint small', style: 'margin-right:4px' }, 'Host')];
  if (d.msb.installed) chips.push(pill(`msb ${d.msb.version}`, 'running'));
  else chips.push(pill('msb not installed', 'crashed'));
  const hyp = (d.doctor && d.doctor.checks || []).find((l) => /hypervisor/i.test(l));
  if (hyp) chips.push(pill(hyp.replace(/^[✓✗•]\s*/, '').replace(/\s{2,}/g, ' '), /✓/.test(hyp) ? 'running' : 'crashed'));
  if (d.doctor) chips.push(pill(d.doctor.ok === null ? 'doctor unavailable' : d.doctor.ok ? 'host ready' : 'doctor warnings', d.doctor.ok === true ? 'running' : d.doctor.ok === false ? 'warn' : 'stopped'));
  chips.push(pill(`${d.host.platform} ${d.host.release} · ${d.host.arch}`));
  chips.push(pill(`node ${d.host.node}`));
  const v = state.versionInfo;
  if (v && v.updateAvailable === true) {
    const label = `update available: ${v.current} → ${v.latest}`;
    const el2 = v.latestUrl
      ? h('a', { class: 'pill warn', style: 'text-decoration:none', href: esc(v.latestUrl), target: '_blank', rel: 'noopener', title: 'Open the release on GitHub' }, label)
      : pill(label, 'warn');
    el2.title = 'msb update available — open the release page';
    chips.push(el2);
  } else if (v && v.latest && !v.current) {
    chips.push(pill(`latest msb: ${v.latest}`));
  }
  el.appendChild(h('div', { class: 'flex wrap' }, chips));
  const warnLines = ((d.doctor && d.doctor.checks) || []).filter((l) => /^warn:/.test(l));
  if (warnLines.length) {
    const extra = v && v.note ? `  ·  ${v.note}` : '';
    el.appendChild(h('div', { class: 'faint small', style: 'margin-top:8px' }, warnLines.join('  ·  ') + extra));
  }
}

function renderDashCards() {
  const el = $('#dash-cards');
  if (!el) return;
  const sbs = state.sandboxes;
  const running = sbs.filter(isRunning).length;
  const stopped = sbs.filter(isStopped).length;
  const crashed = sbs.filter((sb) => /crash|error|fail/.test(String(sbStatus(sb) || '').toLowerCase())).length;
  const other = sbs.length - running - stopped - crashed;
  const last = state.aggBuf[state.aggBuf.length - 1];
  const imgBytes = state.images.reduce((a, im) => a + (Number(pick(im, 'size_bytes')) || 0), 0);
  // dedupe image sizes by digest for a truer footprint
  const seen = new Set(); let uniqueBytes = 0;
  for (const im of state.images) {
    const dig = pick(im, 'digest');
    if (dig && seen.has(dig)) continue;
    if (dig) seen.add(dig);
    uniqueBytes += Number(pick(im, 'size_bytes')) || 0;
  }
  const last24 = (state.auditEntries || []).filter((e) => Date.now() - new Date(e.ts).getTime() < 86400e3);
  const alerts24 = last24.filter((e) => !e.ok || /blocked/i.test(e.action || '')).length;
  el.innerHTML = '';
  el.appendChild(statCard('Sandboxes', sbs.length, `${running} running · ${stopped} stopped${crashed ? ` · ${crashed} crashed` : other ? ` · ${other} other` : ''}`, () => setView('sandboxes')));
  el.appendChild(statCard('Alerts (24h)', alerts24, 'failures & policy blocks', () => openLogs({ result: 'failed', window: '24h' })));
  el.appendChild(statCard('CPU (running)', last && last.cpu != null ? last.cpu.toFixed(0) + '%' : '—', 'total across sandboxes'));
  el.appendChild(statCard('Memory (running)', last && last.mem != null ? fmtBytes(last.mem) : '—', last && last.memLimit ? `of ${fmtBytes(last.memLimit)} allocated` : ''));
  el.appendChild(statCard('Images', state.images.length, `${fmtBytes(uniqueBytes)} on disk (deduped)`));
  el.appendChild(statCard('Snapshots', state.snapshots.length, `${state.snapshots.reduce((a, g) => a + (Number(pick(g, 'count')) || 0), 0)} checkpoints`));

  // jump-button row — conditional Clean up when crashed/stuck sandboxes exist
  const jump = $('#dash-jump');
  if (jump) {
    jump.innerHTML = '';
    jump.appendChild(h('button', { class: 'btn sm', onclick: () => setView('policies') }, icon('policy'), 'Policies'));
    jump.appendChild(h('button', { class: 'btn sm', onclick: () => setView('security') }, icon('security'), 'Security'));
    jump.appendChild(h('button', { class: 'btn sm', onclick: () => setView('logs') }, icon('logs'), 'Logs & alerts'));
    const dirty = sbs.filter(sbNeedsCleanup);
    if (dirty.length) {
      jump.appendChild(h('button', { class: 'btn sm danger', onclick: () => setView('sandboxes') }, icon('trash'), `Clean up crashed / stuck (${dirty.length})`));
    }
  }
}

function statCard(label, value, hint, onclick) {
  return h('div', { class: 'card' + (onclick ? ' clickable' : ''), onclick },
    h('div', { class: 'label' }, label),
    h('div', { class: 'value' }, String(value)),
    hint ? h('div', { class: 'hint' }, hint) : null,
  );
}

function renderAggCharts() {
  const cpuC = $('#dash-cpu'), memC = $('#dash-mem');
  if (!cpuC || !memC) return;
  const buf = state.aggBuf;
  drawChart(cpuC, {
    height: 120,
    series: [{ data: buf.map((s) => s.cpu), color: cssVar('--accent', '#6e8efb'), fill: true }],
    yFormat: (v) => v.toFixed(0) + '%',
  });
  drawChart(memC, {
    height: 120,
    series: [{ data: buf.map((s) => s.mem / 1048576), color: cssVar('--purple', '#bc8cff'), fill: true }],
    yFormat: (v) => v.toFixed(0) + 'MB',
  });
  const runEl = $('#dash-running');
  if (runEl) {
    const n = state.sandboxes.filter(isRunning).length;
    runEl.textContent = n ? `${n} running` : 'nothing running';
  }
}

// Recent activity — last 8 audit entries (newest first) with result pills.
// Replaces the old session-lifecycle feed: the audit log is the durable
// superset (survives reloads, covers every view's actions).
function renderRecentActivity() {
  const feed = $('#activity-feed');
  if (!feed) return;
  feed.innerHTML = '';
  const entries = (state.auditEntries || []).slice(0, 8);
  if (!entries.length) {
    feed.appendChild(h('div', { class: 'faint small', style: 'padding:12px 4px' }, 'No operations recorded yet. Creates, execs, pulls and policy changes will show up here.'));
    return;
  }
  for (const e of entries) {
    const sev = entrySeverity(e);
    feed.appendChild(h('div', { class: 'feed-item', title: esc(e.stderr || '') },
      h('span', { class: 'feed-time' }, timeAgo(e.ts)),
      h('span', { class: 'feed-body' },
        h('span', { class: 'pill small ' + (sev === 'ok' ? 'running' : sev === 'blocked' ? 'danger' : 'crashed'), style: 'margin-right:6px' },
          sev === 'blocked' ? 'blocked' : e.ok ? 'ok' : `exit ${e.exitCode ?? '?'}`),
        h('span', { class: 'mono' }, esc(e.action)),
      ),
    ));
  }
}

async function quickPull() {
  const input = $('#qa-pull');
  const ref = (input.value || '').trim();
  const msg = $('#qa-msg');
  if (!ref) return;
  msg.innerHTML = '';
  try {
    msg.appendChild(h('div', { class: 'msg info' }, `Pulling ${ref}… (large images can take a while)`));
    const d = await api('/api/pull', { method: 'POST', body: { ref } });
    msg.innerHTML = '';
    msg.appendChild(h('div', { class: 'msg ok' }, `Pulled ${ref}.`));
    appendPullOutput(msg, d);
    toast(`Pulled ${ref}`, 'ok');
    input.value = '';
    pollImages();
    pushEvent(`Image pulled: ${esc(ref)}`, 'info');
  } catch (e) {
    msg.innerHTML = '';
    msg.appendChild(h('div', { class: 'msg error' }, esc(e.message)));
    if (e.data) appendPullOutput(msg, e.data);
  }
}

// ================================================================
//  Sandboxes view
// ================================================================

function renderSandboxes(main) {
  main.appendChild(viewHeader('Sandboxes', 'microVM lifecycle management',
    h('button', { class: 'btn', onclick: () => pollSandboxes() }, icon('refresh'), 'Refresh'),
    h('button', { class: 'btn primary', onclick: () => openCreateSlideOver() }, '+ New sandbox'),
  ));
  const panel = h('div', { class: 'panel' }, h('div', { id: 'sb-table-wrap' }));
  main.appendChild(panel);
  renderSandboxTable();
}

// Sandboxes that crashed or got stuck in a transient (creating/starting)
// state — surfaced with a Clean up affordance instead of hiding in the list.
function sbNeedsCleanup(sb) {
  const s = String(sbStatus(sb) || '').toLowerCase();
  return /crash|error|fail/.test(s) || /creat|pend|pull|init/.test(s);
}

async function cleanupStaleSandboxes(list) {
  let ok = 0, failed = 0;
  for (const sb of list) {
    const name = sbName(sb);
    try {
      // Crashed/stuck sandboxes aren't running, so plain rm works; force
      // covers the rare case where the status is stale and it is actually up.
      await api(`/api/sandboxes/${encodeURIComponent(name)}/remove`, { method: 'POST', body: {} }).catch(async () => {
        await api(`/api/sandboxes/${encodeURIComponent(name)}/remove`, { method: 'POST', body: { force: true } });
      });
      ok++;
    } catch (e) {
      failed++;
      toast(`Could not remove ${name}: ${e.message}`, 'error', 8000);
    }
  }
  toast(failed ? `Cleaned up ${ok}, ${failed} failed` : `Removed ${ok} crashed/stuck sandbox${ok === 1 ? '' : 'es'}`, failed ? 'warn' : 'ok');
  pollSandboxes();
}

// Guided first-run state: zero sandboxes AND zero cached images is the
// fresh-install signal — offer a two-field create form instead of a bare
// empty table. Deliberately minimal: policies, limits and networking stay
// in the full slide-over, reachable from the header button.
function renderFirstRunPanel(wrap) {
  let image = 'ubuntu';
  const nameInput = h('input', { class: 'input mono', placeholder: 'auto-generated if blank' });
  const imgField = h('input', { class: 'input mono', value: image });
  imgField.addEventListener('input', () => { image = imgField.value.trim(); renderChips(); });
  const msg = h('div');
  const createBtn = h('button', { class: 'btn primary' }, 'Create sandbox');
  const chipsWrap = h('div', { class: 'flex wrap' });
  const suggestions = [
    { image: 'ubuntu', label: 'ubuntu — general purpose' },
    { image: 'python', label: 'python — has python3' },
    { image: 'alpine', label: 'alpine — minimal' },
  ];
  const renderChips = () => {
    chipsWrap.innerHTML = '';
    for (const s of suggestions) {
      chipsWrap.appendChild(h('button', {
        class: 'btn sm' + (imgField.value.trim() === s.image ? ' primary' : ''),
        onclick: () => { image = s.image; imgField.value = s.image; renderChips(); },
      }, s.label));
    }
  };
  renderChips();
  createBtn.addEventListener('click', async () => {
    if (!image) { msg.innerHTML = ''; msg.appendChild(h('div', { class: 'msg error' }, 'Pick an image first.')); return; }
    createBtn.disabled = true;
    msg.innerHTML = '';
    msg.appendChild(h('div', { class: 'msg info' }, `Creating “${nameInput.value.trim() || '(auto)'}” from ${image} — the first run pulls the image and can take a minute or two.`));
    try {
      await api('/api/sandboxes', { method: 'POST', body: { name: nameInput.value.trim() || undefined, image } });
      toast('Sandbox created', 'ok');
      pollSandboxes();
    } catch (e) {
      msg.innerHTML = '';
      msg.appendChild(h('div', { class: 'msg error' }, esc(e.message)));
      createBtn.disabled = false;
    }
  });
  wrap.appendChild(h('div', { class: 'panel' },
    h('div', { class: 'panel-title' }, 'Create your first sandbox'),
    h('div', { class: 'small muted', style: 'margin-bottom:12px' },
      'A sandbox is a hardware-virtualized microVM that boots in seconds. This host has no cached images yet, so the first create will pull one from a registry.'),
    h('div', { class: 'form-row' },
      h('div', { class: 'field' }, h('label', {}, 'Name'), nameInput),
      h('div', { class: 'field' }, h('label', {}, 'Image'), imgField, h('span', { class: 'form-hint' }, 'Cached images appear here automatically once pulled')),
    ),
    chipsWrap,
    h('div', { style: 'margin-top:12px' }, createBtn),
    msg,
    h('div', { class: 'faint small', style: 'margin-top:12px' },
      'Need policies, egress rules or limits? Use “+ New sandbox” above for the full form, or the Get started walkthrough.'),
    h('div', { style: 'margin-top:8px' },
      h('button', { class: 'btn ghost sm', onclick: () => setView('getstarted') }, 'Open the Get started walkthrough →')),
  ));
}

function renderSandboxTable() {
  const wrap = $('#sb-table-wrap');
  if (!wrap) return;
  wrap.innerHTML = '';
  if (!state.sandboxes.length) {
    // First-run onboarding: nothing created and nothing cached is the
    // strongest "this is a fresh install" signal — offer a guided path
    // instead of a bare empty table.
    if (!state.images.length && state.cli.installed) {
      renderFirstRunPanel(wrap);
    } else {
      wrap.appendChild(h('div', { class: 'empty' },
        h('div', { class: 'big' }, '◻'),
        state.cli.installed
          ? 'No sandboxes yet. Create one to get started — it boots a hardware-virtualized microVM on this host.'
          : 'msb has not been detected on this host yet — install microsandbox (see Help → Get started) and refresh.',
      ));
    }
    return;
  }
  const stale = state.sandboxes.filter(sbNeedsCleanup);
  if (stale.length) {
    const cleanupBtn = h('button', {
      class: 'btn sm danger',
      onclick: (e) => {
        const btn = e.target.closest('button');
        confirmAction(btn, `Remove ${stale.length} and free the host?`, () => cleanupStaleSandboxes(stale));
      },
    }, icon('trash'), ' Clean up');
    wrap.appendChild(h('div', { class: 'alert warn' },
      h('div', { class: 'alert-head' },
        `${stale.length} sandbox${stale.length === 1 ? '' : 'es'} need${stale.length === 1 ? 's' : ''} attention: ${stale.map((sb) => `${sbName(sb)} (${sbStatus(sb)})`).map(esc).join(', ')}`),
      h('div', { class: 'alert-detail' }, 'Crashed or stuck sandboxes hold host resources without doing anything. Clean up removes them — recreate from an image or snapshot whenever you need one.'),
      h('div', { style: 'margin-top:8px' }, cleanupBtn),
    ));
  }
  const table = h('table', { class: 'table' });
  table.appendChild(h('thead', {}, h('tr', {},
    h('th', {}, 'Name'), h('th', {}, 'Image'), h('th', {}, 'Status'), h('th', {}, 'Created'), h('th', { style: 'text-align:right' }, 'Actions'),
  )));
  const tbody = h('tbody');
  for (const sb of state.sandboxes) {
    const name = sbName(sb);
    const running = isRunning(sb);
    tbody.appendChild(h('tr', {},
      h('td', {}, h('a', { href: '#', onclick: (e) => { e.preventDefault(); openDrawer(name, 'overview'); } }, esc(name))),
      h('td', { class: 'mono' }, esc(sbImage(sb) || '—')),
      h('td', {}, statusPill(sbStatus(sb))),
      h('td', { class: 'muted small nowrap' }, timeAgo(pick(sb, 'created_at'))),
      h('td', {}, h('div', { class: 'row-actions' },
        running
          ? h('button', { class: 'btn sm', onclick: (e) => sandboxAction(e.target.closest('button'), sb, 'stop') }, icon('stop'), 'Stop')
          : h('button', { class: 'btn sm', onclick: (e) => sandboxAction(e.target.closest('button'), sb, 'start') }, icon('play'), 'Start'),
        running ? h('button', { class: 'btn sm', onclick: () => openForkSlideOver(name) }, icon('fork'), 'Fork') : null,
        h('button', {
          class: 'btn sm danger',
          onclick: (e) => {
            const btn = e.target.closest('button');
            if (running) {
              confirmAction(btn, 'Stop + remove?', () => sandboxAction(btn, sb, 'remove', true));
            } else {
              confirmAction(btn, 'Remove?', () => sandboxAction(btn, sb, 'remove', false));
            }
          },
        }, icon('trash')),
      )),
    ));
  }
  table.appendChild(tbody);
  wrap.appendChild(table);
}

async function sandboxAction(btn, sb, action, force = false) {
  const name = sbName(sb);
  setBusy(btn, true, action === 'start' ? 'Starting…' : action === 'stop' ? 'Stopping…' : 'Removing…');
  try {
    await api(`/api/sandboxes/${encodeURIComponent(name)}/${action}`, { method: 'POST', body: force ? { force: true } : {} });
    toast(`${name} ${action === 'remove' ? 'removed' : action + 'ped'}`, 'ok');
    pushEvent(`UI: ${action} ${esc(name)}${force && action === 'remove' ? ' (stop + remove)' : ''}`, 'info');
  } catch (e) {
    toast(`${action} ${name} failed: ${e.message}`, 'error', 8000);
  } finally {
    setBusy(btn, false);
    pollSandboxes();
  }
}

// ------------------------------------------------------- create slideover

function openCreateSlideOver(prefill = {}) {
  const sov = $('#slideover');
  sov.classList.remove('hidden');
  sov.innerHTML = '';
  let policyMode = 'open';

  const domainsArea = h('textarea', { class: 'input mono', rows: 4, placeholder: 'api.github.com\n*.python.org', disabled: true });
  const chipsWrap = h('div', { class: 'radio-row' });
  const renderChips = () => {
    chipsWrap.innerHTML = '';
    for (const mode of ['open', 'allowlist', 'deny']) {
      chipsWrap.appendChild(h('button', {
        class: 'radio-chip' + (policyMode === mode ? ' on' : ''),
        onclick: () => { policyMode = mode; renderChips(); domainsArea.disabled = policyMode !== 'allowlist'; },
      }, mode === 'open' ? 'Open (default)' : mode === 'allowlist' ? 'URL allow-list' : 'No network'));
    }
  };
  renderChips();

  const nameInput = h('input', { class: 'input mono', placeholder: 'auto-generated if blank', value: prefill.name || '' });
  const imgInput = h('input', { class: 'input mono', list: 'img-datalist', placeholder: 'ubuntu', value: prefill.image || '' });
  const dl = h('datalist', { id: 'img-datalist' });
  for (const im of state.images) {
    const ref = pick(im, 'reference');
    if (ref && !ref.includes('@')) dl.appendChild(h('option', { value: ref }));
  }
  const secSelect = h('select', { class: 'input' },
    h('option', { value: 'default' }, 'default'),
    h('option', { value: 'restricted' }, 'restricted'),
  );
  const cpusInput = h('input', { class: 'input', type: 'number', min: 1, placeholder: '1' });
  const memInput = h('input', { class: 'input', placeholder: 'e.g. 512M, 1G' });
  const msg = h('div');

  const polSelect = h('select', { class: 'input' }, h('option', { value: '' }, 'No policy — use ad-hoc settings below'));
  for (const p of Object.values(state.policies).sort((a, b) => a.id.localeCompare(b.id))) {
    polSelect.appendChild(h('option', { value: p.id }, `${p.id}${p.label ? ' — ' + p.label : ''}`));
  }
  const polHintEl = h('span', { class: 'form-hint', style: 'margin-top:6px' }, 'A policy bundles egress rules, tool rules and limits. Egress/limits are fixed at create time; tool rules apply immediately via this UI\u2019s exec gateway. An explicit name is required so the binding can be recorded.');
  const netField = h('div', { class: 'field' }, h('label', {}, 'Network'), chipsWrap,
    h('span', { class: 'form-hint', style: 'margin-top:6px' }, policyHint(policyMode)));
  const domainsField = h('div', { class: 'field' }, h('label', {}, 'Allowed domains (one per line; *.suffix supported)'), domainsArea);
  const limitsRow = h('div', { class: 'form-row' },
    h('div', { class: 'field' }, h('label', {}, 'vCPUs'), cpusInput),
    h('div', { class: 'field' }, h('label', {}, 'Memory'), memInput),
    h('div', { class: 'field' }, h('label', {}, 'Security profile'), secSelect),
  );
  const applyPolicySelection = () => {
    const on = !!polSelect.value;
    for (const el of [netField, domainsField]) el.style.opacity = on ? '.4' : '';
    cpusInput.disabled = on;
    memInput.disabled = on;
  };
  polSelect.addEventListener('change', applyPolicySelection);

  // ----- saved templates: re-apply a create configuration -----
  let templates = {};
  const tplSelect = h('select', { class: 'input' }, h('option', { value: '' }, '— start blank —'));
  const renderTemplates = () => {
    tplSelect.innerHTML = '';
    tplSelect.appendChild(h('option', { value: '' }, '— start blank —'));
    for (const t of Object.values(templates).sort((a, b) => a.id.localeCompare(b.id))) {
      tplSelect.appendChild(h('option', { value: t.id }, `${t.id} — ${t.image}`));
    }
  };
  api('/api/sandbox-templates').then((d) => { templates = d.templates || {}; renderTemplates(); }).catch(() => {});
  const applyTemplate = (id) => {
    const t = templates[id];
    if (!t) return;
    if (t.image) imgInput.value = t.image;
    if (t.cpus) cpusInput.value = t.cpus;
    if (t.memory) memInput.value = t.memory;
    if (t.security) secSelect.value = t.security;
    if (t.policyId && [...polSelect.options].some((o) => o.value === t.policyId)) {
      polSelect.value = t.policyId;
    } else if (t.netPolicy) {
      policyMode = t.netPolicy;
      renderChips();
      domainsArea.disabled = policyMode !== 'allowlist';
      domainsArea.value = (t.domains || []).join('\n');
    }
    applyPolicySelection();
  };
  tplSelect.addEventListener('change', () => { if (tplSelect.value) applyTemplate(tplSelect.value); });
  const tplNameInput = h('input', { class: 'input mono', placeholder: 'template name (e.g. python-workbench)' });
  const saveTplBtn = h('button', { class: 'btn ghost' }, 'Save as template');
  const delTplBtn = h('button', { class: 'btn ghost sm' }, 'Delete');
  saveTplBtn.addEventListener('click', async () => {
    const name = tplNameInput.value.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(name)) return toast('Template name: lowercase letters, digits, . _ - ', 'error');
    if (!imgInput.value.trim()) return toast('Pick an image before saving a template', 'error');
    const t = { id: name, image: imgInput.value.trim() };
    if (cpusInput.value) t.cpus = Number(cpusInput.value);
    if (memInput.value.trim()) t.memory = memInput.value.trim();
    if (secSelect.value !== 'default') t.security = secSelect.value;
    if (polSelect.value) t.policyId = polSelect.value;
    else if (policyMode !== 'open') {
      t.netPolicy = policyMode;
      t.domains = domainsArea.value.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
    }
    try {
      await api('/api/sandbox-templates', { method: 'POST', body: t });
      templates = (await api('/api/sandbox-templates')).templates || {};
      tplSelect.value = name;
      renderTemplates();
      tplNameInput.value = '';
      toast(`Template “${name}” saved`, 'ok');
      pushEvent(`UI: saved sandbox template ${esc(name)}`, 'info');
    } catch (e) { toast(e.message, 'error'); }
  });
  delTplBtn.addEventListener('click', () => confirmAction(delTplBtn, 'Delete template?', async () => {
    const id = tplSelect.value;
    if (!id) return toast('Select a template first', 'error');
    try {
      await api(`/api/sandbox-templates/${encodeURIComponent(id)}`, { method: 'DELETE' });
      templates = (await api('/api/sandbox-templates')).templates || {};
      tplSelect.value = '';
      renderTemplates();
      toast(`Template “${id}” deleted`, 'ok');
    } catch (e) { toast(e.message, 'error'); }
  }));
  const templatesRow = h('div', { class: 'field' },
    h('label', {}, 'Templates'),
    h('div', { class: 'form-row', style: 'align-items:flex-end' },
      h('div', { class: 'field', style: 'flex:2' }, tplSelect),
      h('div', { class: 'field', style: 'flex:2' }, tplNameInput),
      h('div', { class: 'field', style: 'flex:0' }, saveTplBtn),
      h('div', { class: 'field', style: 'flex:0' }, delTplBtn),
    ),
    h('span', { class: 'form-hint' }, 'Saving stores the current form (image, limits, security, network/policy) under a name. Applying fills the form — edit before creating.'),
  );

  const existing = prefill.name && state.netPolicies[prefill.name];
  const submit = async (btn) => {
    setBusy(btn, true, 'Creating…');
    msg.innerHTML = '';
    try {
      const body = { image: imgInput.value.trim() };
      if (nameInput.value.trim()) body.name = nameInput.value.trim();
      if (polSelect.value) {
        if (!body.name) throw new Error('An explicit name is required when applying a policy (the binding is recorded per sandbox name)');
        body.policyId = polSelect.value;
      } else if (policyMode !== 'open') {
        body.netPolicy = policyMode;
        body.domains = domainsArea.value.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
        if (policyMode === 'allowlist' && !body.domains.length) throw new Error('Allow-list mode needs at least one domain');
      }
      if (secSelect.value !== 'default') body.security = secSelect.value;
      if (cpusInput.value) body.cpus = Number(cpusInput.value);
      if (memInput.value.trim()) body.memory = memInput.value.trim();
      const d = await api('/api/sandboxes', { method: 'POST', body });
      sov.classList.add('hidden');
      toast(`Sandbox created${d.appliedPolicy && d.appliedPolicy !== 'open' ? ` (policy: ${d.appliedPolicy})` : ''}`, 'ok');
      pushEvent(`UI: created sandbox ${esc(body.name || '(auto)')}`, 'info');
      pollSandboxes();
    } catch (e) {
      msg.appendChild(h('div', { class: 'msg error' }, esc(e.message)));
    } finally {
      setBusy(btn, false);
    }
  };

  sov.appendChild(h('h2', {}, 'New sandbox'));
  if (existing) {
    sov.appendChild(h('div', { class: 'msg info' }, `A stored network policy (${existing.mode}) exists for this name — leave policy on Open to reuse it, or pick another.`));
    if (existing.mode !== 'open' && !prefill.image) { /* no-op */ }
  }
  sov.appendChild(h('div', { class: 'field' }, h('label', {}, 'Name'), nameInput));
  sov.appendChild(h('div', { class: 'field' }, h('label', {}, 'Image'), imgInput, dl));
  sov.appendChild(templatesRow);
  sov.appendChild(h('div', { class: 'field' }, h('label', {}, 'Policy'), polSelect, polHintEl));
  sov.appendChild(netField);
  sov.appendChild(domainsField);
  sov.appendChild(limitsRow);
  sov.appendChild(msg);
  sov.appendChild(h('div', { class: 'slideover-actions' },
    h('button', { class: 'btn primary', onclick: (e) => submit(e.target) }, 'Create & boot'),
    h('button', { class: 'btn ghost', onclick: () => sov.classList.add('hidden') }, 'Cancel'),
  ));
  imgInput.focus();
}

function policyHint(mode) {
  if (mode === 'open') return 'Default microsandbox networking: unrestricted egress (subject to CLI defaults).';
  if (mode === 'deny') return 'All network disabled (--no-net). The sandbox cannot reach DNS, the internet, or the host network.';
  return 'Default-deny egress; only DNS and the listed domains are reachable. Enforced natively by the microVM network stack (TLS-SNI + DNS classification).';
}

function openForkSlideOver(name) {
  const sov = $('#slideover');
  sov.classList.remove('hidden');
  sov.innerHTML = '';
  const nameInput = h('input', { class: 'input mono', placeholder: 'child sandbox name' });
  const inheritChk = h('input', { type: 'checkbox' });
  const msg = h('div');
  sov.appendChild(h('h2', {}, `Fork ${esc(name)}`));
  sov.appendChild(h('div', { class: 'msg info small' }, 'Fork creates a copy-on-write child of the running sandbox. It is not a durable snapshot — it lives as long as the parent session context allows. For durable state use Snapshots.'));
  sov.appendChild(h('div', { class: 'field' }, h('label', {}, 'New sandbox name'), nameInput));
  sov.appendChild(h('label', { class: 'small', style: 'display:flex;gap:8px;align-items:flex-start;margin:8px 0' },
    inheritChk,
    h('span', { class: 'muted' }, 'Inherit host-backed resources (', h('span', { class: 'mono' }, '--dangerously-inherit-resources'), '). Required when the source has a URL allow-list / network policy; the child will share the host gateway resource.'),
  ));
  sov.appendChild(msg);
  sov.appendChild(h('div', { class: 'slideover-actions' },
    h('button', {
      class: 'btn primary',
      onclick: async (e) => {
        const btn = e.target;
        setBusy(btn, true, 'Forking…');
        try {
          const fbody = { name: nameInput.value.trim() };
          if (inheritChk.checked) fbody.inheritResources = true;
          await api(`/api/sandboxes/${encodeURIComponent(name)}/fork`, { method: 'POST', body: fbody });
          toast(`Forked ${name}`, 'ok');
          pushEvent(`UI: forked ${esc(name)}`, 'info');
          sov.classList.add('hidden');
          pollSandboxes();
        } catch (err) {
          msg.appendChild(h('div', { class: 'msg error' }, esc(err.message)));
        } finally { setBusy(btn, false); }
      },
    }, 'Fork'),
    h('button', { class: 'btn ghost', onclick: () => sov.classList.add('hidden') }, 'Cancel'),
  ));
}

// ================================================================
//  Policies view (enterprise policy objects)
// ================================================================

function enforcePill(kind) {
  if (kind === 'native') return h('span', { class: 'pill running', title: 'Enforced natively by the microVM stack at sandbox creation' }, 'native');
  return h('span', { class: 'pill warn', title: 'Enforced by this UI only — running msb directly in a terminal bypasses it' }, 'UI-enforced');
}

function egressSummary(p) {
  const eg = p.egress || { mode: 'open' };
  if (eg.mode === 'deny') return 'network off';
  if (eg.mode === 'allowlist') return `allow-list (${(eg.domains || []).length})`;
  return 'open';
}

function renderPolicies(main) {
  main.appendChild(viewHeader('Policies', 'reusable rule sets applied at sandbox creation',
    h('button', { class: 'btn', onclick: () => { setView('policies'); } }, icon('refresh'), 'Refresh'),
    h('button', { class: 'btn primary', onclick: () => openPolicySlideOver() }, 'New policy'),
  ));

  main.appendChild(h('div', { class: 'msg info small', style: 'margin-bottom:12px' },
    'Egress rules and resource limits map to real CLI flags and are enforced natively by the microVM at ',
    h('strong', {}, 'create time'),
    '. msb has no native command allow-list, so tool rules are enforced at this UI\u2019s exec gateway only — running ',
    h('span', { class: 'mono' }, 'msb exec'),
    ' in a terminal bypasses them. Network and limits cannot change on a live sandbox: edits to a bound policy show ',
    h('em', {}, 'requires recreate'),
    ' on the sandbox instead of being silently ignored.',
  ));

  main.appendChild(h('div', { id: 'policy-list' }));

  // bindings
  const bindPanel = h('div', { class: 'panel', style: 'margin-top:12px' },
    h('div', { class: 'panel-title' }, 'Sandbox bindings'),
    h('div', { id: 'policy-bindings' }),
  );
  main.appendChild(bindPanel);

  // per-sandbox quick allow-lists (name-keyed intent, no policy object needed)
  main.appendChild(h('div', { class: 'panel', style: 'margin-top:12px' },
    h('div', { class: 'panel-title' }, 'Per-sandbox quick allow-lists'),
    h('div', { class: 'small muted', style: 'margin-bottom:10px' }, 'Quick name-keyed egress intent — an alternative to binding a policy object when you just need one sandbox restricted. Like policies, these are applied at sandbox creation (the CLI fixes network config then); editing here updates the stored intent — recreate the sandbox to apply it. The Security section of the sandbox overview tab shows its effective policy.'),
    h('div', { id: 'np-list' }),
    h('div', { class: 'form-row', style: 'margin-top:10px' },
      h('div', { class: 'field' }, h('label', {}, 'Sandbox name'), h('input', { class: 'input mono', id: 'np-name', placeholder: 'sandbox name', list: 'np-names' })),
      h('datalist', { id: 'np-names' }, ...(state.sandboxes || []).map((sb) => h('option', { value: sbName(sb) }))),
      h('div', { class: 'field' }, h('label', {}, 'Mode'), h('select', { class: 'input', id: 'np-mode' },
        h('option', { value: 'open' }, 'open'), h('option', { value: 'allowlist' }, 'allowlist'), h('option', { value: 'deny' }, 'deny'))),
    ),
    h('div', { class: 'field', style: 'margin-top:8px' }, h('label', {}, 'Allowed domains (one per line)'),
      h('textarea', { class: 'input mono', id: 'np-domains', rows: 3, placeholder: 'api.github.com\n*.python.org' })),
    h('div', { class: 'flex', style: 'margin-top:8px' },
      h('button', { class: 'btn primary sm', onclick: saveNetPolicy }, 'Save policy'),
      h('button', { class: 'btn sm', onclick: clearNetPolicy }, 'Clear'),
    ),
    h('div', { id: 'np-msg' }),
  ));
  renderPolicyList();
  pollNetPolicies().then(renderNetPolicyList);
}

function renderPolicyList() {
  const wrap = $('#policy-list');
  if (!wrap) return;
  wrap.innerHTML = '';
  const policies = Object.values(state.policies);
  if (!policies.length) {
    wrap.appendChild(h('div', { class: 'panel' }, h('div', { class: 'empty-state' },
      h('div', {}, 'No policies yet.'),
      h('div', { class: 'muted small' }, 'Create a policy to bundle egress rules, tool rules and resource limits, then apply it when creating a sandbox.'),
    )));
  }
  for (const p of policies) {
    const boundNames = Object.entries(state.bindings).filter(([, b]) => b.policyId === p.id).map(([n]) => n);
    wrap.appendChild(h('div', { class: 'panel', style: 'margin-bottom:10px' },
      h('div', { class: 'flex wrap', style: 'align-items:center;gap:10px;margin-bottom:8px' },
        h('span', { class: 'mono', style: 'font-weight:600;font-size:14px' }, esc(p.id)),
        p.label ? h('span', { class: 'muted small' }, esc(p.label)) : null,
        h('span', { class: 'spacer' }),
        h('button', { class: 'btn sm', onclick: () => openPolicySlideOver(p) }, 'Edit'),
        h('button', {
          class: 'btn sm danger',
          onclick: (e) => {
            const btn = e.target.closest('button');
            confirmAction(btn, boundNames.length ? `Remove policy (unbind ${boundNames.length} sandbox(es))?` : 'Remove policy?', async () => {
              try {
                await api(`/api/policies/${encodeURIComponent(p.id)}`, { method: 'DELETE' });
                toast(`Policy ${p.id} removed`, 'ok');
                await pollPolicies();
                renderPolicyList(); renderPolicyBindings();
              } catch (err) { toast(err.message, 'error', 8000); }
            });
          },
        }, icon('trash')),
      ),
      h('div', { class: 'grid-3 small' },
        h('div', {}, h('span', { class: 'faint' }, 'Egress '), enforcePill('native'), h('div', { class: 'mono', style: 'margin-top:4px' }, esc(egressSummary(p)))),
        h('div', {}, h('span', { class: 'faint' }, 'Tools '), p.tools && p.tools.mode !== 'off' ? enforcePill('ui') : h('span', { class: 'faint' }, 'off'),
          h('div', { class: 'mono', style: 'margin-top:4px' }, p.tools && p.tools.mode !== 'off' ? esc(`${p.tools.mode}: ${(p.tools.commands || []).join(', ')}`) : 'no command rules')),
        h('div', {}, h('span', { class: 'faint' }, 'Limits '), enforcePill('native'),
          h('div', { class: 'mono', style: 'margin-top:4px' }, p.limits && (p.limits.cpus || p.limits.memory) ? esc(`${p.limits.cpus || '?'} vCPU / ${p.limits.memory || '?'}`) : 'unconstrained')),
      ),
      boundNames.length
        ? h('div', { class: 'small muted', style: 'margin-top:8px' }, 'Applied to: ', boundNames.map((n) => h('span', { class: 'mono' }, n)).reduce((a, el, i) => (i ? [a, ', ', el] : [el]), null))
        : null,
    ));
  }
  renderPolicyBindings();
}

function renderPolicyBindings() {
  const wrap = $('#policy-bindings');
  if (!wrap) return;
  wrap.innerHTML = '';
  const entries = Object.entries(state.bindings);
  if (!entries.length) {
    wrap.appendChild(h('div', { class: 'faint small' }, 'No sandboxes are bound to a policy yet. Pick a policy in the New sandbox form.'));
    return;
  }
  const table = h('table', { class: 'table' },
    h('thead', {}, h('tr', {}, h('th', {}, 'Sandbox'), h('th', {}, 'Policy'), h('th', {}, 'Bound'), h('th', {}, ''))),
    h('tbody'),
  );
  const tbody = table.querySelector('tbody');
  for (const [name, b] of entries) {
    const pol = state.policies[b.policyId];
    tbody.appendChild(h('tr', {},
      h('td', {}, h('a', { href: '#', onclick: (e) => { e.preventDefault(); openDrawer(name, 'overview'); } }, esc(name))),
      h('td', {}, pol ? h('span', { class: 'mono' }, esc(b.policyId)) : h('span', { class: 'pill warn' }, `${b.policyId} (missing)`)),
      h('td', { class: 'muted small' }, timeAgo(b.boundAt)),
      h('td', {}, h('button', { class: 'btn sm', onclick: () => openDrawer(name, 'overview') }, 'Details')),
    ));
  }
  wrap.appendChild(table);
}

function openPolicySlideOver(existing = null) {
  const sov = $('#slideover');
  sov.classList.remove('hidden');
  sov.innerHTML = '';
  const isEdit = !!existing;
  const p = existing || { id: '', label: '', egress: { mode: 'open', domains: [] }, tools: { mode: 'off', commands: [] }, limits: { cpus: null, memory: null } };
  let egMode = p.egress.mode || 'open';
  let toolMode = p.tools.mode || 'off';

  const idInput = h('input', { class: 'input mono', placeholder: 'strict-prod', value: p.id, disabled: isEdit });
  const labelInput = h('input', { class: 'input', placeholder: 'what is this policy for?', value: p.label || '' });
  const domArea = h('textarea', { class: 'input mono', rows: 3, placeholder: 'api.github.com\n*.python.org', disabled: egMode !== 'allowlist' }, (p.egress.domains || []).join('\n'));
  const cmdArea = h('textarea', { class: 'input mono', rows: 3, placeholder: 'python\npip\nsh', disabled: toolMode === 'off' }, (p.tools.commands || []).join('\n'));
  const cpusInput = h('input', { class: 'input', type: 'number', min: 1, max: 64, placeholder: '1', value: p.limits.cpus != null ? String(p.limits.cpus) : '' });
  const memInput = h('input', { class: 'input', placeholder: '512M / 1G', value: p.limits.memory || '' });
  const msg = h('div');

  const egChips = h('div', { class: 'radio-row' });
  const renderEgChips = () => {
    egChips.innerHTML = '';
    for (const mode of ['open', 'allowlist', 'deny']) {
      egChips.appendChild(h('button', {
        class: 'radio-chip' + (egMode === mode ? ' on' : ''),
        onclick: () => { egMode = mode; renderEgChips(); domArea.disabled = mode !== 'allowlist'; },
      }, mode));
    }
  };
  const toolChips = h('div', { class: 'radio-row' });
  const renderToolChips = () => {
    toolChips.innerHTML = '';
    for (const mode of ['off', 'allow', 'deny']) {
      toolChips.appendChild(h('button', {
        class: 'radio-chip' + (toolMode === mode ? ' on' : ''),
        onclick: () => { toolMode = mode; renderToolChips(); cmdArea.disabled = mode === 'off'; },
      }, mode === 'off' ? 'off' : mode === 'allow' ? 'allow-list' : 'deny-list'));
    }
  };
  renderEgChips();
  renderToolChips();

  const submit = async (btn) => {
    setBusy(btn, true, isEdit ? 'Saving…' : 'Creating…');
    msg.innerHTML = '';
    try {
      const body = {
        label: labelInput.value.trim(),
        egress: { mode: egMode, domains: domArea.value.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean) },
        tools: { mode: toolMode, commands: cmdArea.value.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean) },
        limits: {
          cpus: cpusInput.value ? Number(cpusInput.value) : null,
          memory: memInput.value.trim() || null,
        },
      };
      if (isEdit) {
        await api(`/api/policies/${encodeURIComponent(p.id)}`, { method: 'PUT', body });
      } else {
        body.id = idInput.value.trim().toLowerCase();
        if (!/^[a-z0-9][a-z0-9._-]{0,62}$/.test(body.id)) throw new Error('Policy id must be lowercase letters, digits, dots, dashes, underscores');
        await api('/api/policies', { method: 'POST', body });
      }
      toast(`Policy ${isEdit ? p.id : body.id} saved`, 'ok');
      pushEvent(`UI: ${isEdit ? 'updated' : 'created'} policy ${esc(isEdit ? p.id : body.id)}`, 'info');
      sov.classList.add('hidden');
      await pollPolicies();
      if (state.view === 'policies') setView('policies');
    } catch (e) {
      msg.appendChild(h('div', { class: 'msg error' }, esc(e.message)));
    } finally { setBusy(btn, false); }
  };

  sov.appendChild(h('h2', {}, isEdit ? `Edit policy: ${esc(p.id)}` : 'New policy'));
  sov.appendChild(h('div', { class: 'form-row' },
    h('div', { class: 'field' }, h('label', {}, 'Policy id'), idInput),
    h('div', { class: 'field' }, h('label', {}, 'Label'), labelInput),
  ));
  sov.appendChild(h('div', { class: 'field' }, h('label', {}, `Egress ${h('span', { class: 'pill running small' }, 'native')}`), egChips, domArea));
  sov.appendChild(h('div', { class: 'field' }, h('label', {}, `Tool rules ${h('span', { class: 'pill warn small' }, 'UI-enforced')}`), toolChips,
    h('span', { class: 'form-hint' }, 'Command basenames only. Checked at this UI\u2019s exec gateway; direct msb use bypasses it.'), cmdArea));
  sov.appendChild(h('div', { class: 'form-row' },
    h('div', { class: 'field' }, h('label', {}, 'vCPUs limit'), cpusInput),
    h('div', { class: 'field' }, h('label', {}, 'Memory limit'), memInput),
  ));
  sov.appendChild(msg);
  sov.appendChild(h('div', { class: 'slideover-actions' },
    h('button', { class: 'btn primary', onclick: (e) => submit(e.target) }, isEdit ? 'Save changes' : 'Create policy'),
    h('button', { class: 'btn ghost', onclick: () => sov.classList.add('hidden') }, 'Cancel'),
  ));
  idInput.focus();
}

// ================================================================
//  Images view
// ================================================================

function renderImages(main) {
  main.appendChild(viewHeader('Images', 'cached OCI images on this host',
    h('button', { class: 'btn', onclick: () => pollImages().then(() => setView('images')) }, icon('refresh'), 'Refresh'),
  ));
  const pullPanel = h('div', { class: 'panel section' },
    h('div', { class: 'panel-title' }, 'Pull an image'),
    h('div', { class: 'form-row' },
      h('div', { class: 'field' },
        h('input', { class: 'input mono', id: 'img-pull-ref', placeholder: 'ubuntu · python · alpine · ghcr.io/org/image:tag' }),
        h('span', { class: 'form-hint' }, 'Missing images can surface as "Not authorized" — that is Docker Hub returning 401 for a missing library image, not a credentials problem.'),
      ),
      h('button', { class: 'btn primary', onclick: pullImage }, 'Pull'),
    ),
    h('div', { id: 'img-pull-msg' }),
    h('div', { class: 'faint small', style: 'margin-top:10px' },
      'Images are built and pushed outside this UI — the msb CLI ships no image-build command in 0.8.5. Build with your container tooling of choice (docker, nerdctl, …), push to a registry you can reach, then pull the reference here. '),
  );
  main.appendChild(pullPanel);
  const panel = h('div', { class: 'panel' }, h('div', { id: 'img-table-wrap' }));
  main.appendChild(panel);
  renderImageTable();
}

function renderImageTable() {
  const wrap = $('#img-table-wrap');
  if (!wrap) return;
  wrap.innerHTML = '';
  if (!state.images.length) {
    wrap.appendChild(h('div', { class: 'empty' }, 'No images cached. Pull one above.'));
    return;
  }
  const table = h('table', { class: 'table' });
  table.appendChild(h('thead', {}, h('tr', {},
    h('th', {}, 'Reference'), h('th', {}, 'Digest'), h('th', {}, 'Size'), h('th', {}, 'Layers'), h('th', {}, 'Pulled'), h('th', { style: 'text-align:right' }, ''),
  )));
  const tbody = h('tbody');
  // group by digest to show both tags and canonical refs
  for (const im of state.images) {
    const ref = pick(im, 'reference') || '—';
    const dig = pick(im, 'digest') || '';
    tbody.appendChild(h('tr', {},
      h('td', { class: 'mono' }, esc(ref)),
      h('td', { class: 'mono faint small', title: esc(dig) }, esc(dig ? dig.slice(0, 19) + '…' : '—')),
      h('td', { class: 'muted nowrap' }, fmtBytes(pick(im, 'size_bytes'))),
      h('td', { class: 'muted' }, String(pick(im, 'layer_count') ?? '—')),
      h('td', { class: 'muted small nowrap' }, timeAgo(pick(im, 'created_at'))),
      h('td', {}, h('div', { class: 'row-actions' },
        h('button', {
          class: 'btn sm danger',
          onclick: async (e) => {
            const btn = e.target.closest('button');
            confirmAction(btn, 'Remove image?', async () => {
              try {
                await api(`/api/images?ref=${encodeURIComponent(ref)}`, { method: 'DELETE' });
                toast(`Removed ${ref}`, 'ok');
                pollImages();
              } catch (err) { toast(`Remove failed: ${err.message}`, 'error', 8000); }
            });
          },
        }, icon('trash')),
      )),
    ));
  }
  table.appendChild(tbody);
  wrap.appendChild(table);
}

async function pullImage() {
  const ref = ($('#img-pull-ref').value || '').trim();
  const msg = $('#img-pull-msg');
  msg.innerHTML = '';
  if (!ref) return;
  const t0 = Date.now();
  const info = h('div', { class: 'msg info' }, `Pulling ${ref}… (large images can take a few minutes)`);
  msg.appendChild(info);
  try {
    const d = await api('/api/pull', { method: 'POST', body: { ref } });
    msg.innerHTML = '';
    msg.appendChild(h('div', { class: 'msg ok' }, `Pulled ${ref} in ${((Date.now() - t0) / 1000).toFixed(1)}s.`));
    appendPullOutput(msg, d);
    toast(`Pulled ${ref}`, 'ok');
    $('#img-pull-ref').value = '';
    pollImages();
  } catch (e) {
    msg.innerHTML = '';
    msg.appendChild(h('div', { class: 'msg error' }, esc(e.message)));
    if (e.data) appendPullOutput(msg, e.data);
  }
}

function appendPullOutput(container, d) {
  const out = (d.stdout || '') + (d.stderr ? (d.stdout ? '\n' : '') + d.stderr : '');
  if (out.trim()) {
    container.appendChild(h('pre', { class: 'console small' }, esc(out.trim())));
  }
}

// ================================================================
//  Snapshots view
// ================================================================

function renderSnapshots(main) {
  main.appendChild(viewHeader('Snapshots', 'checkpoint groups — durable sandbox state',
    h('button', { class: 'btn', onclick: () => pollSnapshots().then(() => setView('snapshots')) }, icon('refresh'), 'Refresh'),
  ));

  const createPanel = h('div', { class: 'panel section' },
    h('div', { class: 'panel-title' }, 'Create snapshot'),
    h('div', { class: 'form-row' },
      h('div', { class: 'field' },
        h('label', {}, 'Sandbox'),
        h('select', { class: 'input', id: 'snap-src' },
          ...state.sandboxes.filter(isRunning).map((sb) => h('option', { value: sbName(sb) }, sbName(sb))),
        ),
      ),
      h('div', { class: 'field' }, h('label', {}, 'Group name'), h('input', { class: 'input mono', id: 'snap-group', placeholder: 'my-snap' })),
      h('div', { class: 'field' }, h('label', {}, 'Checkpoint name'), h('input', { class: 'input mono', id: 'snap-cp', placeholder: 'optional' })),
      h('button', { class: 'btn primary', onclick: createSnapshot }, icon('camera'), 'Capture'),
    ),
    h('div', { id: 'snap-msg' }),
    h('span', { class: 'form-hint' }, 'A snapshot captures the sandbox state (disk + optional memory) into a named group. Groups can hold multiple checkpoints.'),
  );
  main.appendChild(createPanel);

  const listPanel = h('div', { class: 'panel' }, h('div', { id: 'snap-list' }));
  main.appendChild(listPanel);
  renderSnapshotsList();
}

async function createSnapshot() {
  const sandbox = $('#snap-src').value;
  const group = $('#snap-group').value.trim();
  const cp = $('#snap-cp').value.trim();
  const msg = $('#snap-msg');
  msg.innerHTML = '';
  if (!sandbox) { msg.appendChild(h('div', { class: 'msg error' }, 'No running sandbox selected. Snapshots capture a running sandbox.')); return; }
  try {
    msg.appendChild(h('div', { class: 'msg info' }, `Snapshotting ${sandbox}… (can take a while on large disks)`));
    const body = { sandbox };
    if (group) body.group = group;
    if (cp) body.name = cp;
    await api('/api/snapshots', { method: 'POST', body });
    msg.innerHTML = '';
    toast('Snapshot captured', 'ok');
    pushEvent(`UI: snapshot of ${esc(sandbox)}${group ? ` → ${esc(group)}` : ''}`, 'info');
    pollSnapshots();
  } catch (e) {
    msg.innerHTML = '';
    msg.appendChild(h('div', { class: 'msg error' }, esc(e.message)));
  }
}

// The `msb snap remove` Windows bug (os error 145/5) is an upstream CLI
// issue — surface the exact workaround instead of a bare CLI error.
function snapDeleteErrMsg(e) {
  const msg = e && e.message ? e.message : String(e);
  if (/os error (145|5)\b/i.test(msg)) {
    return msg + ' — known msb CLI bug on Windows. Workaround: remove checkpoints individually (each --checkpoint), or delete the leftover group directory under the microsandbox data dir; `msb snap list` recovers cleanly.';
  }
  return msg;
}

function renderSnapshotsList() {
  const list = $('#snap-list');
  if (!list) return;
  list.innerHTML = '';
  if (!state.snapshots.length) {
    list.appendChild(h('div', { class: 'empty' }, 'No snapshot groups yet. Capture one above — useful before risky experiments.'));
    return;
  }
  const table = h('table', { class: 'table' });
  table.appendChild(h('thead', {}, h('tr', {},
    h('th', {}, 'Group'), h('th', {}, 'Checkpoints'), h('th', {}, 'Head'), h('th', { style: 'text-align:right' }, 'Actions'),
  )));
  const tbody = h('tbody');
  for (const g of state.snapshots) {
    const name = pick(g, 'name') || '—';
    const count = pick(g, 'count') ?? 0;
    const head = pick(g, 'head');
    tbody.appendChild(h('tr', {},
      h('td', {}, h('a', { href: '#', onclick: (e) => { e.preventDefault(); toggleSnapGroup(name); } }, esc(name))),
      h('td', {}, String(count)),
      h('td', { class: 'mono faint small' }, head ? esc(typeof head === 'string' ? head.slice(0, 24) : JSON.stringify(head).slice(0, 24)) : '—'),
      h('td', {}, h('div', { class: 'row-actions' },
        h('button', {
          class: 'btn sm danger',
          onclick: (e) => {
            const btn = e.target.closest('button');
            confirmAction(btn, 'Remove ALL?', async () => {
              try {
                await api(`/api/snapshots/${encodeURIComponent(name)}?all=1`, { method: 'DELETE' });
                toast(`Removed group ${name}`, 'ok');
                pollSnapshots();
              } catch (err) { toast(snapDeleteErrMsg(err), 'error', 10000); }
            });
          },
        }, 'Remove all'),
      )),
    ));
    if (state.expandedSnapGroups.has(name)) {
      const cpData = state.snapCheckpoints[name];
      const row = h('tr', {}, h('td', { colspan: 5 }, cpData === undefined
        ? h('div', { class: 'loading-row' }, h('span', { class: 'spinner' }), 'Loading checkpoints…')
        : renderCheckpoints(name, cpData)));
      tbody.appendChild(row);
    }
  }
  table.appendChild(tbody);
  list.appendChild(table);
}

async function toggleSnapGroup(name) {
  if (state.expandedSnapGroups.has(name)) {
    state.expandedSnapGroups.delete(name);
  } else {
    state.expandedSnapGroups.add(name);
    delete state.snapCheckpoints[name];
    try {
      const d = await api(`/api/snapshots/${encodeURIComponent(name)}`);
      state.snapCheckpoints[name] = d.checkpoints ?? d.raw ?? [];
    } catch (e) {
      state.snapCheckpoints[name] = { error: e.message };
    }
  }
  renderSnapshotsList();
}

function renderCheckpoints(group, data) {
  const wrap = h('div', { style: 'padding:6px 2px' });
  if (data && data.error) {
    wrap.appendChild(h('div', { class: 'msg error small' }, esc(data.error)));
    return wrap;
  }
  if (!Array.isArray(data) || !data.length) {
    wrap.appendChild(h('div', { class: 'faint small' }, 'No checkpoints listed for this group.'));
    return wrap;
  }
  const table = h('table', { class: 'table' });
  table.appendChild(h('thead', {}, h('tr', {}, h('th', {}, 'ID'), h('th', {}, 'Name'), h('th', {}, 'Size'), h('th', {}, 'Created'), h('th', { style: 'text-align:right' }, 'Actions'))));
  const tbody = h('tbody');
  for (const cp of data) {
    const id = pick(cp, 'snapshot_id', 'id', 'checkpoint_id', 'checkpoint', 'member');
    const cpName = pick(cp, 'name', 'label', 'title');
    const cpSize = pick(cp, 'size_bytes');
    const created = pick(cp, 'created_at', 'timestamp', 'created');
    const restoreName = h('input', { class: 'input mono', style: 'width:130px', placeholder: 'restore as…' });
    tbody.appendChild(h('tr', {},
      h('td', { class: 'mono faint', title: esc(String(id ?? '')) }, esc(String(id ?? '—').slice(0, 28))),
      h('td', {}, esc(cpName || '—')),
      h('td', { class: 'muted nowrap' }, fmtBytes(cpSize)),
      h('td', { class: 'muted small' }, timeAgo(created)),
      h('td', {}, h('div', { class: 'row-actions' },
        restoreName,
        h('button', {
          class: 'btn sm',
          onclick: async () => {
            const dest = restoreName.value.trim();
            if (!dest) { toast('Enter a name for the restored sandbox first', 'error'); return; }
            // Restore this exact checkpoint (group:member ref), not the group head.
            const ref = cpName ? `${group}:${cpName}` : String(id ?? group);
            try {
              await api('/api/snapshots/restore', { method: 'POST', body: { snapshot: ref, name: dest } });
              toast(`Restored ${ref} → ${dest}`, 'ok');
              pollSandboxes();
            } catch (e) { toast(e.message, 'error', 9000); }
          },
        }, icon('restore'), 'Restore'),
        h('button', {
          class: 'btn sm danger',
          onclick: async (e) => {
            const btn = e.target.closest('button');
            confirmAction(btn, 'Remove?', async () => {
              try {
                await api(`/api/snapshots/${encodeURIComponent(group)}?checkpoint=${encodeURIComponent(String(id))}`, { method: 'DELETE' });
                delete state.snapCheckpoints[group];
                pollSnapshots();
              } catch (err) { toast(snapDeleteErrMsg(err), 'error', 10000); }
            });
          },
        }, icon('trash')),
      )),
    ));
  }
  table.appendChild(tbody);
  wrap.appendChild(table);
  wrap.appendChild(h('div', { class: 'form-hint' }, `Restore boots a new detached sandbox from this exact checkpoint (${group}:<name>). Use the Snapshots view's Restore with a group name for the head checkpoint.`));
  return wrap;
}

// ================================================================
//  Security view
// ================================================================

function renderSecurity(main) {
  main.appendChild(viewHeader('Security', 'isolation posture & host-side credentials',
    h('button', { class: 'btn', onclick: () => { pollRegistries(); pollSandboxes().then(renderSecAlerts); } }, icon('refresh'), 'Refresh'),
  ));

  // posture — scannable two-column summary instead of a wall of paragraphs
  main.appendChild(h('div', { class: 'panel section' },
    h('div', { class: 'panel-title' }, 'Isolation model'),
    h('p', { class: 'small muted', style: 'line-height:1.7;margin-bottom:10px' }, 'Every sandbox is a hardware-virtualized microVM (Windows Hypervisor Platform on this host) with its own kernel. Escaping one requires breaking out of the hypervisor — a much higher bar than container isolation. This view tells you what this UI does and does not add on top of that.'),
    h('div', { class: 'posture-grid' },
      h('div', { class: 'callout ok', style: 'margin:0' },
        h('strong', {}, 'This UI adds'),
        h('ul', {},
          h('li', {}, 'Loopback-only API — the server binds to 127.0.0.1 and nothing else.'),
          h('li', {}, 'An append-only audit trail of every mutating CLI call and every Console exec (results, exit codes and blocked attempts; sensitive arguments redacted) — see Logs & Alerts.'),
          h('li', {}, 'Credential hygiene — registry passwords go over stdin into the OS credential store, are redacted from the audit log, and never enter guests.'),
          h('li', {}, 'Opt-in telemetry — metrics can be forwarded to your own OTLP receiver (Telemetry view). It is off by default and receiver auth headers are never logged.'),
          h('li', {}, 'Sandbox hygiene — crashed or stuck sandboxes are surfaced with a one-click clean-up instead of lingering silently.'),
        ),
      ),
      h('div', { class: 'callout warn', style: 'margin:0' },
        h('strong', {}, 'This UI does not'),
        h('ul', {},
          h('li', {}, 'Authenticate you — any local process can reach the API. Keep the machine trusted.'),
          h('li', {}, 'Protect against sandboxes launched outside this UI (direct msb use bypasses its policy gateway).'),
          h('li', {}, 'Change a running sandbox\u2019s network policy — egress rules are native and fixed at create time (recreate to apply edits).'),
        ),
      ),
    ),
    h('div', { class: 'small muted', style: 'margin-top:10px' },
      'Enforcement itself is native microVM networking (DNS + TLS-SNI classification, default-deny) from microsandbox — see ',
      h('a', { href: '#', onclick: (e) => { e.preventDefault(); setView('policies'); } }, 'Policies'),
      ' for the rules you define and ',
      h('a', { href: '#', onclick: (e) => { e.preventDefault(); setView('logs'); } }, 'Logs & Alerts'),
      ' for the audit trail.'),
  ));

  // per-sandbox security posture at a glance (cheap: state + stored intent only)
  main.appendChild(h('div', { class: 'panel section', style: 'margin-top:12px' },
    h('div', { class: 'panel-title' }, 'Sandbox posture', h('span', { class: 'spacer' }), h('a', { href: '#', onclick: (e) => { e.preventDefault(); setView('sandboxes'); } }, 'open sandboxes →')),
    h('div', { id: 'sec-sb-rows' }, h('div', { class: 'faint small' }, 'Loading…')),
  ));

  // registries
  main.appendChild(h('div', { class: 'panel section', style: 'margin-top:12px' },
    h('div', { class: 'panel-title' }, 'Registry credentials'),
    h('div', { class: 'small muted', style: 'margin-bottom:10px' }, 'Passwords are stored by msb in the OS credential store (', h('span', { id: 'reg-store-name' }, 'this machine\u2019s keyring'), ') via ', h('span', { class: 'mono' }, 'msb registry login'), ', sent over stdin — never via argv, logs, or this page after submit. They are never exposed to sandbox guests. On macOS this UI additionally keeps a reference copy in the Keychain under the ', h('span', { class: 'mono' }, 'msb-ui'), ' service.'),
    h('pre', { class: 'console', id: 'reg-list', style: 'min-height:0;max-height:120px;margin-bottom:10px' }, 'loading…'),
    h('div', { class: 'form-row' },
      h('div', { class: 'field' }, h('label', {}, 'Registry'), h('input', { class: 'input mono', id: 'reg-host', placeholder: 'ghcr.io' })),
      h('div', { class: 'field' }, h('label', {}, 'Username'), h('input', { class: 'input mono', id: 'reg-user' })),
      h('div', { class: 'field' }, h('label', {}, 'Password / token'), h('input', { class: 'input mono', id: 'reg-pass', type: 'password' })),
      h('button', { class: 'btn primary', onclick: registryLogin }, 'Store'),
    ),
    h('div', { id: 'reg-msg' }),
    h('div', { id: 'reg-logout-row', class: 'flex wrap', style: 'margin-top:8px' }),
  ));

  pollRegistries();
  pollSandboxes().then(renderSecAlerts);
  viewTimer = setInterval(() => pollSandboxes().then(renderSecAlerts), 10000);
}

// Per-sandbox posture rows on the Security view: state + egress intent + policy binding.
async function renderSecAlerts() {
  const wrap = $('#sec-sb-rows');
  if (!wrap) return;
  wrap.innerHTML = '';
  const rows = state.sandboxes || [];
  if (!rows.length) {
    wrap.appendChild(h('div', { class: 'empty-state' },
      h('div', {}, 'No sandboxes.'),
      h('div', { class: 'muted small' }, 'Nothing to assess — create a sandbox to see its egress posture and policy binding here.'),
    ));
    return;
  }
  let nets = {};
  try { nets = (await api('/api/net-policies'))?.policies || {}; } catch { /* ignore */ }
  // blocked-exec counts per sandbox, derived from the audit log (7-day window)
  let blockedBy = {};
  try {
    const entries = (await api('/api/audit?limit=500'))?.entries || [];
    for (const e of entries) {
      const m = /^exec blocked in (\S+)/.exec(e.action || '');
      if (m && Date.now() - new Date(e.ts).getTime() < 7 * 86400e3) blockedBy[m[1]] = (blockedBy[m[1]] || 0) + 1;
    }
  } catch { /* ignore */ }
  for (const sb of rows) {
    const name = sbName(sb);
    const status = sbStatus(sb);
    const np = nets[name];
    const bind = state.bindings && state.bindings[name];
    const pol = bind && state.policies && state.policies[bind.policyId];
    const pill = statusPill(status);
    const blocked = blockedBy[name];
    // stored intent beats bound policy for display; bound policy beats blanket "open"
    let egressEl;
    if (np && np.mode === 'deny') egressEl = h('span', { class: 'pill danger', title: 'Stored per-sandbox egress intent' }, 'network off');
    else if (np && np.mode === 'allowlist') egressEl = h('span', { class: 'pill running', title: 'Stored per-sandbox egress intent' }, `allow-list (${(np.domains || []).length})`);
    else if (pol) egressEl = h('span', { class: 'pill running', title: `From bound policy ${bind.policyId} — effective config is fixed at create time` }, egressSummary(pol));
    else egressEl = h('span', { class: 'pill warn', title: 'No stored egress intent or policy — egress is open unless the creator restricted it at create time' }, 'egress open');
    wrap.appendChild(h('div', { class: 'finding' },
      h('a', { href: '#', onclick: (e) => { e.preventDefault(); openDrawer(name, 'security'); }, class: 'mono', style: 'font-weight:600' }, esc(name)),
      pill,
      egressEl,
      blocked ? h('span', { class: 'pill danger', title: 'Policy-blocked operations in the last 7 days (gateway + Console denials)' }, `${blocked} blocked (7d)`) : null,
      bind
        ? h('span', { class: 'muted small' }, `policy ${bind.policyId}`)
        : h('span', { class: 'faint small' }, 'no policy bound'),
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn sm', onclick: () => openDrawer(name, 'security') }, 'Inspect →'),
    ));
  }
}

async function pollRegistries() {
  const pre = $('#reg-list');
  try {
    const d = await api('/api/registries');
    if (pre) pre.textContent = (d.raw || '').trim() || 'No registries configured.';
    if (d.backend && d.backend.store) {
      const el = $('#reg-store-name');
      if (el) el.textContent = d.backend.store;
    }
    const row = $('#reg-logout-row');
    if (row) {
      row.innerHTML = '';
      const lines = (d.raw || '').split('\n').slice(1).map((l) => l.trim().split(/\s+/)[0]).filter((x) => x && x !== '—');
      for (const host of lines) {
        row.appendChild(h('button', {
          class: 'btn sm danger',
          onclick: async () => {
            try { await api(`/api/registries/${encodeURIComponent(host)}`, { method: 'DELETE' }); toast(`Removed credentials for ${host}`, 'ok'); pollRegistries(); }
            catch (e) { toast(e.message, 'error', 8000); }
          },
        }, `Remove ${host}`));
      }
    }
  } catch (e) {
    if (pre) pre.textContent = e.message;
  }
}

async function registryLogin() {
  const registry = $('#reg-host').value.trim();
  const username = $('#reg-user').value.trim();
  const password = $('#reg-pass').value;
  const msg = $('#reg-msg');
  msg.innerHTML = '';
  try {
    await api('/api/registries/login', { method: 'POST', body: { registry, username, password } });
    $('#reg-pass').value = '';
    toast(`Credentials stored for ${registry}`, 'ok');
    pollRegistries();
  } catch (e) {
    msg.appendChild(h('div', { class: 'msg error' }, esc(e.message)));
  }
}

function renderNetPolicyList() {
  const el = $('#np-list');
  if (!el) return;
  el.innerHTML = '';
  const entries = Object.entries(state.netPolicies);
  if (!entries.length) {
    el.appendChild(h('div', { class: 'faint small' }, 'No stored policies. Create one below — it is applied when a sandbox with that name is created.'));
    return;
  }
  for (const [name, p] of entries) {
    el.appendChild(h('div', { class: 'finding' },
      h('span', { class: 'mono', style: 'min-width:130px' }, esc(name)),
      h('span', { class: p.mode === 'open' ? 'pill info' : p.mode === 'deny' ? 'pill danger' : 'pill warn' }, esc(p.mode)),
      h('span', { class: 'muted small', style: 'flex:1;overflow-wrap:anywhere' }, esc((p.domains || []).join(', ') || '—')),
      h('button', {
        class: 'btn sm ghost',
        onclick: () => {
          $('#np-name').value = name;
          $('#np-mode').value = p.mode || 'open';
          $('#np-domains').value = (p.domains || []).join('\n');
        },
      }, 'edit'),
    ));
  }
}

async function saveNetPolicy() {
  const name = $('#np-name').value.trim();
  const mode = $('#np-mode').value;
  const domains = $('#np-domains').value.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
  const msg = $('#np-msg');
  msg.innerHTML = '';
  try {
    await api(`/api/net-policies/${encodeURIComponent(name)}`, { method: 'PUT', body: { mode, domains } });
    toast(`Policy saved for ${name} (applies on next create)`, 'ok');
    await pollNetPolicies();
    renderNetPolicyList();
  } catch (e) {
    msg.appendChild(h('div', { class: 'msg error' }, esc(e.message)));
  }
}

async function clearNetPolicy() {
  const name = $('#np-name').value.trim();
  const msg = $('#np-msg');
  msg.innerHTML = '';
  if (!name) return;
  try {
    await api(`/api/net-policies/${encodeURIComponent(name)}`, { method: 'DELETE' });
    toast(`Policy cleared for ${name}`, 'ok');
    await pollNetPolicies();
    renderNetPolicyList();
  } catch (e) {
    msg.appendChild(h('div', { class: 'msg error' }, esc(e.message)));
  }
}

// ================================================================
//  Drawer (per-sandbox detail)
// ================================================================

const DRAWER_TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'metrics', label: 'Metrics' },
  { id: 'exec', label: 'Console' },
  { id: 'files', label: 'Files' },
  { id: 'logs', label: 'Logs' },
];

let drawerTimer = null;

// ----------------------------------------------------------------
//  Logs & Alerts view — audit timeline + derived alerts
// ----------------------------------------------------------------
const logsFilters = { q: '', action: '', result: '', window: '' };

// Jump to Logs & Alerts pre-filtered to a specific concern — the filter bar
// rebuilds from logsFilters on render, so the applied filter is visible and
// clearable the normal way.
function openLogs(partial) {
  Object.assign(logsFilters, { q: '', action: '', result: '', window: '' }, partial || {});
  setView('logs');
}

function entrySeverity(e) {
  if (/blocked/i.test(e.action || '')) return 'blocked';
  if (!e.ok) return 'warn';
  return 'ok';
}

function timeWindowMs(w) {
  if (w === '1h') return 3600e3;
  if (w === '24h') return 86400e3;
  if (w === '7d') return 7 * 86400e3;
  return Infinity;
}

function filteredEntries() {
  const cutoff = Date.now() - timeWindowMs(logsFilters.window);
  return (state.auditEntries || []).filter((e) => {
    if (cutoff !== Infinity && new Date(e.ts).getTime() < cutoff) return false;
    if (logsFilters.result === 'ok' && !e.ok) return false;
    if (logsFilters.result === 'failed' && e.ok) return false;
    if (logsFilters.action && e.action !== logsFilters.action) return false;
    if (logsFilters.q) {
      const hay = `${e.action} ${(e.args || []).join(' ')} ${e.stderr || ''}`.toLowerCase();
      if (!hay.includes(logsFilters.q.toLowerCase())) return false;
    }
    return true;
  });
}

function renderAuditTable() {
  const tbody = $('#audit-body');
  if (!tbody) return;
  const entries = filteredEntries();
  tbody.innerHTML = '';
  if (!entries.length) {
    tbody.appendChild(h('tr', {}, h('td', { colspan: 5, class: 'faint' },
      (state.auditEntries || []).length ? 'No entries match the current filters.' : 'No mutating operations recorded yet.')));
    return;
  }
  for (const e of entries.slice(0, 300)) {
    const sev = entrySeverity(e);
    const argsText = (e.args || []).join(' ');
    const errLine = e.stderr ? String(e.stderr).split('\n')[0].slice(0, 300) : '';
    tbody.appendChild(h('tr', {},
      h('td', { class: 'nowrap faint' }, timeHM(new Date(e.ts))),
      h('td', {}, h('span', { class: sev === 'ok' ? 'pill running' : sev === 'blocked' ? 'pill danger' : 'pill crashed' },
        sev === 'blocked' ? 'blocked' : e.ok ? 'ok' : `exit ${e.exitCode ?? '?'}`)),
      h('td', { class: 'mono' }, esc(e.action)),
      h('td', { class: 'mono small audit-args', title: esc(`${argsText}${errLine ? '\n' + errLine : ''}`) }, esc(argsText)),
      h('td', { class: 'nowrap faint' }, e.durationMs != null ? `${e.durationMs}ms` : ''),
    ));
  }
}

// Sync alert sources (crashed sandboxes, blocked/failed audit entries).
// Shared by the Logs & Alerts panel and checkBrowserAlerts().
function collectAuditAlerts() {
  const alerts = [];

  // crashed / errored sandboxes
  for (const sb of (state.sandboxes || [])) {
    const st = sbStatus(sb);
    if (/crash|error|fail/.test(String(st).toLowerCase())) {
      alerts.push({
        sev: 'danger', title: `Sandbox "${sbName(sb)}" is ${st}`,
        detail: `Image ${sbImage(sb) || '?'}. Inspect it for the failure, then stop/remove and recreate.`, time: null,
        key: `crashed:${sbName(sb)}`,
        filter: { q: sbName(sb) },
      });
    }
  }

  const entries = state.auditEntries || [];
  const last24 = entries.filter((e) => Date.now() - new Date(e.ts).getTime() < 86400e3);

  // policy blocks (egress or tool-policy denials)
  const blocked = last24.filter((e) => /blocked/i.test(e.action || ''));
  if (blocked.length) {
    alerts.push({
      sev: 'danger',
      title: `${blocked.length} blocked operation${blocked.length > 1 ? 's' : ''} in the last 24 h`,
      detail: 'A policy denied one or more actions (egress or tool allow-list). Latest: ' + blocked[0].action + ((blocked[0].args || []).length ? ' — ' + blocked[0].args.join(' ') : ''),
      time: blocked[0].ts,
      key: 'blocked:24h',
      filter: { q: 'blocked', window: '24h' },
    });
  }

  // failed operations aggregated
  const failed = last24.filter((e) => !e.ok);
  if (failed.length) {
    const latest = failed[0];
    const errLine = latest.stderr ? ' — ' + String(latest.stderr).split('\n')[0].slice(0, 160) : '';
    alerts.push({
      sev: 'warn',
      title: `${failed.length} failed operation${failed.length > 1 ? 's' : ''} in the last 24 h`,
      detail: `Latest: ${latest.action}${errLine}`,
      time: latest.ts,
      key: 'failed:24h',
      filter: { result: 'failed', window: '24h' },
    });
  }
  return alerts;
}

// ------- browser notifications (client-side delivery, mirrors server alerts.js)
const BR_ALERTS_KEY = 'msb-ui-browser-alerts';
function browserAlertsEnabled() { try { return localStorage.getItem(BR_ALERTS_KEY) === 'on'; } catch { return false; } }
function setBrowserAlerts(on) { try { localStorage.setItem(BR_ALERTS_KEY, on ? 'on' : 'off'); } catch { } }
let browserAlertsLast = {}; // key -> last-notified ts; conditions that clear are forgotten
let browserAlertsBusy = false;

async function checkBrowserAlerts() {
  if (browserAlertsBusy) return;
  if (!browserAlertsEnabled()) return;
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  if (document.hidden) return;
  browserAlertsBusy = true;
  try {
    const now = Date.now();
    const alerts = collectAuditAlerts().concat(await deriveResourceAlerts());
    const current = new Set(alerts.map((a) => a.key));
    for (const k of Object.keys(browserAlertsLast)) if (!current.has(k)) delete browserAlertsLast[k];
    for (const a of alerts) {
      const last = browserAlertsLast[a.key];
      if (last && now - last < 30 * 60e3) continue; // same condition: don't re-notify for 30 min
      browserAlertsLast[a.key] = now;
      try { new Notification(a.title, { body: a.detail || '', tag: a.key }); } catch { /* unsupported */ }
    }
  } finally {
    browserAlertsBusy = false;
  }
}

async function toggleBrowserAlerts() {
  if (browserAlertsEnabled()) { setBrowserAlerts(false); toast('Browser notifications turned off.'); renderLogs(); return; }
  if (!('Notification' in window)) { toast('This browser does not support notifications.'); return; }
  let perm = Notification.permission;
  if (perm !== 'granted') perm = await Notification.requestPermission();
  if (perm !== 'granted') { toast('Notification permission was not granted — no alerts will appear.'); return; }
  setBrowserAlerts(true);
  toast('Browser notifications on — new alerts will pop up while this page is open.');
  renderLogs();
  checkBrowserAlerts();
}

function renderLogsAlerts() {
  const wrap = $('#alerts-wrap');
  if (!wrap) return;
  const alerts = collectAuditAlerts();

  wrap.innerHTML = '';
  if (!alerts.length) {
    wrap.appendChild(h('div', { class: 'callout ok' },
      h('span', {}, 'No active alerts — sandboxes healthy, no failures or policy blocks recorded recently.')));
  } else {
    for (const a of alerts) {
      wrap.appendChild(h('div', {
        class: `alert ${a.sev}`,
        style: 'cursor:pointer',
        title: 'Show the matching audit rows',
        onclick: () => openLogs(a.filter),
      },
        h('div', { class: 'alert-head' },
          h('span', { class: `pill ${a.sev === 'danger' ? 'danger' : 'warn'}` }, a.sev === 'danger' ? 'critical' : 'warning'),
          h('strong', {}, a.title),
          a.time ? h('span', { class: 'faint small', style: 'margin-left:auto' }, timeAgo(new Date(a.time))) : null,
        ),
        h('div', { class: 'alert-detail' }, a.detail),
      ));
    }
  }
  deriveResourceAlerts().then((res) => {
    if (!wrap.isConnected) return;
    for (const a of res) wrap.appendChild(alertRow(a));
  });
}

/** Shared alert row markup (audit-derived alerts and resource alerts). */
function alertRow(a) {
  return h('div', {
    class: `alert ${a.sev}`,
    style: 'cursor:pointer',
    title: 'Show the matching audit rows',
    onclick: () => openLogs(a.filter),
  },
    h('div', { class: 'alert-head' },
      h('span', { class: `pill ${a.sev === 'danger' ? 'danger' : 'warn'}` }, a.sev === 'danger' ? 'critical' : 'warning'),
      h('strong', {}, a.title),
      a.time ? h('span', { class: 'faint small', style: 'margin-left:auto' }, timeAgo(new Date(a.time))) : null,
    ),
    h('div', { class: 'alert-detail' }, a.detail),
  );
}

// resource-pressure alerts: live check on running sandboxes only.
// Returns keyed alert objects — also consumed by checkBrowserAlerts().
async function deriveResourceAlerts() {
  const running = (state.sandboxes || []).filter(isRunning).slice(0, 6);
  const out = [];
  for (const sb of running) {
    try {
      const m = await api(`/api/sandboxes/${encodeURIComponent(sbName(sb))}/metrics`);
      const mem = Number(m.memory_bytes) || 0;
      const lim = Number(m.memory_limit_bytes) || 0;
      const cpu = Number(m.cpu_percent) || 0;
      if (lim > 0 && mem / lim >= 0.8) {
        out.push({
          sev: 'warn',
          title: `"${sbName(sb)}" is at ${Math.round((mem / lim) * 100)}% of its memory limit`,
          detail: `${(mem / 1048576).toFixed(0)} MiB of ${(lim / 1048576).toFixed(0)} MiB. Workloads may OOM — consider a policy with a higher memory allowance.`,
          time: null,
          key: `resources:${sbName(sb)}:mem`,
          filter: { q: sbName(sb) },
        });
      } else if (cpu >= 90) {
        out.push({
          sev: 'warn',
          title: `"${sbName(sb)}" CPU at ${cpu}%`,
          detail: 'Sustained high CPU — check what is running inside the guest.',
          time: null,
          key: `resources:${sbName(sb)}:cpu`,
          filter: { q: sbName(sb) },
        });
      }
    } catch { /* metrics unavailable — skip */ }
  }
  return out;
}

// Best-effort sandbox attribution for audit exports: match against known
// sandbox names, then "… in <name>" action suffixes, then the second token of
// CLI-style actions. Never invents a name.
function entrySandbox(e) {
  const hay = `${e.action || ''} ${(e.args || []).join(' ')}`;
  for (const n of (state.sandboxes || []).map(sbName)) if (n && hay.includes(n)) return n;
  const m = /\bin\s+([\w.-]+)\s*$/i.exec(e.action || '');
  if (m) return m[1];
  const a = e.args || [];
  if (a.length > 1 && /^(start|stop|rm|ps|inspect|metrics|exec|snapshot|copy)$/.test(a[0])) {
    return String(a[1]).split(':')[0].trim();
  }
  return '';
}

function exportAuditRows() {
  return filteredEntries().map((e) => ({
    time: e.ts,
    action: e.action || '',
    result: /blocked/i.test(e.action || '') ? 'blocked' : e.ok ? 'ok' : `failed (exit ${e.exitCode ?? '?'})`,
    sandbox: entrySandbox(e),
    detail: [((e.args || []).join(' ')), e.stderr ? String(e.stderr).replace(/\s+/g, ' ').trim() : '']
      .filter(Boolean).join(' | ').slice(0, 800),
    duration_ms: e.durationMs ?? '',
  }));
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: filename });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function exportAudit(format) {
  const rows = exportAuditRows();
  if (!rows.length) { toast('Nothing to export — the current filters match no entries.'); return; }
  const stamp = new Date().toISOString().slice(0, 19).replace(/:/g, '-');
  if (format === 'json') {
    downloadBlob(new Blob([JSON.stringify(rows, null, 2)], { type: 'application/json' }), `msb-ui-audit-${stamp}.json`);
  } else {
    const esc2 = (v) => { const s = String(v ?? ''); return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    const header = 'time,action,result,sandbox,detail,duration_ms';
    const csv = '\ufeff' + [header, ...rows.map((r) => ['time', 'action', 'result', 'sandbox', 'detail', 'duration_ms'].map((k) => esc2(r[k])).join(','))].join('\r\n');
    downloadBlob(new Blob([csv], { type: 'text/csv' }), `msb-ui-audit-${stamp}.csv`);
  }
  toast(`Exported ${rows.length} audit ${rows.length === 1 ? 'entry' : 'entries'} (${format.toUpperCase()}), filters applied.`, 'ok');
}

function renderLogs(main) {
  main.appendChild(viewHeader('Logs & Alerts', 'audit trail & derived alerts',
    h('button', {
      class: 'btn' + (browserAlertsEnabled() ? ' primary' : ''),
      onclick: toggleBrowserAlerts,
      title: browserAlertsEnabled() ? 'Desktop notifications are on — click to turn off' : 'Get a desktop notification when a new alert appears (this page open)',
    }, icon('logs'), browserAlertsEnabled() ? 'Desktop alerts: on' : 'Desktop alerts: off'),
    h('button', { class: 'btn', onclick: () => exportAudit('csv'), title: 'Download the filtered audit rows as CSV' }, 'Export CSV'),
    h('button', { class: 'btn', onclick: () => exportAudit('json'), title: 'Download the filtered audit rows as JSON' }, 'Export JSON'),
    h('button', { class: 'btn', onclick: () => { pollAudit(); pollSandboxes().then(renderLogsAlerts); } }, icon('refresh'), 'Refresh'),
  ));

  main.appendChild(h('div', { class: 'panel' },
    h('div', { class: 'panel-title' }, 'Alerts'),
    h('div', { class: 'small muted', style: 'margin-bottom:10px' }, 'Derived from sandbox state, the operation audit log, and live metrics — nothing new is persisted. Alerts clear when the underlying condition clears.'),
    h('div', { id: 'alerts-wrap' }),
  ));

  const actions = [...new Set((state.auditEntries || []).map((e) => e.action))].sort();
  const filterBar = h('div', { class: 'flex', style: 'gap:8px;flex-wrap:wrap;margin-bottom:10px' },
    h('input', { class: 'input', style: 'max-width:260px', placeholder: 'Filter text…', value: logsFilters.q,
      oninput: (ev) => { logsFilters.q = ev.target.value; renderAuditTable(); } }),
    h('select', { class: 'input', style: 'width:auto', onchange: (ev) => { logsFilters.action = ev.target.value; renderAuditTable(); } },
      h('option', { value: '' }, 'All actions'),
      ...actions.map((a) => h('option', { value: a, selected: logsFilters.action === a }, a))),
    h('select', { class: 'input', style: 'width:auto', onchange: (ev) => { logsFilters.result = ev.target.value; renderAuditTable(); } },
      h('option', { value: '', selected: logsFilters.result === '' }, 'All results'),
      h('option', { value: 'ok', selected: logsFilters.result === 'ok' }, 'Succeeded'),
      h('option', { value: 'failed', selected: logsFilters.result === 'failed' }, 'Failed')),
    h('select', { class: 'input', style: 'width:auto', onchange: (ev) => { logsFilters.window = ev.target.value; renderAuditTable(); } },
      h('option', { value: '', selected: logsFilters.window === '' }, 'All time'),
      h('option', { value: '1h', selected: logsFilters.window === '1h' }, 'Last hour'),
      h('option', { value: '24h', selected: logsFilters.window === '24h' }, 'Last 24 h'),
      h('option', { value: '7d', selected: logsFilters.window === '7d' }, 'Last 7 days')),
  );

  main.appendChild(h('div', { class: 'panel', style: 'margin-top:12px' },
    h('div', { class: 'panel-title' }, 'Operation audit log'),
    h('div', { class: 'small muted', style: 'margin-bottom:10px' }, 'Append-only log of every mutating CLI call made through this UI (sensitive args redacted). Operations run outside the UI are not captured.'),
    filterBar,
    h('table', { class: 'table audit-table' },
      h('thead', {}, h('tr', {},
        h('th', {}, 'Time'), h('th', {}, 'Result'), h('th', {}, 'Action'), h('th', {}, 'Args'), h('th', {}, 'Duration'))),
      h('tbody', { id: 'audit-body' }),
    ),
  ));

  viewTimer = setInterval(pollAudit, 10000);
  pollAudit();
}

function openDrawer(name, tab = 'overview') {
  state.drawer = { name, tab };
  const sb = state.sandboxes.find((s) => sbName(s) === name);
  renderDrawer(sb);
}

function closeDrawer() {
  state.drawer = null;
  if (drawerTimer) { clearInterval(drawerTimer); drawerTimer = null; }
  $('#drawer').classList.add('hidden');
}

function updateDrawerHeaderStatus(sb) {
  const el = $('#drawer-status');
  if (el && sb) el.innerHTML = '';
  if (el && sb) el.appendChild(statusPill(sbStatus(sb)));
}

async function renderDrawer(sb) {
  const { name, tab } = state.drawer;
  if (!state.drawer) return;
  const dr = $('#drawer');
  dr.classList.remove('hidden');
  dr.innerHTML = '';
  dr.appendChild(h('div', { class: 'drawer-header' },
    h('div', {},
      h('div', { class: 'drawer-title' }, esc(name)),
      h('div', { class: 'flex small muted', style: 'margin-top:4px' },
        h('span', { id: 'drawer-status' }, sb ? '' : ''),
        h('span', {}, sb ? esc(sbImage(sb) || '') : ''),
      ),
    ),
    h('span', { class: 'spacer' }),
    h('button', { class: 'btn ghost', onclick: closeDrawer, title: 'Close' }, '✕'),
  ));
  const tabs = h('div', { class: 'tabs' });
  for (const t of DRAWER_TABS) {
    tabs.appendChild(h('button', {
      class: 'tab' + (tab === t.id ? ' active' : ''),
      onclick: () => {
        if (state.__stopLive) state.__stopLive();
        if (state.__stopLogs) state.__stopLogs();
        state.drawer.tab = t.id;
        if (drawerTimer) { clearInterval(drawerTimer); drawerTimer = null; }
        renderDrawer(state.sandboxes.find((s) => sbName(s) === name));
      },
    }, t.label));
  }
  dr.appendChild(tabs);
  const body = h('div', { class: 'drawer-body', id: 'drawer-body' });
  dr.appendChild(body);

  // unknown tab ids fall back to overview so links can never land on a blank drawer
  if (tab === 'metrics') renderMetricsTab(false);
  else if (tab === 'exec') renderExecTab(body);
  else if (tab === 'files') renderFilesTab(body);
  else if (tab === 'logs') renderLogsTab(body);
  else renderOverviewTab(body, sb);
}

// ------------------------------------------------------- overview + security

async function renderOverviewTab(body, sb) {
  body.appendChild(h('div', { class: 'loading-row' }, h('span', { class: 'spinner' }), 'Inspecting…'));
  let d;
  try {
    d = await api(`/api/sandboxes/${encodeURIComponent(state.drawer.name)}/inspect`);
  } catch (e) {
    body.innerHTML = '';
    body.appendChild(h('div', { class: 'msg error' }, esc(e.message)));
    return;
  }
  body.innerHTML = '';
  const ins = d.inspect || {};
  const cfg = ins.config || {};
  const net = (cfg.network) || {};
  const pol = net.policy || {};
  const name = state.drawer.name;

  // quick actions
  const running = sb ? isRunning(sb) : false;
  body.appendChild(h('div', { class: 'flex wrap', style: 'margin-bottom:14px' },
    running
      ? h('button', { class: 'btn sm', onclick: (e) => sandboxAction(e.target.closest('button'), sb || { name }, 'stop') }, icon('stop'), 'Stop')
      : h('button', { class: 'btn sm', onclick: (e) => sandboxAction(e.target.closest('button'), sb || { name }, 'start') }, icon('play'), 'Start'),
    h('button', { class: 'btn sm', onclick: () => snapshotFromDrawer() }, icon('camera'), 'Snapshot'),
    running ? h('button', { class: 'btn sm', onclick: () => openForkSlideOver(name) }, icon('fork'), 'Fork') : null,
    h('button', {
      class: 'btn sm',
      title: 'Create a scheduled job for this sandbox',
      onclick: () => {
        pendingScheduleTarget = { action: running ? 'stop' : 'start', sandbox: name, id: `${running ? 'stop' : 'start'}-${name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/-+$/g, '').slice(0, 64)}` };
        closeDrawer();
        setView('jobs');
      },
    }, icon('clock'), 'Schedule…'),
    h('button', {
      class: 'btn sm danger',
      onclick: (e) => {
        const btn = e.target.closest('button');
        if (running) confirmAction(btn, 'Stop + remove?', () => sandboxAction(btn, sb || { name }, 'remove', true));
        else confirmAction(btn, 'Remove?', () => sandboxAction(btn, sb || { name }, 'remove', false));
      },
    }, icon('trash'), 'Remove'),
  ));
  body.appendChild(h('div', { id: 'drawer-msg' }));

  // facts
  const image = pick(cfg, 'image');
  const imgRef = image && image.Oci ? pick(image.Oci, 'reference') : (typeof image === 'string' ? image : null);
  const kv = h('dl', { class: 'kv' });
  const addKv = (k, v) => { if (v != null && v !== '') { kv.appendChild(h('dt', {}, k)); kv.appendChild(h('dd', {}, String(v))); } };
  addKv('status', ins.status || (sb ? sbStatus(sb) : null));
  addKv('image', imgRef);
  addKv('created', ins.created_at ? new Date(ins.created_at).toLocaleString() : null);
  addKv('vCPUs', pick(cfg, 'cpus'));
  addKv('memory', pick(cfg, 'memory'));
  const lc = cfg.lifecycle || {};
  addKv('max duration', lc.max_duration_secs ? `${lc.max_duration_secs}s` : null);
  addKv('idle timeout', lc.idle_timeout_secs ? `${lc.idle_timeout_secs}s` : null);
  addKv('deployment', cfg.deployment_profile);
  body.appendChild(h('div', { class: 'panel', style: 'margin-bottom:12px' }, h('div', { class: 'panel-title' }, 'Configuration'), kv));

  // ---- live metrics (updated by pollMetrics while this tab is open)
  const livePanel = h('div', { class: 'panel', style: 'margin-bottom:12px' },
    h('div', { class: 'panel-title' }, 'Live now', h('span', { class: 'spacer' }), h('span', { class: 'faint small' }, 'sampled every 5s')),
    h('div', { id: 'ov-live' }),
  );
  body.appendChild(livePanel);
  renderOverviewLive();

  // ---- security findings
  const findings = h('div');
  const mountList = cfg.mounts || [];
  if (mountList.length) {
    for (const mnt of mountList) {
      findings.appendChild(h('div', { class: 'finding warn' },
        h('span', {}, '⚠'),
        h('span', {}, h('strong', {}, 'Host mount: '), JSON.stringify(mnt).slice(0, 200), ' — guest can read/write this host path.'),
      ));
    }
  } else {
    findings.appendChild(h('div', { class: 'finding ok-f' }, h('span', {}, '✓'), h('span', {}, 'No host paths mounted into the guest.')));
  }
  const secrets = (cfg.secrets && cfg.secrets.secrets) || [];
  if (secrets.length) {
    findings.appendChild(h('div', { class: 'finding warn' }, h('span', {}, '⚠'),
      h('span', {}, `Protected secrets configured: ${secrets.map((s) => esc(JSON.stringify(s).slice(0, 80))).join(', ')}`)));
  }
  // network posture
  const rules = pol.rules || [];
  const egressDefault = pol.default_egress || (net.enabled === false ? 'disabled' : 'implicit');
  if (net.enabled === false) {
    findings.appendChild(h('div', { class: 'finding ok-f' }, h('span', {}, '✓'), h('span', {}, 'Network fully disabled for this sandbox.')));
  } else if (egressDefault === 'deny') {
    const strictNote = pol.strict === false
      ? ' — strict mode OFF, hostname allows weakened to IP-only filtering'
      : ', TLS-SNI + DNS classification active';
    findings.appendChild(h('div', { class: 'finding ok-f' }, h('span', {}, '✓'),
      h('span', {}, `Egress default-deny with ${rules.length} rule(s)${strictNote}.`)));
    for (const r of rules) {
      const dest = r.destination || {};
      const target = dest.domain ? `domain ${dest.domain}` : dest.group ? `group ${dest.group}` : dest.ip || dest.cidr || JSON.stringify(dest);
      findings.appendChild(h('div', { class: 'finding' },
        h('span', { class: r.action === 'allow' ? 'pill running' : 'pill danger' }, esc(r.action)),
        h('span', { class: 'small' }, esc(`${r.direction || 'egress'} · ${target}${(r.ports || []).length ? ` · ports ${r.ports.map((p) => p.start === p.end ? p.start : `${p.start}-${p.end}`).join(',')}` : ''}`)),
      ));
    }
  } else {
    findings.appendChild(h('div', { class: 'finding warn' }, h('span', {}, '⚠'),
      h('span', {}, 'Egress is not default-deny — this sandbox has broad network reach. Recreate it with a URL allow-list policy to restrict egress.')));
  }
  // stored-vs-effective drift
  const stored = state.netPolicies[name];
  if (stored && stored.mode !== 'open') {
    const effectiveDeny = net.enabled === false || egressDefault === 'deny';
    if (stored.mode === 'deny' && net.enabled !== false) {
      findings.appendChild(h('div', { class: 'finding warn' }, h('span', {}, '⚠'), h('span', {}, `Stored policy is "deny" but this sandbox has network enabled — policy changed after creation. Recreate to apply.`)));
    } else if (stored.mode === 'allowlist' && !effectiveDeny) {
      findings.appendChild(h('div', { class: 'finding warn' }, h('span', {}, '⚠'), h('span', {}, 'Stored allow-list policy not in effect on this sandbox — recreate to apply.')));
    }
  }
  body.appendChild(h('div', { class: 'panel' },
    h('div', { class: 'panel-title' }, 'Security'),
    findings,
  ));

  // ---- policy binding & compliance
  const policyPanel = h('div', { class: 'panel', style: 'margin-top:12px' },
    h('div', { class: 'panel-title' }, 'Policy'),
    h('div', { class: 'loading-row' }, h('span', { class: 'spinner' }), 'Checking bindings…'),
  );
  body.appendChild(policyPanel);
  try {
    const pd = await api(`/api/sandboxes/${encodeURIComponent(name)}/policy`);
    policyPanel.innerHTML = '';
    if (!pd.bound) {
      policyPanel.appendChild(h('div', { class: 'faint small' }, 'No policy bound. Apply one from the New sandbox form (bindings apply at create time).'));
    } else if (!pd.policy) {
      policyPanel.appendChild(h('div', { class: 'finding warn' }, h('span', {}, '⚠'),
        h('span', {}, `Bound to policy "${esc(pd.policyId)}" which no longer exists — recreate the sandbox under a valid policy or remove the binding.`)));
    } else {
      const p = pd.policy;
      policyPanel.appendChild(h('div', { class: 'flex wrap', style: 'gap:8px;align-items:center;margin-bottom:10px' },
        h('span', { class: 'mono', style: 'font-weight:600' }, esc(p.id)),
        p.label ? h('span', { class: 'muted small' }, esc(p.label)) : null,
        h('span', { class: 'spacer' }),
        h('span', { class: 'faint small' }, `bound ${timeAgo(pd.boundAt)}`),
      ));
      const rows = h('div', { class: 'small' });
      const eg = p.egress || { mode: 'open' };
      rows.appendChild(h('div', { class: 'finding' }, enforcePill('native'),
        h('span', {}, `Egress: ${esc(egressSummary(p))}${eg.mode === 'allowlist' ? ` — ${(eg.domains || []).map((d) => esc(d)).join(', ')}` : ''}`)));
      rows.appendChild(h('div', { class: 'finding' },
        p.tools && p.tools.mode !== 'off' ? enforcePill('ui') : h('span', { class: 'pill', style: 'border-color:var(--border-strong);color:var(--text-muted)' }, 'off'),
        h('span', {}, p.tools && p.tools.mode !== 'off'
          ? `Tools (${esc(p.tools.mode)}-list): ${(p.tools.commands || []).map((c) => esc(c)).join(', ')} — enforced on exec requests through this UI`
          : 'No tool rules.')));
      rows.appendChild(h('div', { class: 'finding' }, enforcePill('native'),
        h('span', {}, `Limits: ${p.limits?.cpus ? `${esc(String(p.limits.cpus))} vCPU` : ''}${p.limits?.cpus && p.limits?.memory ? ' / ' : ''}${p.limits?.memory ? esc(String(p.limits.memory)) : ''}${!p.limits?.cpus && !p.limits?.memory ? 'unconstrained' : ''}`)));
      policyPanel.appendChild(rows);
      for (const d of (pd.drift || [])) {
        policyPanel.appendChild(h('div', { class: 'finding warn' }, h('span', {}, '⚠'),
          h('span', {}, `${esc(d.field)}: effective ${esc(d.effective)} vs policy ${esc(d.policy)} — ${esc(d.note)}`)));
      }
      if (pd.inspectError) {
        policyPanel.appendChild(h('div', { class: 'faint small', style: 'margin-top:6px' }, `Could not verify effective config: ${esc(pd.inspectError)}`));
      } else if (!(pd.drift || []).length) {
        policyPanel.appendChild(h('div', { class: 'finding ok-f', style: 'margin-top:6px' }, h('span', {}, '✓'), h('span', {}, 'Effective config matches the policy.')));
      }
    }
  } catch (e) {
    policyPanel.innerHTML = '';
    policyPanel.appendChild(h('div', { class: 'msg error small' }, esc(e.message)));
  }
}

async function snapshotFromDrawer() {
  const msg = $('#drawer-msg');
  if (msg) msg.innerHTML = '';
  const group = prompt('Snapshot group name (leave blank for auto):');
  if (group === null) return;
  try {
    if (msg) msg.appendChild(h('div', { class: 'msg info' }, 'Snapshotting… this can take a while.'));
    const body = { sandbox: state.drawer.name };
    if (group.trim()) body.group = group.trim();
    await api('/api/snapshots', { method: 'POST', body });
    if (msg) msg.innerHTML = '';
    toast('Snapshot captured', 'ok');
    pollSnapshots();
  } catch (e) {
    if (msg) { msg.innerHTML = ''; msg.appendChild(h('div', { class: 'msg error' }, esc(e.message))); }
  }
}

// ------------------------------------------------------- metrics tab

function renderMetricsTab(rerenderOnly) {
  const body = $('#drawer-body');
  if (!body || !state.drawer || state.drawer.tab !== 'metrics') return;
  const name = state.drawer.name;
  if (!rerenderOnly) {
    body.innerHTML = '';
    body.appendChild(h('div', { class: 'flex wrap', style: 'margin-bottom:10px' },
      h('span', { class: 'conn-state' }, h('span', { class: 'spinner' }), 'collecting samples… (5s interval)'),
    ));
    const grid = h('div', { class: 'two-col' });
    const mk = (id, label) => h('div', { class: 'panel', style: 'padding:12px' },
      h('div', { class: 'small muted', style: 'margin-bottom:6px' }, label), h('canvas', { id }));
    grid.appendChild(mk('mx-cpu', 'CPU %'));
    grid.appendChild(mk('mx-mem', 'Memory (MB) — used vs limit'));
    grid.appendChild(mk('mx-net', 'Network — rx/tx (KB/s)'));
    grid.appendChild(mk('mx-disk', 'Disk I/O — read/write (KB/s)'));
    body.appendChild(grid);
    body.appendChild(h('div', { class: 'faint small', style: 'margin-top:8px' }, `Rolling ${120 * 5}s window, client-side. Data is point-in-time from msb metrics, sampled by this UI.`));
  }
  const buf = state.metrics[name] || [];
  const r = rates(buf);
  const memMB = buf.map((s) => (s.mem != null ? s.mem / 1048576 : null));
  const memLimMB = buf.map((s) => (s.memLimit != null ? s.memLimit / 1048576 : null));
  const c = (id) => document.getElementById(id);
  if (c('mx-cpu')) drawChart(c('mx-cpu'), { height: 120, series: [{ data: buf.map((s) => s.cpu), color: cssVar('--accent', '#6e8efb'), fill: true }], yFormat: (v) => v.toFixed(0) + '%' });
  if (c('mx-mem')) drawChart(c('mx-mem'), { height: 120, series: [{ data: memMB, color: cssVar('--purple', '#bc8cff'), fill: true }, { data: memLimMB, color: cssVar('--text-faint', '#59636e'), dashed: true }], yFormat: (v) => v.toFixed(0) });
  if (c('mx-net')) drawChart(c('mx-net'), { height: 120, series: [{ data: r.rxBps.map((v) => (v != null ? v / 1024 : null)), color: cssVar('--green', '#3fb950') }, { data: r.txBps.map((v) => (v != null ? v / 1024 : null)), color: cssVar('--cyan', '#39c5cf') }], yFormat: (v) => v.toFixed(0) });
  if (c('mx-disk')) drawChart(c('mx-disk'), { height: 120, series: [{ data: r.drBps.map((v) => (v != null ? v / 1024 : null)), color: cssVar('--yellow', '#d29922') }, { data: r.dwBps.map((v) => (v != null ? v / 1024 : null)), color: cssVar('--red', '#f85149') }], yFormat: (v) => v.toFixed(0) });
}

// ------------------------------------------------------- exec console tab

const execState = { live: false, timer: null, histIdx: -1 };

// One-click starters for the kinds of commands people reach for most;
// clicking fills the input (not auto-run) so they stay editable.
const EXEC_PRESETS = [
  { label: 'ps', cmd: 'ps aux' },
  { label: 'uptime', cmd: 'uptime' },
  { label: 'df -h', cmd: 'df -h' },
  { label: 'os-release', cmd: 'cat /etc/os-release' },
  { label: 'whoami', cmd: 'whoami' },
  { label: 'env', cmd: 'env' },
];

function renderExecTab(body) {
  body.innerHTML = '';
  const name = state.drawer.name;
  const sb = state.sandboxes.find((s) => sbName(s) === name);
  const running = sb ? isRunning(sb) : false;
  const guard = h('div', { id: 'exec-guard' });
  const renderGuard = () => {
    const cur = state.sandboxes.find((s) => sbName(s) === name);
    const ok = cur ? isRunning(cur) : false;
    guard.innerHTML = '';
    if (!ok) {
      guard.appendChild(h('div', { class: 'callout warn' },
        h('strong', {}, `Sandbox “${esc(name)}” is not running`),
        h('span', {}, ` — current state: ${esc(cur ? sbStatus(cur) : 'unknown')}. Start it first; commands are rejected while the microVM is stopped or crashed.`),
      ));
    }
    return ok;
  };
  const out = h('div', { class: 'console', id: 'exec-out', style: 'height:340px' },
    h('span', { class: 'meta' }, `Console for ${name} — commands run via msb exec (no shell by default; use  sh -c "…"  for pipes/&&/redirects).`),
  );
  const input = h('input', { class: 'input mono', id: 'exec-input', placeholder: 'ls -la   ·   sh -c "cat /etc/os-release | head -1"', spellcheck: 'false' });
  const liveBtn = h('button', { class: 'btn sm', title: 'Re-run every 5s (pseudo-streaming; msb exec has no attach mode)', onclick: toggleLive }, '▶ Live');
  const conn = h('span', { class: 'conn-state' }, h('span', { class: 'dot' }), 'idle');

  const run = async () => {
    if (!renderGuard()) { toast(`Sandbox “${name}” is not running — start it first.`, 'warn'); return; }
    const cmd = input.value.trim();
    if (!cmd) return;
    pushExecHistory(cmd);
    execState.histIdx = -1;
    if (!execState.live) { input.value = ''; }
    appendExecLine(out, `$ ${cmd}`, 'meta');
    conn.querySelector('.dot').className = 'dot';
    conn.lastChild.textContent = ' running…';
    const started = Date.now();
    try {
      const d = await api('/api/exec', { method: 'POST', body: { name, command: cmd } });
      if (d.stdout) appendExecLine(out, d.stdout);
      if (d.stderr) appendExecLine(out, d.stderr, 'stderr');
      appendExecLine(out, `— exit ${d.exitCode ?? 0} in ${Date.now() - started}ms`, 'meta');
      conn.querySelector('.dot').className = d.exitCode === 0 ? 'dot ok' : 'dot';
      conn.lastChild.textContent = d.exitCode === 0 ? 'connected' : `exit ${d.exitCode ?? 0}`;
      out.scrollTop = out.scrollHeight;
    } catch (e) {
      appendExecLine(out, `error: ${e.message}`, 'stderr');
      // Even on transport/server error, show the exit line when the CLI ran
      // and the guest command itself reported an exit code.
      if (e.data && typeof e.data.exitCode === 'number') {
        appendExecLine(out, `— exit ${e.data.exitCode} in ${Date.now() - started}ms`, 'meta');
      }
      conn.querySelector('.dot').className = 'dot bad';
      conn.lastChild.textContent = 'error';
      out.scrollTop = out.scrollHeight;
      if (!execState.live) stopLive();
    }
  };

  function appendExecLine(parent, text, cls) {
    parent.appendChild(h('span', { class: 'console-line' + (cls ? ' ' + cls : '') }, text + '\n'));
  }

  function toggleLive() {
    if (execState.live) stopLive();
    else {
      execState.live = true;
      liveBtn.textContent = '■ Stop';
      liveBtn.classList.add('primary');
      const tick = () => run();
      tick();
      execState.timer = setInterval(tick, 5000);
    }
  }
  function stopLive() {
    execState.live = false;
    liveBtn.textContent = '▶ Live';
    liveBtn.classList.remove('primary');
    if (execState.timer) { clearInterval(execState.timer); execState.timer = null; }
    conn.querySelector('.dot').className = 'dot';
    conn.lastChild.textContent = 'stopped';
  }
  // expose for cleanup when switching tabs
  state.__stopLive = stopLive;

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); run(); }
    else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!state.execHistory.length) return;
      execState.histIdx = Math.min(execState.histIdx + 1, state.execHistory.length - 1);
      input.value = state.execHistory[execState.histIdx];
      setTimeout(() => input.setSelectionRange(input.value.length, input.value.length), 0);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (execState.histIdx <= 0) { execState.histIdx = -1; input.value = ''; return; }
      execState.histIdx--;
      input.value = state.execHistory[execState.histIdx];
    }
  });

  body.appendChild(h('div', { class: 'flex', style: 'gap:6px;flex-wrap:wrap;margin-bottom:8px' },
    h('span', { class: 'faint small', style: 'align-self:center' }, 'Presets:'),
    ...EXEC_PRESETS.map((p) => h('button', {
      class: 'btn sm ghost mono',
      title: `Run: ${p.cmd}`,
      onclick: () => { input.value = p.cmd; input.focus(); },
    }, p.label)),
  ));
  body.appendChild(out);
  body.appendChild(guard);
  body.appendChild(h('div', { class: 'exec-bar' }, input,
    h('button', { class: 'btn primary sm', onclick: run }, 'Run'), liveBtn, conn));
  const hist = h('div', { class: 'panel', style: 'margin-top:12px;padding:10px 12px' },
    h('div', { class: 'small muted', style: 'margin-bottom:6px' }, 'Recent commands (↑/↓ in the input)'),
    h('div', { class: 'flex wrap' }, ...state.execHistory.slice(0, 12).map((c) =>
      h('button', { class: 'btn sm ghost mono', onclick: () => { input.value = c; input.focus(); } }, esc(c.length > 40 ? c.slice(0, 40) + '…' : c)))),
  );
  body.appendChild(hist);
  input.focus();
}

// ------------------------------------------------------- files tab

const MAX_TRANSFER_MB = 32;

function renderFilesTab(body) {
  body.innerHTML = '';
  const name = state.drawer.name;
  const sb = state.sandboxes.find((s) => sbName(s) === name);
  const running = sb ? isRunning(sb) : false;

  body.appendChild(h('div', { class: 'callout', style: 'margin-bottom:12px' },
    h('strong', {}, 'File transfer via msb copy'),
    h('span', {}, ` — push files into and pull files out of “${esc(name)}”. Transfers are capped at ${MAX_TRANSFER_MB} MiB per direction and audit-logged (copy file in/out). Note: tool policies govern commands (Console); file copies are a separate CLI operation.`),
  ));

  if (!running) {
    body.appendChild(h('div', { class: 'callout warn' },
      h('strong', {}, `Sandbox “${esc(name)}” is not running`),
      h('span', {}, ` — current state: ${esc(sb ? sbStatus(sb) : 'unknown')}. Start it first; transfers need a live microVM.`),
    ));
    return;
  }

  const msg = h('div', { id: 'files-msg' });

  // ---- browse (via the policy-checked exec endpoint)
  const dirInput = h('input', { class: 'input mono', id: 'files-dir', value: '/tmp', spellcheck: 'false' });
  const lsOut = h('div', { class: 'console', id: 'files-ls', style: 'height:180px' },
    h('span', { class: 'meta' }, 'Directory listing (ls -la) — run through the policy-checked exec endpoint.'));
  const listDir = async () => {
    const dir = (dirInput.value.trim() || '/').replace(/\s+/g, '');
    lsOut.innerHTML = '';
    lsOut.appendChild(h('span', { class: 'meta' }, `$ ls -la ${dir}\n`));
    try {
      const d = await api('/api/exec', { method: 'POST', body: { name, command: `ls -la ${dir}` } });
      if (d.stdout) lsOut.appendChild(h('span', { class: 'console-line' }, d.stdout));
      if (d.stderr) lsOut.appendChild(h('span', { class: 'console-line stderr' }, d.stderr));
      if (typeof d.exitCode === 'number' && d.exitCode !== 0) {
        lsOut.appendChild(h('span', { class: 'console-line stderr' }, `— exit ${d.exitCode} (not a directory? blocked by tool policy?)`));
      }
    } catch (e) {
      lsOut.appendChild(h('span', { class: 'console-line stderr' }, `error: ${e.message}`));
    }
  };
  body.appendChild(h('div', { class: 'panel', style: 'margin-bottom:12px' },
    h('div', { class: 'panel-title' }, 'Browse guest directory'),
    h('div', { class: 'flex', style: 'gap:6px;margin-bottom:8px' },
      dirInput,
      h('button', { class: 'btn sm', onclick: listDir }, 'List'),
    ),
    lsOut,
  ));

  // ---- upload
  const fileInput = h('input', { type: 'file', id: 'files-file', style: 'font-size:12px' });
  const upDir = h('input', { class: 'input mono', id: 'files-updir', value: '/tmp', spellcheck: 'false' });
  const upProg = h('div', { class: 'hidden', style: 'margin-top:8px' },
    h('div', { class: 'progress-track' }, h('div', { class: 'progress-bar', id: 'files-upbar', style: 'width:0%' })),
    h('div', { class: 'faint small', id: 'files-uptext', style: 'margin-top:4px' }),
  );
  const upload = () => {
    const f = fileInput.files && fileInput.files[0];
    if (!f) { toast('Choose a file first', 'warn'); return; }
    if (f.size > MAX_TRANSFER_MB * 1048576) {
      msg.innerHTML = '';
      msg.appendChild(h('div', { class: 'msg error' }, `“${esc(f.name)}” is ${fmtBytes(f.size)} — over the ${MAX_TRANSFER_MB} MiB limit. Split it or move it via a registry/volume.`));
      return;
    }
    const destDir = (upDir.value.trim() || '/tmp').replace(/\s+/g, '');
    msg.innerHTML = '';
    upProg.classList.remove('hidden');
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/files/upload');
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('x-sandbox', name);
    xhr.setRequestHeader('x-dest-dir', destDir);
    xhr.setRequestHeader('x-filename', encodeURIComponent(f.name));
    xhr.upload.onprogress = (ev) => {
      if (!ev.lengthComputable) return;
      const pct = Math.round((ev.loaded / ev.total) * 100);
      $('#files-upbar').style.width = pct + '%';
      $('#files-uptext').textContent = `Uploading ${f.name} — ${pct}% (${fmtBytes(ev.loaded)} / ${fmtBytes(f.size)})`;
    };
    xhr.onload = () => {
      upProg.classList.add('hidden');
      let d = {};
      try { d = JSON.parse(xhr.responseText); } catch { /* ignore */ }
      if (xhr.status === 200) {
        msg.appendChild(h('div', { class: 'msg ok' }, `Uploaded ${esc(f.name)} (${fmtBytes(f.size)}) → ${esc(destDir)}/${esc(f.name)}`));
        toast('File uploaded', 'ok');
      } else {
        msg.appendChild(h('div', { class: 'msg error' }, esc(d.error || `Upload failed (HTTP ${xhr.status})`)));
      }
    };
    xhr.onerror = () => { upProg.classList.add('hidden'); msg.appendChild(h('div', { class: 'msg error' }, 'Upload failed — network error.')); };
    xhr.send(f);
  };
  body.appendChild(h('div', { class: 'panel', style: 'margin-bottom:12px' },
    h('div', { class: 'panel-title' }, 'Upload to sandbox'),
    h('div', { class: 'form-row' },
      h('div', { class: 'field', style: 'flex:2' }, h('label', {}, 'File'), fileInput),
      h('div', { class: 'field' }, h('label', {}, 'Destination directory'), upDir),
      h('button', { class: 'btn primary', onclick: upload }, icon('upload'), 'Upload'),
    ),
    upProg, msg,
    h('span', { class: 'form-hint' }, `Lands at <destination>/<filename> in the guest. Max ${MAX_TRANSFER_MB} MiB.`),
  ));

  // ---- download
  const dlPath = h('input', { class: 'input mono', id: 'files-dlpath', placeholder: '/tmp/in.txt', spellcheck: 'false' });
  const download = async () => {
    const p = dlPath.value.trim();
    msg.innerHTML = '';
    if (!p.startsWith('/')) { msg.appendChild(h('div', { class: 'msg error' }, 'Enter an absolute guest path (e.g. /tmp/in.txt).')); return; }
    msg.appendChild(h('div', { class: 'msg info' }, `Pulling ${esc(p)}…`));
    try {
      const resp = await fetch(`/api/files/download?sandbox=${encodeURIComponent(name)}&path=${encodeURIComponent(p)}`);
      if (!resp.ok) {
        let d = {};
        try { d = await resp.json(); } catch { /* ignore */ }
        throw new Error(d.error || `HTTP ${resp.status}`);
      }
      const blob = await resp.blob();
      const fname = (p.split('/').pop() || 'download');
      const a = h('a', { href: URL.createObjectURL(blob), download: fname }, `Downloaded ${esc(fname)} (${fmtBytes(blob.size)}) — click to save`);
      a.style.cssText = 'display:block;margin-top:6px';
      msg.innerHTML = '';
      msg.appendChild(h('div', { class: 'msg ok' }, `Pulled ${esc(p)} (${fmtBytes(blob.size)}): `));
      msg.lastChild.appendChild(a);
      toast('File downloaded', 'ok');
    } catch (e) {
      msg.innerHTML = '';
      msg.appendChild(h('div', { class: 'msg error' }, esc(e.message)));
    }
  };
  body.appendChild(h('div', { class: 'panel' },
    h('div', { class: 'panel-title' }, 'Download from sandbox'),
    h('div', { class: 'form-row' },
      h('div', { class: 'field', style: 'flex:2' }, h('label', {}, 'Guest file path'), dlPath),
      h('button', { class: 'btn', onclick: download }, 'Pull file'),
    ),
    h('span', { class: 'form-hint' }, `Max ${MAX_TRANSFER_MB} MiB. The browser's save dialog handles the rest.`),
  ));
}

// ------------------------------------------------------- logs tab

const logsState = { timer: null, lastLen: 0 };

function renderLogsTab(body) {
  body.innerHTML = '';
  const name = state.drawer.name;
  const conn = h('span', { class: 'conn-state' }, h('span', { class: 'dot' }), 'connecting…');
  const pauseNote = h('span', { class: 'faint small hidden' }, 'paused (scrolled up) — scroll to bottom to resume');
  const pre = h('div', { class: 'console', id: 'logs-out', style: 'height:420px' }, h('span', { class: 'meta' }, `Captured output for ${name} (msb logs --tail). Polling every 3s.`));
  body.appendChild(h('div', { class: 'flex', style: 'margin-bottom:8px' }, conn, pauseNote));
  body.appendChild(pre);

  let paused = false;
  pre.addEventListener('scroll', () => {
    const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 24;
    paused = !atBottom;
    pauseNote.classList.toggle('hidden', !paused);
  });

  const tick = async () => {
    if (!state.drawer || state.drawer.tab !== 'logs') return;
    try {
      const d = await api(`/api/sandboxes/${encodeURIComponent(name)}/logs?tail=400`);
      const text = (d.logs || '') + (d.stderr ? `\n${d.stderr}` : '');
      conn.querySelector('.dot').className = 'dot ok';
      conn.lastChild.textContent = 'live';
      if (text.trim() !== (pre.dataset.last || '')) {
        pre.dataset.last = text;
        pre.innerHTML = '';
        // colorize stderr-ish lines lightly
        for (const line of text.split('\n')) {
          pre.appendChild(h('span', { class: 'console-line' + (/error|fail/i.test(line) ? ' stderr' : '') }, line + '\n'));
        }
        if (!paused) pre.scrollTop = pre.scrollHeight;
      }
    } catch (e) {
      conn.querySelector('.dot').className = 'dot bad';
      conn.lastChild.textContent = e.status === 503 ? 'msb offline' : 'error';
    }
  };
  tick();
  logsState.timer = setInterval(tick, 3000);
  state.__stopLogs = () => { if (logsState.timer) { clearInterval(logsState.timer); logsState.timer = null; } };
}

// ================================================================
//  Boot
// ================================================================

function closeDrawerWrap() {
  if (state.__stopLive) state.__stopLive();
  if (state.__stopLogs) state.__stopLogs();
  closeDrawer();
}

// ================================================================
//  Telemetry — opt-in OTLP/HTTP metrics export
// ================================================================

function renderTelemetry(main) {
  main.appendChild(viewHeader('Telemetry', 'export operational metrics to an OpenTelemetry collector',
    h('button', { class: 'btn', onclick: () => pollOtel() }, icon('refresh'), 'Refresh')));

  const statusPanel = h('div', { class: 'panel' });
  const configPanel = h('div', { class: 'panel section' });
  main.appendChild(statusPanel);
  main.appendChild(configPanel);
  main.appendChild(h('div', { class: 'callout info section', html:
    '<strong>What this exports:</strong> host-side operational telemetry — sandbox state, CPU/memory/disk/network counters and uptime, one gauge per metric per running sandbox, tagged with <span class="inline-code">sandbox.name</span> and <span class="inline-code">sandbox.image</span>. ' +
    'msb-ui ships <strong>OTLP over HTTP + JSON</strong> (the standard collector wire format) hand-rolled with zero dependencies. Point it at an OpenTelemetry Collector with an OTLP receiver (default port 4316) and route from there to Grafana, Prometheus remote-write, SigNoz, etc. ' +
    'In-guest application telemetry (your code\u2019s spans and app logs) is a separate concern — see the security posture guide for the guest-side options. ' +
    'Receivers that require auth, api-key or tenant headers can be configured below — custom headers are sent with every export request and their values are never logged.' }));

  // --- config form ---
  let cur = null; // latest config
  function renderConfigForm() {
    configPanel.innerHTML = '';
    configPanel.appendChild(h('div', { class: 'panel-title' }, 'Export configuration'));
    const enabledCb = h('input', { type: 'checkbox', checked: cur.enabled });
    const endpointInput = h('input', { class: 'input mono', value: cur.endpoint, placeholder: 'http://127.0.0.1:4316' });
    const serviceInput = h('input', { class: 'input mono', value: cur.serviceName, placeholder: 'msb-ui' });
    const intervalInput = h('input', { class: 'input', type: 'number', min: 5, max: 3600, value: cur.intervalSeconds });
    const saveBtn = h('button', { class: 'btn primary' }, 'Save');
    const testBtn = h('button', { class: 'btn' }, 'Test export now');
    const testOut = h('span', { class: 'form-hint' });

    saveBtn.onclick = async () => {
      saveBtn.disabled = true;
      try {
        // Header rows are sent as the full replacement map; the server drops
        // rows with blank names or blank values (blank value = remove header).
        const headers = {};
        for (const row of headerRows) {
          const k = row.key.trim();
          if (!k) continue;
          headers[k] = row.val.trim();
        }
        const r = await api('/api/otel', {
          method: 'PUT',
          body: {
            enabled: enabledCb.checked,
            endpoint: endpointInput.value.trim(),
            serviceName: serviceInput.value.trim(),
            intervalSeconds: parseInt(intervalInput.value, 10),
            headers,
          },
        });
        cur = r.config;
        headerRows = Object.entries(cur.headers || {}).map(([k, v]) => ({ key: k, val: v }));
        toast('Telemetry config saved', 'ok');
        renderConfigForm();
        renderStatus();
      } catch (e) {
        toast(e.message, 'error');
      } finally {
        saveBtn.disabled = false;
      }
    };
    testBtn.onclick = async () => {
      testBtn.disabled = true;
      testOut.textContent = 'Running export cycle…';
      try {
        const r = await api('/api/otel/test', { method: 'POST' });
        if (r.ok) {
          testOut.textContent = `Exported ${r.runningCount} running sandbox(es), ${r.metricCount} metric series delivered to the collector.`;
          toast('Test export succeeded', 'ok');
        } else {
          testOut.textContent = `Export failed: ${r.error || 'unknown error'}`;
          toast('Test export failed — check the endpoint and that a collector is listening', 'error', 7000);
        }
        renderStatus();
      } catch (e) {
        testOut.textContent = `Export failed: ${e.message}`;
      } finally {
        testBtn.disabled = false;
      }
    };

    configPanel.appendChild(h('div', { class: 'form-row' },
      h('div', { class: 'field' },
        h('label', {}, enabledCb, ' Enable OTLP export'),
        h('span', { class: 'form-hint' }, 'Off by default — msb-ui never phones home')),
      h('div', { class: 'field' }, h('label', {}, 'Collector endpoint (OTLP/HTTP)'), endpointInput,
        h('span', { class: 'form-hint' }, 'Base URL; msb-ui POSTs to <endpoint>/v1/metrics'))));
    configPanel.appendChild(h('div', { class: 'form-row' },
      h('div', { class: 'field' }, h('label', {}, 'Service name'), serviceInput,
        h('span', { class: 'form-hint' }, 'Sent as the OTel resource attribute service.name')),
      h('div', { class: 'field' }, h('label', {}, 'Export interval (seconds)'), intervalInput,
        h('span', { class: 'form-hint' }, '5–3600; one poll of msb ls + msb metrics per cycle'))));

    // --- custom request headers (secrets: values are never logged; the audit
    // trail records only which header NAMES changed) ---
    let headerRows = Object.entries(cur.headers || {}).map(([k, v]) => ({ key: k, val: v }));
    const showHeadersCb = h('input', { type: 'checkbox' });
    const headerList = h('div', {});
    function renderHeaderRows() {
      headerList.innerHTML = '';
      if (!headerRows.length) {
        headerList.appendChild(h('div', { class: 'form-hint' }, 'No custom headers configured.'));
      }
      for (const row of headerRows) {
        const keyIn = h('input', {
          class: 'input mono', value: row.key, placeholder: 'Header name (e.g. api-key)',
          style: 'flex:2;min-width:120px',
          oninput: (ev) => { row.key = ev.target.value; },
        });
        const valIn = h('input', {
          class: 'input mono', type: showHeadersCb.checked ? 'text' : 'password',
          value: row.val, placeholder: 'value', style: 'flex:3;min-width:160px',
          oninput: (ev) => { row.val = ev.target.value; },
        });
        const rmBtn = h('button', { class: 'btn ghost sm', title: 'Remove header' }, 'Remove');
        rmBtn.onclick = () => { headerRows = headerRows.filter((r) => r !== row); renderHeaderRows(); };
        headerList.appendChild(h('div', { class: 'flex', style: 'margin-bottom:6px' }, keyIn, valIn, rmBtn));
      }
    }
    showHeadersCb.onchange = renderHeaderRows;
    const addHeaderBtn = h('button', { class: 'btn ghost sm' }, '+ Add header');
    addHeaderBtn.onclick = () => { headerRows.push({ key: '', val: '' }); renderHeaderRows(); };
    renderHeaderRows();
    configPanel.appendChild(h('div', { class: 'section' },
      h('div', { class: 'flex', style: 'justify-content:space-between;margin-bottom:6px' },
        h('label', { class: 'small', style: 'font-weight:600' }, 'Custom request headers'),
        h('div', { class: 'flex' },
          h('label', { class: 'small muted', style: 'display:flex;align-items:center;gap:4px' }, showHeadersCb, 'show'),
          addHeaderBtn)),
      headerList,
      h('span', { class: 'form-hint' },
        'Sent on every OTLP export request — for receivers that require auth / api-key / tenant headers. ' +
        'Values are stored locally in data/otel.json and are never written to the audit log or error messages; ' +
        'a blank value removes that header.')));

    configPanel.appendChild(h('div', { class: 'form-row' }, saveBtn, testBtn, testOut));
  }

  // --- status section ---
  function renderStatus() {
    const st = pollOtel.last;
    statusPanel.innerHTML = '';
    statusPanel.appendChild(h('div', { class: 'panel-title' }, 'Export status'));
    if (!st) {
      statusPanel.appendChild(h('p', { class: 'muted' }, 'Loading…'));
      return;
    }
    const cards = h('div', { class: 'card-grid' });
    const enabled = st.config.enabled;
    cards.appendChild(statCard('OTLP export', enabled ? 'Enabled' : 'Disabled', st.config.enabled ? `every ${st.config.intervalSeconds}s → ${st.config.endpoint}` : 'configure below to opt in'));
    cards.appendChild(statCard('Successful exports', String(st.status.exportedCount), st.status.lastSuccessAt ? `last ${timeAgo(st.status.lastSuccessAt)}` : 'none yet'));
    cards.appendChild(statCard('Failed exports', String(st.status.errorCount), st.status.lastError ? 'see error below' : ''));
    cards.appendChild(statCard('Sandboxes last cycle', String(st.status.lastSandboxCount), 'running sandboxes sampled'));
    cards.appendChild(statCard('Last payload', st.status.lastPayloadBytes ? fmtBytes(st.status.lastPayloadBytes) : '—', 'OTLP/JSON body size'));
    statusPanel.appendChild(cards);
    if (st.status.lastError) {
      statusPanel.appendChild(h('div', { class: 'callout warn section', html:
        `<strong>Last error:</strong> ${esc(st.status.lastError)}` +
        (st.status.lastSuccessAt ? ` <span class="muted">(last success ${esc(timeAgo(st.status.lastSuccessAt))})</span>` : '') }));
    }
  }

  renderStatus();

  // --- alert delivery panel (optional webhook + per-type toggles) ---
  const alertPanel = h('div', { class: 'panel section' });
  main.appendChild(alertPanel);
  main.appendChild(h('div', { class: 'callout info section', html:
    '<strong>Alerts with teeth:</strong> the server evaluates alert conditions (crashed sandboxes, blocked-operation spikes, ' +
    'resource pressure) every 60 seconds — but only runs the webhook cycle when a webhook is configured. ' +
    'Conditions are deduplicated: the same condition re-alerts at most every 30 minutes, and clears are forgotten so a recurrence re-fires. ' +
    'The webhook URL and header values are secrets: they live in <span class="inline-code">data/alerts.json</span> and are never written to the audit log or error messages. ' +
    'Separately, the <em>Logs &amp; Alerts</em> page offers desktop notifications via the browser Notification API — that one is opt-in per browser and independent of this webhook.' }));

  async function loadAlertPanel() {
    let ac = null;
    let aStatus = null;
    try {
      const r = await api('/api/alerts-config');
      ac = r.config; aStatus = r.status;
    } catch (e) {
      alertPanel.innerHTML = '';
      alertPanel.appendChild(h('div', { class: 'callout warn', html: `Could not load alert delivery config: ${esc(e.message)}` }));
      return;
    }

    function renderAlertForm() {
      alertPanel.innerHTML = '';
      alertPanel.appendChild(h('div', { class: 'panel-title' }, 'Alert delivery (webhook)'));
      const enabledCb = h('input', { type: 'checkbox', checked: ac.webhook.enabled });
      const urlInput = h('input', { class: 'input mono', value: ac.webhook.url, placeholder: 'https://hooks.example.com/alerts' });
      const crashedCb = h('input', { type: 'checkbox', checked: ac.types.crashed });
      const blockedCb = h('input', { type: 'checkbox', checked: ac.types.blocked });
      const resourcesCb = h('input', { type: 'checkbox', checked: ac.types.resources });
      const saveBtn = h('button', { class: 'btn primary' }, 'Save');
      const testBtn = h('button', { class: 'btn' }, 'Send test alert');
      const testOut = h('span', { class: 'form-hint' });

      saveBtn.onclick = async () => {
        saveBtn.disabled = true;
        try {
          const headers = {};
          for (const row of headerRows) {
            const k = row.key.trim();
            if (!k) continue;
            headers[k] = row.val.trim();
          }
          const r = await api('/api/alerts-config', {
            method: 'PUT',
            body: {
              webhook: { enabled: enabledCb.checked, url: urlInput.value.trim(), headers },
              types: { crashed: crashedCb.checked, blocked: blockedCb.checked, resources: resourcesCb.checked },
            },
          });
          ac = r.config; aStatus = r.status;
          headerRows = Object.entries(ac.webhook.headers || {}).map(([k, v]) => ({ key: k, val: v }));
          toast('Alert delivery config saved', 'ok');
          renderAlertForm();
        } catch (e) {
          toast(e.message, 'error');
        } finally {
          saveBtn.disabled = false;
        }
      };
      testBtn.onclick = async () => {
        testBtn.disabled = true;
        testOut.textContent = 'Delivering test alert…';
        try {
          const r = await api('/api/alerts/test', { method: 'POST' });
          if (r.ok) { testOut.textContent = 'Test alert delivered.'; toast('Test alert delivered', 'ok'); }
          else { testOut.textContent = `Delivery failed: ${r.error || 'unknown error'}`; toast('Test delivery failed — check the webhook URL and that the receiver is listening', 'error', 7000); }
          aStatus = (await api('/api/alerts-config')).status;
          renderAlertStatus();
        } catch (e) {
          testOut.textContent = `Delivery failed: ${e.message}`;
        } finally {
          testBtn.disabled = false;
        }
      };

      alertPanel.appendChild(h('div', { class: 'form-row' },
        h('div', { class: 'field' },
          h('label', {}, enabledCb, ' Enable webhook delivery'),
          h('span', { class: 'form-hint' }, 'Off by default — the 60s cycle only runs while enabled')),
        h('div', { class: 'field' }, h('label', {}, 'Webhook URL'), urlInput,
          h('span', { class: 'form-hint' }, 'POSTed as JSON: { source, ts, alerts: [{ key, severity, type, title, detail }] }'))));
      alertPanel.appendChild(h('div', { class: 'form-row' },
        h('div', { class: 'field' }, h('label', { class: 'small', style: 'font-weight:600' }, 'Alert types'),
          h('div', { class: 'flex', style: 'flex-direction:column;gap:6px;margin-top:6px' },
            h('label', { class: 'small' }, crashedCb, ' Crashed sandboxes'),
            h('label', { class: 'small' }, blockedCb, ' Blocked-operation spike (\u22655 in 1 h)'),
            h('label', { class: 'small' }, resourcesCb, ' Resource pressure (memory \u226580% or CPU \u226590%)')))));

      // header rows — same secret handling as the OTel editor
      let headerRows = Object.entries(ac.webhook.headers || {}).map(([k, v]) => ({ key: k, val: v }));
      const showHeadersCb = h('input', { type: 'checkbox' });
      const headerList = h('div', {});
      function renderHeaderRows() {
        headerList.innerHTML = '';
        if (!headerRows.length) {
          headerList.appendChild(h('div', { class: 'form-hint' }, 'No custom headers configured.'));
        }
        for (const row of headerRows) {
          const keyIn = h('input', { class: 'input mono', value: row.key, placeholder: 'Header name (e.g. Authorization)', style: 'flex:2;min-width:120px', oninput: (ev) => { row.key = ev.target.value; } });
          const valIn = h('input', { class: 'input mono', type: showHeadersCb.checked ? 'text' : 'password', value: row.val, placeholder: 'value', style: 'flex:3;min-width:160px', oninput: (ev) => { row.val = ev.target.value; } });
          const rmBtn = h('button', { class: 'btn ghost sm', title: 'Remove header' }, 'Remove');
          rmBtn.onclick = () => { headerRows = headerRows.filter((r) => r !== row); renderHeaderRows(); };
          headerList.appendChild(h('div', { class: 'flex', style: 'margin-bottom:6px' }, keyIn, valIn, rmBtn));
        }
      }
      showHeadersCb.onchange = renderHeaderRows;
      const addHeaderBtn = h('button', { class: 'btn ghost sm' }, '+ Add header');
      addHeaderBtn.onclick = () => { headerRows.push({ key: '', val: '' }); renderHeaderRows(); };
      renderHeaderRows();
      alertPanel.appendChild(h('div', { class: 'section' },
        h('div', { class: 'flex', style: 'justify-content:space-between;margin-bottom:6px' },
          h('label', { class: 'small', style: 'font-weight:600' }, 'Custom request headers'),
          h('div', { class: 'flex' },
            h('label', { class: 'small muted', style: 'display:flex;align-items:center;gap:4px' }, showHeadersCb, 'show'),
            addHeaderBtn)),
        headerList,
        h('span', { class: 'form-hint' },
          'Sent on every webhook POST \u2014 for receivers that require auth / api-key / tenant headers. ' +
          'Values are stored locally and are never written to the audit log or error messages; a blank value removes that header.')));

      alertPanel.appendChild(h('div', { class: 'form-row' }, saveBtn, testBtn, testOut));

      const statusWrap = h('div', { class: 'section' });
      alertPanel.appendChild(statusWrap);
      function renderAlertStatus() {
        statusWrap.innerHTML = '';
        if (!aStatus) return;
        statusWrap.appendChild(h('div', { class: 'flex', style: 'flex-wrap:wrap;gap:14px' },
          h('span', { class: 'small muted' }, aStatus.webhookEnabled ? 'Webhook active' : 'Webhook inactive'),
          h('span', { class: 'small muted' }, `Delivered: ${aStatus.dispatchedCount}`),
          aStatus.lastDispatchAt ? h('span', { class: 'small muted' }, `Last: ${timeAgo(new Date(aStatus.lastDispatchAt))}`) : null,
          aStatus.lastEvalAt ? h('span', { class: 'small muted' }, `Last eval: ${timeAgo(new Date(aStatus.lastEvalAt))}`) : null,
          h('span', { class: 'small muted' }, `Active conditions: ${aStatus.activeConditions}`)));
        if (aStatus.lastError) {
          statusWrap.appendChild(h('div', { class: 'callout warn section', html: `<strong>Last delivery error:</strong> ${esc(aStatus.lastError)}` }));
        }
      }
      renderAlertStatus();
    }

    renderAlertForm();
  }
  loadAlertPanel();

  // --- state backup & restore panel ---
  const backupPanel = h('div', { class: 'panel section' });
  main.appendChild(backupPanel);
  function renderBackupPanel() {
    backupPanel.innerHTML = '';
    backupPanel.appendChild(h('div', { class: 'panel-title' }, 'State backup & restore'));
    backupPanel.appendChild(h('div', { class: 'small muted', style: 'margin-bottom:10px' },
      'Export everything this UI stores — policies, sandbox bindings, net policies, templates, schedules, and OTel/alert config — as one JSON file. ' +
      'Secrets (webhook URL, header values) are redacted from exports and restored exports never overwrite live secrets. Registry credentials live in the OS credential store and are never included. The audit log is excluded unless you ask for it.'));
    const includeAuditCb = h('input', { type: 'checkbox' });
    const msg = h('div');
    const exportBtn = h('button', {
      class: 'btn',
      onclick: async () => {
        exportBtn.disabled = true;
        try {
          const doc = await api('/api/state-backup' + (includeAuditCb.checked ? '?audit=1' : ''));
          const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
          downloadBlob(new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' }), `msb-ui-state-${stamp}.json`);
          toast('State backup downloaded', 'ok');
        } catch (e) {
          msg.innerHTML = '';
          msg.appendChild(h('div', { class: 'msg error' }, esc(e.message)));
        } finally {
          exportBtn.disabled = false;
        }
      },
    }, 'Download backup');
    const fileInput = h('input', { type: 'file', accept: '.json,application/json', style: 'display:none' });
    const importBtn = h('button', { class: 'btn danger', onclick: () => fileInput.click() }, 'Restore from file…');
    backupPanel.appendChild(h('div', { class: 'form-row', style: 'align-items:center' },
      h('div', { class: 'field' }, h('label', {}, includeAuditCb, ' Include audit log in export')),
      h('div', { class: 'flex', style: 'gap:8px;align-items:center' }, exportBtn, importBtn),
    ));
    fileInput.addEventListener('change', async () => {
      const file = fileInput.files[0];
      fileInput.value = '';
      if (!file) return;
      msg.innerHTML = '';
      let doc;
      try {
        doc = JSON.parse(await file.text());
      } catch {
        msg.appendChild(h('div', { class: 'msg error' }, 'That file is not valid JSON.'));
        return;
      }
      if (doc.msbUiBackup !== 1 || !doc.files || typeof doc.files !== 'object') {
        msg.appendChild(h('div', { class: 'msg error' }, 'Not an msb-ui state backup (missing msbUiBackup marker).'));
        return;
      }
      const names = Object.keys(doc.files);
      const btn = importBtn;
      confirmAction(btn, `Replace local state with this backup (${names.length} file${names.length === 1 ? '' : 's'}, exported ${doc.exportedAt || '?'})?`, async () => {
        try {
          const r = await api('/api/state-backup/restore', { method: 'POST', body: { files: doc.files, audit: Array.isArray(doc.audit) ? doc.audit : undefined } });
          toast(`Restored: ${r.applied.join(', ')}`, 'ok', 8000);
          msg.innerHTML = '';
        } catch (e) {
          msg.innerHTML = '';
          msg.appendChild(h('div', { class: 'msg error' }, esc(e.message)));
        }
      });
    });
    backupPanel.appendChild(msg);
  }
  renderBackupPanel();

  (async () => {
    try {
      const r = await api('/api/otel');
      cur = r.config;
      pollOtel.last = r;
      renderConfigForm();
      renderStatus();
    } catch (e) {
      statusPanel.innerHTML = '';
      statusPanel.appendChild(h('div', { class: 'callout warn', html: `Could not load telemetry config: ${esc(e.message)}` }));
    }
  })();

  viewTimer = setInterval(() => pollOtel(), 5000);

  function pollOtel() {
    api('/api/otel').then((r) => {
      pollOtel.last = r;
      cur = r.config;
      renderStatus();
    }).catch(() => {});
  }
}

// ================================================================
//  Usage & egress — analytics derived from the audit log
// ================================================================

const usageState = { window: '24h', drill: null }; // drill: { kind:'tool'|'domain', value }

// Pull the guest command out of an "exec in <name>" audit entry's args.
// Server stores: ['exec', name, '--no-tty', '--', ...tokens] (or sh -c form).
function execCommandFromEntry(e) {
  const args = e.args || [];
  const i = args.indexOf('--');
  if (i === -1) return null;
  let rest = args.slice(i + 1);
  if ((rest[0] === 'sh' || rest[0] === 'bash') && rest[1] === '-c') rest = rest.slice(2);
  const cmd = rest.join(' ').trim();
  return cmd || null;
}

// Best-effort tool name: first token, basename (no path), lowercased.
function normToolName(cmd) {
  const t = (cmd || '').trim().split(/\s+/)[0] || '';
  const base = t.split('/').pop() || t;
  return base.toLowerCase();
}

const FILE_TLDS = new Set(['txt', 'log', 'json', 'py', 'sh', 'conf', 'cfg', 'csv', 'yaml', 'yml', 'md', 'xml', 'html', 'js', 'ts', 'c', 'h', 'deb', 'rpm', 'gz', 'zip', 'tar', 'bz2', 'xz', '7z', 'png', 'jpg', 'pdf', 'so', 'a', 'o', 'bin', 'exe', 'lock', 'env', 'ini', 'toml']);

// Best-effort domain extraction from a command line: URLs first, then
// bare hostname-looking tokens (skipping obvious file names).
function extractDomains(cmd) {
  const out = new Set();
  if (!cmd) return [...out];
  const urlRe = /https?:\/\/([A-Za-z0-9.-]+\.[A-Za-z]{2,})/gi;
  let m;
  while ((m = urlRe.exec(cmd))) out.add(m[1].toLowerCase());
  for (const tok of cmd.trim().split(/\s+/)) {
    if (tok.startsWith('-')) continue;
    const t = tok.replace(/^['"]|['"]$/g, '');
    if (!/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(t)) continue;
    const parts = t.split('.');
    const tld = parts[parts.length - 1].toLowerCase();
    if (FILE_TLDS.has(tld) || tld.length < 2) continue;
    out.add(t.toLowerCase());
  }
  return [...out];
}

const NET_FAIL_RE = /not allowed|denied|blocked|resolve|name or service not known|network is unreachable|connection refused|timed?\s?out|unreachable|no route to host/i;

function computeUsage(entries, windowMs) {
  const cutoff = Date.now() - windowMs;
  const inWin = entries.filter((e) => windowMs === Infinity || new Date(e.ts).getTime() >= cutoff);

  const tools = new Map(); // tool -> { count, failCount, sandboxes:Set, last, sample }
  const egress = new Map(); // domain -> { count, blocked, failed, sandboxes:Set, last }

  for (const e of inWin) {
    let mE;
    if ((mE = /^exec in (\S+)$/.exec(e.action))) {
      const name = mE[1];
      const cmd = execCommandFromEntry(e);
      if (!cmd) continue;
      const tool = normToolName(cmd);
      if (!tool) continue;
      const t = tools.get(tool) || { count: 0, failCount: 0, sandboxes: new Set(), last: 0, sample: cmd };
      t.count += 1;
      if (!e.ok) t.failCount += 1;
      t.sandboxes.add(name);
      const ts = new Date(e.ts).getTime();
      if (ts > t.last) { t.last = ts; t.sample = cmd; }
      tools.set(tool, t);
      // A failed exec whose stderr looks like a network problem is also an
      // egress signal (e.g. a domain denied by the sandbox network policy).
      if (!e.ok && NET_FAIL_RE.test(e.stderr || '')) {
        for (const d of extractDomains(cmd)) {
          const g = egress.get(d) || { count: 0, blocked: 0, failed: 0, sandboxes: new Set(), last: 0 };
          g.count += 1;
          g.failed += 1;
          g.sandboxes.add(name);
          if (ts > g.last) g.last = ts;
          egress.set(d, g);
        }
      }
    } else if ((mE = /^exec blocked in (\S+)$/.exec(e.action))) {
      const name = mE[1];
      const cmd = String((e.args || [])[1] || '');
      for (const d of extractDomains(cmd)) {
        const g = egress.get(d) || { count: 0, blocked: 0, failed: 0, sandboxes: new Set(), last: 0 };
        g.count += 1;
        g.blocked += 1;
        g.sandboxes.add(name);
        const ts = new Date(e.ts).getTime();
        if (ts > g.last) g.last = ts;
        egress.set(d, g);
      }
    }
  }

  const topTools = [...tools.entries()].sort((a, b) => b[1].count - a[1].count || b[1].last - a[1].last).slice(0, 15);
  const topEgress = [...egress.entries()].sort((a, b) => b[1].count - a[1].count || b[1].last - a[1].last).slice(0, 15);
  return { topTools, topEgress, total: inWin.length };
}

function renderUsage(main) {
  main.appendChild(viewHeader('Usage & egress', 'analytics derived from the audit log',
    h('button', { class: 'btn', onclick: () => pollAudit() }, icon('refresh'), 'Refresh')));

  const windowSel = h('select', {
    class: 'input', style: 'width:auto',
    onchange: (ev) => { usageState.window = ev.target.value; usageState.drill = null; renderUsageBody(); },
  },
    h('option', { value: '24h', selected: usageState.window === '24h' }, 'Last 24 hours'),
    h('option', { value: '7d', selected: usageState.window === '7d' }, 'Last 7 days'),
    h('option', { value: 'all', selected: usageState.window === 'all' }, 'All time'),
  );
  main.appendChild(h('div', { class: 'flex', style: 'gap:8px;margin-bottom:12px;align-items:center' },
    h('span', { class: 'small muted' }, 'Window'), windowSel));

  const body = h('div', { id: 'usage-body' });
  main.appendChild(body);
  renderUsageBody();

  viewTimer = setInterval(pollAudit, 10000);
  pollAudit();
}

function renderUsageBody() {
  const body = $('#usage-body');
  if (!body) return;
  body.innerHTML = '';
  const entries = state.auditEntries || [];
  const windowMs = usageState.window === '24h' ? 86400e3 : usageState.window === '7d' ? 7 * 86400e3 : Infinity;
  const { topTools, topEgress, total } = computeUsage(entries, windowMs);

  // --- drill-down section (renders above the tables) ---
  if (usageState.drill) {
    body.appendChild(renderUsageDrill(entries, windowMs));
  }

  // --- most-run commands ---
  const toolsPanel = h('div', { class: 'panel' },
    h('div', { class: 'panel-title' }, 'Most-run commands'),
    h('div', { class: 'small muted', style: 'margin-bottom:10px' },
      `Guest commands run through the console, normalised to their first token (${total} audit entries in window). Click a row to see the underlying audit entries.`),
  );
  if (!topTools.length) {
    toolsPanel.appendChild(h('div', { class: 'empty-state' }, 'No console commands in this window yet — run something from a sandbox\u2019s Console tab.'));
  } else {
    const max = topTools[0][1].count;
    toolsPanel.appendChild(h('table', { class: 'table' },
      h('thead', {}, h('tr', {},
        h('th', {}, '#'), h('th', {}, 'Command'), h('th', {}, 'Runs'), h('th', {}, 'Sandboxes'), h('th', {}, 'Failed'), h('th', {}, 'Last run'))),
      h('tbody', {}, topTools.map(([tool, t], i) => h('tr', {
        style: 'cursor:pointer', title: `Latest: ${t.sample}`,
        onclick: () => { usageState.drill = { kind: 'tool', value: tool }; renderUsageBody(); },
      },
        h('td', { class: 'faint' }, String(i + 1)),
        h('td', {}, h('span', { class: 'inline-code' }, esc(tool))),
        h('td', {}, h('div', { class: 'flex', style: 'align-items:center;gap:8px' },
          h('span', {}, String(t.count)),
          h('div', { style: `flex:1;max-width:120px;height:6px;background:var(--bg-3);border-radius:3px` },
            h('div', { style: `height:6px;border-radius:3px;background:var(--accent);opacity:.7;width:${Math.max(4, Math.round((t.count / max) * 100))}%` })))),
        h('td', { class: 'small muted' }, [...t.sandboxes].join(', ')),
        h('td', {}, t.failCount ? h('span', { class: 'pill warn' }, String(t.failCount)) : h('span', { class: 'faint' }, '—')),
        h('td', { class: 'nowrap faint' }, timeAgo(new Date(t.last).toISOString())),
      ))),
    ));
  }
  body.appendChild(toolsPanel);

  // --- top egress domains ---
  const egressPanel = h('div', { class: 'panel section' },
    h('div', { class: 'panel-title' }, 'Top egress domains'),
    h('div', { class: 'small muted', style: 'margin-bottom:10px' },
      'Best-effort extraction from audit entries: commands blocked by policy tool rules, and commands that failed with network errors. ' +
      'Egress denials inside a sandbox are enforced at its network stack and are not individually logged, so this view does not claim to be a full request log — allowed traffic is invisible here.'),
  );
  if (!topEgress.length) {
    egressPanel.appendChild(h('div', { class: 'empty-state' }, 'No blocked or network-failed commands in this window.'));
  } else {
    const max = topEgress[0][1].count;
    egressPanel.appendChild(h('table', { class: 'table' },
      h('thead', {}, h('tr', {},
        h('th', {}, '#'), h('th', {}, 'Domain'), h('th', {}, 'Signals'), h('th', {}, 'Kind'), h('th', {}, 'Sandboxes'), h('th', {}, 'Last seen'))),
      h('tbody', {}, topEgress.map(([dom, g], i) => h('tr', {
        style: 'cursor:pointer',
        onclick: () => { usageState.drill = { kind: 'domain', value: dom }; renderUsageBody(); },
      },
        h('td', { class: 'faint' }, String(i + 1)),
        h('td', {}, h('span', { class: 'inline-code' }, esc(dom))),
        h('td', {}, h('div', { class: 'flex', style: 'align-items:center;gap:8px' },
          h('span', {}, String(g.count)),
          h('div', { style: 'flex:1;max-width:120px;height:6px;background:var(--bg-3);border-radius:3px' },
            h('div', { style: `height:6px;border-radius:3px;background:var(--red);opacity:.7;width:${Math.max(4, Math.round((g.count / max) * 100))}%` })))),
        h('td', {}, h('span', { class: g.blocked ? 'pill danger' : 'pill warn' }, g.blocked ? 'policy-blocked' : 'network-failed')),
        h('td', { class: 'small muted' }, [...g.sandboxes].join(', ')),
        h('td', { class: 'nowrap faint' }, timeAgo(new Date(g.last).toISOString())),
      ))),
    ));
  }
  body.appendChild(egressPanel);
}

function renderUsageDrill(entries, windowMs) {
  const { kind, value } = usageState.drill;
  const cutoff = Date.now() - windowMs;
  const match = (e) => {
    if (windowMs !== Infinity && new Date(e.ts).getTime() < cutoff) return false;
    if (!/^exec (in|blocked in) \S+$/.test(e.action)) return false;
    const cmd = /^exec blocked in /.test(e.action)
      ? String((e.args || [])[1] || '')
      : (execCommandFromEntry(e) || '');
    if (kind === 'tool') return normToolName(cmd) === value;
    return extractDomains(cmd).includes(value);
  };
  const rows = entries.filter(match).slice(0, 100);
  return h('div', { class: 'panel', style: 'margin-bottom:12px' },
    h('div', { class: 'panel-title' },
      `Audit entries: ${kind === 'tool' ? 'command' : 'domain'} ${value}`,
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn ghost sm', onclick: () => { usageState.drill = null; renderUsageBody(); } }, 'Clear')),
    rows.length
      ? h('table', { class: 'table' },
          h('thead', {}, h('tr', {}, h('th', {}, 'Time'), h('th', {}, 'Result'), h('th', {}, 'Action'), h('th', {}, 'Detail'))),
          h('tbody', {}, rows.map((e) => h('tr', {},
            h('td', { class: 'nowrap faint' }, timeHM(new Date(e.ts))),
            h('td', {}, e.ok ? h('span', { class: 'pill running' }, 'ok')
              : /blocked/i.test(e.action) ? h('span', { class: 'pill danger' }, 'blocked')
              : h('span', { class: 'pill crashed' }, `exit ${e.exitCode ?? '?'}`)),
            h('td', { class: 'mono small' }, esc(e.action)),
            h('td', { class: 'mono small audit-args', title: esc(String(e.stderr || '')) }, esc((e.args || []).join(' '))),
          ))),
        )
      : h('div', { class: 'empty-state' }, 'No matching entries.'),
  );
}

function codeBlock(text) {
  return h('div', { class: 'code-block' }, text);
}

function guideToc(items) {
  return h('div', { class: 'guide-toc' }, items.map(([id, label]) =>
    h('a', { href: `#${id}`, onclick: (e) => {
      e.preventDefault();
      const el = document.getElementById(id);
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } }, label),
  ));
}

// ================================================================
//  Quotas view (configured limits vs live usage)
// ================================================================

// inspect costs a CLI call per sandbox; cache the resource config + storage briefly.
const quotaInspectCache = {}; // name -> { resources, storage, ts }
const QUOTA_CFG_TTL = 60000;

async function getQuotaCache(name) {
  const hit = quotaInspectCache[name];
  if (hit && Date.now() - hit.ts < QUOTA_CFG_TTL) return hit;
  try {
    const d = await api(`/api/sandboxes/${encodeURIComponent(name)}/inspect`);
    const entry = { resources: d.inspect?.config?.resources || null, storage: d.inspect?.storage || null, ts: Date.now() };
    quotaInspectCache[name] = entry;
    return entry;
  } catch {
    if (hit) return hit; // stale is better than nothing
    return { resources: null, storage: null };
  }
}

function getQuotaConfig(name) {
  return getQuotaCache(name).then((e) => e.resources);
}

function fmtDuration(secs) {
  if (secs == null || !isFinite(secs)) return null;
  const s = Math.floor(secs);
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

// Time until a future timestamp ("in 3h 12m"), for scheduled next-run display.
function fmtUntil(ts) {
  if (!ts) return '—';
  const s = Math.max(0, Math.floor((ts - Date.now()) / 1000));
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  if (d) return `in ${d}d ${h}h`;
  if (h) return `in ${h}h ${m}m`;
  return `in ${m}m`;
}

function fmtMemMib(mib) {
  if (mib == null) return null;
  return mib >= 1024 ? `${(mib / 1024).toFixed(mib % 1024 ? 1 : 0)} GiB` : `${mib} MiB`;
}

function quotaBar(usedFrac, label) {
  const frac = usedFrac == null || !isFinite(usedFrac) ? null : Math.max(0, usedFrac);
  const pct = frac == null ? 0 : Math.min(100, frac * 100);
  const cls = frac == null ? '' : pct >= 90 ? ' danger' : pct >= 75 ? ' warn' : '';
  return h('div', { class: 'quota-cell' },
    h('div', { class: 'quota-bar' + cls }, h('div', { class: 'quota-fill' + cls, style: `width:${pct.toFixed(1)}%` })),
    h('span', { class: 'quota-label muted small' }, label),
  );
}

function renderQuotas(main) {
  main.appendChild(viewHeader('Quotas', 'configured resource limits vs live usage',
    h('button', { class: 'btn', onclick: () => refreshQuotas() }, icon('refresh'), 'Refresh'),
  ));
  main.appendChild(h('div', { class: 'msg info small', style: 'margin-bottom:12px' },
    'Limits are read from the live microVM config (', h('span', { class: 'mono' }, 'msb inspect'),
    ') — the real enforced values, not just what a policy intended. Usage comes from ',
    h('span', { class: 'mono' }, 'msb metrics'),
    ' for running sandboxes; stopped and crashed sandboxes report no usage because msb only exposes metrics for running ones. ',
    'Uptime is the current run only — msb keeps no restart history, so cumulative uptime cannot be computed honestly. ',
    'Disk is the logical size of each sandbox\u2019s persisted directory (retained after stop).',
  ));
  main.appendChild(h('div', { id: 'quota-body' }));
  refreshQuotas();
  viewTimer = setInterval(refreshQuotas, 10000);
}

async function refreshQuotas() {
  const wrap = $('#quota-body');
  if (!wrap) return; // view switched away
  const list = state.sandboxes || [];
  if (!list.length) {
    wrap.innerHTML = '';
    wrap.appendChild(h('div', { class: 'empty' },
      h('div', { class: 'big' }, '◻'),
      'No sandboxes yet. Create one to see its configured limits and live usage side by side.',
    ));
    return;
  }

  // Gather per-sandbox config + (for running) live metrics in parallel.
  const rows = await Promise.all(list.map(async (sb) => {
    const name = sbName(sb);
    const running = isRunning(sb);
    const [qc, metricsD] = await Promise.all([
      getQuotaCache(name),
      running ? api(`/api/sandboxes/${encodeURIComponent(name)}/metrics`).then((d) => d.metrics).catch(() => null) : Promise.resolve(null),
    ]);
    return { sb, name, running, resources: qc.resources, storage: qc.storage, metrics: metricsD };
  }));

  // Fleet summary strip (running sandboxes only — honest about scope).
  const runningRows = rows.filter((r) => r.running && r.metrics);
  const totLimitMib = runningRows.reduce((a, r) => a + (num(r.metrics.memory_limit_bytes) || 0) / 1048576, 0);
  const totUsedMib = runningRows.reduce((a, r) => a + (num(r.metrics.memory_bytes) || 0) / 1048576, 0);
  const totCpus = runningRows.reduce((a, r) => a + (num(r.resources?.cpus) || num(r.metrics.cpus) || 0), 0);
  // Disk footprint: logical bytes of each sandbox's persisted directory (reported for
  // stopped/crashed too — data is retained) + deduped image-cache bytes.
  const seenDig = new Set(); let imgBytes = 0;
  for (const im of state.images || []) {
    const dig = pick(im, 'digest');
    if (dig && seenDig.has(dig)) continue;
    if (dig) seenDig.add(dig);
    imgBytes += Number(pick(im, 'size_bytes')) || 0;
  }
  const sbDisk = rows.reduce((a, r) => a + (num(r.storage?.logical_bytes) || 0), 0);
  wrap.innerHTML = '';
  wrap.appendChild(h('div', { class: 'card-grid dash-grid', style: 'margin-bottom:12px' },
    h('div', { class: 'card' },
      h('div', { class: 'label' }, 'Memory (running)'),
      h('div', { class: 'value' }, runningRows.length ? `${fmtMemMib(Math.round(totUsedMib))} / ${fmtMemMib(Math.round(totLimitMib))}` : '—'),
      quotaBar(totLimitMib ? totUsedMib / totLimitMib : null, runningRows.length ? `${Math.round(totLimitMib ? (totUsedMib / totLimitMib) * 100 : 0)}% of configured` : 'no running sandboxes'),
    ),
    h('div', { class: 'card' },
      h('div', { class: 'label' }, 'vCPUs (running)'),
      h('div', { class: 'value' }, runningRows.length ? String(totCpus) : '—'),
      h('div', { class: 'hint' }, runningRows.length ? `across ${runningRows.length} running sandbox${runningRows.length === 1 ? '' : 'es'}` : 'start a sandbox to see totals'),
    ),
    h('div', { class: 'card' },
      h('div', { class: 'label' }, 'Sandbox disk'),
      h('div', { class: 'value' }, fmtBytes(sbDisk)),
      h('div', { class: 'hint' }, 'logical size of persisted sandbox dirs (retained after stop)'),
    ),
    h('div', { class: 'card' },
      h('div', { class: 'label' }, 'Image cache'),
      h('div', { class: 'value' }, fmtBytes(imgBytes)),
      h('div', { class: 'hint' }, `${(state.images || []).length} image${(state.images || []).length === 1 ? '' : 's'}, deduped by digest`),
    ),
  ));

  const table = h('table', { class: 'table' });
  table.appendChild(h('thead', {}, h('tr', {},
    h('th', {}, 'Sandbox'),
    h('th', {}, 'vCPU'),
    h('th', { style: 'min-width:160px' }, 'CPU usage'),
    h('th', {}, 'Memory limit'),
    h('th', { style: 'min-width:200px' }, 'Memory usage'),
    h('th', {}, 'Uptime'),
    h('th', {}, 'Disk'),
    h('th', {}, 'Limits from'),
  )));
  const tbody = h('tbody');
  for (const { sb, name, running, resources, storage, metrics } of rows) {
    const cfgCpus = resources ? num(resources.cpus) : null;
    const maxCpus = resources ? num(resources.max_cpus) : null;
    const cfgMemMib = resources ? num(resources.memory_mib) : null;
    const maxMemMib = resources ? num(resources.max_memory_mib) : null;
    const memUsed = metrics ? num(metrics.memory_bytes) : null;
    const memLimit = metrics ? (num(metrics.memory_limit_bytes) != null ? num(metrics.memory_limit_bytes) / 1048576 : cfgMemMib) : null;
    const cpuPct = metrics ? num(metrics.cpu_percent) : null;
    const binding = state.bindings && state.bindings[name];
    const upSecs = running && metrics ? num(metrics.uptime_secs) : null;
    const diskBytes = num(storage?.logical_bytes);
    tbody.appendChild(h('tr', {},
      h('td', {},
        h('a', { href: '#', onclick: (e) => { e.preventDefault(); openDrawer(name, 'overview'); } }, esc(name)),
        h('div', {}, statusPill(sbStatus(sb))),
      ),
      h('td', {},
        cfgCpus != null ? h('span', { class: 'mono' }, `${cfgCpus}${maxCpus != null && maxCpus !== cfgCpus ? ` (max ${maxCpus})` : ''}`) : h('span', { class: 'faint' }, 'not reported by msb'),
      ),
      h('td', {}, running && cpuPct != null
        ? quotaBar(cpuPct / 100, `${cpuPct.toFixed(1)}% of ${cfgCpus != null ? cfgCpus + ' vCPU' : 'limit'}`)
        : h('span', { class: 'faint small' }, running ? 'no metrics yet' : 'not reported while stopped'),
      ),
      h('td', {},
        cfgMemMib != null
          ? h('span', { class: 'mono' }, `${fmtMemMib(cfgMemMib)}${maxMemMib != null && maxMemMib !== cfgMemMib ? ` (max ${fmtMemMib(maxMemMib)})` : ''}`)
          : h('span', { class: 'faint' }, 'not reported by msb'),
      ),
      h('td', {}, running && memUsed != null && memLimit
        ? quotaBar(memUsed / memLimit, `${fmtBytes(memUsed)} / ${fmtBytes(memLimit * 1048576)}`)
        : h('span', { class: 'faint small' }, running ? 'no metrics yet' : 'not reported while stopped'),
      ),
      h('td', {}, upSecs != null
        ? h('span', { class: 'mono', title: 'current run uptime (msb metrics uptime_secs)' }, fmtDuration(upSecs) || '—')
        : h('span', { class: 'faint small', title: 'msb only reports uptime for running sandboxes' }, 'not reported'),
      ),
      h('td', {}, diskBytes != null
        ? h('span', { class: 'mono', title: 'logical size of the persisted sandbox directory' }, fmtBytes(diskBytes))
        : h('span', { class: 'faint small' }, 'not reported'),
      ),
      h('td', {}, binding
        ? h('a', { href: '#', class: 'small', onclick: (e) => { e.preventDefault(); setView('policies'); } }, esc(binding.policyId))
        : h('span', { class: 'muted small' }, 'create-time flags'),
      ),
    ));
  }
  table.appendChild(tbody);
  wrap.appendChild(h('div', { class: 'panel' }, table));
}

// ================================================================
//  Jobs view (scheduled automations)
// ================================================================

// Set when arriving from a sandbox row's "Schedule…" action; consumed by renderJobs.
let pendingScheduleTarget = null;

function scheduleTargetLabel(s) {
  if (s.action === 'cleanup') return 'crashed sandboxes';
  return `${s.action} → ${s.sandbox}${s.action === 'snapshot' && s.group ? ` (group ${s.group})` : ''}`;
}

function scheduleDescribe(s) {
  if (s.everyMinutes) return `every ${num(s.everyMinutes)} min`;
  return `daily ${esc(String(s.atTime || '?'))}`;
}

function renderJobs(main) {
  main.appendChild(viewHeader('Jobs', 'recurring scheduled actions',
    h('button', { class: 'btn', onclick: () => refreshJobs() }, icon('refresh'), 'Refresh'),
  ));
  main.appendChild(h('div', { class: 'msg info small', style: 'margin-bottom:12px' },
    'Jobs run inside the msb-ui server process — they only fire while this server is running. ',
    'Runs missed while the server was down are skipped, never replayed. Each run is audit-logged and shows in ',
    h('a', { href: '#', onclick: (e) => { e.preventDefault(); setView('logs'); } }, 'Logs & Alerts'), ' under a ',
    h('span', { class: 'mono' }, 'scheduled …'), ' action.',
  ));
  main.appendChild(h('div', { id: 'jobs-new' }));
  main.appendChild(h('div', { id: 'jobs-body' }));
  refreshJobs();
  viewTimer = setInterval(refreshJobs, 10000);
}

function renderNewJobForm(wrap, prefill) {
  wrap.innerHTML = '';
  const actionSel = h('select', { class: 'input' },
    h('option', { value: 'start' }, 'Start sandbox'),
    h('option', { value: 'stop' }, 'Stop sandbox'),
    h('option', { value: 'snapshot' }, 'Snapshot sandbox'),
    h('option', { value: 'cleanup' }, 'Clean up crashed sandboxes'),
  );
  const sbSel = h('select', { class: 'input' });
  const groupInput = h('input', { class: 'input mono', placeholder: 'snapshot group (optional)' });
  const dailyInput = h('input', { class: 'input', type: 'time', value: '08:00', style: 'width:110px' });
  const intervalInput = h('input', { class: 'input', type: 'number', min: '1', max: '10080', value: '60', style: 'width:90px' });
  const schedMode = h('select', { class: 'input' },
    h('option', { value: 'daily' }, 'Daily at'),
    h('option', { value: 'interval' }, 'Every N minutes'),
  );
  const idInput = h('input', { class: 'input mono', placeholder: 'job-id' });
  const labelInput = h('input', { class: 'input', placeholder: 'label (optional)' });
  let idTouched = false;
  idInput.addEventListener('input', () => { idTouched = true; });

  function refreshTargets() {
    const cur = sbSel.value;
    sbSel.innerHTML = '';
    for (const sb of state.sandboxes || []) {
      sbSel.appendChild(h('option', { value: sbName(sb) }, `${sbName(sb)} (${sbStatus(sb) || '?'})`));
    }
    if (cur && [...sbSel.options].some((o) => o.value === cur)) sbSel.value = cur;
  }
  function syncVisibility() {
    const act = actionSel.value;
    sbField.classList.toggle('hidden', act === 'cleanup');
    groupField.classList.toggle('hidden', act !== 'snapshot');
    if (!idTouched) {
      idInput.value = act === 'cleanup' ? 'cleanup-crashed' : `${act}-${sbSel.value || 'sandbox'}`.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/-+$/g, '').slice(0, 64);
    }
  }
  const sbField = h('label', { class: 'field' }, h('span', { class: 'faint small' }, 'Sandbox'), sbSel);
  const groupField = h('label', { class: 'field' }, h('span', { class: 'faint small' }, 'Snapshot group'), groupInput);
  const schedField = h('label', { class: 'field' }, h('span', { class: 'faint small' }, 'Schedule'), h('div', { class: 'flex', style: 'gap:6px' }, schedMode, dailyInput, intervalInput));
  const idField = h('label', { class: 'field' }, h('span', { class: 'faint small' }, 'Job id'), idInput);
  const labelField = h('label', { class: 'field' }, h('span', { class: 'faint small' }, 'Label'), labelInput);
  const actField = h('label', { class: 'field' }, h('span', { class: 'faint small' }, 'Action'), actionSel);
  actionSel.addEventListener('change', syncVisibility);
  sbSel.addEventListener('change', syncVisibility);
  refreshTargets();
  if (prefill) {
    actionSel.value = prefill.action || 'start';
    if (prefill.sandbox) sbSel.value = prefill.sandbox;
    if (prefill.id) { idInput.value = prefill.id; idTouched = true; }
  }
  syncVisibility();

  async function createJob() {
    const act = actionSel.value;
    const body = {
      id: idInput.value.trim().toLowerCase(),
      action: act,
      enabled: true,
    };
    if (act !== 'cleanup') body.sandbox = sbSel.value;
    if (act === 'snapshot' && groupInput.value.trim()) body.group = groupInput.value.trim();
    if (schedMode.value === 'interval') body.everyMinutes = Number(intervalInput.value);
    else body.atTime = dailyInput.value;
    if (labelInput.value.trim()) body.label = labelInput.value.trim();
    try {
      const r = await api('/api/schedules', { method: 'POST', body });
      toast(`Job ${r.schedule.id} created — next run ${new Date(r.schedule.nextRun).toLocaleString()}`, 'ok');
      refreshJobs();
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  wrap.appendChild(h('div', { class: 'panel section' },
    h('div', { class: 'panel-title' }, 'New job'),
    h('div', { class: 'flex wrap', style: 'gap:10px;align-items:end;margin-top:8px' },
      actField, sbField, groupField, schedField, idField, labelField,
      h('button', { class: 'btn primary', onclick: createJob }, '+ Create job'),
    ),
  ));
}

async function refreshJobs() {
  const newWrap = $('#jobs-new');
  const wrap = $('#jobs-body');
  if (!wrap) return; // view switched away
  if (newWrap) renderNewJobForm(newWrap, pendingScheduleTarget);
  pendingScheduleTarget = null;
  let data;
  try {
    data = await api('/api/schedules');
  } catch (e) {
    wrap.innerHTML = '';
    wrap.appendChild(h('div', { class: 'msg error' }, esc(e.message)));
    return;
  }
  const list = data.schedules || [];
  wrap.innerHTML = '';
  if (!list.length) {
    wrap.appendChild(h('div', { class: 'empty' },
      h('div', { class: 'big' }, '◷'),
      'No jobs yet. Schedule recurring starts/stops, nightly snapshots, or an hourly crashed-sandbox cleanup above.',
    ));
    return;
  }
  const table = h('table', { class: 'table' });
  table.appendChild(h('thead', {}, h('tr', {},
    h('th', {}, 'Job'),
    h('th', {}, 'Action'),
    h('th', {}, 'Schedule'),
    h('th', {}, 'Next run'),
    h('th', {}, 'Last run'),
    h('th', {}, 'Status'),
    h('th', { style: 'text-align:right' }, 'Actions'),
  )));
  const tbody = h('tbody');
  for (const s of list) {
    const lr = s.lastRun;
    tbody.appendChild(h('tr', {},
      h('td', {},
        h('span', { class: 'mono' }, esc(s.id)),
        s.label ? h('div', { class: 'faint small' }, esc(s.label)) : null,
      ),
      h('td', {}, esc(scheduleTargetLabel(s))),
      h('td', {}, h('span', { class: 'mono small' }, esc(scheduleDescribe(s)))),
      h('td', {}, s.enabled
        ? h('span', { title: new Date(s.nextRun).toLocaleString() }, fmtUntil(s.nextRun), ' · ', new Date(s.nextRun).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))
        : h('span', { class: 'faint' }, 'paused')),
      h('td', {}, lr
        ? h('span', { title: esc(String(lr.detail || '')) },
            h('span', { class: 'pill small ' + (lr.ok ? 'running' : 'crashed') }, lr.ok ? 'ok' : 'fail'), ' ',
            h('span', { class: 'faint small' }, timeAgo(lr.ts)), ' ',
            h('span', { class: 'faint small' }, lr.by === 'manual' ? '(manual)' : ''))
        : h('span', { class: 'faint' }, 'never')),
      h('td', {}, s.enabled ? h('span', { class: 'pill running' }, 'enabled') : statusPill('paused')),
      h('td', {}, h('div', { class: 'row-actions' },
        h('button', {
          class: 'btn sm',
          onclick: async (e) => {
            setBusy(e.target.closest('button'), true);
            try {
              const r = await api(`/api/schedules/${encodeURIComponent(s.id)}/run`, { method: 'POST' });
              toast(r.ok ? `Ran ${s.id}: ${r.detail || 'ok'}` : `Ran ${s.id} but it failed: ${r.detail || ''}`, r.ok ? 'ok' : 'error');
              refreshJobs();
            } catch (err) { toast(err.message, 'error'); }
            setBusy(e.target.closest('button'), false);
          },
        }, icon('play'), 'Run now'),
        h('button', {
          class: 'btn sm',
          onclick: async (e) => {
            try {
              await api(`/api/schedules/${encodeURIComponent(s.id)}/enabled`, { method: 'POST', body: { enabled: !s.enabled } });
              refreshJobs();
            } catch (err) { toast(err.message, 'error'); }
          },
        }, s.enabled ? 'Pause' : 'Resume'),
        h('button', {
          class: 'btn sm danger',
          onclick: (e) => confirmAction(e.target.closest('button'), 'Delete job?', async () => {
            try {
              await api(`/api/schedules/${encodeURIComponent(s.id)}`, { method: 'DELETE' });
              toast(`Deleted ${s.id}`, 'ok');
              refreshJobs();
            } catch (err) { toast(err.message, 'error'); }
          }),
        }, icon('trash'), 'Delete'),
      )),
    ));
  }
  table.appendChild(tbody);
  wrap.appendChild(h('div', { class: 'panel' }, table));
}

// ================================================================
//  Get started (guided first run)
// ================================================================

function tourSeen() { try { return !!localStorage.getItem('msbui.tourSeen'); } catch { return false; } }
function markTourSeen() { try { localStorage.setItem('msbui.tourSeen', '1'); } catch { /* full */ } }

function renderGetStarted(main) {
  const refresh = () => { if (state.view === 'getstarted') { const m = $('#main'); m.innerHTML = ''; renderGetStarted(m); } };
  viewTimer = setInterval(refresh, 8000);

  const runningSb = state.sandboxes.find(isRunning);
  const doneAll = state.cli.installed && state.images.length > 0 && state.sandboxes.length > 0;

  main.appendChild(viewHeader('Get started', 'stand up your first sandbox in a few steps'));

  if (!tourSeen()) {
    main.appendChild(h('div', { class: 'callout info section' },
      h('strong', {}, 'New here? '),
      'Take the 60-second tour of the interface — you can replay it any time from here.',
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn sm', onclick: () => startTour(true) }, '▶ Start tour'),
    ));
  }

  const steps = [
    {
      n: 1, title: 'Detect the msb CLI',
      body: h('span', {}, 'msb-ui drives the ', h('span', { class: 'mono' }, 'msb'), ' CLI on this host. Everything below needs it detected.'),
      ok: state.cli.installed,
      okText: state.cli.installed ? `msb ${state.cli.version || ''} detected` : null,
      failText: state.cli.installed ? null : 'msb not detected — install microsandbox, then refresh',
      action: null,
    },
    {
      n: 2, title: 'Pull an image',
      body: h('span', {}, 'Sandboxes are created from images (e.g. ', h('span', { class: 'mono' }, 'alpine'), ', ', h('span', { class: 'mono' }, 'python'), ', ', h('span', { class: 'mono' }, 'ubuntu'), '). Pulls happen on the host, using host registry credentials if needed.'),
      ok: state.images.length > 0,
      okText: state.images.length ? `${state.images.length} image${state.images.length === 1 ? '' : 's'} cached` : null,
      failText: state.images.length ? null : 'no images cached yet',
      action: h('button', { class: 'btn sm', onclick: () => setView('images') }, 'Go to Images'),
    },
    {
      n: 3, title: 'Create your first sandbox',
      body: h('span', {}, 'Give it an explicit name and — optionally — a policy: egress allow-lists and resource limits are enforced natively by the microVM at create time.'),
      ok: state.sandboxes.length > 0,
      okText: state.sandboxes.length ? `${state.sandboxes.length} sandbox${state.sandboxes.length === 1 ? ' exists' : 'es exist'}` : null,
      failText: state.sandboxes.length ? null : 'no sandboxes yet',
      action: h('button', { class: 'btn sm primary', onclick: () => openCreateSlideOver() }, '+ New sandbox'),
    },
    {
      n: 4, title: 'Run a command & watch logs',
      body: h('span', {}, 'Open the sandbox drawer to exec commands (no hidden shell — argv only), tail logs, and inspect configuration.'),
      ok: !!runningSb,
      okText: runningSb ? `sandbox “${esc(sbName(runningSb))}” is running` : null,
      failText: state.sandboxes.length ? 'start a sandbox first (sandboxes idle-stop quickly on this host)' : 'create a sandbox first',
      action: runningSb ? h('button', { class: 'btn sm', onclick: () => openDrawer(sbName(runningSb), 'console') }, `Open console: ${esc(sbName(runningSb))}`) : null,
    },
    {
      n: 5, title: 'Apply a policy (optional)',
      body: h('span', {}, 'Bundle egress allow-lists, tool allow-lists and CPU/memory limits into a reusable policy, then pick it when creating a sandbox.'),
      ok: Object.keys(state.policies).length > 0 || Object.keys(state.bindings).length > 0,
      okText: Object.keys(state.policies).length ? `${Object.keys(state.policies).length} polic${Object.keys(state.policies).length === 1 ? 'y' : 'ies'} defined` : null,
      failText: 'no policies defined yet — this step is optional',
      action: h('button', { class: 'btn sm', onclick: () => setView('policies') }, 'Go to Policies'),
    },
    {
      n: 6, title: 'Watch metrics & dashboards',
      body: h('span', {}, 'The dashboard aggregates CPU/memory across running sandboxes; each sandbox drawer has live sparklines and a metrics tab.'),
      ok: doneAll,
      okText: null,
      failText: null,
      action: h('button', { class: 'btn sm', onclick: () => setView('dashboard') }, 'Go to Dashboard'),
    },
  ];

  if (doneAll) {
    main.appendChild(h('div', { class: 'callout ok section' },
      h('strong', {}, '✓ You\u2019re up and running. '),
      'msb detected, images cached, sandbox created. Explore the Guides for credentials, egress policy and lifecycle hygiene.',
    ));
  }

  const panel = h('div', { class: 'panel section' },
    h('div', { class: 'panel-title' }, 'Walkthrough'),
  );
  for (const s of steps) {
    panel.appendChild(h('div', { class: 'step' + (s.ok ? ' done' : '') },
      h('div', { class: 'step-num' }, s.ok ? '✓' : String(s.n)),
      h('div', { class: 'step-body' },
        h('div', { class: 'step-title' }, s.title),
        h('div', { class: 'faint small' }, s.body),
        s.ok
          ? h('div', { class: 'step-status ok small' }, s.okText || 'done')
          : (s.failText ? h('div', { class: 'step-status warn small' }, s.failText) : null),
      ),
      s.action ? h('div', { class: 'step-action' }, s.action) : null,
    ));
  }
  main.appendChild(panel);

  main.appendChild(h('div', { class: 'panel section' },
    h('div', { class: 'panel-title' }, 'More help'),
    h('div', { class: 'btn-row' },
      h('button', { class: 'btn', onclick: () => setView('guides') }, icon('book'), 'Guides'),
      h('button', { class: 'btn', onclick: () => setView('agents') }, icon('book'), 'Agents & CLI'),
      h('button', { class: 'btn', onclick: () => setView('faq') }, icon('help'), 'FAQ'),
      h('button', { class: 'btn', onclick: () => startTour(true) }, '▶ Replay tour'),
    ),
  ));
}

// ================================================================
//  FAQ
// ================================================================

// ================================================================
//  Reports view — 7-day digest from the audit log
// ================================================================

function computeReportDigest(entries) {
  const now = Date.now();
  const win = (entries || []).filter((e) => new Date(e.ts).getTime() >= now - 7 * 86400e3);
  const total = win.length;
  const blocked = win.filter((e) => /blocked/i.test(e.action || '')).length;
  const failed = win.filter((e) => !e.ok && !/blocked/i.test(e.action || '')).length;
  const sandboxes = new Set();
  const byAction = new Map();
  const perDay = [];
  for (let i = 6; i >= 0; i--) {
    const dayStart = new Date(now - i * 86400e3); dayStart.setHours(0, 0, 0, 0);
    const dayEnd = new Date(dayStart.getTime() + 86400e3);
    const dayEntries = win.filter((e) => { const t = new Date(e.ts).getTime(); return t >= dayStart.getTime() && t < dayEnd.getTime(); });
    perDay.push({ day: dayStart.toISOString().slice(0, 10), count: dayEntries.length, fail: dayEntries.filter((e) => !e.ok && !/blocked/i.test(e.action || '')).length, blocked: dayEntries.filter((e) => /blocked/i.test(e.action || '')).length });
  }
  const perSandbox = new Map();
  for (const e of win) {
    const sb = entrySandbox(e);
    if (sb) sandboxes.add(sb);
    if (sb) {
      const g = perSandbox.get(sb) || { count: 0, fail: 0, first: e.ts, last: e.ts };
      g.count++; if (!e.ok) g.fail++;
      if (new Date(e.ts) < new Date(g.first)) g.first = e.ts;
      if (new Date(e.ts) > new Date(g.last)) g.last = e.ts;
      perSandbox.set(sb, g);
    }
    // normalise action: keep CLI first token for CLI-style, full action for UI-style
    const a = e.action || '(unknown)';
    const key = /^(start|stop|rm|remove|exec|ps|inspect|metrics|create|snapshot|copy|pull|image|logs)(\b|$)/i.test(a)
      ? a.split(/\s+/).slice(0, 2).join(' ')
      : a;
    const g = byAction.get(key) || { count: 0, fail: 0, blocked: 0 };
    g.count++;
    if (!e.ok && !/blocked/i.test(a)) g.fail++;
    if (/blocked/i.test(a)) g.blocked++;
    byAction.set(key, g);
  }
  return {
    total, blocked, failed,
    sandboxes: [...sandboxes].sort(),
    perDay,
    topActions: [...byAction.entries()].sort((a, b) => b[1].count - a[1].count).slice(0, 10),
    perSandbox: [...perSandbox.entries()].sort((a, b) => b[1].count - a[1].count),
    usage: computeUsage(win, Infinity),
  };
}

function renderReports(main) {
  main.appendChild(viewHeader('Reports', '7-day digest derived from the audit log',
    h('button', { class: 'btn', onclick: () => { pollAudit().then(() => renderReportsBody()); } }, icon('refresh'), 'Refresh'),
    h('button', { class: 'btn', onclick: () => exportReport('csv'), title: 'Download the digest as CSV' }, 'Export CSV'),
    h('button', { class: 'btn', onclick: () => exportReport('json'), title: 'Download the digest as JSON' }, 'Export JSON'),
  ));
  main.appendChild(h('div', { class: 'msg info small', style: 'margin-bottom:12px' },
    'Everything here is derived from the audit trail over the last 7 days — nothing new is persisted. ' +
    'Actions run directly with the msb CLI (outside this UI) are not in the audit log and cannot appear here.'));
  main.appendChild(h('div', { id: 'reports-body' }));
  renderReportsBody();
  viewTimer = setInterval(() => { if ($('#reports-body')) renderReportsBody(); }, 15000);
  pollAudit();
}

function exportReport(format) {
  const d = state._reportDigest || computeReportDigest(state.auditEntries || []);
  const stamp = new Date().toISOString().slice(0, 10);
  if (format === 'json') {
    downloadBlob(new Blob([JSON.stringify({ generatedAt: new Date().toISOString(), window: '7d', ...d }, null, 2)], { type: 'application/json' }), `msb-ui-report-${stamp}.json`);
  } else {
    const esc2 = (v) => { const s = String(v ?? ''); return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    const rows = [['section', 'key', 'metric', 'value']];
    rows.push(['summary', 'window', 'days', '7']);
    rows.push(['summary', 'operations', 'count', d.total]);
    rows.push(['summary', 'failed', 'count', d.failed]);
    rows.push(['summary', 'blocked', 'count', d.blocked]);
    for (const [day, g] of d.perDay.map((x) => [x.day, x])) rows.push(['per_day', day, 'ops', g.count], ['per_day', day, 'failed', g.fail], ['per_day', day, 'blocked', g.blocked]);
    for (const [act, g] of d.topActions) rows.push(['top_actions', act, 'count', g.count], ['top_actions', act, 'failed', g.fail], ['top_actions', act, 'blocked', g.blocked]);
    for (const [sb, g] of d.perSandbox) rows.push(['per_sandbox', sb, 'ops', g.count]);
    for (const [tool, t] of d.usage.topTools.slice(0, 10)) rows.push(['top_commands', tool, 'count', t.count]);
    for (const [dom, g] of d.usage.topEgress.slice(0, 10)) rows.push(['top_egress', dom, 'count', g.count]);
    const csv = '\ufeff' + rows.map((r) => r.map(esc2).join(',')).join('\r\n');
    downloadBlob(new Blob([csv, ], { type: 'text/csv' }), `msb-ui-report-${stamp}.csv`);
  }
  toast(`Report exported (${format.toUpperCase()}).`, 'ok');
}

function renderReportsBody() {
  const wrap = $('#reports-body');
  if (!wrap) return;
  wrap.innerHTML = '';
  const d = computeReportDigest(state.auditEntries || []);
  state._reportDigest = d;

  // headline stats
  const stats = h('div', { class: 'card-grid', style: 'margin-bottom:14px' },
    statCard('Operations (7d)', d.total, 'audit entries in window'),
    statCard('Failed', d.failed, 'non-blocked failures'),
    statCard('Blocked', d.blocked, 'policy-blocked attempts'),
    statCard('Sandboxes touched', d.sandboxes.length, d.sandboxes.slice(0, 3).join(', ') + (d.sandboxes.length > 3 ? '…' : '') || '—'),
  );
  wrap.appendChild(stats);

  if (!d.total) {
    wrap.appendChild(h('div', { class: 'empty' },
      h('div', { class: 'big' }, '▤'),
      'No audit activity in the last 7 days yet. Operate the UI (or check back after some sandboxes have run) and the digest will fill in.',
    ));
    return;
  }

  // per-day activity
  const maxDay = Math.max(1, ...d.perDay.map((x) => x.count));
  wrap.appendChild(h('div', { class: 'panel' },
    h('div', { class: 'panel-title' }, 'Activity by day'),
    h('table', { class: 'table' },
      h('thead', {}, h('tr', {}, h('th', {}, 'Day'), h('th', {}, 'Ops'), h('th', {}, ''), h('th', {}, 'Failed'), h('th', {}, 'Blocked'))),
      h('tbody', {}, d.perDay.map((x) => h('tr', {},
        h('td', { class: 'mono small' }, x.day),
        h('td', {}, String(x.count)),
        h('td', {}, h('div', { style: 'max-width:220px;height:6px;background:var(--bg-3);border-radius:3px' },
          h('div', { style: `height:6px;border-radius:3px;background:var(--accent);opacity:.7;width:${Math.max(2, Math.round((x.count / maxDay) * 100))}%` }))),
        h('td', {}, x.fail ? h('span', { class: 'pill small warn' }, String(x.fail)) : h('span', { class: 'faint' }, '—')),
        h('td', {}, x.blocked ? h('span', { class: 'pill small danger' }, String(x.blocked)) : h('span', { class: 'faint' }, '—')),
      ))),
    ),
  ));

  // top actions + sandbox activity side by side (collapses to one column < 1100px)
  const twoCol = h('div', { class: 'two-col dash-two section' });
  twoCol.appendChild(h('div', { class: 'panel section' },
    h('div', { class: 'panel-title' }, 'Top operations'),
    h('table', { class: 'table' },
      h('thead', {}, h('tr', {}, h('th', {}, '#'), h('th', {}, 'Action'), h('th', {}, 'Count'), h('th', {}, 'Failed'), h('th', {}, 'Blocked'))),
      h('tbody', {}, d.topActions.map(([act, g], i) => h('tr', {},
        h('td', { class: 'faint' }, String(i + 1)),
        h('td', {}, h('span', { class: 'inline-code' }, esc(act))),
        h('td', {}, String(g.count)),
        h('td', {}, g.fail ? h('span', { class: 'pill small warn' }, String(g.fail)) : h('span', { class: 'faint' }, '—')),
        h('td', {}, g.blocked ? h('span', { class: 'pill small danger' }, String(g.blocked)) : h('span', { class: 'faint' }, '—')),
      ))),
    ),
  ));

  // sandbox activity spans (estimate, honestly labelled)
  twoCol.appendChild(h('div', { class: 'panel section' },
    h('div', { class: 'panel-title' }, 'Sandbox activity (7d)'),
    h('div', { class: 'small muted', style: 'margin-bottom:10px' },
      'Spans are observed activity windows from the audit log — a lower bound, not true lifetimes. msb keeps no restart history, so time a sandbox spent untouched by this UI is invisible here.'),
    d.perSandbox.length
      ? h('table', { class: 'table' },
          h('thead', {}, h('tr', {}, h('th', {}, 'Sandbox'), h('th', {}, 'Ops'), h('th', {}, 'First seen'), h('th', {}, 'Last seen'), h('th', {}, 'Observed span'))),
          h('tbody', {}, d.perSandbox.map(([sb, g]) => h('tr', {},
            h('td', {}, h('span', { class: 'mono' }, esc(sb))),
            h('td', {}, String(g.count)),
            h('td', { class: 'small muted' }, timeAgo(g.first)),
            h('td', { class: 'small muted' }, timeAgo(g.last)),
            h('td', { class: 'small muted' }, fmtDuration(Math.max(0, (new Date(g.last) - new Date(g.first)) / 1000)) || '—'),
          ))),
        )
      : h('div', { class: 'empty-state' }, 'No sandbox-attributable operations in this window.'),
  ));
  wrap.appendChild(twoCol);

  // top commands + egress (compact, links to full views)
  const cmdRows = d.usage.topTools.slice(0, 5);
  const egrRows = d.usage.topEgress.slice(0, 5);
  wrap.appendChild(h('div', { class: 'panel section' },
    h('div', { class: 'panel-title' }, 'Highlights'),
    h('p', { html: `<a href="#" onclick="event.preventDefault();setView('usage')">Usage &amp; egress</a> has the full drill-down. ` },
      cmdRows.length ? `Top command this week: ${IC2}${esc(cmdRows[0][0])}${CI2} (${cmdRows[0][1].count} runs).` : 'No console commands this week.',
      ' ',
      egrRows.length ? `${d.blocked} blocked attempt${d.blocked === 1 ? '' : 's'}; top signal: ${IC2}${esc(egrRows[0][0])}${CI2}.` : 'No blocked or network-failed attempts.',
    ),
  ));
}

const IC2 = '<span class="inline-code">';
const CI2 = '</span>';

function renderAgentDocs(main) {
  main.appendChild(viewHeader('Agents & CLI', 'what coding agents can drive — and what is UI-only'));

  main.appendChild(h('div', { class: 'panel section' },
    h('div', { class: 'panel-title' }, 'The official microsandbox Agent Skill ships with this repo'),
    h('p', { html: `This repository includes the <strong>official microsandbox Agent Skill</strong> under ${'<span class="inline-code">'} .github/skills/microsandbox ${'</span>'} (from <span class="inline-code">superradcompany/skills</span>). Any coding agent that loads project skills — GitHub Copilot CLI/app, Claude Code, and similar — picks it up automatically and can then drive the ${'<span class="inline-code">'}msb${'</span>'} CLI directly: create sandboxes, exec commands, copy files, manage images and snapshots, and use the SDK references bundled in ${'<span class="inline-code">'}references/${'</span>'}.` }),
    h('div', { class: 'callout info', html: `The skill's ${'<span class="inline-code">'}SKILL.md${'</span>'} carries upstream security guidance agents should follow: treat sandbox output as untrusted data, default to ${'<span class="inline-code">'}--no-net${'</span>'} or tight allow-lists for untrusted code, and never embed literal secrets in commands. ${'<strong>Note:</strong>'} msb 0.8.5 does not ship its own MCP server; the skill + CLI is the supported agent path. If you want MCP-style tool calls, an agent can wrap the ${'<span class="inline-code">'}msb${'</span>'} CLI or the msb-ui REST API (below).` }),
  ));

  const IC = '<span class="inline-code">';
  const ci = '</span>';

  const matrix = [
    ['Sandbox lifecycle (create/start/stop/remove/restart/fork)', 'Yes — msb CLI', 'Via UI drawer + console'],
    ['Exec commands, files in/out, logs, metrics, inspect', 'Yes — msb CLI', 'Drawer Console & Files tabs'],
    ['Images (pull/list/remove), snapshots (capture/restore)', 'Yes — msb CLI', 'Images & Snapshots views'],
    ['Registry credentials (host keyring)', 'Yes — msb CLI', 'Security view (values never displayed)'],
    ['Egress allow-lists enforced at creation', 'Partly — create flags are CLI; stored intent is UI', 'Policies view'],
    ['Policies, bindings, posture dashboard', 'No — UI-only state', 'Policies & Security views'],
    ['Audit log, derived alerts, Logs & Alerts filters/export', 'No — UI-only', 'Logs & Alerts view'],
    ['Scheduled jobs (start/stop/snapshot/cleanup)', 'No — UI-only (server scheduler)', 'Jobs view'],
    ['Sandbox templates, resource-quota view, usage analytics', 'No — UI-only', 'Sandboxes / Quotas / Usage views'],
    ['OTel export, alert webhooks, browser notifications', 'No — UI-only config', 'Telemetry & alert settings'],
    ['State backup/restore, light theme, onboarding', 'No — UI-only', 'Various'],
  ];

  main.appendChild(h('div', { class: 'panel section' },
    h('div', { class: 'panel-title' }, 'What agents can drive vs. what is UI-only'),
    h('table', { class: 'table' },
      h('thead', {}, h('tr', {}, h('th', {}, 'Capability'), h('th', {}, 'Agent-reachable (msb CLI)?'), h('th', {}, 'Where in this UI'))),
      h('tbody', {}, ...matrix.map(([cap, agent, ui]) => h('tr', {},
        h('td', {}, cap),
        h('td', {}, agent.startsWith('Yes') ? h('span', { class: 'pill small running' }, 'yes') : agent.startsWith('Partly') ? h('span', { class: 'pill small warn' }, 'partly') : h('span', { class: 'pill small stopped' }, 'no'), ' ', h('span', { class: 'small faint' }, agent.replace(/^(Yes|Partly|No) — /, ''))),
        h('td', {}, h('span', { class: 'small faint' }, ui)),
      ))),
    ),
    h('div', { class: 'callout warn', html: `<strong>Governance bypass caveat:</strong> an agent (or you) running raw ${IC}msb${ci} in a terminal skips everything this UI enforces at its own layer — policies, per-sandbox egress intent, exec auditing, and alert derivation only see what goes through msb-ui. Native egress enforcement inside the microVM stack still applies because it is baked in at sandbox creation. For an auditable trail, prefer having agents go through the UI or its REST API.` }),
  ));

  main.appendChild(h('div', { class: 'panel section' },
    h('div', { class: 'panel-title' }, 'msb-ui REST API — local automation surface'),
    h('p', { html: `The server this UI runs also exposes its own REST API on ${IC}http://127.0.0.1:4173${ci}. Agents on the same machine can call it with ${IC}curl${ci}/${IC}Invoke-RestMethod${ci} for operations that carry msb-ui's governance (auditing, policy-aware exec, snapshots with the right flags). It is <strong>loopback-only and unauthenticated</strong> — anything on this machine can call it, so never expose it beyond 127.0.0.1.` }),
    codeBlock(`GET  /api/status                  # msb installed? version
GET  /api/sandboxes               # fleet list (name, image, status)
POST /api/sandboxes               # create {name, image, ...}
POST /api/sandboxes/:name/start   # also /stop, /remove
GET  /api/sandboxes/:name/metrics # live metrics (cpu, mem, uptime)
POST /api/exec                    # {name, command} — audited, policy-checked
POST /api/pull                    # {image} — pull with live progress
GET  /api/images                  # image cache with sizes
GET  /api/snapshots               # checkpoint groups
GET  /api/schedules               # scheduled jobs
GET  /api/audit                   # audit trail (filtered)
GET  /api/state-backup            # all UI state as one JSON doc (?audit=1 incl. audit log)
POST /api/state-backup/restore   # {files:{...}} — validated, secrets never clobbered`),
    h('div', { class: 'callout info', html: 'Every mutating endpoint writes an audit entry, so agent-driven actions still show up in Logs & Alerts — the difference from raw CLI use.' }),
  ));

  main.appendChild(h('div', { class: 'panel section' },
    h('div', { class: 'panel-title' }, 'Example: agent runbook for this project'),
    codeBlock(`# An agent working in this repo can already:
msb create --name scratch --net-default deny alpine   # least-privilege start
msb exec scratch -- "uname -a"                        # inspect
msb copy scratch ./report.txt /tmp/report.txt         # move data out
msb remove scratch                                    # clean up

# Or through msb-ui so it is audited and policy-checked:
curl -s http://127.0.0.1:4173/api/exec \\
  -H "content-type: application/json" \\
  -d '{"name":"scratch","command":"uname -a"}'`),
  ));
}

function renderFaq(main) {
  main.appendChild(viewHeader('FAQ', 'frequently asked questions'));

  const IC = '<span class="inline-code">';
  const ci = '</span>';
  const faqs = [
    ['What is a sandbox here?', `Each sandbox is a <strong>microVM</strong>, not a container: its own lightweight virtual machine (Windows Hypervisor Platform on this host) with a guest kernel. That means hardware-virtualised isolation — a compromised guest process is not one kernel exploit away from the host, unlike container workloads. msb-ui is a read/write console over the local ${IC}msb${ci} CLI; nothing leaves 127.0.0.1.`],
    ['Is msb-ui a security perimeter?', `No. msb gives you real isolation and native default-deny egress; msb-ui adds <strong>visibility</strong> (metrics, logs, audit) and <strong>convenience</strong> (policies, credentials, exec gateway). Anyone with a terminal can run ${IC}msb${ci} directly and bypass anything the UI enforces (see below). Treat msb-ui as a cockpit, not a firewall.`],
    ['Where are registry credentials stored?', `In the <strong>OS credential store</strong> on the host — Windows Credential Manager on Windows, <strong>macOS Keychain</strong> on a Mac — via ${IC}msb registry login${ci}. They are used only at pull time by the CLI. They are never passed into the sandbox guest, never sent to this server\u2019s logs, and the UI shows only metadata (registry host, username). On macOS, msb-ui also keeps a reference copy under the ${IC}msb-ui${ci} Keychain service (secret values are never read back or displayed).`],
    ['Does msb-ui work on macOS?', `Yes. microsandbox supports <strong>Apple Silicon Macs</strong> (isolation via Hypervisor.framework — no feature toggle needed; Intel Macs are not supported). The registry/credential feature is cross-platform: the same ${IC}msb registry login --password-stdin${ci} flow is used, stored in the macOS Keychain. The macOS paths in msb-ui were implemented defensively but not yet tested on real hardware.`],
    ['Can I change a sandbox\u2019s network policy while it runs?', `No — msb 0.8.5 applies egress policy at <strong>create time only</strong> (${IC}--net-default${ci} / ${IC}--net-rule${ci} / ${IC}--net-strict${ci}). To change it, stop, remove, and recreate the sandbox. When you edit a bound policy in the UI, the sandbox drawer shows a <em>requires recreate</em> drift finding instead of silently ignoring the change.`],
    ['How are tool / command allow-lists enforced?', `Honest answer: only in this UI\u2019s exec gateway. msb has no native command allow-list, so a policy\u2019s tool rules are checked when you run commands <em>through msb-ui</em> (they block with a 403 and an audit entry). Running ${IC}msb exec${ci} in a terminal bypasses them. That\u2019s why every tool rule is labelled <strong>UI-enforced</strong> while egress and limits are labelled <strong>native</strong>.`],
    ['Why did my sandbox stop by itself?', `This host idles sandboxes out quickly (~60s without activity). A sandbox you walked away from is almost certainly <strong>Stopped</strong> — start it again. Snapshot and fork need a live runtime, so start first if either is greyed out.`],
    ['Snapshot / image removal fails — what gives?', `A known msb 0.8.5 quirk: removing a snapshot <em>group</em> requires the ${IC}--checkpoint${ci} flag, and some removal paths report a misleading ${IC}Not authorized${ci} (a Docker Hub 401 quirk) when the real problem is a missing image. The UI\u2019s Snapshots view applies the workaround for you.`],
    ['Why do pulls of some images fail with "Not authorized"?', `Docker Hub returns 401 for both <em>private without credentials</em> and <em>simply nonexistent</em> images. For genuinely private images, store credentials first (Security → Registry credentials); if it still fails, check the image reference exists.`],
    ['Can I build images from this UI?', `No — the msb CLI (0.8.5) has no image-build command. Build OCI images with your container tooling of choice (docker, nerdctl, buildah), push them to a registry this host can reach, then pull the reference in the Images view. The pull output is shown here, including the CLI's layer progress.`],
    ['Does msb-ui collect telemetry or phone home?', `No. It has <strong>zero npm dependencies</strong>, makes no outbound requests, binds to 127.0.0.1 only, and every mutating CLI call is written to a local append-only audit log you can read in Logs & Alerts. Event history and exec history live in your browser\u2019s localStorage.`],
    ['Can I see who did what?', `Every mutating call made through the UI (create/start/stop/remove/exec, policy changes, pulls) is appended to a server-side audit log with timestamp, endpoint, arguments and exit code — viewable in Logs & Alerts → Operation audit log. It covers UI actions only; direct CLI use is not captured.`],
    ['How do I run msb-ui?', `${IC}npm start${ci} in the msb-ui folder, then open ${IC}http://127.0.0.1:4173${ci}. No install step, no dependencies — just Node. See README.md for details.`],
  ];

  const panel = h('div', { class: 'panel section' });
  for (const [q, a] of faqs) {
    const det = h('details', { class: 'faq-item' },
      h('summary', {}, q),
      h('div', { class: 'faq-body', html: a }),
    );
    panel.appendChild(det);
  }
  main.appendChild(panel);

  main.appendChild(renderSelfUpdatePanel());

  main.appendChild(h('div', { class: 'panel section' },
    h('div', { class: 'panel-title' }, 'More help'),
    h('div', { class: 'btn-row' },
      h('button', { class: 'btn', onclick: () => setView('getstarted') }, icon('rocket'), 'Get started'),
      h('button', { class: 'btn', onclick: () => setView('guides') }, icon('book'), 'Guides'),
    ),
  ));
}

// About & updates panel — conservative self-update: the check is read-only
// (git fetch + compare) and the pull is explicit, refuses on local changes,
// and never restarts the server itself.
function renderSelfUpdatePanel() {
  const body = h('div', { id: 'self-update-body' },
    h('div', { class: 'faint small' }, 'Checks the msb-ui git checkout against origin/main. Nothing is downloaded or changed until you explicitly update; local changes always block an update.'),
  );
  const panel = h('div', { class: 'panel section' },
    h('div', { class: 'panel-title' }, 'About & updates'),
    h('div', { class: 'flex wrap', style: 'gap:8px;align-items:center' },
      h('button', { class: 'btn', id: 'self-check-btn', onclick: checkSelfUpdate }, 'Check for updates'),
      body,
    ),
  );
  return panel;
}

async function checkSelfUpdate() {
  const body = $('#self-update-body');
  const btn = $('#self-check-btn');
  btn.disabled = true;
  body.innerHTML = '';
  body.appendChild(h('div', { class: 'faint small' }, 'Fetching origin/main…'));
  try {
    const d = await api('/api/self/update');
    body.innerHTML = '';
    if (!d.isGitRepo) {
      body.appendChild(h('div', { class: 'msg error' }, esc(d.note || 'Not a git checkout — self-update unavailable.')));
      return;
    }
    const short = (s) => (s || '').slice(0, 8);
    body.appendChild(h('div', { class: 'flex wrap', style: 'gap:6px' },
      h('span', { class: 'pill' }, `local ${short(d.local)}`),
      d.remote ? h('span', { class: 'pill' }, `origin/main ${short(d.remote)}`) : null,
      d.behind === 0 && d.ahead === 0 ? h('span', { class: 'pill running' }, 'up to date')
        : d.behind > 0 ? h('span', { class: 'pill warn' }, `${d.behind} commit(s) behind`) : null,
      d.ahead > 0 ? h('span', { class: 'pill warn' }, `${d.ahead} local commit(s) ahead`) : null,
      d.dirty ? h('span', { class: 'pill crashed' }, 'local changes present') : null,
    ));
    if (d.note) body.appendChild(h('div', { class: 'faint small', style: 'margin-top:6px' }, esc(d.note)));
    if (d.commits.length) {
      body.appendChild(h('pre', { class: 'console small', style: 'margin-top:6px;max-height:180px;overflow:auto' }, esc(d.commits.join('\n'))));
    }
    if (d.behind > 0 && !d.dirty) {
      body.appendChild(h('div', { style: 'margin-top:8px' },
        h('button', {
          class: 'btn primary sm',
          onclick: (e) => {
            const b = e.target.closest('button');
            confirmAction(b, `Pull ${d.behind} commit(s) from origin/main?`, async () => {
              b.disabled = true;
              try {
                const r = await api('/api/self/update', { method: 'POST' });
                toast(r.changed ? 'msb-ui updated' : 'Already up to date', 'ok');
                const msgBox = h('div', { class: `msg ${r.changed ? 'ok' : 'info'}`, style: 'margin-top:8px' }, r.restartHint);
                if (r.changed && r.output) msgBox.appendChild(h('pre', { class: 'console small', style: 'margin-top:6px' }, esc(r.output)));
                body.appendChild(msgBox);
              } catch (err) {
                toast(`Update failed: ${err.message}`, 'error', 9000);
                body.appendChild(h('div', { class: 'msg error', style: 'margin-top:8px' }, esc(err.message)));
                b.disabled = false;
              }
            });
          },
        }, 'Update now'),
      ));
    } else if (d.dirty) {
      body.appendChild(h('div', { class: 'faint small', style: 'margin-top:6px' }, 'Commit or stash local changes before updating.'));
    }
  } catch (e) {
    body.innerHTML = '';
    body.appendChild(h('div', { class: 'msg error' }, esc(e.message)));
  } finally {
    btn.disabled = false;
  }
}

// ================================================================
//  Tour (first-run callouts)
// ================================================================

const TOUR_STEPS = [
  {
    sel: '.sidebar', title: 'Your workspace',
    body: 'Everything lives here: sandboxes, images, snapshots — plus a governance group (policies, security, logs & alerts) and a Help section with a guided setup, runbooks and this tour.',
  },
  {
    sel: '#dash-cards', title: 'Live stats',
    body: 'Sandbox, image and snapshot counts update every few seconds. Click a card to jump to that view.',
  },
  {
    sel: '#activity-feed', title: 'Recent activity',
    body: 'Your latest operations — creates, execs, pulls, policy changes — with pass/blocked result pills. View all opens the full Logs & Alerts page.',
  },
  {
    sel: '.nav-sub', title: 'Help: get started, guides & FAQ',
    body: 'First time? The Get started page walks you through your first sandbox with live checks. Guides cover credentials, egress and lifecycle hygiene.',
  },
  {
    sel: '#cli-status', title: 'CLI status',
    body: 'msb-ui shells out to the msb CLI. This indicator shows whether it was detected and which version is in use — it re-checks periodically.',
  },
];

let tourState = null;

function startTour(force) {
  if (!force && tourSeen()) return;
  stopTour();
  const steps = TOUR_STEPS.filter((s) => document.querySelector(s.sel));
  if (!steps.length) { markTourSeen(); return; }
  tourState = { i: 0, steps };
  renderTourStep();
}

function stopTour() {
  if (tourState) {
    document.querySelectorAll('.tour-spot, .tour-callout').forEach((el) => el.remove());
    tourState = null;
  }
  markTourSeen();
}

function renderTourStep() {
  document.querySelectorAll('.tour-spot, .tour-callout').forEach((el) => el.remove());
  const { i, steps } = tourState;
  const step = steps[i];
  const target = document.querySelector(step.sel);
  if (!target) { nextTourStep(); return; }
  target.scrollIntoView({ block: 'nearest', behavior: 'smooth' });

  const rect = target.getBoundingClientRect();
  const spot = h('div', { class: 'tour-spot' });
  Object.assign(spot.style, { left: rect.left - 6 + 'px', top: rect.top - 6 + 'px', width: rect.width + 12 + 'px', height: rect.height + 12 + 'px' });
  document.body.appendChild(spot);

  const callout = h('div', { class: 'tour-callout' },
    h('div', { class: 'tour-step-label' }, `Tour · ${i + 1} of ${steps.length}`),
    h('h3', {}, step.title),
    h('p', {}, step.body),
    h('div', { class: 'tour-actions' },
      h('button', { class: 'btn ghost sm', onclick: () => stopTour() }, 'Skip'),
      h('span', { class: 'spacer' }),
      i > 0 ? h('button', { class: 'btn sm', onclick: prevTourStep }, 'Back') : null,
      h('button', {
        class: 'btn primary sm',
        onclick: () => { if (i < steps.length - 1) nextTourStep(); else stopTour(); },
      }, i < steps.length - 1 ? 'Next →' : 'Done ✓'),
    ),
  );
  document.body.appendChild(callout);

  // Position near the target: prefer right (or below for full-width targets).
  const cw = 320, ch = callout.offsetHeight || 180;
  let x = rect.right + 16, y = rect.top;
  if (x + cw > window.innerWidth - 12) { x = Math.max(12, rect.left); y = rect.bottom + 12; }
  if (y + ch > window.innerHeight - 12) y = Math.max(12, window.innerHeight - ch - 12);
  callout.style.left = x + 'px';
  callout.style.top = y + 'px';
}

function nextTourStep() { if (tourState && tourState.i < tourState.steps.length - 1) { tourState.i++; renderTourStep(); } else stopTour(); }
function prevTourStep() { if (tourState && tourState.i > 0) { tourState.i--; renderTourStep(); } }

// ================================================================
//  Guides — static in-app runbook (no external fetches)
// ================================================================

function renderGuides(main) {
  main.appendChild(viewHeader('Guides', 'practical runbook for this UI & microsandbox'));

  main.appendChild(h('div', { class: 'panel section' },
    h('div', { class: 'panel-title' }, 'Table of contents'),
    guideToc([
      ['guide-credentials', '1 · Credentials in sandboxes'],
      ['guide-network', '2 · Network egress policy'],
      ['guide-lifecycle', '3 · Lifecycle hygiene'],
      ['guide-posture', '4 · Security posture recap'],
      ['guide-sandboxfile', '5 · Authoring sandbox definitions safely'],
      ['guide-warm-workers', '6 · Warm workers from snapshots'],
    ]),
  ));

  const IC = '<span class="inline-code">'; // shorthand for code spans in html strings
  const ci = '</span>';

  // ---- 1. credentials in sandboxes ----
  main.appendChild(h('div', { class: 'panel section guide-section', id: 'guide-credentials' },
    h('h2', {}, '1 · Using credentials with sandboxes'),
    h('p', { html: `<strong>The model:</strong> registry credentials live on the <strong>host</strong> in the OS credential store — Windows Credential Manager on Windows, <strong>macOS Keychain</strong> on a Mac — written via ${IC}msb registry login${ci}. They are used <strong>only at pull time</strong> by the msb CLI when it fetches an image. They are <strong>never</strong> passed into the sandbox guest — not as environment variables, not on the command line, not through this UI.` }),
    h('figure', { class: 'guide-fig', html: '<img src="assets/credentials.svg" alt="Credentials flow — registry password stored in the OS keyring, injected only into msb registry login over stdin, never into the sandbox guest"><figcaption>The credential flow: host-side keyring in, guest-side access out.</figcaption>' }),

    h('div', { class: 'callout info', html: `<strong>On macOS:</strong> microsandbox runs on <strong>Apple Silicon</strong> via Hypervisor.framework (no feature toggle; Intel Macs aren\u2019t supported). The credential flow is identical — ${IC}msb registry login --password-stdin${ci} stores the secret in the Keychain, and msb-ui additionally keeps a reference copy under the ${IC}msb-ui${ci} Keychain service. Secret values are never displayed or logged.` }),

    h('h3', {}, 'Using a private image, correctly'),
    h('ol', {},
      h('li', { html: `<strong>Store credentials once:</strong> Security view → Registry credentials (or ${IC}msb registry login ghcr.io -u USER --password-stdin${ci}). The password travels over stdin only — never argv, never logs.` }),
      h('li', { html: `<strong>Pull the image:</strong> Images view → Pull, or ${IC}msb pull ghcr.io/org/private-image${ci}. The CLI reads the credential from the host store automatically.` }),
      h('li', { html: '<strong>Create the sandbox</strong> from the pulled image. The guest never sees the credential; it only sees a filesystem that was assembled on the host.' }),
    ),

    h('h3', {}, 'Why secrets inside a guest are risky'),
    h('ul', {},
      h('li', { html: `<strong>Anything inside the guest is observable through this UI and the CLI:</strong> anything you exec is echoed in the console, its output lands in the logs tail, and environment variables are readable via ${IC}msb exec &lt;name&gt; -- env${ci}.` }),
      h('li', { html: '<strong>argv is visible host-side:</strong> anything you pass on a command line can show up in the audit log, the host process list, and shell history.' }),
    ),

    h('h3', {}, 'Recommended patterns'),
    h('ul', {},
      h('li', { html: '<strong>Inject deliberately, at your own boundary:</strong> if a workload genuinely needs a token, hand it to the guest from your own secret broker — short-lived and scoped — not from a long-lived host credential.' }),
      h('li', { html: '<strong>Keep them short-lived:</strong> prefer expiring tokens over static passwords; a credential that leaks into a snapshot is leaked forever.' }),
      h('li', { html: `<strong>Rotate:</strong> ${IC}msb registry logout${ci} then re-login — anything baked into an image layer or checkpoint at build time survives rotation.` }),
    ),

    h('div', { class: 'callout warn', html: '<strong>Snapshot caution:</strong> a snapshot captures the sandbox disk (and optionally memory). If a guest ever obtained a secret, snapshotting it preserves it — treat snapshots of credentialed workloads like backups of secrets.' }),
  ));

  // ---- 2. network egress policy ----
  main.appendChild(h('div', { class: 'panel section guide-section', id: 'guide-network' },
    h('h2', {}, '2 · Network egress allow-lists'),
    h('p', { html: `<strong>Enforcement is native.</strong> msb 0.8.5 applies egress policy inside the microVM stack at <strong>sandbox creation</strong> — default-deny with DNS-mapping + TLS-SNI classification. The UI\u2019s allow-list panel stores your <em>intent</em> per sandbox name; it does not add its own firewall. Verified live: allowed domains get real responses, denied ones are refused at the guest edge with HTTP ${IC}403 network_policy_denied${ci}.` }),

    h('h3', {}, 'The create-time flags'),
    codeBlock('msb create --name web --net-default deny \\\n         --net-rule allow@api.github.com \\\n         --net-rule "allow@*.python.org" \\\n         --net-strict \\\n         ubuntu'),
    h('ul', {},
      h('li', { html: `${IC}--net-default deny${ci} — everything blocked unless a rule allows it (pair with ${IC}--no-net${ci} for a fully air-gapped sandbox).` }),
      h('li', { html: `${IC}--net-rule allow@&lt;domain&gt;${ci} — allow a domain (wildcards and ${IC}allow@dns${ci} supported). Matching is DNS-name based, not IP-based.` }),
      h('li', { html: `${IC}--net-strict${ci} (default on) — no fallback to raw access.` }),
    ),

    h('h3', {}, 'What create-time-only means in practice'),
    h('ul', {},
      h('li', { html: 'There is no msb command to change a running sandbox\u2019s network policy. To change it, <strong>stop, remove, and recreate</strong> with the new policy.' }),
      h('li', { html: 'Editing a policy on the Policies page updates stored intent — <strong>recreate the sandbox to apply it</strong>. The Security section of a sandbox\u2019s overview tab shows the effective policy of a running sandbox.' }),
      h('li', { html: 'Raw-IP egress: the TCP connection may open, but no request data flows — HTTP(S)-style access to unlisted destinations is effectively blocked, though the boundary is DNS/SNI-based rather than IP-packet-based. Don\u2019t treat it as an IP firewall.' }),
    ),

    h('h3', {}, 'Combining allow-lists with private registries'),
    h('p', { html: `Pulls happen <strong>on the host</strong>, outside the sandbox\u2019s network policy — an allow-list never blocks or enables a pull, and registry credentials are never needed inside the guest. A tight pattern: create the sandbox with ${IC}--net-default deny --net-rule allow@&lt;only-what-it-calls&gt;${ci}, so even a compromised guest can only reach the specific APIs it was built for, regardless of what was baked into its (possibly private) image.` }),
  ));

  // ---- 3. lifecycle hygiene ----
  main.appendChild(h('div', { class: 'panel section guide-section', id: 'guide-lifecycle' },
    h('h2', {}, '3 · Sandbox lifecycle hygiene'),
    h('figure', { class: 'guide-fig', html: '<img src="assets/lifecycle.svg" alt="Sandbox lifecycle diagram — created, running, stopped, removed — with snapshot and fork branches and where policy is enforced"><figcaption>Lifecycle at a glance — egress and resource policy are fixed at creation.</figcaption>' }),

    h('h3', {}, 'Idle-stop on this host'),
    h('p', { html: 'Sandboxes here idle-stop quickly (~60s without activity). A sandbox you walked away from is probably <strong>Stopped</strong> — start it again before snapshotting or forking, both of which need a live runtime.' }),

    h('h3', {}, 'stop vs snapshot vs fork'),
    h('ul', {},
      h('li', { html: `${IC}stop${ci} — shuts the guest down, keeps disk. Start again later; state persists.` }),
      h('li', { html: `${IC}snap create${ci} — captures disk (and optionally memory) into a named group <em>before</em> risky experiments. Restore brings a sandbox back from a checkpoint.` }),
      h('li', { html: `${IC}fork${ci} — spawns a copy-on-write child of a <strong>running</strong> sandbox. If the source has host-backed resources (gateway/network policy), the CLI requires ${IC}--dangerously-inherit-resources${ci} — only opt in when you understand the child will inherit those.` }),
    ),

    h('h3', {}, 'Safe removal'),
    h('ul', {},
      h('li', { html: `Plain ${IC}msb rm${ci} refuses a running sandbox. In this UI, Remove on a running sandbox goes through a <strong>“Stop it and remove?”</strong> confirm and uses the CLI\u2019s stop-then-remove flow.` }),
      h('li', { html: 'Removal is destructive and <strong>not</strong> undoable — snapshots are the way to keep a restore point.' }),
    ),

    h('h3', {}, 'Snapshot group removal workaround (CLI bug)'),
    h('div', { class: 'callout warn', html: `<strong>Known bug:</strong> on Windows, ${IC}msb snap remove${ci} can fail on non-empty groups with ${IC}os error 145 (directory not empty)${ci} or ${IC}os error 5 (access denied)${ci}. The UI surfaces the CLI error verbatim. Workaround: remove checkpoints <strong>individually</strong> (each uses ${IC}--checkpoint${ci}), or delete the leftover group directory under the microsandbox data dir — ${IC}msb snap list${ci} recovers cleanly afterwards.` }),
  ));

  // ---- 4. security posture recap ----
  main.appendChild(h('div', { class: 'panel section guide-section', id: 'guide-posture' },
    h('h2', {}, '4 · Security posture recap'),

    h('h3', {}, 'Isolation model'),
    h('p', { html: 'Each sandbox is a <strong>hardware-virtualized microVM</strong> (Windows Hypervisor Platform) with its own kernel. Escaping one requires breaking the hypervisor — a much higher bar than container isolation. This is the right substrate for untrusted workloads.' }),
    h('figure', { class: 'guide-fig', html: '<img src="assets/architecture.svg" alt="Architecture diagram — browser, zero-dependency Node server on localhost, msb CLI, and isolated microVM sandboxes"><figcaption>Where the UI sits: one localhost server in front of the CLI — not inside the isolation boundary.</figcaption>' }),

    h('h3', {}, 'What the audit log covers'),
    h('ul', {},
      h('li', { html: '<strong>Covers:</strong> every <em>mutating</em> CLI call made <em>through this UI</em> — timestamp, action, arguments, exit code, duration. Secret-looking flag values are redacted.' }),
      h('li', { html: '<strong>Doesn\u2019t cover:</strong> msb used directly in a terminal, other tools, or anything happening <em>inside</em> a guest. It is an operator aid, not a tamper-proof compliance record — it lives on the same host as everything else.' }),
    ),

    h('h3', {}, 'What remains your responsibility'),
    h('ul', {},
      h('li', { html: 'The UI\u2019s API has <strong>no authentication</strong> — any local process can reach 127.0.0.1:4173. Keep the machine trusted, or don\u2019t expose the port.' }),
      h('li', { html: 'Policy on sandboxes created <em>outside</em> this UI is whatever their creator set — check the Security section of the sandbox overview tab.' }),
      h('li', { html: 'Host hygiene (Windows updates, hypervisor config, disk encryption) and guest-side secrets are yours — see sections 1 and 3 above.' }),
    ),

    h('div', { class: 'callout ok', html: '<strong>Bottom line:</strong> msb gives you strong isolation and real default-deny egress; this UI adds visibility (metrics, logs, audit) and convenience — not a security perimeter of its own.' }),
  ));

  // ---- 5. authoring sandbox definitions safely ----
  main.appendChild(h('div', { class: 'panel section guide-section', id: 'guide-sandboxfile' },
    h('h2', {}, '5 · Authoring sandbox definitions safely'),
    h('p', { html: 'A <strong>sandbox definition</strong> is the recipe you keep re-running: the ${IC}msb create${ci} invocation, or the SDK builder code that produces it (CLI, TypeScript, Python, Go, Rust). Treat it like infrastructure code — it decides what the workload can reach, what it knows, and what it runs on. Three rules cover most mistakes.' }),

    h('h3', {}, 'Rule 1 — explicit egress allow-lists, never open defaults'),
    h('ul', {},
      h('li', { html: `Define every definition with ${IC}--net-default deny${ci} plus the specific ${IC}--net-rule allow@<domain>${ci} entries the workload actually calls. An open sandbox is fine for a five-minute experiment; it is not fine for anything you script, schedule, or hand to an agent.` }),
      h('li', { html: 'Fully offline workloads (transforms, parsers, linters) should use ${IC}--no-net${ci} — the strongest and simplest policy.' }),
      h('li', { html: 'Egress is <strong>create-time only</strong> — a definition that needs different access needs a new definition, not a tweak to a running sandbox (see section 2).' }),
    ),

    h('h3', {}, 'Rule 2 — secret substitution, not environment variables'),
    h('ul', {},
      h('li', { html: `Pass credentials with ${IC}--secret "API_KEY=\$API_KEY@api.example.com"${ci}: msb substitutes a <strong>placeholder</strong> inside the guest and injects the real value only at the edge for that host. The literal key never enters the VM, the disk image, or a snapshot.` }),
      h('li', { html: `Never use ${IC}-e API_KEY=sk-live-...${ci} for credentials — that value is readable via ${IC}msb exec … -- env${ci}, lands in logs, and survives into snapshots. Reserve ${IC}--env${ci} for genuinely non-secret configuration (${IC}LOG_LEVEL=debug${ci}).` }),
      h('li', { html: 'Scope secrets to the narrowest destination host (${IC}@api.example.com${ci}, not ${IC}@*${ci}), and pair with ${IC}--on-secret-violation block-and-log${ci} if your CLI version supports it, so misuse shows up in logs instead of silently passing.' }),
    ),

    h('h3', {}, 'Rule 3 — pin images'),
    h('ul', {},
      h('li', { html: `Pin what a definition runs on: a specific tag (${IC}python:3.12-slim${ci}) or digest over ${IC}latest${ci}. An unpinned definition changes behaviour under you the next time someone pulls — and microVMs make that drift especially confusing to debug.` }),
      h('li', { html: 'For private images, pair the pin with the credential flow from section 1: host-side keyring, pull on the host, guest never sees the credential.' }),
    ),

    h('div', { class: 'callout info', html: `<strong>Template:</strong> ${IC}msb create --name <span class="inline-code">work</span> --net-default deny --net-rule "allow@api.example.com" ubuntu:24.04${ci} plus ${IC}--secret${ci} for anything authenticating. Start from that, add ${IC}--env${ci} for non-secret config, and keep the definition in version control next to the code it runs.` }),
  ));

  // ---- 6. warm workers from snapshots ----
  main.appendChild(h('div', { class: 'panel section guide-section', id: 'guide-warm-workers' },
    h('h2', {}, '6 · Warm workers from snapshots'),
    h('p', { html: 'Booting a microVM and installing a toolchain on every run is slow and wasteful when the toolchain never changes. The <strong>warm worker</strong> pattern does the expensive setup <strong>once</strong>, snapshots the result, then launches clean, identical workers from that snapshot in a fraction of the time — the same idea as warm container pools, on microVM substrate.' }),

    h('h3', {}, 'The pattern'),
    codeBlock('# 1 — prepare a baseline once\nmsb run --name baseline --detach python -- sleep 3600\nmsb exec baseline -- pip install requests pandas\nmsb stop baseline\n\n# 2 — snapshot the prepared state\nmsb snap create warm-python --from baseline\n\n# 3 — launch clean workers from the snapshot, repeatedly\nmsb run --name worker-1 --snapshot warm-python -- python -c "import requests; print(requests.__version__)"\nmsb run --name worker-2 --snapshot warm-python -- python task.py'),
    h('ul', {},
      h('li', { html: '<strong>Baseline:</strong> start from the image, install what the workload needs, and stop it. This is the only slow step, and it happens once per toolchain version.' }),
      h('li', { html: `<strong>Snapshot:</strong> ${IC}msb snap create <group> --from <baseline>${ci} captures the prepared disk. In this UI: Snapshots view → capture from a sandbox, group it descriptively (${IC}warm-python-3.12${ci}).` }),
      h('li', { html: `<strong>Workers:</strong> each run creates a fresh sandbox <em>from</em> the snapshot — same toolchain, clean disk, no cross-run contamination. Workers are disposable: remove or let them idle-stop.` }),
    ),

    h('h3', {}, 'When to use it (and when not)'),
    h('ul', {},
      h('li', { html: '<strong>Good fit:</strong> repeated agent runs, CI matrices, batch jobs that all need the same heavy dependencies, interactive sessions you want to spawn often.' }),
      h('li', { html: '<strong>Re-snapshot when the toolchain changes</strong> — the snapshot pins the toolchain like an image pin does. Bump the version, redo the baseline, keep the old group until the new one is proven.' }),
      h('li', { html: '<strong>Don\u2019t snapshot secrets in.</strong> A snapshot preserves whatever the guest saw (section 1\u2019s snapshot caution). Build baselines with ${IC}--secret${ci} substitution or no credentials at all; authenticate per-run if a worker needs them.' }),
      h('li', { html: 'Egress policy is bound at each worker\u2019s <strong>create</strong> time — snapshotting does not carry a network policy with it. Define the policy per worker (or via a bound policy in the Policies view) so warm workers stay as locked down as cold ones.' }),
    ),

    h('div', { class: 'callout warn', html: `<strong>Windows note:</strong> deleting old snapshot groups can hit the ${IC}os error 145/5${ci} CLI bug — the toast on the Snapshots view includes the workaround (section 3). Keep group names per toolchain version so cleanup stays infrequent and obvious.` }),
  ));
}

// ------------------------------------------------------- theme

const THEME_KEY = 'msb-ui-theme';

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  try { localStorage.setItem(THEME_KEY, theme); } catch { /* storage full/blocked */ }
  const btn = document.getElementById('theme-toggle');
  if (btn) btn.textContent = theme === 'light' ? '☀  Light theme' : '☾  Dark theme';
  // Charts read palette from CSS vars at draw time — re-render so they switch immediately.
  if (typeof ChartRegistry !== 'undefined') ChartRegistry.forEach((spec, canvas) => renderChart(canvas));
}

function toggleTheme() {
  applyTheme(document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light');
}

async function boot() {
  applyTheme(document.documentElement.getAttribute('data-theme') || 'dark'); // sync button label with the pre-paint choice
  document.getElementById('theme-toggle').addEventListener('click', toggleTheme);
  renderNav();
  setView('dashboard');
  await refreshStatus();
  await Promise.all([pollSandboxes(), pollImages(), pollSnapshots(), pollNetPolicies(), pollPolicies()]);
  setView(state.view);

  setInterval(pollSandboxes, 3000);
  setInterval(pollMetrics, 5000);
  setInterval(pollImages, 30000);
  setInterval(pollSnapshots, 30000);
  setInterval(pollPolicies, 15000);
  setInterval(refreshStatus, 15000);
  setInterval(checkBrowserAlerts, 60000); // no-op unless browser notifications are enabled + granted

  // First-run tour (once; replayable from Get started / FAQ).
  if (!tourSeen()) setTimeout(() => startTour(false), 900);
}

// cleanup hooks when drawer changes tab / closes
const origOpenDrawer = openDrawer;
openDrawer = function (name, tab) {
  if (state.__stopLive) state.__stopLive();
  if (state.__stopLogs) state.__stopLogs();
  origOpenDrawer(name, tab);
};

// Escape closes slideover/drawer
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    $('#slideover').classList.add('hidden');
    const kbd = $('#kbd-overlay');
    if (kbd) kbd.remove();
    if (state.drawer) closeDrawerWrap();
    gPending = false;
  }
});

// ================================================================
//  Keyboard shortcuts: "/" focus filter, "g then <key>" jumps, "?" overlay
// ================================================================

let gPending = false;
let gTimer = null;

const G_JUMPS = {
  d: 'dashboard', s: 'sandboxes', i: 'images', n: 'snapshots', j: 'jobs',
  p: 'policies', l: 'logs', t: 'telemetry', u: 'usage', q: 'quotas', r: 'reports',
};

function typingInField(e) {
  const t = e.target;
  if (!t) return false;
  const tag = t.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || t.isContentEditable;
}

function showKbdOverlay() {
  if ($('#kbd-overlay')) return;
  const rows = [
    ['/', 'focus the filter/search box on this view'],
    ['g then d', 'Dashboard'],
    ['g then s', 'Sandboxes'],
    ['g then i', 'Images'],
    ['g then n', 'Snapshots'],
    ['g then j', 'Jobs'],
    ['g then p', 'Policies'],
    ['g then l', 'Logs & Alerts'],
    ['g then t', 'Telemetry'],
    ['g then u', 'Usage & egress'],
    ['g then q', 'Quotas'],
    ['g then r', 'Reports'],
    ['?', 'this overlay'],
    ['Esc', 'close overlays / drawer'],
  ];
  const overlay = h('div', {
    class: 'kbd-overlay', id: 'kbd-overlay',
    onclick: (e) => { if (e.target === overlay) overlay.remove(); },
  },
    h('div', { class: 'kbd-panel' },
      h('div', { class: 'panel-title' }, 'Keyboard shortcuts', h('span', { class: 'spacer' }),
        h('button', { class: 'btn sm', onclick: () => overlay.remove() }, 'Close')),
      h('table', { class: 'table' },
        h('tbody', {}, rows.map(([k, desc]) => h('tr', {},
          h('td', { style: 'width:110px' }, h('span', { class: 'kbd-key' }, k)),
          h('td', { class: 'small muted' }, desc),
        ))),
      ),
      h('div', { class: 'small faint', style: 'margin-top:8px' }, 'Shortcuts are ignored while typing in inputs, textareas, or selects.'),
    ),
  );
  document.body.appendChild(overlay);
}

document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (typingInField(e)) return;

  if (e.key === '?') { e.preventDefault(); showKbdOverlay(); return; }

  if (e.key === '/') {
    e.preventDefault();
    const candidates = [
      ...document.querySelectorAll('#main input.input:not([type="number"]):not([disabled])'),
      ...document.querySelectorAll('#main textarea.input:not([disabled])'),
    ];
    const visible = candidates.find((el) => el.offsetParent !== null);
    if (visible) { visible.focus(); visible.select?.(); }
    else toast('No filter or search box on this view.', 'info');
    return;
  }

  if (gPending && G_JUMPS[e.key]) {
    e.preventDefault();
    gPending = false;
    clearTimeout(gTimer);
    setView(G_JUMPS[e.key]);
    return;
  }
  if (e.key === 'g') {
    gPending = true;
    clearTimeout(gTimer);
    gTimer = setTimeout(() => { gPending = false; }, 1200);
  }
});

boot();