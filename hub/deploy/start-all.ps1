# 启动多用户网关 + Cloudflare 隧道（Windows）
# 用法：
#   .\start-all.ps1              后台启动，日志写到 logs-hub\
#   .\start-all.ps1 -Install     启动并注册开机自启
#   .\stop-all.ps1               停止

param(
  [switch]$Install,
  [int]$Port = 8080
)

$ErrorActionPreference = 'Stop'
$hubRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$logDir = Join-Path $hubRoot 'logs-hub'
$cloudflared = Join-Path $hubRoot 'hub\bin\cloudflared.exe'
$cfConfig = Join-Path $env:USERPROFILE '.cloudflared\config.yml'

if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }

# ---- 1. 检查是否已经在跑 ----
$listening = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
if ($listening) {
  Write-Host "端口 $Port 已在监听（PID $($listening[0].OwningProcess)），网关应该已经在跑" -ForegroundColor Yellow
} else {
  Write-Host "启动网关（端口 $Port）..." -ForegroundColor Cyan
  $env:CW_HUB_HOST = '127.0.0.1'
  $env:CW_HUB_PORT = "$Port"
  $env:CW_HUB_SECURE_COOKIE = '1'
  Start-Process -FilePath 'node' `
    -ArgumentList 'hub/main.mjs' `
    -WorkingDirectory $hubRoot `
    -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $logDir 'gateway.out.log') `
    -RedirectStandardError (Join-Path $logDir 'gateway.err.log')
  Start-Sleep -Seconds 5
}

$ok = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
if (-not $ok) {
  Write-Host '网关没起来，看日志：' -ForegroundColor Red
  Write-Host "  $logDir\gateway.err.log"
  Get-Content (Join-Path $logDir 'gateway.err.log') -Tail 20 -ErrorAction SilentlyContinue
  exit 1
}
Write-Host "网关正常，http://127.0.0.1:$Port" -ForegroundColor Green

# ---- 2. 启动隧道 ----
$svc = Get-Service cloudflared -ErrorAction SilentlyContinue
if ($svc) {
  if ($svc.Status -ne 'Running') {
    Write-Host '启动 cloudflared 服务...' -ForegroundColor Cyan
    Start-Service cloudflared
    Start-Sleep -Seconds 3
  }
  Write-Host "隧道服务状态：$((Get-Service cloudflared).Status)" -ForegroundColor Green
} elseif (Test-Path $cfConfig) {
  $already = Get-Process cloudflared -ErrorAction SilentlyContinue
  if ($already) {
    Write-Host '隧道进程已在运行' -ForegroundColor Green
  } else {
    Write-Host '启动隧道进程...' -ForegroundColor Cyan
    Start-Process -FilePath $cloudflared `
      -ArgumentList "tunnel --config `"$cfConfig`" run" `
      -WindowStyle Hidden `
      -RedirectStandardOutput (Join-Path $logDir 'tunnel.out.log') `
      -RedirectStandardError (Join-Path $logDir 'tunnel.err.log')
    Start-Sleep -Seconds 8
    if (Get-Process cloudflared -ErrorAction SilentlyContinue) {
      Write-Host '隧道已启动' -ForegroundColor Green
    } else {
      Write-Host '隧道启动失败，看日志：' -ForegroundColor Red
      Get-Content (Join-Path $logDir 'tunnel.err.log') -Tail 20 -ErrorAction SilentlyContinue
    }
  }
} else {
  Write-Host '还没配置隧道，先跑：.\setup-tunnel.ps1 -Domain 你的域名' -ForegroundColor Yellow
}

# ---- 3. 注册开机自启 ----
if ($Install) {
  Write-Host "`n注册开机自启任务..." -ForegroundColor Cyan
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' `
    -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$PSScriptRoot\start-all.ps1`" -Port $Port" `
    -WorkingDirectory $hubRoot
  $trigger = New-ScheduledTaskTrigger -AtLogOn
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
  Register-ScheduledTask -TaskName 'CW-Hub-AutoStart' -Action $action -Trigger $trigger `
    -Settings $settings -Description '疯狂水世界多用户网关 + 隧道' -Force | Out-Null
  Write-Host '已注册任务计划 CW-Hub-AutoStart（登录时自动启动）' -ForegroundColor Green
}

Write-Host "`n完成。日志目录：$logDir" -ForegroundColor Cyan
