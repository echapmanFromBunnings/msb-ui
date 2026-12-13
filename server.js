'use strict';

/**
 * msb-ui — zero-dependency local web UI for the microsandbox `msb` CLI.
 *
 * Serves the static frontend from ./public and a REST API that shells out to
 * `msb` (see lib/msb.js). Every mutating call is recorded to an append-only
 * audit log (lib/audit.js). Binds to 127.0.0.1 only.
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const msb = require('./lib/msb');
const audit = require('./lib/audit');
const creds = require('./lib/creds');
const otel = require('./lib/otel');
const alerts = require('./lib/alerts');

const PORT = Number(process.env.PORT || 4173);
const HOST = '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// ---------------------------------------------------------------- helpers

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

function fail(res, status, message, extra = {}) {
  sendJson(res, status, { error: message, ...extra });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 64 * 1024) {
        reject(new Error('body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!body) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error('invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

// Docker Hub returns 401 "Not authorized" for missing library images (before
// any auth check), which is misleading. Augment such CLI errors with a hint.
function augmentCliError(message) {
  if (/not authorized/i.test(message) && /docker\.io|index\.docker\.io/i.test(message)) {
    return `${message}\n\nHint: this is usually "image not found", not a credentials problem — Docker Hub returns 401 for missing library images. Check the image reference (e.g. "python", "ubuntu", "ghcr.io/org/image:tag").`;
  }
  return message;
}

// Translate an adapter result into an HTTP response.
// res: { notInstalled, code, stdout, stderr, timedOut, json? }
function cliResult(res) {
  if (res.notInstalled) {
    return { status: 503, body: { error: 'MSB_NOT_INSTALLED', message: res.stderr } };
  }
  if (res.timedOut) {
    return { status: 504, body: { error: 'TIMEOUT', message: 'msb command timed out', stderr: res.stderr } };
  }
  if (res.code !== 0) {
    return {
      status: 500,
      body: {
        error: 'CLI_ERROR',
        message: augmentCliError(res.stderr || `msb exited with code ${res.code}`),
        exitCode: res.code,
      },
    };
  }
  return null; // success
}

/**
 * Run msb and record the invocation in the audit log.
 * `action` labels the operation for the audit viewer; pass null for reads.
 * Args are redacted in the audit entry when the preceding flag looks secret-ish
 * (e.g. --password, --token, --secret). Values passed via stdin are never logged.
 */
const SECRET_FLAG_RE = /(password|passwd|token|secret|apikey|api-key)/i;
function redactArgs(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    const prev = out.length ? String(args[i - 1] ?? '') : '';
    if (!a.startsWith('-') && prev.startsWith('-') && SECRET_FLAG_RE.test(prev)) {
      out.push('[redacted]');
    } else {
      out.push(a);
    }
  }
  return out;
}

async function run(action, args, opts = {}) {
  const started = Date.now();
  const res = await msb.runMsb(args, opts);
  if (action) {
    audit.append({
      action,
      args: redactArgs(args),
      ok: !res.notInstalled && res.code === 0,
      exitCode: res.code,
      durationMs: Date.now() - started,
      stderr: res.stderr ? res.stderr.slice(0, 500) : undefined,
    });
  }
  return res;
}

// ------------------------------------------------------- net policy store

