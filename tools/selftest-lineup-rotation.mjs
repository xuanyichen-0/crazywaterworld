import assert from 'node:assert/strict';
import { runStages } from '../src/stages.mjs';
import { runTrialStages } from '../src/trials.mjs';
import {
  createLineupRotationTask, normalizeRotationPlan,
  ROTATION_MAX_LINEUPS, ROTATION_MAX_PER_LINEUP, ROTATION_MAX_TOTAL, ROTATION_MAX_ROUNDS,
} from '../src/lineup-rotation.mjs';

const presets = [
  { id: 'a', name: '阵容甲' },
  { id: 'b', name: '阵容乙' },
  { id: 'c', name: '阵容丙' },
  { id: 'd', name: '阵容丁' },
];
const settings = { lineups: { presets, mainlinePresetId: 'a' } };
const config = {
  tables: {
    StageCfg: { data: Array.from({ length: 200 }, (_, i) => ({ stage: i + 1, playerLevel: 1 })) },
    TrialRaidCfg: { data: [{ raidId: 7, title: '海兽试炼' }] },
    TrialRaidStageCfg: { data: [
      { raidId: 7, stageId: 101, stageLevel: 1, openLevel: 1, power: 1, reward: [] },
      { raidId: 7, stageId: 102, stageLevel: 2, openLevel: 1, power: 1, reward: [] },
      { raidId: 7, stageId: 103, stageLevel: 3, openLevel: 1, power: 1, reward: [] },
      { raidId: 7, stageId: 104, stageLevel: 4, openLevel: 1, power: 1, reward: [] },
      { raidId: 7, stageId: 105, stageLevel: 5, openLevel: 1, power: 1, reward: [] },
    ] },
  },
};
const noWait = () => Promise.resolve();

function mockClient(won = true) {
  return { connected: true, request: async (_name, { stage }) => ({
    initialData: { mainlineStage: stage }, stats: { isLeftWin: won },
  }) };
}
function trialClient(won = true) {
  let passed = 0;
  return { connected: true, request: async (name, payload) => {
    if (name === 'TrialRaidInfoRequest') return { raid: { raidId: payload.raidId, passedStage: passed } };
    if (name === 'TrialRaidChallengeRequest') {
      if (won) passed = payload.stageId;
      return { raidId: payload.raidId, stageId: payload.stageId };
    }
    throw new Error('非预期协议：' + name);
  } };
}

function fixture(won = true, wait = noWait, client = mockClient(won)) {
  const player = { mainlineStage: 1, level: 100 };
  const used = [];
  const open = async () => ({ client, player, config, schedule: work => work(),
    wait, makeExecutor: presetId => async (work) => { used.push(presetId); return work(); } });
  return { client, player, used, open };
}

function finished(task) {
  return new Promise(resolve => {
    const origin = task.view;
    const check = setInterval(() => {
      if (!origin().running) { clearInterval(check); resolve(origin()); }
    }, 2);
  });
}

const tests = [];
const test = (name, work) => tests.push([name, work]);

test('计划校验：默认主线、规范化字段与总次数', () => {
  const plan = normalizeRotationPlan({ steps: [{ lineupId: 'a', count: 2 }, { lineupId: 'c', count: 3 }] }, settings, config);
  assert.deepEqual(plan, {
    mode: 'mainline', raidId: null, raidName: '', rounds: 1,
    steps: [
      { lineupId: 'a', name: '阵容甲', count: 2 },
      { lineupId: 'c', name: '阵容丙', count: 3 },
    ],
    perRoundBattles: 5, totalBattles: 5,
  });
});

test('计划校验：拒绝空步骤、超量阵容、重复阵容与已删除阵容', () => {
  assert.throws(() => normalizeRotationPlan({ steps: [] }, settings, config), /一轮请选择/);
  assert.throws(() => normalizeRotationPlan({ steps: Array.from({ length: ROTATION_MAX_LINEUPS + 1 }, () => ({ lineupId: 'a', count: 1 })) }, settings, config), /一轮请选择/);
  assert.throws(() => normalizeRotationPlan({ steps: [{ lineupId: 'a', count: 1 }, { lineupId: 'a', count: 2 }] }, settings, config), /重复/);
  assert.throws(() => normalizeRotationPlan({ steps: [{ lineupId: 'missing', count: 1 }] }, settings, config), /请重新选择/);
  assert.throws(() => normalizeRotationPlan({ steps: [{ lineupId: '', count: 1 }] }, settings, config), /请选择已保存的阵容/);
});

