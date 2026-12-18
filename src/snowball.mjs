// 走江踏浪（Snowball）盘面求解与协议执行。
// 规则引擎移植自第三方“走江踏浪盘面求解器 1.1.0”（离线手填工具，玩家个人开发），
// 与游戏配置 SnowBallPartnerCfg 的力量/连射表完全吻合；协议名为客户端真实调用。
import fs from 'node:fs';
import path from 'node:path';
import { normalize } from './worlds.mjs';
import { exactAutomationId } from './automation-policy.mjs';
import { liveSeries, read, table } from './activity-actions.mjs';

// SnowballZone：SZ_NONE=0, SZ_REST=1, SZ_PARTNER=2（协议枚举）。
export const SNOWBALL_ZONE = { NONE: 0, REST: 1, PARTNER: 2 };
export const SNOWBALL_ENERGY_ITEM = '打雪仗体力';
export const ICE_ITEM = '打雪仗冰冻符';
export const FIRE_ITEM = '打雪仗火焰符';
const CHESSBOARD_COLS = 5, CHESSBOARD_ROWS = 2;
const BATTLEFIELD_COLS = 5, BATTLEFIELD_ROWS = 6;
const RESERVE_CAPACITY = 3; // 求解器按 3 张预备卡建模；超出容量的拾取不再进队。
const ITEM_MAX_PER_GAME = 5; // SnowBallItemCfg：冰/火各 5 张/局。

const partnerPower = (config, name, level) =>
  Number(table(config, 'SnowBallPartnerCfg').find((row) => row.partnerId === name && Number(row.level) === Number(level))?.power) || 0;
const itemMax = (config, itemId) =>
  Number(table(config, 'SnowBallItemCfg').find((row) => row.itemId === itemId)?.maxUsePerGame) || ITEM_MAX_PER_GAME;

// ---- 规则引擎（与求解器一致的纯函数） ----

function copy(state) {
  return {
    units: state.units.slice(),
    reserve: state.reserve.slice(),
    enemies: state.enemies.map((enemy) => enemy.slice()),
    ice: state.ice, fire: state.fire, energy: state.energy,
    powerCap: state.powerCap, iceLocked: state.iceLocked, iceUnavailable: state.iceUnavailable,
  };
}

const isMonster = (enemy) => enemy[2] > 0;
const touches = (enemy, col) => enemy[1] === col || (enemy[3] === 'g' && enemy[1] + 1 === col);

function shots(power) {
  const count = power >= 8 ? 4 : power >= 2 ? 2 : 1;
  return Array(count).fill(power / count);
}

export function applySnowballMove(state, action) {
  const frozenAtStart = state.iceLocked === true; // 本回合冰冻已生效：落子结算不推进、不判失败。
  const next = copy(state);
  next.rewards = [];
  if (action.spell === -1) { next.ice -= 1; next.iceLocked = true; }
  if (action.spell > 0) {
    next.fire -= 1;
    next.enemies = next.enemies.filter((enemy) => !(isMonster(enemy) && touches(enemy, action.spell)));
  }
  if (action.from === -1) return next;
  // 落子结束本回合：解除冰冻符的每回合限 1 张锁。
  next.iceLocked = false;
  next.iceUnavailable = false;
  const { from, to } = action;
  const unit = from < 10 ? next.units[from] : next.reserve[from - 10];
  const target = next.units[to];
  if (from < 10) next.units[from] = target === unit ? 0 : target;
  else next.reserve.splice(from - 10, 1);
  next.units[to] = target === unit ? unit * 2 : unit;
  next.energy--;
  for (let i = 0; i < 10; i++) {
    if (next.units[i] >= 0) continue;
    for (const enemy of next.enemies) if (isMonster(enemy) && touches(enemy, i % 5 + 1)) enemy[2] = Math.max(-1, enemy[2] + next.units[i]) || -1;
  }
  for (let i = 0; i < 10; i++) {
    if (next.units[i] <= 0) continue;
    for (const hit of shots(next.units[i])) {
      let nearest;
      for (const enemy of next.enemies) if (enemy[2] >= 0 && touches(enemy, i % 5 + 1) && (!nearest || enemy[0] > nearest[0])) nearest = enemy;
      if (!nearest) break;
      if (nearest[2] > 0) nearest[2] = Math.max(-1, nearest[2] - hit) || -1;
      else {
        const space = next.reserve.length < RESERVE_CAPACITY;
        next.rewards.push({ kind: nearest[3], col: nearest[1], status: space ? 'collected' : 'full' });
        if (space) next.reserve.push(nearest[3] === 'b' ? 1 : -1);
        nearest[2] = -1;
      }
    }
  }
  next.enemies = next.enemies.filter((enemy) => enemy[2] >= 0);
  if (action.spell !== -1 && !frozenAtStart) {
    // 冰冻跳过敌方推进；第 6 排（最贴近棋盘一排）有怪存活即失败。
    if (next.enemies.some((enemy) => enemy[0] === CHESSBOARD_ROWS + 4 && isMonster(enemy))) return null;
    next.enemies = next.enemies.filter((enemy) => {
      enemy[0] += 1;
      if (enemy[0] <= CHESSBOARD_ROWS + 4) return true;
      next.rewards.push({ kind: enemy[3], col: enemy[1], status: 'expired' });
      return false;
    });
  }
  return next;
}

