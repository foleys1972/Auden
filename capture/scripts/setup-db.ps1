<#
.SYNOPSIS
  Creates the recorder console's PostgreSQL database and login role on the local server.

.DESCRIPTION
  Prompts for the PostgreSQL superuser password (not echoed, not stored), creates or updates
  a 'siprec' login role with a newly generated random password, creates the 'siprec' database
  owned by it, and writes ONLY the siprec role's connection string to config/local.json
  (git-ignored). Safe to re-run: it rotates the siprec password and updates the config.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\setup-db.ps1
#>
param(
  [string]$DbHost = '127.0.0.1',
  [int]$Port = 5432,
  [string]$SuperUser = 'postgres',
  [string]$Database = 'siprec',
  [string]$Role = 'siprec'
)
$ErrorActionPreference = 'Stop'

$psql = Get-ChildItem 'C:\Program Files\PostgreSQL\*\bin\psql.exe' -ErrorAction SilentlyContinue |
  Sort-Object { [int]($_.Directory.Parent.Name -replace '\D', '') } -Descending |
  Select-Object -First 1 -ExpandProperty FullName
if (-not $psql) { throw 'psql.exe not found under C:\Program Files\PostgreSQL\*\bin' }
Write-Host "Using $psql"

$secure = Read-Host "Password for PostgreSQL superuser '$SuperUser'" -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
  $env:PGPASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
}

function Invoke-Psql([string]$db, [string]$sql) {
  $out = & $psql -h $DbHost -p $Port -U $SuperUser -d $db -v ON_ERROR_STOP=1 -tAc $sql 2>&1
  if ($LASTEXITCODE -ne 0) { throw "psql failed: $out" }
  return ($out | Out-String).Trim()
}

try {
  Invoke-Psql 'postgres' 'SELECT 1' | Out-Null
  Write-Host "Connected to PostgreSQL $DbHost`:$Port as $SuperUser"

  # random alphanumeric password (no quoting issues)
  $bytes = New-Object byte[] 32
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $rolePass = ([Convert]::ToBase64String($bytes) -replace '[^A-Za-z0-9]', '').Substring(0, 32)

  if (Invoke-Psql 'postgres' "SELECT 1 FROM pg_roles WHERE rolname = '$Role'") {
    Invoke-Psql 'postgres' "ALTER ROLE $Role WITH LOGIN PASSWORD '$rolePass'" | Out-Null
    Write-Host "Role '$Role' existed - password rotated"
  } else {
    Invoke-Psql 'postgres' "CREATE ROLE $Role WITH LOGIN PASSWORD '$rolePass'" | Out-Null
    Write-Host "Role '$Role' created"
  }

  if (Invoke-Psql 'postgres' "SELECT 1 FROM pg_database WHERE datname = '$Database'") {
    Write-Host "Database '$Database' already exists"
  } else {
    Invoke-Psql 'postgres' "CREATE DATABASE $Database OWNER $Role ENCODING 'UTF8'" | Out-Null
    Write-Host "Database '$Database' created"
  }
  # PostgreSQL 15+ no longer grants CREATE on public to everyone
  Invoke-Psql $Database "GRANT ALL ON SCHEMA public TO $Role; ALTER SCHEMA public OWNER TO $Role" | Out-Null
  Invoke-Psql $Database 'CREATE EXTENSION IF NOT EXISTS pgcrypto' | Out-Null
} finally {
  Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
}

# write the siprec role's connection string to config/local.json (merge with any existing content)
$configPath = Join-Path (Split-Path $PSScriptRoot -Parent) 'config\local.json'
$cfg = [ordered]@{}
if (Test-Path $configPath) {
  $existing = Get-Content $configPath -Raw | ConvertFrom-Json
  foreach ($p in $existing.PSObject.Properties) { $cfg[$p.Name] = $p.Value }
}
$cfg['postgres'] = [ordered]@{ connectionString = "postgresql://${Role}:${rolePass}@${DbHost}:${Port}/${Database}" }
$json = $cfg | ConvertTo-Json -Depth 20
[IO.File]::WriteAllText($configPath, $json + "`n", (New-Object Text.UTF8Encoding $false))
Write-Host "Wrote connection details for role '$Role' to $configPath"
Write-Host 'Done. The superuser password was not stored.'
