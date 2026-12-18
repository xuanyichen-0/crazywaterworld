# 多用户网关

把单机的挂机控制台变成「一个入口、各自独立」的小范围共享服务，给几个朋友用。

**设计原则：不改原项目一行代码。** 每个用户跑一个独立的后端实例，网关只负责识别身份、把请求转发到他自己的实例。原项目本来就支持 `CW_DATA_DIR` 和 `CW_PORT`，这里只是把它们用起来。

## 架构

```
朋友浏览器 ──HTTPS──> 网关 :8080
                       │  会话 Cookie → 用户名
                       ├─> 实例 A  127.0.0.1:17400   data-users/alice/
                       ├─> 实例 B  127.0.0.1:17401   data-users/bob/
                       └─> 实例 C  127.0.0.1:17402   data-users/carol/
```

- 实例只监听 `127.0.0.1`，外网无法绕过网关直连
- 每个实例独立数据目录，账号、设置、日志、聊天归档全部互不可见
- 实例**首次登录才启动**，闲置用户不占内存；进程崩了会自动重启（最多 5 次）

## 快速开始

```bash
# 1. 添加朋友（不给密码会自动生成一个，只显示一次）
node hub/admin.mjs add alice --name 朋友A

# 2. 启动网关
node hub/main.mjs

# 3. 把地址和密码发给朋友
#    http://<你的机器地址>:8080
```

朋友打开地址 → 登录 → 看到的是**他自己的控制台**，里面没有任何账号。

## 朋友怎么把自己的游戏号加进去

登录后在他的控制台里直接操作，两种方式：

- **手机号登录**（推荐）：账号页 → 手机号 → 密码或短信验证码 → 选角色。全程在网页完成，不需要装微信客户端。
- **导入备份**：如果他在自己电脑上已经用这个工具跑过，可以用「导出账号备份」再在网页上「导入」。

## 运维命令

```bash
node hub/admin.mjs list                  # 列出所有用户
node hub/admin.mjs add <用户名> --name 显示名 [--note 备注]
node hub/admin.mjs passwd <用户名>        # 重置密码（同样只显示一次）
node hub/admin.mjs disable <用户名>       # 停用：已登录会话立刻失效，实例 1 分钟内自动停
node hub/admin.mjs enable <用户名>
node hub/admin.mjs rm <用户名>            # 数据目录会保留，便于事后备份
```

改密码、停用都**不需要重启网关**，网关按文件时间戳自动重载用户表。

## 配置

复制 `config.example.json` 为 `config.json`：

```json
{
  "host": "0.0.0.0",
  "port": 8080,
  "secureCookie": false,
  "prewarm": []
}
```

| 字段 | 说明 |
|---|---|
| `host` | `0.0.0.0` 对外，`127.0.0.1` 只本机（配合反代用） |
| `port` | 网关端口 |
| `secureCookie` | 走 HTTPS 后必须设为 `true`，否则 Cookie 会在明文里裸奔 |
| `prewarm` | 开机就拉起的用户名，其余按需启动 |

也可以用环境变量临时覆盖：`CW_HUB_PORT`、`CW_HUB_HOST`、`CW_HUB_SECURE_COOKIE=1`。

## 公网部署（必须做，否则别开）

默认 Listen 在 `0.0.0.0` 但只有 HTTP，**密码会在网络上明文传输**。上线前必须套一层 HTTPS。

**Caddy**（自动申请证书，最省事）：

```
cw.example.com {
    reverse_proxy 127.0.0.1:8080 {
        flush_interval -1
    }
}
```

**Nginx**：

```nginx
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;        # SSE 必须关缓冲，否则页面不实时刷新
    proxy_read_timeout 3600s;
}
```

两边都要注意 **SSE 不能缓冲**（`flush_interval -1` / `proxy_buffering off`），否则控制台会变成「等半天才刷一次」。

配好后把 `config.json` 的 `secureCookie` 改成 `true`。

守护进程用 pm2：

```bash
pm2 start hub/main.mjs --name cw-hub
pm2 save && pm2 startup
```

## 安全边界（务必读完）

这是给**几个熟人**用的方案，不是公开 SaaS。它的安全前提是：

1. **服务器只有你一个人能登录。** 实例监听 `127.0.0.1`，同机器上的其他系统用户可以直接访问 17400+ 端口，绕过登录。
2. **网关进程能看到所有人的游戏凭据。** 每个 `data-users/<用户名>/accounts.json` 里存的是能直接登录游戏的 token。你作为运维者天然能读到，朋友必须接受这一点。目录权限已是 600，但 root/你的账号仍可读。
3. **同一台机器出网，所有号共用你的 IP。** 微信小游戏风控按 IP + 设备指纹识别，号一多容易被判工作室。给朋友用建议控制在个位数。
4. **同一个微信号不能同时挂两处。** 如果朋友用的微信和你本机主实例是同一个 openId，两边会互相踢下线（控制台会提示「账号在别处登录」）。
5. **别公开注册。** 没有注册入口是刻意的，用户只能由你用命令行创建。

## 日志与排错

- 每个实例的输出：`logs-users/<用户名>.log`
- 网关本身输出到当前终端（用 pm2 时会进 pm2 日志）
- 某个朋友说打不开：先看 `logs-users/<他>.log` 有没有「控制台已启动」
- `curl -s -b <cookie> http://127.0.0.1:8080/__whoami` 可以查当前会话对应的实例状态

## 文件说明

| 文件 | 作用 |
|---|---|
| `main.mjs` | 入口：读配置、起网关、预热实例、优雅关闭 |
| `gateway.mjs` | 登录页、会话 Cookie、反向代理（含 SSE 透传） |
| `instances.mjs` | 按用户启动/停止/重启后端实例，端口分配与健康检查 |
| `users.mjs` | 用户表读写，scrypt 口令哈希，按 mtime 热重载 |
| `admin.mjs` | 管理命令行 |

`users.json`、`sessions.json`、`data-users/`、`logs-users/` 都已在 `.gitignore` 里，不会进版本库。
