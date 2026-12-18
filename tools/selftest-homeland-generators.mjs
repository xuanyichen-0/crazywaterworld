// 家园生成器：次数不足时现场补造一台（同款允许并存）、同组多台合计使用、
// 副产物挤满棋盘时自动合并腾格。
import assert from 'node:assert/strict';
import { tables, craftToTarget, craftTargets } from '../src/homeland.mjs';

let passed = 0;
const test = async (name, work) => { await work(); passed++; console.log('通过：' + name); };

const tb = tables();
const nextOf = (id) => tb.byId.get(id)?.nextId ?? '';

// 迷你棋盘：固定格数，全部已解锁；生成器按 produceLeft 判定（-1 = 无限次）
function fixture({ cells: size = 40, stamina = 300 } = {}) {
  const board = { cells: [], orders: [], warehouse: { pieces: [] } };
  for (let id = 1; id <= size; id += 1) board.cells.push({ cellId: id, state: 2, piece: null });
  let left = stamina;
  const produceLog = [];

  const findCell = (cellId) => board.cells.find((cell) => cell.cellId === cellId);
  const emptyCell = () => board.cells.find((cell) => !cell.piece);
  const put = (pieceCfgId, produceLeft = 0) => {
    const cell = emptyCell();
    if (!cell) throw new Error('服务端：棋盘已满');
    cell.piece = { pieceCfgId, produceLeft };
    return cell;
  };
  const free = () => board.cells.filter((cell) => !cell.piece).length;

  const client = {
    connected: true,
    request: async (name, payload) => {
      if (name === 'DualCombineInfoRequest') return structuredClone(board);
      if (name === 'AllResourceRequest') return { list: [{ res: 8, amount: left }] };
      if (name === 'DualCombineProduceRequest') {
        const cell = findCell(payload.cellId);
        const genId = cell?.piece?.pieceCfgId;
        if (!genId) throw new Error('no such cell');
        const gen = cell.piece.produceLeft;
        if (gen === 0) throw new Error('produceLeft is 0');
        const out = genId === '玻璃5' ? '水1' : genId === '塑料5' ? '玻璃1' : '';
        if (!out) throw new Error('这台不产东西');
        if (!free()) throw new Error('space full');
        if (left <= 0) throw new Error('stamina not enough');
        left -= 1;
        produceLog.push(out);
        if (gen > 0) {
          cell.piece.produceLeft = gen - 1;
          if (cell.piece.produceLeft === 0) cell.piece = null;
        }
        const target = put(out);
        return { newPiece: { piece: { pieceCfgId: out }, cellId: target.cellId } };
      }
      throw new Error('未预期请求：' + name);
    },
    sendWatch: async (name, payload) => {
      if (name !== 'DualCombineMoveRequest') throw new Error('未预期发送：' + name);
      const from = findCell(payload.fromCellId);
      const to = findCell(payload.toCellId);
      const id = from?.piece?.pieceCfgId;
      if (!id || !to?.piece) throw new Error('cannot merge empty cell');
      if (to.piece.pieceCfgId !== id) throw new Error('cannot merge different pieces');
      const next = nextOf(id);
      if (!next) throw new Error('max level');
      // 合出来的新生成器要带剩余次数（真实服务端会下发；无限次是 -1）
      const gen = tb.produce.find((row) => row.produceid === next);
      const produceLeft = gen ? (Number(gen.count) === 0 ? -1 : Number(gen.count)) : 0;
      to.piece = { pieceCfgId: next, produceLeft };
      from.piece = null;
    },
  };
  return { client, board, put, free, produceLog, staminaLeft: () => left };
}

const countOf = (board, id) => board.cells.filter((cell) => cell.piece?.pieceCfgId === id).length;

try {
  await test('生成器次数不足时自动补造同款（海水过滤器 12 次 / 7 级水需 64 次）', async () => {
    const f = fixture({ stamina: 400 });
    f.put('玻璃5', 2);
    f.put('塑料5', -1);
    const result = await craftToTarget(f.client, { target: '水7', budget: 400 });
    assert.equal(result.ok, true, '应合出水7：' + (result.error || ''));
    assert(countOf(f.board, '水7') >= 1, '棋盘上应出现水7');
    assert(result.builtGenerators >= 5, '玻璃5 只剩 2 次，64 次产出应补造约 5 台，实际 ' + result.builtGenerators);
  });

  await test('同组多台生成器合计使用，够用时不再白造', async () => {
    const f = fixture({ stamina: 300 });
    f.put('玻璃5', 5);
    f.put('玻璃5', 3);
    f.put('塑料5', -1);
    const result = await craftToTarget(f.client, { target: '水4', budget: 200 });
    assert.equal(result.ok, true, '应合出水4：' + (result.error || ''));
    assert.equal(result.builtGenerators, 0, '两台合计 8 次够 8 个水1，不应再补造');
    assert.equal(f.produceLog.filter((id) => id === '水1').length, 8);
  });

  await test('副产物挤满棋盘时自动合并腾出空格', async () => {
    const f = fixture({ cells: 8, stamina: 200 });
    f.put('玻璃5', 10);
    f.put('塑料5', -1);
    f.put('水1');
    f.put('水2');
    f.put('鱼皮1');
    f.put('鱼皮1');
    f.put('家具1');
    f.put('家具1');
    assert.equal(f.free(), 0, '初始应满盘');
    const result = await craftToTarget(f.client, { target: '水3', budget: 100 });
    assert.equal(result.ok, true, '满盘也要能自救合出水3：' + (result.error || ''));
    assert(countOf(f.board, '水3') >= 1);
    assert(result.merged > 0, '应发生合并');
  });

  await test('目标清单按同组合计次数估算，不再显示「生成器次数不足」', async () => {
    const f = fixture({ cells: 20 });
    f.put('玻璃5', 4);
    f.put('塑料5', -1);
    const rows = craftTargets(f.board).filter((row) => row.group === '水');
    const deep = rows.find((row) => row.pieceCfgId === '水7');
    assert(deep, '应列出 7 级水');
    assert.equal(deep.craftable, true);
    assert.equal(deep.unlimited, false, '水组只有有限次生成器');
    assert.equal(deep.blocked, '', '不应被次数不足标红');
    assert(deep.cost > 0, '应给出体力估算');
  });
} finally {
  console.log(`家园生成器自测通过：${passed} 项`);
}
