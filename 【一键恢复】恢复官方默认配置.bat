@echo off
chcp 936 >nul 2>&1
setlocal
title Kimi Code 一键恢复官方默认配置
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
echo   Kimi Code 1.5.x 一键恢复官方默认配置 (相对路径 + 逐层无损回退)
echo ================================================================
echo.
echo [1/5] 正在扫描 Kimi Code 实际安装位置...
"%NODE_CMD%" "src\armor_lab.mjs" detect

echo.
echo [2/5] 移除 L4 UserPromptSubmit Hook (config.toml)...
"%NODE_CMD%" "src\armor_lab.mjs" hook-remove --apply

echo.
echo [3/5] 移除 L2 自定义 Profile (exec-engine.md) 与 L3 标记块...
if exist "%USERPROFILE%\.kimi-code\agents\exec-engine.md" (
    del /f /q "%USERPROFILE%\.kimi-code\agents\exec-engine.md"
    echo   已删除: %USERPROFILE%\.kimi-code\agents\exec-engine.md
)
if exist ".kimi-code\agents\exec-engine.md" (
    del /f /q ".kimi-code\agents\exec-engine.md"
    echo   已删除: .kimi-code\agents\exec-engine.md
)
"%NODE_CMD%" "src\armor_lab.mjs" agents-remove --target .

echo.
echo [4/5] 还原 L1 SYSTEM.md (优先 .bak-original，否则备份并移回官方内置模板)...
"%NODE_CMD%" "src\armor_lab.mjs" rollback

echo.
echo [5/5] 校验恢复后状态...
"%NODE_CMD%" "src\armor_lab.mjs" layers
echo.
"%NODE_CMD%" "src\doctor.mjs"
set "RC=%ERRORLEVEL%"

echo.
echo ================================================================
echo  [OK] 已一键恢复至官方默认配置！
echo  [说明] 新建会话即恢复出厂提示词；若之前启用了 L4 Hook 请重启一次 Kimi Code。
echo ================================================================
pause
exit /b %RC%
