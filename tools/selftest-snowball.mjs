import assert from 'node:assert/strict';
import { applySnowballMove, actionRequest, searchSnowball, snowballState, snowballView, planSnowballStep, runSnowballSolve, applySnowballAction, startSnowballSession, claimSnowballRewards, snowballOpen, snowballPage, snowballParams, buySnowballStamina } from '../src/snowball.mjs';

const config = { tables: {
  SnowBallPartnerCfg: { data: [
    { partnerId: '男伙伴', level: 1, power: 1, bulletCount: 1 }, { partnerId: '男伙伴', level: 2, power: 2, bulletCount: 2 },
    { partnerId: '男伙伴', level: 3, power: 4, bulletCount: 2 }, { partnerId: '男伙伴', level: 4, power: 8, bulletCount: 4 },
    { partnerId: '男伙伴', level: 5, power: 16, bulletCount: 4 }, { partnerId: '男伙伴', level: 6, power: 32, bulletCount: 4 },
    { partnerId: '女伙伴', level: 1, power: 1 }, { partnerId: '女伙伴', level: 2, power: 2 }, { partnerId: '女伙伴', level: 3, power: 4 },
  ] },
  SnowBallItemCfg: { data: [ { itemId: '打雪仗冰冻符', maxUsePerGame: 5 }, { itemId: '打雪仗火焰符', maxUsePerGame: 5 } ] },
} };

// snapshot 形状按协议 DispSnowballSnapshot 构造。
const snap = ({ partner = [], rest = [], battlefield = [], itemUse = [], frozen = false } = {}) => ({ partner, rest, battlefield, itemUse, round: 1, score: 0, frozen });
const onBoard = (index, name, level) => ({ index, name, level });
const enemy = (row, col, name, hp) => ({ index: (row - 1) * 5 + (col - 1), name, hp, maxHp: hp });
const token = (row, col, name) => ({ index: (row - 1) * 5 + (col - 1), name, hp: 0, maxHp: 0 });

// ---- 协议映射 ----
const state = snowballState(snap({
  partner: [onBoard(0, '男伙伴', 4), onBoard(6, '女伙伴', 2)],
  rest: [onBoard(0, '男伙伴', 1), onBoard(0, '女伙伴', 1)],
  battlefield: [enemy(1, 3, '小怪', 40), enemy(6, 1, '大怪', 12), token(2, 2, '男信物')],
  itemUse: [{ itemId: '打雪仗冰冻符', usedCount: 2 }, { itemId: '打雪仗火焰符', usedCount: 0 }],
}), config, 93);
assert.deepEqual(state.units.slice(0, 7), [8, 0, 0, 0, 0, 0, -2]);
assert.deepEqual(state.reserve, [1, -1]);
assert.deepEqual(state.enemies, [[1, 3, 40, 'm'], [6, 1, 12, 'g'], [2, 2, 0, 'b']]);
assert.equal(state.ice, 3, '冰冻符按剩余建模');
assert.equal(state.fire, 5);
assert.equal(state.energy, 93);

// ---- 规则：合并翻倍、连射、列伤、拾取、推进与失败 ----
const base = { units: [0, 2, 0, 0, 0, 0, 0, 0, 0, 0], reserve: [2], enemies: [[3, 2, 4, 'm']], ice: 0, fire: 0, energy: 10 };
const merged = applySnowballMove(base, { spell: 0, from: 10, to: 1 });
assert.equal(merged.units[1], 4, '预备队同名合并翻倍');
assert.equal(merged.reserve.length, 0);
assert.equal(merged.enemies.length, 0, '4 力双射（2×2）打死 4 血怪');
assert.equal(merged.energy, 9);

const aoe = applySnowballMove({ ...base, units: [0, 0, -4, 0, 0, 0, 0, 0, 0, 0], enemies: [[2, 3, 4, 'm'], [2, 4, 9, 'm']] },
  { spell: 0, from: 2, to: 7 });
assert.equal(aoe.units[2], 0);
assert.equal(aoe.units[7], -4);
assert.deepEqual(aoe.enemies.map(e => [e[0], e[1], e[2]]), [[3, 4, 9]], '女伙伴移动当回合整列结算，所在 3 列怪被清');

const tokenPick = applySnowballMove({ units: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0], reserve: [], enemies: [[3, 1, 0, 'b']], ice: 0, fire: 0, energy: 10 },
  { spell: 0, from: 0, to: 5 });
assert.deepEqual(tokenPick.reserve, [1], '击中信物拾取男卡（+1）');
assert.equal(tokenPick.enemies.length, 0);

