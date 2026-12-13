'use strict';

/**
 * Opt-in OpenTelemetry export for msb-ui operational telemetry.
 *
 * Hand-rolled OTLP/HTTP + JSON exporter (zero npm deps): polls `msb ls` /
 * `msb metrics` and POSTs OTLP-JSON metric payloads to a configured collector
 * endpoint (default: a local OTel Collector on http://127.0.0.1:4316).
 *
 * Scope note: this exports HOST-SIDE operational telemetry (what msb-ui can
 * see: sandbox state, resource usage, uptime). In-guest application telemetry
 * (spans, app logs) is a separate problem — see DECISIONS.md.
 *
 * Config lives in data/otel.json. Everything is opt-in (enabled:false by
 * default) and the exporter only ever talks to the configured endpoint.
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const msb = require('./msb');

const CONFIG_FILE = path.join(__dirname, '..', 'data', 'otel.json');

const DEFAULT_CONFIG = {
  enabled: false,
  endpoint: 'http://127.0.0.1:4316', // OTLP/HTTP base URL (collector appends /v1/metrics)
  serviceName: 'msb-ui',
  intervalSeconds: 15,
  headers: {}, // custom request headers (secrets: values are never logged)
};

let config = { ...DEFAULT_CONFIG };
let timer = null;
let exporting = false;
const status = {
  lastExportAt: null,
  lastSuccessAt: null,
  lastError: null,
  exportedCount: 0,
  errorCount: 0,
  lastSandboxCount: 0,
  lastPayloadBytes: 0,
};

// ------------------------------------------------------------ config

function loadConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    config = sanitize({ ...DEFAULT_CONFIG, ...raw });
  } catch {
    config = { ...DEFAULT_CONFIG };
  }
  return config;
}

function sanitize(c) {
  const out = { ...DEFAULT_CONFIG };
  if (typeof c.enabled === 'boolean') out.enabled = c.enabled;
  if (typeof c.endpoint === 'string' && /^https?:\/\/[\w.\-]+(:\d+)?(\/[\w.\-/]*)?$/.test(c.endpoint.trim())) {
    out.endpoint = c.endpoint.trim().replace(/\/+$/, '');
  }
  if (typeof c.serviceName === 'string' && c.serviceName.trim()) out.serviceName = c.serviceName.trim().slice(0, 64);
  const iv = Number(c.intervalSeconds);
  if (Number.isFinite(iv)) out.intervalSeconds = Math.min(Math.max(Math.round(iv), 5), 3600);
  // Custom headers (e.g. api-key / auth / tenant headers required by OTLP
  // receivers). Values are secrets: keep them out of logs and error messages
  // everywhere. Names are validated as HTTP tokens, values are trimmed and
  // stripped of CR/LF + control chars (header injection), capped at 20 / 64 /
  // 512. An empty value removes the header.
  if (c.headers && typeof c.headers === 'object' && !Array.isArray(c.headers)) {
    const headers = {};
    for (const [k, v] of Object.entries(c.headers)) {
      if (Object.keys(headers).length >= 20) break;
      const key = String(k).trim().slice(0, 64);
      if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(key)) continue;
      const val = String(v == null ? '' : v).trim().replace(/[\r\n\u0000-\u001f]/g, '').slice(0, 512);
      if (!val) continue;
      headers[key] = val;
    }
    out.headers = headers;
  }
  return out;
}

function saveConfig(patch) {
  config = sanitize({ ...config, ...patch });
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2) + '\n');
  reschedule();
  return config;
}

function getConfig() {
  return { ...config };
}

function getStatus() {
  return { ...status, exporting };
}

// ------------------------------------------------------------ OTLP payload

function nowUnixNano() {
  // OTLP wants nanoseconds as strings (uint64); JS numbers lose precision past
  // ~2^53 ns (~1970+104 days), so build from parts.
  const ms = Date.now();
  return (BigInt(ms) * 1000000n).toString();
}

function attrStr(key, value) {
  return { key, value: { stringValue: String(value) } };
}

function dp(asDouble, attributes, timeUnixNano) {
  const d = { timeUnixNano, asDouble };
  if (attributes.length) d.attributes = attributes;
  return d;
}

/** Case-insensitive field pick with candidate keys (CLI output may drift). */
function pick(obj, ...keys) {
  if (!obj) return undefined;
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null) return obj[k];
  }
  for (const [kk, vv] of Object.entries(obj)) {
    const lower = kk.toLowerCase();
    if (keys.some((k) => lower === k.toLowerCase()) && vv !== null) return vv;
  }
  return undefined;
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Build an OTLP/JSON ExportMetricsServiceRequest from per-sandbox metrics.
 * Returns { payload, metricCount }.
 */
