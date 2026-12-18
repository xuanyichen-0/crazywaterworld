// 多用户网关：为每个用户管理一个独立的挂机后端进程。
// 每个实例有独立的 CW_DATA_DIR 与端口，只监听 127.0.0.1，外网只能经网关进入。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const PORT_RANGE = { start: 17400, end: 17600 };
const DEFAULTS = {
  readyTimeoutMs: 60_000,
  restartDelayMs: 5_000,
  maxRestarts: 5,
  // 稳定运行这么久后再崩属于偶发故障，累计的重启预算重新计满。
  restartDecayMs: 10 * 60_000,
  pollIntervalMs: 500,
};

function portFree(port) {
  return new Promise(resolve => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => server.close(() => resolve(true)));
    server.listen(port, '127.0.0.1');
  });
}

async function pickPort(preferred, used) {
  if (preferred && !used.has(preferred) && (await portFree(preferred))) return preferred;
  for (let port = PORT_RANGE.start; port <= PORT_RANGE.end; port += 1) {
    if (used.has(port)) continue;
    if (await portFree(port)) return port;
  }
  throw new Error('没有可用端口，端口区间已占满');
}

// 就绪探测只看状态码；响应体一律立刻丢弃。旧实现每 500ms fetch 一次却从不
// cancel()，最长 60 秒会把上百条 undici 连接与整页缓冲悬挂在网关进程里。
export async function waitReady(port, timeoutMs, { pollIntervalMs = DEFAULTS.pollIntervalMs, fetchImpl = fetch } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let response;
    try {
      response = await fetchImpl(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) });
      if (response.ok) return true;
    } catch {
      // 实例还没起来，继续等
    } finally {
      // 2xx 也会走到这里（try 内 return 不跳过 finally），非 2xx 同样要释放。
      try { await response?.body?.cancel(); } catch { /* 流已关闭 */ }
    }
    await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
  }
  return false;
}

