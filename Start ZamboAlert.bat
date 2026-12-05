@echo off
title ZamboAlert Local Server
cd /d "C:\Users\TOSHIBA\Documents\Capstone namin\ZamboAlert-merge\backend"

where node >nul 2>nul
if errorlevel 1 (
    echo Node.js was not found in PATH. Please install Node.js first.
    pause
    exit /b 1
)

echo Starting ZamboAlert Local Server on http://localhost:3000 ...
echo Keep this window open while using the dashboard.
echo.

REM Open the dashboard after giving Node 2 seconds to start listening
start "" /b cmd /c "timeout /t 2 /nobreak >nul && start http://localhost:3000"

node src/index.js
if errorlevel 1 (
    echo.
    echo Server stopped with an error.
    pause
)
