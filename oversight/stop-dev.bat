@echo off
setlocal

REM Stop the dev windows started by start-dev.bat

echo Stopping backend window...
taskkill /F /T /FI "WINDOWTITLE eq VDO Backend*" >nul 2>&1

echo Stopping frontend window...
taskkill /F /T /FI "WINDOWTITLE eq VDO Frontend*" >nul 2>&1

echo.
echo Done.
