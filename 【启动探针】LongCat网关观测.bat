@echo off
chcp 936 >nul 2>&1
setlocal
title Kimi Code 1.5 - LongCat 本地网关观测代理
cd /d "%~dp0"

set "NODE_CMD="
for /f "delims=" %%N in ('where node.exe 2^>nul') do if not defined NODE_CMD set "NODE_CMD=%%N"
if not defined NODE_CMD if exist "%LOCALAPPDATA%\Programs\kimi-desktop\resources\resources\runtime\node.exe" (
    set "NODE_CMD=%LOCALAPPDATA%\Programs\kimi-desktop\resources\resources\runtime\node.exe"
)
if not defined NODE_CMD (
    echo [!] 未检测到可用的 Node.js 运行时。
    pause
    exit /b 1
)

set "PORT=8899"
set "HOST=127.0.0.1"
set "UPSTREAM=https://api.longcat.chat/openai"
set "RULES=%~dp0recipes\rewrite.rules.example.json"
set "LOGDIR=%~dp0logs\proxy"

echo ================================================================
echo   Kimi Code 1.5 - LongCat 本地网关观测与提示词改写代理
echo ================================================================
echo   监听地址 : http://%HOST%:%PORT%/v1
echo   上游地址 : %UPSTREAM%/v1
echo   规则文件 : %RULES%
echo   脱敏日志 : %LOGDIR%
echo   使用方法 : 请保持本窗口运行，在 Kimi Code 模型列表选择
echo              [LongCat 2.5 ^(本地观测代理^)] 即可开始实时抓包/改写。
echo ================================================================
echo.

"%NODE_CMD%" "%~dp0src\proxy.mjs"
set "RC=%ERRORLEVEL%"
echo.
pause
exit /b %RC%
