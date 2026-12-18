// 家园订单：收益口径、选单过滤、防误交，以及自动挂机单轮编排的离线自测。
import assert from 'node:assert/strict';
import { analyze, runOrders, selectBestOrder, runBestOrder, generatorForGroup } from '../src/homeland.mjs';
import { runHomelandRound } from '../src/homeland-automation.mjs';
import { formatLoopStep } from '../src/loop.mjs';

const order = (over = {}) => ({ slot: 1, orderId: 100, kind: 1, orderType: 0, expireTs: 0,
  reqs: [{ pieceCfgId: '鱼9', count: 1 }], ...over });
const board = (orders, cells = []) => ({ cells, orders, warehouse: { pieces: [] } });
let passed = 0;
const test = async (name, work) => { await work(); passed++; console.log('通过：' + name); };

function fixture({ submit, nextOrders, orders = [order()], cells = [] }) {
  const state = { orders, sent: 0 };
  const client = {
    request: async (name) => {
      if (name === 'DualCombineInfoRequest') return board(structuredClone(state.orders), cells);
      // 体力钱包：给足 500，避免选单被「体力不足」过滤掉（体力过滤另有用例）
      if (name === 'AllResourceRequest') return { list: [{ res: 8, amount: 500 }] };
      throw new Error('未预期请求：' + name);
    },
    sendWatch: async (name) => {
      if (name !== 'DualCombineSubmitOrderRequest') throw new Error('未预期发送：' + name);
      state.sent += 1;
      if (submit === 'reject') throw new Error('材料不足');
      state.orders = structuredClone(nextOrders);
    },
  };
  return { client, state };
}

