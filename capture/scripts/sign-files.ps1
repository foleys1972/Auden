<#
  Signs files with a code-signing certificate from Cert:\CurrentUser\My.
  Used by build-node-app.js. Picks -Thumbprint if given, otherwise the newest valid
  "CN=SIPRec Home Code Signing" certificate. Tries a timestamp server first and signs
  without a timestamp when it is unreachable.
  Output lines: NOCERT | SIGNED <status> <file> | NOTIMESTAMP <file> | BY <subject> <thumbprint>
#>
param(
  [Parameter(Mandatory)][string[]]$Files,
  [string]$Thumbprint,
  [string]$Subject = 'CN=SIPRec Home Code Signing',
  [string]$TimestampServer = 'http://timestamp.digicert.com'
)
$ErrorActionPreference = 'Stop'
$Files = @($Files | ForEach-Object { $_ -split "," } | Where-Object { $_ })
$all = @(Get-ChildItem Cert:\CurrentUser\My -CodeSigningCert | Where-Object { $_.HasPrivateKey -and $_.NotAfter -gt (Get-Date) })
if ($Thumbprint) { $cert = $all | Where-Object { $_.Thumbprint -eq $Thumbprint } | Select-Object -First 1 }
else { $cert = $all | Where-Object { $_.Subject -eq $Subject } | Sort-Object NotAfter -Descending | Select-Object -First 1 }
if (-not $cert) { Write-Output 'NOCERT'; exit 0 }
foreach ($f in $Files) {
  $r = $null
  try { $r = Set-AuthenticodeSignature -FilePath $f -Certificate $cert -HashAlgorithm SHA256 -TimestampServer $TimestampServer } catch { $r = $null }
  if (-not $r -or -not $r.SignerCertificate) {
    $r = Set-AuthenticodeSignature -FilePath $f -Certificate $cert -HashAlgorithm SHA256
    Write-Output "NOTIMESTAMP $f"
  }
  if (-not $r.SignerCertificate) { throw "Signing failed for ${f}: $($r.StatusMessage)" }
  Write-Output "SIGNED $($r.Status) $f"
}
Write-Output "BY $($cert.Subject) $($cert.Thumbprint)"
