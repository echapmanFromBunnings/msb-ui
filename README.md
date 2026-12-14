<div align="center">

# msb-ui

### A local ops console for [microsandbox](https://github.com/superradcompany/microsandbox) — see, steer, and audit your microVM sandboxes from one dark, fast dashboard.

Zero dependencies. Zero build step. One `npm start`.

`msb` is the CLI for microsandbox: hardware-virtualized microVMs (Windows Hypervisor
Platform) that give untrusted workloads their own kernel. **msb-ui** wraps that CLI in a
polished local web app — live metrics, log tails, an exec console, snapshots, an
append-only audit log, and honest security tooling. Everything runs on your machine,
bound to `127.0.0.1`.

**[Landing page](docs/index.html)** · **[Decisions log](DECISIONS.md)** · Built & verified against **msb 0.8.5**

![msb-ui dashboard at a glance — sandboxes, live metrics, policies, and audit in one dark console](docs/assets/hero.svg)

</div>

---

## What you get

| | |
|---|---|
| 🖥️ **Dashboard** | Ops-style landing view: host health strip, fleet counters, memory/CPU in use, recent activity feed, alert count, quick actions |
| 📦 **Sandboxes** | List with live status pills; start / stop / remove (stop-then-remove confirm, no silent force); crashed/stale cleanup affordance; per-sandbox drawer |
| 📊 **Metrics** | Point-in-time `msb metrics` polled every 5s into rolling buffers, drawn as canvas sparklines/area charts (CPU, memory, net, disk) — no chart libs |
| ⌨️ **Exec console** | Faithful `msb exec` passthrough (no hidden shell), history (↑/↓), preset chips, stdout/stderr/exit-code trailer, live re-run mode — every run audit-logged |
| 📁 **File transfer** | Push a file into, or pull a file out of, a running sandbox from the drawer's Files tab |
| 🧾 **Live logs** | Polled log tail with autoscroll that pauses when you scroll up, connection-state indicator |
| 📸 **Snapshots** | Capture checkpoints from a running sandbox, restore, remove — with the documented workaround for a Windows CLI bug |
| 🍴 **Fork** | Copy-on-write fork of a running sandbox (or clone from a snapshot), with an explicit opt-in for `--dangerously-inherit-resources` |
| 🏗️ **Images** | Pull from any registry with live CLI output; guided build from a Dockerfile/Sandboxfile; pulls and builds audit-logged |
| 🗂️ **Templates** | Save frequent create configurations (image, resources, network policy, command) and apply them from the create flow |
| ⏰ **Jobs** | Scheduled start / snapshot / cleanup tasks — next run, last result, pause/resume; runs are audit-logged (they only fire while the server runs) |
| 🔔 **Logs & Alerts** | Filterable audit timeline plus derived alerts (crashes, denials, resource pressure); alert clicks arrive pre-filtered; optional webhook + browser notifications, deduplicated |
| 📤 **Audit export** | Download the filtered timeline as JSON or CSV |
| 📈 **Insights** | Usage & egress analytics (top commands, most requested/blocked domains), quotas, weekly report — all derived from audit data |
| 📡 **Telemetry** | Opt-in OTLP/HTTP metrics export with custom auth headers — header values treated as secrets, never logged |
| 🔒 **Security** | Per-sandbox findings (mounts, egress posture, limits, blocked-egress counts), isolation-model posture note |
| 🌐 **Egress allow-lists** | Store intent per sandbox; applied via msb's **native** create-time network policy — real enforcement, honestly labelled |
| 🔑 **Registry credentials** | Managed via `msb registry login --password-stdin` into Windows Credential Manager; never in argv, logs, or the UI after submit |
| 💾 **Backup & restore** | One-file export of UI state (policies, templates, schedules, config) with secrets redacted; validated import |
| 🆙 **Version awareness** | Cached check for a newer `msb` release; conservative msb-ui self-update that shows what would change |
| 🎨 **Quality of life** | Keyboard shortcuts (`g`-jumps, `/` filter, `?` help), first-run onboarding, dark & light themes |
| 📖 **Guides** | In-app runbook: credentials, egress policy, lifecycle hygiene, security posture, safe sandbox definitions, warm workers |

## Quick start

