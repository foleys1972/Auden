<#
  LAB ONLY: starts every native logger and router that is not already running.

  Finds node configs in:
    recorder\lab\<name>\recorder.json
    recorder\docker-data\<name>\recorder.native.json (or recorder.json)
    router\lab\<name>\router.json
  A recorder\docker-data folder mounted by recorder\docker-compose.yml belongs to a container and is skipped.
  A node whose config is already in a running node.exe command line is left alone, so this is safe to re-run
  (it never stops or restarts anything: calls in progress are not touched).

  Each node logs to node.stdout.log / node.stderr.log next to its config; the previous logs are kept as *.prev.log.

    powershell -ExecutionPolicy Bypass -File scripts\start-lab.ps1            start loggers and routers
    powershell -ExecutionPolicy Bypass -File scripts\start-lab.ps1 -Console   also start the lab S3 store and the console first
    powershell -ExecutionPolicy Bypass -File scripts\start-lab.ps1 -List      show what would start, start nothing
#>
param([switch]$Console, [switch]$List, [int]$ConsoleWaitSec = 60)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
Set-Location $repo

function Get-RelPath([string]$full) { $full.Substring($repo.Length).TrimStart('\') }

# --- which docker-data folders belong to containers
$compose = Join-Path $repo 'recorder\docker-compose.yml'
$dockerDirs = @()
if (Test-Path $compose) {
  $dockerDirs = Select-String -Path $compose -Pattern '\./docker-data/([^:/\s]+)\s*:' -AllMatches |
    ForEach-Object { $_.Matches } | ForEach-Object { $_.Groups[1].Value }
}

# --- node configs
$nodes = @()
foreach ($d in Get-ChildItem (Join-Path $repo 'recorder\lab') -Directory -ErrorAction SilentlyContinue) {
  $f = Join-Path $d.FullName 'recorder.json'
  if (Test-Path $f) { $nodes += [pscustomobject]@{ Name = $d.Name; Role = 'logger'; Script = 'recorder\index.js'; Config = $f } }
}
foreach ($d in Get-ChildItem (Join-Path $repo 'recorder\docker-data') -Directory -ErrorAction SilentlyContinue) {
  if ($dockerDirs -contains $d.Name) { Write-Host "skip   $($d.Name) (Docker container)" -ForegroundColor DarkGray; continue }
  $f = @('recorder.native.json', 'recorder.json') | ForEach-Object { Join-Path $d.FullName $_ } | Where-Object { Test-Path $_ } | Select-Object -First 1
  if ($f) { $nodes += [pscustomobject]@{ Name = $d.Name; Role = 'logger'; Script = 'recorder\index.js'; Config = $f } }
}
foreach ($d in Get-ChildItem (Join-Path $repo 'router\lab') -Directory -ErrorAction SilentlyContinue) {
  $f = Join-Path $d.FullName 'router.json'
  if (Test-Path $f) { $nodes += [pscustomobject]@{ Name = $d.Name; Role = 'router'; Script = 'router\index.js'; Config = $f } }
}
if (-not $nodes) { Write-Host 'No logger or router configs found.'; return }

# --- what is running already
$procs = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine })
function Find-Running([string]$config) {
  $rel = Get-RelPath $config
  $procs | Where-Object { $_.CommandLine.Replace('/', '\') -like "*$rel*" } | Select-Object -First 1
}

function Test-Console([string]$url) {
  try { $r = Invoke-WebRequest "$url/api/health" -UseBasicParsing -TimeoutSec 3; return $r.StatusCode -eq 200 } catch { return $false }
}

function Start-Node([string]$script, [string]$config, [string]$logDir) {
  $out = Join-Path $logDir 'node.stdout.log'
  $err = Join-Path $logDir 'node.stderr.log'
  foreach ($l in $out, $err) { if (Test-Path $l) { Move-Item $l ($l -replace '\.log$', '.prev.log') -Force } }
  $nodeArgs = @($script)
  if ($config) { $nodeArgs += @('--config', (Get-RelPath $config)) }
  Start-Process -FilePath 'node' -ArgumentList $nodeArgs -WorkingDirectory $repo -WindowStyle Hidden `
    -RedirectStandardOutput $out -RedirectStandardError $err -PassThru
}

# --- console
$consoleUrl = 'http://127.0.0.1:3040'
try { $u = (Get-Content $nodes[0].Config -Raw | ConvertFrom-Json).consoleUrl; if ($u) { $consoleUrl = $u.TrimEnd('/') } } catch {}
$consoleUp = Test-Console $consoleUrl
if ($List) {
  Write-Host ("console {0} ({1})" -f $consoleUrl, $(if ($consoleUp) { 'up' } else { 'down' }))
} elseif (-not $consoleUp -and $Console) {
  $s3 = Join-Path $PSScriptRoot 'lab-s3.ps1'
  if (Test-Path $s3) { & $s3 }
  $logDir = Join-Path $repo 'logs'; New-Item -ItemType Directory -Force $logDir | Out-Null
  $p = Start-Node 'server\index.js' $null $logDir
  Write-Host "start  console (pid $($p.Id)), waiting for $consoleUrl ..."
  $deadline = (Get-Date).AddSeconds($ConsoleWaitSec)
  while (-not ($consoleUp = Test-Console $consoleUrl) -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 2 }
  if (-not $consoleUp) { Write-Warning "Console did not answer in $ConsoleWaitSec s: see logs\node.stderr.log. Starting nodes anyway." }
} elseif (-not $consoleUp) {
  Write-Warning "Console at $consoleUrl is not answering. Loggers record from their cached settings; run with -Console to start it."
}

# --- loggers first (so routers have somewhere to place calls), then routers
$started = 0
foreach ($n in ($nodes | Sort-Object @{ e = { if ($_.Role -eq 'logger') { 0 } else { 1 } } }, Name)) {
  $running = Find-Running $n.Config
  $rel = Get-RelPath $n.Config
  if ($running) { Write-Host ("ok     {0,-7} {1,-24} already running (pid {2})" -f $n.Role, $n.Name, $running.ProcessId) -ForegroundColor DarkGray; continue }
  if ($List) { Write-Host ("would  {0,-7} {1,-24} {2}" -f $n.Role, $n.Name, $rel); continue }
  $p = Start-Node $n.Script $n.Config (Split-Path $n.Config)
  Write-Host ("start  {0,-7} {1,-24} pid {2}  {3}" -f $n.Role, $n.Name, $p.Id, $rel) -ForegroundColor Green
  $started++
}

if (-not $List -and $started) {
  Start-Sleep -Seconds 3
  $procs = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine })
  foreach ($n in $nodes) {
    if (-not (Find-Running $n.Config)) { Write-Warning "$($n.Name) stopped straight away: see $(Get-RelPath (Join-Path (Split-Path $n.Config) 'node.stderr.log'))" }
  }
  Write-Host "$started node(s) started."
}