test('计划校验：单阵容与每轮总次数上限提高到 500', () => {
  assert.throws(() => normalizeRotationPlan({ steps: [{ lineupId: 'a', count: 0 }] }, settings, config), /1–/);
  assert.throws(() => normalizeRotationPlan({ steps: [{ lineupId: 'a', count: 1.5 }] }, settings, config), /整数/);
  assert.throws(() => normalizeRotationPlan({ steps: [{ lineupId: 'a', count: ROTATION_MAX_PER_LINEUP + 1 }] }, settings, config), /1–/);
  const legal = normalizeRotationPlan({ steps: [{ lineupId: 'a', count: 500 }] }, settings, config);
  assert.equal(legal.perRoundBattles, 500);
  assert.throws(() => normalizeRotationPlan({ steps: [{ lineupId: 'a', count: 300 }, { lineupId: 'b', count: 300 }] }, settings, config),
    new RegExp(`每轮最多挑战 ${ROTATION_MAX_TOTAL} 次`));
});

test('计划校验：轮次 1–10 与试炼副本选择', () => {
  for (const bad of [0, 11, 1.5, 'x']) {
    assert.throws(() => normalizeRotationPlan({ steps: [{ lineupId: 'a', count: 1 }], rounds: bad }, settings, config), /挑战轮次/);
  }
  const plan = normalizeRotationPlan({ mode: 'trial', raidId: '7', rounds: 10,
    steps: [{ lineupId: 'b', count: 50 }, { lineupId: 'c', count: 50 }] }, settings, config);
  assert.equal(plan.mode, 'trial');
  assert.equal(plan.raidId, 7);
  assert.equal(plan.raidName, '海兽试炼');
  assert.equal(plan.perRoundBattles, 100);
  assert.equal(plan.totalBattles, 1000);
  assert.throws(() => normalizeRotationPlan({ mode: 'trial', steps: [{ lineupId: 'a', count: 1 }] }, settings, config), /有效的试炼副本/);
  assert.throws(() => normalizeRotationPlan({ mode: 'other', steps: [{ lineupId: 'a', count: 1 }] }, settings, config), /主线推关或试炼副本/);
});

test('runStages：maxBattles 精确限制战斗次数', async () => {
  const client = mockClient(true);
  const player = { mainlineStage: 1, level: 100 };
  let battles = 0;
  const result = await runStages(client, player, config, {
    allowMutate: true, maxBattles: 3, maxFailures: 3, wait: noWait,
    onBattle: () => { battles++; },
  });
  assert.equal(battles, 3);
  assert.equal(result.wins, 3);
  assert.match(result.reason, /已完成 3 次挑战/);
});

// A win resets the consecutive-failure streak, so `wins + failures` is not the
// number of battles fought. Both executors must cap on a dedicated total.
test('mainline：胜负交替时 maxBattles 精确限制场次', async () => {
  let attempt = 0;
  const client = { connected: true, request: async (_name, { stage }) => ({
    initialData: { mainlineStage: stage }, stats: { isLeftWin: attempt++ % 2 === 0 },
  }) };
  const player = { mainlineStage: 1, level: 100 };
  let reports = 0;
  const result = await runStages(client, player, config, {
    allowMutate: true, maxBattles: 10, maxFailures: 10, wait: noWait,
    onBattle: info => { assert.equal(info.battles, ++reports); },
  });
  assert.equal(reports, 10, '不能因为胜负交替而超打');
  assert.equal(result.battles, 10);
  assert.match(result.reason, /已完成 10 次挑战/);
});

test('trial：胜负交替时 maxBattles 精确限制场次', async () => {
  let passed = 0, attempt = 0;
  const client = { connected: true, request: async (name, payload) => {
    if (name === 'TrialRaidInfoRequest') return { raid: { raidId: payload.raidId, passedStage: passed } };
    if (name === 'TrialRaidChallengeRequest') {
      if (attempt++ % 2 === 0) passed = payload.stageId;
      return { raidId: payload.raidId, stageId: payload.stageId };
    }
    throw new Error('非预期协议：' + name);
  } };
  let reports = 0;
  const result = await runTrialStages(client, { level: 100 }, config, 7, {
    maxBattles: 4, maxFailures: 10, wait: noWait,
    onBattle: info => { assert.equal(info.battles, ++reports); },
  });
  assert.equal(reports, 4);
  assert.equal(result.battles, 4);
  assert.match(result.reason, /已完成 4 次挑战/);
});

