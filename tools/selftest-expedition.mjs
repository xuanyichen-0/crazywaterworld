import assert from 'node:assert/strict';
import { expeditionRaids, expeditionStages, buffScore, planExpedition } from '../src/expedition.mjs';
import { loadConfig } from '../src/config.mjs';

const config = loadConfig();
const raids = expeditionRaids(config);
assert.ok(raids.length > 0, '远征副本地图存在');
assert.ok(raids.every(r => Number.isInteger(r.raidId) && r.raidId > 0), 'raidId 有效');
assert.ok(raids.some(r => /^远征·副本\d+$/.test(r.name)), '副本名按 dungeonParam 展开');

const stages = expeditionStages(config, 1001);
assert.ok(stages.length > 0, '副本 1001 有配置关卡');
assert.ok(stages.every((s, i) => i === 0 || s.stageId > stages[i - 1].stageId), '关卡按 stageId 升序');

// 增益评分：恢复/生命类优先于攻击类，未知最低。真实属性在 attr[0]。
const buffs = config.tables.ExpeditionBuffsCfg.data;
const revive = buffs.find(b => /复活/.test(b.buffName || ''));
const lifeBuff = buffs.find(b => Array.isArray(b.attr) && /生命/.test(String(b.attr[0] || '')));
const attackBuff = buffs.find(b => Array.isArray(b.attr) && /攻击/.test(String(b.attr[0] || '')));
assert.ok(revive && lifeBuff && attackBuff);
assert.ok(buffScore(revive) > buffScore(attackBuff), '复活类增益评分高于攻击类');
assert.ok(buffScore(lifeBuff) > buffScore(attackBuff), '生命类增益评分高于攻击类');
assert.equal(buffScore(null), -1);

// 只规划已开启的动作。
const state = { active: { raidId: 1001, name: '远征·副本1', passedStage: 5, clearedCount: 5, totalStages: 15, gotFinal: false },
  nextStage: { stageId: 100106 }, canSweep: true, canChallenge: true, canFinal: false,
  recommendedBuffs: [{ name: '复活英雄' }], reason: '' };
const off = planExpedition(state, { expedition: {} });
assert.equal(off.actions.length, 0, '未开启任何动作时没有计划');
const all = planExpedition(state, { expedition: { sweep: true, challenge: true, finalReward: true } });
assert.deepEqual(all.actions.map(a => a.kind), ['expeditionSweep', 'expeditionChallenge']);
assert.equal(all.actions[1].stageId, 100106);
const withFinal = planExpedition({ ...state, canFinal: true, active: { ...state.active, gotFinal: false, allCleared: true } },
  { expedition: { finalReward: true } });
assert.equal(withFinal.actions[0].kind, 'expeditionFinal');

// 阵亡停手：readExpedition 的判定由 canChallenge 标志反映，plan 阶段尊重它。
const stopped = planExpedition({ ...state, canChallenge: false, reason: '有英雄阵亡，已停止自动挑战' },
  { expedition: { challenge: true } });
assert.equal(stopped.actions.length, 0, '阵亡停手时不生成挑战动作');
assert.ok(stopped.notes.some(n => /阵亡/.test(n)));

// 只读接口：用假 client 验证请求参数与字段。
const calls = [];
const fakeClient = {
  request: async (name, body, response) => {
    calls.push({ name, body, response });
    if (name === 'ExpeditionInfoRequest') return { raidId: 1001, passedStage: 5, hero: [{ heroId: '1', hp: 100 }, { heroId: '2', hp: 80 }],
      buff: [], gotFinal: false, endTime: 0, passedRaid: [] };
    return {};
  },
};
const { readExpedition } = await import('../src/expedition.mjs');
const read = await readExpedition(fakeClient, config, { level: 60 }, { expedition: { challenge: true, sweep: true } });
assert.equal(calls[0].name, 'ExpeditionInfoRequest');
assert.deepEqual(calls[0].body, {}, 'InfoRequest 无参数');
assert.equal(read.active.rawPassed, 5, '原始序号保留');
assert.equal(read.active.passedStage, 100105, '序号换算为完整 stageId');
assert.equal(read.active.heroCount, 2);
assert.equal(read.canChallenge, true);
assert.equal(read.canSweep, true);
assert.equal(read.nextStage.stageId, 100106);

// 血线保护：低于阈值时 canChallenge=false 且给出原因。
const lowHp = await readExpedition(fakeClient, config, { level: 60 }, { expedition: { challenge: true, challengeMinTeamHpPct: 90 } });
assert.equal(lowHp.canChallenge, false);
assert.ok(/血量/.test(lowHp.reason));
// 阵亡守卫。
const deadClient = { request: async (name) => name === 'ExpeditionInfoRequest'
  ? { raidId: 1001, passedStage: 5, hero: [{ heroId: '1', hp: 0 }], buff: [], gotFinal: false } : {} };
const dead = await readExpedition(deadClient, config, { level: 60 }, { expedition: { challenge: true, challengeStopOnHeroDeath: true } });
assert.equal(dead.canChallenge, false);
assert.ok(/阵亡/.test(dead.reason));

// 未同步状态：不产生动作。
const empty = await readExpedition({ request: async () => ({}) }, config, { level: 60 }, { expedition: { challenge: true } });
assert.ok(empty.reason);

console.log('selftest-expedition: 15 assertions passed');
