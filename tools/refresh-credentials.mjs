#!/usr/bin/env node
// 每日自动重采登录凭证。
// LoginRequest.eworldParams.{token,sign,timestamp} 是采集时刻的快照，服务器以
// "timestamp expired"（LoginResponse.result=2）拒绝过期凭证。本脚本走项目已有的
// 「APP 账号密码 -> 业务登录 -> 新凭证」链路重新签发，并按 openId 写回各用户目录
// 的 accounts.json，不需要扫码或抓包。
//
// 用法：
//   node tools/refresh-credentials.mjs              # 刷新超过 maxAgeHours 的 phone 凭证
//   node tools/refresh-credentials.mjs --dry-run    # 只体检、不联网、不写文件
//   node tools/refresh-credentials.mjs --force      # 忽略年龄，全部重采
//
// 配置：tools/refresh-credentials.local.json（已 gitignore，绝不打印或提交）
//   { "maxAgeHours": 24, "users": [], "accounts": [{"account":"...","password":"..."}] }
import fs from 'node:fs';
import path from 'node:path';
import { refreshProfileLogin } from '../src/accounts.mjs';
import { withFileLock } from '../src/json-store.mjs';
import { createPhoneLogin, loadDeviceProfile } from '../src/phone-login.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const TOOLS = import.meta.dirname;
const CONFIG_PATH = path.join(TOOLS, 'refresh-credentials.local.json');
const EXAMPLE_PATH = path.join(TOOLS, 'refresh-credentials.example.json');
const USERS_DIR = path.join(ROOT, 'data-users');
const MAIN_DEVICE = path.join(ROOT, 'data', 'ewan-device.json');
const LOG_PATH = path.join(ROOT, 'logs-hub', 'refresh-credentials.log');
const DEFAULT_MAX_AGE_HOURS = 24;

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const force = args.includes('--force');

function log(line) {
  const text = `[${new Date().toISOString()}] ${line}`;
  console.log(text);
  try {
    fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true });
    fs.appendFileSync(LOG_PATH, `${text}\n`);
  } catch { /* 日志写不进去不能影响刷新本身 */ }
}

// protobufjs 在无 Long 库时把 int64 解成 {low, high, unsigned}。
function timestampOf(profile) {
  const value = profile?.login?.eworldParams?.timestamp;
  if (value && typeof value === 'object' && Number.isFinite(value.low)) {
    return (value.high || 0) * 4294967296 + (value.low >>> 0);
  }
  const numeric = Number(value);
  if (Number.isSafeInteger(numeric) && numeric > 0) return numeric < 1e12 ? numeric * 1000 : numeric;
  const parsed = Date.parse(profile?.capturedAt || '');
  return Number.isFinite(parsed) ? parsed : 0;
}

function ageHours(profile, now) {
  const captured = timestampOf(profile);
  return captured ? (now - captured) / 3600000 : Infinity;
}

const mask = text => {
  const value = String(text ?? '');
  return value.length <= 4 ? '*'.repeat(value.length) : `${value.slice(0, 2)}****${value.slice(-2)}`;
};
const shortId = value => String(value ?? '').slice(-6) || '?';

function readConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    throw new Error(`缺少配置文件 ${CONFIG_PATH}；请复制 ${EXAMPLE_PATH} 并填入 APP 账号密码`);
  }
  let config;
  try { config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); }
  catch (error) { throw new Error(`配置文件格式错误：${error.message}`); }
  const maxAgeHours = Number(config.maxAgeHours ?? DEFAULT_MAX_AGE_HOURS);
  if (!Number.isFinite(maxAgeHours) || maxAgeHours < 1 || maxAgeHours > 24 * 30) {
    throw new Error('maxAgeHours 必须是 1 到 720 之间的数字');
  }
  const accounts = Array.isArray(config.accounts) ? config.accounts : [];
  for (const item of accounts) {
    if (typeof item?.account !== 'string' || !item.account.trim()
      || typeof item?.password !== 'string' || !item.password) {
      throw new Error('accounts 每项都需要非空的 account 与 password 字符串');
    }
  }
  if (!accounts.length) throw new Error('accounts 为空；请填入至少一个 APP 账号');
  const users = Array.isArray(config.users) ? config.users.map(String) : [];
  return { maxAgeHours, users, accounts };
}

function userStores(config) {
  if (!fs.existsSync(USERS_DIR)) return [];
  return fs.readdirSync(USERS_DIR, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && (!config.users.length || config.users.includes(entry.name)))
    .map(entry => ({ user: entry.name, file: path.join(USERS_DIR, entry.name, 'accounts.json') }))
    .filter(item => fs.existsSync(item.file))
    .sort((a, b) => a.user.localeCompare(b.user));
}

function readStore(file) {
  const store = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(store?.accounts)) throw new Error('accounts 列表缺失或格式错误');
  return store;
}

