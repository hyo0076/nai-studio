@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
set "NODE_BIN=node"
if not exist "%~dp0runtime\node\node.exe" goto check_node
set "NODE_BIN=%~dp0runtime\node\node.exe"
goto run_stop
:check_node
where node >nul 2>&1
if errorlevel 1 goto no_node
:run_stop
"%NODE_BIN%" "%~dp0scripts\stop.mjs" %*
if errorlevel 1 goto run_fail
exit /b 0
:no_node
echo Node.js 24 이상을 설치한 뒤 다시 실행해 주세요.
pause
exit /b 1
:run_fail
pause
exit /b 1
