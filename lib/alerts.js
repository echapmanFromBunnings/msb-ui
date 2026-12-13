'use strict';

/**
 * Alert delivery with teeth — optional webhook notification for new alert
 * conditions (crashed sandbox, blocked-op spike, resource pressure).
 *
 * Design notes:
 *  - Config lives in data/alerts.json; the webhook URL and header values are
 *    secrets: they are never written to the audit log or error messages.
 *  - Dedupe: each condition has a stable key. A key is notified once when it
 *    first appears, then suppressed until the condition clears (key disappears
 *    from the evaluated set) or a 30-minute cooldown elapses. Markers persist
 *    in data/alerts-state.json so a restart does not re-spam.
 *  - The evaluation loop only runs when a webhook is enabled; browser
 *    notifications are handled entirely client-side (the page already polls).
 */

const fs = require('node:fs');
const path = require('node:path');
const msb = require('./msb');
const audit = require('./audit');

const CONFIG_FILE = path.join(__dirname, '..', 'data', 'alerts.json');
const STATE_FILE = path.join(__dirname, '..', 'data', 'alerts-state.json');
const EVAL_INTERVAL_MS = 60e3;
const RECOOLDOWN_MS = 30 * 60e3;
const BLOCKED_SPIKE_THRESHOLD = 5; // blocked audit entries in the last hour

const DEFAULT_CONFIG = {
  webhook: { enabled: false, url: '', headers: {} }, // url/headers: secrets
  types: { crashed: true, blocked: true, resources: true },
};

let config = { ...DEFAULT_CONFIG };
let state = { keys: {} }; // { [key]: { lastNotified: ms } }
let timer = null;
let evaluating = false;
const status = {
  lastEvalAt: null,
  lastDispatchAt: null,
  lastError: null,
  dispatchedCount: 0,
  activeConditions: 0,
};

// ------------------------------------------------------------ config/state

function load() {
  try {
    config = sanitize({ ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) });
  } catch {
    config = { ...DEFAULT_CONFIG };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (raw && raw.keys && typeof raw.keys === 'object') state = { keys: raw.keys };
  } catch {
    state = { keys: {} };
  }
}

function sanitize(c, base) {
  const b = base || DEFAULT_CONFIG;
  const out = {
    webhook: { ...b.webhook },
    types: { ...b.types },
  };
  const w = (c.webhook && typeof c.webhook === 'object') ? c.webhook : {};
  out.webhook.enabled = w.enabled === true;
  if (w.url === '') {
    out.webhook.url = '';
  } else if (typeof w.url === 'string' && /^https?:\/\/[\w.\-]+(:\d+)?(\/[^\s]*)?$/.test(w.url.trim())) {
    out.webhook.url = w.url.trim().slice(0, 500);
  }
  // Same header hygiene as lib/otel.js: names are HTTP tokens, values are
  // trimmed, CR/LF stripped (header injection), capped. Values are secrets.
  if (w.headers && typeof w.headers === 'object' && !Array.isArray(w.headers)) {
    const headers = {};
    for (const [k, v] of Object.entries(w.headers)) {
      if (Object.keys(headers).length >= 20) break;
      const key = String(k).trim().slice(0, 64);
      if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(key)) continue;
      const val = String(v == null ? '' : v).trim().replace(/[\r\n\u0000-\u001f]/g, '').slice(0, 512);
      if (!val) continue;
      headers[key] = val;
    }
    out.webhook.headers = headers;
  }
  const t = (c.types && typeof c.types === 'object') ? c.types : {};
  for (const k of Object.keys(out.types)) out.types[k] = t[k] !== false;
  return out;
}

function saveConfig(patch) {
  const nextWebhook = patch.webhook ? { ...config.webhook, ...patch.webhook } : config.webhook;
  const nextTypes = patch.types ? { ...config.types, ...patch.types } : config.types;
  config = sanitize({ webhook: nextWebhook, types: nextTypes }, config);
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2) + '\n');
  persistState();
  reschedule();
  return getConfig();
}

/**
 * Full config for the local UI (same pattern as lib/otel.js: the 127.0.0.1
 * browser owns this data). URL/header VALUES are secrets — never written to
 * the audit log, status output or error messages; only the UI receives them.
 */
function getConfig() {
  return JSON.parse(JSON.stringify(config));
}

function persistState() {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(state) + '\n');
  } catch (e) {
    console.error('alerts state write failed:', e.message);
  }
}

function getStatus() {
  return { ...status, evaluating, webhookEnabled: config.webhook.enabled && Boolean(config.webhook.url) };
}

// ------------------------------------------------------------ evaluation

