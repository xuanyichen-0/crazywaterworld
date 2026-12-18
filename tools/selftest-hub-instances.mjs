// 实例管理（hub/instances.mjs）回归：就绪探测、并发懒启动、超时半死实例、重启预算衰减。
// 用一个临时的假 src/app.mjs 当后端进程，端口与数据目录全部隔离，不碰线上 17400+ 实例。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInstanceManager, waitReady } from '../hub/instances.mjs';

// 工具会话注入的 NODE_OPTIONS 会经 process.env 传给被 spawn 的假后端。
delete process.env.NODE_OPTIONS;
delete process.env.ELECTRON_RUN_AS_NODE;

let passed = 0, total = 0;
const test = async (name, work) => { total++; await work(); passed++; console.log('通过：' + name); };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(20);
  }
  return predicate();
}

const APP_HEADER = `import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
const port = Number(process.env.CW_PORT);
const dir = process.env.CW_DATA_DIR;
fs.mkdirSync(dir, { recursive: true });
fs.appendFileSync(path.join(dir, 'spawns.log'), process.pid + '\\n');
const serve = () => http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><html><body>ok</body></html>');
}).listen(port, '127.0.0.1');
`;

const MODES = {
  healthy: 'serve();',
  delayed: 'setTimeout(serve, 250);',
  hang: 'setInterval(() => {}, 1000);',
  'stable-exit': 'serve(); setTimeout(() => process.exit(3), 250);',
  crash: 'setTimeout(() => process.exit(4), 20);',
};

function reservePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