const NET_POLICY_FILE = path.join(__dirname, 'data', 'net-policies.json');
// Domain: exact host, or *.suffix (>=2 labels). No paths, no wildcards beyond leading *.
const DOMAIN_RE = /^(?:\*\.)?[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

function loadNetPolicies() {
  try {
    return JSON.parse(fs.readFileSync(NET_POLICY_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function saveNetPolicies(policies) {
  fs.mkdirSync(path.dirname(NET_POLICY_FILE), { recursive: true });
  fs.writeFileSync(NET_POLICY_FILE, JSON.stringify(policies, null, 2));
}

/** Translate a policy { mode: 'open'|'allowlist'|'deny', domains: [] } into CLI flags. */
function netPolicyArgs(policy) {
  if (!policy || policy.mode === 'open' || !policy.mode) return [];
  if (policy.mode === 'deny') return ['--no-net'];
  // allowlist: default-deny egress, allow DNS + each domain.
  const args = ['--net-default', 'deny', '--net-rule', 'allow@dns'];
  for (const d of policy.domains || []) args.push('--net-rule', `allow@${d}`);
  return args;
}

function validName(name) {
  return NAME_RE.test(name);
}

// ---------------------------------------------------------------- routes

const routes = [];
function route(method, pattern, handler) {
  routes.push({ method, pattern, handler });
}

// GET /api/status — availability probe + version
route('GET', /^\/api\/status$/, async (req, res) => {
  const p = await msb.probe();
  sendJson(res, 200, { installed: p.installed, version: p.version, binPath: p.binPath });
});

// GET /api/host — host health strip data (OS, msb version, doctor summary).
// Cached for 10 minutes so dashboard polling never shells out per tick;
// pass ?force=1 to refresh now.
const HOST_CACHE_TTL = 10 * 60e3;
let hostCache = null;
route('GET', /^\/api\/host$/, async (req, res, m, url) => {
  const force = url.searchParams.get('force') === '1';
  if (!force && hostCache && Date.now() - hostCache.ts < HOST_CACHE_TTL) {
    return sendJson(res, 200, hostCache.data);
  }
  const p = await msb.probe();
  let doctor = null;
  if (p.installed) {
    try {
      const d = await msb.runMsb(['doctor'], { timeoutMs: 20000 });
      const out = `${d.stdout || ''}${d.stderr || ''}`.trim();
      doctor = {
        ok: d.code === 0,
        // Keep just the signal lines (check marks, warns, hints) to stay small
        checks: out.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^[✓✗•]|^warn:|^→/.test(l)).slice(0, 24),
        exitCode: d.code,
      };
    } catch {
      doctor = { ok: null, checks: [], exitCode: null };
    }
  }
  const data = {
    host: {
      platform: process.platform,
      release: os.release(),
      arch: process.arch,
      hostname: os.hostname(),
      node: process.version,
    },
    msb: { installed: p.installed, version: p.version, binPath: p.binPath },
    doctor,
    cachedAt: new Date().toISOString(),
  };
  hostCache = { ts: Date.now(), data };
  sendJson(res, 200, data);
});

// GET /api/version — update awareness for the msb CLI.
// Checks the GitHub releases API for the latest microsandbox release, cached
// for 6 hours. Offline / rate-limited / blocked calls degrade to
// { available: null } with a reason rather than failing the dashboard.
 const VERSION_CHECK_TTL = 6 * 60 * 60e3;
let versionCache = null;
route('GET', /^\/api\/version$/, async (req, res, m, url) => {
  const force = url.searchParams.get('force') === '1';
  if (!force && versionCache && Date.now() - versionCache.ts < VERSION_CHECK_TTL) {
    return sendJson(res, 200, versionCache.data);
  }
  const current = (hostCache && hostCache.data && hostCache.data.msb && hostCache.data.msb.version)
    || (await msb.probe().catch(() => null) || {}).version
    || null;
  const data = { current, latest: null, updateAvailable: null, checkedAt: new Date().toISOString(), note: null };
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6000);
    const r = await fetch('https://api.github.com/repos/superradcompany/microsandbox/releases/latest', {
      headers: { 'Accept': 'application/vnd.github+json', 'User-Agent': 'msb-ui' },
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    if (!r.ok) {
      data.note = `GitHub API responded ${r.status}`;
    } else {
      const rel = await r.json();
      const latest = String(rel.tag_name || '').replace(/^v/i, '').trim();
      if (latest) {
        data.latest = latest;
        data.latestUrl = rel.html_url || null;
        data.publishedAt = rel.published_at || null;
        if (current) {
          // simple semver compare on numeric components; anything unparseable
          // degrades to "unknown" rather than a wrong update banner
          const cmp = (a, b) => {
            const pa = String(a).split(/[.\-+]/).map(Number);
            const pb = String(b).split(/[.\-+]/).map(Number);
            for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
              const d = (pb[i] || 0) - (pa[i] || 0);
              if (d) return d;
            }
            return 0;
          };
          const c = cmp(current, latest);
          data.updateAvailable = Number.isNaN(c) ? null : c > 0;
          if (Number.isNaN(c)) data.note = 'could not parse versions for comparison';
        }
      } else {
        data.note = 'release had no tag_name';
      }
    }
  } catch (e) {
    data.note = e && e.name === 'AbortError' ? 'GitHub API check timed out' : `update check failed: ${e.message}`;
  }
  versionCache = { ts: Date.now(), data };
  sendJson(res, 200, data);
});

// GET /api/sandboxes — list sandboxes
route('GET', /^\/api\/sandboxes$/, async (req, res) => {
  const r = await msb.runMsbJson(['ls'], { timeoutMs: 20000 });
  const err = cliResult(r);
  if (err) return fail(res, err.status, err.body.message, err.body);
  sendJson(res, 200, { sandboxes: r.json ?? null, raw: r.stdout });
});

// GET /api/sandboxes/:name/inspect
route('GET', /^\/api\/sandboxes\/([^/]+)\/inspect$/, async (req, res, m) => {
  const name = decodeURIComponent(m[1]);
  if (!validName(name)) return fail(res, 400, 'Invalid sandbox name');
  const r = await msb.runMsbJson(['inspect', name], { timeoutMs: 20000 });
  const err = cliResult(r);
  if (err) return fail(res, err.status, err.body.message, err.body);
  sendJson(res, 200, { inspect: r.json ?? null, raw: r.stdout });
});

// GET /api/sandboxes/:name/metrics
route('GET', /^\/api\/sandboxes\/([^/]+)\/metrics$/, async (req, res, m) => {
  const name = decodeURIComponent(m[1]);
  if (!validName(name)) return fail(res, 400, 'Invalid sandbox name');
  const r = await msb.runMsbJson(['metrics', name], { timeoutMs: 20000 });
  const err = cliResult(r);
  if (err) return fail(res, err.status, err.body.message, err.body);
  sendJson(res, 200, { metrics: r.json ?? null, raw: r.stdout });
});

// GET /api/sandboxes/:name/logs?tail=N — captured sandbox output
route('GET', /^\/api\/sandboxes\/([^/]+)\/logs$/, async (req, res, m, url) => {
  const name = decodeURIComponent(m[1]);
  if (!validName(name)) return fail(res, 400, 'Invalid sandbox name');
  const tail = Math.min(parseInt(url.searchParams.get('tail') || '300', 10) || 300, 5000);
  const r = await run(null, ['logs', name, '--tail', String(tail)], { timeoutMs: 20000 });
  const err = cliResult(r);
  if (err) return fail(res, err.status, err.body.message, err.body);
  sendJson(res, 200, { logs: r.stdout, stderr: r.stderr });
});

// POST /api/sandboxes/:name/start|stop|remove
route('POST', /^\/api\/sandboxes\/([^/]+)\/(start|stop|remove)$/, async (req, res, m) => {
  const name = decodeURIComponent(m[1]);
  const action = m[2];
  if (!validName(name)) return fail(res, 400, 'Invalid sandbox name');
  const body = await readBody(req).catch(() => ({}));
  const args = [action === 'remove' ? 'rm' : action, name];
  if (action === 'remove' && body.force) args.push('--force');
  if (action === 'stop') args.push('--timeout', '10');
  const r = await run(`${action} sandbox`, args, { timeoutMs: 120000 });
  const err = cliResult(r);
  if (err) return fail(res, err.status, err.body.message, err.body);
  if (action === 'remove') {
    const bindings = loadBindings();
    if (bindings[name]) { delete bindings[name]; saveBindings(bindings); }
  }
  sendJson(res, 200, { ok: true, stdout: r.stdout, stderr: r.stderr });
});

// POST /api/sandboxes/:name/fork — { name } fork a running sandbox (CoW child)
route('POST', /^\/api\/sandboxes\/([^/]+)\/fork$/, async (req, res, m) => {
  const name = decodeURIComponent(m[1]);
  if (!validName(name)) return fail(res, 400, 'Invalid sandbox name');
  const body = await readBody(req).catch((e) => ({ __error: e.message }));
  if (body.__error) return fail(res, 400, body.__error);
  if (!body.name || !validName(body.name)) return fail(res, 400, 'Valid destination "name" is required');
  const forkArgs = ['fork', name, '--name', body.name];
  // Sandboxes created with a network policy use the host-backed gateway; the CLI
  // refuses to inherit those unless explicitly authorized.
  if (body.inheritResources === true) forkArgs.push('--dangerously-inherit-resources');
  const r = await run('fork sandbox', forkArgs, { timeoutMs: 120000 });
  const err = cliResult(r);
  if (err) return fail(res, err.status, err.body.message, err.body);
  sendJson(res, 200, { ok: true, stdout: r.stdout, stderr: r.stderr });
});

// POST /api/sandboxes — create (boot) a sandbox:
// { name?, image, netPolicy?: 'open'|'allowlist'|'deny', domains?: [], security?, cpus?, memory? }
// A stored net policy for the name is applied when the body omits one.
route('POST', /^\/api\/sandboxes$/, async (req, res) => {
  const body = await readBody(req).catch((e) => ({ __error: e.message }));
  if (body.__error) return fail(res, 400, body.__error);
  const { name, image } = body;
  if (!image || typeof image !== 'string') return fail(res, 400, 'image is required');
  if (name !== undefined && (typeof name !== 'string' || !validName(name))) {
    return fail(res, 400, 'Invalid name');
  }
  let policy = body.netPolicy;
  if (policy !== undefined && !['open', 'allowlist', 'deny'].includes(policy)) {
    return fail(res, 400, 'netPolicy must be open, allowlist, or deny');
  }
  let domains = Array.isArray(body.domains) ? body.domains : [];
  if (policy === undefined) {
    const stored = loadNetPolicies()[name];
    if (stored) {
      policy = stored.mode;
      domains = stored.domains || [];
    }
  }
  const badDomain = domains.find((d) => typeof d !== 'string' || !DOMAIN_RE.test(d));
  if (badDomain) return fail(res, 400, `Invalid domain entry: ${badDomain}`);
  if (body.security !== undefined && !['default', 'restricted'].includes(body.security)) {
    return fail(res, 400, 'security must be default or restricted');
  }
  // A policy object (policyId) supersedes ad-hoc net fields and can supply limits.
  let policyObj = null;
  let effCpus = body.cpus ? Number(body.cpus) : null;
  let effMemory = body.memory ? String(body.memory).trim() : null;
  if (body.policyId) {
    policyObj = loadPolicies()[String(body.policyId).toLowerCase()];
    if (!policyObj) return fail(res, 400, `Unknown policy: ${body.policyId}`);
    if (policyObj.egress.mode !== 'open') { policy = policyObj.egress.mode; domains = policyObj.egress.domains || []; }
    if (effCpus == null) effCpus = policyObj.limits?.cpus ?? null;
    if (!effMemory) effMemory = policyObj.limits?.memory || null;
    if (!name) return fail(res, 400, 'An explicit name is required when applying a policy (the binding is recorded per sandbox name)');
  }
  const args = ['create'];
  if (name) args.push('--name', name);
  args.push(...netPolicyArgs({ mode: policy, domains }));
  if (body.security) args.push('--security', body.security);
  if (effCpus) args.push('--cpus', String(effCpus));
  if (effMemory) args.push('--memory', effMemory);
  args.push(image);
  const r = await run('create sandbox', args, { timeoutMs: 300000 }); // first pull can be slow
  const err = cliResult(r);
  if (err) return fail(res, err.status, err.body.message, err.body);
  if (policyObj) {
    const bindings = loadBindings();
    bindings[name] = { policyId: policyObj.id, boundAt: new Date().toISOString() };
    saveBindings(bindings);
    audit.append({ action: 'apply policy', args: [name, policyObj.id], ok: true, exitCode: null, durationMs: 0 });
  }
  sendJson(res, 200, { ok: true, appliedPolicy: policy || 'open', policyId: policyObj?.id || null, stdout: r.stdout, stderr: r.stderr });
});

// ------------------------------------------------------- sandbox templates
// Saved create-configurations (image, resources, net settings, policy) stored
// in data/sandbox-templates.json — the create form can re-apply or delete them.

const TEMPLATE_FILE = path.join(__dirname, 'data', 'sandbox-templates.json');
function loadTemplates() { return loadJsonFile(TEMPLATE_FILE, {}); }

route('GET', /^\/api\/sandbox-templates$/, async (req, res) => {
  sendJson(res, 200, { templates: loadTemplates() });
});

route('POST', /^\/api\/sandbox-templates$/, async (req, res) => {
  const body = await readBody(req).catch((e) => ({ __error: e.message }));
  if (body.__error) return fail(res, 400, body.__error);
  const id = String(body.id || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)) return fail(res, 400, 'Invalid template name — lowercase letters, digits, . _ - (max 64)');
  const image = String(body.image || '').trim();
  if (!image) return fail(res, 400, 'image is required');
  const t = { id, image, createdAt: new Date().toISOString() };
  if (body.cpus) t.cpus = Number(body.cpus) || null;
  if (body.memory) t.memory = String(body.memory).trim().slice(0, 16);
  if (['default', 'restricted'].includes(body.security)) t.security = body.security;
  if (['open', 'allowlist', 'deny'].includes(body.netPolicy)) t.netPolicy = body.netPolicy;
  if (Array.isArray(body.domains)) t.domains = body.domains.filter((d) => typeof d === 'string' && DOMAIN_RE.test(d)).slice(0, 50);
  if (body.policyId) {
    const pol = loadPolicies()[String(body.policyId).toLowerCase()];
    if (!pol) return fail(res, 400, `Unknown policy: ${body.policyId}`);
    t.policyId = pol.id;
  }
  const all = loadTemplates();
  all[id] = t;
  saveJsonFile(TEMPLATE_FILE, all);
  audit.append({ action: 'save sandbox template', args: [id, image], ok: true, exitCode: null, durationMs: 0 });
  sendJson(res, 200, { ok: true, template: t });
});

route('DELETE', /^\/api\/sandbox-templates\/([^/]+)$/, async (req, res, m) => {
  const id = decodeURIComponent(m[1]).toLowerCase();
  const all = loadTemplates();
  if (!all[id]) return fail(res, 404, `Unknown template: ${id}`);
  delete all[id];
  saveJsonFile(TEMPLATE_FILE, all);
  audit.append({ action: 'delete sandbox template', args: [id], ok: true, exitCode: null, durationMs: 0 });
  sendJson(res, 200, { ok: true });
});

// ------------------------------------------------------- net policies

// GET /api/net-policies — all stored per-sandbox policies
route('GET', /^\/api\/net-policies$/, async (req, res) => {
  sendJson(res, 200, { policies: loadNetPolicies() });
});

// GET/PUT /api/net-policies/:name — stored policy for a sandbox name.
// Applied the next time a sandbox with that name is created via the UI
// (network policy is fixed at sandbox creation by the CLI; see DECISIONS.md).
route('GET', /^\/api\/net-policies\/([^/]+)$/, async (req, res, m) => {
  const name = decodeURIComponent(m[1]);
  if (!validName(name)) return fail(res, 400, 'Invalid sandbox name');
  sendJson(res, 200, { policy: loadNetPolicies()[name] || { mode: 'open', domains: [], stored: false } });
});

route('PUT', /^\/api\/net-policies\/([^/]+)$/, async (req, res, m) => {
  const name = decodeURIComponent(m[1]);
  if (!validName(name)) return fail(res, 400, 'Invalid sandbox name');
  const body = await readBody(req).catch((e) => ({ __error: e.message }));
  if (body.__error) return fail(res, 400, body.__error);
  const { mode, domains } = body;
  if (!['open', 'allowlist', 'deny'].includes(mode)) {
    return fail(res, 400, 'mode must be open, allowlist, or deny');
  }
  const list = Array.isArray(domains) ? domains : [];
  const badDomain = list.find((d) => typeof d !== 'string' || !DOMAIN_RE.test(d));
  if (badDomain) return fail(res, 400, `Invalid domain entry: ${badDomain}`);
  const policies = loadNetPolicies();
  policies[name] = { mode, domains: list, updatedAt: new Date().toISOString() };
  saveNetPolicies(policies);
  // Pure host-side bookkeeping (no CLI call); still audited.
  audit.append({
    action: 'set net policy',
    args: [name, mode, ...list],
    ok: true,
    exitCode: null,
    durationMs: 0,
  });
  sendJson(res, 200, { ok: true, policy: policies[name] });
});

// DELETE /api/net-policies/:name
route('DELETE', /^\/api\/net-policies\/([^/]+)$/, async (req, res, m) => {
  const name = decodeURIComponent(m[1]);
  if (!validName(name)) return fail(res, 400, 'Invalid sandbox name');
  const policies = loadNetPolicies();
  delete policies[name];
  saveNetPolicies(policies);
  audit.append({ action: 'clear net policy', args: [name], ok: true, exitCode: null, durationMs: 0 });
  sendJson(res, 200, { ok: true });
});

// ------------------------------------------------ policy objects (enterprise)
//
// Named, reusable policy objects bundling egress rules, tool (command) rules
// and resource limits. Stored as JSON under data/. Every mutation is audited.
// Enforcement is honest:
//   - egress  -> native CLI flags at create time (--net-default/--net-rule)
//   - limits  -> native CLI flags at create time (--cpus/--memory)
//   - tools   -> msb has NO native command allow-list; enforced at this UI's
//                exec gateway only. Running `msb exec` in a terminal bypasses
//                it, so tool rules are labelled "UI-enforced (advisory)".

const POLICY_FILE = path.join(__dirname, 'data', 'policies.json');
const SANDBOX_POLICY_FILE = path.join(__dirname, 'data', 'sandbox-policies.json');
const POLICY_ID_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/i;
const TOOL_RE = /^[A-Za-z0-9._+-]{1,64}$/;
const MEMORY_RE = /^\d+(M|G|Mi|Gi)$/i;

function loadJsonFile(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function saveJsonFile(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2));
}
function loadPolicies() { return loadJsonFile(POLICY_FILE, {}); }
function savePolicies(p) { saveJsonFile(POLICY_FILE, p); }
function loadBindings() { return loadJsonFile(SANDBOX_POLICY_FILE, {}); }
function saveBindings(b) { saveJsonFile(SANDBOX_POLICY_FILE, b); }

/** Validate + normalize a policy payload. Returns { ok, policy } or { errors }. */
function normalizePolicy(input) {
  const errors = [];
  const eg = input.egress || {};
  const mode = eg.mode || 'open';
  if (!['open', 'allowlist', 'deny'].includes(mode)) errors.push('egress.mode must be open, allowlist, or deny');
  const domains = Array.isArray(eg.domains) ? eg.domains : [];
  for (const d of domains) {
    if (typeof d !== 'string' || !DOMAIN_RE.test(d)) errors.push(`invalid egress domain: ${d}`);
  }
  const tl = input.tools || {};
  const toolMode = tl.mode || 'off';
  if (!['off', 'allow', 'deny'].includes(toolMode)) errors.push('tools.mode must be off, allow, or deny');
  const commands = Array.isArray(tl.commands) ? tl.commands : [];
  for (const c of commands) {
    if (typeof c !== 'string' || !TOOL_RE.test(c)) errors.push(`invalid tool entry: ${c}`);
  }
  if (toolMode !== 'off' && !commands.length) errors.push(`tools.${toolMode} mode needs at least one command`);
  const lm = input.limits || {};
  let cpus = lm.cpus != null ? Number(lm.cpus) : null;
  if (cpus != null && !(Number.isInteger(cpus) && cpus >= 1 && cpus <= 64)) errors.push('limits.cpus must be an integer 1-64');
  let memory = lm.memory != null ? String(lm.memory) : null;
  if (memory !== null && !MEMORY_RE.test(memory)) errors.push('limits.memory must look like 512M or 1G');
  if (errors.length) return { errors };
  return {
    ok: true,
    policy: {
      egress: { mode, domains: [...new Set(domains.map((d) => d.toLowerCase()))].sort() },
      tools: { mode: toolMode, commands: [...new Set(commands.map((c) => c.toLowerCase()))].sort() },
      limits: { cpus, memory },
    },
  };
}

/**
 * Check an exec request against a bound policy's tool rules.
 * Returns { blocked: true, reason } or { blocked: false }.
 * Best-effort by nature: for `sh -c '<script>'` the script is split on
 * control operators and each segment's program checked.
 */
function policyToolCheck(policy, tokens, script) {
  if (!policy || !policy.tools || policy.tools.mode === 'off') return { blocked: false };
  const list = new Set((policy.tools.commands || []).map((c) => c.toLowerCase()));
  const cmds = [];
  const baseOf = (cmd) => String(cmd).replace(/^.*[\\/]/, '').toLowerCase();
  const isShell = (tokens[0] === 'sh' || tokens[0] === 'bash') && tokens[1] === '-c';
  if (isShell) {
    // check each command inside the script, not the shell itself
    for (const seg of String(script || '').split(/(?:\|\||&&|[;&\n])|(?<=\|)/)) {
      const t = seg.trim().split(/\s+/).find((x) => x && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(x) && !x.startsWith('-'));
      if (t) cmds.push(baseOf(t));
    }
    if (!cmds.length) cmds.push(baseOf(tokens[0]));
  } else {
    cmds.push(baseOf(tokens[0]));
  }
  if (policy.tools.mode === 'allow') {
    const bad = cmds.find((c) => !list.has(c));
    if (bad) return { blocked: true, reason: `"${bad}" is not in the tool allow-list` };
  } else {
    const hit = cmds.find((c) => list.has(c));
    if (hit) return { blocked: true, reason: `"${hit}" is on the tool deny-list` };
  }
  return { blocked: false };
}

// GET /api/policies — all policy objects + sandbox bindings
route('GET', /^\/api\/policies$/, async (req, res) => {
  sendJson(res, 200, { policies: loadPolicies(), bindings: loadBindings() });
});

// POST /api/policies — create a policy object
route('POST', /^\/api\/policies$/, async (req, res) => {
  const body = await readBody(req).catch((e) => ({ __error: e.message }));
  if (body.__error) return fail(res, 400, body.__error);
  const id = typeof body.id === 'string' ? body.id.toLowerCase() : '';
  if (!POLICY_ID_RE.test(id)) return fail(res, 400, 'id must match [a-z0-9][a-z0-9._-]{0,62}');
  const policies = loadPolicies();
  if (policies[id]) return fail(res, 409, `Policy "${id}" already exists`);
  const norm = normalizePolicy(body);
  if (!norm.ok) return fail(res, 400, 'Invalid policy: ' + norm.errors.join('; '));
  policies[id] = {
    id,
    label: typeof body.label === 'string' ? body.label.slice(0, 200) : '',
    ...norm.policy,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  savePolicies(policies);
  audit.append({ action: 'policy create', args: [id, norm.policy.egress.mode, ...norm.policy.egress.domains], ok: true, exitCode: null, durationMs: 0 });
  sendJson(res, 200, { ok: true, policy: policies[id] });
});

// PUT /api/policies/:id — update a policy object
route('PUT', /^\/api\/policies\/([^/]+)$/, async (req, res, m) => {
  const id = decodeURIComponent(m[1]).toLowerCase();
  if (!POLICY_ID_RE.test(id)) return fail(res, 400, 'Invalid policy id');
  const body = await readBody(req).catch((e) => ({ __error: e.message }));
  if (body.__error) return fail(res, 400, body.__error);
  const policies = loadPolicies();
  if (!policies[id]) return fail(res, 404, `Policy "${id}" not found`);
  const norm = normalizePolicy(body);
  if (!norm.ok) return fail(res, 400, 'Invalid policy: ' + norm.errors.join('; '));
  policies[id] = {
    ...policies[id],
    label: typeof body.label === 'string' ? body.label.slice(0, 200) : (policies[id].label || ''),
    ...norm.policy,
    updatedAt: new Date().toISOString(),
  };
  savePolicies(policies);
  audit.append({ action: 'policy update', args: [id], ok: true, exitCode: null, durationMs: 0 });
  sendJson(res, 200, { ok: true, policy: policies[id] });
});

// DELETE /api/policies/:id — remove a policy object and its bindings
route('DELETE', /^\/api\/policies\/([^/]+)$/, async (req, res, m) => {
  const id = decodeURIComponent(m[1]).toLowerCase();
  const policies = loadPolicies();
  if (!policies[id]) return fail(res, 404, `Policy "${id}" not found`);
  delete policies[id];
  savePolicies(policies);
  const bindings = loadBindings();
  let unbound = 0;
  for (const [sb, b] of Object.entries(bindings)) {
    if (b.policyId === id) { delete bindings[sb]; unbound++; }
  }
  saveBindings(bindings);
  audit.append({ action: 'policy delete', args: [id, `${unbound} binding(s) cleared`], ok: true, exitCode: null, durationMs: 0 });
  sendJson(res, 200, { ok: true, unbound });
});

// GET /api/sandboxes/:name/policy — binding + effective policy + drift vs inspect
route('GET', /^\/api\/sandboxes\/([^/]+)\/policy$/, async (req, res, m) => {
  const name = decodeURIComponent(m[1]);
  if (!validName(name)) return fail(res, 400, 'Invalid sandbox name');
  const binding = loadBindings()[name];
  if (!binding) return sendJson(res, 200, { bound: false });
  const policy = loadPolicies()[binding.policyId] || null;
  const result = { bound: true, policyId: binding.policyId, boundAt: binding.boundAt, policy, drift: [], inspectError: null };
  // Compare policy intent against the sandbox's actual (inspect) config.
  const r = await msb.runMsbJson(['inspect', name], { timeoutMs: 20000 });
  if (r.code !== 0 || !r.json) {
    result.inspectError = (r.stderr || 'inspect failed').slice(0, 300);
    return sendJson(res, 200, result);
  }
  const cfg = r.json.config || {};
  if (policy) {
    // msb 0.8.5 nests resource limits under config.resources.
    const res = cfg.resources || {};
    const effCpus = res.cpus != null ? Number(res.cpus) : null;
    const memMib = res.memory_mib != null ? Number(res.memory_mib) : null;
    if (policy.limits.cpus != null && effCpus != null && effCpus !== Number(policy.limits.cpus)) {
      result.drift.push({ field: 'vCPUs', effective: String(effCpus), policy: String(policy.limits.cpus), note: 'requires recreate' });
    }
    const memMatch = policy.limits.memory ? /^(\d+)(M|G|Mi|Gi)$/i.exec(policy.limits.memory) : null;
    const polMemMib = memMatch ? parseInt(memMatch[1], 10) * (/^G/i.test(memMatch[2]) ? 1024 : 1) : null;
    if (polMemMib != null && memMib != null && memMib !== polMemMib) {
      result.drift.push({ field: 'memory', effective: memMib + ' MiB', policy: policy.limits.memory, note: 'requires recreate' });
    }
    const net = cfg.network || {};
    const pol = net.policy || {};
    const egressDefault = pol.default_egress || (net.enabled === false ? 'disabled' : 'implicit');
    const effectiveDeny = net.enabled === false || egressDefault === 'deny';
    if (policy.egress.mode === 'allowlist' && !effectiveDeny) {
      result.drift.push({ field: 'egress', effective: 'open', policy: 'allow-list', note: 'requires recreate' });
    } else if (policy.egress.mode === 'deny' && net.enabled !== false) {
      result.drift.push({ field: 'egress', effective: 'enabled', policy: 'deny', note: 'requires recreate' });
    }
  }
  sendJson(res, 200, result);
});

function pickVal(obj, ...keys) {
  for (const k of keys) {
    if (obj == null) return null;
    if (obj[k] != null) return obj[k];
    for (const [kk, vv] of Object.entries(obj)) {
      if (kk.toLowerCase() === k.toLowerCase() && vv != null) return vv;
    }
  }
  return null;
}

// ---------------------------------------------------------- registries

// GET /api/registries — configured registry credentials (metadata only)
route('GET', /^\/api\/registries$/, async (req, res) => {
  // No --format json on this subcommand; return the table as text.
  const r = await msb.runMsb(['registry', 'list'], { timeoutMs: 20000 });
  const err = cliResult(r);
  if (err) return fail(res, err.status, err.body.message, err.body);
  const backend = { os: creds.platform(), store: creds.storeName(), uiManaged: creds.uiManaged() };
  // On macOS also report the UI-managed Keychain entry (existence/username
  // only — the secret is never read back or returned).
  let uiEntry = null;
  if (creds.uiManaged()) {
    const regHosts = [...new Set((r.stdout.match(/[A-Za-z0-9][A-Za-z0-9.\-_:\/]*[A-Za-z0-9]/g) || []))]
      .filter((s) => s.includes('.'));
    uiEntry = [];
    for (const reg of regHosts) {
      const found = await creds.lookup(reg);
      if (found) uiEntry.push({ registry: found.registry, username: found.username });
    }
  }
  sendJson(res, 200, { raw: r.stdout, backend, uiEntry });
});

// POST /api/registries/login — { registry, username, password }
// Password is sent over stdin only (never argv, never audit log, never UI output).
route('POST', /^\/api\/registries\/login$/, async (req, res) => {
  const body = await readBody(req).catch((e) => ({ __error: e.message }));
  if (body.__error) return fail(res, 400, body.__error);
  const { registry, username, password } = body;
  if (!registry || !/^[A-Za-z0-9][A-Za-z0-9.\-_:\/]*$/.test(registry)) {
    return fail(res, 400, 'registry hostname is required (e.g. ghcr.io)');
  }
  if (!username || typeof username !== 'string') return fail(res, 400, 'username is required');
  if (!password || typeof password !== 'string') return fail(res, 400, 'password is required');
  const r = await run('registry login', ['registry', 'login', registry, '--username', username, '--password-stdin'], {
    timeoutMs: 30000,
    input: password,
  });
  const err = cliResult(r);
  if (err) return fail(res, err.status, err.body.message, err.body);
  // macOS: keep a UI-managed Keychain reference copy (best effort — the msb
  // CLI's own keyring entry is authoritative; a failed copy must not fail
  // the login). The secret travels via stdin only, never argv or the audit log.
  let uiCopy = null;
  if (creds.uiManaged()) {
    const saved = await creds.save(registry, username, password);
    uiCopy = saved.ok ? 'stored' : 'failed';
    if (!saved.ok) audit.append({ action: 'registry keychain copy', args: ['registry', registry, '-u', username], ok: false, exitCode: null, stderr: saved.reason });
  }
  sendJson(res, 200, { ok: true, stdout: r.stdout, stderr: r.stderr, uiCopy });
});

// DELETE /api/registries/:registry — logout (remove stored credential)
route('DELETE', /^\/api\/registries\/([^/]+)$/, async (req, res, m) => {
  const registry = decodeURIComponent(m[1]);
  if (!/^[A-Za-z0-9][A-Za-z0-9.\-_:\/]*$/.test(registry)) return fail(res, 400, 'Invalid registry hostname');
  const r = await run('registry logout', ['registry', 'logout', registry], { timeoutMs: 30000 });
  const err = cliResult(r);
  if (err) return fail(res, err.status, err.body.message, err.body);
  // macOS: drop the UI-managed Keychain entry too (best effort).
  if (creds.uiManaged()) await creds.remove(registry);
  sendJson(res, 200, { ok: true, stdout: r.stdout, stderr: r.stderr });
});

// POST /api/exec — { name, command } run a command in a sandbox
route('POST', /^\/api\/exec$/, async (req, res) => {
  const body = await readBody(req).catch((e) => ({ __error: e.message }));
  if (body.__error) return fail(res, 400, body.__error);
  const { name, command } = body;
  if (!name || !validName(name)) return fail(res, 400, 'Invalid sandbox name');
  if (!command || typeof command !== 'string' || !command.trim()) {
    return fail(res, 400, 'command is required');
  }
  // --no-tty keeps output pipe-friendly (no ANSI, no interactive shell).
  // Convenience: `sh -c "<script>"` / `bash -c "<script>"` passes the rest of the
  // line as one argument so pipelines and quoting work from a single-line input.
  const tokens = command.trim().split(/\s+/).filter(Boolean);
  let execArgs;
  let shellScript = null;
  if ((tokens[0] === 'sh' || tokens[0] === 'bash') && tokens[1] === '-c') {
    let rest = command.trim().slice(`${tokens[0]} ${tokens[1]}`.length).trim();
    // rest is passed as a single argv element, so outer quotes the user typed
    // are redundant and would be treated literally — strip one matching layer.
    if ((rest.startsWith('"') && rest.endsWith('"')) || (rest.startsWith("'") && rest.endsWith("'"))) {
      rest = rest.slice(1, -1);
    }
    shellScript = rest;
    execArgs = ['exec', name, '--no-tty', '--', tokens[0], '-c', rest];
  } else {
    execArgs = ['exec', name, '--no-tty', '--', ...tokens];
  }
  // Policy enforcement: tool allow/deny lists are enforced at this gateway.
  // msb has no native command allow-list; running `msb exec` in a terminal
  // bypasses this, so tool rules are labelled UI-enforced (advisory).
  const binding = loadBindings()[name];
  if (binding) {
    const policy = loadPolicies()[binding.policyId];
    const check = policyToolCheck(policy, tokens, shellScript);
    if (check.blocked) {
      audit.append({
        action: `exec blocked in ${name}`,
        args: [policy?.id || binding.policyId, command.trim()],
        ok: false,
        exitCode: null,
        durationMs: 0,
      });
      return fail(res, 403, `Blocked by policy "${policy?.id || binding.policyId}" (${policy?.tools?.mode || 'off'} tool rules): ${check.reason}. Note: this check covers commands routed through msb-ui only.`, { blockedByPolicy: policy?.id || binding.policyId });
    }
  }
  const r = await run(`exec in ${name}`, execArgs, { timeoutMs: 120000 });
  const err = cliResult(r);
  if (err) {
    // A guest command exiting non-zero is a normal exec result the console
    // must render (stdout/stderr + exit code), not an HTTP failure. Only
    // escalate msb-level failures (CLI missing, timeout, sandbox not
    // running/unknown). Heuristic: CLI_ERROR with output and an exit code
    // that isn't an msb-level complaint.
    const guestExit =
      err.status === 500 &&
      typeof err.body.exitCode === 'number' &&
      (r.stdout || r.stderr || '').length > 0 &&
      !/not running|no such|invalid|unknown sandbox|sandbox[^\n]*(not found|doesn't exist|does not exist)/i.test(r.stderr || '');
    if (guestExit) {
      return sendJson(res, 200, { ok: false, exitCode: r.code, stdout: r.stdout, stderr: r.stderr });
    }
    return fail(res, err.status, err.body.message, err.body);
  }
  sendJson(res, 200, { ok: true, exitCode: r.code, stdout: r.stdout, stderr: r.stderr });
});

// GET /api/images
route('GET', /^\/api\/images$/, async (req, res) => {
  const r = await msb.runMsbJson(['image', 'ls'], { timeoutMs: 20000 });
  const err = cliResult(r);
  if (err) return fail(res, err.status, err.body.message, err.body);
  sendJson(res, 200, { images: r.json ?? null, raw: r.stdout });
});

// DELETE /api/images?ref=... — remove a cached image
route('DELETE', /^\/api\/images$/, async (req, res, m, url) => {
  const ref = url.searchParams.get('ref');
  if (!ref) return fail(res, 400, 'ref query parameter is required');
  const r = await run('remove image', ['image', 'rm', ref], { timeoutMs: 60000 });
  const err = cliResult(r);
  if (err) return fail(res, err.status, err.body.message, err.body);
  sendJson(res, 200, { ok: true, stdout: r.stdout, stderr: r.stderr });
});

// POST /api/pull — { ref } pull an image
route('POST', /^\/api\/pull$/, async (req, res) => {
  const body = await readBody(req).catch((e) => ({ __error: e.message }));
  if (body.__error) return fail(res, 400, body.__error);
  if (!body.ref || typeof body.ref !== 'string') return fail(res, 400, 'ref is required');
  const r = await run('pull image', ['pull', body.ref], { timeoutMs: 300000 });
  const err = cliResult(r);
  if (err) return fail(res, err.status, err.body.message, { ...err.body, stdout: r.stdout, stderr: r.stderr });
  sendJson(res, 200, { ok: true, stdout: r.stdout, stderr: r.stderr });
});

// ------------------------------------------------------- file transfer

// 32 MiB per direction — msb copy is a straight file copy; larger transfers
// belong in a registry/volume workflow. The UI warns before attempting.
const MAX_TRANSFER = 32 * 1024 * 1024;
const TRANSFER_TMP = path.join(os.tmpdir(), 'msb-ui-transfers');

async function ensureTransferTmp() {
  await fs.promises.mkdir(TRANSFER_TMP, { recursive: true });
}

// Stream a raw request body (not JSON) to a temp file with a hard size cap.
function streamToTempFile(req) {
  return new Promise((resolve, reject) => {
    ensureTransferTmp().then(() => {
      const tmp = path.join(TRANSFER_TMP, `up-${Date.now()}-${Math.random().toString(36).slice(2)}`);
      const ws = fs.createWriteStream(tmp);
      let size = 0;
      let failed = false;
      const abort = (err) => {
        if (failed) return;
        failed = true;
        reject(err);
        req.destroy();
        ws.destroy();
        fs.promises.unlink(tmp).catch(() => {});
      };
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_TRANSFER) {
          const e = new Error(`File exceeds the ${MAX_TRANSFER / 1048576} MiB transfer limit`);
          e.tooLarge = true;
          abort(e);
        }
      });
      req.pipe(ws);
      ws.on('finish', () => resolve({ tmp, size }));
      ws.on('error', reject);
      req.on('error', (e) => abort(e));
    }, reject);
  });
}

