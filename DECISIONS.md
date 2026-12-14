# Decisions

Record of significant design decisions for this msb-ui build.

## Stack: zero-dependency Node.js backend + vanilla frontend
- **Chosen:** Node's built-in `http` module for the server, plain HTML/CSS/JS for the UI. No npm dependencies at all.
- **Rationale:** The task recommended Express/Fastify or Vite+React "unless you have a better one". For a local single-user tool on a shared machine, a dependency-free server removes `npm install` as a failure mode, starts instantly, and has no supply-chain surface. The UI needs one table page, a drawer, and polling — vanilla JS keeps it fast and simple. Node v22 is confirmed installed.

## CLI adapter (`lib/msb.js`)
- **Discovery order:** PATH → `%USERPROFILE%\.microsandbox\bin` (official installer location) → npm global prefix (`npm prefix -g`). Matches all documented install methods.
- **Resilience:** `msb` was not on PATH at first check; the binary appeared at `~\.microsandbox\bin\msb.exe` during the build (sibling session installing concurrently). The adapter caches the resolved path but the server clears the cache every 30s, and a spawn `ENOENT` clears it immediately, so a mid-install discovery is picked up without restart. The frontend re-probes `/api/status` every 15s and shows an explicit "msb not installed yet" banner that clears automatically.
- **Execution:** `child_process.spawn` (not shell) with argument arrays — no shell injection surface. Per-command timeouts (20s reads, 120s lifecycle/exec, 300s pull/create). Missing binary resolves to a structured `notInstalled` result (HTTP 503, `MSB_NOT_INSTALLED`) instead of throwing.
- **Verified reality check:** the installed CLI is `msb 0.8.5` and its actual commands are `ls`, `status` (alias `ps`), `inspect`, `metrics`, `create`, `start`, `stop`, `remove` (alias `rm`), `exec`, `image list`/`image remove`, `pull`. Read commands (`ls`, `ps`, `inspect`, `metrics`, `image ls`) support `--format json`, which the adapter prefers. `exec` has no JSON mode — its stdout/stderr/exit code are captured directly.

## Parsing strategy
- **Prefer `--format json`** on every command that supports it; the server passes JSON through to the frontend and includes `raw` stdout as a fallback.
- **Defensive field extraction in the frontend:** beta CLI JSON keys may shift, so the UI tries multiple candidate keys (`name`/`sandboxName`/`id`, `image`/`baseImage`, `state`/`status`) and, if a row can't be parsed at all, renders the raw CLI output instead of guessing. State is normalised by substring match (`run*` → running) rather than an exact enum.
- **Exec command input** is split on whitespace (no shell interpretation on the host; `--no-tty` keeps guest output pipe-clean).

## API design
- REST endpoints under `/api/*`: `GET /status`, `GET/POST /sandboxes`, `GET /sandboxes/:name/inspect`, `GET /sandboxes/:name/metrics`, `POST /sandboxes/:name/start|stop|remove`, `POST /exec`, `GET /api/images`, `DELETE /api/images?ref=`, `POST /pull`.
- Sandbox names validated against `^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$`; server binds to 127.0.0.1 only.
- `stop` passes `--timeout 10` so a hung guest can't wedge the UI indefinitely; `remove` offers a `--force` fallback after a plain remove fails (the UI asks before forcing).

## Exec without a shell
- `msb exec` runs the given argv directly in the guest (no shell), so `&&`, pipes and globs are not interpreted — verified live: `echo a && uname` printed literally. The UI keeps this faithful behaviour (no hidden `sh -c` wrapping, which would break images without a shell) and says so in the input hint.

## Integration test (real CLI, 2026-12-12)
Verified end-to-end against the installed `msb 0.8.5`:
- `POST /api/sandboxes` created sandbox `uitest` from the cached `ubuntu` image; it booted and ran as a real microVM.
- `ls`, `inspect`, `metrics` returned JSON (`status:"Running"`, CPU/mem/disk/net stats) — matches the frontend's defensive field mapping.
- `exec` ran and captured stdout with exit code.
- `stop` → `start` lifecycle worked (0.8s start); `remove` correctly refused a running sandbox, `remove` with `force` removed it. Sandbox cleaned up afterwards.

## Hardening pass — CLI evaluation caveats (2026-12-13)
Checked each caveat from the install/evaluation session against this implementation:

1. **`rm` on running sandboxes** — the eval report says "`rm` has no force flag", but the installed `msb 0.8.5` help documents `rm -f/--force` ("Stop the sandbox if running, then remove it") and it was verified working live. Kept the CLI-level stop-then-remove, and improved the UI: for a running sandbox the Remove button now goes straight to a "Stop it and remove?" confirm and sends `force: true`, instead of the old fail-then-ask-again flow.
2. **"Not authorized" on missing images** — fixed: the server now detects Docker Hub 401 errors (`Not authorized` + `docker.io`) and appends a "usually image not found, not a credentials problem" hint. Verified live with a pull of a nonexistent image.
3. **Base `ubuntu` has no python3** — no UI example suggested Python; the exec placeholder uses `echo`/`uname`. Python users should create a sandbox from the `python` image (noted in the pull-error hint examples).
4. **`metrics` is point-in-time** — already handled: the drawer polls `/metrics` every 5s and stamps the update time.
5. **Reflink unavailable → full sparse copies** — no UI action (no per-byte progress shown; create just shows a "pulling/creating" message with a generous 300s timeout).
6. **Snapshot removal needs `--checkpoint`** — not applicable: this UI does not expose snapshot management.

## Iteration 2 — dev/analyst/cyber tooling + dashboard polish (2026-12-13)

User direction: "make it look like a polished local dev tool solution. Provide tools a dev and analyst would want. Cyber also etc." + "dashboards etc also."

### Visual system
- **Design tokens** in `styles.css` (CSS custom properties for surfaces, borders, accents, type scale, spacing) — VS Code/Linear-style dark theme, status pills, loading/empty/error states, transitions, responsive layout. No frameworks.
- **Views:** Dashboard (landing), Sandboxes, Images, Snapshots, Security — hash-free internal router, single `#main` container.
- **Dashboard as ops overview:** aggregate stat cards (sandboxes by state, images, snapshots, registry count), live activity feed, recent audit entries, quick actions (pull/create). It is the first thing you see at `http://127.0.0.1:4173`.

### Developer tools
- **Exec console** (drawer tab): persistent output pane with `$ command` echo, stdout, `— exit N in Tms` trailer, up/down-arrow history (localStorage, 50 entries), per-sandbox target. Kept faithful to `msb exec`: no hidden shell. Exception: the server detects `sh -c`/`bash -c` typed by the user and joins the rest of the line into a single argv element so `sh -c "pipeline && works"` runs; one layer of the user's outer quotes is stripped (double-stripping would make them literal).
- **Live logs tab:** `msb <name> logs` polled (2.5s) with autoscroll that pauses when the user scrolls up; connection-state indicator (live/paused/stalled).
- **Snapshot management:** group list (`msb snap list --format json` → `[{count, head, name}]`), create (`snap create` from a running sandbox), expandable checkpoint rows (`snap list <group>`), restore (`snap restore`), remove. Removing a group requires `snap remove <group> --all` or per-checkpoint `--checkpoint <id>` — the UI uses `--all` behind a confirm and `--checkpoint` per row.

### Analyst tools
- **Metrics history:** the existing 5s `/metrics` poll feeds a rolling client-side buffer (120 samples) per open sandbox; `charts.js` renders DPR-aware canvas sparklines/area charts (CPU, memory, net I/O, disk) with ResizeObserver redraws. No chart libraries.
- **Lifecycle event feed:** the 3s sandbox poll diffs previous vs current state and records transitions (created/started/stopped/crashed/removed) client-side (localStorage, 300 cap); shown on the dashboard.

### Cyber tools
- **Security tab per sandbox:** derived from `msb inspect` — mounts, network mode, resource limits; findings list flags things like host-path mounts and non-default-deny egress prominently.
- **Operation audit log (server-side):** `lib/audit.js` appends one JSON line per mutating CLI call to `data/audit.jsonl` (timestamp, action, args, exit code, duration). Append-only, never rewritten. Args are redacted (`redactArgs`) for secret-looking flags (`--password`, tokens, etc.). Viewable in the Security view (newest first, 100 rows).
- **Security posture note:** Security view opens with what the microVM/WHP isolation model protects and an explicit list of what this UI does *not* do (no auth on the API, policy fixed at create, no protection against sandboxes created outside the UI).

