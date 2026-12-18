<#
  Creates a self-signed code-signing certificate for home and lab builds of SIPRec Node.
  No administrator rights needed. The private key stays in your user certificate store
  (Cert:\CurrentUser\My) and is not exportable. The public part is saved as a .cer file,
  which you copy to each machine and trust with trust-signing-cert.ps1.

    powershell -ExecutionPolicy Bypass -File scripts\new-signing-cert.ps1
#>
param(
  [string]$Subject = 'CN=SIPRec Home Code Signing',
  [int]$Years = 5,
  [string]$OutFile = (Join-Path $PSScriptRoot '..\dist\SIPRec-Home-CodeSigning.cer')
)
$ErrorActionPreference = 'Stop'
$existing = Get-ChildItem Cert:\CurrentUser\My -CodeSigningCert | Where-Object { $_.Subject -eq $Subject -and $_.NotAfter -gt (Get-Date) }
if ($existing) {
  $cert = $existing | Sort-Object NotAfter -Descending | Select-Object -First 1
  Write-Host "Using the existing certificate $($cert.Thumbprint), valid until $($cert.NotAfter.ToString('yyyy-MM-dd'))."
} else {
  $cert = New-SelfSignedCertificate -Type CodeSigningCert -Subject $Subject -CertStoreLocation Cert:\CurrentUser\My `
    -KeyAlgorithm RSA -KeyLength 3072 -HashAlgorithm SHA256 -KeyExportPolicy NonExportable -NotAfter (Get-Date).AddYears($Years)
  Write-Host "Created certificate $($cert.Thumbprint), valid until $($cert.NotAfter.ToString('yyyy-MM-dd'))."
}
$dir = Split-Path $OutFile -Parent
if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir | Out-Null }
Export-Certificate -Cert $cert -FilePath $OutFile -Type CERT | Out-Null
Write-Host "Public certificate saved to $((Resolve-Path $OutFile).Path)"
Write-Host 'Next: run trust-signing-cert.ps1 as administrator on each machine that will run SIPRec Node.'
