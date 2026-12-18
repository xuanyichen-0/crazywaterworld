import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.mjs';
import {
  normalizeGameSupplies, suppliesToInventory, planPuzzle,
} from '../src/supply-planner.mjs';
import { supplyData, supplyComposePlan, supplyProductionPlan, TOOLS_DATA } from '../src/tools-calc.mjs';

let passed = 0;
function test(name, fn) {
  try { fn(); console.log('  ✓', name); passed++; }
  catch (e) { console.error('  ✗', name, '\n   ', e.message); process.exitCode = 1; }
}

const config = loadConfig();
const shapeCfg = config.tables.HeroSupplyShapeCfg.data;
const shapeId = (name) => shapeCfg.find(r => r.name === name).shapeId;

function disp(uid, shapeName, supId, attrs = []) {
  return { uid: { low: uid, high: 0, unsigned: true }, shapeId: shapeId(shapeName), supId, attr: attrs, lock: false };
}

console.log('补给规划自测');

test('形状/星级/词条映射正确', () => {
  const list = normalizeGameSupplies([
    disp(1, '恶魔手雷', '红4格补给1', [{ attr: 34, value: 335 }]),
    disp(2, '圣辉权杖', '橙4格补给2', [{ attr: 35, value: 1 }]),
  ], config);
  assert.equal(list.length, 2);
  assert.equal(list[0].shape, '恶魔手雷');
  assert.equal(list[0].shapeKnown, true);
  assert.equal(list[0].starLabel, '超凡1星');
  assert.equal(list[0].uid, '1');
  assert.equal(list[1].starLabel, '传说4星');
  assert.ok(list[0].attrs.length >= 1);
});

test('单对象 attr（EnhanceAttrValue）能被识别，不再全落到压制', () => {
  // 真实协议 DispSupply.attr 是单个 {attr,value,rating} 对象，不是数组。
  // id 为 AdditionAttrOverviewCfg 的 1-based 行号：43=压制、34=固伤增加。
  const list = normalizeGameSupplies([
    { uid: { low: 11, high: 0 }, shapeId: shapeId('恶魔手雷'), supId: '红4格补给1', attr: { attr: 43, value: 145, rating: 0 }, lock: false },
    { uid: { low: 12, high: 0 }, shapeId: shapeId('恶魔手雷'), supId: '红4格补给1', attr: { attr: 34, value: 33000, rating: 0 }, lock: false },
  ], config);
  assert.equal(list[0].trait, '压制');
  assert.equal(list[1].trait, '固伤增加');
  const inv = suppliesToInventory(list);
  assert.equal(Object.keys(inv).length, 2, '不应把两种词条合并到同一个兜底词条');
  assert.equal((inv['压制'] ? 1 : 0) + (inv['固伤增加'] ? 1 : 0), 2, '压制与固伤增加各占一个词条桶');
});

test('未知形状被标记但仍保留', () => {
  const list = normalizeGameSupplies([{ uid: 9, shapeId: 999999, supId: '蓝4格补给1', attr: [] }], config);
  assert.equal(list.length, 1);
  assert.equal(list[0].shapeKnown, false);
});

test('uid 支持 int64 对象与数字', () => {
  const list = normalizeGameSupplies([
    { uid: { low: 42, high: 1, unsigned: true }, shapeId: shapeId('恶魔手雷'), supId: '红4格补给1', attr: [] },
    { uid: 7, shapeId: shapeId('恶魔手雷'), supId: '红4格补给1', attr: [] },
  ], config);
  assert.equal(list[0].uid, '42');
  assert.equal(list[1].uid, '7');
});

test('游戏补给转换成工具箱库存', () => {
  const list = normalizeGameSupplies([
    disp(1, '恶魔手雷', '红4格补给1', [{ attr: 34, value: 1 }]),
    disp(2, '恶魔手雷', '红4格补给1', [{ attr: 34, value: 1 }]),
  ], config);
  const inv = suppliesToInventory(list);
  const trait = Object.keys(inv)[0];
  const star = Object.keys(inv[trait])[0];
  assert.equal(inv[trait][star]['恶魔手雷'], 2);
});

test('拼图生成摆法与穿戴方案，UID 对应', () => {
  const list = normalizeGameSupplies([
    disp(1, '恶魔手雷', '红4格补给1', [{ attr: 34, value: 1 }]),
    disp(2, '恶魔手雷', '红4格补给1', [{ attr: 34, value: 1 }]),
  ], config);
  const plan = planPuzzle(list, { heroName: '秦璃', timeLimit: 300 });
  assert.equal(plan.stats.gameSupplies, 2);
  assert.equal(plan.stats.usable, 2);
  assert.ok(plan.result.layout.length >= 1);
  assert.equal(plan.wear.length, plan.result.layout.length);
  for (const w of plan.wear) assert.ok(w.uid, '每件摆法都应带真实 UID');
  const uids = plan.wear.map(w => w.uid);
  assert.equal(new Set(uids).size, uids.length, 'UID 不重复');
});

test('按英雄推荐加权：低星推荐可反超高星非推荐', () => {
  const list = [
    { uid: '1', shape: '恶魔手雷', shapeKnown: true, starLabel: '超凡4星', trait: '固伤增加', attrs: [], locked: false },
    { uid: '2', shape: '恶魔手雷', shapeKnown: true, starLabel: '超凡5星', trait: '生命', attrs: [], locked: false },
  ];
  const plain = planPuzzle(list, { timeLimit: 500 });
  const hero = planPuzzle(list, { heroName: '秦璃', heroWeight: 1, timeLimit: 500 });
  const zero = planPuzzle(list, { heroName: '秦璃', heroWeight: 0, timeLimit: 500 });
  const favor = p => p.result.layout.find(x => x.trait === '固伤增加').score - p.result.layout.find(x => x.trait === '生命').score;
  assert.ok(favor(plain) < 0, '未选英雄时高星级胜出');
  assert.ok(favor(hero) > 0, '选英雄后第 1 推荐词条反超高星级');
  assert.equal(favor(zero), favor(plain), '强度 0 等价于不加权');
  assert.equal(hero.result.heroRecommendation.heroName, '秦璃');
  assert.equal(hero.result.layout.find(x => x.trait === '固伤增加').rank, 0);
  assert.equal(hero.wear.find(w => w.trait === '固伤增加').rank, 0);
  assert.equal(plain.result.heroRecommendation, null);
});

test('锁定补给被标记', () => {
  const s = disp(1, '恶魔手雷', '红4格补给1', []); s.lock = true;
  const list = normalizeGameSupplies([s], config);
  assert.equal(list[0].locked, true);
});

test('合成计划：3件低星合1件高星', () => {
  const ref = TOOLS_DATA.supplyRef;
  const counts = {}; counts[0] = 9;
  const plan = supplyComposePlan({ counts, targetIndex: 1 });
  assert.equal(plan.made, 3);
  assert.ok(plan.gold > 0);
  assert.ok(plan.steps.length >= 1);
});

test('生产计划：碎片计进度', () => {
  const plan = supplyProductionPlan({ shards: { 稀有: 100 }, bags: {} });
  assert.ok(plan.progress > 0);
  assert.equal(plan.usedShards, 100);
});

test('工具箱形状与配置形状高度重合', () => {
  const names = new Set(shapeCfg.map(r => r.name));
  const toolNames = Object.keys(supplyData().shapes);
  const matched = toolNames.filter(n => names.has(n)).length;
  assert.ok(matched >= 40, `应有至少40个形状可映射，实际 ${matched}`);
});

console.log(`\n补给规划自测 ${passed} 项通过`);
