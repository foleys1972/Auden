# Run in elevated PowerShell once: allows inbound UDP 40000-40099 for Docker Desktop / rtpengine on Windows.
# Adjust ports if docker-compose maps a different RTP range.
$ports = "40000-40099"
$ruleName = "SIPRec rtpengine RTP UDP $ports"
if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Write-Error "Run PowerShell as Administrator."
  exit 1
}
$existing = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
if ($existing) {
  Write-Host "Rule already exists: $ruleName"
  exit 0
}
New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Action Allow -Protocol UDP -LocalPort $ports -Profile Private,Domain
Write-Host "Created inbound UDP allow rule for ports $ports (Private/Domain profile)."
