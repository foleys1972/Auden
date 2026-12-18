[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$InstanceName,
  [Parameter(Mandatory = $true)][string]$PackagePath,
  [Parameter(Mandatory = $true)][string]$StatePath,
  [Parameter(Mandatory = $true)][string]$ExpectedVersion,
  [Parameter(Mandatory = $true)][string]$ExpectedSha256,
  [Parameter(Mandatory = $true)][int]$ParentPid,
  [switch]$Schedule,
  [string]$TaskName
)

$ErrorActionPreference = 'Stop'
$script:RequestId = [long]0
$script:ServiceName = "SIPRec-$InstanceName"
$script:OldServicePath = $null
$script:ServicePathChanged = $false
$script:ServiceStopped = $false
$script:StagingDirectory = $null
$script:Lock = $null
$script:LockTaken = $false

function Write-UpgradeState {
  param([Parameter(Mandatory = $true)][string]$Status, [string]$ErrorMessage)
  $state = @{
    id = $script:RequestId
    status = $Status
    version = $ExpectedVersion
    updatedAt = (Get-Date).ToUniversalTime().ToString('o')
  }
  if ($ErrorMessage) { $state.error = $ErrorMessage.Substring(0, [Math]::Min(500, $ErrorMessage.Length)) }
  $temporary = "$StatePath.$PID.tmp"
  $state | ConvertTo-Json -Compress | Set-Content -LiteralPath $temporary -Encoding UTF8
  Move-Item -LiteralPath $temporary -Destination $StatePath -Force
}

