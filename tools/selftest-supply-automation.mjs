import assert from 'node:assert/strict';
import { filterSupplyCandidates, planProduction, runSupplyAutomation, supplySettingsView } from '../src/supply-automation.mjs';
import { DEFAULT_SETTINGS } from '../src/automation-settings.mjs';

// 默认全部关闭，不替用户开启资源消费。
const view = supplySettingsView(DEFAULT_SETTINGS);
assert.equal(view.enabled, false);
assert.equal(view.produce, false);
assert.equal(view.puzzle, false);
assert.equal(view.autoCompose, false);
assert.equal(DEFAULT_SETTINGS.supplyAuto.produce, false);
assert.equal(DEFAULT_SETTINGS.expedition.enabled, false);

// 生产计划：只投入超过保留量的垃圾袋。
const settings = { supplyAuto: { produce: true, produceBags: ['普通', '稀有', '传说'],
  reserves: { 普通: 10, 优秀: 999, 稀有: 5, 史诗: 3, 传说: 0 } } };
const bags = { '普通补给材料': 25, '稀有补给材料': 5, '史诗补给材料': 20, '传说补给材料': 8 };
const plan = planProduction({}, settings, bags);
assert.equal(plan.length, 2, '普通与传说入选（稀有恰好达保留量、史诗未选）');
assert.equal(plan.find(p => p.key === '普通').num, 15, '普通：25-10=15');
assert.equal(plan.find(p => p.key === '传说').num, 8, '传说：8-0=8');

// 未开启生产或无法读取背包时返回空计划（保守跳过）。
assert.deepEqual(planProduction({}, { supplyAuto: { produce: false } }, bags), []);
assert.deepEqual(planProduction({}, settings, null), []);

// 全选垃圾袋时按所有品质计算。
const allSettings = { supplyAuto: { produce: true, produceBags: [], reserves: { 普通: 0, 优秀: 0, 稀有: 0, 史诗: 0, 传说: 0 } } };
assert.equal(planProduction({}, allSettings, bags).length, 4);

// 只读规划：关闭总开关时不触碰游戏接口。
const calls = [];
const fakeClient = { request: async (name) => { calls.push(name); return {}; } };
const { planSupplyAutomation } = await import('../src/supply-automation.mjs');
const off = await planSupplyAutomation(fakeClient, {}, { level: 60 }, { supplyAuto: { enabled: false } });
assert.equal(off.actions.length, 0);
assert.equal(calls.length, 0, '总开关关闭时不发送任何请求');
assert.ok(off.notes.some(n => /未开启/.test(n)));

// 开启后读取库存：SupplyRequest 无参数，回包 Supply[] 被读取。
const inventoryClient = { request: async (name) => {
  calls.push(name);
  if (name === 'SuppliesRequest') return { Supply: [{ uid: '1', shapeId: 4, supId: '红3格补给1', attr: { attr: 5, value: 100 } }] };
  if (name === 'AllHeroRequest') return { heroes: [{ heroId: 'h1', sups: [{ uid: '2', shapeId: 4 }] }] };
  return {};
} };
const on = await planSupplyAutomation(inventoryClient, {}, { level: 60 }, { supplyAuto: { enabled: true, produce: false } });
assert.ok(calls.includes('SuppliesRequest'));
assert.ok(calls.includes('AllHeroRequest'));
assert.equal(on.inventory.supplies.length, 1);
assert.equal(on.inventory.worn.length, 1);
assert.ok(on.notes.some(n => /补给库存 1 件/.test(n)));

// 排除属性与最低星级真实参与拼图候选筛选。
const candidates = [
  { uid: '1', trait: '压制', star: 5 }, { uid: '2', trait: '威慑', star: 4 },
  { uid: '3', trait: '威慑', star: 2 }, { uid: '4', trait: '威慑', star: 5, locked: true },
];
assert.deepEqual(filterSupplyCandidates(candidates, { supplyAuto: { excludedAttributes: ['压制'], minLevel: 4 } }).map(s => s.uid), ['2'],
  '排除“压制”且只保留 4 星以上、未锁定的补给');
assert.equal(filterSupplyCandidates(candidates, { supplyAuto: {} }).length, 3, '任何配置下都不穿戴已锁定的补给');

// 扫描间隔生效：同一客户端在间隔内不会重复读取库存。
const throttleCalls = [];
const throttled = { request: async name => { throttleCalls.push(name); return {}; } };
const settingsOn = { supplyAuto: { enabled: true, scanIntervalMinutes: 10 } };
const first = await runSupplyAutomation(throttled, {}, { level: 60 }, { getSettings: () => settingsOn });
const second = await runSupplyAutomation(throttled, {}, { level: 60 }, { getSettings: () => settingsOn });
assert.equal(first.actions.length, 0, '首次执行完成规划但没有可执行动作');
assert.equal(second.ran, false, '间隔内不重复扫描');
assert.match(second.reason, /扫描间隔未到/);
assert.deepEqual(throttleCalls, ['SuppliesRequest', 'AllHeroRequest'], '两轮共一次库存读取 + 一次穿戴读取');

console.log('selftest-supply-automation: 24 assertions passed');