/** Evaluate current conditions → array of { key, severity, type, title, detail }. */
async function evaluateConditions() {
  const conditions = [];

  // crashed / errored sandboxes
  try {
    const r = await msb.runMsbJson(['ls'], { timeoutMs: 15000 });
    const list = Array.isArray(r.json) ? r.json : [];
    for (const sb of list) {
      const st = String(sb.status || sb.state || '').toLowerCase();
      if (/crash|error|fail/.test(st)) {
        conditions.push({
          key: `crashed:${sb.name}`, severity: 'critical', type: 'crashed',
          title: `Sandbox "${sb.name}" is ${sb.status || sb.state}`,
          detail: `Image ${sb.image || '?'}. Inspect it for the failure, then stop/remove and recreate.`,
        });
      }
    }
  } catch { /* CLI unavailable — skip this cycle */ }

  // blocked-op spike (last hour)
  try {
    const hourAgo = Date.now() - 3600e3;
    const blocked = audit.recent(500).filter((e) =>
      e.ts && new Date(e.ts).getTime() >= hourAgo && /blocked/i.test(e.action || ''));
    if (blocked.length >= BLOCKED_SPIKE_THRESHOLD) {
      conditions.push({
        key: 'blocked:spike', severity: 'critical', type: 'blocked',
        title: `${blocked.length} blocked operations in the last hour`,
        detail: 'A policy denied one or more actions (egress or tool allow-list). Latest: ' +
          (blocked[0].action || '?') + ((blocked[0].args || []).length ? ' — ' + blocked[0].args.join(' ') : ''),
      });
    }
  } catch { /* audit unreadable — skip */ }

  // resource pressure on running sandboxes
  if (config.types.resources) {
    try {
      const r = await msb.runMsbJson(['ls'], { timeoutMs: 15000 });
      const running = (Array.isArray(r.json) ? r.json : []).filter((sb) => /run/i.test(String(sb.status || ''))).slice(0, 6);
      for (const sb of running) {
        try {
          const m = await msb.runMsbJson(['metrics', sb.name], { timeoutMs: 15000 });
          const mm = m.json || {};
          const mem = Number(mm.memory_bytes) || 0;
          const lim = Number(mm.memory_limit_bytes) || 0;
          const cpu = Number(mm.cpu_percent) || 0;
          if (lim > 0 && mem / lim >= 0.8) {
            conditions.push({
              key: `resources:${sb.name}:mem`, severity: 'warning', type: 'resources',
              title: `"${sb.name}" is at ${Math.round((mem / lim) * 100)}% of its memory limit`,
              detail: `${(mem / 1048576).toFixed(0)} MiB of ${(lim / 1048576).toFixed(0)} MiB.`,
            });
          } else if (cpu >= 90) {
            conditions.push({
              key: `resources:${sb.name}:cpu`, severity: 'warning', type: 'resources',
              title: `"${sb.name}" CPU at ${cpu}%`,
              detail: 'Sustained high CPU — check what is running inside the guest.',
            });
          }
        } catch { /* per-sandbox metrics unavailable — skip */ }
      }
    } catch { /* skip */ }
  }

  return conditions;
}

/** Filter conditions through type toggles + dedupe markers. */
function newAlerts(conditions) {
  const now = Date.now();
  const currentKeys = new Set(conditions.map((c) => c.key));
  // Condition cleared → forget its marker so it can re-alert later.
  for (const k of Object.keys(state.keys)) {
    if (!currentKeys.has(k)) delete state.keys[k];
  }
  const out = [];
  for (const c of conditions) {
    if (config.types[c.type] === false) continue;
    const marker = state.keys[c.key];
    if (marker && now - marker.lastNotified < RECOOLDOWN_MS) continue;
    state.keys[c.key] = { lastNotified: now };
    out.push(c);
  }
  if (out.length) persistState();
  return out;
}

async function dispatch(alert) {
  const url = config.webhook.url;
  const payload = {
    source: 'msb-ui',
    severity: alert.severity,
    type: alert.type,
    title: alert.title,
    detail: alert.detail,
    timestamp: new Date().toISOString(),
  };
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...config.webhook.headers },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`webhook responded ${res.status}`);
  // Header values are secrets: never log the URL or headers, just the outcome.
  status.lastDispatchAt = new Date().toISOString();
  status.dispatchedCount += 1;
}

async function runCycle() {
  if (evaluating) return;
  evaluating = true;
  try {
    status.lastEvalAt = new Date().toISOString();
    const conditions = await evaluateConditions();
    status.activeConditions = conditions.length;
    const fresh = newAlerts(conditions);
    for (const a of fresh) {
      try {
        await dispatch(a);
      } catch (e) {
        // Do not reveal the URL in the error; report only the failure mode.
        status.lastError = `webhook delivery failed: ${String(e.message || e).slice(0, 160)}`;
        audit.append({ action: 'alert webhook', args: [a.key], ok: false, exitCode: null, stderr: status.lastError });
      }
    }
    if (fresh.length) {
      audit.append({ action: 'alert dispatched', args: [fresh.map((a) => a.key).join(', ')], ok: true, exitCode: null, durationMs: 0 });
    }
  } finally {
    evaluating = false;
  }
}

// ------------------------------------------------------------ scheduling

function reschedule() {
  if (timer) { clearInterval(timer); timer = null; }
  if (config.webhook.enabled && config.webhook.url) {
    timer = setInterval(() => { runCycle().catch(() => {}); }, EVAL_INTERVAL_MS);
    if (timer.unref) timer.unref();
  }
}

/** Synthetic delivery used by the "Send test alert" UI action. */
async function testDispatch() {
  await dispatch({
    key: 'test', severity: 'info', type: 'test',
    title: 'msb-ui test alert',
    detail: 'This is a synthetic test alert from the alert-delivery settings.',
  });
}

function init() {
  load();
  reschedule();
}

module.exports = { init, getConfig, saveConfig, getStatus, runCycle, evaluateConditions, testDispatch };