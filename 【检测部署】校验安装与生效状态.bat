@echo off
chcp 936 >nul 2>&1
setlocal enabledelayedexpansion
title Kimi Code 部署与生效状态检测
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

echo ================================================================
echo   Kimi Code 1.5.x 安装定位、部署状态与自动化校验
echo ================================================================
echo.
echo [1/5] 重新扫描 Kimi Code 实际安装位置...
"%NODE_CMD%" "src\armor_lab.mjs" detect --rescan --strict
if errorlevel 1 (
    echo.
    echo [!] 未自动发现 Kimi Code，可拖入安装目录或 Kimi Code.exe 进行人工定位（直接回车跳过）:
    set "MANUAL_DIR="
    set /p "MANUAL_DIR=路径: "
    if defined MANUAL_DIR (
        set "MANUAL_DIR=!MANUAL_DIR:"=!"
        "%NODE_CMD%" "src\armor_lab.mjs" detect --install-dir "!MANUAL_DIR!" --strict
    )
)

echo.
echo [2/5] 离线渲染与配方审计...
"%NODE_CMD%" "src\armor_lab.mjs" render --file "recipes\SYSTEM.armorstrip.md"

echo.
echo [3/5] 检查七层状态与最新会话 profile.bind...
"%NODE_CMD%" "src\armor_lab.mjs" layers
echo.
"%NODE_CMD%" "src\armor_lab.mjs" scan

echo.
echo [4/5] 全栈只读体检...
"%NODE_CMD%" "src\doctor.mjs"

echo.
echo [5/5] 运行自动化单元测试...
"%NODE_CMD%" --test "tests\armor_lab.test.mjs" "tests\kimi_code_1_5.test.mjs" "tests\kimi_code_1_5_full.test.mjs" "tests\md_patch.test.mjs" "tests\proxy.test.mjs" "tests\wire_and_agents.test.mjs" "tests\live_readonly_and_bat.test.mjs"
set "RC=%ERRORLEVEL%"

echo.
pause
exit /b %RC%
