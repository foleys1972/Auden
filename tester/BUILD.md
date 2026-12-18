# Building EnterpriseUC UC Load Test Platform

## Prerequisites

1. **.NET 8 SDK** - Download from https://dotnet.microsoft.com/download/dotnet/8.0
2. **Visual Studio 2022** (optional, for Windows development) or **Rider** (cross-platform)
3. **Git** (for version control)

## Quick Start

### Windows

```powershell
# Restore packages and build
.\build.ps1

# Or use dotnet directly
dotnet restore
dotnet build -c Release
```

### Linux/macOS

```bash
# Make build script executable
chmod +x build.sh

# Build
./build.sh

# Or use dotnet directly
dotnet restore
dotnet build -c Release
```

## Building Individual Projects

```bash
# Core library
dotnet build src/EnterpriseUC.UC.LoadTest.Core

# SIP layer
dotnet build src/EnterpriseUC.UC.LoadTest.SIP

# Engine
dotnet build src/EnterpriseUC.UC.LoadTest.Engine

# GUI application
dotnet build src/EnterpriseUC.UC.LoadTest.GUI
```

## Publishing Single-File Executable

### Windows

```powershell
dotnet publish src/EnterpriseUC.UC.LoadTest.GUI/EnterpriseUC.UC.LoadTest.GUI.csproj `
    -c Release `
    -r win-x64 `
    --self-contained `
    -p:PublishSingleFile=true `
    -p:IncludeNativeLibrariesForSelfExtract=true
```

### Linux

```bash
dotnet publish src/EnterpriseUC.UC.LoadTest.GUI/EnterpriseUC.UC.LoadTest.GUI.csproj \
    -c Release \
    -r linux-x64 \
    --self-contained \
    -p:PublishSingleFile=true \
    -p:IncludeNativeLibrariesForSelfExtract=true
```

## Native Dependencies

The project requires native libraries that need to be placed in `libs/`:

- **PJSIP 2.14**: `libs/pjsip/` (Windows: `pjsua2.dll`, Linux: `libpjsua2.so`)
- **libsrtp 2.5**: Included with PJSIP or separate in `libs/libsrtp/`
- **FFmpeg**: `libs/ffmpeg/` (for audio processing)

These will be automatically copied to the output directory during build.

## Development Setup

1. Clone the repository
2. Restore NuGet packages: `dotnet restore`
3. Open solution in your IDE
4. Build: `dotnet build`
5. Run GUI: `dotnet run --project src/EnterpriseUC.UC.LoadTest.GUI`

## Troubleshooting

### Missing .NET SDK
- Install .NET 8 SDK from https://dotnet.microsoft.com/download
- Verify with: `dotnet --version` (should show 8.x.x)

### Build Errors
- Clean solution: `dotnet clean`
- Delete `bin/` and `obj/` folders
- Restore packages: `dotnet restore`
- Rebuild: `dotnet build`

### Native Library Issues
- Ensure PJSIP libraries are in `libs/pjsip/`
- Check platform-specific library names (Windows vs Linux)
- Verify library architecture matches (x64 vs ARM64)

