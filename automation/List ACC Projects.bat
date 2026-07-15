@echo off
title ACC KPI Dashboard - List projects
cd /d "%~dp0"

where python >nul 2>nul
if %errorlevel%==0 (
    python fetch_acc_data.py list-projects
    goto :done
)

where py >nul 2>nul
if %errorlevel%==0 (
    py fetch_acc_data.py list-projects
    goto :done
)

echo Python was not found on this computer. Install it from https://www.python.org/downloads/
echo then double-click this file again.

:done
echo.
echo Copy the projectId values you need into projects.json (see projects.example.json).
pause