function writeStore(file, store) {
  const temporary = `${file}.${process.pid}.refresh.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
}

async function issueCredentials(config, device, wantedIds) {
  // 每个用户目录沿用自己原有的设备档案，避免刷新后设备指纹变化。
  const client = createPhoneLogin(device ? { device } : {});
  const issued = new Map();
  const failures = [];
  for (const item of config.accounts) {
    try {
      const result = await client.loginWithPassword(item.account, item.password);
      const game = await client.gameLogin(result);
      const credential = client.credential(game, { account: item.account });
      const id = String(credential.login?.eworldParams?.openId || '');
      if (!id) throw new Error('新凭证缺少 openId');
      if (wantedIds.has(id)) {
        issued.set(id, credential);
        log(`  签发成功 ${mask(item.account)} -> **${shortId(id)}`);
        // 本目录需要的凭证都齐了就不必再向登录服务发请求。
        if ([...wantedIds].every(key => issued.has(key))) break;
      }
    } catch (error) {
      failures.push(`${mask(item.account)}：${error.message || error}`);
      log(`  签发失败 ${mask(item.account)}：${error.message || error}`);
    }
  }
  return { issued, failures };
}

async function main() {
  const config = readConfig();
  const now = Date.now();
  const stores = userStores(config);
  if (!stores.length) throw new Error(`没有找到任何用户账号文件（${USERS_DIR}/*/accounts.json）`);
  log(`=== 开始凭证体检 · ${dryRun ? 'dry-run' : force ? 'force' : 'refresh'} · 阈值 ${config.maxAgeHours} 小时 · ${stores.length} 个用户目录 ===`);

  let refreshed = 0;
  let skipped = 0;
  let writeFailures = 0;
  const manual = [];
  const loginFailures = [];
  const unmatched = [];
  const written = [];

  for (const { user, file } of stores) {
    let store;
    try { store = readStore(file); }
    catch (error) { log(`${user}: 读取失败 ${error.message}`); writeFailures += 1; continue; }
    const stale = store.accounts.filter(profile => profile.source === 'phone' && (force || ageHours(profile, now) >= config.maxAgeHours));
    const others = store.accounts.filter(profile => profile.source !== 'phone' && (force || ageHours(profile, now) >= config.maxAgeHours));
    for (const profile of others) {
      manual.push(`${user}/${profile.label || shortId(profile.login?.eworldParams?.openId)}（来源 ${profile.source}，需扫码或抓包）`);
    }
    if (!stale.length) {
      log(others.length
        ? `${user}: 无可自动刷新的账号（${others.length} 个非密码渠道凭证需人工重采）`
        : `${user}: 无需刷新（${store.accounts.length} 个账号均新鲜）`);
      skipped += store.accounts.length - others.length;
      continue;
    }
    const summary = stale.map(profile => `${profile.label || shortId(profile.login?.eworldParams?.openId)} ${ageHours(profile, now).toFixed(1)}h`).join('、');
    log(`${user}: 待刷新 ${stale.length} 个（${summary}）`);
    if (dryRun) continue;

    const device = loadDeviceProfile(path.join(USERS_DIR, user, 'ewan-device.json')) ?? loadDeviceProfile(MAIN_DEVICE);
    const wantedIds = new Set(stale.map(profile => String(profile.login?.eworldParams?.openId || '')));
    const { issued, failures } = await issueCredentials(config, device, wantedIds);
    loginFailures.push(...failures.map(text => `${user}: ${text}`));
    if (!issued.size) {
      unmatched.push(...stale.map(profile => `${user}/${profile.label || shortId(profile.login?.eworldParams?.openId)}`));
      continue;
    }
    try {
      // 与控制台共用文件锁，读最新内容后再改，避免覆盖实例刚写入的设置。
      const changed = withFileLock(file, () => {
        const fresh = readStore(file);
        let count = 0;
        for (const profile of fresh.accounts) {
          if (profile.source !== 'phone') continue;
          if (!force && ageHours(profile, now) < config.maxAgeHours) continue;
          const id = String(profile.login?.eworldParams?.openId || '');
          const credential = issued.get(id);
          if (!credential) {
            unmatched.push(`${user}/${profile.label || shortId(id)}（openId **${shortId(id)} 无对应 APP 账号）`);
            continue;
          }
          refreshProfileLogin(profile, credential, profile.login.worldId);
          // 采集时的原始登录帧已过期，不能继续沿用。
          profile.loginFrameHex = null;
          count += 1;
        }
        if (count) writeStore(file, fresh);
        return count;
      });
      refreshed += changed;
      if (changed) written.push({ user, file, ids: [...issued.keys()].filter(id => wantedIds.has(id)), since: now });
      log(`${user}: 已写入 ${changed} 份新凭证`);
    } catch (error) {
      writeFailures += 1;
      log(`${user}: 写入失败 ${error.message}`);
    }
  }

  // 运行中的实例内存里仍是旧 store，登录成功或挂机状态变化时可能把文件写回去。
  const overwritten = [];
  for (const item of written) {
    try {
      for (const profile of readStore(item.file).accounts) {
        const id = String(profile.login?.eworldParams?.openId || '');
        if (item.ids.includes(id) && timestampOf(profile) < item.since) {
          overwritten.push(`${item.user}/${profile.label || shortId(id)}`);
        }
      }
    } catch { /* 读不到就交给下一轮体检发现 */ }
  }
  log(`=== 完成 · 刷新 ${refreshed} · 跳过 ${skipped} · 签发失败 ${loginFailures.length} · 写入失败 ${writeFailures} · 需人工 ${manual.length + unmatched.length} ===`);
  if (overwritten.length) log('警告：以下账号的新凭证疑似被运行中的实例覆盖，请重启实例后重跑：\n  ' + [...new Set(overwritten)].join('\n  '));
  if (loginFailures.length) log('签发失败明细：\n  ' + loginFailures.join('\n  '));
  if (unmatched.length) log('未匹配到 APP 账号（仍为旧凭证）：\n  ' + [...new Set(unmatched)].join('\n  '));
  if (manual.length) log('非密码渠道、无法自动刷新：\n  ' + [...new Set(manual)].join('\n  '));
  if (!dryRun && refreshed) log('提示：新凭证对已连接的实例不生效，需重启对应实例或重新连接账号。');
  const needsAttention = loginFailures.length || writeFailures || unmatched.length || manual.length || overwritten.length;
  if (needsAttention && !dryRun) process.exitCode = 1;
}

main().catch(error => {
  log(`脚本中止：${error.message || error}`);
  process.exitCode = 1;
});
