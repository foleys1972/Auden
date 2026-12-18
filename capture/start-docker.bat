@echo off
cd /d "%~dp0"
echo Starting postgres + drachtio + rtpengine only (for run.bat / Node on Windows).
echo rtpengine is built from .\RTPEngine (first run can take several minutes).
echo For the full app inside Docker too, run:  docker compose up -d --build
echo.
docker compose up -d postgres drachtio rtpengine
if errorlevel 1 (
  echo.
  echo Failed. Is Docker Desktop installed and running?
  exit /b 1
)
echo.
echo Ready. Postgres: 127.0.0.1:5433  Drachtio admin: 127.0.0.1:9022
echo Ensure config\default.json points drachtio at 127.0.0.1:9022 - then run run.bat
exit /b 0