async function makeManager(mode, overrides = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-instances-selftest-'));
  const rootDir = path.join(tmp, 'root');
  const usersRoot = path.join(tmp, 'data');
  const logRoot = path.join(tmp, 'logs');
  fs.mkdirSync(path.join(rootDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(rootDir, 'src', 'app.mjs'), APP_HEADER + MODES[mode]);
  // 给假用户一个确定的空闲高位端口，避免 pickPort 落到线上实例区间。
  const port = await reservePort();
  const users = { get: name => name === 'alice' ? { username: name, enabled: true, port } : null };
  const manager = createInstanceManager({ rootDir, usersRoot, logRoot, users, ...overrides });
  const spawnFile = path.join(usersRoot, 'alice', 'spawns.log');
  const logFile = path.join(logRoot, 'alice.log');
  return {
    manager,
    tmp,
    port,
    spawns: () => fs.existsSync(spawnFile) ? fs.readFileSync(spawnFile, 'utf8').trim().split('\n').filter(Boolean).length : 0,
    log: () => fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '',
  };
}

async function withManager(mode, overrides, work) {
  const env = await makeManager(mode, overrides);
  try { return await work(env); }
  finally {
    await env.manager.stopAll();
    fs.rmSync(env.tmp, { recursive: true, force: true });
  }
}

await test('waitReady 每次探测都释放响应体（含非 2xx）', async () => {
  let cancelled = 0, calls = 0;
  const responses = [
    { ok: false, body: { cancel: async () => { cancelled++; } } },
    { ok: true, body: { cancel: async () => { cancelled++; } } },
  ];
  const ok = await waitReady(1, 1000, {
    pollIntervalMs: 1,
    fetchImpl: async () => responses[calls++] ?? responses[1],
  });
  assert.equal(ok, true);
  assert.equal(calls, 2);
  assert.equal(cancelled, 2, '2xx 与非 2xx 都必须 cancel，不能悬挂 undici 流');
});

await test('waitReady 探测超时返回 false 而不是一直挂着', async () => {
  let calls = 0;
  const ok = await waitReady(1, 60, {
    pollIntervalMs: 5,
    fetchImpl: async () => { calls++; return { ok: false, body: { cancel: async () => {} } }; },
  });
  assert.equal(ok, false);
  assert.ok(calls >= 2, '应周期性重试');
});

await test('健康实例：ensure 返回端口，state/portOf/activeUsers 一致', async () => {
  await withManager('healthy', { readyTimeoutMs: 2000, pollIntervalMs: 20 }, async env => {
    const port = await env.manager.ensure('alice');
    assert.equal(port, env.port);
    assert.equal(env.manager.portOf('alice'), env.port);
    assert.equal(env.manager.state('alice').status, 'running');
    assert.ok(env.manager.state('alice').pid > 0);
    assert.deepEqual(env.manager.activeUsers(), ['alice']);
    assert.equal(env.spawns(), 1);
    assert.equal(await env.manager.ensure('alice'), env.port, '已就绪时不应再启动');
    assert.equal(env.spawns(), 1);
  });
});

await test('并发 ensure/start 共享同一次启动，不会重复 spawn', async () => {
  await withManager('delayed', { readyTimeoutMs: 3000, pollIntervalMs: 20 }, async env => {
    const ports = await Promise.all([
      env.manager.ensure('alice'),
      env.manager.ensure('alice'),
      env.manager.ensure('alice'),
    ]);
    assert.deepEqual(ports, [env.port, env.port, env.port]);
    assert.equal(env.spawns(), 1, '并发调用只能拉起一个进程');
    assert.equal(env.manager.state('alice').status, 'running');
  });
});

await test('未就绪实例的端口不对外暴露（半死实例不得被代理）', async () => {
  await withManager('delayed', { readyTimeoutMs: 3000, pollIntervalMs: 20 }, async env => {
    const pending = env.manager.ensure('alice');
    await sleep(60);
    assert.equal(env.manager.portOf('alice'), null, 'starting 状态必须返回 null');
    assert.notEqual(env.manager.state('alice').status, 'running');
    assert.equal(await pending, env.port);
    assert.equal(env.manager.portOf('alice'), env.port, '就绪后才暴露端口');
  });
});

await test('启动超时：ensure 明确抛错并终止半死实例，不再退回 portOf', async () => {
  await withManager('hang', {
    readyTimeoutMs: 300, pollIntervalMs: 20, restartDelayMs: 50, maxRestarts: 0,
  }, async env => {
    await assert.rejects(() => env.manager.ensure('alice'), /未就绪/);
    assert.equal(env.manager.portOf('alice'), null);
    assert.notEqual(env.manager.state('alice').status, 'running');
    assert.match(env.log(), /终止半死实例/);
    await waitFor(() => env.log().includes('进程退出'), 2000);
    assert.match(env.log(), /进程退出/);
    assert.equal(env.spawns(), 1, '预算为 0 时不应再次拉起');
  });
});

await test('稳定运行后崩溃会重置重启预算，不再永久停止自动拉起', async () => {
  await withManager('stable-exit', {
    readyTimeoutMs: 1500, pollIntervalMs: 20, restartDelayMs: 40,
    maxRestarts: 2, restartDecayMs: 100,
  }, async env => {
    assert.equal(await env.manager.ensure('alice'), env.port);
    assert.ok(await waitFor(() => env.spawns() >= 4, 4000), '稳定运行后应能反复自动拉起，不受累计 2 次上限限制');
    assert.match(env.log(), /重启预算已重置/);
    assert.ok(env.manager.state('alice').restarts <= 1, '每次重置后预算只消耗 1');
  });
});

await test('崩溃风暴仍受 maxRestarts 上限保护', async () => {
  await withManager('crash', {
    readyTimeoutMs: 120, pollIntervalMs: 10, restartDelayMs: 20,
    maxRestarts: 2, restartDecayMs: 600_000,
  }, async env => {
    await assert.rejects(() => env.manager.ensure('alice'), /未就绪/);
    await sleep(400);
    assert.ok(env.spawns() <= 3, `连续崩溃不应超过初次 + 2 次重启，实际 ${env.spawns()}`);
    assert.match(env.log(), /已达最大重启次数/);
  });
});

await test('stop 后端口与状态立即回收', async () => {
  await withManager('healthy', { readyTimeoutMs: 2000, pollIntervalMs: 20 }, async env => {
    await env.manager.ensure('alice');
    const stopped = await env.manager.stop('alice');
    assert.equal(stopped.status, 'stopped');
    assert.equal(env.manager.portOf('alice'), null);
    assert.deepEqual(env.manager.activeUsers(), []);
    await env.manager.stopAll();
  });
});

console.log(`实例管理回归测试 ${passed}/${total} 通过`);