function legalActions(state, budget) {
  const spells = [0];
  if (budget > 0 && state.ice > 0 && !state.iceLocked && !state.iceUnavailable) spells.push(-1);
  if (budget > 0 && state.fire > 0) {
    for (let col = 1; col <= BATTLEFIELD_COLS; col++) if (state.enemies.some((enemy) => isMonster(enemy) && touches(enemy, col))) spells.push(col);
  }
  const cap = state.powerCap || 32;
  const mergeAllowed = (unit) => Math.abs(unit) * 2 <= cap;
  const moves = [];
  if (state.energy > 0) {
    for (let from = 0; from < 10 + state.reserve.length; from++) {
      const unit = from < 10 ? state.units[from] : state.reserve[from - 10];
      if (!unit || (from >= 10 && state.reserve.indexOf(unit) !== from - 10)) continue;
      for (let to = 0; to < 10; to++) {
        const target = state.units[to];
        if (from === to) continue;
        if (from < 10 && target && target !== unit && to < from) continue;
        if (from >= 10 && target && target !== unit) continue;
        // 同名同级合并受配置封顶（如 6 级=32 力），超限的合并服务器会判非法。
        if (target === unit && !mergeAllowed(unit)) continue;
        moves.push({ from, to });
      }
    }
  }
  const out = [];
  for (const spell of spells) {
    if (spell > 0 && state.enemies.every((enemy) => !isMonster(enemy) || touches(enemy, spell))) out.push({ spell, from: -1, to: -1 });
    for (const move of moves) out.push({ spell, ...move });
  }
  return out;
}

function stateKey(state) {
  return state.units.join(',') + '|' + state.reserve.slice().sort((a, b) => a - b).join(',') + '|'
    + state.enemies.map((enemy) => enemy.join(',')).join(';') + '|' + state.ice + ',' + state.fire + ',' + state.energy + ',' + (state.iceLocked ? 1 : 0) + ',' + (state.iceUnavailable ? 1 : 0);
}

function assess(state) {
  const lanes = [0, 0, 0, 0, 0];
  let field = 0, positive = 0, negative = 0, occupied = 0;
  for (let i = 0; i < 10; i++) {
    const unit = state.units[i];
    const power = Math.abs(unit);
    field += power;
    lanes[i % 5] += power;
    if (unit > 0) positive = Math.max(positive, power);
    if (unit < 0) negative = Math.max(negative, power);
    if (unit) occupied++;
  }
  let pressure = 0, pending = 0, hasMonsters = false;
  for (const enemy of state.enemies) {
    if (!isMonster(enemy)) { pending++; continue; }
    hasMonsters = true;
    const damage = lanes[enemy[1] - 1] + (enemy[3] === 'g' ? lanes[enemy[1]] : 0);
    const turns = 7 - enemy[0];
    pressure += enemy[2] * (1 + 2 / turns) + Math.max(0, enemy[2] - damage * turns) * 0.3;
  }
  const roster = field + state.reserve.length;
  const coverage = lanes.filter(Boolean).length;
  return { field, roster, pending, hasMonsters, peak: positive + negative, coverage, occupied, score: pressure - roster * 12 - (roster + pending) * 10 - field * 4 - coverage * 2 };
}

const compareFirst = (a, b) => b.first.roster - a.first.roster || b.first.field - a.first.field;
function compareWin(a, b) {
  const x = a.stats, y = b.stats;
  return a.used - b.used || y.roster - x.roster || y.pending - x.pending || y.field - x.field
    || compareFirst(a, b) || y.peak - x.peak || y.coverage - x.coverage || x.occupied - y.occupied
    || b.state.energy - a.state.energy || a.turn - b.turn;
}