function buildPayload(runningMetrics) {
  const time = nowUnixNano();
  const metrics = [];

  const push = (name, unit, description, dataPoints) => {
    if (dataPoints.length) {
      metrics.push({ name, unit, description, gauge: { dataPoints } });
    }
  };

  const cpu = [];
  const memUsage = [];
  const memLimit = [];
  const diskRead = [];
  const diskWrite = [];
  const netRx = [];
  const netTx = [];
  const uptime = [];
  const vcpuTime = [];

  for (const { name, image, metrics: m } of runningMetrics) {
    const base = [attrStr('sandbox.name', name)];
    if (image) base.push(attrStr('sandbox.image', image));

    cpu.push(dp(num(pick(m, 'cpu_percent', 'cpuPercent', 'cpu')), base, time));
    memUsage.push(dp(num(pick(m, 'memory_bytes', 'memoryBytes', 'memory_usage_bytes')), base, time));
    memLimit.push(dp(num(pick(m, 'memory_limit_bytes', 'memoryLimitBytes', 'memory_bytes_limit')), base, time));
    diskRead.push(dp(num(pick(m, 'disk_read_bytes', 'diskReadBytes', 'disk_read')), base, time));
    diskWrite.push(dp(num(pick(m, 'disk_write_bytes', 'diskWriteBytes', 'disk_write')), base, time));
    netRx.push(dp(num(pick(m, 'net_rx_bytes', 'network_rx_bytes', 'netRxBytes', 'net_rx')), base, time));
    netTx.push(dp(num(pick(m, 'net_tx_bytes', 'network_tx_bytes', 'netTxBytes', 'net_tx')), base, time));
    uptime.push(dp(num(pick(m, 'uptime_secs', 'uptimeSeconds', 'uptime')), base, time));
    const vt = pick(m, 'vcpu_time_ns', 'vcpuTimeNs');
    if (vt !== undefined) vcpuTime.push(dp(num(vt), base, time));
  }

  push('msb.sandbox.cpu.percent', '%', 'Sandbox CPU utilisation (msb metrics)', cpu);
  push('msb.sandbox.memory.usage', 'By', 'Sandbox memory usage in bytes', memUsage);
  push('msb.sandbox.memory.limit', 'By', 'Sandbox memory limit in bytes', memLimit);
  push('msb.sandbox.disk.read', 'By', 'Sandbox cumulative disk bytes read', diskRead);
  push('msb.sandbox.disk.write', 'By', 'Sandbox cumulative disk bytes written', diskWrite);
  push('msb.sandbox.network.rx', 'By', 'Sandbox cumulative network bytes received', netRx);
  push('msb.sandbox.network.tx', 'By', 'Sandbox cumulative network bytes sent', netTx);
  push('msb.sandbox.uptime', 's', 'Sandbox uptime in seconds', uptime);
  push('msb.sandbox.vcpu_time', 'ns', 'Sandbox cumulative vCPU time in nanoseconds', vcpuTime);

  const payload = {
    resourceMetrics: [
      {
        resource: { attributes: [attrStr('service.name', config.serviceName)] },
        scopeMetrics: [
          {
            scope: { name: 'msb-ui', version: '1.0.0' },
            metrics,
          },
        ],
      },
    ],
  };
  return { payload, metricCount: metrics.length };
}