### Bugs found and fixed during end-to-end browser verification
- `h('p', {}, {html})` passed a plain object as a DOM child → `appendChild` TypeError killed the Security view render; moved `html` into props.
- A stray duplicate `function renderSnapshots()` stub shadowed the real view renderer (later declaration wins) → Snapshots view rendered empty; removed the stub.

## Iteration 2b — live views, URL allow-lists, credentials (2026-12-13)

User direction: "live sandbox views. Allow list urls etc. Credential management at the host."

### URL allow-lists: native enforcement, not faked
- **Found by live testing that msb 0.8.5 supports egress policy natively at create time:** `--no-net`, `--net-default deny`, `--net-rule allow@<domain>` (incl. `allow@dns` and wildcards), `--net-strict` (default on).
- **Verified live:** a sandbox with `allow@api.github.com` got real HTTPS responses; a denied domain returned HTTP 403 `{"code":"network_policy_denied"}` from the guest stack. Raw-IP egress: TCP connect succeeds but no data flows — the filter works at request level (DNS mapping + TLS SNI classification), so IP-literal access is effectively blocked for HTTP-style protocols but the boundary is SNI/DNS-based, not IP-packet-based.
- **Key caveat surfaced in the UI:** network config is **fixed at sandbox creation** — there is no `msb` command to change it afterwards. So the UI's allow-list panel stores *intent* per sandbox name (policy library) and the create form applies it; recreating a sandbox applies/changes policy. The UI says this explicitly rather than pretending edits take effect live.
- **Decision:** since enforcement is genuinely native microVM networking, no host-side firewall/proxy layer was added — a host-side enforcement layer here would be advisory at best and misleading.

### Host credential management
- **Choice:** delegate to the OS credential store via `msb registry login <host> -u <user> --password-stdin` (Windows Credential Manager). Rejected a local encrypted file/DPAPI of our own: the CLI's own pull path reads that store, so credentials managed this way are actually usable by `msb pull`, and we never hold a plaintext secret on disk ourselves.
- **Flow:** Security view form posts registry/username/password to the server; the password is passed **only over stdin** (never argv, never logged), then the server stores nothing — `msb registry list` (text table, parsed defensively) drives the UI's "configured registries" list; logout via `msb registry logout`.
- **Redaction:** audit log redacts values of secret-looking flags; passwords never appear in UI output after submit.

### Fork & live-resource nuance
- `msb fork <src> <new>` requires a **live (running)** source runtime and refuses when the source has host-backed resources (gateway/network policy) unless `--dangerously-inherit-resources` is passed. The UI's fork form surfaces this as an explicit opt-in checkbox with a warning rather than passing it silently. Verified live (fork of a running sandbox → child booted Running).

### Windows CLI bugs encountered (workarounds documented in UI behaviour)
- `msb snap remove` fails on non-empty groups with `os error 145 (directory not empty)` / `os error 5 (access denied)` — a CLI/OS bug, not our usage. The UI surfaces the CLI error verbatim; the workaround is removing checkpoints individually or deleting the group directory, after which `snap list` recovers cleanly.
- Sandboxes auto-stop quickly on this host (idle timeout ~60s), so snapshot/fork flows state clearly that the source must be running.

### Live-verification status (all against msb 0.8.5)
- Full lifecycle through the new features: create → exec (`echo`, `sh -c` pipelines) → logs tail → fork (with inherit flag) → snapshot create/restore → force-remove — all passed.
- Egress enforcement proven live (allow → data; deny → 403; strict default).
- Browser-level pass over all five views, the drawer's four tabs, and the security panels; two render bugs found and fixed (see above).
- All test sandboxes, policies and snapshot groups created during verification were removed afterwards.

## Run instructions
```powershell
cd D:\github\msb-ui
npm start   # or: node server.js
# open http://127.0.0.1:4173
```
Override port with `$env:PORT = 5000`.
## Guides page (advice runbook)
- **In-app Guides nav page** instead of external docs: zero fetches, fully offline, anchored sections with a pill TOC (credentials in sandboxes, network egress, lifecycle hygiene, security posture). Consistent with theme via existing CSS tokens; new `.guide-*` / `.callout` styles.
- Content emphasises the honesty principle: registry creds are host-side and pull-time-only; egress policy is native but create-time-only; audit log is UI-scoped and not tamper-proof.

## README + GitHub Pages landing page
- **README.md**: product-style readme with hero tagline, feature tour, quick start, mermaid architecture diagram, security notes, caveats, and Pages publishing steps.
- **docs/index.html**: fully self-contained static landing page (inline CSS/JS, no external requests, system font stack with fallbacks). Visual language mirrors the app: same colour tokens, hexagon brand mark (gradient variant on the page), terminal mockups, and a pure-CSS app mockup for the hero visual (avoids screenshot dependency).
- D:\github\msb-ui is **not a git repo**, so publishing was intentionally not attempted — README documents exact steps (init, push, enable Pages on `/docs`) for the user to run.

## Logo / brand mark
- Concept: a **hexagon (hypervisor cell) with a rounded-square core (isolated guest)** — evokes microVM isolation, reads well at 16px and large sizes. Pure inline SVG, `currentColor` in-app so it themes automatically; gradient variant used on the marketing page. Applied in nav brand and favicon (data-URI SVG).

## Policies system (enterprise rule sets)
- **What**: Named, reusable policy objects (egress allow/deny lists, tool/command allow-lists, CPU/memory limits) stored in `data/policies.json`; per-sandbox bindings in `data/sandbox-policies.json`. Every create/update/delete/apply is audit-logged.
- **Honest enforcement, per rule**: egress + limits map to real msb 0.8.5 create-time flags (`--net-default deny`, `--net-rule allow@domain`, `--cpus`, `--memory`) and are enforced natively by the microVM — labelled **native**. Tool/command allow-lists have no msb equivalent, so they are enforced at the UI's exec gateway only (labelled **UI-enforced**); the UI says so explicitly on the Policies view, drawer, and Security panel — direct `msb exec` in a terminal bypasses them. No fake enforcement anywhere.
- **Create-time binding**: policies apply at sandbox creation (name required so bindings can be recorded per sandbox). Editing a bound policy does not mutate a live sandbox; instead the drawer's Policy panel shows drift findings (`vCPUs: effective X vs policy Y — requires recreate`) computed by comparing the policy against `msb inspect` `config.resources` and network config. This surfaced two real bugs during testing: quote-stripping in the shell-script extraction for tool checks, and drift reading `config.cpus` instead of `config.resources.cpus`.
- **Tool gateway**: `policyToolCheck` splits `sh -c`/`bash -c` scripts on `;`, `&&`, `||`, `|` and newlines, skips env-assignments and flags, matches basenames (case-insensitive) against the list. Blocked calls return 403 and are audited as `exec blocked in <name>`.
- **UI**: dedicated Policies view (policy cards with enforce pills, bindings table), policy selector in the New sandbox form (dims ad-hoc network/limit fields when a policy is chosen), Policy panel in the sandbox drawer (bound policy summary + drift), Enterprise policies panel in the Security view. Policies poll every 15s.
- **Live-verified against msb 0.8.5**: created policy, created sandbox with policy (native deny-default + allow rule confirmed in `msb inspect`), allowed `sh -c "echo …"`, blocked `cat` and `cat` inside a pipeline (403), updated policy to detect drift, verified bindings/audit entries, removed sandbox (binding auto-cleared) and deleted the policy.

## Help section, guided onboarding & FAQ
- **Nav restructure**: Guides moved out of the top-level nav into a **Help** section (divider + label in the sidebar) grouping **Get started**, **Guides**, and **FAQ**. Nav sub-items are indented and visually de-emphasised.
- **Get started (first-run home)**: six-step walkthrough (detect CLI → pull image → create sandbox → exec/logs → policy → metrics) where each step's status is derived from live polled state (`state.cli`, images, sandboxes, policies), with jump buttons into the relevant views. Shows a "You're up and running" callout once CLI + images + a sandbox all exist. Re-renders on an 8s timer while the view is active.
- **Tour**: dependency-free callout tour (spotlight ring via box-shadow + positioned callout, Back/Next/Skip, "n of m" progress). Auto-starts ~900ms after boot on a fresh browser (no `msbui.tourSeen` in localStorage) and never nags repeat users; replayable from Get started. Steps whose target element is missing are skipped, so it degrades gracefully (e.g. with no sandboxes).
- **FAQ**: 11 curated questions in a native `<details>` accordion, answers kept consistent with the Guides and DECISIONS.md content (microVM vs container, credentials in Credential Manager, create-time-only egress, UI-enforced vs native tool rules, idle-stop, snapshot `--checkpoint` workaround, Docker Hub 401 quirk, no telemetry, audit-log scope, how to run).
- **Verified in-browser**: fresh profile → tour appears on first run; Back/Next/Skip work; completion persists (`msbui.tourSeen`); reload → tour does not reappear; Get Started shows live ✓ checks; FAQ accordion expands with inline-code styling; Guides still renders (4 sections) under the new Help nav.

