// 手动棋盘操作的离线自测：用假 client 模拟服务端，验证 move/use 的判定与回读校验。
// 用法：node tools/selftest-homeland-manual.mjs（不连游戏，纯本地）
import { movePiece, usePiece, summarize } from '../src/homeland.mjs';

function makeBoard(cells, extra = {}) {
  return {
    cells: cells.map(([cellId, state, pieceCfgId, produceLeft]) => ({
      cellId,
      state,
      piece: pieceCfgId ? { pieceCfgId, produceLeft: produceLeft ?? 0 } : undefined,
    })),
    orders: [],
    warehouse: { warehouseCap: 5, buyTimes: 0 },
    chestCount: 0,
    slotCount: 6,
    buyStaminaTimes: 0,
    ...extra,
  };
}

// 假服务端：Move 语义 = 目标格有同款就合并升级，否则把源格棋子搬到目标格（不同棋子则交换）
function makeClient(initialCells) {
  let board = makeBoard(initialCells);
  const moves = [];
  return {
    moves,
    get board() { return board; },
    async request(name) {
      if (name === 'AllResourceRequest') return { list: [{ res: 8, amount: 180 }, { res: 4, amount: 60 }] };
      if (name === 'DualCombineInfoRequest') return JSON.parse(JSON.stringify(board));
      throw new Error(`unexpected request ${name}`);
    },
    async sendWatch(name, body) {
      const arr = board.cells;
      const find = (id) => arr.find((cell) => cell.cellId === id);
      if (name === 'DualCombineMoveRequest') {
        const src = find(body.fromCellId);
        const dst = find(body.toCellId);
        if (!src?.piece) throw new Error('server prompt: empty cell');
        if (src.state !== 2 || dst.state !== 2) throw new Error('server prompt: cell locked');
        moves.push([body.fromCellId, body.toCellId]);
        if (dst.piece && dst.piece.pieceCfgId === src.piece.pieceCfgId) {
          const next = { 水1: '水2', 水2: '水3', 水3: '水4' }[src.piece.pieceCfgId] || src.piece.pieceCfgId;
          dst.piece = { pieceCfgId: next, produceLeft: 0 };
          src.piece = undefined;
        } else if (dst.piece) {
          const tmp = dst.piece;
          dst.piece = src.piece;
          src.piece = tmp;
        } else {
          dst.piece = src.piece;
          src.piece = undefined;
        }
        return { sent: 1, name };
      }
      if (name === 'DualCombineUsePieceRequest') {
        const cell = find(body.cellId);
        if (!cell?.piece) throw new Error('server prompt: empty cell');
        cell.piece = undefined;
        return { sent: 1, name };
      }
      throw new Error(`unexpected watch ${name}`);
    },
  };
}

let failed = 0;
function check(label, cond, detail) {
  console.log((cond ? '✓' : '✗') + ' ' + label + (detail ? '  ' + detail : ''));
  if (!cond) failed += 1;
}

// 1) 移动到空格
{
  const client = makeClient([[101, 2, '水1'], [104, 2, '']]);
  const r = await movePiece(client, { fromCellId: 101, toCellId: 104 });
  check('移动到空格', r.ok && r.kind === 'move', r.note);
}
// 2) 同款合并
{
  const client = makeClient([[101, 2, '水1'], [102, 2, '水1']]);
  const r = await movePiece(client, { fromCellId: 101, toCellId: 102 });
  check('同款合并升级', r.ok && r.kind === 'merge' && r.result === '水2', r.note);
}
// 3) 不同棋子交换
{
  const client = makeClient([[101, 2, '水1'], [103, 2, '水2']]);
  const r = await movePiece(client, { fromCellId: 101, toCellId: 103 });
  check('不同棋子交换', r.ok && r.kind === 'swap', r.note);
}
// 4) 目标是蛛网格 → 本地就拦下
{
  const client = makeClient([[101, 2, '水1'], [105, 1, '水1']]);
  const r = await movePiece(client, { fromCellId: 101, toCellId: 105 });
  check('目标未解锁被拦截', !r.ok && r.code === 'locked-target', r.error);
}
// 5) 源格是锁定格
{
  const client = makeClient([[105, 1, '水1'], [104, 2, '']]);
  const r = await movePiece(client, { fromCellId: 105, toCellId: 104 });
  check('源格未解锁被拦截', !r.ok && r.code === 'locked-source', r.error);
}
// 6) 服务端拒绝（空格源）
{
  const client = makeClient([[101, 2, ''], [104, 2, '']]);
  const r = await movePiece(client, { fromCellId: 101, toCellId: 104 });
  check('空格源被拦截', !r.ok && r.code === 'empty-source', r.error);
}
// 7) 使用体力瓶
{
  const client = makeClient([[201, 2, '体力瓶1']]);
  const r = await usePiece(client, { cellId: 201 });
  check('使用体力瓶后消失', r.ok && !r.left && r.staminaAfter === 180, r.note);
}
// 8) 不能使用普通棋子
{
  const client = makeClient([[201, 2, '水1']]);
  const r = await usePiece(client, { cellId: 201 });
  check('普通棋子不允许使用', !r.ok, r.error);
}
// 9) 摘要里带上 type/usable，页面才能显示「使用」
{
  const client = makeClient([[201, 2, '体力瓶1'], [202, 2, '水1']]);
  const summary = summarize(client.board);
  const bottle = summary.cells.find((c) => c.cellId === 201);
  const water = summary.cells.find((c) => c.cellId === 202);
  check('摘要带 usable 标记', bottle.usable === true && bottle.type === '可使用');
  check('普通棋子 usable=false', water.usable === false || water.usable === undefined);
}

console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
process.exit(failed ? 1 : 0);