const fail = applySnowballMove({ ...base, enemies: [[6, 1, 99, 'm']], units: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { spell: 0, from: 0, to: 5 });
assert.equal(fail, null, '最下排怪未清即失败');

const frozen = applySnowballMove({ ...base, enemies: [[6, 1, 99, 'm']], units: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0], ice: 1 },
  { spell: -1, from: -1, to: -1 });
assert.ok(frozen, '冰冻跳过推进，不判失败');
assert.equal(frozen.ice, 0);

const fire = applySnowballMove({ ...base, enemies: [[1, 2, 40, 'm'], [1, 3, 44, 'm'], [1, 3, 0, 'b']], fire: 1 },
  { spell: 3, from: -1, to: -1 });
assert.equal(fire.enemies.filter(e => e[3] === 'm').length, 1, '火焰清指定列怪物');
assert.ok(fire.enemies.some(e => e[3] === 'b'), '火焰不清信物');
assert.equal(fire.fire, 0);

const guard = applySnowballMove({ ...base, units: [0, 4, 0, 0, 0, 0, 0, 0, 0, 0], enemies: [[2, 2, 3, 'g']] },
  { spell: 0, from: 1, to: 6 });
assert.equal(guard.enemies.length, 0, '大怪占两列：第 2 列火力结算 3 列目标');

// ---- 求解：构造一步必胜局面 ----
const winning = searchSnowball({ units: [2, 0, 0, 0, 0, 0, 0, 0, 0, 0], reserve: [], enemies: [[3, 1, 5, 'm']], ice: 0, fire: 0, energy: 5 }, 350);
assert.equal(winning.win, true);
assert.ok(winning.plan.length >= 1);

// 官方示例局面（求解器自带用例）至少给出可行计划。
const example = { enemies: [[6,1,12,'m'],[5,1,40,'m'],[4,1,44,'m'],[6,2,12,'g'],[3,4,40,'m'],[2,4,40,'m'],[1,4,42,'m'],[2,3,0,'b']],
  units: [4,-8,2,16,0,2,-1,2,-2,0], reserve: [1,1], ice: 2, fire: 0, energy: 93 };
const result = searchSnowball(example, 350);
assert.ok(result.plan.length >= 1, '示例局面给出计划');

// ---- 预备队槽位号映射 ----
const slotted = snowballState(snap({
  rest: [onBoard(2, '男伙伴', 1), onBoard(0, '女伙伴', 1)],
  battlefield: [enemy(3, 1, 5, '小怪')],
}), config, 10);
assert.deepEqual(slotted.restSlot, [2, 0], '槽位号按 rest[].index 保留');
const restOp = actionRequest({ spell: 0, from: 10, to: 2 }, slotted.restSlot);
assert.deepEqual(restOp.body, { fromZone: 1, fromIndex: 2, toIndex: 2 }, '预备队 fromIndex 用槽位号而非数组下标');
assert.deepEqual(actionRequest({ spell: 0, from: 11, to: 4 }, slotted.restSlot).body.fromIndex, 0);
assert.deepEqual(actionRequest({ spell: 0, from: 3, to: 8 }).body, { fromZone: 2, fromIndex: 3, toIndex: 8 }, '棋盘移动不带槽位映射');

// ---- 每回合冰冻锁：用冰后同回合不再生成冰，落子解锁 ----
const iceBase = { units: [0, 2, 0, 0, 0, 0, 0, 0, 0, 0], reserve: [], enemies: [[3, 2, 4, 'm']], ice: 2, fire: 0, energy: 10 };
const iced = applySnowballMove(iceBase, { spell: -1, from: -1, to: -1 });
assert.equal(iced.iceLocked, true, '用冰后本回合锁定');
const moved = applySnowballMove(iced, { spell: 0, from: 1, to: 6 });
assert.equal(moved.iceLocked, false, '落子推进回合后解锁');
const lockedState = snowballState(snap({ battlefield: [enemy(3, 1, 5, '小怪')], itemUse: [{ itemId: '打雪仗冰冻符', usedCount: 0 }] }), config, 10, [{ itemId: '打雪仗冰冻符', num: 5 }], true);
assert.equal(lockedState.iceLocked, true);
const lockedSearch = searchSnowball({ ...lockedState, units: [8, ...new Array(9).fill(0)] }, 350);
assert.ok((lockedSearch.plan ?? []).every(item => item.action.spell !== -1), '锁定时计划不安排冰冻');

