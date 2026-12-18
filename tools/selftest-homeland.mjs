// 家园模块自测（只读）：连接账号 → 拉盘 → 分析 → 打印摘要，不发任何写操作。
// 用法：node tools/selftest-homeland.mjs [--account <id|昵称|序号>]
import { loadProtocol } from '../src/proto.mjs';
import { GameClient } from '../src/client.mjs';
import { loadStore, pickAccount, describeAccount } from '../src/accounts.mjs';
import { pull, summarize, tables } from '../src/homeland.mjs';

const args = process.argv.slice(2);
const i = args.indexOf('--account');
const selector = i >= 0 ? args[i + 1] : null;

const t = tables();
console.log('配置表:', t.pieces.length, '棋子 /', t.produce.length, '生成器 /', t.params.length, '参数');

const protocol = loadProtocol();
const store = loadStore();
const account = pickAccount(store, selector);
if (!account) { console.error('没有可用账号'); process.exit(1); }
console.log('账号:', describeAccount(account, { active: true }).title);

const client = new GameClient({ url: account.url, protocol });
client.on('warn', (m) => console.log('warn:', m));
await client.connect(account.login);
const board = await pull(client);
const summary = summarize(board);

console.log('\n=== 棋盘 ===');
console.log('棋子格', summary.counts.pieceCells, '| 已解锁', summary.counts.unlockedCells, '| 锁定', summary.counts.lockedCells);
console.log('生成器:', summary.generators.map((g) => `${g.cellId}=${g.pieceCfgId}×${g.left}`).join(' ') || '无');

console.log('\n=== 计划 ===');
console.log('可合并', summary.plan.merges.length, '步 | 可解锁', summary.plan.unlocks.length, '步 | 可交订单', summary.plan.readyOrders.join(',') || '无');
for (const m of summary.plan.merges.slice(0, 6)) console.log(`  合并 ${m.pieceCfgId}(Lv${m.level}) ${m.fromCellId}→${m.toCellId} ⇒ ${m.nextId}`);
for (const u of summary.plan.unlocks.slice(0, 6)) console.log(`  解锁 ${u.pieceCfgId} ${u.fromCellId}→${u.toCellId}`);

console.log('\n=== 订单 ===');
for (const o of summary.orders) {
  console.log(`  slot${o.slot} ${o.ready ? '可交' : '缺料'} 约${o.stamina}体力 ` + o.need.map((n) => `${n.pieceCfgId} ${n.have}/${n.count}`).join(' '));
}

console.log('\n=== 棋盘渲染抽样（前 3 行） ===');
for (let row = 1; row <= 3; row += 1) {
  const line = [];
  for (let col = 1; col <= 9; col += 1) {
    const cell = summary.cells.find((c) => c.cellId === col * 100 + row);
    line.push(cell && cell.pieceCfgId ? `${cell.name}${cell.level}` : '·');
  }
  console.log('  ' + line.join(' | '));
}

client.close?.();
setTimeout(() => process.exit(0), 300);
