# Setup Instructions

## Initial Setup (No Tools Required)

This project is packaged to build with minimal setup. Follow these steps:

### 1. Install .NET 8 SDK

**Windows:**
- Download from: https://dotnet.microsoft.com/download/dotnet/8.0
- Run installer and select ".NET 8 SDK"
- Verify: Open PowerShell and run `dotnet --version` (should show 8.x.x)

**Linux:**
```bash
# Ubuntu/Debian
wget https://dot.net/v1/dotnet-install.sh
chmod +x dotnet-install.sh
./dotnet-install.sh --version latest

# Add to PATH (add to ~/.bashrc or ~/.zshrc)
export DOTNET_ROOT=$HOME/.dotnet
export PATH=$PATH:$HOME/.dotnet
```

**macOS:**
```bash
# Using Homebrew
brew install --cask dotnet-sdk
```

### 2. Build the Project

**Windows:**
```powershell
cd tester
.\build.ps1
```

**Linux/macOS:**
```bash
cd /path/to/Tester
chmod +x build.sh
./build.sh
```

### 3. Run the Application

**Windows:**
```powershell
dotnet run --project src\EnterpriseUC.UC.LoadTest.GUI\EnterpriseUC.UC.LoadTest.GUI.csproj
```

**Linux/macOS:**
```bash
dotnet run --project src/EnterpriseUC.UC.LoadTest.GUI/EnterpriseUC.UC.LoadTest.GUI.csproj
```

## What's Included

✅ Complete .NET 8 solution structure  
✅ All project files with dependencies  
✅ Core models and interfaces  
✅ SIP integration layer (PJSIP placeholder)  
✅ Cisco CUCM adapter  
✅ BT trading turret adapters (ITS, IPC, Speakerbus)  
✅ Recording providers (Verint, NICE, Red Box)  
✅ Load testing engine  
✅ Cluster coordination (gRPC + Redis)  
✅ Licensing system  
✅ AvaloniaUI GUI application  
✅ Build scripts for Windows/Linux/macOS  

## Next Steps

1. **Add Native Libraries**: Place PJSIP 2.14 libraries in `libs/pjsip/`
2. **Configure PJSIP**: Complete the P/Invoke bindings in `PJSIPNative.cs`
3. **Add Audio**: Integrate NAudio and FFmpeg for audio processing
4. **Complete GUI**: Enhance the AvaloniaUI interface with full functionality
5. **Add Tests**: Create unit and integration tests

## Development Tools (Optional)

- **Visual Studio 2022** (Windows) - Full IDE with debugging
- **Rider** (Cross-platform) - JetBrains IDE
- **VS Code** - Lightweight editor with C# extension
- **Git** - Version control

## Project Structure

```
Tester/
├── src/                          # Source code
│   ├── EnterpriseUC.UC.LoadTest.Core/
│   ├── EnterpriseUC.UC.LoadTest.SIP/
│   ├── EnterpriseUC.UC.LoadTest.Cisco/
│   ├── EnterpriseUC.UC.LoadTest.BT/
│   ├── EnterpriseUC.UC.LoadTest.Recording/
│   ├── EnterpriseUC.UC.LoadTest.Engine/
│   ├── EnterpriseUC.UC.LoadTest.Cluster/
│   ├── EnterpriseUC.UC.LoadTest.Licensing/
│   └── EnterpriseUC.UC.LoadTest.GUI/
├── libs/                         # Native libraries (to be added)
│   ├── pjsip/
│   ├── libsrtp/
│   └── ffmpeg/
├── build.ps1                     # Windows build script
├── build.sh                      # Linux/macOS build script
└── EnterpriseUC.UC.LoadTest.sln   # Solution file
```

## Support

For issues or questions, refer to:
- `BUILD.md` - Detailed build instructions
- `README.md` - Project overview
- Code comments in source files

