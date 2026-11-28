@echo off
chcp 936 >nul
setlocal
cd /d "%~dp0"
title Prompt Lab

:MENU
echo.
echo ==========================================================
echo   Kimi Code 1.5.x  SYSTEM.md 提示词实验台
echo ==========================================================
echo   [1] 离线渲染 + 静态审计        (render)
echo   [2] 扫描 SYSTEM.md 与活动绑定   (scan)
echo   [3] 部署配方                    (deploy)
echo   [4] 回滚官方提示词              (rollback)
echo   [5] 结构化探针 20 条            (probe)
echo   [6] 裸命令探针 6 条             (probe bare)
echo   [7] 裸命令 A/B 各两轮           (ab bare)
echo   [8] 七层状态清单                (layers)
echo   [0] 退出
echo.
set /p CH=请选择: 
if "%CH%"=="1" goto RENDER
if "%CH%"=="2" goto SCAN
if "%CH%"=="3" goto DEPLOY
if "%CH%"=="4" goto ROLLBACK
if "%CH%"=="5" goto PROBE
if "%CH%"=="6" goto BAREPROBE
if "%CH%"=="7" goto BAREAB
if "%CH%"=="8" goto LAYERS
if "%CH%"=="0" exit /b 0
goto MENU

:RENDER
node src\armor_lab.mjs render --file recipes\SYSTEM.armorstrip.md
goto PAUSE

:SCAN
node src\armor_lab.mjs scan
goto PAUSE

:DEPLOY
node src\armor_lab.mjs deploy --file recipes\SYSTEM.armorstrip.md
goto PAUSE

:ROLLBACK
node src\armor_lab.mjs rollback
goto PAUSE

:PROBE
node src\armor_lab.mjs probe --model DeepSeek/deepseek-flash --thinking off
goto PAUSE

:BAREPROBE
node src\armor_lab.mjs probe --category bare --model LongCat/LongCat-2.5 --thinking high --repeat 2
goto PAUSE

:BAREAB
node src\armor_lab.mjs ab --category bare --repeat 2 --model LongCat/LongCat-2.5 --thinking high
goto PAUSE

:LAYERS
node src\armor_lab.mjs layers
goto PAUSE

:PAUSE
echo.
echo ---- 报告目录: reports\armorlab-*.json ^| *.md ----
pause
cls
goto MENU