// POST /api/files/upload — raw bytes body; headers: x-sandbox, x-dest-dir,
// x-filename (URL-encoded). Lands at <dest-dir>/<filename> in the guest.
route('POST', /^\/api\/files\/upload$/, async (req, res) => {
  const sandbox = req.headers['x-sandbox'];
  const destDir = req.headers['x-dest-dir'] || '/tmp';
  let filename = req.headers['x-filename'] || 'upload.bin';
  try { filename = decodeURIComponent(filename); } catch { /* keep raw */ }
  if (!sandbox || !validName(sandbox)) return fail(res, 400, 'x-sandbox header is required');
  if (!/^\/[A-Za-z0-9._\/-]*$/.test(destDir) || destDir.includes('..')) {
    return fail(res, 400, 'Invalid destination directory (absolute path, no "..")');
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(filename)) {
    return fail(res, 400, 'Invalid file name (no path separators)');
  }
  let tmp = null;
  try {
    const r = await streamToTempFile(req);
    tmp = r.tmp;
    if (r.size === 0) return fail(res, 400, 'Empty upload');
    const dest = `${sandbox}:${destDir.replace(/\/+$/, '')}/${filename}`;
    const out = await run('copy file in', ['copy', tmp, dest], { timeoutMs: 120000 });
    const err = cliResult(out);
    if (err) return fail(res, err.status, err.body.message, err.body);
    sendJson(res, 200, { ok: true, dest, size: r.size, stdout: out.stdout, stderr: out.stderr });
  } catch (e) {
    fail(res, e.tooLarge ? 413 : 500, e.message);
  } finally {
    if (tmp) fs.promises.unlink(tmp).catch(() => {});
  }
});

