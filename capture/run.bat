@echo off
setlocal EnableDelayedExpansion
cd /d "%~dp0"

REM Option A: rtpengine NG over UDP often fails to 127.0.0.1 on Docker Desktop Windows; use LAN IP.
REM Pre-set SIPREC_RTPENGINE_HOST in the environment to override. Else copy LAN_IP from .env, else default.
if not defined SIPREC_RTPENGINE_HOST (
  if exist "%~dp0.env" (
    for /f "usebackq tokens=2 delims==" %%a in (`findstr /b /c:"LAN_IP=" "%~dp0.env" 2^>nul`) do set "SIPREC_RTPENGINE_HOST=%%a"
  )
)
if not defined SIPREC_RTPENGINE_HOST set "SIPREC_RTPENGINE_HOST=192.168.1.10"
echo RTPengine NG ^(UDP^): !SIPREC_RTPENGINE_HOST!:22222  ^(override: set SIPREC_RTPENGINE_HOST=... before run.bat^)

REM Same Windows host as SIPBridge + Docker: set SIPREC_SDP_ADVERTISE_IP=127.0.0.1 in .env so RTP goes to loopback (Docker publishes UDP 40000-40099). LAN IP in SDP often yields 24-byte PCAPs (no RTP through Docker).
if not defined SIPREC_SDP_ADVERTISE_IP (
  if exist "%~dp0.env" (
    for /f "usebackq tokens=1,* delims==" %%a in (`findstr /b /c:"SIPREC_SDP_ADVERTISE_IP=" "%~dp0.env" 2^>nul`) do set "SIPREC_SDP_ADVERTISE_IP=%%b"
  )
)
if defined SIPREC_SDP_ADVERTISE_IP echo SIPREC SDP advertise IP ^(c=/o= rewrite^): !SIPREC_SDP_ADVERTISE_IP!

REM Host Node needs real paths to PCAPs. Prefer SIPREC_RTPENGINE_RECORDING_DIRS from .env (e.g. WSL Docker volume UNC path).
if not defined SIPREC_RTPENGINE_RECORDING_DIRS (
  if exist "%~dp0.env" (
    for /f "usebackq tokens=1,* delims==" %%a in (`findstr /b /c:"SIPREC_RTPENGINE_RECORDING_DIRS=" "%~dp0.env" 2^>nul`) do set "SIPREC_RTPENGINE_RECORDING_DIRS=%%b"
  )
)
if not defined SIPREC_RTPENGINE_RECORDING_DIRS (
  mkdir "%~dp0data\rtpengine-recordings\pcaps" 2>nul
  mkdir "%~dp0data\rtpengine-recordings\metadata" 2>nul
  set "SIPREC_RTPENGINE_RECORDING_DIRS=%~dp0data\rtpengine-recordings\pcaps;%~dp0data\rtpengine-recordings\metadata"
)
echo PCAP scan dirs: !SIPREC_RTPENGINE_RECORDING_DIRS!

REM Map rtpengine delete paths /recordings/... -> host folder (Windows host Node).
if not defined SIPREC_HOST_RECORDINGS_ROOT (
  if exist "%~dp0.env" (
    for /f "usebackq tokens=1,* delims==" %%a in (`findstr /b /c:"SIPREC_HOST_RECORDINGS_ROOT=" "%~dp0.env" 2^>nul`) do set "SIPREC_HOST_RECORDINGS_ROOT=%%b"
  )
)
if not defined SIPREC_HOST_RECORDINGS_ROOT set "SIPREC_HOST_RECORDINGS_ROOT=%~dp0data\rtpengine-recordings"
echo Host /recordings map: !SIPREC_HOST_RECORDINGS_ROOT!

echo Ensuring Docker infra is up ^(postgres, drachtio, rtpengine^)...
call "%~dp0start-docker.bat"
if errorlevel 1 exit /b 1
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0check-drachtio.ps1"
if errorlevel 1 exit /b 1
node app.js
