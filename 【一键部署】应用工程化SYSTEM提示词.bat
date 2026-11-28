@echo off
chcp 936 >nul 2>&1
setlocal
title Kimi Code 一键部署工程化 SYSTEM.md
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

echo [1/2] 正在部署精简工程化 SYSTEM.md（整段替换模式，保留全部动态上下文变量）...
"%NODE_CMD%" "%~dp0src\system_md.mjs" apply --file "%~dp0recipes\SYSTEM.replace.engineering.md" --mode replace
if errorlevel 1 (
    echo [!] 部署失败，请检查上方错误信息。
    pause
    exit /b 1
)

echo.
echo [2/2] 正在运行全栈只读体检与生效状态检查...
"%NODE_CMD%" "%~dp0src\doctor.mjs"
set "RC=%ERRORLEVEL%"
echo.
echo [提示] 请在 Kimi Code 中新建会话（若未生效可彻底重启 Kimi Code.exe 后新建会话）。
pause
exit /b %RC%