// GET /api/files/download?sandbox=X&path=/abs/guest/path
route('GET', /^\/api\/files\/download$/, async (req, res, m, url) => {
  const sandbox = url.searchParams.get('sandbox');
  const gpath = url.searchParams.get('path') || '';
  if (!sandbox || !validName(sandbox)) return fail(res, 400, 'sandbox is required');
  if (!gpath.startsWith('/') || gpath.length > 500 || gpath.includes('\n')) {
    return fail(res, 400, 'path must be an absolute guest path');
  }
  await ensureTransferTmp();
  const tmp = path.join(TRANSFER_TMP, `down-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  try {
    const out = await run('copy file out', ['copy', `${sandbox}:${gpath}`, tmp], { timeoutMs: 120000 });
    const err = cliResult(out);
    if (err) return fail(res, err.status, err.body.message, err.body);
    const st = fs.statSync(tmp);
    if (st.size > MAX_TRANSFER) {
      fs.promises.unlink(tmp).catch(() => {});
      return fail(res, 413, `File exceeds the ${MAX_TRANSFER / 1048576} MiB transfer limit`);
    }
    const name = (path.basename(gpath) || 'download').replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${name}"`,
      'Content-Length': st.size,
      'Cache-Control': 'no-store',
    });
    fs.createReadStream(tmp).pipe(res);
  } catch (e) {
    fail(res, 500, e.message);
  } finally {
    fs.promises.unlink(tmp).catch(() => {});
  }
});

