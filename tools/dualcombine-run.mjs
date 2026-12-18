// 家园工坊（DualCombine）执行器：拉盘 → 逐条发送合并 → 每步用最新棋盘校验结果。
// 用法：
//   node tools/dualcombine-run.mjs [--account <id|昵称|序号>] [--max N] [--dry] [--loop]
// 说明：
//   --dry   只打印计划，不发任何写操作
//   --max   本次最多执行几步合并（默认 99）
//   --loop  执行完当前批次后重新拉盘，直到没有可合并（默认关闭）
// 安全性：合并（Move）不消耗体力；每步失败即停止，不会连续误操作。
import fs from 'node:fs';
import path from 'node:path';
import { loadProtocol } from '../src/proto.mjs';
import { GameClient } from '../src/client.mjs';
import { loadStore, pickAccount, describeAccount } from '../src/accounts.mjs';

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n, d = null) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };

const selector = opt('--account');
const maxSteps = Number(opt('--max', '99'));
const dry = flag('--dry');
const loop = flag('--loop');

const protocol = loadProtocol();
const store = loadStore();
const account = pickAccount(store, selector);
if (!account) { console.error('没有可用账号'); process.exit(1); }
console.log('账号:', describeAccount(account, { active: true }).title, dry ? '[DRY RUN]' : '');

const cfgDir = path.resolve(import.meta.dirname, '../work/dualcombine');
const pieceCfg = JSON.parse(fs.readFileSync(path.join(cfgDir, 'DualCombinePieceCfg.json'), 'utf8'));
const byId = new Map(pieceCfg.map(p => [p.pieceId, p]));
const levelOf = (id) => byId.get(id)?.level ?? 0;

const client = new GameClient({ url: account.url, protocol });
client.on('warn', m => console.log('warn:', m));
const pushes = [];
client.on('message', ({ name, body }) => {
  if (/DualCombine/.test(name)) pushes.push({ name, at: Date.now(), body });
});

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const pull = () => client.request('DualCombineInfoRequest', {}, 'DualCombineInfoResponse', 15000);

// DualCombineCellState: 0=DCS_LOCKED 1=DCS_HALF_LOCKED 2=DCS_UNLOCKED
// 实测：锁定/半锁定格上的棋子既不能作为移动源、也不能作为合并目标（服务端返回 "cell locked"）。
const UNLOCKED = 2;

function snapshot(board) {
  const map = new Map();
  for (const c of board.cells ?? []) {
    const id = c.piece?.pieceCfgId;
    if (id) map.set(c.cellId, { pieceCfgId: id, produceLeft: c.piece.produceLeft ?? 0, state: c.state ?? 0 });
  }
  return map;
}

// 规划：同 pieceCfgId 两两配对，等级低的优先；生成器、满级棋子、锁定格上的棋子都不参与
function planMerges(map, limit) {
  const work = new Map([...map].map(([k, v]) => [k, { ...v }]));
  const merges = [];
  let guard = 0;
  while (merges.length < limit && guard++ < 500) {
    const groups = new Map();
    for (const [cellId, p] of work) {
      if (!byId.get(p.pieceCfgId)?.nextId) continue;
      if (p.produceLeft > 0) continue;
      if (p.state !== UNLOCKED) continue;      // 锁定格无法参与合并
      if (!groups.has(p.pieceCfgId)) groups.set(p.pieceCfgId, []);
      groups.get(p.pieceCfgId).push(cellId);
    }
    const ready = [...groups.entries()].filter(([, l]) => l.length >= 2)
      .sort((a, b) => levelOf(a[0]) - levelOf(b[0]));
    if (!ready.length) break;
    const [pieceCfgId, list] = ready[0];
    const [from, to] = list;
    const nextId = byId.get(pieceCfgId).nextId;
    merges.push({ fromCellId: from, toCellId: to, pieceCfgId, nextId, level: levelOf(pieceCfgId) });
    work.delete(from);
    work.set(to, { pieceCfgId: nextId, produceLeft: 0, state: UNLOCKED });
  }
  return merges;
}

// 被锁定格困住的同级棋子，单独统计出来，避免误以为"没有可合并"
function lockedPairs(map) {
  const groups = new Map();
  for (const [cellId, p] of map) {
    if (p.produceLeft > 0 || !byId.get(p.pieceCfgId)?.nextId) continue;
    if (p.state === UNLOCKED) continue;
    if (!groups.has(p.pieceCfgId)) groups.set(p.pieceCfgId, []);
    groups.get(p.pieceCfgId).push(`${cellId}(${p.state === 0 ? '锁定' : '半锁'})`);
  }
  return [...groups.entries()].filter(([, l]) => l.length >= 2);
}

