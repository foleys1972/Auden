@echo off
setlocal

REM Start both backend and frontend in separate windows
set "ROOT=%~dp0"
if "%ROOT:~-1%"=="\" set "ROOT=%ROOT:~0,-1%"

set "VENV_DIR=%ROOT%\venv"
if not exist "%VENV_DIR%\Scripts\activate.bat" (
  set "VENV_DIR=%ROOT%\ven"
)

if not exist "%VENV_DIR%\Scripts\activate.bat" (
  echo [ERROR] Virtual environment not found at "%ROOT%\venv".
  echo Create it first: python -m venv venv
  exit /b 1
)

REM Activate venv in this terminal as well (useful if you run this from an existing shell)
call "%VENV_DIR%\Scripts\activate.bat"

echo Starting backend...
start "VDO Backend" /D "%ROOT%" cmd /k ""%VENV_DIR%\Scripts\python.exe" -m uvicorn backend.main:app --reload --host 0.0.0.0 --port 8000"

echo Starting frontend...
start "VDO Frontend" /D "%ROOT%\frontend" cmd /k "npm run dev"

echo.
echo Started:
echo - Backend:  http://localhost:8000
echo - Frontend: http://localhost:3000
echo.
echo Use stop-dev.bat to stop both.
