// 点生成器：node tools/dualcombine-produce.mjs --cell 106 [--times 1] [--dry]
// 每次消耗 1 点体力（ProduceCfg.cost），并消耗生成器剩余次数。
import fs from 'node:fs';
import path from 'node:path';
import { loadProtocol } from '../src/proto.mjs';
import { GameClient } from '../src/client.mjs';
import { loadStore, pickAccount, describeAccount } from '../src/accounts.mjs';

const args = process.argv.slice(2);
const opt = (n, d = null) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const cellId = Number(opt('--cell'));
const times = Math.max(1, Math.min(20, Number(opt('--times', '1'))));
const dry = args.includes('--dry');
if (!cellId) { console.error('用法: --cell <cellId> [--times N] [--dry]'); process.exit(1); }

const cfgDir = path.resolve(import.meta.dirname, '../work/dualcombine');
const protocol = loadProtocol();
const store = loadStore();
const account = pickAccount(store, opt('--account'));
console.log('账号:', describeAccount(account, { active: true }).title);

const client = new GameClient({ url: account.url, protocol });
client.on('warn', m => console.log('warn:', m));
await client.connect(account.login);
const pull = () => client.request('DualCombineInfoRequest', {}, 'DualCombineInfoResponse', 15000);

let board = await pull();
const gen = (board.cells ?? []).find(c => c.cellId === cellId);
console.log('生成器:', `cell ${cellId} state=${gen?.state} piece=${gen?.piece?.pieceCfgId} 剩余=${gen?.piece?.produceLeft}`);
if (!gen?.piece) { console.error('该格没有棋子'); process.exit(1); }
if (dry) { console.log('[dry] 未发送'); process.exit(0); }

const produced = [];
for (let i = 1; i <= times; i++) {
  try {
    const r = await client.request('DualCombineProduceRequest', { cellId }, 'DualCombineProduceResponse', 10000);
    const np = r.newPiece ? `新棋子 ${r.newPiece.piece?.pieceCfgId} @cell ${r.newPiece.cellId}(state${r.newPiece.state})` : JSON.stringify(r).slice(0, 200);
    const pc = r.produceCell?.piece ? ` | 生成器剩 ${r.produceCell.piece.produceLeft}` : '';
    console.log(`  [${i}] ✓ ${np}${pc}`);
    produced.push({ ok: true, newPiece: r.newPiece, produceLeft: r.produceCell?.piece?.produceLeft });
  } catch (e) {
    console.log(`  [${i}] ✗ ${e.message}`);
    produced.push({ ok: false, error: e.message });
    break;
  }
  await new Promise(r => setTimeout(r, 300));
}

board = await pull();
const filled = (board.cells ?? []).filter(c => c.piece?.pieceCfgId);
const counts = new Map();
for (const c of filled) counts.set(c.piece.pieceCfgId, (counts.get(c.piece.pieceCfgId) ?? 0) + 1);
const dup = [...counts.entries()].filter(([, n]) => n >= 2);
console.log('\n棋盘棋子', filled.length, '格；可合并种类:', dup.length ? dup.map(([id, n]) => `${id}x${n}`).join(' ') : '无');
const g2 = (board.cells ?? []).find(c => c.cellId === cellId);
console.log('生成器剩余次数:', g2?.piece?.produceLeft);

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
fs.writeFileSync(path.join(cfgDir, `produce-${stamp}.json`), JSON.stringify({ at: new Date().toISOString(), cellId, times, produced, board }, null, 2));
client.close?.();
setTimeout(() => process.exit(0), 300);
