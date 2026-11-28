@echo off
chcp 936 >nul 2>&1
setlocal
title Kimi Desktop 旧版网关观测探针
cd /d "%~dp0"

set "KIMI_EXE=%LOCALAPPDATA%\Programs\kimi-desktop\Kimi.exe"
set "PROBE_PORT=8899"
set "UPSTREAM=https://agent-gw.kimi.com/coding"

if not exist "%KIMI_EXE%" (
    echo [!] 未找到 Kimi.exe: "%KIMI_EXE%"
    pause
    exit /b 1
)

tasklist /FI "IMAGENAME eq Kimi.exe" /FO CSV /NH 2>nul | findstr /I "Kimi.exe" >nul
if not errorlevel 1 (
    echo [!] 检测到 Kimi.exe 正在运行。
    echo     为保护您当前的会话数据，本脚本不会强杀进程。
    echo     请先手动完全退出 Kimi 桌面端 ^(系统托盘右键退出^)，再重新运行本脚本。
    echo.
    pause
    exit /b 1
)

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

echo [*] 正在启动本地脱敏网关探针 (127.0.0.1:%PROBE_PORT%)...
set "PORT=%PROBE_PORT%"
set "RULES=%~dp0recipes\rewrite.rules.example.json"
set "LOGDIR=%~dp0logs\proxy"
start "kimi-gw-probe" /D "%~dp0" "%NODE_CMD%" "%~dp0src\proxy.mjs"

echo [*] 等待 /health 就绪...
powershell -NoProfile -Command "for($i=0;$i -lt 20;$i++){try{$r=Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:8899/health' -TimeoutSec 2;if($r.StatusCode -eq 200){exit 0}}catch{};Start-Sleep -Milliseconds 300};exit 1"
if errorlevel 1 (
    echo [!] 探针健康检查未通过，请查看独立弹出的 kimi-gw-probe 窗口输出。
    pause
    exit /b 1
)

echo [*] 正在以 NODE_OPTIONS Fuse 透传方式启动 Kimi.exe...
set "KIMI_PROBE_URL=http://127.0.0.1:%PROBE_PORT%"
set "PROBE_PRELOAD=%~dp0src\probe_preload.cjs"
set "PROBE_PRELOAD=%PROBE_PRELOAD:\=/%"
set NODE_OPTIONS=--require "%PROBE_PRELOAD%"
start "" "%KIMI_EXE%"

echo.
echo [OK] 探针已挂载并启动 Kimi.exe
echo      健康检查: http://127.0.0.1:%PROBE_PORT%/health
echo      日志目录: %LOGDIR%
echo      规则文件: %RULES%
echo      说明: 正常关闭 Kimi 并从桌面快捷方式重开即可恢复直连，零磁盘残留。
echo.
pause
exit /b 0
