@echo off
chcp 936 >nul 2>&1
setlocal
title Kimi Code 全栈只读体检
cd /d "%~dp0"

set "NODE_CMD="
for /f "delims=" %%N in ('where node.exe 2^>nul') do if not defined NODE_CMD set "NODE_CMD=%%N"
if not defined NODE_CMD if exist "%LOCALAPPDATA%\Programs\kimi-desktop\resources\resources\runtime\node.exe" (
    set "NODE_CMD=%LOCALAPPDATA%\Programs\kimi-desktop\resources\resources\runtime\node.exe"
)
if not defined NODE_CMD (
    echo [!] 未检测到可用的 Node.js 运行时，请先安装 Node.js 22+。
    pause
    exit /b 1
)

"%NODE_CMD%" "%~dp0src\doctor.mjs"
set "RC=%ERRORLEVEL%"
echo.
pause
exit /b %RC%
