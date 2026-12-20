// 自助注册与邀请码：注册页要凭邀请码创建账号，并写入授权到期时间。
// 邀请码表与用户表分开存放，单独文件可随时增删，不必重启时改代码。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const CODE_RE = /^[A-Za-z0-9_-]{4,32}$/;

function empty() {
  return { version: 1, codes: {} };
}

function randomCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from(crypto.randomBytes(10), byte => alphabet[byte % alphabet.length]).join('');
}

export function createRegistration(file, users, { defaultDays = 365 } = {}) {
  function load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return { version: 1, codes: parsed.codes && typeof parsed.codes === 'object' ? parsed.codes : {} };
    } catch (error) {
      if (error?.code === 'ENOENT') return empty();
      throw new Error(`邀请码表无法读取：${error.message}`);
    }
  }

  function save(store) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  function info(record) {
    return {
      code: record.code,
      days: record.days,
      uses: record.uses,
      used: record.usedBy?.length ?? 0,
      note: record.note ?? '',
      createdAt: record.createdAt,
    };
  }

  return {
    enabled() { return Object.keys(load().codes).length > 0; },

    list() { return Object.values(load().codes).map(info); },

    add({ code = randomCode(), days = defaultDays, uses = 1, note = '' } = {}) {
      const normalized = String(code).trim();
      if (!CODE_RE.test(normalized)) throw new Error('邀请码只能是 4-32 位字母、数字、下划线或连字符');
      const count = Number(days);
      const quota = Number(uses);
      if (!Number.isInteger(count) || count < 1 || count > 3650) throw new Error('授权天数必须是 1-3650 的整数');
      if (!Number.isInteger(quota) || quota < 1 || quota > 1000) throw new Error('可用次数必须是 1-1000 的整数');
      const store = load();
      if (store.codes[normalized]) throw new Error(`邀请码 ${normalized} 已存在`);
      const record = { code: normalized, days: count, uses: quota, usedBy: [], note, createdAt: new Date().toISOString() };
      store.codes[normalized] = record;
      save(store);
      return info(record);
    },

    remove(code) {
      const store = load();
      if (!store.codes[code]) throw new Error(`邀请码 ${code} 不存在`);
      delete store.codes[code];
      save(store);
    },

    // 注册是「校验邀请码 → 建账号 → 标记已用」三步；建账号失败要回滚用量，
    // 否则一个拼错的重名用户就会白耗掉一次邀请名额。
    register({ username, password, code, displayName = '' }) {
      const store = load();
      const record = store.codes[String(code ?? '').trim()];
      if (!record) throw new Error('邀请码无效或已停用');
      if ((record.usedBy?.length ?? 0) >= record.uses) throw new Error('邀请码使用次数已用完');
      if (!users) throw new Error('用户表未初始化');
      if (users.has(username)) throw new Error('该用户名已被占用，请换一个');
      const created = users.add({ username, password, displayName: displayName || username, port: null,
        note: `邀请码 ${record.code} 自助注册`, expiresAt: Date.now() + record.days * 86400000 });
      try {
        record.usedBy = [...(record.usedBy ?? []), { username, at: new Date().toISOString() }];
        save(store);
      } catch (error) {
        try { users.remove(username); } catch { /* 回滚失败由管理员处理，不能吞掉原始错误 */ }
        throw error;
      }
      return created;
    },
  };
}

export function expiryText(record, now = Date.now()) {
  const value = Date.parse(record?.expiresAt ?? '');
  if (!Number.isFinite(value)) return { label: '长期有效', days: null, date: null };
  const days = Math.max(0, Math.ceil((value - now) / 86400000));
  const date = new Date(value).toISOString().slice(0, 10);
  return { label: `剩余 ${days} 天 · 到期 ${date}`, days, date, expired: value <= now };
}
