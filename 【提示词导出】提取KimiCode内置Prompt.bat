@echo off
chcp 936 >nul 2>&1
setlocal
title 提取 Kimi Code 1.5.1 内置系统提示词模板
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

echo [*] 正在只读扫描 app.asar 并导出内置 5 段系统提示词模板...
"%NODE_CMD%" "%~dp0src\system_md.mjs" extract-builtin --out "%~dp0backups\kimi-code-1.5-builtin-prompts"
set "RC=%ERRORLEVEL%"
echo.
if "%RC%"=="0" (
    echo [OK] 导出完成: backups\kimi-code-1.5-builtin-prompts
) else (
    echo [FAIL] 提取失败，退出码=%RC%。
)
pause
exit /b %RC%
