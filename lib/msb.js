'use strict';

/**
 * CLI adapter for the `msb` (microsandbox) binary.
 *
 * Locates the binary robustly (PATH, ~/.microsandbox/bin, npm global prefix),
 * runs commands with timeouts, and normalises errors. Never throws for a
 * missing binary — callers get a structured "not installed" result so the UI
 * can degrade gracefully and re-check periodically.
 */

const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const IS_WINDOWS = process.platform === 'win32';
const BIN_NAMES = IS_WINDOWS ? ['msb.exe', 'msb.cmd', 'msb'] : ['msb'];

let cachedBinPath = null;

function candidateDirs() {
  const dirs = [path.join(os.homedir(), '.microsandbox', 'bin')];
  try {
    const prefix = execFileSync(IS_WINDOWS ? 'npm.cmd' : 'npm', ['prefix', '-g'], {
      timeout: 5000,
      windowsHide: true,
    }).toString().trim();
    if (prefix) {
      dirs.push(prefix);
      dirs.push(path.join(prefix, 'bin'));
    }
  } catch {
    /* npm not on PATH — fine, other candidates remain */
  }
  return dirs;
}

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Resolve the msb binary path. Returns absolute path or null. Cached until resetCache(). */
function findMsb() {
  if (cachedBinPath !== null) return cachedBinPath || null;

  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const name of BIN_NAMES) {
      const p = path.join(dir, name);
      if (isFile(p)) {
        cachedBinPath = p;
        return cachedBinPath;
      }
    }
  }
  for (const dir of candidateDirs()) {
    for (const name of BIN_NAMES) {
      const p = path.join(dir, name);
      if (isFile(p)) {
        cachedBinPath = p;
        return cachedBinPath;
      }
    }
  }
  cachedBinPath = false;
  return null;
}

function resetCache() {
  cachedBinPath = null;
}

/**
 * Run msb with args. Resolves { notInstalled, stdout, stderr, code, timedOut }.
 * Never rejects for a missing binary — resolves notInstalled:true instead.
 */
function runMsb(args, { timeoutMs = 30000, maxBuffer = 8 * 1024 * 1024, input = null } = {}) {
  return new Promise((resolve) => {
    const bin = findMsb();
    if (!bin) {
      resolve({
        notInstalled: true,
        stdout: '',
        stderr: 'msb CLI not found. Install microsandbox: irm https://install.microsandbox.dev/windows | iex',
        code: null,
      });
      return;
    }

    let child;
    try {
      child = spawn(bin, args, {
        windowsHide: true,
        // Node refuses to spawn .cmd/.bat directly (EINVAL) — npm-global
        // installs land exactly there, so route those through the shell.
        shell: IS_WINDOWS && /\.(cmd|bat)$/i.test(bin),
        env: process.env,
      });
    } catch (err) {
      resolve({ notInstalled: false, stdout: '', stderr: String(err.message), code: null });
      return;
    }

    // Optional stdin payload (e.g. registry login --password-stdin).
    if (input != null) {
      child.stdin.on('error', () => {}); // avoid EPIPE noise if the CLI exits first
      child.stdin.end(String(input));
    }

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    child.stdout.on('data', (d) => {
      if (stdout.length < maxBuffer) stdout += d;
    });
    child.stderr.on('data', (d) => {
      if (stderr.length < maxBuffer) stderr += d;
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err.code === 'ENOENT') {
        cachedBinPath = null; // binary vanished mid-install — re-probe next time
        resolve({ notInstalled: true, stdout: '', stderr: 'msb CLI not found.', code: null });
      } else {
        resolve({ notInstalled: false, stdout, stderr: String(err.message), code: null });
      }
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ timedOut, notInstalled: false, stdout, stderr: stderr.trim(), code });
    });
  });
}

/** Run msb with --format json appended and parse the output defensively. */
async function runMsbJson(args, opts = {}) {
  const res = await runMsb([...args, '--format', 'json'], opts);
  if (res.notInstalled || res.code !== 0) return res;
  try {
    return { ...res, json: JSON.parse(res.stdout || 'null') };
  } catch {
    return { ...res, json: null, parseError: 'CLI output was not valid JSON (output format may have changed)' };
  }
}

/** Cheap availability probe used for periodic re-checks. */
async function probe() {
  const res = await runMsb(['--version'], { timeoutMs: 8000 });
  const version = res.notInstalled || res.code !== 0 ? null : res.stdout.trim().replace(/^msb\s+/i, '');
  return {
    installed: !res.notInstalled && res.code === 0,
    version,
    binPath: findMsb(),
  };
}

module.exports = { runMsb, runMsbJson, probe, findMsb, resetCache };