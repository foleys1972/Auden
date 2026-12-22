<#
  TEST SYSTEMS ONLY: run nightly by the Windows scheduled task "SIPRec - delete old test recordings".
  Deletes recordings older than 7 days (168 hours; override with -Hours) (scripts/delete-old-recordings.js, which refuses to run unless
  config/local.json has "console": { "testSystem": "<this host name>" }) and appends the result to logs\purge-test-recordings.log.

  Register (once):   schtasks /Create /TN "SIPRec - delete old test recordings" /SC DAILY /ST 23:30 /F ^
                       /TR "powershell -NoProfile -ExecutionPolicy Bypass -File C:\Projects\SIPRec\scripts\purge-test-recordings.ps1"
  Run now:           schtasks /Run /TN "SIPRec - delete old test recordings"
  Remove:            schtasks /Delete /TN "SIPRec - delete old test recordings" /F
#>
param([int]$Hours = 168)
$repo = Split-Path -Parent $PSScriptRoot
$logDir = Join-Path $repo 'logs'
New-Item -ItemType Directory -Force $logDir | Out-Null
$log = Join-Path $logDir 'purge-test-recordings.log'
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { $node = 'C:\Program Files\nodejs\node.exe' }

"=== $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')  older than $Hours h" | Out-File -Append -Encoding utf8 $log
Push-Location $repo
try {
  $out = & $node 'scripts/delete-old-recordings.js' '--hours' $Hours '--yes' 2>&1 | ForEach-Object { "$_" -split "`r" | Select-Object -Last 1 }
  $code = $LASTEXITCODE
  $out | Out-File -Append -Encoding utf8 $log
  "exit $code" | Out-File -Append -Encoding utf8 $log
  exit $code
} finally {
  Pop-Location
}
