'use strict';

/**
 * Route smoke test for CI (zero dependencies).
 *
 * Boots the server with a stubbed `msb` on PATH (so no real CLI is needed),
 * on an ephemeral port, then checks the read-only endpoints all answer 200
 * with sane payloads. Exits non-zero on the first failure.
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.SMOKE_PORT || 4399);
const BASE = `http://127.0.0.1:${PORT}`;

// --- stub msb on PATH -------------------------------------------------------
const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msb-stub-'));
const stubSh = path.join(stubDir, 'msb');
fs.writeFileSync(stubSh, [
  '#!/bin/sh',
  'cmd="$1 $2"',
  'case "$cmd" in',
  '  "--version "*|"--version") echo "msb 0.0.0-test"; exit 0 ;;',
  '  "ls "*|"ls") echo "[]"; exit 0 ;;',
  '  "image ls"*|"image ls") echo "[]"; exit 0 ;;',
  '  "snap list"*|"snap list") echo "[]"; exit 0 ;;',
  '  *) echo ""; exit 0 ;;',
  'esac',
  '\n',
].join('\n'), { mode: 0o755 });

let stubCmd = stubSh;
if (process.platform === 'win32') {
  stubCmd = path.join(stubDir, 'msb.cmd');
  fs.writeFileSync(stubCmd, [
    '@echo off',
    'if "%1"=="--version" (echo msb 0.0.0-test & exit /b 0)',
    'echo []',
    'exit /b 0',
    '',
  ].join('\r\n'));
}

// --- boot server -------------------------------------------------------------
const env = {
  ...process.env,
  PORT: String(PORT),
  PATH: `${stubDir}${path.delimiter}${process.env.PATH}`,
};
const server = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
  cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
});
let serverLog = '';
server.stdout.on('data', (d) => (serverLog += d));
server.stderr.on('data', (d) => (serverLog += d));

function cleanup(code) {
  try { server.kill(); } catch { /* already dead */ }
  try { fs.rmSync(stubDir, { recursive: true, force: true }); } catch { }
  process.exit(code);
}
process.on('SIGINT', () => cleanup(1));
setTimeout(() => { console.error('TIMEOUT — server log:\n' + serverLog); cleanup(1); }, 60000);

(async () => {
  // wait for the listener
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    try { await fetch(BASE + '/api/status', { signal: AbortSignal.timeout(1000) }); up = true; }
    catch { await new Promise((r) => setTimeout(r, 500)); }
  }
  if (!up) { console.error('server never came up. Log:\n' + serverLog); cleanup(1); }

  // read-only endpoints that must answer 200 (msb stubbed)
  const endpoints = [
    '/api/status',
    '/api/host',
    '/api/sandboxes',
    '/api/images',
    '/api/snapshots',
    '/api/policies',
    '/api/net-policies',
    '/api/registries',
    '/api/audit',
    '/api/otel',
    '/api/alerts-config',
  ];
  let failed = 0;
  for (const ep of endpoints) {
    try {
      const res = await fetch(BASE + ep, { signal: AbortSignal.timeout(30000) });
      if (res.status !== 200) {
        console.error(`FAIL ${ep} -> HTTP ${res.status}`);
        failed++;
      } else {
        console.log(`ok   ${ep} -> 200`);
      }
    } catch (e) {
      console.error(`FAIL ${ep} -> ${e.message}`);
      failed++;
    }
  }

  // payload sanity: stubbed msb reports zero sandboxes / images
  try {
    const s = await (await fetch(BASE + '/api/sandboxes')).json();
    const arr = s.sandboxes || s;
    if (!Array.isArray(arr) || arr.length !== 0) { console.error('FAIL /api/sandboxes payload not an empty list'); failed++; }
  } catch (e) { console.error(`FAIL /api/sandboxes payload: ${e.message}`); failed++; }

  // static UI is served
  try {
    const res = await fetch(BASE + '/', { signal: AbortSignal.timeout(5000) });
    if (res.status !== 200) { console.error(`FAIL / -> HTTP ${res.status}`); failed++; }
  } catch (e) { console.error(`FAIL / -> ${e.message}`); failed++; }

  if (failed) { console.error(`\n${failed} check(s) failed. Server log:\n${serverLog}`); cleanup(1); }
  console.log('\nsmoke test passed');
  cleanup(0);
})();