// ------------------------------------------------------------ export

/** POST an OTLP/JSON body to the configured collector. Resolves { ok, status?, error? }. */
function postOtlp(body) {
  return new Promise((resolve) => {
    let url;
    try {
      url = new URL(config.endpoint + '/v1/metrics');
    } catch {
      return resolve({ ok: false, error: 'Invalid endpoint URL' });
    }
    const mod = url.protocol === 'https:' ? https : http;
    const data = Buffer.from(JSON.stringify(body), 'utf8');
    // Custom headers were validated at config-save time (HTTP token names,
    // no CR/LF), so merging them here cannot inject headers.
    const req = mod.request(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': data.length,
          ...(config.headers || {}),
        },
        timeout: 10000,
      },
      (res) => {
        let out = '';
        res.on('data', (d) => {
          if (out.length < 4096) out += d;
        });
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) resolve({ ok: true, status: res.statusCode });
          else resolve({ ok: false, error: `collector responded HTTP ${res.statusCode}: ${out.slice(0, 200)}` });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('collector request timed out (10s)')));
    req.on('error', (e) => resolve({ ok: false, error: e.message }));
    req.end(data);
  });
}

/**
 * One export cycle: list sandboxes, collect metrics for running ones, POST.
 * Returns a result summary; never throws.
 */
async function exportOnce() {
  if (exporting) return { skipped: 'export already in progress' };
  exporting = true;
  try {
    const ls = await msb.runMsbJson(['ls'], { timeoutMs: 20000 });
    if (ls.notInstalled || ls.code !== 0) {
      throw new Error((ls.stderr || 'msb ls failed').trim().slice(0, 200));
    }
    const list = Array.isArray(ls.json) ? ls.json : (ls.json && Array.isArray(ls.json.sandboxes) ? ls.json.sandboxes : null);
    if (!list) throw new Error(ls.parseError || 'msb ls returned unexpected JSON shape');

    const running = [];
    for (const sb of list) {
      const name = pick(sb, 'name', 'sandbox', 'id');
      const statusStr = String(pick(sb, 'status', 'state', 'statusText') || '');
      if (!name || !/running/i.test(statusStr)) continue;
      const mr = await msb.runMsbJson(['metrics', String(name)], { timeoutMs: 20000 });
      if (mr.json && typeof mr.json === 'object') {
        running.push({ name: String(name), image: pick(sb, 'image', 'template') || null, metrics: mr.json });
      }
      // A sandbox whose metrics fail is skipped — one bad sandbox must not
      // kill the whole export.
    }

    const { payload, metricCount } = buildPayload(running);
    const result = await postOtlp(payload);
    status.lastExportAt = new Date().toISOString();
    status.lastSandboxCount = running.length;
    if (result.ok) {
      status.lastSuccessAt = status.lastExportAt;
      status.lastError = null;
      status.exportedCount += 1;
      status.lastPayloadBytes = Buffer.byteLength(JSON.stringify(payload));
    } else {
      status.lastError = result.error;
      status.errorCount += 1;
    }
    return { ok: result.ok, error: result.error, runningCount: running.length, metricCount };
  } catch (e) {
    status.lastExportAt = new Date().toISOString();
    status.lastError = e.message;
    status.errorCount += 1;
    return { ok: false, error: e.message };
  } finally {
    exporting = false;
  }
}

// ------------------------------------------------------------ scheduling

function reschedule() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  if (config.enabled) {
    timer = setInterval(() => {
      exportOnce().catch(() => {});
    }, config.intervalSeconds * 1000);
    timer.unref();
  }
}

function init() {
  loadConfig();
  reschedule();
}

module.exports = { init, getConfig, saveConfig, getStatus, exportOnce, reschedule };