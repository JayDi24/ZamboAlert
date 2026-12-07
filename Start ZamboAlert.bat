@echo off
title ZamboAlert Local Server
REM Runs the whole system on this laptop, no internet needed:
REM   - backend on http://localhost:3000 (this window)
REM   - web dashboard on http://localhost:5173 (second window, opens the browser)
REM A gateway plugged into this laptop by USB is read directly by the backend.
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
    echo Node.js was not found in PATH. Please install Node.js first.
    pause
    exit /b 1
)

if not exist "backend\.env" (
    echo backend\.env is missing. Copy backend\.env.example to backend\.env and fill it in.
    pause
    exit /b 1
)

echo ============================================================
echo  ZamboAlert LOCAL mode
echo  Backend:   http://localhost:3000
echo  Dashboard: http://localhost:5173  (opens by itself)
echo.
echo  This laptop's IP addresses (for a gateway on Wi-Fi):
for /f "tokens=2 delims=:" %%a in ('ipconfig ^| findstr /c:"IPv4"') do for /f "tokens=*" %%b in ("%%a") do echo     http://%%b:3000/api/telemetry
echo.
echo  No internet: the 2FA login code is printed in THIS window
echo  as ">>> FALLBACK CODE ... <<<".
echo  Close any PlatformIO serial monitor so the backend can read
echo  the gateway over USB.
echo  Keep both windows open. Close them to stop.
echo ============================================================
echo.

REM Dashboard in its own window, pointed at this laptop's backend.
start "ZamboAlert Dashboard" /d "%~dp0zamboalert-web" cmd /k "set VITE_API_BASE_URL=http://localhost:3000&& npx vite --open"

REM Backend in this window. NODE_ENV cleared so fallback codes are printed.
set NODE_ENV=
cd /d "%~dp0backend"
node src/index.js
if errorlevel 1 (
    echo.
    echo Server stopped with an error.
    pause
)
