// 两条铁律：
// 1) 棋盘上允许并存多个同款（生成器也一样），点「一键合成」就是在现有基础上再产出一个；
// 2) 网/锁格里的东西对合成没有任何影响——既不阻止合成，也不被当成「已完成」。
//    （它们只是不能在订单 / 合并里当材料，那是另一套判定。）
import assert from 'node:assert/strict';
import { analyze, craftTargets, craftToTarget, summarize, tables, CELL_LOCKED, CELL_HALF_LOCKED, CELL_UNLOCKED } from '../src/homeland.mjs';

let passed = 0;
const test = async (name, work) => { await work(); passed++; console.log('通过：' + name); };

const tb = tables();

function boardWith(cells) {
  return { cells, orders: [], warehouse: { pieces: [] }, chestCount: 0, slotCount: 0 };
}

const cell = (cellId, state, pieceCfgId, produceLeft = 0) => ({
  cellId, state, piece: pieceCfgId ? { pieceCfgId, produceLeft } : null,
});

// 最小可写棋盘：支持 InfoRequest、体力查询、同款移动合并、生成器产出
function fixtureClient(board) {
  const data = structuredClone(board);
  const find = (id) => data.cells.find((item) => item.cellId === id);
  const nextOf = (id) => tables().byId.get(id)?.nextId ?? '';
  const outputOf = (genId) => {
    const libId = tables().genLib.get(genId) || genId;
    const rows = tables().libBy.get(libId) ?? [];
    const piece = rows.map((row) => tables().byId.get(row.pieceId))
      .find((item) => item && item.level === 1);
    return piece?.pieceId ?? '';
  };
  return {
    connected: true,
    request: async (name) => {
      if (name === 'DualCombineInfoRequest') return structuredClone(data);
      if (name === 'AllResourceRequest') return { list: [{ res: 8, amount: 500 }, { res: 4, amount: 1000 }] };
      throw new Error('未预期请求：' + name);
    },
    sendWatch: async (name, payload) => {
      if (name === 'DualCombineMoveRequest') {
        const from = find(payload.fromCellId);
        const to = find(payload.toCellId);
        const id = from?.piece?.pieceCfgId;
        if (!id) throw new Error('empty source');
        if (to?.piece?.pieceCfgId === id) {
          // 同款合并 → 升一级，该格解锁
          to.piece = { pieceCfgId: nextOf(id), produceLeft: 0 };
          to.state = CELL_UNLOCKED;
          from.piece = null;
          return;
        }
        if (to && !to.piece?.pieceCfgId) {
          to.piece = from.piece; to.state = CELL_UNLOCKED; from.piece = null;
          return;
        }
        throw new Error('cannot merge different pieces');
      }
      if (name === 'DualCombineProduceRequest') {
        const gen = find(payload.cellId);
        if (!gen?.piece?.pieceCfgId) throw new Error('no such generator');
        const left = Number(gen.piece.produceLeft);
        if (left === 0) throw new Error('produceLeft empty');
        if (left > 0) gen.piece.produceLeft = left - 1;
        const free = data.cells.find((item) => item.state === CELL_UNLOCKED && !item.piece?.pieceCfgId);
        if (!free) throw new Error('board full');
        const pieceCfgId = outputOf(gen.piece.pieceCfgId);
        free.piece = { pieceCfgId, produceLeft: 0 };
        return { newPiece: { piece: { pieceCfgId } } };
      }
      throw new Error('未预期发送：' + name);
    },
  };
}

await test('网/锁格里的道具仍不能算进订单需求（订单只能交已解锁的）', async () => {
  const target = '家具4';
  const order = { slot: 1, orderId: 7, expireTs: 999, kind: 1, orderType: 1, reqs: [{ pieceCfgId: target, count: 1 }] };
  const board = {
    ...boardWith([cell(101, CELL_UNLOCKED, ''), cell(102, CELL_HALF_LOCKED, target), cell(103, CELL_LOCKED, target)]),
    orders: [order],
  };
  const { orders } = analyze(board);
  assert.equal(orders[0].need.find((n) => n.pieceCfgId === target).have, 0);
  assert.equal(orders[0].ready, false, '缺料时不能标记「可交」');
});

await test('已解锁格里的同款照常计入订单需求', async () => {
  const target = '家具4';
  const order = { slot: 1, orderId: 7, expireTs: 999, kind: 1, orderType: 1, reqs: [{ pieceCfgId: target, count: 1 }] };
  const board = { ...boardWith([cell(101, CELL_UNLOCKED, target), cell(102, CELL_HALF_LOCKED, target)]), orders: [order] };
  const { orders } = analyze(board);
  assert.equal(orders[0].need[0].have, 1);
  assert.equal(orders[0].ready, true);
});

await test('合成目录不再因「锁在网/锁格里」而禁用目标', async () => {
  const target = '水2';
  const board = boardWith([cell(101, CELL_UNLOCKED, ''), cell(102, CELL_HALF_LOCKED, target),
    cell(103, CELL_LOCKED, target), cell(104, CELL_UNLOCKED, '玻璃5', -1)]);
  const row = craftTargets(board).flat().find((item) => item.pieceCfgId === target);
  assert.ok(row, '目标应在合成目录里');
  assert.equal(row.owned, true, '锁定区的同款在目录里仍显示「已有」');
  assert.ok(!row.blocked, '锁定状态不能阻止合成：' + row.blocked);
  assert.equal('unlockable' in row, false, '解锁专用字段应已移除');
  assert.equal('ownedLocked' in row, false);
});