// ---- 服务器 frozen 为权威锁：跨重启仍能识别本回合已用冰 ----
const frozenSnap = snowballState(snap({ battlefield: [enemy(3, 1, 5, '小怪')], frozen: true }), config, 10, [{ itemId: '打雪仗冰冻符', num: 5 }]);
assert.equal(frozenSnap.iceLocked, true, '快照 frozen=true 视为已用冰');
// 冰冻生效中的落子：不推进、不判失败（第 6 排大血怪存活也可行动）。
const frozenBoard = { units: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0], reserve: [], enemies: [[6, 1, 999, 'm']], ice: 0, fire: 0, energy: 5, iceLocked: true };
const frozenMove = applySnowballMove(frozenBoard, { spell: 0, from: 0, to: 5 });
assert.ok(frozenMove, '冰冻回合落子不判失败');
assert.equal(frozenMove.enemies[0][0], 6, '冰冻回合敌人不推进');
assert.equal(frozenMove.iceLocked, false, '落子结算后解除冰冻');
const thawed = applySnowballMove({ ...frozenBoard, iceLocked: false }, { spell: 0, from: 0, to: 5 });
assert.equal(thawed, null, '非冰冻回合第 6 排怪未清即失败');

// ---- 执行器：逐步以服务器快照为准 ----
let world = snap({
  partner: [onBoard(0, '男伙伴', 4)],
  battlefield: [enemy(3, 1, 5, '小怪')],
});
let session = { multiplier: 1, snapshot: world };
const sent = [];
const client = {
  serverClockOffsetMs: 0, connected: true,
  async request(name, body, response) {
    sent.push([name, body]);
    if (name === 'SnowballDetailRequest') return { session, totalScore: 100, todayScore: 10, bestScore: 200, todayBoughtStamina: 0, claimedTier: 0 };
    if (name === 'AllItemRequest') return { items: [{ itemId: '打雪仗体力', num: 50 }] };
    if (name === 'SnowballOpRequest' || name === 'SnowballUseItemRequest') {
      // 假服务器：执行一步后清场结束。
      session = { multiplier: 1, snapshot: null };
      return { snapshot: null, scoreGain: 10, failed: false };
    }
    if (name === 'SnowballStartRequest') { assert.equal(body.multiplier, 1); return { session: { multiplier: 1, snapshot: snap({}) } }; }
    if (name === 'SnowballClaimRewardRequest') return { claimedTier: 2 };
    throw new Error('unexpected ' + name);
  },
};
const reports = [];
await runSnowballSolve(client, config, {
  label: '走江测试', enabled: () => true, width: 350, report: e => reports.push(e),
});
assert.equal(sent.filter(([n]) => n === 'SnowballOpRequest' || n === 'SnowballUseItemRequest').length, 1);
assert.match(reports.at(-1).reason, /棋局已结束/);

// 手动单步。
session = { multiplier: 1, snapshot: snap({ partner: [onBoard(0, '男伙伴', 4)], battlefield: [enemy(3, 1, 5, '小怪')] }) };
const step = await applySnowballAction(client, config, {}, {});
assert.equal(step.failed, false);
assert.match(step.label, /列/);

// 开局与领奖。
session = null;
const started = await startSnowballSession(client, 1);
assert.equal(started.multiplier, 1);
assert.deepEqual(await claimSnowballRewards(client), { claimedTier: 2 });

// 关闭开关时不执行。
sent.length = 0;
await runSnowballSolve(client, config, { label: 'x', enabled: () => false, report: e => reports.push(e) });
assert.equal(sent.length, 0);

// ---- 活动未开放时不读写对局协议；服务端确认子活动 27 开放后恢复 ----
const nowSec = Math.floor(Date.now() / 1000);
const closedClient = { serverClockOffsetMs: 0, connected: true, festivals: [], async request() { throw new Error('不应发送请求'); } };
assert.equal(snowballOpen(closedClient), false);
const closedReport = await runSnowballSolve(closedClient, config, { label: '走江', enabled: () => true, report: e => reports.push(e) });
assert.equal(closedReport.skipped, true);
assert.match(closedReport.reason, /未开放/);
await assert.rejects(snowballView(closedClient, config, {}), /未开放/);
const openClient = { ...closedClient, festivals: [{ activityId: 123, type: '捞尸人联动活动', startTime: nowSec - 3600, endTime: nowSec + 3600,
  subActivity: [{ subActivityType: 27, openTime: nowSec - 3600, closeTime: nowSec + 3600 }] }] };
assert.equal(snowballOpen(openClient), true);

// 页面入口存在并引用接口。
const page = snowballPage();
assert.match(page, /走江踏浪/);
assert.match(page, /\/api\/snowball/);

