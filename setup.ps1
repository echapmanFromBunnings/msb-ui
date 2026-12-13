#Requires -Version 5.1
<#
.SYNOPSIS
  One-time setup + launcher for msb-ui (local microsandbox management UI).

.DESCRIPTION
  Idempotent — safe to re-run at any time. It:
    1. checks Node.js >= 22 (LTS)
    2. locates the msb CLI (PATH -> %USERPROFILE%\.microsandbox\bin -> npm global prefix),
       and offers to run the official Windows installer if it is missing
    3. verifies the CLI works (msb --version, then msb doctor if available)
    4. installs an `msb-ui` command alias on this PC (if a PATH directory is available)
    5. starts the server and opens http://127.0.0.1:4173

  Run it from PowerShell:  .\setup.ps1        (or setup.cmd from cmd.exe)
#>
param(
  [switch]$NoBrowser,
  [switch]$SkipServer   # run only the checks + alias setup
)

$ErrorActionPreference = 'Stop'
$Repo = $PSScriptRoot
$Port = if ($env:PORT) { $env:PORT } else { 4173 }

function Step($msg)  { Write-Host "`n==> $msg" -ForegroundColor Cyan }
function Ok($msg)    { Write-Host "  [ok] $msg" -ForegroundColor Green }
function Warn($msg)  { Write-Host "  [!!] $msg" -ForegroundColor Yellow }
function Bad($msg)   { Write-Host "  [xx] $msg" -ForegroundColor Red }

Write-Host "msb-ui setup — local management UI for microsandbox" -ForegroundColor White

# ------------------------------------------------------------ 1. Node.js >= 22
Step "Checking Node.js (need >= 22, LTS)"
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  Bad "node not found on PATH."
  Write-Host "  Install Node.js 22 LTS from https://nodejs.org, then re-run this script."
  exit 1
}
$nodeVersion = (& node --version) -replace '^v', ''
$nodeMajor = [int]($nodeVersion.Split('.')[0])
if ($nodeMajor -lt 22) {
  Bad "Node.js $nodeVersion is too old (need >= 22 LTS)."
  Write-Host "  Install Node.js 22 LTS from https://nodejs.org, then re-run this script."
  exit 1
}
Ok "Node.js $nodeVersion"

# ------------------------------------------------------------ 2. locate msb CLI
Step "Locating the msb CLI"
$msb = $null
$cmd = Get-Command msb -ErrorAction SilentlyContinue
if ($cmd) {
  $msb = $cmd.Source
} else {
  $candidates = @(
    (Join-Path $env:USERPROFILE '.microsandbox\bin\msb.exe'),
    (Join-Path $env:USERPROFILE '.local\bin\msb.exe')
  )
  $npmPrefix = $null
  try { $npmPrefix = (npm prefix -g 2>$null) } catch { }
  if ($npmPrefix) { $candidates += (Join-Path $npmPrefix 'msb.exe') }
  foreach ($c in $candidates) {
    if ($c -and (Test-Path $c)) { $msb = $c; break }
  }
}

if (-not $msb) {
  Warn "msb not found."
  Write-Host "  The official Windows installer is:"
  Write-Host "      irm https://install.microsandbox.dev/windows | iex" -ForegroundColor Gray
  $run = if ($PSCmdlet.MyInvocation.BoundParameters.ContainsKey('Quiet')) { 'n' } else { Read-Host "  Run the installer now? [Y/n]" }
  if ($run -notmatch '^(n|N)') {
    powershell -NoProfile -Command "irm https://install.microsandbox.dev/windows | iex"
    $candidate = Join-Path $env:USERPROFILE '.microsandbox\bin\msb.exe'
    if (Test-Path $candidate) { $msb = $candidate }
  }
}

if (-not $msb) {
  Bad "msb still not found after setup — the UI will run but show an 'msb not installed' banner."
  Warn "Install it later with:  irm https://install.microsandbox.dev/windows | iex"
} else {
  Ok "msb at $msb"
}