await client.connect(account.login);
let board = await pull();
console.log('拉盘成功，格数', (board.cells ?? []).length, '订单', (board.orders ?? []).length);

const logs = [];
let done = 0, failed = 0, round = 1;

while (true) {
  const map = snapshot(board);
  const merges = planMerges(map, maxSteps - done);
  const locked = lockedPairs(map);
  if (locked.length) {
    console.log('（以下同级棋子被锁定格困住，无法合并）');
    for (const [id, list] of locked) console.log(`  ${id}: ${list.join(' ')}`);
  }
  console.log(`\n=== 第 ${round} 轮：可合并 ${merges.length} 步 ===`);
  if (!merges.length) break;

  for (const m of merges) {
    const before = snapshot(board);
    const targetBefore = before.get(m.toCellId)?.pieceCfgId ?? null;
    console.log(`\n→ cell ${m.fromCellId} → ${m.toCellId}  ${m.pieceCfgId}(Lv${m.level}) 期望合成 ${m.nextId}`);
    if (dry) { console.log('  [dry] 未发送'); continue; }

    const t0 = Date.now();
    try {
      await client.sendWatch('DualCombineMoveRequest', { fromCellId: m.fromCellId, toCellId: m.toCellId }, { window: 600 });
    } catch (e) {
      console.log('  ✗ 发送被拒:', e.message);
      failed++; logs.push({ ...m, at: new Date().toISOString(), ok: false, error: e.message });
      break;
    }
    await sleep(350);
    board = await pull();
    const after = snapshot(board);
    const fromAfter = after.get(m.fromCellId)?.pieceCfgId ?? null;
    const toAfter = after.get(m.toCellId)?.pieceCfgId ?? null;

    const moved = fromAfter === null;
    const upgraded = toAfter && (toAfter === m.nextId || levelOf(toAfter) > m.level);
    const swapped = fromAfter === targetBefore && toAfter === m.pieceCfgId && targetBefore !== null;

    if (moved && upgraded) {
      const chain = toAfter !== m.nextId ? `（链式到 ${toAfter}）` : '';
      console.log(`  ✓ 合并成功，${m.toCellId} 现在是 ${toAfter}(Lv${levelOf(toAfter)})${chain}  ${Date.now() - t0}ms`);
      done++; logs.push({ ...m, at: new Date().toISOString(), ok: true, result: toAfter });
    } else if (swapped) {
      console.log(`  ✗ 疑似"交换位置"而非合并：${m.fromCellId}=${fromAfter} ${m.toCellId}=${toAfter}`);
      failed++; logs.push({ ...m, ok: false, error: 'swap-not-merge', fromAfter, toAfter });
      break;
    } else {
      console.log(`  ✗ 结果不符：from=${fromAfter} to=${toAfter}（期望 from=空 to=${m.nextId}）`);
      failed++; logs.push({ ...m, ok: false, error: 'unexpected-state', fromAfter, toAfter });
      break;
    }
  }

  if (failed) break;
  if (dry || !loop || done >= maxSteps) break;
  round++;
}

const finalBoard = dry ? board : await pull();
const finalMap = snapshot(finalBoard);
const counts = new Map();
for (const p of finalMap.values()) counts.set(p.pieceCfgId, (counts.get(p.pieceCfgId) ?? 0) + 1);

console.log('\n=== 结果 ===');
console.log('成功', done, '步，失败', failed, '步');
console.log('棋盘剩余棋子', finalMap.size, '格，种类', counts.size);
const gens = [...finalMap.entries()].filter(([, p]) => p.produceLeft > 0);
console.log('生成器:', gens.length ? gens.map(([c, p]) => `${c}=${p.pieceCfgId}×${p.produceLeft}`).join(' ') : '无');

const ready = [];
for (const o of finalBoard.orders ?? []) {
  const need = (o.reqs ?? []).map(r => ({ id: r.pieceCfgId, need: r.count, have: counts.get(r.pieceCfgId) ?? 0 }));
  const ok = need.every(n => n.have >= n.need);
  console.log(`  订单 slot${o.slot} kind${o.kind} ${ok ? '✅ 可交' : '⛔ 缺料'}  ` +
    need.map(n => `${n.id} ${n.have}/${n.need}`).join('  '));
  if (ok) ready.push(o.slot);
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const file = path.join(cfgDir, `run-${stamp}.json`);
fs.writeFileSync(file, JSON.stringify({
  at: new Date().toISOString(), account: account.id, dry, done, failed,
  steps: logs, readySlots: ready, board: finalBoard, pushes: pushes.map(p => p.name),
}, null, 2));
console.log('\n执行记录:', file, '| 期间推送:', pushes.map(p => p.name).join(', ') || '无');

client.close?.();
setTimeout(() => process.exit(failed ? 2 : 0), 400);