// ---- 每回合冰冻锁：用冰后同回合不再生成冰，落子解锁 ----
function iceFixture(role) {
  const initial = () => {
    const board = snap({partner:[onBoard(0,'男伙伴',1)],battlefield:[enemy(6,1,'小怪',2)]});
    delete board.frozen;
    return board;
  };
  const f = { board:initial(), writes:[], player:{worldId:'1001001', playerId:role} };
  f.client = { connectionEpoch:1, connected:true, async request(name, body, _response, _timeout, beforeSend) {
    if (name==='SnowballDetailRequest') return {totalScore:100,session:f.board ? {multiplier:1,snapshot:structuredClone(f.board)} : null};
    if (name==='AllItemRequest') {
      f.onBag?.();
      return {items:[{itemId:'打雪仗体力',num:5},{itemId:'打雪仗冰冻符',num:2}]};
    }
    if (name==='SnowballStartRequest') { f.board=initial(); return {session:{multiplier:1,snapshot:structuredClone(f.board)}}; }
    if (!['SnowballUseItemRequest','SnowballOpRequest'].includes(name)) throw Error('意外请求 '+name);
    f.onSend?.();
    if (beforeSend) beforeSend();
    f.writes.push(name);
    if (f.reject && name==='SnowballUseItemRequest') throw Object.assign(Error('模拟用冰被拒'),{prompt:{}, request:name});
    return {snapshot:structuredClone(f.board)};
  }};
  f.plan=()=>planSnowballStep(f.client,config,f.player,{width:200});
  f.manual=()=>applySnowballAction(f.client,config,f.player,{width:200});
  f.auto=()=>runSnowballSolve(f.client,config,{player:f.player,enabled:()=>true,maxSteps:1,width:200});
  return f;
}
const a=iceFixture('101'), b=iceFixture('102');
assert.equal((await a.plan()).plan[0].action.spell,-1);
assert.deepEqual(a.writes,[]);
await a.manual();
assert.deepEqual(a.writes,['SnowballUseItemRequest']);
let own=await a.plan();
assert.equal(own.frozen,true,'同回合成功用冰后，缺省 frozen 时沿用本方确认结果');
assert.equal(own.plan[0].action.spell,0);
assert.equal((await b.plan()).plan[0].action.spell,-1,'相同局分与回合的另一个角色仍可用冰');
await b.auto();
assert.deepEqual(b.writes,['SnowballUseItemRequest']);
await a.auto();
assert.deepEqual(a.writes,['SnowballUseItemRequest','SnowballOpRequest'],'手动用冰与挂机落子共用本队回合状态');
b.board.frozen=false;
assert.equal((await b.plan()).plan[0].action.spell,-1,'服务器明确未冻结覆盖旧回执');
b.board.frozen=true;
assert.equal((await b.plan()).plan[0].action.spell,0);
await b.manual();
assert.equal(b.writes.at(-1),'SnowballOpRequest');
await a.manual(); // 再次留下本角色合格的用冰回执
await startSnowballSession(a.client,1);
assert.equal((await a.plan()).plan[0].action.spell,-1,'新局即使累计积分、倍率和回合均相同，也不继承旧锁');
await a.manual();
a.client.connectionEpoch++;
assert.equal((await a.plan()).plan[0].action.spell,-1,'重连后重新读取服务器状态');
await a.manual();
a.player.playerId='103';
assert.equal((await a.plan()).plan[0].action.spell,-1,'同一连接更换角色仍不继承用冰记录');
a.reject=true;
await assert.rejects(a.manual(),/没有可执行动作/);
own=await a.plan();
assert.equal(own.state.iceUnavailable,true);
assert.equal(own.frozen,false,'服务器拒绝用冰不会模拟出冻结效果');
assert.equal(own.plan.length,0);
const previously=a.writes.length;
await a.auto();
assert.equal(a.writes.length,previously,'同一角色本回合不重试被明确拒绝的冰符');
a.reject=false;
await startSnowballSession(a.client,1);
assert.equal((await a.plan()).plan[0].action.spell,-1,'新局清除本地拒绝记录');
a.onBag=()=>a.client.connectionEpoch++;
await assert.rejects(snowballView(a.client,config,a.player),/连接已变化/);
delete a.onBag;
a.onSend=()=>a.client.connectionEpoch++;
await assert.rejects(a.manual(),/未发送/);
assert.equal(a.writes.length,previously,'读取或发送前重连均不会使用前一连接的盘面');
// ---- 新增：走江踏浪高级策略（参考 fkssj.aigame360.com）----
const fullConfig = { tables: {
  SnowBallPartnerCfg: config.tables.SnowBallPartnerCfg,
  SnowBallItemCfg: config.tables.SnowBallItemCfg,
  SnowBallParamCfg: { data: [{ actionCostStamina: 1, dailyBuyStaminaLimit: 50, actionScore: 40, tenfoldCostScore: 4000 }] },
} };
assert.deepEqual(snowballParams(fullConfig), { dailyBuyLimit: 50, actionCost: 1, actionScore: 40, tenfoldCost: 4000 });

