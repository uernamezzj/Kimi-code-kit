@echo off
chcp 936 >nul 2>&1
setlocal
title Kimi Code 自动化回归测试
cd /d "%~dp0"

set "NODE_CMD="
for /f "delims=" %%N in ('where node.exe 2^>nul') do if not defined NODE_CMD set "NODE_CMD=%%N"
if not defined NODE_CMD if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_CMD=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_CMD if exist "%ProgramFiles(x86)%\nodejs\node.exe" set "NODE_CMD=%ProgramFiles(x86)%\nodejs\node.exe"
if not defined NODE_CMD if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_CMD=%LOCALAPPDATA%\Programs\nodejs\node.exe"
if not defined NODE_CMD if defined NVM_SYMLINK if exist "%NVM_SYMLINK%\node.exe" set "NODE_CMD=%NVM_SYMLINK%\node.exe"
if not defined NODE_CMD if exist "%LOCALAPPDATA%\Programs\kimi-desktop\resources\resources\runtime\node.exe" (
    set "NODE_CMD=%LOCALAPPDATA%\Programs\kimi-desktop\resources\resources\runtime\node.exe"
)
if not defined NODE_CMD (
    echo [!] 未检测到可用的 Node.js 运行时，请先安装 Node.js 22+。
    pause
    exit /b 1
)

echo [*] 正在运行全量测试 (所有写入均在系统临时目录隔离执行，零副作用)...
echo.
"%NODE_CMD%" --test "tests\armor_lab.test.mjs" "tests\kimi_code_1_5.test.mjs" "tests\kimi_code_1_5_full.test.mjs" "tests\md_patch.test.mjs" "tests\proxy.test.mjs" "tests\wire_and_agents.test.mjs" "tests\live_readonly_and_bat.test.mjs"
set "RC=%ERRORLEVEL%"
echo.
if "%RC%"=="0" (
    echo [OK] 全量自动化测试通过。
) else (
    echo [FAIL] 部分测试未通过，退出码=%RC%。
)
pause
exit /b %RC%
