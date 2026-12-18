[CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = 'High')]
param(
  [Parameter(Mandatory = $true)]
  [string]$ConsoleUrl,

  [Parameter(Mandatory = $true)]
  [ValidateNotNullOrEmpty()]
  [string]$RecorderName,

  [Parameter(Mandatory = $true)]
  [ValidateScript({ Test-Path -LiteralPath $_ -PathType Leaf })]
  [string]$PackagePath,

  [ValidateRange(1, 1440)]
  [int]$WaitTimeoutMinutes = 480,

  [ValidateRange(1, 60)]
  [int]$PollSeconds = 5
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$script:ApiRoot = $ConsoleUrl.TrimEnd('/')
$script:WebSession = New-Object Microsoft.PowerShell.Commands.WebRequestSession
$script:Authenticated = $false
$script:LastRefresh = [datetime]::MinValue
$script:RecorderId = $null
$script:RecorderName = $RecorderName

function Invoke-ConsoleApi {
  param(
    [Parameter(Mandatory = $true)][string]$Method,
    [Parameter(Mandatory = $true)][string]$Path,
    [object]$Body
  )

  if ($script:Authenticated -and ((Get-Date) - $script:LastRefresh).TotalMinutes -ge 15) {
    Invoke-RestMethod -Uri "$script:ApiRoot/api/auth/refresh" -Method POST `
      -WebSession $script:WebSession -MaximumRedirection 0 -ErrorAction Stop | Out-Null
    $script:LastRefresh = Get-Date
  }

  $request = @{
    Uri = "$script:ApiRoot$Path"
    Method = $Method
    WebSession = $script:WebSession
    MaximumRedirection = 0
    ErrorAction = 'Stop'
  }
  if ($null -ne $Body) {
    $request.ContentType = 'application/json'
    $request.Body = ConvertTo-Json -InputObject $Body -Depth 10
  }
  Invoke-RestMethod @request
}

function Get-Recorder {
  $response = Invoke-ConsoleApi -Method GET -Path '/api/recorders'
  $matches = @($response.recorders | Where-Object { [string]$_.name -ieq $script:RecorderName })
  if ($matches.Count -ne 1) {
    throw "Expected one logger named '$script:RecorderName'; found $($matches.Count)."
  }
  $script:RecorderId = [int]$matches[0].id
  $matches[0]
}

function Wait-Recorder {
  param(
    [Parameter(Mandatory = $true)][scriptblock]$Condition,
    [Parameter(Mandatory = $true)][string]$Description,
    [Parameter(Mandatory = $true)][datetime]$Deadline
  )

  do {
    $recorder = Get-Recorder
    if (& $Condition $recorder) { return $recorder }
    if (-not $recorder.online) {
      throw "Logger '$($recorder.name)' went offline while $Description. No further upgrade action was taken."
    }
    Write-Host ("Waiting for {0}: mode={1}, calls={2}, spool={3}" -f
      $Description, $recorder.mode, $recorder.status.activeCalls, $recorder.status.spoolSessions)
    Start-Sleep -Seconds $PollSeconds
  } while ((Get-Date) -lt $Deadline)

  throw "Timed out while $Description. The logger was left in its current mode; no package switch was attempted."
}

function Set-ServiceBinaryPath {
  param(
    [Parameter(Mandatory = $true)][string]$Name,
    [Parameter(Mandatory = $true)][string]$Path
  )

  $service = Get-CimInstance -ClassName Win32_Service | Where-Object { $_.Name -ieq $Name } | Select-Object -First 1
  if (-not $service) { throw "Windows service '$Name' was not found." }
  $result = Invoke-CimMethod -InputObject $service -MethodName Change -Arguments @{ PathName = $Path }
  if ($result.ReturnValue -ne 0) { throw "Could not set the service binary path (error $($result.ReturnValue))." }
  $updated = Get-CimInstance -ClassName Win32_Service | Where-Object { $_.Name -ieq $Name } | Select-Object -First 1
  if (-not $updated -or $updated.PathName -cne $Path) { throw "Windows did not preserve the service path for '$Name'." }
}

function Wait-ServiceState {
  param(
    [Parameter(Mandatory = $true)][string]$Name,
    [Parameter(Mandatory = $true)][string]$State,
    [int]$TimeoutSeconds = 60
  )

  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  do {
    if ((Get-Service -Name $Name).Status.ToString() -eq $State) { return }
    Start-Sleep -Seconds 1
  } while ((Get-Date) -lt $deadline)
  throw "Windows service '$Name' did not reach state '$State' within $TimeoutSeconds seconds."
}

function Get-AppVersion {
  param([Parameter(Mandatory = $true)][string]$Executable)

  $output = (& $Executable --version 2>&1 | Out-String).Trim()
  if ($LASTEXITCODE -ne 0 -or $output -notmatch '^\d+\.\d+\.\d+(?:\.\d+)?$') {
    throw "Could not read a valid app version from '$Executable'. Output: $output"
  }
  [version]$output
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

function Assert-TrustedPackage {
  param([Parameter(Mandatory = $true)][string]$Directory)

  $packageSigner = $null
  foreach ($file in @('siprec-node.exe', 'siprec-service.exe', 'upgrade-logger.ps1', 'upgrade-logger-agent.ps1', 'release-manifest.psd1')) {
    $path = Join-Path $Directory $file
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
      throw "The package is missing $file."
    }
    $signature = Get-AuthenticodeSignature -LiteralPath $path
    if ($signature.Status -ne 'Valid') {
      throw "$file must have a valid, trusted Authenticode signature (status: $($signature.Status))."
    }
    if ($null -eq $packageSigner) { $packageSigner = $signature.SignerCertificate.Thumbprint }
    if ($signature.SignerCertificate.Thumbprint -ne $packageSigner) {
      throw 'The packaged script and executables must be signed by the same trusted certificate.'
    }
    if ($file -eq 'upgrade-logger.ps1' -and $signature.SignerCertificate.Thumbprint -ne $script:ExecutingSigner) {
      throw 'Run the upgrade script from the same signed package as the executables being installed.'
    }
  }
  $manifest = Join-Path $Directory 'version.txt'
  if (-not (Test-Path -LiteralPath $manifest -PathType Leaf)) { throw 'The package is missing version.txt.' }
  $exeVersion = Get-AppVersion -Executable (Join-Path $Directory 'siprec-node.exe')
  if ((Get-Content -LiteralPath $manifest -Raw).Trim() -ne $exeVersion.ToString()) {
    throw 'The package version manifest does not match siprec-node.exe.'
  }
  $release = Import-PowerShellDataFile -LiteralPath (Join-Path $Directory 'release-manifest.psd1')
  if ($release.version -ne $exeVersion.ToString() -or $release.files -isnot [hashtable]) {
    throw 'The signed release manifest has an invalid version or file list.'
  }
  $releasePath = Join-Path $Directory 'release-manifest.psd1'
  $actualFiles = @(Get-ChildItem -LiteralPath $Directory -File -Recurse | Where-Object { $_.FullName -ine $releasePath })
  if ($actualFiles.Count -ne $release.files.Count) { throw 'Package file list differs from the signed release manifest.' }
  foreach ($relative in $release.files.Keys) {
    if ([System.IO.Path]::IsPathRooted($relative) -or $relative -match '(^|[\\/])\.\.([\\/]|$)') {
      throw 'Signed release manifest contains an unsafe file path.'
    }
    $file = Join-Path $Directory $relative
    if (-not (Test-Path -LiteralPath $file -PathType Leaf) -or
        (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ine $release.files[$relative]) {
      throw "Package file '$relative' does not match the signed release manifest."
    }
  }
}

function New-ServicePath {
  param(
    [Parameter(Mandatory = $true)][string]$Executable,
    [Parameter(Mandatory = $true)][string]$Instance,
    [Parameter(Mandatory = $true)][string]$DataDirectory
  )
  '"{0}" {1} "{2}"' -f $Executable, $Instance, $DataDirectory
}

function Invoke-ModeChange {
  param(
    [Parameter(Mandatory = $true)][string]$Mode,
    [Parameter(Mandatory = $true)][string]$Reason,
    [bool]$MoveCalls = $false
  )
  Invoke-ConsoleApi -Method POST -Path "/api/recorders/$script:RecorderId/mode" -Body @{
    mode = $Mode
    reason = $Reason
    confirm = $true
    moveCalls = $MoveCalls
  } | Out-Null
}

$consoleUri = $null
if (-not [System.Uri]::TryCreate($ConsoleUrl, [System.UriKind]::Absolute, [ref]$consoleUri) -or
    $consoleUri.Scheme -ne 'https' -or $consoleUri.Query -or $consoleUri.Fragment -or $consoleUri.UserInfo) {
  throw 'ConsoleUrl must be an HTTPS URL without a query string or fragment.'
}
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Run this script from an elevated PowerShell session on the logger host.'
}
$scriptSignature = Get-AuthenticodeSignature -LiteralPath $PSCommandPath
if ($scriptSignature.Status -ne 'Valid') {
  throw 'This upgrade script must have a valid, trusted Authenticode signature. Use the script from a signed release package.'
}
$script:ExecutingSigner = $scriptSignature.SignerCertificate.Thumbprint

$packagePath = (Resolve-Path -LiteralPath $PackagePath).Path
$credential = Get-Credential -Message 'Sign in to the SIPRec console with an account allowed to manage recorders'
$mfaCode = Read-Host 'Authenticator code (leave blank if MFA is not enabled)'
$password = (New-Object System.Net.NetworkCredential('', $credential.Password)).Password
try {
  Invoke-ConsoleApi -Method POST -Path '/api/auth/login' -Body @{
    username = $credential.UserName
    password = $password
    code = $mfaCode
  } | Out-Null
} finally {
  $password = $null
}
$script:Authenticated = $true
$script:LastRefresh = Get-Date

$recorder = Get-Recorder
if ($recorder.role -ne 'logger') { throw "Recorder '$($recorder.name)' is not a logger." }
if (-not $recorder.online) { throw "Logger '$($recorder.name)' is offline." }
if ($recorder.mode -ne 'active') { throw "Logger '$($recorder.name)' must be active before this upgrade starts." }
if (-not $recorder.status.startedAt) { throw "Logger '$($recorder.name)' has not reported a running app instance." }
$serviceName = "SIPRec-$($recorder.name)"
$service = Get-CimInstance -ClassName Win32_Service |
  Where-Object { $_.Name -ieq $serviceName } |
  Select-Object -First 1
if (-not $service) {
  throw "Windows service '$serviceName' was not found on this host. Run the script on the logger's server."
}
if ($service.State -ne 'Running') {
  throw "Windows service '$serviceName' is not running."
}

$pathMatch = [regex]::Match($service.PathName, '^\s*"(?<exe>[^"]*siprec-service\.exe)"\s+(?<instance>[^\s"]+)\s+"(?<data>[^"]+)"', [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
if (-not $pathMatch.Success) {
  throw "Could not safely parse the installed service command line: $($service.PathName)"
}
$instance = $pathMatch.Groups['instance'].Value
$dataDirectory = $pathMatch.Groups['data'].Value
$oldServiceExe = $pathMatch.Groups['exe'].Value
$oldDirectory = Split-Path -Parent $oldServiceExe
$oldNodeExe = Join-Path $oldDirectory 'siprec-node.exe'
if (-not (Test-Path -LiteralPath $oldNodeExe -PathType Leaf)) {
  throw "The current app executable was not found at '$oldNodeExe'."
}
if ($recorder.name -ne $instance) {
  throw "Local service instance '$instance' does not match console logger '$($recorder.name)'. Refusing to upgrade the wrong node."
}
$oldStartedAt = [string]$recorder.status.startedAt

$parentDirectory = Split-Path -Parent $oldDirectory
if ((Split-Path -Leaf $parentDirectory) -ieq 'versions') {
  $installRoot = Split-Path -Parent $parentDirectory
} else {
  $installRoot = $oldDirectory
}

$stagingDirectory = Join-Path $installRoot ('.upgrade-' + [guid]::NewGuid().ToString('N'))
$mutex = New-Object -TypeName System.Threading.Mutex -ArgumentList @($false, 'Global\SIPRecLoggerUpgrade')
$lockTaken = $false
try {
  $lockTaken = $mutex.WaitOne(0)
} catch [System.Threading.AbandonedMutexException] {
  $lockTaken = $true
}
if (-not $lockTaken) {
  $mutex.Dispose()
  throw 'Another logger upgrade is already running on this host.'
}
$servicePathChanged = $false
$drainComplete = $false
$newVersionHealthy = $false
$versionDirectoryCreated = $false
$newVersionDirectory = $null
$oldServicePath = $service.PathName

try {
  New-Item -ItemType Directory -Path $stagingDirectory | Out-Null
  Assert-SafeArchive -ArchivePath $packagePath -Destination $stagingDirectory
  Expand-Archive -LiteralPath $packagePath -DestinationPath $stagingDirectory
  Assert-TrustedPackage -Directory $stagingDirectory
  $targetVersion = Get-AppVersion -Executable (Join-Path $stagingDirectory 'siprec-node.exe')
  $currentVersion = Get-AppVersion -Executable $oldNodeExe
  if ($targetVersion -le $currentVersion) {
    throw "Package version $targetVersion is not newer than the installed version $currentVersion."
  }

  $newVersionDirectory = Join-Path (Join-Path $installRoot 'versions') $targetVersion.ToString()
  $serviceExe = Join-Path $newVersionDirectory 'siprec-service.exe'
  $newServicePath = New-ServicePath -Executable $serviceExe -Instance $instance -DataDirectory $dataDirectory
  $reuseVersionDirectory = $false
  if (Test-Path -LiteralPath $newVersionDirectory) {
    Assert-TrustedPackage -Directory $newVersionDirectory
    if ((Get-AppVersion -Executable (Join-Path $newVersionDirectory 'siprec-node.exe')) -ne $targetVersion) {
      throw "Existing version directory '$newVersionDirectory' does not contain version $targetVersion."
    }
    foreach ($file in @('siprec-node.exe', 'siprec-service.exe', 'upgrade-logger.ps1', 'upgrade-logger-agent.ps1', 'version.txt', 'release-manifest.psd1')) {
      $stagedHash = (Get-FileHash -LiteralPath (Join-Path $stagingDirectory $file) -Algorithm SHA256).Hash
      $existingHash = (Get-FileHash -LiteralPath (Join-Path $newVersionDirectory $file) -Algorithm SHA256).Hash
      if ($stagedHash -ne $existingHash) {
        throw "Existing version directory '$newVersionDirectory' differs from the supplied package."
      }
    }
    $reuseVersionDirectory = $true
  }

  $impact = Invoke-ConsoleApi -Method GET -Path "/api/recorders/$script:RecorderId/impact?mode=draining&moveCalls=true"
  if ($impact.blocking) {
    throw "The console reports this logger cannot be drained safely: $($impact.warnings -join ' ')"
  }
  $topology = Invoke-ConsoleApi -Method GET -Path '/api/topology'
  $targetGroups = @($topology.groups | Where-Object {
    @($_.loggers | Where-Object { [int]$_.id -eq $script:RecorderId }).Count -gt 0
  })
  if ($targetGroups.Count -ne 1) {
    throw 'The logger is not in an eligible recording group with a reported call limit.'
  }
  $targetNode = @($targetGroups[0].loggers | Where-Object { [int]$_.id -eq $script:RecorderId })
  if ([int]$targetNode[0].callLimit -le 0) {
    throw 'The logger does not have a positive call limit.'
  }
  $unrouted = @($targetGroups[0].sources | Where-Object { $_.noRouter })
  if ($unrouted.Count) {
    throw "At least one source in this logger's group has no router in service: $($unrouted.name -join ', ')."
  }
  if ($null -eq $impact.capacityAfter -or [int]$impact.capacityAfter -lt [int]$targetNode[0].callLimit) {
    throw "The other loggers have $($impact.capacityAfter) free call slots, below this logger's capacity of $($targetNode[0].callLimit). Add headroom before upgrading to avoid rejecting new recordings."
  }
  foreach ($warning in @($impact.warnings)) { Write-Warning $warning }

  $targetDescription = "drain '$($recorder.name)', install version $targetVersion, and return it to service"
  if (-not $PSCmdlet.ShouldProcess($targetDescription, 'Rolling logger upgrade')) { return }
  $approval = Read-Host "Type UPGRADE to proceed with logger '$($recorder.name)'"
  if ($approval -cne 'UPGRADE') { throw 'Upgrade cancelled; no drain was requested.' }

  Write-Host "Draining $($recorder.name). Supported SIPREC and BT calls may move; Cisco BiB calls will continue here until they end."
  Invoke-ModeChange -Mode 'draining' -Reason "Security upgrade to $targetVersion" -MoveCalls $true
  $drainDeadline = (Get-Date).AddMinutes($WaitTimeoutMinutes)
  $drained = Wait-Recorder -Deadline $drainDeadline -Description 'waiting for zero calls, an empty spool, and maintenance mode' -Condition {
    param($node)
    $node.online -and $node.mode -eq 'maintenance' -and
      [int]$node.status.activeCalls -eq 0 -and [int]$node.status.spoolSessions -eq 0
  }
  $drainComplete = $true

  $versionDirectory = Split-Path -Parent $newVersionDirectory
  if (-not (Test-Path -LiteralPath $versionDirectory)) {
    New-Item -ItemType Directory -Path $versionDirectory | Out-Null
  }
  if (-not $reuseVersionDirectory) {
    $versionDirectoryCreated = $true
    Move-Item -LiteralPath $stagingDirectory -Destination $newVersionDirectory | Out-Null
  }

  Stop-Service -Name $serviceName -ErrorAction Stop
  Wait-ServiceState -Name $serviceName -State 'Stopped'
  $servicePathChanged = $true
  Set-ServiceBinaryPath -Name $serviceName -Path $newServicePath
  $configuredService = Get-CimInstance -ClassName Win32_Service |
    Where-Object { $_.Name -ieq $serviceName } |
    Select-Object -First 1
  if (-not $configuredService -or $configuredService.PathName -notlike "*$serviceExe*") {
    throw "Windows did not retain the expected service path '$serviceExe'."
  }
  Start-Service -Name $serviceName -ErrorAction Stop
  Wait-ServiceState -Name $serviceName -State 'Running'

  $healthDeadline = (Get-Date).AddMinutes(5)
  $healthy = Wait-Recorder -Deadline $healthDeadline -Description 'waiting for the new process to report online in maintenance' -Condition {
    param($node)
    $node.online -and $node.mode -eq 'maintenance' -and
      [string]$node.status.startedAt -ne $oldStartedAt -and
      [int]$node.status.activeCalls -eq 0 -and [int]$node.status.spoolSessions -eq 0
  }
  $newVersionHealthy = $true

  Invoke-ModeChange -Mode 'active' -Reason "Security upgrade to $targetVersion completed"
  $activeDeadline = (Get-Date).AddMinutes(2)
  $active = Wait-Recorder -Deadline $activeDeadline -Description "waiting for version $targetVersion to return to active service" -Condition {
    param($node)
    $node.online -and $node.mode -eq 'active' -and [string]$node.status.startedAt -ne $oldStartedAt
  }
  Write-Host "Upgrade complete: $($active.name) is online and active. Package version $targetVersion; process started at $($active.status.startedAt)."
} catch {
  $failure = $_
  if ($servicePathChanged -and -not $newVersionHealthy) {
    try {
      if ((Get-Service -Name $serviceName).Status.ToString() -ne 'Stopped') {
        Stop-Service -Name $serviceName -ErrorAction Stop
        Wait-ServiceState -Name $serviceName -State 'Stopped'
      }
      Set-ServiceBinaryPath -Name $serviceName -Path $oldServicePath
      Start-Service -Name $serviceName -ErrorAction Stop
      Wait-ServiceState -Name $serviceName -State 'Running'
      $rollbackDeadline = (Get-Date).AddMinutes(5)
      $restored = Wait-Recorder -Deadline $rollbackDeadline -Description 'restoring the previous logger version' -Condition {
        param($node)
        $node.online -and $node.mode -eq 'maintenance' -and [string]$node.status.startedAt -ne $oldStartedAt
      }
      Invoke-ModeChange -Mode 'active' -Reason "Upgrade to $targetVersion failed; restored previous version"
      Write-Warning "Upgrade failed. The previous package is running and '$($restored.name)' was returned to active service."
    } catch {
      Write-Error "Upgrade failed and automatic rollback could not finish: $($_.Exception.Message). Keep the logger in maintenance and restore service path '$oldServicePath' manually."
    }
  } elseif ($drainComplete -and -not $servicePathChanged) {
    try {
      if ((Get-Service -Name $serviceName).Status.ToString() -ne 'Running') {
        Start-Service -Name $serviceName -ErrorAction Stop
        Wait-ServiceState -Name $serviceName -State 'Running'
      }
      if ($versionDirectoryCreated -and $newVersionDirectory -and (Test-Path -LiteralPath $newVersionDirectory)) {
        Move-Item -LiteralPath $newVersionDirectory -Destination $stagingDirectory
        $versionDirectoryCreated = $false
      }
      $restoreDeadline = (Get-Date).AddMinutes(5)
      $restored = Wait-Recorder -Deadline $restoreDeadline -Description 'returning the unchanged logger to service' -Condition {
        param($node)
        $node.online -and $node.mode -eq 'maintenance' -and
          [int]$node.status.activeCalls -eq 0 -and [int]$node.status.spoolSessions -eq 0
      }
      Invoke-ModeChange -Mode 'active' -Reason "Upgrade to $targetVersion aborted before package switch"
      Write-Warning "Upgrade was aborted before switching packages. '$($restored.name)' was returned to service on its previous version."
    } catch {
      Write-Error "Upgrade was aborted after draining, but the logger could not be returned to service: $($_.Exception.Message). Check the node in Topology & maintenance."
    }
  } elseif ($newVersionHealthy) {
    Write-Warning "The new package is healthy but the final activation check failed. Check its current mode and health in the console before relying on or changing it."
  }
  throw $failure
} finally {
  try {
    if (Test-Path -LiteralPath $stagingDirectory) {
      Remove-Item -LiteralPath $stagingDirectory -Recurse -Force
    }
  } finally {
    try {
      if ($lockTaken) { $mutex.ReleaseMutex() }
    } finally {
      $mutex.Dispose()
    }
  }
}
