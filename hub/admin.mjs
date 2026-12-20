// 多用户网关的管理命令行：增删用户、改密码、启停用。
import crypto from 'node:crypto';
import path from 'node:path';
import { createUserStore } from './users.mjs';
import { createRegistration } from './registration.mjs';

const hubDir = import.meta.dirname;
const usersFile = path.join(hubDir, 'users.json');
const store = createUserStore(usersFile);
const invites = createRegistration(path.join(hubDir, 'invite-codes.json'), store, { defaultDays: 365 });

const [, , command, ...rest] = process.argv;

function flag(name) {
  const index = rest.indexOf(`--${name}`);
  return index >= 0 ? rest[index + 1] : undefined;
}

function positional() {
  return rest.filter((value, index) => {
    if (value.startsWith('--')) return false;
    const previous = rest[index - 1];
    return !(previous?.startsWith('--') && !previous.includes('='));
  });
}

function randomPassword() {
  // 去掉容易看错的 0/O/1/l/I，方便口头或截图转达。
  const alphabet = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789';
  return Array.from(crypto.randomBytes(16), byte => alphabet[byte % alphabet.length]).join('');
}

function print(record) {
  console.log(`用户 ${record.username}`);
  console.log(`  显示名  ${record.displayName}`);
  console.log(`  端口    ${record.port ?? '（首次启动自动分配）'}`);
  console.log(`  状态    ${record.enabled ? '启用' : '停用'}`);
  console.log(`  创建于  ${record.createdAt}`);
  if (record.lastLoginAt) console.log(`  登录于  ${record.lastLoginAt}`);
  if (record.note) console.log(`  备注    ${record.note}`);
}

const usage = `用法：
  node hub/admin.mjs add <用户名> [--name 显示名] [--password 密码] [--port 端口] [--note 备注]
  node hub/admin.mjs list
  node hub/admin.mjs passwd <用户名> [--password 新密码]
  node hub/admin.mjs enable <用户名>
  node hub/admin.mjs disable <用户名>
  node hub/admin.mjs rm <用户名>
  node hub/admin.mjs invite [--code 邀请码] [--days 授权天数] [--uses 可用次数] [--note 备注]
  node hub/admin.mjs invites
  node hub/admin.mjs invite-rm <邀请码>

不指定 --password 时会自动生成随机密码并只显示一次；invite 不指定 --code 时生成随机邀请码。`;

try {
  const [first] = positional();

  if (command === 'add') {
    if (!first) throw new Error('请指定用户名');
    const password = flag('password') ?? process.env.CW_ADMIN_PASSWORD ?? randomPassword();
    const generated = !flag('password') && !process.env.CW_ADMIN_PASSWORD;
    const record = store.add({
      username: first,
      password,
      displayName: flag('name') ?? first,
      port: flag('port') ? Number(flag('port')) : null,
      note: flag('note') ?? '',
    });
    print(record);
    if (generated) {
      console.log('');
      console.log(`  初始密码  ${password}`);
      console.log('  （只显示这一次，请复制后转达给本人）');
    }
  } else if (command === 'list') {
    const users = store.list();
    if (!users.length) {
      console.log('还没有用户。');
    } else {
      for (const user of users) {
        const state = user.enabled ? '启用' : '停用';
        console.log(`${user.username.padEnd(16)} ${String(user.displayName).padEnd(12)} ${state}  端口 ${user.port ?? '-'}`);
      }
    }
  } else if (command === 'passwd') {
    if (!first) throw new Error('请指定用户名');
    const password = flag('password') ?? process.env.CW_ADMIN_PASSWORD ?? randomPassword();
    const generated = !flag('password') && !process.env.CW_ADMIN_PASSWORD;
    store.setPassword(first, password);
    console.log(`已更新 ${first} 的密码`);
    if (generated) console.log(`  新密码  ${password}  （只显示这一次）`);
  } else if (command === 'enable' || command === 'disable') {
    if (!first) throw new Error('请指定用户名');
    store.setEnabled(first, command === 'enable');
    console.log(`已${command === 'enable' ? '启用' : '停用'} ${first}`);
  } else if (command === 'rm') {
    if (!first) throw new Error('请指定用户名');
    store.remove(first);
    console.log(`已删除 ${first}（其数据目录仍保留在 data-users/${first}，需要时可手动备份或删除）`);
  } else if (command === 'invite') {
    const record = invites.add({
      code: flag('code'),
      days: flag('days') ? Number(flag('days')) : undefined,
      uses: flag('uses') ? Number(flag('uses')) : undefined,
      note: flag('note') ?? '',
    });
    console.log(`邀请码  ${record.code}`);
    console.log(`  授权  ${record.days} 天 · 可用 ${record.uses} 次`);
    console.log('  注册页 /__login?mode=register 使用；创建账号后自动写入到期时间。');
  } else if (command === 'invites') {
    const rows = invites.list();
    if (!rows.length) console.log('还没有邀请码，注册入口会提示「未开放自助注册」。');
    for (const row of rows) {
      console.log(`${row.code.padEnd(16)} ${String(row.days).padStart(4)} 天  已用 ${row.used}/${row.uses}  ${row.note}`);
    }
  } else if (command === 'invite-rm') {
    if (!first) throw new Error('请指定邀请码');
    invites.remove(first);
    console.log(`已删除邀请码 ${first}`);
  } else {
    console.log(usage);
  }
} catch (error) {
  console.error(error.message);
  console.error('');
  console.error(usage);
  process.exitCode = 1;
}
