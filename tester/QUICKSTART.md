# Quick Start Guide

## Get Started in 5 Minutes

### Step 1: Install .NET 8 SDK

**Windows:**
- Download: https://dotnet.microsoft.com/download/dotnet/8.0
- Run installer
- Verify: Open PowerShell → `dotnet --version` (should show 8.x.x)

**Linux/macOS:**
```bash
# See SETUP.md for detailed instructions
```

### Step 2: Build the Project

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

### Step 3: Run the Application

```bash
dotnet run --project src/EnterpriseUC.UC.LoadTest.GUI/EnterpriseUC.UC.LoadTest.GUI.csproj
```

## What You Get

✅ **Complete project structure** - All 9 projects configured  
✅ **Core models & interfaces** - Call management, load test configuration  
✅ **SIP integration layer** - PJSIP foundation (needs native libs)  
✅ **Platform adapters** - Cisco CUCM, BT ITS/IPC/Speakerbus  
✅ **Recording providers** - Verint, NICE, Red Box  
✅ **Load testing engine** - Orchestration and monitoring  
✅ **Cluster support** - Redis-based coordination  
✅ **Licensing system** - Cloud/USB dongle support  
✅ **GUI application** - AvaloniaUI cross-platform interface  
✅ **Build scripts** - Windows & Linux/macOS  

## Project Status

### ✅ Completed (Phase 1 Foundation)
- Solution structure
- Core models and interfaces
- Platform adapters (Cisco, BT)
- Recording providers
- Load testing engine
- GUI framework
- Licensing system
- Build infrastructure

### 🔄 Next Steps (To Complete MVP)
1. **Add PJSIP native libraries** to `libs/pjsip/`
2. **Complete PJSIP P/Invoke bindings** in `PJSIPNative.cs`
3. **Add audio processing** (NAudio + FFmpeg)
4. **Enhance GUI** with full functionality
5. **Add React dashboard** (optional, Phase 2)

## File Structure

```
Tester/
├── src/                                    # All source code
│   ├── EnterpriseUC.UC.LoadTest.Core/       # ✅ Core models
│   ├── EnterpriseUC.UC.LoadTest.SIP/       # ✅ SIP layer
│   ├── EnterpriseUC.UC.LoadTest.Cisco/     # ✅ CUCM adapter
│   ├── EnterpriseUC.UC.LoadTest.BT/        # ✅ Trading turrets
│   ├── EnterpriseUC.UC.LoadTest.Recording/ # ✅ Recording providers
│   ├── EnterpriseUC.UC.LoadTest.Engine/    # ✅ Load test engine
│   ├── EnterpriseUC.UC.LoadTest.Cluster/   # ✅ Clustering
│   ├── EnterpriseUC.UC.LoadTest.Licensing/ # ✅ Licensing
│   └── EnterpriseUC.UC.LoadTest.GUI/       # ✅ GUI app
├── build.ps1                               # Windows build
├── build.sh                                # Linux/macOS build
├── README.md                               # Project overview
├── SETUP.md                                # Detailed setup
└── BUILD.md                                # Build instructions
```

## Need Help?

- **Setup issues?** → See `SETUP.md`
- **Build problems?** → See `BUILD.md`
- **Project overview?** → See `README.md`

## Ready to Code?

The foundation is complete! You can now:
1. Build and run the GUI
2. Start implementing PJSIP integration
3. Add your specific platform requirements
4. Customize the load testing engine

**Everything is packaged and ready to build!** 🚀

