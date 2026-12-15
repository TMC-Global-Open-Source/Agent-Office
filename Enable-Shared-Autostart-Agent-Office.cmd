@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\Manage-Autostart.ps1" -Action Enable -Share
if errorlevel 1 (
  echo Shared autostart setup failed. Review the error above.
  pause
  exit /b 1
)
pause