// ---------------------------------------------------------- snapshots

// GET /api/snapshots — list groups
route('GET', /^\/api\/snapshots$/, async (req, res) => {
  const r = await msb.runMsbJson(['snap', 'list'], { timeoutMs: 20000 });
  const err = cliResult(r);
  if (err) return fail(res, err.status, err.body.message, err.body);
  sendJson(res, 200, { snapshots: r.json ?? null, raw: r.stdout });
});

// POST /api/snapshots/restore — { snapshot, name } restore into a new sandbox
// (registered before the GET-by-group route so "restore" is not read as a group name)
route('POST', /^\/api\/snapshots\/restore$/, async (req, res) => {
  const body = await readBody(req).catch((e) => ({ __error: e.message }));
  if (body.__error) return fail(res, 400, body.__error);
  // Accepts a group name, a member reference (group:checkpoint), or a snapshot ID.
  if (!body.snapshot || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}(:[A-Za-z0-9][A-Za-z0-9._-]{0,62})?$/.test(body.snapshot)) {
    return fail(res, 400, 'Valid "snapshot" (group, group:checkpoint, or snapshot ID) is required');
  }
  if (!body.name || !validName(body.name)) return fail(res, 400, 'Valid destination "name" is required');
  const r = await run('restore snapshot', ['snap', 'restore', body.snapshot, '--name', body.name], {
    timeoutMs: 300000,
  });
  const err = cliResult(r);
  if (err) return fail(res, err.status, err.body.message, err.body);
  sendJson(res, 200, { ok: true, stdout: r.stdout, stderr: r.stderr });
});

