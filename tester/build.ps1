# Build script for EnterpriseUC UC Load Test Platform
# Usage: .\build.ps1 [Release|Debug]

param(
    [string]$Configuration = "Release"
)

Write-Host "Building EnterpriseUC UC Load Test Platform..." -ForegroundColor Green
Write-Host "Configuration: $Configuration" -ForegroundColor Yellow

# Check if .NET 8 SDK is installed
$dotnetVersion = dotnet --version
if ($LASTEXITCODE -ne 0) {
    Write-Host "ERROR: .NET SDK not found. Please install .NET 8 SDK." -ForegroundColor Red
    exit 1
}

Write-Host "Using .NET SDK: $dotnetVersion" -ForegroundColor Cyan

# Restore packages
Write-Host "`nRestoring NuGet packages..." -ForegroundColor Yellow
dotnet restore EnterpriseUC.LoadTest.sln
if ($LASTEXITCODE -ne 0) {
    Write-Host "ERROR: Package restore failed." -ForegroundColor Red
    exit 1
}

# Build solution
Write-Host "`nBuilding solution..." -ForegroundColor Yellow
dotnet build EnterpriseUC.LoadTest.sln -c $Configuration --no-restore
if ($LASTEXITCODE -ne 0) {
    Write-Host "ERROR: Build failed." -ForegroundColor Red
    exit 1
}

# Check if application is running and close it if needed
$exePath = "publish\win-x64\sipurge.exe"
if (Test-Path $exePath) {
    $process = Get-Process -Name "sipurge" -ErrorAction SilentlyContinue
    if ($process) {
        Write-Host "`nWARNING: SIPUrge application is currently running." -ForegroundColor Yellow
        Write-Host "Please close the application before publishing, or it will be closed automatically." -ForegroundColor Yellow
        Write-Host "Waiting 3 seconds..." -ForegroundColor Yellow
        Start-Sleep -Seconds 3
        
        # Try to close gracefully
        $process | Stop-Process -Force -ErrorAction SilentlyContinue
        Start-Sleep -Seconds 1
        
        # Verify it's closed
        $process = Get-Process -Name "sipurge" -ErrorAction SilentlyContinue
        if ($process) {
            Write-Host "ERROR: Could not close the application. Please close it manually and try again." -ForegroundColor Red
            exit 1
        }
    }
}

# Publish GUI application as single file
Write-Host "`nPublishing GUI application..." -ForegroundColor Yellow
dotnet publish src\EnterpriseUC.LoadTest.GUI\EnterpriseUC.LoadTest.GUI.csproj `
    -c $Configuration `
    -r win-x64 `
    --self-contained true `
    -p:PublishSingleFile=true `
    -p:IncludeNativeLibrariesForSelfExtract=true `
    -o "publish\win-x64"

Write-Host "`nBuild completed successfully!" -ForegroundColor Green
Write-Host "Output directory: publish\win-x64" -ForegroundColor Cyan