# ------------------------------------------------------------ 3. verify msb works
if ($msb) {
  Step "Verifying the msb CLI"
  # Native commands writing to stderr throw when $ErrorActionPreference is
  # Stop — run the probes with Continue and handle exit codes manually.
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $ver = & $msb --version 2>&1
    if ($LASTEXITCODE -eq 0) { Ok "msb --version -> $ver" }
    else { Bad "msb --version failed (exit $LASTEXITCODE): $ver" }
    # msb doctor also reports host prerequisites (e.g. Windows Hypervisor
    # Platform). Non-fatal: doctor output varies by version and can be slow.
    $doctor = & $msb doctor 2>&1
    $doctorText = ($doctor | Out-String).Trim()
    if ($LASTEXITCODE -eq 0) {
      Ok "msb doctor: healthy"
    } else {
      Warn "msb doctor reported issues (exit $LASTEXITCODE):"
      Write-Host ($doctorText -split "`n" | ForEach-Object { "      $($_.TrimEnd())" })
      Write-Host "      Tip: 'msb doctor --fix' applies supported host changes (may prompt for elevation)." -ForegroundColor Gray
    }
  } catch {
    Warn "Could not verify msb fully: $_"
  } finally {
    $ErrorActionPreference = $prevEap
  }
}

# ------------------------------------------------------------ 4. msb-ui alias
Step "Installing the 'msb-ui' command alias"
$aliasDir = $null
foreach ($dir in @(
    (Join-Path $env:USERPROFILE '.microsandbox\bin'),   # already on PATH when msb is installed
    (Join-Path $env:USERPROFILE 'bin')
  )) {
  $onPath = ((($env:Path -split ';') + ([Environment]::GetEnvironmentVariable('Path','User') -split ';')) |
    Where-Object { $_ }) -contains $dir
  if ($onPath) { $aliasDir = $dir; break }
}
if (-not $aliasDir) {
  Warn "No PATH directory available for the alias — skipping (start with: node `"$Repo\server.js`")."
} else {
  $aliasPath = Join-Path $aliasDir 'msb-ui.cmd'
  $launcher = @"
@echo off
rem msb-ui launcher — starts the local microsandbox management UI.
setlocal
set "MSBUI_DIR=$Repo"
if not exist "%MSBUI_DIR%\server.js" (
  echo [msb-ui] Cannot find msb-ui at %MSBUI_DIR%. Re-run setup.ps1 from the msb-ui repo.
  exit /b 1
)
powershell -NoProfile -Command "`$c=New-Object Net.Sockets.TcpClient; try { `$c.connect('127.0.0.1',$Port); 'UP' } catch { 'DOWN' } finally { `$c.close() }" > "%TEMP%\msbui-state.txt" 2>nul
set /p MSBUI_STATE=<"%TEMP%\msbui-state.txt"
del "%TEMP%\msbui-state.txt" >nul 2>&1
if "%MSBUI_STATE%"=="UP" (
  echo [msb-ui] Already running at http://127.0.0.1:$Port
) else (
  echo [msb-ui] Starting server...
  start "msb-ui server" /min /d "%MSBUI_DIR%" cmd /c node server.js
  powershell -NoProfile -Command "foreach(`$i in 1..20){ try { `$c=New-Object Net.Sockets.TcpClient; `$c.connect('127.0.0.1',$Port); `$c.close(); break } catch { Start-Sleep -Milliseconds 500 } }"
)
start "" "http://127.0.0.1:$Port"
endlocal
"@
  Set-Content -Path $aliasPath -Value $launcher -Encoding ASCII
  Ok "Created $aliasPath"
  Write-Host "  Open a NEW terminal and type:  msb-ui" -ForegroundColor Gray
}

if ($SkipServer) {
  Step "Setup complete (server not started, -SkipServer)"
  exit 0
}

# ------------------------------------------------------------ 5. start the server
Step "Starting the msb-ui server"
$already = $false
try {
  $c = New-Object Net.Sockets.TcpClient
  $c.Connect('127.0.0.1', $Port)
  $c.Close()
  $already = $true
} catch { }

if (-not $NoBrowser) { Start-Process "http://127.0.0.1:$Port" }

if ($already) {
  Ok "A server is already listening on port $Port — using it."
  Write-Host "Setup complete." -ForegroundColor Green
  exit 0
}

Ok "Running at http://127.0.0.1:$Port  (Ctrl+C to stop; or just use the 'msb-ui' alias next time)"
Set-Location $Repo
node server.js