function planFrom(node) {
  const plan = [];
  for (let current = node; current?.parent; current = current.parent) plan.push({ action: current.action, state: current.state });
  return plan.reverse();
}

// 束搜索：先少符咒预算分层求胜，胜后尝试“多留一张卡”的加演方案。
export function searchSnowball(initial, width) {
  const stats = assess(initial);
  const root = { state: initial, stats, first: stats, turn: 0, used: 0 };
  const ceiling = Math.min(initial.ice + initial.fire, 4);
  const horizon = Math.max(1, ...initial.enemies.map((enemy) => 7 - enemy[0]));
  const cap = 1_200_000;
  let explored = 0, bestPartial = null;

  function searchBudget(budget, minRoster) {
    let layer = [root], clipped = false;
    let winner = !stats.hasMonsters && stats.roster >= minRoster ? root : null;
    const limit = Math.min(initial.energy + 1, horizon + Math.min(initial.ice, budget) + Number(initial.fire > 0 && budget > 0));
    for (let turn = 1; turn <= limit; turn++) {
      const next = new Map();
      for (const node of layer) {
        for (const action of legalActions(node.state, budget - node.used)) {
          if (explored >= cap) { clipped = true; break; }
          const state = applySnowballMove(node.state, action);
          explored++;
          if (!state) continue;
          const childStats = assess(state);
          const child = { state, stats: childStats, first: turn === 1 ? childStats : node.first, turn,
            used: node.used + Number(action.spell !== 0), parent: node, action };
          if (!childStats.hasMonsters && childStats.roster >= minRoster) {
            if (!winner || compareWin(child, winner) < 0) winner = child;
          }
          if (!state.enemies.length) continue;
          const id = stateKey(state);
          const previous = next.get(id);
          if (!previous || compareFirst(child, previous) < 0) next.set(id, child);
        }
        if (clipped && explored >= cap) break;
      }
      layer = [...next.values()];
      layer.sort((a, b) => a.stats.score - b.stats.score || a.used - b.used || compareFirst(a, b));
      if (layer.length > width) { layer.length = width; clipped = true; }
      const candidate = layer[0];
      if (candidate && (!bestPartial || turn > bestPartial.turn
        || (turn === bestPartial.turn && candidate.stats.score < bestPartial.stats.score))) bestPartial = candidate;
      if (!layer.length || explored >= cap) break;
    }
    return { winner, clipped };
  }

  let uncertain = false;
  for (let budget = 0; budget <= ceiling; budget++) {
    const { winner, clipped } = searchBudget(budget, stats.roster);
    if (winner) {
      const proven = !uncertain || winner.used === 0;
      let rewardPlan = null;
      if (winner.used < ceiling && winner.stats.roster < stats.roster + stats.pending && explored < cap) {
        const extra = searchBudget(winner.used + 1, winner.stats.roster + 1).winner;
        if (extra && extra.used <= winner.used) return { win: true, plan: planFrom(extra), explored, proven };
        if (extra) rewardPlan = planFrom(extra);
      }
      return { win: true, plan: planFrom(winner), rewardPlan, explored, proven };
    }
    uncertain ||= clipped;
    if (explored >= cap) break;
  }
  return { win: false, plan: planFrom(bestPartial), explored, proven: !uncertain && explored < cap && initial.ice + initial.fire <= ceiling };
}

// ---- 协议映射 ----

