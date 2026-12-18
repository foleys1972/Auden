$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$script:ServiceName = 'SIPRec-path-test-does-not-exist'
$script:storedPath = 'old'
$script:resultCode = 0
$script:applyChange = $true

function Get-CimInstance {
  param($ClassName)
  [pscustomobject]@{ Name = $script:ServiceName; PathName = $script:storedPath }
}
function Invoke-CimMethod {
  param($InputObject, $MethodName, $Arguments)
  if ($script:resultCode -eq 0 -and $script:applyChange) { $script:storedPath = $Arguments.PathName }
  [pscustomobject]@{ ReturnValue = $script:resultCode }
}

$cases = @(
  @{ File = 'scripts\upgrade-logger-agent.ps1'; Function = 'Set-ServicePath' },
  @{ File = 'scripts\upgrade-logger.ps1'; Function = 'Set-ServiceBinaryPath' }
)
foreach ($case in $cases) {
  $tokens = $null
  $errors = $null
  $ast = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $root $case.File), [ref]$tokens, [ref]$errors)
  if ($errors.Count) { throw "Could not parse $($case.File)." }
  $definition = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $case.Function }, $true)
  if (-not $definition) { throw "Missing $($case.Function)." }
  . ([scriptblock]::Create($definition.Extent.Text))
  $expected = '"C:\Program Files\SIPRec\siprec-service.exe" example "C:\ProgramData\SIPRec"'
  $script:storedPath = 'old'
  if ($case.Function -eq 'Set-ServicePath') { Set-ServicePath -PathName $expected }
  else { Set-ServiceBinaryPath -Name $script:ServiceName -Path $expected }
  if ($script:storedPath -cne $expected) { throw "$($case.Function) did not preserve the quoted path." }
  $script:applyChange = $false
  $threw = $false
  try {
    if ($case.Function -eq 'Set-ServicePath') { Set-ServicePath -PathName 'different' }
    else { Set-ServiceBinaryPath -Name $script:ServiceName -Path 'different' }
  } catch { $threw = $true }
  if (-not $threw) { throw "$($case.Function) accepted a path that was not applied." }
  $script:applyChange = $true
  $script:resultCode = 5
  $threw = $false
  try {
    if ($case.Function -eq 'Set-ServicePath') { Set-ServicePath -PathName $expected }
    else { Set-ServiceBinaryPath -Name $script:ServiceName -Path $expected }
  } catch { $threw = $true }
  if (-not $threw) { throw "$($case.Function) accepted a failed service change." }
  $script:resultCode = 0
}
Write-Host 'PASS service path changes preserve quoting and reject mismatches'