test('轮换：单批次出错只影响该阵容，其余阵容继续', async () => {
  const { open, used } = fixture(true);
  const flaky = async () => ({ ...(await open()), makeExecutor: presetId => async (work) => {
    used.push(presetId);
    if (presetId === 'a') throw new Error('临时锁清理失败');
    return work();
  } });
  const errors = [], events = [];
  const task = createLineupRotationTask();
  const plan = normalizeRotationPlan({ steps: [{ lineupId: 'a', count: 1 }, { lineupId: 'b', count: 2 }] }, settings, config);
  task.start(plan, flaky, error => errors.push(error.message), event => events.push(event.type));
  const state = await finished(task);
  assert.equal(state.running, false);
  assert.equal(state.steps[0].status, 'error');
  assert.match(state.steps[0].reason, /临时锁清理失败/);
  assert.equal(state.steps[1].status, 'done');
  assert.equal(state.steps[1].battles, 2);
  assert.equal(state.completedBattles, 2);
  assert.deepEqual(errors, [], '单批次错误不应上报为整个任务失败');
  assert.equal(events.filter(type => type === 'step-error').length, 1);
  assert.ok(events.includes('step-done'));
});

test('轮换：连续 3 个批次出错才停止轮换', async () => {
  const { open, used } = fixture(true);
  const alwaysFail = async () => ({ ...(await open()), makeExecutor: presetId => async () => {
    used.push(presetId); throw new Error('批次故障');
  } });
  const task = createLineupRotationTask();
  const plan = normalizeRotationPlan({ steps: [
    { lineupId: 'a', count: 1 }, { lineupId: 'b', count: 1 },
    { lineupId: 'c', count: 1 }, { lineupId: 'd', count: 1 },
  ] }, settings, config);
  const errors = [];
  task.start(plan, alwaysFail, error => errors.push(error.message));
  const state = await finished(task);
  assert.equal(errors.length, 1, '只有整体停止才上报任务错误');
  assert.equal(used.length, 3);
  assert.deepEqual(state.steps.map(step => step.status), ['error', 'error', 'error', 'pending']);
  assert.match(state.reason, /连续 3 个阵容批次出错/);
});

test('轮换：按阵容顺序执行各自次数并统计战果', async () => {
  const { player, used, open } = fixture(true);
  const task = createLineupRotationTask();
  const plan = normalizeRotationPlan({ steps: [{ lineupId: 'a', count: 2 }, { lineupId: 'b', count: 3 }] }, settings, config);
  const progress = [];
  task.start(plan, open, null, event => progress.push(event.type));
  const state = await finished(task);
  assert.deepEqual(used, ['a', 'a', 'b', 'b', 'b']);
  assert.equal(state.completedBattles, 5);
  assert.equal(state.wins, 5);
  assert.equal(state.failures, 0);
  assert.equal(state.lineupPhase, 'idle');
  assert.equal(state.lineupRestorePending, false);
  assert.deepEqual(state.steps.map(step => [step.battles, step.status]), [[2, 'done'], [3, 'done']]);
  assert.equal(player.mainlineStage, 6);
  assert.ok(progress.includes('step-start') && progress.includes('step-done') && progress.includes('finished'));
  assert.match(state.reason, /全部完成：1 轮 × 5 次\/轮 = 5 次挑战（胜 5 次，负 0 次）/);
  assert.equal(state.steps[0].reason, '本轮已达成设定次数', '步骤原因不应重复显示本轮计数');
});

test('轮换：多轮重复顺序，逐轮重置计数并保留累计战果', async () => {
  const { player, used, open } = fixture(true);
  const task = createLineupRotationTask();
  const plan = normalizeRotationPlan({ rounds: 3,
    steps: [{ lineupId: 'a', count: 2 }, { lineupId: 'b', count: 1 }] }, settings, config);
  const rounds = [];
  task.start(plan, open, null, event => { if (event.type === 'round-start') rounds.push(event.round); });
  const state = await finished(task);
  assert.deepEqual(rounds, [1, 2, 3]);
  assert.deepEqual(used, ['a', 'a', 'b', 'a', 'a', 'b', 'a', 'a', 'b']);
  assert.equal(state.round, 3);
  assert.equal(state.completedBattles, 9);
  assert.deepEqual(state.steps.map(step => [step.battles, step.roundBattles, step.status]), [[6, 2, 'done'], [3, 1, 'done']]);
  assert.equal(player.mainlineStage, 10);
  assert.match(state.reason, /3 轮 × 3 次\/轮 = 9 次挑战/);
});

