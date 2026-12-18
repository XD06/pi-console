@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js not found. Please install Node.js first.
  if /i not "%~1"=="--quiet" pause
  exit /b 1
)
if /i "%~1"=="--fg" (
  node server.mjs --open
  exit /b %errorlevel%
)
node server.mjs --start --open
if errorlevel 1 (
  if /i not "%~1"=="--quiet" if /i not "%~2"=="--quiet" pause
  exit /b 1
)
if /i not "%~1"=="--quiet" timeout /t 1 /nobreak >nul
