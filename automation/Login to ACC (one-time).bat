@echo off
title ACC KPI Dashboard - One-time login
cd /d "%~dp0"

echo This opens your browser once so the dashboard can fetch data on its own
echo afterwards. Log in with your own Autodesk account and approve access.
echo.

where python >nul 2>nul
if %errorlevel%==0 (
    python fetch_acc_data.py login
    goto :done
)

where py >nul 2>nul
if %errorlevel%==0 (
    py fetch_acc_data.py login
    goto :done
)

echo Python was not found on this computer. Install it from https://www.python.org/downloads/
echo then double-click this file again.

:done
echo.
pause