test('轮换：试炼模式按副本逐场挑战并保留主线进度', async () => {
  const { player, used, open } = fixture(true, noWait, trialClient(true));
  const task = createLineupRotationTask();
  const plan = normalizeRotationPlan({ mode: 'trial', raidId: 7, rounds: 2,
    steps: [{ lineupId: 'a', count: 2 }] }, settings, config);
  task.start(plan, open);
  const state = await finished(task);
  assert.deepEqual(used, ['a', 'a', 'a', 'a']);
  assert.equal(state.mode, 'trial');
  assert.equal(state.raidId, 7);
  assert.equal(state.rounds, 2);
  assert.equal(state.completedBattles, 4);
  assert.equal(state.wins, 4);
  assert.equal(state.failures, 0);
  assert.equal(state.steps[0].roundBattles, 2);
  assert.equal(state.steps[0].battles, 4);
  assert.equal(player.mainlineStage, 1, '试炼挑战不推进主线关卡');
  assert.deepEqual(state.steps.map(step => [step.battles, step.status]), [[4, 'done']]);
  assert.match(state.reason, /2 轮 × 2 次\/轮 = 4 次挑战/);
});

test('轮换：试炼副本全部通关后提前停止', async () => {
  const { open } = fixture(true, noWait, trialClient(true));
  const task = createLineupRotationTask();
  const plan = normalizeRotationPlan({ mode: 'trial', raidId: 7,
    steps: [{ lineupId: 'a', count: 50 }] }, settings, config);
  task.start(plan, open);
  const state = await finished(task);
  assert.equal(state.completedBattles, 5);
  assert.equal(state.steps[0].status, 'stopped');
  assert.match(state.reason, /已全部通关/);
});

test('轮换：同一账号不可重复开启', async () => {
  const { open } = fixture();
  const task = createLineupRotationTask();
  task.start({ steps: [{ lineupId: 'a', name: '阵容甲', count: 1 }], totalBattles: 1 }, open);
  assert.throws(() => task.start({ steps: [{ lineupId: 'b', name: '阵容乙', count: 1 }], totalBattles: 1 }, open), /已经开启/);
  task.stop();
  await finished(task);
});

test('轮换：停止后标记当前阵容并保留已完成次数', async () => {
  const { open } = fixture(true, () => new Promise(resolve => setTimeout(resolve, 8)));
  const task = createLineupRotationTask();
  task.start({ steps: [{ lineupId: 'a', name: '阵容甲', count: 500 }, { lineupId: 'b', name: '阵容乙', count: 2 }],
    rounds: 1, perRoundBattles: 502, totalBattles: 502 }, open);
  await new Promise(resolve => setTimeout(resolve, 10));
  task.stop('手动停止');
  const state = await finished(task);
  assert.equal(state.running, false);
  assert.equal(state.stopping, false);
  assert.ok(state.steps[0].status !== 'done');
  assert.equal(state.steps[1].status, 'pending');
  assert.match(state.reason, /手动停止/);
  assert.match(state.reason, /已完成 \d+\/502 次挑战/, '停止时也应保留总场次口径');
});

test('轮换：阵容恢复待确认时保留标记，核对后清除', async () => {
  const task = createLineupRotationTask();
  task.start({ steps: [{ lineupId: 'a', name: '阵容甲', count: 1 }], rounds: 1, perRoundBattles: 1, totalBattles: 1 },
    async () => { const error = new Error('阵容待恢复'); error.lineupRestorePending = true; throw error; });
  const state = await finished(task);
  assert.equal(state.lineupRestorePending, true);
  assert.equal(state.lineupPhase, 'pending');
  const restored = task.lineupRestored();
  assert.equal(restored.lineupRestorePending, false);
  assert.equal(restored.lineupPhase, 'idle');
});

let passed = 0;
for (const [name, work] of tests) {
  try { await work(); passed++; console.log('  ok  ' + name); }
  catch (error) { console.error('FAIL  ' + name + '\n      ' + error.message); process.exitCode = 1; }
}
console.log(`\n阵容轮换自测：${passed}/${tests.length} 通过`);
