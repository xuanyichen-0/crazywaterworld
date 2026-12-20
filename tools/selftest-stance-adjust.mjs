// 挑战「支持站位调整」回归：只换站位不改阵容、触发阈值、设置与页面接线。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runStages } from '../src/stages.mjs';
import { adjustStance, stancePlan, stanceSignature, stanceVariants } from '../src/stance-adjust.mjs';

let passed = 0, total = 0;
const tests = [];
const test = (name, work) => tests.push({ name, work });
const root = path.resolve(import.meta.dirname, '..');
const table = data => ({ data });

const config = {
  tables: {
    StageCfg: table(Array.from({ length: 20 }, (_, i) => ({ stage: i + 1, playerLevel: 1 }))),
    FormationTypePositionCfg: table([
      { id: 1, index: 1, position: [1, 1] }, { id: 1, index: 2, position: [2, 2] },
      { id: 1, index: 3, position: [3, 3] }, { id: 1, index: 4, position: [4, 4] },
      { id: 1, index: 5, position: [5, 5] }, { id: 2, index: 1, position: [9, 9] },
    ]),
  },
};
const formation = (seats = [[1, 1], [2, 2], [3, 3]]) => ({
  presetId: 1, petUid: 0,
  heroPositions: seats.map(([x, y], index) => ({ heroId: `hero${index + 1}`, pos: { x, y } })),
});

test('归一化触发次数并要求失败停止次数高于阈值', () => {
  assert.deepEqual(stancePlan({ progression: { stanceAdjust: true, stanceAdjustFailures: 50 } }, { maxFailures: 200 }),
    { enabled: true, failures: 50 });
  assert.equal(stancePlan({}, { enabled: true, failures: 10, maxFailures: 200 }).failures, 20, '低于 20 收敛到 20');
  assert.equal(stancePlan({}, { enabled: true, failures: 500, maxFailures: 200 }).failures, 99, '高于 99 收敛到 99');
  assert.equal(stancePlan({}, { enabled: true, failures: 50, maxFailures: 50 }).enabled, false, '停止次数不高于阈值时停用');
  assert.equal(stancePlan({}, { enabled: false }).enabled, false);
});

test('候选站位只用当前阵型允许的格位，英雄/阵型/海兽不变且可复现', () => {
  const base = formation();
  const variants = stanceVariants(config, base, { rounds: 12 });
  assert.ok(variants.length > 1);
  assert.equal(new Set(variants.map(stanceSignature)).size, variants.length, '候选站位不重复');
  const allowed = new Set(config.tables.FormationTypePositionCfg.data
    .filter(row => row.id === 1).map(row => row.position.join(',')));
  for (const variant of variants) {
    assert.equal(variant.presetId, 1);
    assert.equal(variant.petUid, 0);
    assert.deepEqual(variant.heroPositions.map(p => p.heroId), ['hero1', 'hero2', 'hero3']);
    assert.equal(new Set(variant.heroPositions.map(p => `${p.pos.x},${p.pos.y}`)).size, 3, '同一站位不能放两个英雄');
    for (const p of variant.heroPositions) assert.ok(allowed.has(`${p.pos.x},${p.pos.y}`), '使用了不允许的格位');
  }
  assert.deepEqual(stanceVariants(config, base, { rounds: 12 }), variants, '同输入应可复现');
  assert.deepEqual(stanceVariants({ tables: { FormationTypePositionCfg: table([{ id: 1, position: [1, 1] }]) } }, base), [],
    '格位不足时返回空');
});