// snapshot → 求解器状态。伙伴按名字定正负：男伙伴=李追远（连射打最前）、女伙伴=秦璃（整列伤害）。
// bag 为可选的 AllItemResponse.items 数组：符咒余量取“局内剩余”与“背包存货”的较小值。
// iceLocked：本回合已用过冰冻符（每回合限 1 张，回合随落子推进）。
export function snowballState(snapshot, config, energy, bag = null, iceLocked = false) {
  const units = new Array(10).fill(0);
  for (const partner of snapshot?.partner ?? []) {
    const index = Number(partner.index);
    if (index < 0 || index >= 10) continue;
    const power = partnerPower(config, partner.name, partner.level);
    units[index] = partner.name === '女伙伴' ? -power : power;
  }
  const reserve = (snapshot?.rest ?? []).map((card) => {
    const power = partnerPower(config, card.name, card.level);
    return card.name === '女伙伴' ? -power : power;
  });
  // 预备队卡的服务器身份是槽位号（rest[].index，1 号槽 1000 分解锁），不一定是数组下标。
  const restSlot = (snapshot?.rest ?? []).map((card) => Number(card.index));
  const enemies = (snapshot?.battlefield ?? []).map((cell) => {
    const index = Number(cell.index);
    const row = Math.floor(index / BATTLEFIELD_COLS) + 1;
    const col = (index % BATTLEFIELD_COLS) + 1;
    const hp = Number(cell.hp) || 0;
    const kind = cell.name === '小怪' ? 'm' : cell.name === '大怪' ? 'g' : 'b';
    return [row, col, kind === 'b' ? 0 : hp, kind];
  });
  const used = (itemId) => Number((snapshot?.itemUse ?? []).find((row) => row.itemId === itemId)?.usedCount) || 0;
  const inBag = (itemId) => bag == null ? Infinity
    : (bag ?? []).filter((item) => item.itemId === itemId).reduce((sum, item) => sum + (Number(item.num) || 0), 0);
  // 符咒是背包道具：可用数同时受“每局 5 张”与“背包存货”限制。
  const ice = Math.min(itemMax(config, ICE_ITEM) - used(ICE_ITEM), inBag(ICE_ITEM));
  const fire = Math.min(itemMax(config, FIRE_ITEM) - used(FIRE_ITEM), inBag(FIRE_ITEM));
  const powerCap = Math.max(0, ...table(config, 'SnowBallPartnerCfg').map((row) => Number(row.power) || 0));
  // frozen 是服务器权威状态：冰冻生效中即本回合已用冰（跨重启有效，客户端同款守卫）。
  return { units, reserve, enemies, ice: Math.max(0, ice), fire: Math.max(0, fire), energy: Math.max(0, energy), powerCap: powerCap || 32, restSlot, iceLocked: iceLocked || Boolean(snapshot?.frozen) };
}

// 求解器动作 → 协议请求；spell 为符咒、from<10 棋盘移动、from>=10 预备队上场。
// restSlot 把引擎预备队下标翻译成服务器槽位号；缺省回退为原下标。
export function actionRequest(action, restSlot = null) {
  if (action.spell === -1) return { name: 'SnowballUseItemRequest', response: 'SnowballUseItemResponse', body: { itemName: ICE_ITEM, column: 0 } };
  if (action.spell > 0) return { name: 'SnowballUseItemRequest', response: 'SnowballUseItemResponse', body: { itemName: FIRE_ITEM, column: action.spell - 1 } };
  const fromRest = action.from >= 10;
  return {
    name: 'SnowballOpRequest', response: 'SnowballOpResponse',
    body: { fromZone: fromRest ? SNOWBALL_ZONE.REST : SNOWBALL_ZONE.PARTNER,
      fromIndex: fromRest ? (restSlot?.[action.from - 10] ?? action.from - 10) : action.from, toIndex: action.to },
  };
}

export const describeSnowballAction = (action) => action.spell === -1 ? '使用冰冻符'
  : action.spell > 0 ? '使用火焰符清第 ' + action.spell + ' 列'
  : action.from >= 10 ? '预备队上场到 ' + (action.to % CHESSBOARD_COLS + 1) + ' 列' + (action.to < CHESSBOARD_COLS ? '前排队' : '后排队')
  : (action.from % CHESSBOARD_COLS + 1) + ' 列' + (action.from < CHESSBOARD_COLS ? '前' : '后') + ' → ' + (action.to % CHESSBOARD_COLS + 1) + ' 列' + (action.to < CHESSBOARD_COLS ? '前' : '后');

// 活动开放判断：真实连接带 festivals 时要求服务端确认联动子活动 27 在开放窗口内；
// 离线夹具没有 festivals 时按开放处理，便于单测纯函数与执行器。
export function snowballOpen(client) {
  if (!Array.isArray(client?.festivals)) return true;
  return Boolean(liveSeries(client, 27));
}

async function readSnowballDetail(client) {
  return read(client, 'SnowballDetail');
}

async function readBagItems(client) {
  const bag = await read(client, 'AllItem');
  return Array.isArray(bag.items) ? bag.items : [];
}

const bagCountOf = (items, itemId) => items.filter((item) => item.itemId === itemId).reduce((sum, item) => sum + (Number(item.num) || 0), 0);

