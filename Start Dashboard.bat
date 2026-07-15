@echo off
title NAGA Supervision - ACC KPI Dashboard
cd /d "%~dp0"

where python >nul 2>nul
if %errorlevel%==0 (
    python server.py
    goto :eof
)

where py >nul 2>nul
if %errorlevel%==0 (
    py server.py
    goto :eof
)

echo.
echo Python was not found on this computer.
echo Install it from https://www.python.org/downloads/ (check "Add to PATH"
echo during install), then double-click this file again.
echo.
pause