function Start-UpgradeTask {
  $name = 'SIPRec-LoggerUpgrade-' + [guid]::NewGuid().ToString('N')
  $readyPath = "$StatePath.$name.ready"
  $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $arguments = '-NoProfile -NonInteractive -ExecutionPolicy AllSigned -File "{0}" -InstanceName "{1}" -PackagePath "{2}" -StatePath "{3}" -ExpectedVersion "{4}" -ExpectedSha256 "{5}" -ParentPid {6} -TaskName "{7}"' -f `
    $PSCommandPath, $InstanceName, $PackagePath, $StatePath, $ExpectedVersion, $ExpectedSha256, $ParentPid, $name
  $action = New-ScheduledTaskAction -Execute $powershell -Argument $arguments
  $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
  $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 2)
  $registered = $false
  try {
    Register-ScheduledTask -TaskName $name -Action $action -Principal $principal -Settings $settings | Out-Null
    $registered = $true
    Start-ScheduledTask -TaskName $name
    $deadline = (Get-Date).AddSeconds(120)
    do {
      Start-Sleep -Milliseconds 500
      $state = Get-Content -LiteralPath $StatePath -Raw | ConvertFrom-Json
      if ([long]$state.id -ne $script:RequestId -or $state.version -cne $ExpectedVersion) {
        throw 'Logger upgrade state changed while starting the installer.'
      }
      if ($state.status -eq 'failed') { throw "Upgrade agent failed to start: $($state.error)" }
      if ($state.status -eq 'installing' -and (Test-Path -LiteralPath $readyPath -PathType Leaf)) { return }
      if ($state.status -ne 'installing') { throw 'Logger upgrade is no longer installing.' }
    } while ((Get-Date) -lt $deadline)
    throw 'Upgrade agent did not confirm startup within 120 seconds.'
  } catch {
    $failure = $_.Exception.Message
    if ($registered) {
      try {
        $task = Get-ScheduledTask | Where-Object { $_.TaskName -eq $name }
        if ($task -and $task.State -eq 'Running') { Stop-ScheduledTask -TaskName $name }
        if ($task) { Unregister-ScheduledTask -TaskName $name -Confirm:$false }
        if (Test-Path -LiteralPath $readyPath) { Remove-Item -LiteralPath $readyPath -Force }
      } catch { $failure += " Could not cancel the scheduled upgrade task: $($_.Exception.Message)" }
    }
    throw $failure
  }
}

function Get-ServicePath {
  $service = Get-CimInstance -ClassName Win32_Service |
    Where-Object { $_.Name -ieq $script:ServiceName } |
    Select-Object -First 1
  if (-not $service) { throw "Windows service '$script:ServiceName' was not found." }
  $match = [regex]::Match($service.PathName, '^\s*"(?<exe>[^"]*siprec-service\.exe)"\s+(?<instance>[^\s"]+)\s+"(?<data>[^"]+)"', [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
  if (-not $match.Success) { throw "Could not safely parse service command line: $($service.PathName)" }
  if ($match.Groups['instance'].Value -cne $InstanceName) { throw 'Installed service instance does not match the upgrade target.' }
  if ($service.State -ne 'Running') { throw "Windows service '$script:ServiceName' is not running." }
  return @{ Service = $service; PathName = $service.PathName; Executable = $match.Groups['exe'].Value; DataDirectory = $match.Groups['data'].Value }
}

function Assert-TrustedPackage {
  param([Parameter(Mandatory = $true)][string]$Directory)
  $signer = $null
  foreach ($name in @('siprec-node.exe', 'siprec-service.exe', 'upgrade-logger.ps1', 'upgrade-logger-agent.ps1')) {
    $file = Join-Path $Directory $name
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Package is missing $name." }
    $signature = Get-AuthenticodeSignature -LiteralPath $file
    if ($signature.Status -ne 'Valid') { throw "$name has no valid, trusted Authenticode signature." }
    if ($null -eq $signer) { $signer = $signature.SignerCertificate.Thumbprint }
    if ($signature.SignerCertificate.Thumbprint -ne $signer) { throw 'Package files are not signed by the same trusted certificate.' }
    if ($name -eq 'upgrade-logger-agent.ps1' -and $signature.SignerCertificate.Thumbprint -ne $script:ExecutingSigner) {
      throw 'The downloaded upgrade agent is not signed by the currently trusted release certificate.'
    }
  }
  $manifest = Join-Path $Directory 'version.txt'
  if (-not (Test-Path -LiteralPath $manifest -PathType Leaf)) { throw 'Package is missing version.txt.' }
  $manifestVersion = (Get-Content -LiteralPath $manifest -Raw).Trim()
  $exeVersion = (& (Join-Path $Directory 'siprec-node.exe') --version 2>&1 | Out-String).Trim()
  if ($LASTEXITCODE -ne 0 -or $manifestVersion -cne $ExpectedVersion -or $exeVersion -cne $ExpectedVersion) {
    throw 'Package version manifest, executable, and requested version do not match.'
  }
  $releaseManifest = Join-Path $Directory 'release-manifest.psd1'
  if (-not (Test-Path -LiteralPath $releaseManifest -PathType Leaf)) { throw 'Package is missing its signed release manifest.' }
  $manifestSignature = Get-AuthenticodeSignature -LiteralPath $releaseManifest
  if ($manifestSignature.Status -ne 'Valid' -or $manifestSignature.SignerCertificate.Thumbprint -ne $script:ExecutingSigner) {
    throw 'Release manifest must have a valid signature from the trusted release certificate.'
  }
  $contents = Import-PowerShellDataFile -LiteralPath $releaseManifest
  if ($contents.version -cne $ExpectedVersion -or $contents.upgradeProtocol -ne 3 -or $contents.files -isnot [hashtable]) {
    throw 'Signed release manifest has an invalid version, upgrade protocol, or file list.'
  }
  $actualFiles = @(Get-ChildItem -LiteralPath $Directory -File -Recurse | Where-Object { $_.FullName -ine $releaseManifest })
  if ($actualFiles.Count -ne $contents.files.Count) { throw 'Package file list differs from the signed release manifest.' }
  foreach ($relative in $contents.files.Keys) {
    if ([System.IO.Path]::IsPathRooted($relative) -or $relative -match '(^|[\\/])\.\.([\\/]|$)') {
      throw 'Signed release manifest contains an unsafe file path.'
    }
    $file = Join-Path $Directory $relative
    if (-not (Test-Path -LiteralPath $file -PathType Leaf) -or
        (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ine $contents.files[$relative]) {
      throw "Package file '$relative' does not match the signed release manifest."
    }
  }
}

function Set-ServicePath {
  param([Parameter(Mandatory = $true)][string]$PathName)
  $service = Get-CimInstance -ClassName Win32_Service | Where-Object { $_.Name -ieq $script:ServiceName } | Select-Object -First 1
  if (-not $service) { throw "Windows service '$script:ServiceName' was not found." }
  $result = Invoke-CimMethod -InputObject $service -MethodName Change -Arguments @{ PathName = $PathName }
  if ($result.ReturnValue -ne 0) { throw "Windows could not update service '$script:ServiceName' (error $($result.ReturnValue))." }
  $updated = Get-CimInstance -ClassName Win32_Service | Where-Object { $_.Name -ieq $script:ServiceName } | Select-Object -First 1
  if (-not $updated -or $updated.PathName -cne $PathName) { throw "Windows did not preserve the service path for '$script:ServiceName'." }
}

function Wait-ForState {
  param([Parameter(Mandatory = $true)][string]$State, [int]$TimeoutSeconds = 60)
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  do {
    $service = Get-Service -Name $script:ServiceName -ErrorAction Stop
    if ($service.Status.ToString() -eq $State) { return }
    Start-Sleep -Seconds 1
  } while ((Get-Date) -lt $deadline)
  throw "Windows service '$script:ServiceName' did not reach '$State'."
}

function Assert-SameDirectoryFiles {
  param([Parameter(Mandatory = $true)][string]$Source, [Parameter(Mandatory = $true)][string]$Destination)
  $sourceFiles = @(Get-ChildItem -LiteralPath $Source -File -Recurse)
  $destinationFiles = @(Get-ChildItem -LiteralPath $Destination -File -Recurse)
  if ($sourceFiles.Count -ne $destinationFiles.Count) { throw "Existing version directory '$Destination' contains a different file set." }
  $prefix = $Source.TrimEnd('\') + '\'
  foreach ($sourceFile in $sourceFiles) {
    $relative = $sourceFile.FullName.Substring($prefix.Length)
    $destinationFile = Join-Path $Destination $relative
    if (-not (Test-Path -LiteralPath $destinationFile -PathType Leaf) -or
        (Get-FileHash -LiteralPath $sourceFile.FullName -Algorithm SHA256).Hash -ne
        (Get-FileHash -LiteralPath $destinationFile -Algorithm SHA256).Hash) {
      throw "Existing version directory '$Destination' differs from the uploaded package."
    }
  }
}

function Assert-SafeArchive {
  param([Parameter(Mandatory = $true)][string]$ArchivePath, [Parameter(Mandatory = $true)][string]$Destination)
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $archive = [System.IO.Compression.ZipFile]::OpenRead($ArchivePath)
  try {
    $root = [System.IO.Path]::GetFullPath($Destination).TrimEnd('\') + '\'
    $seen = @{}
    $totalBytes = [long]0
    foreach ($entry in $archive.Entries) {
      $name = [string]$entry.FullName
      if (-not $name -or [System.IO.Path]::IsPathRooted($name) -or $name -match '(^|[\\/])\.\.([\\/]|$)' -or $name -match ':') {
        throw 'Package contains an unsafe archive path.'
      }
      $unixType = ($entry.ExternalAttributes -shr 16) -band 0xF000
      if ($unixType -eq 0xA000) { throw 'Package contains a symbolic link.' }
      $normalized = $name.Replace('/', '\')
      $resolved = [System.IO.Path]::GetFullPath((Join-Path $Destination $normalized))
      if (-not $resolved.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw 'Package entry escapes the staging directory.'
      }
      if (-not ($name.EndsWith('/') -or $name.EndsWith('\'))) {
        if ($seen.ContainsKey($normalized)) { throw 'Package contains duplicate file paths.' }
        $seen[$normalized] = $true
        $totalBytes += [long]$entry.Length
        if ($totalBytes -gt 2147483648) { throw 'Package expands to more than 2 GiB.' }
      }
    }
  } finally {
    $archive.Dispose()
  }
}

function Wait-ForUpgradeHealth {
  $deadline = (Get-Date).AddMinutes(5)
  do {
    $healthState = Get-Content -LiteralPath $StatePath -Raw | ConvertFrom-Json
    if ([long]$healthState.id -ne $script:RequestId -or $healthState.version -cne $ExpectedVersion) {
      throw 'Logger upgrade health state changed unexpectedly.'
    }
    if ($healthState.status -eq 'completed') {
      Write-UpgradeState -Status 'agent-confirmed'
      return
    }
    if ($healthState.status -eq 'failed') { throw "New logger version reported failure: $($healthState.error)" }
    Start-Sleep -Seconds 1
  } while ((Get-Date) -lt $deadline)
  throw 'The new logger version did not report healthy to the console within 5 minutes.'
}

try {
  $localState = Get-Content -LiteralPath $StatePath -Raw | ConvertFrom-Json
  $script:RequestId = [long]$localState.id
  if ($script:RequestId -le 0 -or $localState.status -ne 'installing' -or $localState.version -cne $ExpectedVersion) {
    throw 'Local upgrade state does not match the requested installation.'
  }
  $signature = Get-AuthenticodeSignature -LiteralPath $PSCommandPath
  if ($signature.Status -ne 'Valid') { throw 'The installed upgrade agent must have a valid trusted Authenticode signature.' }
  $script:ExecutingSigner = $signature.SignerCertificate.Thumbprint
  if ($ExpectedVersion -notmatch '^\d+\.\d+\.\d+(?:\.\d+)?$' -or $ExpectedSha256 -notmatch '^[0-9a-fA-F]{64}$') {
    throw 'Invalid version or package hash.'
  }
  if ($InstanceName -notmatch '^[a-z0-9][a-z0-9-]{0,39}$' -or $ParentPid -le 0 -or
      ($TaskName -and $TaskName -notmatch '^SIPRec-LoggerUpgrade-[a-f0-9]{32}$') -or
      ($Schedule -and $TaskName) -or
      @($PSCommandPath, $PackagePath, $StatePath | Where-Object { $_ -match '["\r\n]' -or -not [IO.Path]::IsPathRooted($_) }).Count) {
    throw 'Invalid installer invocation.'
  }
  if (-not (Test-Path -LiteralPath $PackagePath -PathType Leaf)) { throw 'Downloaded upgrade package was not found.' }
  if ((Get-FileHash -LiteralPath $PackagePath -Algorithm SHA256).Hash -ine $ExpectedSha256) { throw 'Downloaded package SHA-256 does not match the console.' }

  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($identity)
  if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Upgrade agent must run as an administrator.' }

  $serviceInfo = Get-ServicePath
  $script:OldServicePath = $serviceInfo.PathName
  $oldDirectory = Split-Path -Parent $serviceInfo.Executable
  $oldNode = Join-Path $oldDirectory 'siprec-node.exe'
  if (-not (Test-Path -LiteralPath $oldNode -PathType Leaf)) { throw 'The installed logger executable was not found.' }
  $parentDirectory = Split-Path -Parent $oldDirectory
  $installRoot = if ((Split-Path -Leaf $parentDirectory) -ieq 'versions') { Split-Path -Parent $parentDirectory } else { $oldDirectory }

  if ($Schedule) {
    Start-UpgradeTask
    return
  }

  $script:Lock = New-Object -TypeName System.Threading.Mutex -ArgumentList @($false, 'Global\SIPRecLoggerUpgrade')
  try { $script:LockTaken = $script:Lock.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $script:LockTaken = $true }
  if (-not $script:LockTaken) { throw 'Another logger upgrade is already running on this host.' }

  if ($TaskName) { 'ready' | Set-Content -LiteralPath "$StatePath.$TaskName.ready" -Encoding ASCII }
  $deadline = (Get-Date).AddSeconds(90)
  while ((Get-Process -Id $ParentPid -ErrorAction SilentlyContinue) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
  if (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue) { throw 'Logger process did not exit after the upgrade agent was started.' }
  $localState = Get-Content -LiteralPath $StatePath -Raw | ConvertFrom-Json
  if ([long]$localState.id -ne $script:RequestId -or $localState.status -ne 'installing' -or
      $localState.version -cne $ExpectedVersion) {
    throw 'Logger upgrade was cancelled before installation.'
  }

  $script:StagingDirectory = Join-Path $installRoot ('.upgrade-' + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $script:StagingDirectory | Out-Null
  Assert-SafeArchive -ArchivePath $PackagePath -Destination $script:StagingDirectory
  Expand-Archive -LiteralPath $PackagePath -DestinationPath $script:StagingDirectory
  Assert-TrustedPackage -Directory $script:StagingDirectory

  $targetDirectory = Join-Path (Join-Path $installRoot 'versions') $ExpectedVersion
  $newServiceExe = Join-Path $targetDirectory 'siprec-service.exe'
  $newServicePath = '"{0}" {1} "{2}"' -f $newServiceExe, $InstanceName, $serviceInfo.DataDirectory
  if (Test-Path -LiteralPath $targetDirectory) {
    Assert-TrustedPackage -Directory $targetDirectory
    Assert-SameDirectoryFiles -Source $script:StagingDirectory -Destination $targetDirectory
    Remove-Item -LiteralPath $script:StagingDirectory -Recurse -Force
    $script:StagingDirectory = $null
  } else {
    New-Item -ItemType Directory -Path (Split-Path -Parent $targetDirectory) -Force | Out-Null
    Move-Item -LiteralPath $script:StagingDirectory -Destination $targetDirectory
    $script:StagingDirectory = $null
  }

  $script:ServiceStopped = $true
  Stop-Service -Name $script:ServiceName -Force
  Wait-ForState -State 'Stopped'
  $script:ServicePathChanged = $true
  Set-ServicePath -PathName $newServicePath
  Start-Service -Name $script:ServiceName
  Wait-ForState -State 'Running'
  $script:ServiceStopped = $false

  $newNode = Join-Path $targetDirectory 'siprec-node.exe'
  $deadline = (Get-Date).AddSeconds(90)
  $healthy = $false
  do {
    $processes = Get-CimInstance -ClassName Win32_Process -Filter "Name = 'siprec-node.exe'" -ErrorAction SilentlyContinue
    if ($processes | Where-Object { $_.ExecutablePath -ieq $newNode }) { $healthy = $true; break }
    Start-Sleep -Seconds 1
  } while ((Get-Date) -lt $deadline)
  if (-not $healthy) { throw 'The upgraded logger process did not start from the new version directory.' }

  Wait-ForUpgradeHealth
} catch {
  $message = $_.Exception.Message
  if ($script:ServicePathChanged -and $script:OldServicePath) {
    try {
      $service = Get-Service -Name $script:ServiceName -ErrorAction Stop
      if ($service.Status.ToString() -ne 'Stopped') { Stop-Service -Name $script:ServiceName -Force; Wait-ForState -State 'Stopped' }
      Set-ServicePath -PathName $script:OldServicePath
      Start-Service -Name $script:ServiceName
      Wait-ForState -State 'Running'
    } catch { $message += " Rollback to the previous service version failed: $($_.Exception.Message)" }
  } elseif ($script:ServiceStopped) {
    try { Start-Service -Name $script:ServiceName; Wait-ForState -State 'Running' }
    catch { $message += " Previous service could not be restarted: $($_.Exception.Message)" }
  }
  try { Write-UpgradeState -Status 'failed' -ErrorMessage $message }
  catch { [Console]::Error.WriteLine("Could not save upgrade failure state: $($_.Exception.Message)") }
  exit 1
} finally {
  if ($script:StagingDirectory -and (Test-Path -LiteralPath $script:StagingDirectory)) {
    Remove-Item -LiteralPath $script:StagingDirectory -Recurse -Force -ErrorAction SilentlyContinue
  }
  if ($script:LockTaken -and $script:Lock) { $script:Lock.ReleaseMutex() }
  if ($script:Lock) { $script:Lock.Dispose() }
  if ($TaskName -and $TaskName -match '^SIPRec-LoggerUpgrade-[a-f0-9]{32}$') {
    $readyPath = "$StatePath.$TaskName.ready"
    if (Test-Path -LiteralPath $readyPath) { Remove-Item -LiteralPath $readyPath -Force }
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  }
}
