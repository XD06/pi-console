@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js not found.
  if /i not "%~1"=="--quiet" pause
  exit /b 1
)
node server.mjs --stop
if errorlevel 1 (
  if /i not "%~1"=="--quiet" pause
  exit /b 1
)
if /i not "%~1"=="--quiet" timeout /t 2 /nobreak >nul