// 协议没有棋局编号。新局、结局、重连和换角色均隔离本地回合状态。
const snowballTurns = new WeakMap();
function snowballActorCurrent(client, player) {
  const epoch = client.connectionEpoch, world = exactAutomationId(player?.worldId), role = exactAutomationId(player?.playerId);
  return () => client.connected !== false && client.connectionEpoch === epoch
    && exactAutomationId(player?.worldId) === world && exactAutomationId(player?.playerId) === role;
}

function canSendTurn(client, turn, action) {
  return snowballTurns.get(client) === turn && (action.spell !== -1 || !turn.blocked && !turn.frozen);
}

function currentSnowballTurn(client, player, detail) {
  const snapshot = detail.session?.snapshot;
  if (!snapshot) { snowballTurns.delete(client); return null; }
  const key = JSON.stringify([client.connectionEpoch, exactAutomationId(player?.worldId), exactAutomationId(player?.playerId),
    detail.totalScore, detail.session.multiplier, snapshot.round]);
  let turn = snowballTurns.get(client);
  if (turn?.key !== key) {
    turn = { key, frozen:false, blocked:false };
    snowballTurns.set(client, turn);
  }
  if (typeof snapshot.frozen === 'boolean') turn.frozen = snapshot.frozen;
  return turn;
}

function boardForTurn(snapshot, config, energy, items, turn) {
  const state = snowballState(snapshot, config, energy, items, turn.frozen);
  state.iceUnavailable = turn.blocked;
  return state;
}

// 控制台视图：总览 + 当前盘面（棋盘/敌区/我方/预备队/符咒/体力）。
export async function snowballView(client, config, player) {
  if (!snowballOpen(client)) throw Error('走江踏浪当前未开放');
  const current = snowballActorCurrent(client, player);
  const detail = await readSnowballDetail(client);
  const items = await readBagItems(client);
  if (!current()) throw Error('走江角色或连接已变化，请重新读取盘面');
  const stamina = bagCountOf(items, SNOWBALL_ENERGY_ITEM);
  const bagIce = bagCountOf(items, ICE_ITEM);
  const bagFire = bagCountOf(items, FIRE_ITEM);
  const session = detail.session ?? null;
  const turn = currentSnowballTurn(client, player, detail);
  const state = turn ? boardForTurn(session.snapshot, config, stamina, items, turn) : null;
  return { detail: { totalScore: detail.totalScore, todayScore: detail.todayScore, bestScore: detail.bestScore,
      todayBoughtStamina: detail.todayBoughtStamina, claimedTier: detail.claimedTier, multiplier: session?.multiplier ?? 0 },
    stamina, hasSession: Boolean(session?.snapshot), state,
    cells: (session?.snapshot?.battlefield ?? []).map((cell) => ({ ...cell, row: Math.floor(Number(cell.index) / BATTLEFIELD_COLS), col: Number(cell.index) % BATTLEFIELD_COLS })),
    partners: (session?.snapshot?.partner ?? []).map((partner) => ({ ...partner, power: partnerPower(config, partner.name, partner.level) })),
    rest: [...(session?.snapshot?.rest ?? [])].sort((a, b) => Number(a.index) - Number(b.index)).map((card) => ({ ...card, power: partnerPower(config, card.name, card.level) })),
    round: session?.snapshot?.round ?? 0, score: session?.snapshot?.score ?? 0, frozen: state?.iceLocked === true,
    itemUse: session?.snapshot?.itemUse ?? [], bagIce, bagFire };
}

// 求解一步：读盘 → 搜索 → 返回建议动作（不发送）。
export async function planSnowballStep(client, config, player, { width = 2200 } = {}) {
  const view = await snowballView(client, config, player);
  if (!view.hasSession) return { ...view, plan: null, reason: '当前没有进行中的走江棋局' };
  const result = searchSnowball(view.state, width);
  return { ...view, search: result, plan: result.plan, reason: result.win ? '已找到制胜路线' : result.plan?.length ? '未确保制胜，给出当前最优步' : '没有可用动作' };
}

// 本地客户端 request(name, body, response, timeout, beforeSend)：beforeSend 抛错即未发送。
const conclusivelyUnsent = (error, request) =>
  error?.notSent === true || Boolean(error?.prompt && error.request === request);