// POST /api/snapshots — { sandbox, group?, name? } capture a snapshot
route('POST', /^\/api\/snapshots$/, async (req, res) => {
  const body = await readBody(req).catch((e) => ({ __error: e.message }));
  if (body.__error) return fail(res, 400, body.__error);
  if (!body.sandbox || !validName(body.sandbox)) return fail(res, 400, 'Valid "sandbox" is required');
  if (body.group !== undefined && !validName(body.group)) return fail(res, 400, 'Invalid group name');
  if (body.name !== undefined && !validName(body.name)) return fail(res, 400, 'Invalid checkpoint name');
  const args = ['snap', 'create'];
  if (body.group) args.push(body.group);
  args.push('--sandbox', body.sandbox);
  if (body.name) args.push('--name', body.name);
  const r = await run('create snapshot', args, { timeoutMs: 300000 });
  const err = cliResult(r);
  if (err) return fail(res, err.status, err.body.message, err.body);
  sendJson(res, 200, { ok: true, stdout: r.stdout, stderr: r.stderr });
});

// GET /api/snapshots/:group — list checkpoints in a group
route('GET', /^\/api\/snapshots\/([^/]+)$/, async (req, res, m) => {
  const group = decodeURIComponent(m[1]);
  if (!validName(group)) return fail(res, 400, 'Invalid group name');
  const r = await msb.runMsbJson(['snap', 'list', group], { timeoutMs: 20000 });
  const err = cliResult(r);
  if (err) return fail(res, err.status, err.body.message, err.body);
  sendJson(res, 200, { checkpoints: r.json ?? null, raw: r.stdout });
});

// DELETE /api/snapshots/:group?checkpoint=<id>|all=1
route('DELETE', /^\/api\/snapshots\/([^/]+)$/, async (req, res, m, url) => {
  const group = decodeURIComponent(m[1]);
  if (!validName(group)) return fail(res, 400, 'Invalid group name');
  const checkpoint = url.searchParams.get('checkpoint');
  const all = url.searchParams.get('all') === '1';
  if (!checkpoint && !all) {
    return fail(res, 400, 'Either "checkpoint" or "all=1" is required (bare group removal is never implied)');
  }
  const args = ['snap', 'remove', group];
  if (checkpoint) args.push('--checkpoint', checkpoint);
  if (all) args.push('--all');
  const r = await run('remove snapshot', args, { timeoutMs: 60000 });
  const err = cliResult(r);
  if (err) return fail(res, err.status, err.body.message, err.body);
  sendJson(res, 200, { ok: true, stdout: r.stdout, stderr: r.stderr });
});

// ------------------------------------------------------------- schedules

// Recurring jobs (start/stop a sandbox, capture a snapshot, clean up crashed
// sandboxes). IMPORTANT: schedules only fire while this msb-ui server process
// is running — it is a plain in-process setInterval, not a system scheduler.
// Runs missed while the server was down are skipped (nextRun is recomputed to
// the next future time on load and after each run), never replayed.
const SCHEDULE_FILE = path.join(__dirname, 'data', 'schedules.json');
const SCHEDULE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const SCHED_ACTIONS = ['start', 'stop', 'snapshot', 'cleanup'];

function loadSchedules() { return loadJsonFile(SCHEDULE_FILE, {}); }
function saveSchedules(s) { saveJsonFile(SCHEDULE_FILE, s); }

function scheduleDescribe(s) {
  if (s.everyMinutes) return `every ${s.everyMinutes}m`;
  return `daily at ${s.atTime}`;
}

function computeNextRun(s, from = Date.now()) {
  if (s.everyMinutes) return from + s.everyMinutes * 60000;
  const [hh, mm] = String(s.atTime).split(':').map(Number);
  const d = new Date(from);
  d.setHours(hh, mm, 0, 0);
  if (d.getTime() <= from) d.setDate(d.getDate() + 1);
  return d.getTime();
}

/** Execute one schedule. Returns { ok, detail }. Errors are captured, not thrown. */
async function executeSchedule(s) {
  if (s.action === 'cleanup') {
    const lr = await msb.runMsbJson(['ls'], { timeoutMs: 20000 });
    if (lr.notInstalled) return { ok: false, detail: 'msb CLI not installed' };
    if (lr.code !== 0) return { ok: false, detail: (lr.stderr || 'msb ls failed').slice(0, 300) };
    const list = Array.isArray(lr.json) ? lr.json : [];
    const crashed = list.filter((sb) => /crash|error|fail/i.test(String(sb.status || '')));
    if (!crashed.length) return { ok: true, detail: 'nothing to clean up' };
    const results = [];
    for (const sb of crashed) {
      const r = await run('scheduled cleanup', ['rm', String(sb.name), '--force'], { timeoutMs: 60000 });
      results.push(`${sb.name}:${r.code === 0 ? 'removed' : 'FAILED'}`);
    }
    return { ok: results.every((x) => x.endsWith('removed')), detail: results.join(', ').slice(0, 300) };
  }
  const verbs = { start: 'start', stop: 'stop', snapshot: 'snapshot' };
  const argsets = {
    start: ['start', s.sandbox],
    stop: ['stop', s.sandbox, '--timeout', '10'],
    snapshot: ['snap', 'create', ...(s.group ? [s.group] : []), '--sandbox', s.sandbox],
  };
  const timeoutMs = s.action === 'snapshot' ? 300000 : 120000;
  const r = await run(`scheduled ${verbs[s.action]}`, argsets[s.action], { timeoutMs });
  if (r.notInstalled) return { ok: false, detail: 'msb CLI not installed' };
  const detail = (r.code === 0 ? (r.stdout || 'ok') : (r.stderr || `exit ${r.code}`)).trim();
  return { ok: r.code === 0, detail: detail.slice(0, 300) };
}

const runningScheduleIds = new Set();

async function recordScheduleRun(all, s) {
  runningScheduleIds.add(s.id);
  try {
    const result = await executeSchedule(s);
    s.lastRun = { ts: Date.now(), ok: result.ok, detail: result.detail || '', by: 'scheduler' };
  } catch (e) {
    s.lastRun = { ts: Date.now(), ok: false, detail: String(e.message || e).slice(0, 300), by: 'scheduler' };
  } finally {
    // Always advance nextRun — even on failure — so a broken job cannot spin the tick.
    s.nextRun = computeNextRun(s);
    runningScheduleIds.delete(s.id);
  }
}

async function scheduleTick() {
  try {
    const all = loadSchedules();
    let changed = false;
    const now = Date.now();
    for (const s of Object.values(all)) {
      if (!s.enabled || runningScheduleIds.has(s.id)) continue;
      if ((s.nextRun || 0) > now) continue;
      changed = true;
      await recordScheduleRun(all, s);
    }
    if (changed) saveSchedules(all);
  } catch { /* a scheduler tick must never crash the server */ }
}

function initSchedules() {
  const all = loadSchedules();
  let changed = false;
  const now = Date.now();
  for (const s of Object.values(all)) {
    if (!s.nextRun || s.nextRun < now) { s.nextRun = computeNextRun(s); changed = true; } // skip missed runs
  }
  if (changed) saveSchedules(all);
  setInterval(scheduleTick, 30000).unref();
}

