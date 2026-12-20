// 多用户网关入口：一条命令拉起网关，按用户各自开一个隔离实例。
import fs from 'node:fs';
import path from 'node:path';
import { createGateway } from './gateway.mjs';
import { createInstanceManager } from './instances.mjs';
import { createUserStore } from './users.mjs';
import { createRegistration } from './registration.mjs';

const hubDir = import.meta.dirname;
const rootDir = path.resolve(hubDir, '..');

const paths = {
  users: path.join(hubDir, 'users.json'),
  sessions: path.join(hubDir, 'sessions.json'),
  config: path.join(hubDir, 'config.json'),
  invites: path.join(hubDir, 'invite-codes.json'),
  announcements: path.join(hubDir, 'announcements.json'),
  dataRoot: path.join(rootDir, 'data-users'),
  logRoot: path.join(rootDir, 'logs-users'),
};

function loadConfig() {
  const defaults = { host: '0.0.0.0', port: 8080, secureCookie: false, prewarm: [] };
  let file = {};
  if (fs.existsSync(paths.config)) {
    try {
      file = JSON.parse(fs.readFileSync(paths.config, 'utf8'));
    } catch (error) {
      throw new Error(`config.json 解析失败：${error.message}`);
    }
  }
  const config = { ...defaults, ...file };
  // 环境变量优先，方便临时改端口或在本机调试。
  if (process.env.CW_HUB_PORT) config.port = Number(process.env.CW_HUB_PORT);
  if (process.env.CW_HUB_HOST) config.host = process.env.CW_HUB_HOST;
  if (process.env.CW_HUB_SECURE_COOKIE === '1') config.secureCookie = true;
  return config;
}

async function main() {
  const config = loadConfig();
  const users = createUserStore(paths.users);

  if (!users.list().length) {
    console.error('还没有任何用户，先添加一个：');
    console.error('  node hub/admin.mjs add alice --name 朋友A');
    process.exitCode = 1;
    return;
  }

  const instances = createInstanceManager({
    rootDir,
    usersRoot: paths.dataRoot,
    logRoot: paths.logRoot,
    users,
  });

  const registration = createRegistration(paths.invites, users,
    { defaultDays: Number(config.registration?.days) || 365 });
  let announcement = null;
  if (fs.existsSync(paths.announcements)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(paths.announcements, 'utf8'));
      // 多版本分组优先；旧的单组 {title,date,items} 也能直接用。
      if (Array.isArray(parsed.releases) && parsed.releases.length) announcement = parsed;
      else if (Array.isArray(parsed.items) && parsed.items.length) announcement = parsed;
    } catch (error) {
      console.error(`更新说明读取失败：${error.message}`);
    }
  }

  const gateway = createGateway({
    users,
    instances,
    host: config.host,
    port: config.port,
    sessionFile: paths.sessions,
    secureCookie: Boolean(config.secureCookie),
    registration,
    announcement,
    brand: config.brand ?? undefined,
  });

  let url = '';
  await gateway.listen(address => {
    url = address;
  });
  console.log(`多用户网关已启动 ${url}`);
  console.log(`用户 ${users.list().length} 个：${users.list().map(user => user.username).join(', ')}`);
  console.log(`登录页 ${url}/__login`);

  if (config.host === '0.0.0.0' && !config.secureCookie) {
    console.log('');
    console.log('注意：当前监听所有网卡但未启用 HTTPS Cookie。公网使用请务必经反向代理加证书，');
    console.log('     并在 config.json 里把 secureCookie 设为 true。');
  }

  // 预热名单里的用户开机即拉起，其余用户首次登录时才启动。
  const prewarm = (config.prewarm ?? []).filter(name => users.has(name));
  for (const name of prewarm) {
    instances.start(name).then(state => {
      console.log(`预热 ${name}：${state.status} @ ${state.port}`);
    }).catch(error => {
      console.error(`预热 ${name} 失败：${error.message}`);
    });
  }

  // 巡检：被停用或删除的用户，实例应立刻退出，避免白占内存。
  const reaper = setInterval(() => {
    for (const username of instances.activeUsers()) {
      const record = users.get(username);
      if (!record || !record.enabled) {
        console.log(`用户 ${username} 已${record ? '停用' : '删除'}，正在停止其实例`);
        instances.stop(username).catch(() => {});
      }
    }
  }, 60_000);
  reaper.unref();

  let closing = false;
  const shutdown = async signal => {
    if (closing) return;
    closing = true;
    clearInterval(reaper);
    console.log(`\n收到 ${signal}，正在关闭所有实例…`);
    await gateway.close();
    await instances.stopAll();
    console.log('已全部关闭');
    process.exit(0);
  };
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void shutdown(signal); });
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