async function sendSnowballStep(client, request, action, enabled) {
  const label = describeSnowballAction(action);
  const reply = normalize(await client.request(request.name, request.body, request.response, undefined,
    enabled ? () => {
      if (!enabled()) throw Object.assign(new Error('走江踏浪已暂停或棋局已变化，' + label + '未发送'), { notSent: true });
    } : undefined));
  return { reply, label };
}

// 自动求解整局：逐步执行计划，每步以服务器回包快照为准重新校准。
export async function runSnowballSolve(client, config, ctx) {
  const report = (entry) => { ctx.report?.(entry); return entry; };
  if (!ctx.enabled()) return report({ label: ctx.label, skipped: true, reason: '开关已关闭' });
  if (!snowballOpen(client)) return report({ label: ctx.label, skipped: true, reason: '走江踏浪当前未开放' });
  const params = snowballParams(config);
  const dailyLimit = Math.min(params.dailyBuyLimit, Math.max(0, Number(ctx.buyDailyLimit) || 0));
  const canBuy = ctx.buyStamina === true && dailyLimit > 0;
  // 关闭符咒使用时按存量 0 建模，搜索自然不会安排。
  // efficient 策略：本局平均每瓶饮料得分须严格大于 20 才允许用符，避免低效对局浪费冰/火符。
  const tuneState = (state, detail) => {
    if (ctx.useIce === false) state.ice = 0;
    if (ctx.useFire === false) state.fire = 0;
    if (ctx.useItemStrategy === 'efficient' && (state.ice > 0 || state.fire > 0)) {
      const snapshot = detail?.session?.snapshot;
      const usedDrinks = Math.max(0, Number(snapshot?.round) || 0);
      const score = Number(snapshot?.score) || 0;
      const avg = usedDrinks > 0 ? score / usedDrinks : score / Math.max(1, params.actionCost);
      if (!(avg > 20)) { state.ice = 0; state.fire = 0; }
    }
    return state;
  };
  let steps = 0, scoreGain = 0;
  const sameActor = snowballActorCurrent(client, ctx.player);
  // 服务器判定非法的动作（如封顶合并）：本轮跳过换下一条候选，避免整轮卡死。
  const rejected = new Set();
  for (;;) {
    if (!ctx.enabled() || !sameActor()) return report({ label: ctx.label, ok: true, status: 'confirmed', reason: '中途停止，已完成 ' + steps + ' 步' });
    const detail = await readSnowballDetail(client);
    const items = await readBagItems(client);
    if (!sameActor()) return report({ label: ctx.label, skipped: true, reason: '走江角色或连接已变化，请重新读取盘面' });
    const stamina = bagCountOf(items, SNOWBALL_ENERGY_ITEM);
    const snapshot = detail.session?.snapshot;
    const turn = currentSnowballTurn(client, ctx.player, detail);
    if (!turn) return report({ label: ctx.label, ok: true, status: 'confirmed', reason: '棋局已结束，共执行 ' + steps + ' 步' + (scoreGain ? '，得分 +' + scoreGain : '') });
    if (ctx.maxSteps && steps >= ctx.maxSteps) return report({ label: ctx.label, ok: true, status: 'confirmed', reason: '达到单次步数上限 ' + ctx.maxSteps + ' 步' });
    const round = Number(snapshot.round) || 0;
    let effectiveStamina = ctx.keepStamina ? Math.max(0, stamina - ctx.keepStamina) : stamina;
    // 体力不足时用钻石补饮料：受每日上限（含手动购买）与游戏上限约束；钻石保留量由客户端统一校验。
    if (effectiveStamina <= 0 && canBuy) {
      const bought = Math.max(0, Number(detail.todayBoughtStamina) || 0);
      const remain = dailyLimit - bought;
      if (remain > 0) {
        try {
          await buySnowballStamina(client, Math.min(remain, params.actionCost || 1));
          const bag = await readBagItems(client);
          const refreshed = bagCountOf(bag, SNOWBALL_ENERGY_ITEM);
          effectiveStamina = ctx.keepStamina ? Math.max(0, refreshed - ctx.keepStamina) : refreshed;
          report({ label: ctx.label, ok: true, status: 'confirmed', reason: '钻石购买能量饮料成功，当前体力 ' + refreshed });
        } catch (error) {
          return report({ label: ctx.label, ok: false, status: 'unknown', error: '钻石购买能量饮料失败，已执行 ' + steps + ' 步：' + error.message });
        }
      }
    }
    const state = tuneState(boardForTurn(snapshot, config, effectiveStamina, items, turn), detail);
    if (state.energy <= 0) return report({ label: ctx.label, ok: true, status: 'confirmed', reason: '体力不足，已执行 ' + steps + ' 步' });
    const result = searchSnowball(state, Number(ctx.width) || 2200);
    // 失败前自动停止：搜索已证明无制胜路线（proven）时，不再执行"当前最优步"冒险推进。
    if (ctx.stopBeforeFailure === true && !result.win && result.proven) {
      return report({ label: ctx.label, ok: true, status: 'confirmed', reason: '失败前停止，等待玩家判断：当前盘面已无可确保的制胜路线，共执行 ' + steps + ' 步' });
    }
    const entry = (result.plan ?? []).find(item => {
      const probe = actionRequest(item.action, state.restSlot);
      return !rejected.has(JSON.stringify([probe.name, probe.body]));
    });
    if (!entry) {
      return report({ label: ctx.label, ok: false, status: 'unknown',
        error: rejected.size ? '本回合全部候选动作均被服务器拒绝（invalid op），盘面映射与游戏规则存在出入，已停止：' + [...rejected].join(' ; ') : '没有可执行动作，共 ' + steps + ' 步' });
    }
    const action = entry.action;
    const request = actionRequest(action, state.restSlot);
    let reply;
    try {
      ({ reply } = await sendSnowballStep(client, request, action, () => ctx.enabled() && sameActor() && canSendTurn(client, turn, action)));
    } catch (error) {
      if (conclusivelyUnsent(error, request.name) && error.prompt) {
        rejected.add(JSON.stringify([request.name, request.body]));
        if (request.body.itemName === ICE_ITEM) turn.blocked = true;
        report({ label: ctx.label, ok: false, status: 'rejected', reason: describeSnowballAction(action) + ' 被服务器拒绝，跳过换下一条：' + error.message + '；请求 ' + JSON.stringify(request.body) });
        continue;
      }
      if (error.notSent) return report({ label: ctx.label, skipped: true, reason: '出招前状态已变化，已停止本次求解' });
      return report({ label: ctx.label, ok: false, status: 'unknown', error: describeSnowballAction(action) + ' 结果未知：' + error.message });
    }
    steps += 1;
    scoreGain += Number(reply.scoreGain) || 0;
    if (request.body.itemName === ICE_ITEM) turn.frozen = reply.snapshot?.frozen ?? true;
    if (request.name === 'SnowballOpRequest') {
      // 落子推进回合：上回合的拒绝记录与冰锁一并过期（不依赖回合号递增假设）。
      rejected.clear();
      if (snowballTurns.get(client) === turn) snowballTurns.delete(client);
    }
    if (Boolean(reply.failed)) {
      if (snowballTurns.get(client) === turn) snowballTurns.delete(client);
      return report({ label: ctx.label, ok: true, status: 'confirmed', reason: '本局失败（怪物突破），共执行 ' + steps + ' 步' });
    }
    if (!reply.snapshot) {
      // 部分结算回包不带快照：重读一次，棋局已消失即视为正常结束。
      const after = await readSnowballDetail(client);
      if (!after.session?.snapshot) {
        if (snowballTurns.get(client) === turn) snowballTurns.delete(client);
        return report({ label: ctx.label, ok: true, status: 'confirmed', reason: '棋局已结束，共执行 ' + steps + ' 步，得分 +' + scoreGain });
      }
      return report({ label: ctx.label, ok: false, status: 'unknown', error: '服务器未回盘面快照，已执行 ' + steps + ' 步，暂停等待核实' });
    }
  }
}

