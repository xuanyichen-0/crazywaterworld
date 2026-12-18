# 首次配置 Cloudflare 命名隧道（Windows，需在 PowerShell 中以管理员运行）
# 用法：
#   .\setup-tunnel.ps1 -Domain cw.example.com
#
# 前提：域名已托管到 Cloudflare（NS 已改到 Cloudflare）

param(
  [Parameter(Mandatory = $true)]
  [string]$Domain,
  [string]$TunnelName = 'cw',
  [int]$Port = 8080
)

$ErrorActionPreference = 'Stop'
$hubRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$cloudflared = Join-Path $hubRoot 'hub\bin\cloudflared.exe'
$cfDir = Join-Path $env:USERPROFILE '.cloudflared'

function Step($n, $text) { Write-Host "`n[$n] $text" -ForegroundColor Cyan }

if (-not (Test-Path $cloudflared)) {
  throw "找不到 cloudflared：$cloudflared"
}
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw ' 找不到 node，请先安装 Node.js 20+'
}

Step 1 '检查 cloudflared'
& $cloudflared --version

Step 2 '登录 Cloudflare（会打开浏览器，请选择你的域名并授权）'
& $cloudflared tunnel login
if ($LASTEXITCODE -ne 0) { throw '登录失败或已取消' }

Step 3 "创建隧道 $TunnelName"
$existing = & $cloudflared tunnel list --output json 2>$null | ConvertFrom-Json
$tunnel = $existing | Where-Object { $_.name -eq $TunnelName }
if ($tunnel) {
  Write-Host "  隧道已存在：$($tunnel.id)" -ForegroundColor Yellow
} else {
  & $cloudflared tunnel create $TunnelName
  if ($LASTEXITCODE -ne 0) { throw '创建隧道失败' }
  $existing = & $cloudflared tunnel list --output json | ConvertFrom-Json
  $tunnel = $existing | Where-Object { $_.name -eq $TunnelName }
}
if (-not $tunnel) { throw '无法获取隧道 ID' }
$tunnelId = $tunnel.id
Write-Host "  TUNNEL_ID = $tunnelId" -ForegroundColor Green

Step 4 '绑定域名'
& $cloudflared tunnel route dns $TunnelName $Domain
if ($LASTEXITCODE -ne 0) {
  Write-Host '  绑定失败，可能是 DNS 记录已存在。请到 Cloudflare 面板删掉同名记录后重试。' -ForegroundColor Yellow
}

Step 5 '生成配置文件'
$credFile = Join-Path $cfDir "$tunnelId.json"
if (-not (Test-Path $credFile)) { throw "找不到凭据文件：$credFile" }
if (-not (Test-Path $cfDir)) { New-Item -ItemType Directory -Path $cfDir -Force | Out-Null }

$config = @"
tunnel: $tunnelId
credentials-file: $credFile

loglevel: info

ingress:
  - hostname: $Domain
    service: http://127.0.0.1:$Port
    originRequest:
      connectTimeout: 30s
      tcpKeepAlive: 30s
  - service: http_status:404
"@
$configPath = Join-Path $cfDir 'config.yml'
Set-Content -Path $configPath -Value $config -Encoding utf8
Write-Host "  已写入 $configPath" -ForegroundColor Green

Step 6 '安装为 Windows 服务（开机自动运行）'
& $cloudflared service uninstall 2>$null | Out-Null
& $cloudflared --config $configPath service install
if ($LASTEXITCODE -ne 0) {
  Write-Host '  服务安装失败。可改用 start-all.ps1 手动启动隧道。' -ForegroundColor Yellow
} else {
  Start-Service cloudflared -ErrorAction SilentlyContinue
  Get-Service cloudflared | Select-Object Name, Status | Format-Table -AutoSize
}

Step 7 '完成'
Write-Host @"

隧道已配置。接下来：

  1) 确认网关在跑：
     node $hubRoot\hub\main.mjs

  2) 公网验证：
     curl -sI https://$Domain/__login

  3) 如果隧道服务没起来，手动跑：
     & '$cloudflared' tunnel --config '$configPath' run

  4) 【必做】去 Cloudflare 面板加缓存规则，否则控制台不会实时刷新：
     域名 → Caching → Cache Rules → Create rule
       条件  http.request.uri.path contains "/api/events"
       动作  Cache eligibility: Bypass cache

注意：网关要绑定 127.0.0.1:$Port，并开启 CW_HUB_SECURE_COOKIE=1
"@ -ForegroundColor Green
