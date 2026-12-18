#!/usr/bin/env bash
# 一键部署多用户网关到 Linux 服务器（Debian / Ubuntu 为主，CentOS 需自行装 Node）
#
# 用法：
#   sudo bash install.sh /path/to/crazywaterworld
#
# 前提：Node.js 20 及以上已安装。没有的话脚本会提示装法。

set -euo pipefail

APP_DIR="${1:-}"
SERVICE_USER="cw"
TARGET="/opt/crazywaterworld"
NODE_BIN="$(command -v node || true)"

red() { printf '\033[31m%s\033[0m\n' "$1"; }
green() { printf '\033[32m%s\033[0m\n' "$1"; }
yellow() { printf '\033[33m%s\033[0m\n' "$1"; }

if [[ $EUID -ne 0 ]]; then
  red "请用 sudo 运行：sudo bash install.sh /path/to/crazywaterworld"
  exit 1
fi

if [[ -z "$APP_DIR" ]]; then
  red "请指定项目目录：sudo bash install.sh /path/to/crazywaterworld"
  exit 1
fi
if [[ ! -f "$APP_DIR/hub/main.mjs" ]]; then
  red "$APP_DIR 下找不到 hub/main.mjs，确认路径是否指向项目根目录"
  exit 1
fi

if [[ -z "$NODE_BIN" ]]; then
  red "未找到 node。请先安装 Node.js 20 或更高版本："
  echo "  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -"
  echo "  apt-get install -y nodejs"
  exit 1
fi

NODE_MAJOR="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')"
if [[ "$NODE_MAJOR" -lt 20 ]]; then
  red "Node 版本过低（当前 $(node -v)），需要 20 及以上"
  exit 1
fi
green "Node 版本 $(node -v) 通过检查"

# ---- 1. 创建运行账号 ----
if ! id "$SERVICE_USER" &>/dev/null; then
  useradd --system --create-home --shell /usr/sbin/nologin "$SERVICE_USER"
  green "已创建系统账号 $SERVICE_USER"
else
  yellow "账号 $SERVICE_USER 已存在，跳过创建"
fi

# ---- 2. 同步代码 ----
echo "正在同步代码到 $TARGET ..."
mkdir -p "$TARGET"
if command -v rsync &>/dev/null; then
  rsync -a --delete \
    --exclude 'node_modules' --exclude 'data' --exclude 'data-users' \
    --exclude 'logs-users' --exclude 'work' --exclude 'output' \
    --exclude 'hub/users.json' --exclude 'hub/sessions.json' \
    "$APP_DIR"/ "$TARGET"/
else
  red "缺少 rsync，请先安装：apt-get install -y rsync"
  exit 1
fi
green "代码已同步"

# ---- 3. 安装依赖并构建前端 ----
echo "正在安装依赖（首次较慢，要编译前端资源）..."
cd "$TARGET"
npm ci --no-audit --no-fund
npm run build:ui
green "依赖与前端资源就绪"

# ---- 4. 运行时目录与权限 ----
mkdir -p "$TARGET/data-users" "$TARGET/logs-users"
chown -R "$SERVICE_USER:$SERVICE_USER" "$TARGET/data-users" "$TARGET/logs-users"
# 用户表存在 hub/ 下，需要可写
chown -R "$SERVICE_USER:$SERVICE_USER" "$TARGET/hub"
chmod 700 "$TARGET/hub"
green "目录权限已设置"

# ---- 5. 安装 systemd 服务 ----
install -m 644 "$TARGET/hub/deploy/cw-hub.service" /etc/systemd/system/cw-hub.service
systemctl daemon-reload
systemctl enable cw-hub
green "已注册开机自启服务 cw-hub"

# ---- 6. 提示后续步骤 ----
echo
yellow "============================================"
yellow " 部署完成，但还差两步才算上线"
yellow "============================================"
echo
echo "1) 先创建第一个用户（否则服务起来会退出）："
echo "     sudo -u $SERVICE_USER node $TARGET/hub/admin.mjs add alice --name 朋友A"
echo
echo "2) 启动服务："
echo "     sudo systemctl start cw-hub"
echo "     sudo systemctl status cw-hub"
echo
echo "确认本机访问正常："
echo "     curl -s -o /dev/null -w '%{http_code}\\n' http://127.0.0.1:8080/__login"
echo
echo "3) 对外暴露，二选一："
echo "   A. 有域名 + 公网 IP  → 装 Caddy，用 hub/deploy/Caddyfile"
echo "        apt-get install -y caddy"
echo "        cp $TARGET/hub/deploy/Caddyfile /etc/caddy/Caddyfile"
echo "        （改掉里面的域名和邮箱，然后 systemctl reload caddy）"
echo "   B. 没有公网 IP      → 用 Cloudflare Tunnel，见 hub/deploy/cloudflared-config.yml"
echo
echo "日志：sudo journalctl -u cw-hub -f"
echo "用户实例日志：$TARGET/logs-users/<用户名>.log"