// 手动执行单个建议动作（控制台单步按钮）。
// 与自动求解同款容错：候选被服务器拒绝（如每回合冰冻限 1 张）时自动换下一条，不再直接报错。
export async function applySnowballAction(client, config, player, { width = 2200, enabled = () => true } = {}) {
  const sameActor = snowballActorCurrent(client, player);
  const view = await snowballView(client, config, player);
  if (!view.hasSession) throw new Error('当前没有进行中的棋局');
  const turn = snowballTurns.get(client);
  if (!turn || !sameActor()) throw Error('走江角色或棋局已变化，请重新读取盘面');
  if (view.stamina <= 0) throw new Error('体力不足，先补充打雪仗体力');
  const rejected = new Set();
  for (;;) {
    const result = searchSnowball({ ...view.state, iceUnavailable: turn.blocked }, width);
    const entry = (result.plan ?? []).find(item => {
      if (item.action.spell === -1 && (turn.blocked || view.state.iceLocked)) return false;
      const probe = actionRequest(item.action, view.state?.restSlot);
      return !rejected.has(JSON.stringify([probe.name, probe.body]));
    });
    if (!entry) throw new Error(view.state.energy > 0 ? '没有可执行动作（候选均被拒绝或冰冻锁定）' : '体力不足');
    const action = entry.action;
    const request = actionRequest(action, view.state?.restSlot);
    let reply;
    try {
      ({ reply } = await sendSnowballStep(client, request, action, () => enabled() && sameActor() && canSendTurn(client, turn, action)));
    } catch (error) {
      if (conclusivelyUnsent(error, request.name) && error.prompt) {
        rejected.add(JSON.stringify([request.name, request.body]));
        if (request.body.itemName === ICE_ITEM) turn.blocked = true;
        continue; // 换计划里的下一条候选，不把拒绝当作终点。
      }
      throw error;
    }
    if (request.body.itemName === ICE_ITEM) turn.frozen = reply.snapshot?.frozen ?? true;
    else if (request.name === 'SnowballOpRequest' && snowballTurns.get(client) === turn) snowballTurns.delete(client);
    if (request.name === 'SnowballOpRequest' && reply.failed) return { label: describeSnowballAction(action), failed: true, snapshot: reply.snapshot };
    let snapshot = reply.snapshot;
    if (!snapshot) {
      const after = await readSnowballDetail(client);
      if (after.session?.snapshot) snapshot = after.session.snapshot;
      else {
        if (snowballTurns.get(client) === turn) snowballTurns.delete(client);
        return { label: describeSnowballAction(action), failed: false, snapshot: null, ended: true, scoreGain: Number(reply.scoreGain) || 0 };
      }
      // A readback with the same round alone cannot prove the previous
      // move. Advance only on a full reply or an observed round increase.
      if (!(Number(snapshot.round) > Number(view.round))) {
        throw Error('出招结果待确认，已保留当前操作');
      }
    }
    return { label: describeSnowballAction(action), failed: false, snapshot, scoreGain: Number(reply.scoreGain) || 0 };
  }
}

