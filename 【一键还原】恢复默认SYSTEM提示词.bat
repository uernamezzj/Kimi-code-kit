@echo off
chcp 936 >nul 2>&1
setlocal
title Kimi Code 一键还原默认 SYSTEM.md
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

echo [1/2] 正在安全备份并还原/移除自定义 SYSTEM.md（回退官方内置系统提示词）...
"%NODE_CMD%" "%~dp0src\system_md.mjs" disable
if errorlevel 1 (
    echo [!] 还原失败，请检查上方错误信息。
    pause
    exit /b 1
)

echo.
echo [2/2] 正在运行全栈只读体检...
"%NODE_CMD%" "%~dp0src\doctor.mjs"
set "RC=%ERRORLEVEL%"
echo.
pause
exit /b %RC%