await test('棋盘上已有同款时不再谎报「已完成」，而是照常再合一个', async () => {
  // 两个 水1 可合出第二个 水2，棋盘上原本已有一个 水2
  const board = boardWith([
    cell(1, CELL_UNLOCKED, '水1'), cell(2, CELL_UNLOCKED, '水1'),
    cell(3, CELL_UNLOCKED, '水2'), cell(4, CELL_UNLOCKED, '玻璃5', -1), cell(5, CELL_UNLOCKED, ''),
  ]);
  const client = fixtureClient(board);
  const reply = await craftToTarget(client, { target: '水2' });
  assert.equal(reply.ok, true, String(reply.error));
  assert.equal(reply.already, undefined, '不应再有 already 短路');
  assert.ok(reply.merged >= 1, '应实际合并出第二个 水2');
  const after = await client.request('DualCombineInfoRequest');
  const list = after.cells.filter((item) => item.piece?.pieceCfgId === '水2');
  assert.equal(list.length, 2, '场上应并存两个同款');
});

await test('网/锁格里锁着同款也不影响合成：照样再产出一个', async () => {
  const board = boardWith([
    cell(1, CELL_UNLOCKED, '水1'), cell(2, CELL_UNLOCKED, '水1'),
    cell(3, CELL_HALF_LOCKED, '水2'), cell(4, CELL_UNLOCKED, '玻璃5', -1), cell(5, CELL_UNLOCKED, ''),
  ]);
  const client = fixtureClient(board);
  const reply = await craftToTarget(client, { target: '水2' });
  assert.equal(reply.ok, true, String(reply.error));
  assert.notEqual(reply.code, 'locked', '锁定状态不应成为拦截原因');
  const after = await client.request('DualCombineInfoRequest');
  const locked = after.cells.find((item) => item.cellId === 3);
  assert.equal(locked.state, CELL_HALF_LOCKED, '锁定格不该被这次合成改动');
  assert.equal(locked.piece?.pieceCfgId, '水2');
  const unlocked = after.cells.filter((item) => item.state === CELL_UNLOCKED && item.piece?.pieceCfgId === '水2');
  assert.equal(unlocked.length, 1, '已解锁区应新增一个 水2');
});

await test('目标确实合不出来时如实报错，而不是拿「已有」糊过去', async () => {
  // 家具组没有生成器，棋盘上已有一个 家具4 也一样合不出新的
  const board = boardWith([cell(1, CELL_UNLOCKED, '家具4'), cell(2, CELL_UNLOCKED, '')]);
  const client = fixtureClient(board);
  const reply = await craftToTarget(client, { target: '家具4' });
  assert.equal(reply.ok, false);
  assert.match(String(reply.error || ''), /合不出|没有能产出|生成器/);
});

await test('生成器目标同样按「再产出一台」处理，不因棋盘上有就不做', async () => {
  const genId = '玻璃5';
  assert.ok(tb.genLib.has(genId), '玻璃5 应是生成器');
  const board = boardWith([cell(1, CELL_UNLOCKED, genId, -1), cell(2, CELL_UNLOCKED, '')]);
  const client = fixtureClient(board);
  const reply = await craftToTarget(client, { target: genId });
  // 上游链条的材料不在棋盘上 → 合不出第二台，但必须是「尝试后失败」，不能再是 already
  assert.equal(reply.already, undefined);
  assert.equal(reply.ok, false, '没有材料时不可能凭空造出第二台');
  assert.ok(reply.error, '需要给出可读原因');
});

await test('网/锁格上的生成器仍可点产出，只标 locked 作提示', async () => {
  const genId = [...tb.genLib.keys()][0];
  assert.ok(genId, '配置里应有生成器');
  const board = boardWith([cell(101, CELL_HALF_LOCKED, genId, -1), cell(102, CELL_UNLOCKED, genId, -1)]);
  const { generators } = analyze(board);
  assert.equal(generators.find((gen) => gen.cellId === 101).locked, true);
  assert.equal(generators.find((gen) => gen.cellId === 102).locked, false);
  assert.equal(generators.find((gen) => gen.cellId === 101).state, CELL_HALF_LOCKED);
});

await test('页面数据里网/锁格的道具不标「可使用」，已解锁的才标', async () => {
  const usableId = tb.pieces.find((piece) => piece.type === '可使用')?.pieceId;
  assert.ok(usableId, '配置里应有可使用道具');
  const board = boardWith([cell(101, CELL_UNLOCKED, usableId), cell(102, CELL_LOCKED, usableId)]);
  const { cells } = summarize(board);
  assert.equal(cells.find((c) => c.cellId === 101).usable, true);
  assert.equal(cells.find((c) => c.cellId === 102).usable, false);
});

console.log(`\n同款并存 / 锁定格无关 专项 ${passed}/${passed} 通过`);
