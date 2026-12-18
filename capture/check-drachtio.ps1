$ErrorActionPreference = 'Stop'
$maxAttempts = 15
$delayMs = 1000
for ($a = 1; $a -le $maxAttempts; $a++) {
    try {
        $c = New-Object System.Net.Sockets.TcpClient
        $iar = $c.BeginConnect('127.0.0.1', 9022, $null, $null)
        if (-not $iar.AsyncWaitHandle.WaitOne(5000)) {
            throw 'timeout'
        }
        $c.EndConnect($iar)
        $c.Close()
        exit 0
    }
    catch {
        if ($a -eq $maxAttempts) {
            Write-Host ''
            Write-Host 'Drachtio admin port is not reachable on 127.0.0.1:9022 after' $maxAttempts 'attempts.'
            Write-Host '  1. Start Docker Desktop and wait until it is running.'
            Write-Host '  2. In this folder run:  start-docker.bat'
            Write-Host '  3. Check:  docker compose ps   and   docker logs siprec-drachtio'
            Write-Host '     If drachtio exits immediately, fix the drachtio command (e.g. --external-ip) in docker-compose.yml.'
            Write-Host ''
            exit 1
        }
        Start-Sleep -Milliseconds $delayMs
    }
}
