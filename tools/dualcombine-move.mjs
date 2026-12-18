// 单步移动/合并：node tools/dualcombine-move.mjs --from 201 --to 202 [--dry]
// 用于逐条验证 DualCombineMoveRequest 的语义（目标格有同棋子即合并）。
import fs from 'node:fs';
import path from 'node:path';
import { loadProtocol } from '../src/proto.mjs';
import { GameClient } from '../src/client.mjs';
import { loadStore, pickAccount, describeAccount } from '../src/accounts.mjs';

const args = process.argv.slice(2);
const opt = (n, d = null) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const from = Number(opt('--from'));
const to = Number(opt('--to'));
const dry = args.includes('--dry');
if (!from || !to) { console.error('用法: --from <cellId> --to <cellId> [--dry]'); process.exit(1); }

const cfgDir = path.resolve(import.meta.dirname, '../work/dualcombine');
const pieceCfg = JSON.parse(fs.readFileSync(path.join(cfgDir, 'DualCombinePieceCfg.json'), 'utf8'));
const byId = new Map(pieceCfg.map(p => [p.pieceId, p]));
const levelOf = id => byId.get(id)?.level ?? 0;

const protocol = loadProtocol();
const store = loadStore();
const account = pickAccount(store, opt('--account'));
console.log('账号:', describeAccount(account, { active: true }).title);

const client = new GameClient({ url: account.url, protocol });
client.on('warn', m => console.log('warn:', m));
await client.connect(account.login);

const pull = () => client.request('DualCombineInfoRequest', {}, 'DualCombineInfoResponse', 15000);
const cellOf = (b, id) => (b.cells ?? []).find(c => c.cellId === id) ?? null;
const show = (c) => c ? `cell ${c.cellId} state=${c.state} piece=${c.piece?.pieceCfgId ?? '(空)'} +${c.piece?.produceLeft ?? 0}` : '(无此格)';

let board = await pull();
const a = cellOf(board, from), b = cellOf(board, to);
console.log('移动前: ', show(a), '→', show(b));
if (!a?.piece?.pieceCfgId) { console.error('源格没有棋子'); process.exit(1); }
const same = b?.piece?.pieceCfgId === a.piece.pieceCfgId && !!b?.piece?.pieceCfgId;
console.log('预期:', same ? `合并 → ${byId.get(a.piece.pieceCfgId)?.nextId}` : (b?.piece?.pieceCfgId ? '交换位置' : '移动到空格'));

if (dry) { console.log('[dry] 未发送'); process.exit(0); }

try {
  await client.sendWatch('DualCombineMoveRequest', { fromCellId: from, toCellId: to }, { window: 700 });
  console.log('请求已发出，无拒绝提示');
} catch (e) {
  console.log('✗ 被拒绝:', e.message);
  client.close?.(); setTimeout(() => process.exit(2), 300);
}
await new Promise(r => setTimeout(r, 400));
board = await pull();
console.log('移动后: ', show(cellOf(board, from)), '|', show(cellOf(board, to)));
const after = cellOf(board, to);
const ok = after?.piece?.pieceCfgId && levelOf(after.piece.pieceCfgId) > levelOf(a.piece.pieceCfgId);
console.log(ok ? `✓ 合并成功，${to} 现在是 ${after.piece.pieceCfgId}(Lv${levelOf(after.piece.pieceCfgId)})` : '（目标格未升级，见上）');

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
fs.writeFileSync(path.join(cfgDir, `move-${stamp}.json`), JSON.stringify({ at: new Date().toISOString(), from, to, before: { a, b }, after: board }, null, 2));
client.close?.();
setTimeout(() => process.exit(0), 300);
