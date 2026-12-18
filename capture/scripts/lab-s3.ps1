<#
  LAB ONLY: starts a local S3 server with Object Lock (RustFS) for the archive, on 127.0.0.1 only.
  RustFS is downloaded once into tools\rustfs (see docs below); its data lives in data\s3.
  Credentials are generated on first run into data\s3-keys (access.key, secret.key) and never printed.

    powershell -ExecutionPolicy Bypass -File scripts\lab-s3.ps1            start it (does nothing if already running)
    powershell -ExecutionPolicy Bypass -File scripts\lab-s3.ps1 -Stop

  Download (once): https://github.com/rustfs/rustfs/releases/download/1.0.4/rustfs-windows-x86_64-v1.0.4.zip
  SHA-256 2e3af0b187dd70435dfdefe5f61aae7eede5a21fc9a2a2f07e289f727adbcfa6, unzip rustfs.exe into tools\rustfs.
#>
param([switch]$Stop, [int]$Port = 9100)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$exe = Join-Path $repo 'tools\rustfs\rustfs.exe'
$data = Join-Path $repo 'data\s3'
$keys = Join-Path $repo 'data\s3-keys'
$logs = Join-Path $repo 'logs'

$running = Get-CimInstance Win32_Process -Filter "Name = 'rustfs.exe'" | Where-Object { $_.CommandLine -like "*$data*" }
if ($Stop) {
  foreach ($p in $running) { Stop-Process -Id $p.ProcessId -Force; Write-Host "Stopped RustFS (pid $($p.ProcessId))." }
  return
}
if ($running) { Write-Host "RustFS already running (pid $($running[0].ProcessId)) on 127.0.0.1:$Port."; return }
if (-not (Test-Path $exe)) { throw "rustfs.exe not found in tools\rustfs: see the download note at the top of this script." }

New-Item -ItemType Directory -Force $data, $keys, $logs | Out-Null
$ak = Join-Path $keys 'access.key'
$sk = Join-Path $keys 'secret.key'
$rand = { param($n) $b = New-Object byte[] $n; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); -join ($b | ForEach-Object { $_.ToString('x2') }) }
if (-not (Test-Path $ak)) { [IO.File]::WriteAllText($ak, "siprec$(& $rand 6)") }
if (-not (Test-Path $sk)) { [IO.File]::WriteAllText($sk, (& $rand 24)) }

$out = Join-Path $logs 'rustfs.log'
$p = Start-Process -FilePath $exe -WindowStyle Hidden -PassThru `
  -ArgumentList @('server', '--address', "127.0.0.1:$Port", '--access-key-file', "`"$ak`"", '--secret-key-file', "`"$sk`"", "`"$data`"") `
  -RedirectStandardOutput $out -RedirectStandardError "$out.err"
Start-Sleep -Seconds 3
if ($p.HasExited) { throw "RustFS exited (code $($p.ExitCode)): see $out.err" }
Write-Host "RustFS started (pid $($p.Id)) on http://127.0.0.1:$Port, data in $data."
