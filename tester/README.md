# Auden Tester (SIPurge)

A SIP load and validation tester for unified-communications and voice-recording estates. It is used to drive test traffic at Auden Capture and at the PBXs, SBCs and turrets in front of it.

It can emulate:

- **SIP extensions** registering to a PBX (Cisco CUCM, FreePBX/Asterisk and others) and placing or answering calls.
- **SIP trunks** to an SBC, with audio injection.
- **Trading-turret private wires** (ARD, MRD, hoot) in the style of BT, IPC and Speakerbus.
- **Built-in-bridge (BiB) and JTAPI-style recording**, so you can check that a recorder captures every call.

**Stack:** C# on .NET 8, an Avalonia desktop GUI, PJSIP (pjsua2) for SIP and RTP, and NAudio and Concentus for audio.

## Build

```powershell
cd tester
dotnet build EnterpriseUC.LoadTest.sln -c Release
```

PJSIP is not included. Build pjproject 2.14 with the pjsua2 bindings, or get the library from a trusted source, then put `pjsua2.dll` (Windows) or `libpjsua2.so` (Linux) in `libs/pjsip/`. See [BUILD.md](BUILD.md) for details.

## Licensing in this build

The licence-key generator and all issued keys are not included. Licence keys are checked with a secret read from the `SIPURGE_LICENSE_SECRET` environment variable. If it isn't set, every key is rejected and the app runs on its built-in demo licence (10 concurrent calls). Because the source is AGPL-3.0, you are free to change or remove that limit in your own build.

## Use responsibly

Only send load to systems that you own or have written permission to test. High call rates can disrupt a production PBX, SBC or carrier trunk. See the repository [DISCLAIMER](../DISCLAIMER.md).
