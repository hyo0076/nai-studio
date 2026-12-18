@echo off
chcp 65001 >nul
cd /d "%~dp0"
set "NODE_BIN=node"
if exist "%~dp0runtime\node\node.exe" (
  set "NODE_BIN=%~dp0runtime\node\node.exe"
) else (
  where node >nul 2>&1
  if errorlevel 1 (
    echo Node.js 24 이상을 설치한 뒤 다시 실행해 주세요.
    pause
    exit /b 1
  )
)
"%NODE_BIN%" "%~dp0scripts\stop.mjs" %*
if errorlevel 1 (
  pause
  exit /b 1
)