// GET /api/schedules — list schedules
route('GET', /^\/api\/schedules$/, async (req, res) => {
  sendJson(res, 200, { schedules: Object.values(loadSchedules()) });
});

// POST /api/schedules — create or replace:
// { id, action: start|stop|snapshot|cleanup, sandbox?, group?, atTime? "HH:MM" | everyMinutes?, enabled? }
route('POST', /^\/api\/schedules$/, async (req, res) => {
  const body = await readBody(req).catch((e) => ({ __error: e.message }));
  if (body.__error) return fail(res, 400, body.__error);
  const id = typeof body.id === 'string' ? body.id.trim() : '';
  if (!SCHEDULE_ID_RE.test(id)) return fail(res, 400, 'Invalid id (lowercase letters, digits, . _ -)');
  if (!SCHED_ACTIONS.includes(body.action)) return fail(res, 400, 'action must be one of: ' + SCHED_ACTIONS.join(', '));
  let sandbox;
  if (body.action !== 'cleanup') {
    if (typeof body.sandbox !== 'string' || !validName(body.sandbox)) return fail(res, 400, 'Valid "sandbox" is required');
    sandbox = body.sandbox;
  }
  let group;
  if (body.action === 'snapshot' && body.group !== undefined) {
    if (!validName(body.group)) return fail(res, 400, 'Invalid snapshot group name');
    group = body.group;
  }
  const s = { id, action: body.action, sandbox, group };
  if (body.everyMinutes !== undefined) {
    const mins = Number(body.everyMinutes);
    if (!Number.isInteger(mins) || mins < 1 || mins > 7 * 24 * 60) return fail(res, 400, 'everyMinutes must be 1..10080');
    s.everyMinutes = mins;
  } else {
    if (typeof body.atTime !== 'string' || !TIME_RE.test(body.atTime)) return fail(res, 400, 'atTime must be HH:MM (24h)');
    s.atTime = body.atTime;
  }
  const all = loadSchedules();
  const prev = all[id] || {};
  s.enabled = body.enabled !== false;
  if (typeof body.label === 'string' && body.label.trim()) s.label = body.label.trim().slice(0, 80);
  s.createdAt = prev.createdAt || new Date().toISOString();
  if (prev.lastRun) s.lastRun = prev.lastRun;
  s.nextRun = computeNextRun(s);
  all[id] = s;
  saveSchedules(all);
  audit.append({ action: 'save schedule', args: [id, body.action, sandbox || ''], ok: true, exitCode: 0, durationMs: 0 });
  sendJson(res, 200, { ok: true, schedule: s });
});

// POST /api/schedules/:id/run — trigger immediately (does not change nextRun)
route('POST', /^\/api\/schedules\/([^/]+)\/run$/, async (req, res, m) => {
  const id = decodeURIComponent(m[1]);
  const all = loadSchedules();
  const s = all[id];
  if (!s) return fail(res, 404, 'No such schedule');
  if (runningScheduleIds.has(id)) return fail(res, 409, 'Schedule is already running');
  audit.append({ action: 'run schedule now', args: [id], ok: true, exitCode: 0, durationMs: 0 });
  const result = await executeSchedule(s);
  s.lastRun = { ts: Date.now(), ok: result.ok, detail: result.detail || '', by: 'manual' };
  saveSchedules(all);
  sendJson(res, 200, { ok: result.ok, detail: result.detail, lastRun: s.lastRun });
});

// POST /api/schedules/:id/enabled — { enabled: bool } pause/resume
route('POST', /^\/api\/schedules\/([^/]+)\/enabled$/, async (req, res, m) => {
  const id = decodeURIComponent(m[1]);
  const body = await readBody(req).catch(() => ({}));
  const all = loadSchedules();
  const s = all[id];
  if (!s) return fail(res, 404, 'No such schedule');
  s.enabled = !!body.enabled;
  if (s.enabled) s.nextRun = computeNextRun(s); // resuming from now, not from a stale due time
  saveSchedules(all);
  audit.append({ action: s.enabled ? 'resume schedule' : 'pause schedule', args: [id], ok: true, exitCode: 0, durationMs: 0 });
  sendJson(res, 200, { ok: true, schedule: s });
});

// DELETE /api/schedules/:id
route('DELETE', /^\/api\/schedules\/([^/]+)$/, async (req, res, m) => {
  const id = decodeURIComponent(m[1]);
  const all = loadSchedules();
  if (!all[id]) return fail(res, 404, 'No such schedule');
  delete all[id];
  saveSchedules(all);
  audit.append({ action: 'delete schedule', args: [id], ok: true, exitCode: 0, durationMs: 0 });
  sendJson(res, 200, { ok: true });
});

// ------------------------------------------------------------- audit

// GET /api/audit?limit=N — recent mutating operations (newest first)
route('GET', /^\/api\/audit$/, async (req, res, m, url) => {
  const limit = Math.min(parseInt(url.searchParams.get('limit') || '200', 10) || 200, 1000);
  sendJson(res, 200, { entries: audit.recent(limit) });
});

// ---------------------------------------------------------- telemetry (OTel)

// GET /api/otel — exporter config + status
route('GET', /^\/api\/otel$/, async (req, res) => {
  sendJson(res, 200, { config: otel.getConfig(), status: otel.getStatus() });
});

// PUT /api/otel — { enabled?, endpoint?, serviceName?, intervalSeconds?, headers? }
route('PUT', /^\/api\/otel$/, async (req, res) => {
  const body = await readBody(req).catch((e) => ({ __error: e.message }));
  if (body.__error) return fail(res, 400, body.__error);
  const before = otel.getConfig();
  const config = otel.saveConfig(body);
  const changes = [];
  for (const k of ['enabled', 'endpoint', 'serviceName', 'intervalSeconds']) {
    if (before[k] !== config[k]) changes.push(`${k}: ${before[k]} -> ${config[k]}`);
  }
  // Header values are secrets — audit only the key NAMES that changed.
  const bh = before.headers || {};
  const nh = config.headers || {};
  for (const k of [...new Set([...Object.keys(bh), ...Object.keys(nh)])].sort()) {
    if (!(k in bh)) changes.push(`headers: added ${k}`);
    else if (!(k in nh)) changes.push(`headers: removed ${k}`);
    else if (bh[k] !== nh[k]) changes.push(`headers: changed ${k}`);
  }
  audit.append({ action: 'update otel config', args: changes.length ? changes : ['no change'], ok: true, exitCode: null, durationMs: 0 });
  sendJson(res, 200, { ok: true, config, status: otel.getStatus() });
});

// POST /api/otel/test — run one export cycle now and report the result
route('POST', /^\/api\/otel\/test$/, async (req, res) => {
  const result = await otel.exportOnce();
  sendJson(res, 200, { ...result, status: otel.getStatus() });
});

// ---------------------------------------------------------------- self-update
//
// Conservative msb-ui updater. GET checks (fetch + compare, read-only);
// POST pulls with --ff-only and never touches local changes. The server
// process itself is NOT restarted — pulling changes to server.js needs a
// restart, so the response carries a hint and the UI says so.

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execFileP = promisify(execFile);

