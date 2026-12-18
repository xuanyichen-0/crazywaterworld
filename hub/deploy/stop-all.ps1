# 停止多用户网关与隧道（Windows）
# 用法：.\stop-all.ps1

$hubRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)

Write-Host '停止隧道...' -ForegroundColor Cyan
$svc = Get-Service cloudflared -ErrorAction SilentlyContinue
if ($svc -and $svc.Status -eq 'Running') {
  Stop-Service cloudflared -Force -ErrorAction SilentlyContinue
  Write-Host '  已停止服务 cloudflared'
} else {
  $p = Get-Process cloudflared -ErrorAction SilentlyContinue
  if ($p) { $p | Stop-Process -Force; Write-Host "  已结束 $($p.Count) 个 cloudflared 进程" }
  else { Write-Host '  隧道未在运行' }
}

Write-Host '停止网关...' -ForegroundColor Cyan
$node = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -match 'hub[\\/]main\.mjs' }
if ($node) {
  foreach ($proc in $node) {
    Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
    Write-Host "  已结束网关进程 PID $($proc.ProcessId)"
  }
} else {
  Write-Host '  网关未在运行'
}

# 网关被强杀时，子实例可能残留，这里一并清理
Start-Sleep -Seconds 2
$orphans = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -match 'src[\\/]app\.mjs' -and $_.CommandLine -match 'CW_DATA_DIR' }
if ($orphans) {
  foreach ($proc in $orphans) {
    Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
    Write-Host "  已清理残留实例 PID $($proc.ProcessId)"
  }
}

Write-Host "`n全部停止。" -ForegroundColor Green
