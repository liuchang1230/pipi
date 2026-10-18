@echo off
REM 一键取证：症状出现后双击运行，把输出整段发给助手。
echo ===== [stop-btn] 停止按钮诊断日志（最近 100 行）=====
set LOGF=%APPDATA%\pipi\pipi-debug.log
if not exist "%LOGF%" (
  echo 日志文件不存在：%LOGF%
  pause
  exit /b 1
)
powershell -NoProfile -Command "Get-Content '%LOGF%' | Select-String -Pattern 'stop-btn' | Select-Object -Last 100"
echo.
echo ===== 对照：abort/prompt 时刻（最近 30 行）=====
powershell -NoProfile -Command "Get-Content '%LOGF%' | Select-String -Pattern 'rpc-send.*(abort|prompt)' | Select-Object -Last 30"
echo.
echo 已复制以上内容说明：全选本窗口文本复制即可（右键标题栏 -> 编辑 -> 全选/复制）
pause