// 钻石购买能量饮料：接口按 count 发送，并拒绝 <=0。
{
  const calls = [];
  const c = { connected: true, async request(name, body, response) { calls.push([name, body, response]); return {}; } };
  await buySnowballStamina(c, 3);
  assert.deepEqual(calls[0], ['SnowballBuyStaminaRequest', { count: 3 }, 'SnowballBuyStaminaResponse']);
  await buySnowballStamina(c, 0);
  assert.equal(calls[1][1].count, 1, 'count<=0 归一为 1');
}

// 体力不足且开启购买时，求解器先补饮料再出招（当日购买数计入限制）。
{
  let bought = 0, bagStamina = 0, ended = false;
  const c = {
    serverClockOffsetMs: 0, connected: true,
    async request(name, body, response) {
      if (name === 'SnowballDetailRequest') return { session: ended ? null : { multiplier: 1, snapshot: snap({ partner: [onBoard(0, '男伙伴', 4)], battlefield: [enemy(3, 1, 5, '小怪')] }) }, todayBoughtStamina: bought };
      if (name === 'AllItemRequest') return { items: [{ itemId: '打雪仗体力', num: bagStamina }] };
      if (name === 'SnowballBuyStaminaRequest') { bought += body.count; bagStamina = body.count; return {}; }
      if (name === 'SnowballOpRequest' || name === 'SnowballUseItemRequest') { ended = true; return { snapshot: null, scoreGain: 10, failed: false }; }
      throw new Error('unexpected ' + name);
    },
  };
  const reps = [];
  const final = await runSnowballSolve(c, fullConfig, { label: '购买测试', enabled: () => true, width: 350,
    buyStamina: true, buyDailyLimit: 5, report: e => reps.push(e) });
  assert.equal(bought, 1, '当日未购买时补 1 瓶');
  assert.match(reps.map(r => r.reason || '').join(' '), /钻石购买能量饮料成功/);
  assert.match(final.reason, /棋局已结束/);
}

// 当日已达购买上限时不再购买，直接停止。
{
  const c = {
    serverClockOffsetMs: 0, connected: true,
    async request(name) {
      if (name === 'SnowballDetailRequest') return { session: { multiplier: 1, snapshot: snap({ partner: [onBoard(0, '男伙伴', 4)], battlefield: [enemy(3, 1, 5, '小怪')] }) }, todayBoughtStamina: 5 };
      if (name === 'AllItemRequest') return { items: [] };
      throw new Error('不应购买或出招: ' + name);
    },
  };
  const final = await runSnowballSolve(c, fullConfig, { label: '上限测试', enabled: () => true, width: 350,
    buyStamina: true, buyDailyLimit: 5 });
  assert.match(final.reason, /体力不足/);
}

// 失败前自动停止：无解且已证明（proven）时，不出招、暂停等待玩家判断。
{
  let acted = 0;
  const losingSnap = snap({ partner: [onBoard(0, '男伙伴', 1)], battlefield: [enemy(6, 1, '大怪', 999)] });
  const c = {
    serverClockOffsetMs: 0, connected: true,
    async request(name) {
      if (name === 'SnowballDetailRequest') return { session: { multiplier: 1, snapshot: losingSnap }, todayBoughtStamina: 0 };
      if (name === 'AllItemRequest') return { items: [{ itemId: '打雪仗体力', num: 20 }] };
      if (name === 'SnowballOpRequest' || name === 'SnowballUseItemRequest') { acted++; return { snapshot: null, failed: true }; }
      throw new Error('unexpected ' + name);
    },
  };
  const final = await runSnowballSolve(c, fullConfig, { label: '失败前停止测试', enabled: () => true, width: 350, stopBeforeFailure: true });
  assert.equal(acted, 0, '失败前停止时不得出招');
  assert.match(final.reason, /失败前停止/);
}

console.log('通过：多账号同回合、同账号新局、预览与手动及挂机共用冰符判断，服务器状态优先且拒绝不会冻结');
console.log('通过：走江高级策略 - 购买协议、每日上限、失败前停止、符咒收益策略');
console.log('snowball ok: 协议映射、合并/连射/列伤/拾取/推进/失败/冰冻/火焰规则、束搜索求胜、执行器以服务器快照为准、活动开放判断');
