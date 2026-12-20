// 多用户网关：用户表的读写与口令校验。
// 独立于 src/，不改动原挂机工具的任何代码。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

function hashPassword(password, salt = crypto.randomBytes(16)) {
  const hash = crypto.scryptSync(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return { salt: salt.toString('hex'), hash: hash.toString('hex') };
}

function verifyPassword(password, record) {
  if (!record?.salt || !record?.hash) return false;
  const salt = Buffer.from(record.salt, 'hex');
  const expected = Buffer.from(record.hash, 'hex');
  const actual = crypto.scryptSync(password, salt, expected.length, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return crypto.timingSafeEqual(expected, actual);
}

// 用户名会直接作为目录名，因此只允许安全字符，避免路径穿越。
function assertUsername(username) {
  if (!/^[a-z0-9][a-z0-9_-]{1,31}$/.test(username ?? '')) {
    throw new Error('用户名只能是 2-32 位的小写字母、数字、下划线或连字符，且以字母或数字开头');
  }
  return username;
}

function assertPassword(password) {
  if (typeof password !== 'string' || password.length < 8) throw new Error('密码至少 8 个字符');
  if (password.length > 200) throw new Error('密码过长');
  return password;
}

export function createUserStore(file) {
  let cache = null;
  let cacheMtime = -1;

  // 管理命令是独立进程改这个文件的，所以每次读取都比对修改时间，
  // 文件变了就重载，否则停用/改密码要重启网关才生效。
  function load() {
    let mtime = -1;
    try {
      mtime = fs.statSync(file).mtimeMs;
    } catch {
      mtime = -1;
    }
    if (cache && mtime === cacheMtime) return cache;
    if (mtime < 0) {
      cache = { version: 1, users: {} };
      cacheMtime = -1;
      return cache;
    }
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    cache = { version: 1, users: parsed.users ?? {} };
    cacheMtime = mtime;
    return cache;
  }

  function save(store) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
    cache = store;
    cacheMtime = fs.statSync(file).mtimeMs;
  }

  return {
    list() {
      return Object.values(load().users).map(({ salt, hash, ...rest }) => rest);
    },

    get(username) {
      return load().users[username] ?? null;
    },

    has(username) {
      return Boolean(load().users[username]);
    },

    add({ username, password, displayName, port, note = '', expiresAt = null }) {
      assertUsername(username);
      assertPassword(password);
      const store = load();
      if (store.users[username]) throw new Error(`用户 ${username} 已存在`);
      const record = {
        username,
        displayName: displayName || username,
        port: Number(port) || null,
        ...hashPassword(password),
        enabled: true,
        note,
        createdAt: new Date().toISOString(),
        lastLoginAt: null,
        // 自助注册按邀请码授予的有效期；管理员建的账号没有这个字段＝长期有效。
        ...(Number.isFinite(Number(expiresAt)) && Number(expiresAt) > 0
          ? { expiresAt: new Date(Number(expiresAt)).toISOString() } : {}),
      };
      store.users[username] = record;
      save(store);
      return { ...record, salt: undefined, hash: undefined };
    },

    setPassword(username, password) {
      assertPassword(password);
      const store = load();
      const record = store.users[username];
      if (!record) throw new Error(`用户 ${username} 不存在`);
      Object.assign(record, hashPassword(password));
      save(store);
    },

    // 用户自助修改显示名（登录名不改，它同时是数据目录名）。
    setDisplayName(username, displayName) {
      const name = String(displayName ?? '').trim();
      if (!name) throw new Error('显示名不能为空');
      if (name.length > 24) throw new Error('显示名最长 24 个字符');
      const store = load();
      const record = store.users[username];
      if (!record) throw new Error(`用户 ${username} 不存在`);
      record.displayName = name;
      save(store);
      return { ...record, salt: undefined, hash: undefined };
    },

    setEnabled(username, enabled) {
      const store = load();
      const record = store.users[username];
      if (!record) throw new Error(`用户 ${username} 不存在`);
      record.enabled = Boolean(enabled);
      save(store);
    },

    remove(username) {
      const store = load();
      if (!store.users[username]) throw new Error(`用户 ${username} 不存在`);
      delete store.users[username];
      save(store);
    },

    touchLogin(username) {
      const store = load();
      const record = store.users[username];
      if (!record) return;
      record.lastLoginAt = new Date().toISOString();
      save(store);
    },

    // 校验通过返回用户记录，否则返回 null。失败一律不区分「用户不存在」与「密码错误」。
    verify(username, password) {
      const record = load().users[username];
      if (!record || !record.enabled) {
        // 即使账号不存在也跑一次哈希，避免通过响应时间探测用户名是否存在。
        hashPassword(String(password ?? ''));
        return null;
      }
      if (!verifyPassword(String(password ?? ''), record)) return null;
      return record;
    },
  };
}