## Fix: no metrics on the sandbox run overview (user-reported)
- **Symptom**: drawer Overview tab for a running sandbox showed no CPU/memory/disk/net — the backend was healthy (`/api/metrics` returned full JSON); the Overview tab simply never rendered a live-metrics section (config/security/policy only).
- **Fix**: added a **Live now** panel to the Overview tab (`renderOverviewLive`): six tiles — CPU %, Memory used/limit, Net ↓/↑ and Disk read/write rates (computed from the cumulative counters in the rolling client-side buffer), plus uptime and state. Wired into `pollMetrics` so it refreshes every 5s while the tab is open (previously the poll only re-rendered the Metrics tab). Rates show "—" until two samples exist.
- **Verified live** against running sandbox `msb-c189630d`: tiles update with real samples (59 MB / 512 MB memory, rates computed), Metrics tab charts still render, dashboard aggregate stats/charts unaffected.

## Cross-platform credential store (macOS support)
- **Ask**: user asked whether registry credentials work on macOS. microsandbox supports Apple Silicon Macs (Hypervisor.framework, no feature toggle); our credential layer previously assumed Windows-only text and had no OS abstraction.
- **Design**: new `lib/creds.js` abstraction over the host credential store. The primary store is always the OS keyring reached via the msb CLI (`msb registry login --password-stdin`), which per the msb docs writes to Windows Credential Manager / macOS Keychain / Linux Secret Service (`auth.store: "keyring"`, metadata only in ~/.microsandbox/config.json). That flow is already cross-platform and unchanged.
- **macOS addition**: msb-ui keeps a UI-managed reference copy in the Keychain under service prefix `msb-ui ` (per-registry), via the `security` CLI (`add-generic-password -U` / `find-generic-password` / `delete-generic-password`). This handles msb storing its own secret separately from ours. The copy is best-effort: a failed Keychain write never fails the login (msb's keyring entry is authoritative), and a failure is audit-logged without the secret.
- **Secret hygiene**: the password reaches `security` over stdin only (never argv, never audit args); read-back is existence/username only — secret bytes are never returned to any caller or UI surface. `GET /api/registries` reports `backend: {os, store, uiManaged}` and (macOS) `uiEntry` metadata; the Security view shows the platform store name live from the API.
- **UNTESTED on macOS**: dev host is Windows. The `security` CLI invocations are defensive (best-effort, non-fatal, exit-code checked, `-w`-from-stdin assumed). Flagged in Guides/FAQ as "implemented defensively, not yet tested on real hardware".
- **Verified on Windows (unchanged behavior)**: `GET /api/registries` returns `backend.store = "Windows Credential Manager"`, `uiManaged: false`; login probe via API round-tripped through `msb registry login` (CLI stores optimistically) and logout removed it — registry list back to empty afterwards.
- **Docs**: Guides §1 and FAQ updated (OS keyring wording, macOS Keychain, `msb-ui` service, new FAQ "Does msb-ui work on macOS?" covering the Apple Silicon requirement).

## Setup script & PC command alias (2026-12-13)
- **Ask**: "a setup script wouldn't hurt.. If this could be created as an alias on the pc also, so we can just open up a command prompt and run the alias".
- **setup.ps1 + setup.cmd**: idempotent checker/launcher in the repo. Steps: Node >= 22 (LTS) check -> locate msb (PATH -> %USERPROFILE%\.microsandbox\bin -> npm prefix) with an offered run of the official installer (`irm https://install.microsandbox.dev/windows | iex`) if missing -> verify via `msb --version` and `msb doctor` (doctor reports host prerequisites incl. Windows Hypervisor Platform; points at `msb doctor --fix` instead of the script re-implementing WHP detection) -> install the alias -> start server + open browser. Flags: `-NoBrowser`, `-SkipServer`. setup.cmd is a thin `powershell -File` wrapper for cmd.exe.
- **Alias choice**: `msb-ui.cmd` written into `%USERPROFILE%\.microsandbox\bin` — already on the user's PATH (installed there by the msb installer), so no PATH edits and it resolves from both cmd.exe and PowerShell. Chose a PATH-directory launcher over a `$PROFILE` alias: works in cmd (which has no profiles), survives profile edits, and is machine-local state the script recreates idempotently.
- **Launcher behaviour**: probes 127.0.0.1:4173; if a server is already up it just opens the browser, otherwise starts `node server.js` in a minimized "msb-ui server" window, waits up to 10s for the port, then opens the browser. Repo path/port are baked in at setup time.
- **Gotchas hit (fixed)**: (1) Windows PowerShell 5.1 mis-parses UTF-8-without-BOM .ps1 files — the em dash bytes were read as CP1252 quotes; setup.ps1 is saved with a UTF-8 BOM. (2) `$ErrorActionPreference='Stop'` makes native-command stderr throw in PS 7+/2019+ semantics — the doctor/version probes run under a temporary `Continue` with manual exit-code handling.
- **Verified**: setup.ps1 full run (Node 22.23.5 ok, msb 0.8.5 located, doctor healthy, alias created); `msb-ui` from fresh cmd and fresh PowerShell (already-running path); cold start via the alias after stopping the dev server (server came up on 4173 and serves /api/status). The alias is machine state, not repo content.

## Fix: "the cpu graph scrolls forever on the screen"

**Symptom:** the dashboard/drawer chart canvases grew without bound (measured
5615 px wide inside a 5679 px parent), forcing endless horizontal scrolling.

**Root cause:** a layout ratchet. Chart code sets `canvas.style.width =
parent.clientWidth` and re-renders on a ResizeObserver. The chart panels
(`.panel` inside `.two-col` / `.grid-3` grids) were content-sized because
grid items default to `min-width: auto` — so each render that set the canvas
to the parent's width also *enlarged* the parent by the canvas's padding/overflow,
and the next ResizeObserver callback measured the bigger parent and widened the
canvas again. Growth compounded every render/resize cycle.

**Fix (CSS, public/styles.css):**

- `.two-col > *, .grid-3 > * { min-width: 0 }` — grid children may shrink
  below content size, so panels stay at their 1fr track width regardless of
  canvas width.
- `canvas { display: block; max-width: 100% }` — belt-and-braces clamp so a
  canvas can never visually overflow its container in any other context.

No JS change was needed: once panels stop growing, `parent.clientWidth` is
stable and the existing rolling-window redraw keeps a fixed-width chart.
Static assets are served `Cache-Control: no-cache`, so a normal reload picks
the fix up.

**Verified live:** restarted dashboard against running sandbox
`msb-c189630d`; after 29 poll samples (~2.5 min) dashboard canvases held
495 px (215 px when the drawer narrowed the column), drawer metrics canvases
held 256 px each, `documentElement.scrollWidth` stayed at viewport width, and
the drawer body never scrolled horizontally (scrollWidth == clientWidth == 559).

## Fix: Policies "Refresh" duplicated the screen

**Symptom:** clicking Refresh on the Policies view appended another full copy
of the screen beneath the existing one (verified in-browser: 2 headers before,
3 after one click).

**Root cause:** the Policies Refresh handler re-invoked `renderPolicies(\#main)`
directly, but that function only *appends* to `\#main` — only `setView()`
clears it first. The policy save handler had the same pattern. Images and
Snapshots were already safe (their Refresh handlers go through `setView`),
and Sandboxes/Security refresh handlers only re-poll without re-rendering.

**Fix (public/app.js):** both Policies call sites (Refresh button and the
post-save re-render) now call `setView('policies')` instead of
`renderPolicies(\#main)`.

**Verified live:** three consecutive Refresh clicks on Policies left exactly
one view header; Images refresh spot-checked likewise; page-level duplication
eliminated. Committed and pushed to main.

## UI review pass (2026-12-13)

Full-designer review of every page (Dashboard, Sandboxes + drawer tabs,
Images, Snapshots, Security, Policies, Help/Get started/Guides/FAQ) plus a
docs-visuals pass.

**Method note:** programmatic DOM audit was used instead of screenshots —
the review model has no image input, so each view was audited via injected
JS (overflow scan: elements wider than their container, contrast probes,
interaction checks). This caught layout bugs precisely and is repeatable.

**Findings fixed (commit 684a45b):**
- Images view table overflowed its panel with no scroll container — added
  `.panel:has(.table) { overflow-x: auto }` plus a `.table-scroll` wrapper
  so wide tables scroll inside the panel instead of breaking layout.
- No visible keyboard focus styling — added a global `:focus-visible`
  accent outline (accessibility).
- `--text-faint` (#59636e) failed comfortable contrast on #0d1117 —
  bumped to #6b7581.
- Added `prefers-reduced-motion` support (transitions/animations gated).

Re-audited all views + drawer tabs after the fixes: zero horizontal
overflow anywhere.

**Docs visuals (this section's commit):** four hand-authored inline-SVG
diagrams in `docs/assets/` (mirrored to `public/assets/` for in-app use),
all in the app's dark theme palette, zero external deps:
- `architecture.svg` — browser → Node server → msb CLI → WHP microVM cells,
  with data/ and OS-keyring stores. Used in README Architecture, Pages
  features section, and Guides §4.
- `lifecycle.svg` — Created/Running/Stopped/Removed with snapshot/fork
  branch and the create-time policy-enforcement box. Used in README
  Security notes, Pages security section, and Guides §3.
- `credentials.svg` — host-keyring-only credential flow with an explicitly
  blocked path to the guest. Used in README Security notes, Pages security
  section, and Guides §1.
- `hero.svg` — stylized dashboard mock; used in the README hero.

SVG roots carry explicit width/height + viewBox so GitHub's README
renderer and the Pages page size them correctly. Pages landing
(`docs/index.html`) references them with relative `assets/…` paths (ships
in the same folder — still no external network dependencies) and got a
`.fig` figure style; the in-app Guides render them via `.guide-fig`.
Also fixed a stale "Node.js ≥ 18" mention in the Pages quick start
(→ ≥ 22 LTS, matching package.json).

**Verified:** all four SVGs parse as well-formed XML; `/assets/*.svg`
serve 200 `image/svg+xml` from the server; Guides page shows all three
figures at correct aspect ratios; `docs/index.html` figures load via
file:// with relative paths.

---

## Security review pass, nav reorganisation, and Logs & Alerts (2026-12)

**Prompt:** "Anything else to be addressed in here, security looks a bit
odd. Can you review that, perhaps put it close to policies and a general
logs and alerts page also."

**What was odd about Security:** the page was ~5,000px tall. The audit
log panel (100 rows at ~40px each) buried the actual security content,
and the view mixed in *two* policy systems (the `np-*` URL allow-list
editor and an "Enterprise policies" summary) that duplicated the
dedicated Policies view. It read as a junk drawer.

**Restructure (judgement call, recorded here):**
- **Security** is now just posture: isolation-model summary as a
  two-column "This UI adds / This UI does not" grid (`.posture-grid`,
  stacks under 900px), a per-sandbox posture table (state pill, egress
  pill, policy binding, Inspect link), and registry credentials.
  ~1 screen instead of ~7.
- **Audit log moved** to the new **Logs & Alerts** view.
- **`np-*` quick allow-list editor moved** to the Policies view (it is
  egress policy; it now sits with bindings and carries a note
  distinguishing stored intent from bound policy objects).
- **Nav**: new "Governance" section grouping Policies → Security →
  Logs & Alerts, adjacent as requested. Help stays grouped below.

**Egress-pill correctness fix:** the per-sandbox posture rows originally
showed "egress open" for any sandbox without an `np-*` intent — wrong
for sandboxes restricted by a *bound policy* (e.g. `test-strict-google`,
which was created default-deny with one allowed domain). The pill now
prefers stored intent, then the bound policy's egress summary, then
falls back to "egress open" with an explanatory tooltip.

**Logs & Alerts (new view):**
- *Alerts* — derived only, nothing newly persisted, and cleared when
  the underlying condition clears: crashed/errored sandboxes (critical),
  blocked operations in the last 24h (critical — real evidence: the
  strict-policy sandbox's denied `wget google.com` attempts), failed
  operations aggregated (warning, with the latest stderr line), and
  live resource pressure (memory ≥ 80% of limit or CPU ≥ 90%, checked
  against /metrics for running sandboxes only while the view is open).
- *Audit timeline* — the full append-only log, client-side filters:
  free-text (action + args + stderr), action, result, time window.
  Result pill distinguishes ok / exit-code failures / **blocked**
  (policy denials). Polls every 10s while the view is open.

**Found and fixed along the way:** the drawer has no `security` tab
(Overview/Metrics/Console/Logs only — the effective policy lives in the
Overview tab's Security section), yet several links and texts pointed
at "the drawer's security tab", silently landing on a blank drawer
body. `renderDrawer` now falls back to the Overview tab for unknown
tab ids, and the Security-view links plus Policies/Guides text point
at the right place. Also refreshed FAQ/tour copy for the new nav.

**Verified live** (browser, msb 0.8.5): nav groups render correctly;
Security is ~720px with both posture columns and the posture row shows
`allow-list (1) / policy strict-test-google`; Policies shows bindings +
quick allow-lists; Logs & Alerts renders 93 audit rows with working
filters (text=wget → 16 rows; ok 58 + failed 35 = 93) and real derived
alerts (7 blocked ops, 35 failed ops in 24h); drawer open with tab
'security' now renders the overview fallback with content; no
horizontal overflow anywhere.
---

## Console tab: preset chips, not-running guard, non-zero exit handling (feature queue item 1)

**What changed** (public/app.js, server.js):

- **Preset chips** above the exec console — ps / uptime / df -h /
  os-release / whoami / env. Clicking fills the input (does not
  auto-run) so commands stay editable. Existing history chips are kept.
- **Not-running guard** — if the sandbox is stopped/crashed, the exec
  tab shows a warn callout and Run is blocked with a toast instead of
  producing a cryptic CLI error.
- **Non-zero guest exits are no longer HTTP errors.** Previously any
  guest command exiting non-zero made `msb exec` exit non-zero, the
  server escalated to HTTP 500, and the console lost its
  `— exit N in Xms` line (it only printed `error: …`). Now the
  exec route returns 200 with `ok:false` when the CLI ran and the
  failure looks like a guest-level exit (CLI_ERROR with an exit code,
  non-empty output, and a stderr that doesn't read like an msb-level
  complaint such as "sandbox not found" / "not running"). The console
  renders stdout/stderr + exit line as usual and the connection dot
  goes neutral with `exit N`. Genuine msb-level failures (unknown
  sandbox, not running, timeout, CLI missing) still escalate as before.
  The client catch path also appends an exit line when the error
  payload carries an exit code.

**Decisions:**

- Kept the existing audit action format `exec in <name>` (and
  `exec blocked in <name>` for policy denials) rather than renaming
  to `sandbox.exec` — consistency with existing log history and the
  Logs & Alerts filters mattered more than the suggested naming.
- The guest-vs-msb failure distinction is a heuristic on stderr text;
  structured exit provenance isn't available from the CLI. Verified
  live: `wget --version` (exit 1) → 200 + exit line; unknown sandbox
  → 500 with "sandbox not found".

**Verified live** (browser + curl, msb 0.8.5): chips render and fill
input; policy tool rules still block `cat`/`echo` on the
strict-policy sandbox (403 with clear message); exit line + elapsed +
stderr styling correct; unknown-sandbox escalation intact.
---

## Crash/stale sandbox hygiene + snapshot-delete workaround surfacing (item 2)

**What changed** (public/app.js):

- **Clean up banner** on the Sandboxes view: any sandbox whose status
  reads as crashed/errored, or stuck in a transient state
  (creating/pending/pulling/initializing), is listed in a warning alert
  above the table with a two-step **Clean up** button that removes each
  one (plain `remove` first; falls back to force remove if the CLI
  still considers it running). Per-sandbox failures toast individually;
  an end-of-run summary toast reports successes/failures. Running and
  cleanly-stopped sandboxes are never flagged — stopped sandboxes are a
  normal state, not hygiene problems.
- **Snapshot delete Windows bug surfaced properly**: `msb snap remove`
  failures whose message contains `os error 145` / `os error 5` now
  append the exact workaround text (remove checkpoints individually via
  `--checkpoint`, or delete the leftover group directory under the
  microsandbox data dir; `msb snap list` recovers cleanly) to the
  error toast instead of showing the bare CLI error. Applies to both
  remove-all-groups and per-checkpoint removal.

**Notes:** the previously-flagged `msb-c189630d` sandbox no longer
exists on this host, so cleanup was verified with an injected crashed
entry (banner, confirm flow, per-item error toast all exercised
against the live API). No new persistence; detection is purely derived
from `msb ls` statuses.
## Item 3 - Runbooks: safe sandbox definitions + warm workers
(assignment 2026-02, feature queue item 3)

Two new Guides sections, sourced from the vendored official microsandbox skill
(.github/skills/microsandbox/references/{examples,cli-reference,sdk-*}.md) so the
content matches the real CLI contract:

- **5 - Authoring sandbox definitions safely.** Three rules: (1) explicit egress
  allow-lists, never open defaults (cross-refs guide 2, create-time-only caveat);
  (2) `--secret "ENV=VAL@host"` placeholder substitution instead of `-e` for
  credentials - the real value never enters the guest, disk, or snapshots, with
  narrowest-destination-host scoping and --on-secret-violation note; (3) pinned
  images (tag/digest, never latest). Terminology note: msb has no literal
  "Sandboxfile" construct, so the guide frames the rule as authoring the reusable
  sandbox definition (create invocation / SDK builder code), which is what the
  coordinator's "Sandboxfiles" ask maps to on this CLI.
- **6 - Warm workers from snapshots.** The official pattern: baseline sandbox ->
  exec installs -> stop -> `msb snap create <group> --from baseline` -> launch
  clean workers per run via `msb run --snapshot`. Includes CLI snippet, the
  in-app equivalents (Snapshots view capture/group), when-not-to-use guidance,
  and two honesty caveats: snapshots preserve guest-visible state so never bake
  secrets in, and egress policy binds at each worker's create time (snapshots do
  not carry network policy). Windows snapshot-delete os error 145/5 caveat
  cross-referenced.

docs/index.html "In-app guides" feature card updated to mention both. Verified in
browser: TOC lists all six entries; both sections render with headings, code
blocks and callouts.
## Item 4 - OTel telemetry export (opt-in)
(assignment 2026-02, feature queue item 4)

Design basis: the coordinator's OTel write-up (session 695a35bf files/) covers
*guest-side* application telemetry (options A-D: OTLP-to-collector, filelog
volume, vsock bridge). That is a bigger, guest-instrumentation problem and stays
out of this item's scope. What this item ships is the piece msb-ui can own
end-to-end: **host-side operational telemetry export**.

- **lib/otel.js** - hand-rolled OTLP/HTTP + JSON exporter, zero npm deps. Each
  cycle runs `msb ls` + `msb metrics <name>` for running sandboxes and POSTs
  an OTLP ExportMetricsServiceRequest (proto3-JSON mapping, the format OTel
  Collector OTLP/HTTP receivers accept natively) to `<endpoint>/v1/metrics`.
  Nine gauges: cpu.percent, memory.usage/limit, disk.read/write, network.rx/tx,
  uptime, vcpu_time - each data point tagged sandbox.name + sandbox.image,
  resource service.name from config. Nanosecond timestamps built via BigInt
  (JS numbers lose uint64 precision).
- **Trade-off (documented per the brief):** OTLP/JSON instead of protobuf -
  hand-rolling protobuf encoding with zero deps would be a large, fragile
  amount of code for identical collector semantics; every stock collector and
  the OTel protocol tests accept the JSON encoding. Only one bad sandbox fails
  its own metrics call; the cycle continues.
- **Config**: data/otel.json (gitignored), sanitized on load - endpoint must be
  http(s) host[:port], interval clamped 5-3600s. Disabled by default; msb-ui
  never exports unless the user opts in. PUT /api/otel is audited
  ("update otel config" with the field changes).
- **Routes**: GET /api/otel (config+status), PUT /api/otel, POST /api/otel/test
  (one immediate cycle - the UI's "Test export now").
- **UI**: new "Insights" nav group with a Telemetry view (stat cards, config
  form, test button, error callout, 5s status poll). Nav placement decision:
  telemetry and the upcoming usage/egress analytics share an Insights group so
  Governance stays about policy/posture/audit.
- **Verified**: one-shot export against a throwaway local capture server -
  payload inspected: valid OTLP JSON, 9 metric series, correct resource/scope
  attributes and timeUnixNano; ECONNREFUSED path surfaces in the UI error
  callout; config defaults restored afterwards.
## Usage & egress analytics (items 5+6, combined view)

The coordinator allowed items 5 and 6 to ship as one view if small enough; they share the window selector, drill-down pattern and data source, so they landed together as **Usage & egress** under the new Insights nav group (next to Telemetry, new bar-chart icon).

- **Top tools**: derived purely from the audit log — entries with action `exec in <name>`; the guest command is parsed back out of the server-stored args (tokens after `--`, unwrapping `sh -c`) and normalised to the basename of its first token. Ranks by count with a bar, sandbox list, fail count and last-used; rows drill down to the underlying audit entries.
- **Top egress domains**: best-effort extraction from two honest signals — (1) commands blocked by tool policy rules (`exec blocked in <name>`) and (2) failed execs whose stderr matches network-failure patterns. Domains come from URL matches plus hostname-looking bare tokens (file-like TLDs filtered out). The view states plainly that egress denials are enforced inside the sandbox network stack and are **not individually logged**, allowed traffic is invisible — this is not a full request log.
- **Data source**: the existing in-memory `state.auditEntries` (last 500 audit entries via `/api/audit`); no new persistence. `pollAudit` was generalised so the 10s audit poll also refreshes this view (it previously hard-returned unless the Logs view was active).
- **Nav placement**: Insights group, because the data is operational analytics rather than governance configuration; noted per the coordinator's request to record the decision.

## OTel custom request headers (secrets-safe)

Many OTLP receivers require auth headers (`Authentication`, `api-key`, tenant IDs). The exporter config now carries an arbitrary `headers` map (`data/otel.json`), sent on every OTLP POST.

- **Validation at save time** (`sanitize` in lib/otel.js): header names must be valid HTTP tokens (RFC 7230 charset), trimmed, max 64 chars; values trimmed, stripped of CR/LF and control chars (header-injection safe by construction), max 512 chars, max 20 headers. A blank name or value removes the row.
- **Secret handling**: header VALUES are never written to audit.jsonl or error messages. The `update otel config` audit entry records only the key NAMES that were added/removed/changed. Verified: secret value absent from audit.jsonl after a config round-trip; captured collector request showed `api-key`/`x-tenant` arriving, and an attempted `\r\n` injection was neutralised to a single-line value.
- **UI**: Telemetry view's export config gained a Custom request headers editor — key/value rows (values masked behind a show toggle), add/remove, hint explaining secret handling. Saving sends the full replacement map; blank-value rows remove headers.
- Values do round-trip through GET /api/otel so the local UI can edit them — same loopback-only trust model as the rest of the config; the constraint enforced is logging/error leakage, not local display.

## Dashboard cleanup pass (layout + useful info)

User request: "clean the dashboard view up, straighten the boxes, add in other useful information."

**Layout findings & fixes**
- The shared `.card-grid` used `repeat(auto-fill, minmax(170px,1fr))`; as the dashboard accumulated 6 stats this left an orphaned half-row at common widths. Added a dashboard-specific `.dash-grid` with fixed columns: 6 across at >=1500px, 3x2 at normal widths, 2 across below 760px — the grid is straight at every width now.
- Found a pre-existing misalignment affecting **every** two-col view: the global `.panel + .panel { margin-top }` spacing rule (meant for stacked panels) also applied to grid cells, nudging the right-hand panel down 12px. Fixed with `.two-col > .panel + .panel { margin-top: 0 }`.
- Dashboard chart/activity columns now use `.dash-two` (`align-items: stretch` + flex-column panels) so the two panels are equal height; the `min-width: 0` chart discipline is untouched and canvas width was re-verified stable (463px across poll cycles — no ratchet).

**Added**
- **Host health strip**: new cached `GET /api/host` endpoint (server-side 10-min cache, `?force=1` on the Refresh button) returning OS/host info from `node:os` plus a filtered `msb doctor` summary (only checkmark/warn/hint lines, capped at 24). The dashboard fetches it once on mount and on Refresh — the 5s stat poll never shells out.
- **Alerts (24h) stat card**: failures + policy blocks derived from the audit log (one fetch on mount/Refresh), links to Logs & Alerts.
- **Recent activity feed** (right of the charts): last 8 audit entries with time-ago and ok/blocked/exit pills, "View all" opens Logs & Alerts.
- **Quick jump row** in Quick actions: Policies / Security / Logs & alerts buttons, plus a conditional "Clean up crashed / stuck (N)" when the sandbox list needs hygiene.

**Removed**
- The old session-lifecycle "Activity" feed (in-browser localStorage events) was replaced by the audit-based feed — the audit log is the durable superset (survives reloads, covers every view's actions, includes failures). `pushEvent` call sites remain but nothing renders `state.events` anymore; the tour step copy was updated to match.

Verified in-browser at 1006px main width: cards 3-up equal height, panels equal height/top, no horizontal overflow, all other views regression-checked, canvas stable under polling.
## Security review pass (boxes lined up + content refresh)
User: "the security page, it needs to be reviewed, and have the boxes lined up."
- **Alignment**: `.finding` rows switched from `align-items:flex-start` to `center` with `flex-wrap:wrap` so the name / status / posture / policy segments line up on one row and wrap cleanly at narrow widths (shared with the drawer Security tab and Policies — both re-checked, no regressions). Added `.posture-grid > * { min-width:0 }` so the two columns can't be pushed apart by long content. Registry login form already aligned (`.form-row` flex-end).
- **Content refresh**: the "This UI adds" callout was stale (3 items); now 5 — audit trail explicitly covers Console execs, blocked attempts and redaction; added opt-in OTel telemetry (header values never logged) and the one-click crashed-sandbox clean-up.
- **New signal**: each sandbox posture row now shows a "N blocked (7d)" pill derived from audit data (`exec blocked in <name>` entries, 7-day window), surfaced only when non-zero. Verified live: test-strict-google shows "4 blocked (7d)".

## Alert drill-through pre-filtering
User: clicking an alert should arrive at the audit timeline "pre-filtered to what that alert was about".
- Added `openLogs(partial)` helper: resets `logsFilters`, applies the alert's filter context, then switches to Logs & Alerts. Because the filter bar is rebuilt from `logsFilters` on render, the applied filter is visible and clearable through the normal controls.
- Alert contexts: crashed sandbox → text = sandbox name; blocked ops → text "blocked" + 24h window (the action string varies per sandbox so exact-action match would be wrong); failed ops → result=failed + 24h; memory/CPU pressure → text = sandbox name. All alert cards are now clickable (cursor + tooltip).
- Dashboard "Alerts (24h)" card now arrives pre-filtered (result=failed + 24h — blocked entries carry `ok:false` so "failed" covers both). "View all" from Recent activity and the jump-row buttons stay unfiltered by design.
- Usage & egress drill-downs already expand inline rows, so no logs link to rewire.
- Verified in browser: dashboard card → failed+24h (45 rows), blocked alert → q=blocked+24h (9 rows), clearing the text box restores the table.
## Gap-list item 1: snapshot lifecycle — per-checkpoint restore
Most of this already existed (capture from Snapshots view + drawer, restore, remove with the Windows-bug workaround text, all audit-logged via run()). The real gap: the per-checkpoint Restore button sent the GROUP (head checkpoint) regardless of which row you clicked. Now it restores the exact checkpoint using the CLI's member reference `group:checkpoint` (verified against msb 0.8.5: `msb restore ui-test:cp1 --name X` boots the right checkpoint). The server's restore validation accepts `group`, `group:member` and `snap_...` IDs (was strict name regex, which rejected the colon). Verified end-to-end through the API, then removed the test sandboxes + group.
## File transfer: native `msb copy` through the UI (gap item 2)

- msb 0.8.5 has a first-class `msb copy SRC DEST` where either side may be
  `sandbox:/abs/path` — verified live in both directions, so no tar-over-exec
  fallback was needed. New server endpoints stream the raw body to a temp file
  (32 MiB cap, size-checkable before spawn), then shell out; download copies
  out to a temp file, size-checks, and streams back with attachment headers.
  Temp files live in `%TEMP%\msb-ui-transfers` and are deleted after every
  request. Guest paths are rejected above the cap rather than buffered.
- The sandbox drawer gained a **Files** tab (Console is for commands; file
  transfer is a different primitive). It has a directory browser (uses the
  existing audited exec endpoint, so tool policies apply to it), an upload
  form with a real XHR progress bar, and a download form with a size warning.
  Copying is deliberately **not** treated as an exec command: the tab states
  that tool policies govern console commands, not file copies.
- Every transfer is audited (`copy file in` / `copy file out`) with the
  sandbox, path, direction and size; the local staging path is never written
  to the audit log.
## Image management: pull output + honest build story (gap item 3)

- The msb 0.8.5 CLI has **no image-build command** (`msb image` subcommands are
  pull/list/inspect/load/save/remove/prune). A guided in-UI build flow is not
  possible through the CLI, so rather than faking one we document the real
  workflow: build with your container tooling, push to a registry, pull here.
  Stated in the Images pull panel and a Help FAQ entry. (`msb create --file`
  takes a Sandboxfile *sandbox config*, not an image build — not a substitute.)
- Pull now shows the CLI's own output (layer progress on success; the full
  stderr on failure) in a console block, plus elapsed time on success. The
  server includes stdout/stderr in the pull error body so failures are
  diagnosable without terminal access — previously the CLI output was dropped.
## Update awareness for the msb CLI (gap item 4)

- New `GET /api/version` checks the GitHub releases API for the latest
  microsandbox release and compares it to the installed version. Cached 6 h
  server-side; a 6 s AbortController timeout and any fetch/parse failure
  degrade to `note` text instead of failing the dashboard (offline-friendly).
- Version comparison is numeric-component semver; anything unparseable yields
  `updateAvailable: null` rather than a wrong banner.
- The dashboard host strip gains an `update available: X -> Y` chip (warn
  pill, links to the release page) only when an update actually exists; when
  up to date nothing is shown — no version noise. Checked live: 0.8.5 =
  latest, chip absent; simulated newer version renders the chip correctly.
## msb-ui self-update (gap item 5)

- New `GET /api/self/update` (read-only): `git fetch origin main`, then
  compare HEAD vs origin/main (behind/ahead counts, up to 50 commit subjects)
  and detect local changes via `git status --porcelain`.
- `POST /api/self/update` is explicit and conservative: it **refuses (409)**
  when the working tree is dirty, pulls with `--ff-only` only, audits the
  attempt either way, and **never restarts the server process** — the
  response carries a restart hint because server.js changes need a restart to
  take effect.
- The affordance lives in Help → "About & updates" (a tool about the tool,
  out of the operator dashboards). It shows local/remote SHAs, behind/ahead
  and dirty state, the incoming commit list, and an "Update now" button that
  only appears when an update is possible and the tree is clean. No auto-check
  on page load — the user asks for it.
## Alert delivery: webhook + browser notifications (item 1 of gap round 2)

**What:** optional server-side alert delivery (webhook) and client-side desktop
notifications (Notification API), plus per-type toggles for crashed sandboxes,
blocked-operation spikes and resource pressure.

**Server (lib/alerts.js, new):** evaluates conditions every 60s — but the timer
only runs while a webhook is enabled, so a stock install does no extra work.
Conditions mirror the Logs & Alerts panel (crashed from `msb ls`, blocked >=5 in
1h and failed ops from the audit log, resource pressure from per-sandbox
`msb metrics`). Dedupe is key-based with a 30-minute re-alert cooldown and
clear-then-refire semantics (data/alerts-state.json). Webhook payload:
`{source, ts, severity, alerts:[{key,severity,type,title,detail}]}` posted with
the configured custom headers (same validation/hygiene as lib/otel.js: HTTP token
names, CR/LF stripped, caps 20 headers / 64 name / 512 value).

**Secrets:** the webhook URL and header values are secrets — never written to
audit.jsonl, status output or error messages. The audit entry records only
enable/disable, "url changed", and header NAMES. `POST /api/alerts/test`
delivers a synthetic alert for verification. Verified end-to-end against a local
capture receiver: custom headers arrived, JSON body arrived, no secret leaked
into the audit trail.

**Decision — GET returns URL/header values to the browser:** follows the existing
lib/otel.js pattern (the 127.0.0.1 browser owns this local data), keeps the
config form editable. The never-log constraint applies to audit/errors/status,
which is where it's enforced.

**Client:** "Alert delivery (webhook)" panel in Telemetry (enable, URL, type
toggles, header editor, test button, status). Browser notifications are a
"Desktop alerts" toggle on Logs & Alerts; when enabled + permission granted, a
60s checker derives the same alerts client-side (keys: crashed:<name>,
blocked:24h, failed:24h, resources:<name>:mem|cpu), dedupes against a
last-notified map (30-min cooldown, cleared conditions forgotten), and fires
`new Notification()` only for new keys while the page is visible. Opt-in via
localStorage — no permission prompt unless the user clicks the toggle.
## Audit log export — JSON & CSV (gap round 2, item 2)

Logs & Alerts gains **Export CSV** / **Export JSON** buttons that download the
audit rows matching the CURRENTLY APPLIED filters (text, action, result, time
window) — so "what I'm looking at" is exactly what lands in the file.
Client-side generation (Blob + object-URL download), no new persistence and no
server changes. Columns: time, action, result (ok / failed (exit N) / blocked),
sandbox, detail (args + first-300-char stderr summary), duration_ms. CSV is
RFC-quoted with a UTF-8 BOM so Excel opens it cleanly. Sandbox attribution is
best-effort: known sandbox names, "… in &lt;name&gt;" action suffixes, then the
second token of CLI-style actions — never invented. Exports are NOT capped at
the 300-row display limit.
## CI checks + CLI adapter hardening (gap round 2, item 3)

**.github/workflows/ci.yml** runs on push/PR to main: Node 22, `node --check`
over every .js file, then `node scripts/smoke.js`. No dependencies — the repo
stays zero-dep and the job stays fast.

**scripts/smoke.js** boots the server with a stubbed `msb` first on PATH and
an ephemeral port (4399), waits for the listener, then requires HTTP 200 from
every read-only endpoint (status, host, sandboxes, images, snapshots, policies,
net-policies, registries, audit, otel, alerts-config), sanity-checks the
sandboxes payload and that `/` serves the UI. Works on Linux CI and Windows
local runs.

**Real bug found by the smoke test, fixed in lib/msb.js:** Node refuses to
spawn `.cmd`/`.bat` binaries directly (EINVAL) — exactly what an npm-global
msb install produces. The adapter now routes .cmd/.bat through the shell on
Windows, and a synchronous spawn throw resolves as a structured error instead
of crashing. Also hardened the startup probe (`.catch`) so a probe failure
can never take the server down at boot.
## Sandbox templates (gap list item 4)

- Saved create-configurations: a template stores `{id, image, cpus, memory, security, netPolicy, domains, policyId}` in `data/sandbox-templates.json` (same flat-file pattern as policies/net-policies — no new deps, no new persistence mechanism).
- New API: `GET/POST /api/sandbox-templates` and `DELETE /api/sandbox-templates/:id`. Template names are slugged/validated (`[a-z0-9._-]`); image is required; domains and policyId are validated against the same rules as the create route so a template can never smuggle an invalid config into `msb create`.
- Audited as `save sandbox template` / `delete sandbox template` (name + image only — no secrets can be in a template since credentials are registry-side, not per-create).
- UI: a Templates row in the New sandbox slideover — dropdown applies a template to the form (image, limits, security, network/policy; policy binding preferred when it exists), plus a name field with Save as template and a confirm-gated Delete for the selected template. Templates never auto-create sandboxes; they only prefill, so the user still reviews before booting.
- Bug found during browser verification: `confirmAction(btn, …)` toggles armed state when *called*, so calling it at build time armed the Delete button once instead of wiring a click handler — wrapped in a click listener. Verified end-to-end in the browser: save → appears in dropdown → apply fills the form → delete (two-click confirm) removes it.

## Quotas view (gap list item 5)

- New **Insights > Quotas** view: configured resource limits vs live usage per sandbox. Limits come from the live microVM config (`msb inspect --format json` → `config.resources`: cpus/max_cpus/memory_mib/max_memory_mib) — the actually enforced values, not policy intent — with CPU/memory usage bars from `msb metrics` (10s refresh) and a fleet summary strip over running sandboxes. A "Limits from" column shows the bound policy id or "create-time flags".
- Honest states, as specified: stopped/crashed sandboxes say "not reported while stopped" (msb only exposes metrics for running ones), and missing inspect fields render "not reported by msb" rather than guesses. Inspect results are cached per sandbox for 60s so the 10s refresh doesn't shell out per row every tick (stale cache is served on transient failure).
- Placement: Insights group next to Usage & egress — it is usage analytics, not policy definition; the policy binding is shown as a cross-link instead.
- Client-only: reuses existing /inspect and /metrics endpoints; new small .quota-bar CSS with green/yellow/red thresholds (75%/90%). Verified in the browser against a running sandbox and a deliberately stopped one.

## Light mode (theme toggle)

- Added a full light palette as a `:root[data-theme="light"]` override of the existing
  CSS custom properties (same tokens, light-appropriate values). Because charts.js reads
  --border/--text-muted via getComputedStyle at draw time, charts follow the theme
  automatically; applyTheme also re-renders all registered charts immediately on toggle.
- A small inline script in index.html applies the saved (or system-preferred) theme
  before first paint, so there is no dark-flash on load in light mode.
- Toggle button lives in the sidebar footer (above CLI status); shows the target theme
  ("☀ Light theme" / "☾ Dark theme"). Choice persists in localStorage ('msb-ui-theme');
  with no saved choice, prefers-color-scheme decides. The first-resolved theme is
  persisted so the choice sticks even if the OS setting changes later.
- Verified in browser: toggle flips all surfaces instantly, choice survives reload,
  and system preference is honoured when nothing is saved.
## Uptime & storage stats (Quotas view)

- Added `Uptime` and `Disk` columns to the Quotas table. Uptime is the live
  `uptime_secs` from msb metrics (current run only) — msb keeps no restart history,
  so cumulative uptime is deliberately NOT faked; stopped/crashed rows say
  "not reported". Disk uses `msb inspect`'s `storage.logical_bytes` (logical size
  of the persisted sandbox directory, available even when stopped since data is
  retained), with tooltips explaining the provenance.
- Fleet strip gained two cards: "Sandbox disk" (sum of logical bytes across all
  sandboxes) and "Image cache" (deduped-by-digest sum of image size_bytes — msb's
  image ls reports sizes). Snapshot per-checkpoint sizes are already shown in the
  Snapshots view when the CLI reports them; fleet-wide snapshot totals are not
  aggregated (would require expanding every checkpoint group).
- The inspect cache (quotaInspectCache) now caches storage alongside resources, so
  the new columns cost no extra CLI calls.
## Scheduled automations (Jobs view)

- **Server-side scheduler** in server.js: schedules persist to `data/schedules.json`; a 30s tick (unref'd interval) checks for due schedules and executes them. Actions: `start`, `stop`, `snapshot` (with optional group), and `cleanup` (lists sandboxes, removes anything matching /crash|error|fail/i with `msb rm --force`).
- **Schedules only fire while the msb-ui server is running.** This is a deliberate trade-off of the zero-daemon architecture: no Windows service, no Task Scheduler registration. The Jobs view states this in its info banner.
- **Missed runs are skipped, not replayed.** On startup `initSchedules()` recomputes `nextRun` for any schedule whose due time passed while the server was down, and clears it — a laptop that slept overnight does not fire a burst of jobs on wake.
- **Schedule model**: either `atTime` (HH:MM local, daily) or `everyMinutes` (1..10080, rolling from last run). Ids are `[a-z0-9][a-z0-9._-]{0,63}`. Create replaces an existing id (upsert), preserving `createdAt`/`lastRun`.
- **Guarded execution**: an in-memory `runningScheduleIds` set prevents a slow job (e.g. a 5-minute snapshot) from overlapping itself on the next tick; manual "Run now" returns 409 while a scheduled run is in flight. Manual runs do NOT advance `nextRun`; scheduled runs do.
- **Run results** are recorded per schedule (`lastRun: {ts, ok, detail, by}`, detail capped at 300 chars) and every run is audit-logged (`scheduled start/stop/snapshot`, `scheduled cleanup`, plus `run schedule now`, `pause schedule`, `resume schedule`, `delete schedule`, `save schedule`).
- **Client**: new Jobs nav item (clock icon) with a create form (action/sandbox/group/schedule-type/id/label, auto-suggested ids), a table with next-run countdown (`fmtUntil`), last-run ok/fail pill + detail tooltip, Pause/Resume, Run now, and two-click Delete. 10s poll. Sandboxes drawer gained a "Schedule…" quick action that jumps to the form prefilled (stop for running sandboxes, start otherwise).
- Verified end-to-end: API CRUD + run (correct CLI error surfaced for a no-op start), browser create/pause/resume/delete, drawer prefill.

## Agents & CLI help page (agent recipes / MCP parity)

- New Help view **Agents & CLI** documents what coding agents can drive today, honestly:
  - The repo ships the **official microsandbox Agent Skill** (`.github/skills/microsandbox` from superradcompany/skills) — agents with project-skill support drive the `msb` CLI directly, with the skill's own security guidance (untrusted-output handling, least-privilege defaults, no literal secrets).
  - **msb 0.8.5 does not ship its own MCP server** — verified against `msb --help`; the page says so explicitly rather than implying an MCP path exists, and notes an agent can wrap the CLI or the msb-ui REST API instead.
  - A capability matrix separates CLI-reachable operations from **UI-only** state (policies/bindings, audit + derived alerts, scheduled jobs, templates, quotas/usage analytics, OTel + alert webhooks, backup/restore).
  - A governance-bypass caveat: raw `msb` usage skips UI-layer enforcement (auditing, policy bindings); native egress still applies because it is enforced in the microVM stack at create time.
  - The local REST API (`http://127.0.0.1:4173/api/...`) is documented as the audited automation surface, with its loopback-only/unauthenticated warning.
- Linked from Get started → More help. Verified in browser.

## Reports view (weekly usage digest)

- New **Insights → Reports** view: a 7-day digest derived entirely from the audit log (no new persistence), matching the Usage & egress data-source discipline.
- Contents: headline stat cards (operations / failed / blocked / sandboxes touched), **activity by day** (7 rows with bars + fail/blocked pills), **top operations** (normalised action names, top 10), **sandbox activity** (per-sandbox op counts with first/last seen and observed span — explicitly labelled a lower-bound estimate, since msb keeps no restart history), and **highlights** (top command + top blocked-domain signal, linking to Usage & egress for drill-down).
- **Export CSV / JSON** of the digest (section/key/metric/value CSV rows; structured JSON), client-side via the existing `downloadBlob` helper.
- Reuses `computeUsage` for top commands/egress rather than duplicating logic. 15s re-render while the view is open; audit poll on entry.
- Verified in browser: digest computed (138 entries, 7 day rows), all four panels render, JSON export produces a blob.

## Keyboard shortcuts

- `/` focuses the first visible filter/search input on the active view (Logs' filter, Jobs' form fields, etc.); toasts when a view has none.
- `g`-prefixed jumps: `d` Dashboard, `s` Sandboxes, `i` Images, `n` Snapshots, `j` Jobs, `p` Policies, `l` Logs & Alerts, `t` Telemetry, `u` Usage & egress, `q` Quotas, `r` Reports. 1.2s window between `g` and the target key.
- `?` opens a shortcuts overlay (themed panel, Esc / click-outside / Close to dismiss); Esc also clears a pending `g` and closes slideover/drawer as before.
- No hijacking while typing: the handler ignores events from inputs, textareas, selects, contenteditable, and any ctrl/meta/alt combination — verified in browser (filter focus, jump sequence, overlay, typing guard).

## First-run onboarding

- Sandboxes view now distinguishes a fresh install from ordinary emptiness: zero sandboxes **and** zero cached images (with msb detected) renders a guided "Create your first sandbox" panel — name + image fields, ubuntu/python/alpine suggestion chips, inline create with a "first run pulls the image" note, and a link to the Get started walkthrough.
- Deliberately two-field minimal: policies, egress and limits stay in the full `+ New sandbox` slide-over so there are two obvious paths, not one buried one.
- Ordinary empty states preserved: sandboxless-with-images keeps the plain empty table; msb-not-detected now says so honestly (boot() awaits `/api/status` before the first sandbox poll, so the flag is never guessed).
- Browser-verified all three branches by stubbing state (real host has sandboxes, so the guided panel only renders under the stub).

## State backup & restore

- `GET /api/state-backup` exports one JSON doc covering every UI-state file: policies, sandbox-policy bindings, net policies, templates, schedules, plus otel.json and alerts.json. `?audit=1` appends the audit log (opt-in, capped at 100k entries).
- Secrets policy: OTel header values and the alert webhook URL are exported as `***redacted***` placeholders; restore deletes placeholder keys before merging, so an export can never clobber live secrets. Registry credentials live in the OS credential store and are out of scope entirely. Audit log excluded by default.
- `POST /api/state-backup/restore` allow-lists filenames (rejects path traversal and unknown files), requires plain JSON objects, recomputes `nextRun` for restored schedules so they don't fire a catch-up storm, and audit-logs both directions.
- UI: "State backup & restore" panel at the bottom of the Telemetry view — Download backup (with include-audit checkbox), Restore from file with marker validation (`msbUiBackup: 1`) and a confirm dialog.
- Verified: export contents + audit logging, restore round-trip, traversal rejection (`../evil.json` → 400), shape rejection, and the in-browser panel/download path.

## Reports view review (user: "looks a little odd")

- Root cause: the headline stats used a `stat-grid` class that does not exist in styles.css — the four cards stacked full-width in a column. Switched to the real `card-grid` (auto-fill), so all four now sit on one row.
- "Top operations" and "Sandbox activity" now sit side by side in a `.two-col .dash-two` grid (equal-height panels, collapses to one column below 1100px) — matches the dashboard discipline and removes the long scroll.
- Number consistency: per-day and per-action "Failed" counts included policy-blocked failures while the headline "Failed" card explicitly says "non-blocked failures". Both now exclude blocked ops, so the table columns reconcile with the card.
- Verified in browser: card row geometry, equal-height panels, and an exact reconciliation of one day's ops/fail/blocked (28/2/1) against raw audit data; digest total (144) matches the raw 7-day window. Light mode needs no overrides — the view is all CSS custom properties.

## Pages landing refresh (2026-12-14)

The GitHub Pages landing (docs/index.html) hadn't been touched since the runbooks batch
(207a8c0) while ~30 features landed after it. Refreshed it to represent the app as it is
today, keeping the zero-dependency single-file structure:

- **Restructured Features into four groups** matching the app's own navigation areas —
  Operations, Governance, Insights, Automation & workflow — 21 cards total. Every card maps
  to a shipped feature: exec console + Files transfer, snapshots/restore/fork, image pull &
  build, policies with honest labels, security posture, Logs & Alerts with derived alerts
  and pre-filtered drill-downs, webhook/browser alert notifications, audit export, state
  backup/restore with redaction, usage & egress analytics, quotas, weekly reports,
  scheduled jobs, templates, OTLP export with custom headers, version awareness +
  self-update, keyboard shortcuts, onboarding/themes.
- **Mock sidebar now mirrors the real nav** (primary views plus Governance and Insights
  group labels) instead of the old six-item list.
- **New automation.svg figure** (docs/assets/) showing the scheduling loop — Jobs view →
  schedules.json → server tick → msb CLI → audit + alerts — with the honest note that
  schedules only fire while the server runs. Drawn in the existing lifecycle.svg style.
- Security section honesty box updated: audit coverage now explicitly includes console
  exec, scheduled jobs, pulls/builds, restores, and backup/restore.
- **README.md**: feature table expanded to cover everything that shipped after it
  (files, images, templates, jobs, logs & alerts, audit export, insights, telemetry,
  backup, version awareness, quality-of-life row); architecture bullets added for
  lib/otel.js, lib/alerts.js, lib/creds.js; the stale "publishing" section (which still
  said this wasn't a git repo) replaced with the actual main/docs Pages setup.

Verified in the browser: 21 cards across 4 three-column grids, all four SVG assets load,
mock sidebar fits its min-height with the longer nav, no horizontal overflow.