export async function startSnowballSession(client, multiplier = 1) {
  if (!snowballOpen(client)) throw Error('走江踏浪当前未开放');
  const reply = normalize(await client.request('SnowballStartRequest', { multiplier: Math.max(1, Number(multiplier) || 1) }, 'SnowballStartResponse'));
  if (!reply?.session) throw new Error('服务器未返回新棋局');
  snowballTurns.delete(client);
  return reply.session;
}

export async function claimSnowballRewards(client) {
  if (!snowballOpen(client)) throw Error('走江踏浪当前未开放');
  const reply = normalize(await client.request('SnowballClaimRewardRequest', {}, 'SnowballClaimRewardResponse'));
  return reply;
}

// 钻石购买能量饮料（体力）：count 为本次购买个数，受游戏每日上限与钻石余额约束。
export async function buySnowballStamina(client, count) {
  if (!snowballOpen(client)) throw Error('走江踏浪当前未开放');
  const amount = Math.max(1, Math.floor(Number(count) || 1));
  const reply = normalize(await client.request('SnowballBuyStaminaRequest', { count: amount }, 'SnowballBuyStaminaResponse'));
  return reply;
}

// 走江活动参数：每日购买体力上限、每步消耗与基础得分，用于自动购买与高收益判断。
export function snowballParams(config) {
  const row = table(config, 'SnowBallParamCfg')[0] || {};
  return {
    dailyBuyLimit: Number(row.dailyBuyStaminaLimit) || 50,
    actionCost: Number(row.actionCostStamina) || 1,
    actionScore: Number(row.actionScore) || 40,
    tenfoldCost: Number(row.tenfoldCostScore) || 4000,
  };
}

// 页面：单独放在 HTML 文件里，按 mtime 缓存；改完文件刷新页面即可生效，不必重启实例。
let pageCache = null;
export function snowballPage() {
  const file = path.resolve(import.meta.dirname, 'snowball-page.html');
  const mtimeMs = fs.statSync(file).mtimeMs;
  if (pageCache && pageCache.mtimeMs === mtimeMs) return pageCache.text;
  pageCache = { mtimeMs, text: fs.readFileSync(file, 'utf8') };
  return pageCache.text;
}
