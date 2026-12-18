@echo off
chcp 65001 >nul
cd /d "%~dp0"
set "NODE_BIN=node"
set "NPM_CMD=npm"
if exist "%~dp0runtime\node\node.exe" (
  set "NODE_BIN=%~dp0runtime\node\node.exe"
  set "PATH=%~dp0runtime\node;%PATH%"
) else (
  where node >nul 2>&1
  if errorlevel 1 (
    echo Node.js 24 이상을 설치한 뒤 다시 실행해 주세요.
    pause
    exit /b 1
  )
)
if not exist "%~dp0node_modules\express" (
  echo 처음 실행이라 필요한 패키지를 설치하는 중입니다...
  call %NPM_CMD% install --omit=dev
  if errorlevel 1 (
    echo 패키지 설치에 실패했습니다. 인터넷 연결과 Node.js 버전을 확인해 주세요.
    pause
    exit /b 1
  )
)
"%NODE_BIN%" "%~dp0scripts\launch.mjs" %*
if errorlevel 1 (
  pause
  exit /b 1
)
