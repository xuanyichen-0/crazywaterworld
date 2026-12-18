# 公网部署

两条路，先看你这台机器的情况选。

## 先判断你有哪种条件

| 条件 | 走哪条 |
|---|---|
| 有云服务器（公网 IP）+ 域名 | **A. VPS + Caddy**，最稳，推荐长期用 |
| 只有本机，没有公网 IP | **B. Cloudflare Tunnel**，不用买服务器 |
| 本机在校园网/公司网内 | 先看 [写在最后](#写在最后关于本机直接对外) ，通常只能走 B |

> 判断方法：本机 `ipconfig` 看到的是 `10.x` / `192.168.x` / `172.16-31.x`，就是没有公网 IP，外网连不进来。

**选之前先知道一件事**：B 方案的 Cloudflare 层会缓冲 SSE，网关已经做了自动适配（每 10 秒一轮连接，详见 [B 方案第 6 步](#6-sse-无需再手配-cloudflare-规则网关已自动处理)），代价是刷新延迟约 10 秒。A 方案没有这一层，SSE 即时可用，不需要任何适配。


---

## A. 云服务器 + Caddy（推荐）

### 1. 准备

- 一台 Linux 服务器（1 核 1G 起步，每个用户实例常驻约 200–400MB 内存）
- 域名 A 记录指向服务器 IP
- 安全组放行 `80`、`443`；**不要**放行 `8080`（网关只给本机的反代用）

### 2. 传代码并跑一键脚本

```bash
# 本地打包（排除 node_modules、数据目录）
tar --exclude=node_modules --exclude=data --exclude=data-users \
    --exclude=logs-users --exclude=work --exclude=output \
    -czf cw.tar.gz -C /path/to crazywaterworld

scp cw.tar.gz root@你的服务器:/tmp/
ssh root@你的服务器
tar -xzf /tmp/cw.tar.gz -C /opt
sudo bash /opt/crazywaterworld/hub/deploy/install.sh /opt/crazywaterworld
```

脚本会做：建 `cw` 系统账号 → 同步代码 → `npm ci` + 构建前端 → 设权限 → 装 systemd 服务。

### 3. 建第一个用户并启动

```bash
sudo -u cw node /opt/crazywaterworld/hub/admin.mjs add alice --name 朋友A
sudo systemctl start cw-hub
sudo systemctl status cw-hub
```

先确认本机能通：

```bash
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8080/__login
# 期望 200
```

### 4. 上 Caddy

```bash
apt-get install -y caddy
cp /opt/crazywaterworld/hub/deploy/Caddyfile /etc/caddy/Caddyfile
```

编辑 `/etc/caddy/Caddyfile`，把两处 `cw.example.com` 和 `admin@example.com` 改成你自己的：

```bash
sed -i 's/cw\.example\.com/你的域名/g; s/admin@example\.com/你的邮箱/g' /etc/caddy/Caddyfile
systemctl reload caddy
```

Caddy 会自动申请 Let's Encrypt 证书。等 10 秒：

```bash
curl -sI https://你的域名/__login | head -1
# 期望 HTTP/2 200
```

### 5. 确认安全 Cookie

`cw-hub.service` 里已经设了 `CW_HUB_SECURE_COOKIE=1`，走 HTTPS 后才允许登录。
如果登录页报「服务已要求 HTTPS」，说明反代没把 `X-Forwarded-Proto` 传过来 —— Caddyfile 里已经配了，检查是否生效。

### 6. 如果偏好 Nginx

```bash
apt-get install -y nginx certbot python3-certbot-nginx
cp /opt/crazywaterworld/hub/deploy/nginx.conf /etc/nginx/conf.d/cw.conf
sed -i 's/cw\.example\.com/你的域名/g' /etc/nginx/conf.d/cw.conf
certbot --nginx -d 你的域名
nginx -t && systemctl reload nginx
```

Nginx 版最关键的是 `/api/events` 那个 location 里的 `proxy_buffering off`，
少了它控制台会变成几十秒才刷一次。

---

## B. Cloudflare Tunnel（没有公网 IP 时）

原理：本机主动向外建立长连接，Cloudflare 把请求转进来。**不需要公网 IP，不需要开端口。**

### 前提

一个域名，且已托管到 Cloudflare（免费版够用）。

### 1. 安装 cloudflared

```bash
# Debian / Ubuntu
curl -L https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64.deb -o cf.deb
dpkg -i cf.deb

# 或者直接下二进制
curl -L https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 \
  -o /usr/local/bin/cloudflared && chmod +x /usr/local/bin/cloudflared
```

> Windows 上就是 `cloudflared-windows-amd64.exe`，用法相同。国内下 GitHub Release 可能很慢，建议先在本机用其它网络下好再传上去。

### 2. 建隧道

```bash
cloudflared tunnel login          # 浏览器授权你的域名
cloudflared tunnel create cw      # 记下输出的 TUNNEL_ID
cloudflared tunnel route dns cw cw.example.com
```

### 3. 配置

```bash
mkdir -p /etc/cloudflared
# 凭据文件：~/.cloudflared/<TUNNEL_ID>.json
cp ~/.cloudflared/<TUNNEL_ID>.json /etc/cloudflared/
cp /opt/crazywaterworld/hub/deploy/cloudflared-config.yml /etc/cloudflared/config.yml
sed -i 's/TUNNEL_ID/<你的ID>/g; s/cw\.example\.com/你的域名/g' /etc/cloudflared/config.yml
```

### 4. 装成服务

```bash
cloudflared --config /etc/cloudflared/config.yml service install
systemctl enable --now cloudflared
systemctl status cloudflared
```

### 5. 验证

```bash
curl -sI https://你的域名/__login | head -1
```

隧道模式也要开 `CW_HUB_SECURE_COOKIE=1`（`cw-hub.service` 里默认已开），因为 Cloudflare 到你这端是 HTTPS 访问，`X-Forwarded-Proto` 会是 `https`。

### 6. SSE 无需再手配 Cloudflare 规则（网关已自动处理）

Cloudflare 会把 `text/event-stream` 的响应体**攒到连接关闭才一次性下发**。这不是缓存问题，加「绕过缓存」规则解决不了。实测证据：

| 场景 | 结果 |
|---|---|
| 直连实例 / 直连网关 | 正常，50 秒内收到事件 + 心跳 |
| 经 Cloudflare 隧道，客户端主动断开 | **0 字节**（缓冲的内容被丢弃） |
| 经 Cloudflare 隧道，**服务端主动关闭连接** | 缓冲的 312 字节一次性全部到达 |
| 极简 20 行 SSE 服务（排除本项目因素） | 同样 0 字节，同样在服务端关闭时才下发 |

所以网关做了自动适配：**认出请求来自 Cloudflare 时**（依据 `cf-ray` / `cf-connecting-ip` 头），每 10 秒主动结束一轮 SSE 连接，并在开头下发 `retry: 500` 让浏览器 EventSource 0.5 秒后重连。缓冲的内容就在关闭瞬间送达。

实测结果：35 秒内 4 轮重连、3 条事件、**0 重复**（实例支持 `Last-Event-ID` 断点续传，重连不会重放）。

代价是**实时性从「即时」降到「最长约 10.5 秒」**。对挂机看板够用，对调试不够 —— 本机直连不受影响，仍是即时推送。

不想要这个行为时可以覆盖：

```powershell
$env:CW_HUB_SSE_CYCLE_MS = "0"      # 强制关闭（换到不缓冲的线路时用）
$env:CW_HUB_SSE_CYCLE_MS = "5000"   # 改成 5 秒一轮，延迟更小、连接更频繁
```

> 顺带说明：`trycloudflare.com` 免账号临时隧道同样是这个行为，所以临时隧道也能正常用来看控制台了，只是延迟约 10 秒。

### 7. 验证 SSE 是否真的通了

```bash
# 先登录拿 cookie
curl -s -c /tmp/c.txt -o /dev/null -X POST \
  -d "username=alice&password=你的密码" https://你的域名/__login

# 观察 25 秒
timeout 25 curl -sN -b /tmp/c.txt https://你的域名/api/events
```

正确的现象是：**开头出现 `retry: 500`，大约每 10 秒涌出一批事件**，而不是持续逐条流入。如果 25 秒内一个字节都没有，检查反向代理是否改写了 `Content-Type`（必须是 `text/event-stream`）。

### 其他注意点

**Cloudflare 有 100 秒空闲超时。** 网关内置每 20 秒一次的 SSE 心跳保活，不会因空闲被掐断。

### 如果页面始终不刷新

按这个顺序排查：

1. 用上面的命令确认 `/api/events` 有数据。有数据但页面不动 → 前端问题（看浏览器 Console 报错）
2. 有 `retry: 500` 但长时间只有一批数据 → 实例侧没产生新事件，不是链路问题
3. 想彻底消除 10 秒延迟 → 换 VPS + Caddy，没有 CDN 层，SSE 天然即时

---

## 部署后自检清单

```bash
# 1. 服务活着
systemctl status cw-hub

# 2. 本机端口通
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8080/__login

# 3. 外网 HTTPS 通
curl -sI https://你的域名/__login | head -1

# 4. 未登录被拦
curl -s -o /dev/null -w '%{http_code}\n' https://你的域名/api/accounts
# 期望 303

# 5. SSE 不被缓冲（能看到 ': keepalive' 就是对的）
timeout 25 curl -sN -b "cw_session=<登录后的cookie>" https://你的域名/api/events | head -5
```

第 5 条如果半分钟看不到任何输出，说明反代的缓冲没关干净。

---

## 写在最后：关于本机直接对外

当前这台机器是 `10.137.39.3`，属于私有网段，**外网无法直接访问**。所以：

- 装 Nginx/Caddy 在这台机器上，只能让**同一内网的其他设备**访问（`http://10.137.39.3:8080`）
- 要在公网打开，必须走 B 方案（Cloudflare Tunnel）或把服务挪到有公网 IP 的服务器（A 方案）

另外校园网/企业网通常限制入站，且长时间跑连接可能被策略中断，长期挂机服务建议放在云服务器上。

## 运维速查

| 需求 | 命令 |
|---|---|
| 看网关日志 | `journalctl -u cw-hub -f` |
| 看某用户实例日志 | `tail -f /opt/crazywaterworld/logs-users/<用户名>.log` |
| 加用户 | `sudo -u cw node /opt/crazywaterworld/hub/admin.mjs add 名字 --name 显示名` |
| 改密码 | `sudo -u cw node /opt/crazywaterworld/hub/admin.mjs passwd 名字` |
| 停用某人 | `sudo -u cw node /opt/crazywaterworld/hub/admin.mjs disable 名字` |
| 重启网关 | `systemctl restart cw-hub`（会连带停掉并重拉所有实例） |
| 更新代码 | 重新 rsync 后 `npm ci && npm run build:ui && systemctl restart cw-hub` |

---

## 附：本机 Windows 的实际部署（2026-12-02 已完成）

| 项 | 值 |
|---|---|
| 域名 | `xiaotutu.top`（阿里云注册，2027-12-02 到期） |
| DNS 托管 | Cloudflare（`adel.ns.cloudflare.com` / `carter.ns.cloudflare.com`） |
| 隧道名 / ID | `cw` / `06aeadbf-8d0b-4bd2-9fa0-d17cb77fc611` |
| 隧道配置 | `C:\Users\wang8\.cloudflared\config.yml` |
| 凭据 | `C:\Users\wang8\.cloudflared\cert.pem`、`06aeadbf-….json` |
| 网关地址 | `http://127.0.0.1:8080`（`node hub/main.mjs`） |
| DNS 记录 | `xiaotutu.top` CNAME → `06aeadbf-….cfargotunnel.com`（Proxied） |

启动隧道（不需要管理员权限）：

```powershell
# 方式一：双击
C:\Users\wang8\.cloudflared\run-tunnel.cmd

# 方式二：命令行（前台，关掉窗口就断）
& '<仓库路径>\hub\bin\cloudflared.exe' --config 'C:\Users\wang8\.cloudflared\config.yml' tunnel run
```

安装成开机自启服务（**需要管理员** PowerShell）：

```powershell
& '<仓库路径>\hub\bin\cloudflared.exe' --config 'C:\Users\wang8\.cloudflared\config.yml' service install
Start-Service cloudflared
```

> ⚠️ **实测结论（2026-12-02）：这台机器上服务方式不可用。**
> 服务以 LocalSystem 运行，`os.UserHomeDir()` 拿不到 SCP 环境里的主目录，cloudflared 解析不到
> `C:\Windows\System32\config\systemprofile\.cloudflared\config.yml`（文件确实已复制到位），
> 启动即以 `requires the ID or name of the tunnel` 退出，系统日志持续报 7031「意外终止」。
> 已卸载服务。替代方案是下面的用户级守护脚本；若坚持服务化，需改用 token 托管
> （`service install <TOKEN>`，但入站规则要放到 Zero Trust 面板，需要绑卡）。

### 本机实际采用：用户级守护脚本

| 文件 | 作用 |
|---|---|
| `C:\Users\wang8\.cloudflared\cw-keepalive.cmd` | 每 60 秒检查：8080 没监听就起网关，`cloudflared.exe` 进程不在就起隧道；日志 `keepalive.log` |
| `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\cw-hub-autostart.cmd` | 登录时最小化启动上面的守护脚本 |
| `C:\Users\wang8\.cloudflared\node.exe` | 独立的 node 副本，避免 WorkBuddy 升级后路径失效 |

关闭守护：直接关掉那个最小化的 cmd 窗口。

### 本机更新代码（无需重启网关）

代码就在仓库目录里直接生效，改完 `src/` 后只需让各用户实例重新加载：

1. 网关（`hub/main.mjs`）会把每个用户的 `src/app.mjs` 作为子进程托管，实例退出后约 5 秒自动用新代码拉起。
2. 找到网关 PID 的子进程（`Win32_Process` 中 `ParentProcessId` 为网关 PID 且命令行含 `src\app.mjs`），逐个 `Stop-Process -Force`，等日志 `logs-users/<用户>.log` 出现新的「启动 <用户> 于端口 N」即可。
3. 验证：`POST http://127.0.0.1:<端口>/api/homeland/order/auto`（不带 confirm）应返回 `自动合成会消耗体力并提交订单，需要先确认`。
4. **不要直接杀网关**：Windows 上强杀父进程不会带走子进程，旧实例会变成孤儿继续占着 17400+ 端口和游戏连接，新网关只能另选端口导致同一账号双开。

只改 `src/homeland-page.html` 时不需要重启（按 mtime 缓存）；改 `homeland.mjs` / `server.mjs` / `loop.mjs` 等必须重启实例。


验证：

```powershell
# 隧道是否有活动连接
& '<仓库路径>\hub\bin\cloudflared.exe' tunnel info cw

# 经公网访问
curl.exe -sI https://xiaotutu.top/__login
```

注意：`service install` 必须管理员，普通权限会报 `Access is denied`；没装服务时隧道进程退出即断线，需要重跑 `run-tunnel.cmd`。
