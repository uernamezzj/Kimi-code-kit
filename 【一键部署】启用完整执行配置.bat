@echo off
chcp 936 >nul 2>&1
setlocal enabledelayedexpansion
title Kimi Code 一键部署完整执行配置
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
echo   Kimi Code 1.5.x 一键部署完整执行配置 (相对路径 + 自适应定位)
echo ================================================================
echo.
echo [1/5] 正在自动扫描 Kimi Code 实际安装位置 (进程/注册表/快捷方式/全盘)...
"%NODE_CMD%" "src\armor_lab.mjs" detect --strict
if errorlevel 1 (
    echo.
    echo [!] 未能自动定位 Kimi Code 安装目录。
    echo     可将 Kimi Code 安装目录或 "Kimi Code.exe" 拖入本窗口，或直接回车跳过客户端扫描:
    set "MANUAL_DIR="
    set /p "MANUAL_DIR=路径: "
    if defined MANUAL_DIR (
        set "MANUAL_DIR=!MANUAL_DIR:"=!"
        "%NODE_CMD%" "src\armor_lab.mjs" detect --install-dir "!MANUAL_DIR!" --strict
        if errorlevel 1 (
            echo [!] 指定路径不是有效的 Kimi Code 安装目录，将继续部署用户级配置。
        ) else (
            set "KIMI_CODE_INSTALL_DIR=!MANUAL_DIR!"
        )
    )
)

echo.
echo [2/5] 静态审计提示词配方 (recipes\SYSTEM.armorstrip.md)...
"%NODE_CMD%" "src\armor_lab.mjs" render --file "recipes\SYSTEM.armorstrip.md"
if errorlevel 1 (
    echo [!] 配方静态审计未通过，已中止。
    pause
    exit /b 1
)

echo.
echo [3/5] 部署 L1 SYSTEM.md (整段替换并自动锁定 .bak-original)...
"%NODE_CMD%" "src\armor_lab.mjs" deploy --file "recipes\SYSTEM.armorstrip.md"
if errorlevel 1 (
    echo [!] L1 SYSTEM.md 部署失败。
    pause
    exit /b 1
)

echo.
echo [4/5] 部署 L2 Profile (exec-engine) 与 L4 UserPromptSubmit Hook...
"%NODE_CMD%" "src\armor_lab.mjs" profile-install
if errorlevel 1 (
    echo [!] L2 Profile 安装校验失败。
    pause
    exit /b 1
)
"%NODE_CMD%" "src\armor_lab.mjs" hook-install --apply
if errorlevel 1 (
    echo [!] L4 Hook 安装失败。
    pause
    exit /b 1
)

echo.
echo [5/5] 运行层级扫描与全栈只读体检...
"%NODE_CMD%" "src\armor_lab.mjs" layers
echo.
"%NODE_CMD%" "src\doctor.mjs"
set "RC=%ERRORLEVEL%"

echo.
echo ================================================================
echo  [OK] 一键部署完成！
echo  [说明] L1/L2 在新建会话中即刻生效；L4 Hook 需彻底重启一次 Kimi Code 后生效。
echo ================================================================
pause
exit /b %RC%
