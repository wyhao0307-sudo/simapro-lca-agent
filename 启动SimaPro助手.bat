@echo off
chcp 65001 >nul
cd /d "%~dp0"

where node >nul 2>&1
if errorlevel 1 (
    echo [错误] 未检测到 Node.js，请先安装 Node.js 18 或更高版本：https://nodejs.org/
    pause
    exit /b 1
)

echo ===================================================
echo   SimaPro LCA 本地 Web Agent 正在启动...
echo   默认地址: http://127.0.0.1:3456（若被其他程序占用将自动顺延）
echo   说明: 右侧离线工作台纯本地运行；左侧 BYOK 会连接你配置的模型接口
echo   关闭本窗口即可停止服务
echo ===================================================
echo.

node server\server.mjs --open
pause
