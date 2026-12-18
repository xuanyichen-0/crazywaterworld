// 家园宝箱：左上角的「可下放物品」先下放到棋盘，再自动存入物品栏。
import assert from 'node:assert/strict';
import { drainChests, takeFromChest } from '../src/homeland.mjs';

let passed = 0;
const test = async (name, work) => { await work(); passed++; console.log('通过：' + name); };

function fixture({ chest = 2, cells = 6, cap = 5, drops = ['鱼1', '水2'] } = {}) {
  const board = {
    cells: [], orders: [], chestCount: chest,
    warehouse: { pieces: [], warehouseCap: cap, buyTimes: 0 },
  };
  for (let id = 1; id <= cells; id += 1) board.cells.push({ cellId: id, state: 2, piece: null });
  let uid = 500;
  const taken = [];
  const client = {
    connected: true,
    request: async (name) => {
      if (name === 'DualCombineInfoRequest') return structuredClone(board);
      throw new Error('未预期请求：' + name);
    },
    sendWatch: async (name, payload) => {
      if (name === 'DualCombineTakeFromChestRequest') {
        if (board.chestCount <= 0) throw new Error('chest is empty');
        const cell = board.cells.find((item) => !item.piece);
        if (!cell) throw new Error('space full');
        board.chestCount -= 1;
        uid += 1;
        const pieceCfgId = drops[taken.length % drops.length];
        cell.piece = { pieceCfgId, uid, produceLeft: 0 };
        taken.push(pieceCfgId);
        return;
      }
      if (name === 'DualCombinePutToWarehouseRequest') {
        const cell = board.cells.find((item) => item.cellId === Number(payload.cellId));
        if (!cell?.piece) throw new Error('empty cell');
        board.warehouse.pieces.push({ piece: { ...cell.piece } });
        cell.piece = null;
        return;
      }
      throw new Error('未预期发送：' + name);
    },
  };
  return { client, board, taken, dropCount: () => board.cells.filter((c) => c.piece).length };
}

try {
  await test('宝箱先下放到棋盘，再自动存入物品栏', async () => {
    const f = fixture();
    const result = await drainChests(f.client);
    assert.equal(result.items.length, 2, '两个宝箱都应下放');
    assert.equal(result.stored, 2, '两件都应存入物品栏');
    assert.equal(result.failed.length, 0);
    assert.equal(f.board.chestCount, 0, '宝箱应清空');
    assert.equal(f.dropCount(), 0, '棋盘上不应残留宝箱物品');
    assert.equal(f.board.warehouse.pieces.length, 2);
  });

  await test('物品栏满时停下，不把物品堆在棋盘上', async () => {
    const f = fixture({ chest: 2, cap: 1 });
    const result = await drainChests(f.client);
    assert.equal(result.stored, 1, '只能存 1 件');
    assert.equal(f.board.chestCount, 1, '剩下的宝箱留着');
    assert.equal(f.dropCount(), 0, '棋盘不留残件');
    assert(result.failed.length >= 1, '要说明物品栏已满');
    assert.match(result.failed[0].error, /物品栏已满/);
  });

  await test('棋盘没有空格时不下放', async () => {
    const f = fixture({ chest: 1, cells: 3 });
    for (const cell of f.board.cells) cell.piece = { pieceCfgId: '鱼1', uid: 900 + cell.cellId, produceLeft: 0 };
    const result = await drainChests(f.client);
    assert.equal(result.items.length, 0);
    assert.equal(f.board.chestCount, 1, '宝箱应保留');
    assert.match(result.failed[0].error, /没有空格/);
  });

  await test('单次取箱返回新格子，便于页面逐条记录', async () => {
    const f = fixture({ chest: 1, cells: 4 });
    const result = await takeFromChest(f.client);
    assert.equal(result.ok, true);
    assert.equal(result.cells.length, 1);
    assert.equal(result.chestCount, 0);
    assert.equal(result.cells[0].pieceCfgId, '鱼1');
  });

  await test('没有宝箱时不发请求', async () => {
    const f = fixture({ chest: 0 });
    const result = await drainChests(f.client);
    assert.equal(result.items.length, 0);
    assert.equal(result.failed.length, 0);
    assert.equal(f.taken.length, 0);
  });
} finally {
  console.log(`家园宝箱自测通过：${passed} 项`);
}
