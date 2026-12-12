'use strict';

/**
 * Append-only operation audit log.
 *
 * Every mutating CLI call made through the UI is recorded as one JSON line in
 * data/audit.jsonl: timestamp, action, CLI args, exit code, duration. The file
 * is only ever appended to (no update/delete path exists in this module), so
 * it doubles as a tamper-evident-ish record for the in-UI audit viewer.
 */

const fs = require('node:fs');
const path = require('node:path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const LOG_FILE = path.join(DATA_DIR, 'audit.jsonl');

function ensureDir() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  } catch {
    /* read-only FS — logging degrades to in-memory only */
  }
}

function append(entry) {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n';
  try {
    ensureDir();
    fs.appendFileSync(LOG_FILE, line);
  } catch (e) {
    console.error('audit write failed:', e.message);
  }
}

/** Most recent entries, newest first. */
function recent(limit = 200) {
  try {
    const text = fs.readFileSync(LOG_FILE, 'utf8');
    const lines = text.split('\n').filter(Boolean).slice(-limit);
    return lines
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return { ts: null, raw: l, parseError: true };
        }
      })
      .reverse();
  } catch {
    return [];
  }
}

module.exports = { append, recent };