// 从 .corrupt-*.bak 恢复被误判为损坏的挂机配置（本次新增任务键导致的误判）。
// 用法：node tools/restore-settings.mjs [username ...]
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '../data-users');
const users = process.argv.slice(2).length ? process.argv.slice(2)
  : fs.readdirSync(root).filter((name) => fs.existsSync(path.join(root, name)));

for (const user of users) {
  const dir = path.join(root, user);
  if (!fs.existsSync(dir)) continue;
  const backups = fs.readdirSync(dir).filter((name) => name.includes('.corrupt-') && name.endsWith('.bak')).sort();
  if (!backups.length) continue;
  const backup = path.join(dir, backups[backups.length - 1]);
  const store = JSON.parse(fs.readFileSync(backup, 'utf8'));
  const ids = Object.keys(store.accounts ?? {});
  if (ids.length !== 1) { console.log(`${user}: 备份里有 ${ids.length} 个账号条目，跳过`); continue; }
  const id = ids[0];
  const entry = store.accounts[id];
  const target = path.join(dir, 'automation-settings.json');
  const current = fs.existsSync(target) ? JSON.parse(fs.readFileSync(target, 'utf8')) : null;
  const currentRevision = Number(current?.accounts?.[id]?.revision ?? 0);
  const revision = Math.max(Number(entry.revision) || 0, currentRevision) + 1;
  const next = {
    version: Number(store.version) || 71,
    accounts: { [id]: { revision, savedAt: new Date().toISOString(), settingsVersion: Number(entry.settingsVersion) || 71, settings: entry.settings } },
  };
  if (fs.existsSync(target)) fs.copyFileSync(target, `${target}.recovered-${Date.now()}.bak`);
  const temp = `${target}.tmp-${process.pid}`;
  fs.writeFileSync(temp, JSON.stringify(next, null, 2));
  fs.renameSync(temp, target);
  console.log(`${user}: 已从 ${path.basename(backup)} 恢复，revision ${entry.revision} → ${revision}，分组 ${Object.keys(entry.settings).length} 个`);
}
