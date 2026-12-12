'use strict';

/**
 * Host credential-store abstraction for msb-ui registry credentials.
 *
 * The primary store is always the OS keyring, reached through the msb CLI
 * (`msb registry login/logout ... --password-stdin`), which writes to
 * Windows Credential Manager (Windows), macOS Keychain (macOS) or
 * Secret Service (Linux) — see https://docs.microsandbox.dev/configuration
 * (auth.store: "keyring").
 *
 * On macOS this module additionally keeps a UI-managed reference copy in the
 * Keychain under the `msb-ui` service prefix, via the `security` CLI, so the
 * UI has a credential layer of its own that stays valid even if msb stores
 * its secret separately (msb keeps only metadata in ~/.microsandbox/config.json).
 *
 * Security rules:
 *  - Secret values are only ever passed via stdin, never argv, never logged.
 *  - Read-back is existence/username only; secret bytes are never returned
 *    to callers or surfaces other than re-injection into the CLI.
 *
 * NOTE: the macOS paths are implemented defensively and are UNTESTED — the
 * msb-ui dev host is Windows. See DECISIONS.md.
 */

const { spawn } = require('node:child_process');

const SERVICE_PREFIX = 'msb-ui';

function platform() {
  return process.platform; // 'win32' | 'darwin' | 'linux' | ...
}

/** Human-readable name of the effective store for the current OS. */
function storeName() {
  switch (platform()) {
    case 'win32': return 'Windows Credential Manager';
    case 'darwin': return 'macOS Keychain';
    case 'linux': return 'Linux Secret Service (keyring)';
    default: return 'OS keyring (via msb CLI)';
  }
}

/** Whether this module keeps its own UI-managed entries on this OS. */
function uiManaged() {
  return platform() === 'darwin';
}

function serviceFor(registry) {
  return `${SERVICE_PREFIX} ${registry}`;
}

/**
 * Run a host command and capture output. Never logs the command's stdin.
 * Resolves { code, stdout, stderr }; never rejects on non-zero exit.
 */
function exec(bin, args, { input = null, timeoutMs = 15000 } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let done = false;
    const child = spawn(bin, args, { windowsHide: true, env: process.env });
    const finish = (out) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(out);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish({ code: -1, stdout, stderr: 'timed out' });
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (err) => finish({ code: -1, stdout, stderr: err.message }));
    child.on('close', (code) => finish({ code, stdout, stderr }));
    if (input != null) {
      child.stdin.on('error', () => { /* EPIPE when the process exits early */ });
      child.stdin.end(String(input));
    } else {
      child.stdin.end();
    }
  });
}

/**
 * Save the UI-managed macOS Keychain entry (best effort; the msb CLI store
 * is authoritative). The password goes to `security add-generic-password`
 * over stdin via `-w` (read from stdin when not a tty), never argv.
 * Resolves { ok, reason? } — callers must not treat failure as fatal.
 */
async function save(registry, username, password) {
  if (!uiManaged()) return { ok: true, skipped: true };
  const r = await exec('security', ['add-generic-password', '-U', '-a', String(username), '-s', serviceFor(registry), '-w'], {
    input: String(password),
  });
  if (r.code !== 0) return { ok: false, reason: `security add-generic-password exited ${r.code}: ${(r.stderr || '').trim().slice(0, 200)}` };
  return { ok: true };
}

/**
 * Existence + username check for the UI-managed entry. The secret is
 * discarded; only metadata is returned. Resolves null when absent or on
 * non-macOS platforms.
 */
async function lookup(registry) {
  if (!uiManaged()) return null;
  const r = await exec('security', ['find-generic-password', '-s', serviceFor(registry)]);
  if (r.code !== 0) return null;
  const userMatch = (r.stdout || '').match(/"acct"<blob>="([^"]*)"/);
  return { registry, service: serviceFor(registry), username: userMatch ? userMatch[1] : null };
}

/** Remove the UI-managed entry (best effort). */
async function remove(registry) {
  if (!uiManaged()) return { ok: true, skipped: true };
  const r = await exec('security', ['delete-generic-password', '-s', serviceFor(registry)]);
  if (r.code !== 0) return { ok: false, reason: `security delete-generic-password exited ${r.code}: ${(r.stderr || '').trim().slice(0, 200)}` };
  return { ok: true };
}

module.exports = { platform, storeName, uiManaged, serviceFor, save, lookup, remove };