Requires **Windows** with the [microsandbox CLI](https://github.com/superradcompany/microsandbox)
installed (`msb` on PATH, or in `%USERPROFILE%\.microsandbox\bin`) and **Node.js ≥ 22 (LTS)**
(built-in `http` only — there is nothing to install).

```powershell
cd D:\github\msb-ui
npm start            # or: node server.js
# open http://127.0.0.1:4173
```

Override the port with `$env:PORT = 5000`. If `msb` isn't found yet, the UI shows a
clear "msb not installed" banner and picks the CLI up automatically once it appears
(no restart needed).

### Setup script & command alias

Prefer one command? Run **`setup.ps1`** (PowerShell) or **`setup.cmd`** (cmd.exe) from the repo.
It is idempotent and safe to re-run:

1. checks Node.js ≥ 22 (LTS)
2. locates the `msb` CLI (PATH → `%USERPROFILE%\.microsandbox\bin` → npm global prefix) and
   offers to run the official Windows installer (`irm https://install.microsandbox.dev/windows | iex`) if missing
3. verifies the CLI (`msb --version`, then `msb doctor` for host prerequisites such as Windows
   Hypervisor Platform — `msb doctor --fix` applies supported host changes)
4. installs an **`msb-ui`** alias (`msb-ui.cmd`) into a directory already on your PATH
5. starts the server and opens <http://127.0.0.1:4173>

After setup, open any terminal and just type **`msb-ui`** — it reuses a running server or
starts one (minimized window) and opens the browser. Options: `-NoBrowser` (don't open a
browser), `-SkipServer` (checks + alias only).

## Architecture

![msb-ui architecture — browser, zero-dependency Node server, msb CLI, and isolated microVM sandboxes](docs/assets/architecture.svg)

```mermaid
flowchart LR
    subgraph browser [Browser · vanilla JS]
        UI[Views: dashboard · sandboxes · images · snapshots · jobs · policies · security · logs · insights · help]
        CH[charts.js — canvas sparklines]
        LS[(localStorage: events, exec history)]
    end
    subgraph server [Node server.js · zero deps]
        API[REST /api/* — 127.0.0.1 only]
        ADP[lib/msb.js — CLI adapter: discovery, spawn, timeouts, JSON]
        AUD[lib/audit.js — append-only JSONL + arg redaction]
    end
    CLI[msb.exe 0.8.5] --> ADP
    API --> ADP
    API --> AUD
    UI -->|fetch| API
    UI --> CH
    UI --> LS
```

- **`server.js`** — REST API over Node's built-in `http`. Binds to `127.0.0.1` only.
  Validates sandbox names, enforces per-command timeouts, captures exit codes/stderr.
- **`lib/msb.js`** — CLI adapter. Finds `msb.exe` (PATH → `~\.microsandbox\bin` → npm
  global prefix), spawns with argument arrays (no shell), prefers `--format json`,
  returns a structured `MSB_NOT_INSTALLED` result instead of crashing.
- **`lib/audit.js`** — appends one JSON line per mutating CLI call to
  `data/audit.jsonl`; redacts secret-looking flag values.
- **`lib/otel.js` / `lib/alerts.js`** — opt-in OTLP/HTTP metrics export (custom auth
  headers supported, values never logged) and derived alert notifications (webhook +
  browser, deduplicated) — both config-driven from `data/`.
- **`lib/creds.js`** — registry passwords go through stdin into the OS credential
  store; they never appear in argv, logs, or the audit stream.
- **`public/`** — the whole frontend: one `index.html`, `styles.css` (design tokens,
  dark theme), `app.js` (router, views, drawer, polling), `charts.js` (DPR-aware
  canvas chart helpers). No frameworks, no npm packages, no build.

## Security notes

![Lifecycle and where policies are enforced — egress and resource limits are native at create time; the tool allow-list is enforced through the UI](docs/assets/lifecycle.svg)

- **Isolation comes from microsandbox, not this UI.** Each sandbox is a
  hardware-virtualized microVM with its own kernel. msb-ui adds visibility and
  convenience — it is not a security perimeter.
- **Egress policy is native and enforced at sandbox creation**
  (`--net-default deny`, `--net-rule allow@domain`, `--net-strict`). Verified live:
  allowed domains return real responses; denied ones get
  `403 {"code":"network_policy_denied"}`. There is no CLI command to change a running
  sandbox's policy — the UI stores *intent* and says so rather than faking live edits.
- **Registry credentials live on the host** in Windows Credential Manager, used only at
  pull time, sent over stdin. They never enter the guest, argv, logs, or the audit
  stream (which redacts secret-looking arguments anyway).

![Credentials flow — stored host-side in the OS keyring, injected only into `msb registry login` over stdin, never into the guest](docs/assets/credentials.svg)
- **The audit log** records every mutating CLI call made through this UI. It does not
  cover `msb` used directly in a terminal, and it is not tamper-proof — it lives on the
  same host as everything else.
- **The API has no authentication.** Anyone local can reach `127.0.0.1:4173`. Treat the
  machine as trusted.

## Known caveats

- `msb snap remove` can fail on Windows with `os error 145` / `os error 5` on non-empty
  groups — a CLI bug. Remove checkpoints individually, or delete the group directory;
  `msb snap list` recovers cleanly.
- Sandboxes on this host idle-stop after ~60s of inactivity; snapshot/fork need a
  running source.
- Network policy is fixed at create time — changing it means stop, remove, recreate.
- `msb metrics` is point-in-time; all history in the UI is accumulated client-side.

## Publishing the landing page (GitHub Pages)

`docs/index.html` is a fully self-contained landing page (inline CSS, no external
requests). It is published from this repository's **`main` branch, `/docs` folder**
(Settings → Pages → Source: Deploy from a branch) and served at
`https://echapmanFromBunnings.github.io/msb-ui/` once Pages is enabled.

## Use with coding agents

This repo ships the official [microsandbox Agent Skill](https://github.com/superradcompany/skills)
under `.github/skills/microsandbox` (SKILL.md + CLI/SDK references), so coding
agents working in this project can drive `msb` directly — creating and managing
sandboxes, exec, images, and snapshots.

## Further reading

- **[DECISIONS.md](DECISIONS.md)** — every significant design decision and rationale,
  including live-verification evidence for the native egress enforcement and the
  Windows CLI bugs worked around.
- **Guides** view in the app — the practical runbook (credentials, egress, lifecycle,
  posture).