// 物品栏（仓库）与订单收益的离线自测：用假 client 模拟服务端，不连游戏。
// 用法：node tools/selftest-homeland-warehouse.mjs
import { takeFromWarehouse, putToWarehouse, summarize, orderReward } from '../src/homeland.mjs';

let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) console.log('  ✓', name);
  else { failed += 1; console.log('  ✗', name, detail); }
};

const cellsOf = (spec) => spec.map(([cellId, state, pieceCfgId]) => ({
  cellId,
  state,
  piece: pieceCfgId ? { pieceCfgId, uid: 9000 + cellId, produceLeft: 0 } : undefined,
}));

function makeClient({ cells, warehouse = [], cap = 5 }) {
  const board = {
    cells: cellsOf(cells),
    orders: [],
    warehouse: { pieces: warehouse.map(([uid, pieceCfgId]) => ({ piece: { uid, pieceCfgId, produceLeft: 0 } })), warehouseCap: cap, buyTimes: 0 },
    chestCount: 0,
    slotCount: 6,
    buyStaminaTimes: 0,
  };
  return {
    get board() { return board; },
    async request(name) {
      if (name === 'AllResourceRequest') return { list: [{ res: 8, amount: 50 }, { res: 4, amount: 10 }] };
      if (name === 'DualCombineInfoRequest') return JSON.parse(JSON.stringify(board));
      throw new Error(`unexpected request ${name}`);
    },
    async sendWatch(name, body) {
      if (name === 'DualCombineTakeFromWarehouseRequest') {
        const list = board.warehouse.pieces;
        const at = list.findIndex((item) => Number(item.piece.uid) === Number(body.pieceUid));
        if (at < 0) throw new Error('server prompt: not in warehouse');
        const spot = board.cells.find((cell) => cell.state === 2 && !cell.piece);
        if (!spot) throw new Error('server prompt: board full');
        spot.piece = { pieceCfgId: list[at].piece.pieceCfgId, uid: list[at].piece.uid, produceLeft: 0 };
        list.splice(at, 1);
        return { sent: 1, name };
      }
      if (name === 'DualCombinePutToWarehouseRequest') {
        const cell = board.cells.find((item) => item.cellId === Number(body.cellId));
        if (!cell?.piece) throw new Error('server prompt: empty cell');
        if (board.warehouse.pieces.length >= board.warehouse.warehouseCap) throw new Error('server prompt: warehouse full');
        board.warehouse.pieces.push({ piece: { ...cell.piece } });
        cell.piece = undefined;
        return { sent: 1, name };
      }
      throw new Error(`unexpected sendWatch ${name}`);
    },
  };
}

console.log('订单收益');
{
  const board = {
    cells: [],
    orders: [
      { slot: 1, kind: 2, orderType: 0, reqs: [{ pieceCfgId: '布6', count: 1 }, { pieceCfgId: '鱼6', count: 1 }] },
      { slot: 2, kind: 1, orderType: 1, reqs: [{ pieceCfgId: '水7', count: 1 }] },
    ],
    warehouse: { pieces: [], warehouseCap: 5, buyTimes: 0 },
    chestCount: 0, slotCount: 6, buyStaminaTimes: 0,
  };
  const s = summarize(board);
  // 订单现在按价值期望排序，按 slot 取而不是按位置
  const normal = s.orders.find((o) => o.slot === 1);
  const limited = s.orders.find((o) => o.slot === 2);
  check('订单按价值期望降序', s.orders[0].ratio >= s.orders[1].ratio, s.orders.map((o) => o.slot + ':' + o.ratio).join(' '));
  // 布6 售价 14 + 鱼6 售价 12 = 26
  check('普通单金币 = 需求棋子售价合计', normal.reward === 26, `得到 ${normal.reward}`);
  check('普通单性价比 = 金币/体力', normal.ratio === Number((26 / normal.stamina).toFixed(2)), `得到 ${normal.ratio}`);
  // 水7 售价 56，限时单再 +50% = 84
  check('限时单额外 50% 金币', limited.reward === 84, `得到 ${limited.reward}`);
  check('限时单标记为预估', limited.rewardEstimated === true);
  check('orderReward 直接调用一致', orderReward([{ pieceCfgId: '水7', count: 1 }], 1) === 84);
}

console.log('物品栏快照');
{
  const client = makeClient({ cells: [[201, 2, '水1']], warehouse: [[77, '鱼3'], [78, '布4']] });
  const s = summarize(client.board);
  check('容量与占用', s.warehouse.cap === 5 && s.warehouse.used === 2, JSON.stringify(s.warehouse));
  check('棋子名/等级补全', s.warehouse.pieces[0].name === '鱼饼' && s.warehouse.pieces[0].level === 3, JSON.stringify(s.warehouse.pieces[0]));
  check('未满标记', s.warehouse.full === false);
  const flat = summarize({ cells: [], orders: [], warehouse: { pieces: [{ uid: 5, pieceCfgId: '水2' }], warehouseCap: 1 } });
  check('兼容扁平结构', flat.warehouse.pieces[0].uid === 5 && flat.warehouse.full === true, JSON.stringify(flat.warehouse));
}

console.log('放入棋盘（take）');
{
  const client = makeClient({ cells: [[201, 2, '水1'], [202, 2]], warehouse: [[77, '鱼3']] });
  const r = await takeFromWarehouse(client, { pieceUid: 77 });
  check('成功取回', r.ok === true, JSON.stringify(r));
  check('物品栏被清空', client.board.warehouse.pieces.length === 0);
  check('棋盘多了一个鱼3', client.board.cells.filter((c) => c.piece?.pieceCfgId === '鱼3').length === 1);
}
{
  const client = makeClient({ cells: [[201, 2, '水1']], warehouse: [[77, '鱼3']] });
  const r = await takeFromWarehouse(client, { pieceUid: 999 });
  check('编号不存在时拒绝', r.ok === false && /没有这件棋子/.test(r.error), JSON.stringify(r));
}
{
  const client = makeClient({ cells: [[201, 2, '水1'], [202, 1]], warehouse: [[77, '鱼3']] });
  const r = await takeFromWarehouse(client, { pieceUid: 77 });
  check('棋盘没空格时拒绝（半锁格不算）', r.ok === false && /没有空格/.test(r.error), JSON.stringify(r));
}

console.log('放入物品栏（put）');
{
  const client = makeClient({ cells: [[201, 2, '水1'], [202, 2]], warehouse: [] });
  const r = await putToWarehouse(client, { cellId: 201 });
  check('成功存入', r.ok === true, JSON.stringify(r));
  check('棋盘该格已空', !client.board.cells.find((c) => c.cellId === 201)?.piece);
  check('物品栏多一件', client.board.warehouse.pieces.length === 1);
}
{
  const client = makeClient({ cells: [[202, 2]], warehouse: [] });
  const r = await putToWarehouse(client, { cellId: 202 });
  check('空格拒绝', r.ok === false && /是空的/.test(r.error), JSON.stringify(r));
}
{
  const client = makeClient({ cells: [[201, 1, '水1']], warehouse: [] });
  const r = await putToWarehouse(client, { cellId: 201 });
  check('未解锁格拒绝', r.ok === false && /还没解锁/.test(r.error), JSON.stringify(r));
}
{
  const client = makeClient({ cells: [[201, 2, '水1']], warehouse: [[1, '鱼1'], [2, '鱼2']], cap: 2 });
  const r = await putToWarehouse(client, { cellId: 201 });
  check('物品栏满时拒绝', r.ok === false && /已满/.test(r.error), JSON.stringify(r));
}

console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
process.exit(failed ? 1 : 0);
