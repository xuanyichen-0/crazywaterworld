// 家园工坊（DualCombine）计划器：只读拉盘 → 算出可执行的合并/交单计划，不发送任何写操作。
// 用法：node tools/dualcombine-plan.mjs [--account <id|昵称|序号>]
import fs from 'node:fs';
import path from 'node:path';
import { loadProtocol } from '../src/proto.mjs';
import { GameClient } from '../src/client.mjs';
import { loadStore, pickAccount, describeAccount } from '../src/accounts.mjs';

const args = process.argv.slice(2);
const selector = (() => { const i = args.indexOf('--account'); return i >= 0 ? args[i + 1] : null; })();

const protocol = loadProtocol();
const store = loadStore();
const account = pickAccount(store, selector);
if (!account) { console.error('没有可用账号'); process.exit(1); }
console.log('账号:', describeAccount(account, { active: true }).title);

const cfgDir = path.resolve(import.meta.dirname, '../work/dualcombine');
const pieceCfg = JSON.parse(fs.readFileSync(path.join(cfgDir, 'DualCombinePieceCfg.json'), 'utf8'));
const byId = new Map(pieceCfg.map(p => [p.pieceId, p]));

const client = new GameClient({ url: account.url, protocol });
client.on('warn', m => console.log('warn:', m));
await client.connect(account.login);
const board = await client.request('DualCombineInfoRequest', {}, 'DualCombineInfoResponse', 15000);

// 收集格子：cellId → pieceCfgId
const cells = new Map();
for (const c of board.cells ?? []) {
  const id = c.piece?.pieceCfgId;
  if (id) cells.set(c.cellId, { pieceCfgId: id, uid: c.piece.uid, produceLeft: c.piece.produceLeft ?? 0 });
}

// 合并计划：按棋子等级从低到高，两两配对（同 pieceCfgId 才能合）
const merges = [];
const work = new Map([...cells].map(([cellId, p]) => [cellId, { ...p }]));
let guard = 0;
while (guard++ < 200) {
  const groups = new Map();
  for (const [cellId, p] of work) {
    if (!byId.get(p.pieceCfgId)?.nextId) continue;      // 满级不能再合
    if (p.produceLeft > 0) continue;                     // 生成器不参与合并
    (groups.get(p.pieceCfgId) ?? groups.set(p.pieceCfgId, []).get(p.pieceCfgId)).push(cellId);
  }
  const ready = [...groups.entries()].filter(([, list]) => list.length >= 2)
    .sort((a, b) => (byId.get(a[0])?.level ?? 0) - (byId.get(b[0])?.level ?? 0));
  if (!ready.length) break;
  const [pieceCfgId, list] = ready[0];
  const [from, to] = list;
  const next = byId.get(pieceCfgId).nextId;
  merges.push({ fromCellId: from, toCellId: to, pieceCfgId, nextId: next, level: byId.get(pieceCfgId)?.level });
  work.delete(from);
  work.set(to, { pieceCfgId: next, produceLeft: 0 });
}

// 订单可交性（用合并后的推演结果）
const counts = new Map();
for (const p of work.values()) counts.set(p.pieceCfgId, (counts.get(p.pieceCfgId) ?? 0) + 1);
const orders = (board.orders ?? []).map(o => ({
  slot: o.slot,
  kind: o.kind,
  need: (o.reqs ?? []).map(r => ({ pieceCfgId: r.pieceCfgId, count: r.count, have: counts.get(r.pieceCfgId) ?? 0 })),
})).map(o => ({ ...o, ready: o.need.every(n => n.have >= n.count) }));

const generators = [...cells.entries()].filter(([, p]) => p.produceLeft > 0)
  .map(([cellId, p]) => ({ cellId, pieceCfgId: p.pieceCfgId, left: p.produceLeft }));

console.log('\n=== 生成器 ===');
for (const g of generators) console.log(`  cell ${g.cellId}  ${g.pieceCfgId}  剩余可点 ${g.left} 次`);
if (!generators.length) console.log('  （无，生成器次数已用完）');

console.log('\n=== 合并计划（不耗体力） ===');
if (!merges.length) console.log('  当前没有可合并的同级棋子');
for (const m of merges.slice(0, 20)) {
  console.log(`  ${m.pieceCfgId}(Lv${m.level}) : cell ${m.fromCellId} → ${m.toCellId}  合成 ${m.nextId}`);
}
if (merges.length > 20) console.log(`  …共 ${merges.length} 步`);

console.log('\n=== 订单 ===');
for (const o of orders) {
  const need = o.need.map(n => `${n.pieceCfgId} ${n.have}/${n.count}`).join('  ');
  console.log(`  slot${o.slot} kind${o.kind} ${o.ready ? '✅ 可交' : '⛔ 缺料'}  ${need}`);
}

fs.mkdirSync(cfgDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const file = path.join(cfgDir, `plan-${stamp}.json`);
fs.writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), merges, orders, generators, board }, null, 2));
console.log('\n计划已保存:', file, '（本次未发送任何写操作）');
setTimeout(() => process.exit(0), 300);
