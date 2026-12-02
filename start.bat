@echo off
cd /d "%~dp0"
title DG-LAB Live Bridge (127.0.0.1:8925)

where node >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Node.js not found. Please install Node.js v18+ from https://nodejs.org/
    pause
    exit /b 1
)

if not exist "node_modules" (
    echo [FIRST RUN] Installing dependencies (dglab-kit, qrcode)...
    call npm install
    if errorlevel 1 (
        echo [ERROR] npm install failed. Please check your network.
        pause
        exit /b 1
    )
)

echo ====================================================
echo   DG-LAB 4.0 Live Bridge starting...
echo   Console  : http://127.0.0.1:8925
echo   OBS Menu : http://127.0.0.1:8925/menu
echo   OBS HUD  : http://127.0.0.1:8925/obs
echo ====================================================
echo.
start "" "http://127.0.0.1:8925"
node server.mjs
pause
