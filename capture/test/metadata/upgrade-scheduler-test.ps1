$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile(
  (Join-Path $root 'scripts\upgrade-logger-agent.ps1'), [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw 'Could not parse the upgrade agent.' }
foreach ($name in @('Start-UpgradeTask', 'Write-UpgradeState', 'Wait-ForUpgradeHealth')) {
  $definition = $ast.Find({
    param($node)
    $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name
  }, $true)
  if (-not $definition) { throw "Missing $name." }
  . ([scriptblock]::Create($definition.Extent.Text))
}

$script:RequestId = 42
$InstanceName = 'test-logger'
$PackagePath = 'C:\ProgramData\SIPRec test\spool\42.zip'
$ExpectedVersion = '1.0.6'
$ExpectedSha256 = 'a' * 64
$ParentPid = 1234
$StatePath = Join-Path $env:TEMP ('siprec-scheduler-test-' + [guid]::NewGuid().ToString('N') + '.json')
$script:mode = 'ready'
$script:registered = $false
$script:stopped = $false
$script:removed = $false
$script:actionArgs = ''
$script:now = [datetime]::UtcNow

function New-ScheduledTaskAction {
  param($Execute, $Argument)
  $script:actionArgs = $Argument
  @{ Execute = $Execute; Argument = $Argument }
}
function New-ScheduledTaskPrincipal { param($UserId, $LogonType, $RunLevel) @{ UserId = $UserId } }
function New-ScheduledTaskSettingsSet { param($MultipleInstances, $ExecutionTimeLimit) @{} }
function Register-ScheduledTask {
  param($TaskName, $Action, $Principal, $Settings)
  $script:registered = $true
  $script:taskName = $TaskName
}
function Start-ScheduledTask {
  param($TaskName)
  if ($script:mode -eq 'ready') {
    'ready' | Set-Content -LiteralPath "$StatePath.$TaskName.ready"
  } elseif ($script:mode -eq 'failed') {
    '{"id":42,"status":"failed","version":"1.0.6","error":"test failure"}' | Set-Content -LiteralPath $StatePath
  }
}
function Get-ScheduledTask { [pscustomobject]@{ TaskName = $script:taskName; State = 'Running' } }
function Stop-ScheduledTask { param($TaskName) $script:stopped = $true }
function Unregister-ScheduledTask { param($TaskName, $Confirm) $script:removed = $true }
function Start-Sleep { param($Milliseconds, $Seconds) }
function Get-Date {
  $now = $script:now
  $script:now = $script:now.AddSeconds(121)
  $now
}

try {
  '{"id":42,"status":"installing","version":"1.0.6"}' | Set-Content -LiteralPath $StatePath
  Start-UpgradeTask
  if (-not $script:registered -or $script:stopped -or $script:removed) { throw 'Ready task was not kept running.' }
  if (-not $script:actionArgs.Contains('"' + $PackagePath + '"') -or
      -not $script:actionArgs.Contains('"' + $StatePath + '"')) {
    throw 'Task arguments did not quote the file paths.'
  }
  Remove-Item -LiteralPath "$StatePath.$script:taskName.ready" -Force
  foreach ($mode in @('failed', 'timeout')) {
    $script:mode = $mode
    $script:stopped = $false
    $script:removed = $false
    '{"id":42,"status":"installing","version":"1.0.6"}' | Set-Content -LiteralPath $StatePath
    $threw = $false
    try { Start-UpgradeTask } catch { $threw = $true }
    if (-not $threw -or -not $script:stopped -or -not $script:removed) {
      throw "The $mode startup did not fail and cancel its scheduled task."
    }
  }
  '{"id":42,"status":"completed","version":"1.0.6"}' | Set-Content -LiteralPath $StatePath
  Wait-ForUpgradeHealth
  $state = Get-Content -LiteralPath $StatePath -Raw | ConvertFrom-Json
  if ($state.status -ne 'agent-confirmed' -or $state.id -ne 42) {
    throw 'The installer did not acknowledge health before the logger can remove the state.'
  }
  '{"id":42,"status":"failed","version":"1.0.6","error":"test failure"}' | Set-Content -LiteralPath $StatePath
  $threw = $false
  try { Wait-ForUpgradeHealth } catch { $threw = $true }
  if (-not $threw) { throw 'The installer accepted a failed logger health state.' }
  Write-Host 'PASS upgrade scheduler waits for readiness and cancels failed or timed-out tasks'
  Write-Host 'PASS installer confirms logger health before completion can be reported'
} finally {
  if (Test-Path -LiteralPath $StatePath) { Remove-Item -LiteralPath $StatePath -Force }
}
