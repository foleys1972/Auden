<#
  Trusts the SIPRec home code-signing certificate on this machine, so Windows shows
  "SIPRec Home Code Signing" as the publisher of siprec-node.exe and siprec-service.exe.
  Run as administrator on every machine that runs SIPRec Node, including the build PC.

    powershell -ExecutionPolicy Bypass -File trust-signing-cert.ps1 [-CertFile <path to .cer>]
    powershell -ExecutionPolicy Bypass -File trust-signing-cert.ps1 -Remove
#>
param(
  [string]$CertFile,
  [switch]$Remove
)
$ErrorActionPreference = 'Stop'
$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { throw 'Run this script as administrator.' }
if (-not $CertFile) {
  $CertFile = @((Join-Path $PSScriptRoot 'SIPRec-Home-CodeSigning.cer'), (Join-Path $PSScriptRoot '..\dist\SIPRec-Home-CodeSigning.cer')) |
    Where-Object { Test-Path $_ } | Select-Object -First 1
  if (-not $CertFile) { throw 'SIPRec-Home-CodeSigning.cer not found. Pass -CertFile <path>.' }
}
$cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2 (Resolve-Path $CertFile).Path
foreach ($store in 'Root', 'TrustedPublisher') {
  $path = "Cert:\LocalMachine\$store\$($cert.Thumbprint)"
  if ($Remove) {
    if (Test-Path $path) { Remove-Item $path; Write-Host "Removed from $store." }
  } elseif (Test-Path $path) {
    Write-Host "Already trusted in $store."
  } else {
    Import-Certificate -FilePath $CertFile -CertStoreLocation "Cert:\LocalMachine\$store" | Out-Null
    Write-Host "Added to $store."
  }
}
Write-Host "$($cert.Subject)  $($cert.Thumbprint)"