export function createInstanceManager({ rootDir, usersRoot, logRoot, users, ...options }) {
  const config = { ...DEFAULTS, ...options };
  const appEntry = path.join(rootDir, 'src', 'app.mjs');
  const running = new Map();
  // 并发的 ensure()/start()/自动重启共享同一次启动，避免重复拉起进程。
  const starting = new Map();

  function dataDirFor(username) {
    return path.join(usersRoot, username);
  }

  function logFileFor(username) {
    return path.join(logRoot, `${username}.log`);
  }

  function state(username) {
    const entry = running.get(username);
    if (!entry) return { status: 'stopped', port: null, pid: null, restarts: 0, since: null };
    return {
      status: entry.ready ? 'running' : entry.exited ? 'crashed' : 'starting',
      port: entry.port,
      pid: entry.child?.pid ?? null,
      restarts: entry.restarts,
      since: entry.startedAt,
    };
  }

  async function spawnAndWait(username) {
    const existing = running.get(username);
    if (existing && !existing.exited) {
      // launch() 已处理就绪与在途两种情况，走到这里说明状态异常：
      // 宁可明确报错，也不能把未就绪的端口交给网关。
      throw new Error(`${username} 的控制台实例尚未就绪，拒绝重复启动`);
    }

    const user = users.get(username);
    if (!user) throw new Error(`用户 ${username} 不存在`);
    if (!user.enabled) throw new Error(`用户 ${username} 已停用`);

    const used = new Set([...running.values()].map(entry => entry.port).filter(Boolean));
    const port = existing?.port ?? (await pickPort(user.port, used));

    fs.mkdirSync(dataDirFor(username), { recursive: true });
    fs.mkdirSync(logRoot, { recursive: true });

    const out = fs.createWriteStream(logFileFor(username), { flags: 'a' });
    // 日志写入失败不该让网关进程崩掉。
    out.on('error', error => console.error(`实例日志写入失败 ${username}: ${error.message}`));
    out.write(`\n=== ${new Date().toISOString()} 启动 ${username} 于端口 ${port} ===\n`);

    const child = spawn(process.execPath, [appEntry], {
      cwd: rootDir,
      env: {
        ...process.env,
        // 清掉 Electron 相关变量，否则后端可能被当成纯 Node 运行环境处理。
        ELECTRON_RUN_AS_NODE: '',
        CW_DATA_DIR: dataDirFor(username),
        CW_PORT: String(port),
        CW_HOST: '127.0.0.1',
        CW_NO_BROWSER: '1',
        CW_QUIET_START: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    // pipe 默认会在子进程退出时 end() 日志流，之后 exit 回调里的 out.write()
    // 就成了 write-after-end，退出记录丢失、自动重启逻辑也会半途中断。
    child.stdout.pipe(out, { end: false });
    child.stderr.pipe(out, { end: false });

    const entry = {
      port,
      child,
      out,
      ready: false,
      readyAt: null,
      exited: false,
      stopping: false,
      restarts: existing?.restarts ?? 0,
      startedAt: new Date().toISOString(),
    };
    running.set(username, entry);

    child.once('exit', code => {
      entry.exited = true;
      entry.ready = false;
      out.write(`=== ${new Date().toISOString()} 进程退出 code=${code} ===\n`);
      const current = running.get(username);
      if (!current || current.child !== child) return;
      if (entry.stopping) return;
      // 累计上限只用来挡启动风暴：已经稳定跑了足够久，说明不是反复起不来，
      // 预算清零，避免长稳实例偶发崩溃几次后永远不再自动拉起。
      if (entry.readyAt && Date.now() - entry.readyAt >= config.restartDecayMs) {
        entry.restarts = 0;
        out.write('=== 稳定运行足够久，重启预算已重置 ===\n');
      }
      if (entry.restarts >= config.maxRestarts) {
        out.write(`=== 已达最大重启次数 ${config.maxRestarts}，停止自动拉起 ===\n`);
        return;
      }
      entry.restarts += 1;
      const timer = setTimeout(() => {
        if (running.get(username) !== entry) return;
        launch(username).catch(error => out.write(`=== 自动重启失败: ${error.message} ===\n`));
      }, config.restartDelayMs);
      timer.unref?.();
    });

    const ok = await waitReady(port, config.readyTimeoutMs, { pollIntervalMs: config.pollIntervalMs });
    if (!ok) {
      // 进程活着却没就绪 = 半死实例。明确终止并抛错，绝不能让 ensure() 退回
      // portOf() 把请求代理到它上面（旧的首页 60 秒后 503 就是这么来的）。
      out.write(`=== 实例在 ${config.readyTimeoutMs / 1000} 秒内未就绪，终止半死实例 ===\n`);
      if (!entry.exited && !entry.stopping) child.kill('SIGTERM');
      throw new Error(`${username} 的控制台实例在 ${config.readyTimeoutMs / 1000} 秒内未就绪`);
    }
    if (running.get(username) !== entry || entry.exited || entry.stopping) {
      throw new Error(`${username} 的控制台实例在启动期间已停止`);
    }
    entry.ready = true;
    entry.readyAt = Date.now();
    return port;
  }

  function launch(username) {
    const inFlight = starting.get(username);
    if (inFlight) return inFlight;
    const ready = running.get(username);
    if (ready && ready.ready && !ready.exited) return Promise.resolve(ready.port);
    const promise = spawnAndWait(username).finally(() => {
      if (starting.get(username) === promise) starting.delete(username);
    });
    starting.set(username, promise);
    return promise;
  }

  async function start(username) {
    await launch(username);
    return state(username);
  }

  async function stop(username) {
    const entry = running.get(username);
    if (!entry) return state(username);
    entry.stopping = true;
    entry.ready = false;
    const child = entry.child;
    if (child && !entry.exited) {
      child.kill('SIGTERM');
      const deadline = Date.now() + 15_000;
      while (!entry.exited && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 200));
      }
      if (!entry.exited) child.kill('SIGKILL');
    }
    running.delete(username);
    entry.out.end();
    return state(username);
  }

  async function stopAll() {
    await Promise.allSettled([...running.keys()].map(username => stop(username)));
  }

  function portOf(username) {
    const entry = running.get(username);
    return entry && entry.ready && !entry.exited ? entry.port : null;
  }

  function activeUsers() {
    return [...running.keys()];
  }

  // 实例未运行时按需拉起：用户第一次访问自己的控制台才占资源。
  async function ensure(username) {
    const entry = running.get(username);
    if (entry && entry.ready && !entry.exited) return entry.port;
    return launch(username);
  }

  return { start, stop, stopAll, ensure, state, portOf, activeUsers, dataDirFor, logFileFor };
}