try {
  await test('收益期望用订单全部需求的累计体力，不扣棋盘已有', async () => {
    const orders = analyze(board([
      order({ slot: 1, reqs: [{ pieceCfgId: '鱼9', count: 2 }] }),
    ])).orders;
    assert(orders[0].stamina > 0, '应有累计体力');
    assert.equal(orders[0].remainStamina, orders[0].stamina, '空棋盘时缺口等于累计');
    assert(Math.abs(orders[0].ratio - orders[0].reward / orders[0].stamina) < 0.02, '比值应按累计体力');
  });

  await test('本地显示缺料也照样提交，服务端接受就算成功', async () => {
    const f = fixture({ nextOrders: [order({ orderId: 101 })] });
    const result = await runOrders(f.client, { slots: [1] });
    assert.equal(f.state.sent, 1, '缺料不应阻止发送');
    assert.equal(result.done.length, 1);
    assert.equal(result.failed.length, 0);
    assert.equal(result.pending.length, 0);
  });

  await test('提交后旧单仍在算待确认，不弹失败', async () => {
    const f = fixture({ nextOrders: [order()] });
    const result = await runOrders(f.client, { slots: [1] });
    assert.equal(result.failed.length, 0, '不能报失败');
    assert.equal(result.pending.length, 1);
    assert.equal(result.done.length, 0);
  });

  await test('服务端明确拒绝才记失败', async () => {
    const f = fixture({ submit: 'reject', nextOrders: [order()] });
    const result = await runOrders(f.client, { slots: [1] });
    assert.equal(result.failed.length, 1);
    assert.match(result.failed[0].error, /材料不足/);
  });

  await test('订单已不存在按完成处理', async () => {
    const f = fixture({ nextOrders: [] });
    f.state.orders = [];
    const result = await runOrders(f.client, { slots: [1] });
    assert.equal(result.done.length, 1);
    assert.equal(result.done[0].skipped, true);
  });

  // ---- 最高收益订单选单与自动挂机 -------------------------------------------
  const fishGen = generatorForGroup('鱼');
  const farm = [
    { cellId: 1, state: 2, piece: { pieceCfgId: fishGen, produceLeft: -1 } },
    { cellId: 2, state: 2 }, { cellId: 3, state: 2 }, { cellId: 4, state: 2 },
    { cellId: 5, state: 2 }, { cellId: 6, state: 2 },
  ];
  const mixed = [
    order({ slot: 1, orderId: 11, reqs: [{ pieceCfgId: '鱼2', count: 1 }] }),
    order({ slot: 2, orderId: 22, reqs: [{ pieceCfgId: '鱼9', count: 1 }] }),
    order({ slot: 3, orderId: 33, reqs: [{ pieceCfgId: '鱼5', count: 1 }] }),
  ];

  await test('选单按家园币/体力排序，跳过零收益订单', async () => {
    const picked = selectBestOrder(board(mixed, farm), { stamina: 1000 });
    assert.equal(picked.slot, 3, '鱼5 的性价比高于鱼9，鱼2 收益为 0 不应入选');
    assert.equal(picked.orderId, 33);
    assert(picked.ratio > 0);
  });

  await test('体力不够的订单不入选，避免挂机卡在高成本单上', async () => {
    assert.equal(selectBestOrder(board(mixed, farm), { stamina: 10 }), null,
      '鱼5 需 16 体力、鱼9 需 256 体力，都不该选');
  });

  await test('材料已齐的订单优先于需要耗体力的订单', async () => {
    const ready = [...farm, { cellId: 7, state: 2, piece: { pieceCfgId: '鱼5' } }];
    const picked = selectBestOrder(board(mixed, ready), { stamina: 1000 });
    assert.equal(picked.slot, 3);
    assert.equal(picked.ready, true);
  });

  await test('提交前 orderId 变了就取消，避免误交刷新后的新订单', async () => {
    const f = fixture({ nextOrders: [order({ orderId: 101 })] });
    const result = await runOrders(f.client, { slots: [1], expectedOrderIds: { 1: 999 } });
    assert.equal(f.state.sent, 0, '订单已刷新不应发送');
    assert.equal(result.failed[0]?.code, 'order-changed');
  });

  await test('自动完成最高收益单：已齐料时直接交单，不耗体力', async () => {
    const ready = [...farm, { cellId: 7, state: 2, piece: { pieceCfgId: '鱼5' } }];
    const f = fixture({ orders: mixed, cells: ready, nextOrders: [order({ slot: 3, orderId: 330 })] });
    const result = await runBestOrder(f.client);
    assert.equal(result.ok, true);
    assert.equal(result.selection.slot, 3);
    assert.equal(result.used, 0, '材料已齐不应消耗体力');
    assert.equal(f.state.sent, 1);
  });

  await test('没有可做订单时自动挂机安全跳过，不发请求也不报错', async () => {
    // 只有零收益订单：选单阶段就该放弃，不能进入合成流程去烧体力。
    const zeroReward = [order({ slot: 1, orderId: 11, reqs: [{ pieceCfgId: '鱼2', count: 1 }] })];
    const f = fixture({ orders: zeroReward, cells: farm, nextOrders: zeroReward });
    const result = await runBestOrder(f.client);
    assert.equal(result.skipped, true);
    assert.equal(result.code, 'no-order');
    assert.equal(f.state.sent, 0);
    assert.equal(result.failed.length, 0);
  });

  await test('合成失败时不提交，订单保持原样等下一轮', async () => {
    // 生成器在、体力够，但点生成器时服务端报体力不足：应停止合成且绝不提交。
    const cells = [{ cellId: 1, state: 2, piece: { pieceCfgId: fishGen, produceLeft: -1 } }];
    for (let id = 2; id <= 8; id += 1) cells.push({ cellId: id, state: 2 });
    const orders = [order({ slot: 2, orderId: 22, reqs: [{ pieceCfgId: '鱼5', count: 1 }] })];
    let sent = 0;
    const client = {
      connected: true,
      request: async (name) => {
        if (name === 'DualCombineInfoRequest') return board(orders, cells);
        if (name === 'AllResourceRequest') return { list: [{ res: 8, amount: 400 }] };
        if (name === 'DualCombineProduceRequest') throw new Error('stamina not enough');
        throw new Error('未预期请求：' + name);
      },
      sendWatch: async () => { sent += 1; },
    };
    const result = await runBestOrder(client);
    assert.equal(sent, 0, '合成失败不应提交订单');
    assert.equal(result.ok, false);
    assert.equal(result.failed[0]?.code, 'craft');
    assert.match(result.failed[0].error, /体力不足/);
  });

  await test('主挂机循环按开关执行最高收益订单并归类到 homelandAuto', async () => {
    const ready = [...farm, { cellId: 7, state: 2, piece: { pieceCfgId: '鱼5' } }];
    const f = fixture({ orders: mixed, cells: ready, nextOrders: [order({ slot: 3, orderId: 330 })] });
    const entry = await runHomelandRound(f.client, { enabled: (key) => key === 'homelandAuto' });
    assert.equal(entry.skipped, false);
    assert.equal(entry.taskKey, 'homelandAuto');
    assert.equal(entry.orders, 1, '应记录 1 笔自动交单');
    assert.equal(entry.autoOrder, 3);
    assert.equal(entry.failed, 0);
    assert.equal(f.state.sent, 1);
    // 挂机日志要把细节带出来，而不是只有“家园工坊”四个字。
    assert.match(entry.detail, /自动选单 slot 3/);
    assert.match(entry.detail, /自动交单 1 笔/);
    const line = formatLoopStep({ ...entry, taskKey: 'homelandAuto', category: '家园', note: entry.detail });
    assert.match(line, /家园工坊 · 自动选单 slot 3/);
    assert.match(line, /自动交单 1 笔/);
  });

  await test('开启自动选单但本轮没有可做订单时，给出具体原因并归到 homelandAuto', async () => {
    const zeroReward = [order({ slot: 1, orderId: 11, reqs: [{ pieceCfgId: '鱼2', count: 1 }] })];
    const f = fixture({ orders: zeroReward, cells: farm, nextOrders: zeroReward });
    const entry = await runHomelandRound(f.client, { enabled: (key) => key === 'homelandAuto' });
    assert.equal(entry.skipped, true);
    assert.equal(entry.autoChecked, true);
    assert.equal(entry.taskKey, 'homelandAuto', '没动作时也要把观察状态记在 homelandAuto 上');
    assert.equal(entry.reason, '没有当前可合成且预计体力足够的订单');
    const line = formatLoopStep({ ...entry, taskKey: 'homelandAuto', category: '家园' });
    assert.match(line, /已跳过：没有当前可合成且预计体力足够的订单/);
  });
} finally {
  console.log(`家园订单自测通过：${passed} 项`);
}
