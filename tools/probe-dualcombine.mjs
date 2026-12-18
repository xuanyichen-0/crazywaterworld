// 只读探针：登录后拉一次家园工坊（DualCombine）棋盘，落盘原始响应。
// 用法：node tools/probe-dualcombine.mjs [--account <id|昵称|序号>]
// 注意：会与该账号在其它端的登录互踢，跑完请重新登录游戏端。
import fs from 'node:fs';
import path from 'node:path';
import { loadProtocol } from '../src/proto.mjs';
import { GameClient } from '../src/client.mjs';
import { loadStore, pickAccount, describeAccount } from '../src/accounts.mjs';

const args = process.argv.slice(2);
const selector = (() => {
  const i = args.indexOf('--account');
  return i >= 0 ? args[i + 1] : null;
})();

const protocol = loadProtocol();
for (const name of ['DualCombineInfoRequest', 'DualCombineInfoResponse']) {
  if (!protocol[name]) {
    console.error(`协议里没有 ${name}，先更新协议包（微信里进一次游戏）`);
    process.exit(1);
  }
}

const store = loadStore();
const account = pickAccount(store, selector);
if (!account) {
  console.error('没有可用账号，先在控制台添加');
  process.exit(1);
}
console.log('账号:', describeAccount(account, { active: true }).title);

const client = new GameClient({ url: account.url, protocol });
client.on('warn', m => console.log('warn:', m));
client.on('fatal', i => console.log('fatal:', JSON.stringify(i)));

const pushed = [];
client.on('message', ({ name, body }) => {
  if (/DualCombine|Homeland/.test(name)) {
    pushed.push({ name, at: new Date().toISOString(), body });
    console.log(`push [${name}]`, JSON.stringify(body).slice(0, 300));
  }
});

const login = await client.connect(account.login);
console.log('登录成功:', login.playerInfo?.nickname ?? '', 'Lv', login.playerInfo?.level ?? '?');

const body = await client.request('DualCombineInfoRequest', {}, 'DualCombineInfoResponse', 15000);

const outDir = path.resolve(import.meta.dirname, '../work/dualcombine');
fs.mkdirSync(outDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const file = path.join(outDir, `probe-${stamp}.json`);
fs.writeFileSync(file, JSON.stringify({ account: account.id, at: new Date().toISOString(), body, pushed }, null, 2));

const cells = body.cells ?? [];
const orders = body.orders ?? [];
const filled = cells.filter(c => c.piece || c.state);
console.log('\n=== 棋盘 ===');
console.log('格子总数:', cells.length, '有内容的格:', filled.length);
console.log('仓库容量:', body.warehouse?.warehouseCap ?? '?', '宝箱:', body.chestCount ?? 0, '槽位:', body.slotCount ?? '?');
console.log('最新棋子:', body.newestPieceCfgId ?? '?', '体力相关 lastFreeStaminaTime:', body.lastFreeStaminaTime ?? '?');
console.log('\n=== 前 12 个有内容的格 ===');
for (const c of filled.slice(0, 12)) {
  console.log(`  cell ${c.cellId} state=${c.state} piece=${c.piece?.pieceCfgId ?? '-'} uid=${c.piece?.uid ?? '-'} left=${c.piece?.produceLeft ?? '-'}`);
}
console.log('\n=== 订单 ===');
console.log('订单数:', orders.length);
for (const o of orders.slice(0, 8)) console.log('  ', JSON.stringify(o));

console.log('\n原始响应已保存:', file);
if (pushed.length) console.log('期间收到推送:', pushed.map(p => p.name).join(', '));

client.close?.();
setTimeout(() => process.exit(0), 500);