test('调整站位会读取主线阵型并写回，跳过当前站位与已试过的方案', async () => {
  const calls = [];
  const client = {
    connected: true,
    async request(name, body) {
      calls.push({ name, body });
      if (name === 'GetFormationRequest') return { formation: formation() };
      if (name === 'SaveFormationRequest') return { formation: body.formation };
      throw new Error('unexpected ' + name);
    },
  };
  const first = await adjustStance(client, config, {});
  assert.equal(first.changed, true);
  assert.equal(first.heroes, 3);
  assert.notEqual(first.signature, stanceSignature(formation()));
  assert.deepEqual(calls.map(c => c.name), ['GetFormationRequest', 'SaveFormationRequest']);
  assert.equal(calls[1].body.module, 1);
  assert.equal(calls[1].body.formation.presetId, 1);

  const second = await adjustStance(client, config, { tried: first.tried });
  assert.equal(second.changed, true);
  assert.notEqual(second.signature, first.signature, '不能重复已试过的站位');
  assert.ok(second.tried.includes(first.signature));

  const noSeats = { connected: true, async request() { return { formation: formation() }; } };
  const exhausted = await adjustStance(noSeats, { tables: { FormationTypePositionCfg: table([]) } }, {});
  assert.equal(exhausted.changed, false);
  assert.match(exhausted.reason, /没有可用/);
});

test('连续挑战在失败达到阈值时调整站位，达到失败停止次数后停下', async () => {
  const calls = [], stance = [];
  const client = {
    connected: true,
    async request(name, body) {
      calls.push({ name, body });
      if (name === 'ChallengeStageRequest') return { initialData: { mainlineStage: body.stage }, stats: { isLeftWin: false } };
      if (name === 'GetFormationRequest') return { formation: formation() };
      if (name === 'SaveFormationRequest') return { formation: body.formation };
      throw new Error('unexpected ' + name);
    },
  };
  const result = await runStages(client, { level: 37, mainlineStage: 1 }, config, {
    allowMutate: true, maxFailures: 5, maxWins: Infinity,
    wait: () => Promise.resolve(),
    stanceAdjust: { enabled: true, failures: 2 },
    onStance: event => stance.push(event),
  });
  assert.equal(calls.filter(c => c.name === 'ChallengeStageRequest').length, 5);
  assert.equal(calls.filter(c => c.name === 'SaveFormationRequest').length, 2, '第 2、4 次连败各调整一次');
  assert.equal(stance.length, 2);
  assert.deepEqual(stance.map(s => s.failures), [2, 4]);
  assert.ok(stance.every(s => s.changed));
  assert.match(result.reason, /连续战败 5 次/);

  const off = [];
  await runStages(client, { level: 37, mainlineStage: 1 }, config, {
    allowMutate: true, maxFailures: 2, wait: () => Promise.resolve(),
    stanceAdjust: { enabled: false, failures: 2 }, onStance: e => off.push(e),
  });
  assert.equal(off.length, 0, '开关关闭时不触发');
});

test('设置、服务端、挑战页与挂机链路均有站位调整接线', () => {
  const settings = fs.readFileSync(path.join(root, 'src', 'automation-settings.mjs'), 'utf8');
  assert.match(settings, /stanceAdjust: false, stanceAdjustFailures: 50/);
  assert.match(settings, /'progression\.stanceAdjustFailures': int\(99, 20\)/);
  const server = fs.readFileSync(path.join(root, 'src', 'server.mjs'), 'utf8');
  assert.match(server, /const stanceAdjust = stancePlan\(/);
  const ui = fs.readFileSync(path.join(root, 'src', 'ui', 'console.tsx'), 'utf8');
  assert.match(ui, /aria-label="支持站位调整"/);
  assert.match(ui, /aria-label="站位调整触发失败次数"/);
  assert.match(ui, /失败达到设定次数后继续调整站位/);
  const page = fs.readFileSync(path.join(root, 'src', 'page.mjs'), 'utf8');
  assert.match(page, /stanceAdjustEnabled/);
  assert.match(page, /失败停止次数需高于站位调整触发失败次数/);
  const configUi = fs.readFileSync(path.join(root, 'src', 'settings-ui.js'), 'utf8');
  assert.match(configUi, /configField\('progression\.stanceAdjust'/);
  const auto = fs.readFileSync(path.join(root, 'src', 'challenge-automation.mjs'), 'utf8');
  assert.match(auto, /adjustStance\(client, config/);
});

for (const { name, work } of tests) {
  total++;
  await work();
  passed++;
  console.log('通过：' + name);
}
console.log(`挑战站位调整测试 ${passed}/${total} 通过`);