async function git(args, timeoutMs = 30000) {
  const r = await execFileP('git', ['-C', __dirname, ...args], { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
  return `${r.stdout || ''}${r.stderr || ''}`.trim();
}

route('GET', /^\/api\/self\/update$/, async (req, res) => {
  const out = { isGitRepo: true, local: null, remote: null, behind: 0, ahead: 0, commits: [], dirty: false, note: null };
  try {
    out.local = (await git(['rev-parse', 'HEAD'])).trim();
    const status = await git(['status', '--porcelain']);
    out.dirty = status.length > 0;
    try {
      await git(['fetch', 'origin', 'main'], 45000);
    } catch (e) {
      out.note = `git fetch failed: ${String(e.message).slice(0, 200)}`;
      return sendJson(res, 200, out);
    }
    out.remote = (await git(['rev-parse', 'origin/main'])).trim();
    const counts = (await git(['rev-list', '--left-right', '--count', 'HEAD...origin/main'])).split(/\s+/).map(Number);
    out.ahead = counts[0] || 0; out.behind = counts[1] || 0;
    if (out.behind > 0) {
      const log = await git(['log', '--oneline', `HEAD..origin/main`]);
      out.commits = log.split(/\r?\n/).filter(Boolean).slice(0, 50);
    }
  } catch (e) {
    out.isGitRepo = false;
    out.note = `not a git checkout or git unavailable: ${String(e.message).slice(0, 200)}`;
  }
  sendJson(res, 200, out);
});

route('POST', /^\/api\/self\/update$/, async (req, res) => {
  const out = { ok: false };
  try {
    const status = await git(['status', '--porcelain']);
    if (status.length > 0) {
      audit.append({ action: 'self update', args: ['refused: local changes present'], ok: false, exitCode: null, durationMs: 0 });
      return fail(res, 409, 'Local changes would be overwritten by a pull. Commit or stash them first (git status in the repo).');
    }
    const before = (await git(['rev-parse', 'HEAD'])).trim();
    const pullOut = await git(['pull', '--ff-only', 'origin', 'main'], 60000);
    const after = (await git(['rev-parse', 'HEAD'])).trim();
    audit.append({ action: 'self update', args: [`git pull --ff-only`, `${before.slice(0, 8)} -> ${after.slice(0, 8)}`], ok: true, exitCode: null, durationMs: 0 });
    sendJson(res, 200, {
      ok: true, before, after, changed: before !== after,
      output: pullOut.slice(0, 2000),
      restartHint: before !== after
        ? 'Update applied. Restart the server (re-run msb-ui, or Ctrl+C + npm start) to run the new code.'
        : 'Already up to date — no restart needed.',
    });
  } catch (e) {
    audit.append({ action: 'self update', args: ['pull failed'], ok: false, exitCode: null, stderr: String(e.message).slice(0, 300) });
    fail(res, 500, `Self-update failed: ${String(e.message).slice(0, 300)}`);
  }
});

// ---------------------------------------------------------------- alert delivery

// GET /api/alerts-config — alert delivery settings. URL/header values are
// secrets: the UI receives them (local owner), but they are never written to
// the audit log, status output or error messages.
route('GET', /^\/api\/alerts-config$/, async (req, res) => {
  sendJson(res, 200, { config: alerts.getConfig(), status: alerts.getStatus() });
});

// PUT /api/alerts-config — update alert delivery settings. The audit trail
// records only which flags/keys changed — never values.
route('PUT', /^\/api\/alerts-config$/, async (req, res) => {
  const body = await readBody(req).catch((e) => ({ __error: e.message }));
  if (body.__error) return fail(res, 400, body.__error);
  const before = alerts.getConfig();
  const changes = [];
  if (body.webhook) {
    const after = alerts.saveConfig({ webhook: body.webhook }).webhook;
    if (before.webhook.enabled !== after.enabled) changes.push(`webhook: ${after.enabled ? 'enabled' : 'disabled'}`);
    if (before.webhook.url !== after.url) changes.push('webhook: url changed');
    const bk = Object.keys(before.webhook.headers).sort().join(',');
    const ak = Object.keys(after.headers).sort().join(',');
    if (bk !== ak) changes.push(`webhook: header names [${ak || 'none'}]`);
  }
  if (body.types) {
    const t = alerts.saveConfig({ types: body.types }).types;
    changes.push(`types: ${Object.entries(t).map(([k, v]) => `${k}=${v ? 'on' : 'off'}`).join(' ')}`);
  }
  audit.append({ action: 'update alert config', args: changes.length ? changes : ['no change'], ok: true, exitCode: null, durationMs: 0 });
  sendJson(res, 200, { config: alerts.getConfig(), status: alerts.getStatus() });
});

// POST /api/alerts/test — fire a synthetic webhook delivery (config only)
route('POST', /^\/api\/alerts\/test$/, async (req, res) => {
  const c = alerts.getConfig();
  if (!c.webhook.enabled || !c.webhook.url) return fail(res, 400, 'No webhook configured — enable one first.');
  try {
    await alerts.testDispatch();
    sendJson(res, 200, { ok: true });
  } catch (e) {
    sendJson(res, 200, { ok: false, error: String(e.message || e).slice(0, 200) });
  }
});

// ---------------------------------------------------------------- state backup/restore
// Export/import the UI's data/ state as a single JSON document.
// Included: policies, sandbox-policy bindings, net policies, templates,
// schedules, plus otel/alerts config with secret values REDACTED (header
// values, webhook URL — never written to an export). Registry credentials
// live in the OS credential store and are never touched. The audit log is
// excluded unless ?audit=1 is passed on export.

const BACKUP_FILES = ['policies.json', 'sandbox-policies.json', 'net-policies.json', 'sandbox-templates.json', 'schedules.json'];
const REDACTED = '***redacted***';

function redactOtelConfig(o) {
  const out = { ...o, headers: {} };
  for (const [k] of Object.entries(o?.headers || {})) out.headers[k] = REDACTED;
  return out;
}
function redactAlertsConfig(a) {
  return {
    webhook: { enabled: !!a?.webhook?.enabled, url: a?.webhook?.url ? REDACTED : '', headers: Object.fromEntries(Object.keys(a?.webhook?.headers || {}).map((k) => [k, REDACTED])) },
    types: { ...(a?.types || {}) },
  };
}

// GET /api/state-backup?audit=1 — download all UI state as JSON
route('GET', /^\/api\/state-backup$/, async (req, res, m, url) => {
  const files = {};
  for (const f of BACKUP_FILES) files[f] = loadJsonFile(path.join(__dirname, 'data', f), {});
  files['otel.json'] = redactOtelConfig(loadJsonFile(path.join(__dirname, 'data', 'otel.json'), {}));
  files['alerts.json'] = redactAlertsConfig(loadJsonFile(path.join(__dirname, 'data', 'alerts.json'), {}));
  const doc = {
    msbUiBackup: 1,
    exportedAt: new Date().toISOString(),
    files,
  };
  if (url.searchParams.get('audit') === '1') doc.audit = audit.recent(100000);
  audit.append({ action: 'export state backup', args: [url.searchParams.get('audit') === '1' ? 'incl-audit' : 'no-audit'], ok: true, exitCode: null, durationMs: 0 });
  sendJson(res, 200, doc);
});

// POST /api/state-backup/restore — { files: {...}, audit?: [...] }
// Validates the allow-list and shapes; skips redacted secret placeholders so
// an export never clobbers live secrets with "***redacted***".
route('POST', /^\/api\/state-backup\/restore$/, async (req, res) => {
  const body = await readBody(req).catch((e) => ({ __error: e.message }));
  if (body.__error) return fail(res, 400, body.__error);
  if (!body.files || typeof body.files !== 'object') return fail(res, 400, 'files object is required');
  const incoming = {};
  const applied = [];
  for (const [name, val] of Object.entries(body.files)) {
    if (!BACKUP_FILES.includes(name) && name !== 'otel.json' && name !== 'alerts.json') {
      return fail(res, 400, `Refusing unknown file: ${name}`);
    }
    if (val === null || typeof val !== 'object' || Array.isArray(val)) return fail(res, 400, `${name} must be a JSON object`);
    if (name === 'otel.json' || name === 'alerts.json') {
      // keep the live secret where the export carries a placeholder
      const live = loadJsonFile(path.join(__dirname, 'data', name), {});
      const scrub = (o) => {
        if (o && typeof o === 'object' && !Array.isArray(o)) {
          for (const [k, v] of Object.entries(o)) {
            if (v === REDACTED) delete o[k];
            else scrub(v);
          }
        }
      };
      scrub(val);
      // merge: keys absent from the export keep their live value
      incoming[name] = { ...live, ...val };
    } else {
      incoming[name] = val;
    }
  }
  for (const name of Object.keys(incoming)) {
    if (name === 'schedules.json') {
      // recompute next-run so restored schedules do not fire a catch-up storm
      const now = Date.now();
      for (const s of Object.values(incoming[name])) {
        if (!s.nextRun || s.nextRun < now) s.nextRun = computeNextRun(s);
      }
    }
    saveJsonFile(path.join(__dirname, 'data', name), incoming[name]);
    applied.push(name);
  }
  if (Array.isArray(body.audit)) {
    const lines = body.audit.filter((e) => e && typeof e === 'object').map((e) => JSON.stringify(e));
    if (lines.length) fs.appendFileSync(path.join(__dirname, 'data', 'audit.jsonl'), lines.join('\n') + '\n');
    applied.push(`audit(+${lines.length})`);
  }
  audit.append({ action: 'restore state backup', args: applied, ok: true, exitCode: null, durationMs: 0 });
  sendJson(res, 200, { ok: true, applied });
});

// ---------------------------------------------------------------- server

function serveStatic(req, res, pathname) {
  let file = path.normalize(path.join(PUBLIC_DIR, pathname === '/' ? 'index.html' : pathname));
  if (!file.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not found');
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(url.pathname);

  if (pathname.startsWith('/api/')) {
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = pathname.match(r.pattern);
      if (m) {
        try {
          await r.handler(req, res, m, url);
        } catch (e) {
          fail(res, 500, e.message || 'Internal error');
        }
        return;
      }
    }
    return fail(res, 404, `No API route for ${req.method} ${pathname}`);
  }

  serveStatic(req, res, pathname);
});

// Periodically clear the binary cache so a freshly-installed msb is picked up
// even if the very first probe ran before it existed.
setInterval(() => msb.resetCache(), 30000).unref();

otel.init(); // opt-in OTLP metrics export (data/otel.json)
alerts.init(); // opt-in alert webhook delivery (data/alerts.json)
initSchedules(); // in-process scheduler for data/schedules.json (only fires while this server runs)

server.listen(PORT, HOST, () => {
  console.log(`msb-ui listening on http://${HOST}:${PORT}`);
  msb.probe().then((p) => {
    if (p.installed) console.log(`msb detected: ${p.version} at ${p.binPath}`);
    else console.log('msb CLI not found yet — UI will keep re-checking every 30s.');
  }).catch(() => { /* probe failure must never take the server down */ });
});