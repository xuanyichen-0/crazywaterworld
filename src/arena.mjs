import { toNumber } from './client.mjs';
import { uidText, wireUid } from './hero-equipment.mjs';
import { filterOpponentsByPower } from './opponent-power.mjs';
import { getConfig } from './config.mjs';
import { goodsRubyPrice } from './goods-purchase.mjs';

const busy = new WeakSet();
const attempted = new WeakMap();
const skipped = reason => ({ skipped: true, reason });

// The server exposes one battle count. A slot identifies one ticket across both modes.
function arenaUsage(records, prefix, total) {
  let challenges = 0, sweeps = 0, waiting = false;
  for (const [key, record] of Object.entries(records)) {
    if (!key.startsWith(prefix)) continue;
    if (Number(key.slice(prefix.length)) >= total) waiting = true;
    else if (record.confirmed) {
      if (record.details.sweep) sweeps++;
      else challenges++;
    }
  }
  return { challenges, sweeps, unknown: Math.max(0, total - challenges - sweeps), waiting };
}


// ---- 竞技场挑战券自动购买 -----------------------------------------------------
// 点击挑战券数量可看到购买入口。实测接口是通用购买，但 **itemId 必须留空**，
// 只靠 resource=5（ARENA_POINT）定位资源：
//   CommonBuyGoodsRequest{goods:[{resource:5, num:1}]}
// → reward.asset[0] = {type:1, id:'ARENA_POINT', num:1}，钻石 -50。
// 传 itemId:'ARENA_POINT' 会被服务端判 invalid item（试过 resource 0~8 全部失败）。
export const ARENA_TICKET_RES = 5;
export const ARENA_TICKET_ID = 'ARENA_POINT';
const ARENA_TICKET_BUDGET = 'arenaTicketBuys';
const buyCooldown = new WeakMap();
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function arenaConfig() {
  try { return getConfig({ allowStale: true }); } catch { return null; }
}

// 单张挑战券的钻石价格（ItemPriceCfg.ARENA_POINT.rubyPrice，当前 50）。
export function arenaTicketPrice(config = arenaConfig()) {
  return goodsRubyPrice(config, ARENA_TICKET_ID);
}

async function readArenaWallet(client, timeout) {
  const reply = await client.request('AllResourceRequest', {}, 'AllResourceResponse', timeout);
  const list = Array.isArray(reply?.list) ? reply.list : [];
  const pick = res => {
    const row = list.find(item => Number(item?.res) === res);
    return row ? toNumber(row.amount) : null;
  };
  return { tickets: pick(ARENA_TICKET_RES), ruby: pick(4) };
}

// 判断该不该买：开关、每日额度、冷却、钻石余额、单价都必须过。
function canBuyTicket(client, { settings, ledger, ruby, price }) {
  const options = settings?.arena;
  if (!options?.buyTicket) return { ok: false, reason: '未开启挑战券自动购买' };
  const limit = Math.max(0, Math.trunc(Number(options.buyTicketLimit) || 0));
  if (!(limit > 0)) return { ok: false, reason: '每日自动购买上限为 0' };
  const used = Number(ledger?.snapshot?.().counters?.[ARENA_TICKET_BUDGET] ?? 0);
  if (used >= limit) return { ok: false, reason: `今日已买 ${used} 张，达到上限 ${limit}` };
  if (!price) return { ok: false, reason: '缺少挑战券价格配置（ItemPriceCfg）' };
  if (!(ruby >= price)) return { ok: false, reason: `钻石不足：买 1 张需 ${price} 钻，当前 ${ruby}` };
  const pending = buyCooldown.get(client);
  if (pending && Date.now() - pending.at < 60_000) return { ok: false, reason: '刚买过挑战券，等待到账（1 分钟内不重复购买）' };
  return { ok: true, limit, used, price };
}

export async function buyArenaTicket(client, { count = 1, timeout = 12000, ledger = null, settings = null, uniqueKey } = {}) {
  if (!client?.request) return { ok: false, skipped: true, reason: '客户端不可用' };
  const tickets = Math.max(1, Math.min(5, Math.trunc(Number(count) || 1)));
  const price = arenaTicketPrice();
  let before;
  try {
    before = await readArenaWallet(client, timeout);
  } catch (error) {
    return { ok: false, skipped: true, reason: '读取挑战券/钻石余额失败：' + error.message };
  }
  if (!Number.isSafeInteger(before.tickets) || before.tickets < 0) return { ok: false, skipped: true, reason: '未能确认挑战券余额' };
  if (!Number.isSafeInteger(before.ruby) || before.ruby < 0) return { ok: false, skipped: true, reason: '未能确认钻石余额' };
  const gate = canBuyTicket(client, { settings, ledger, ruby: before.ruby, price });
  if (!gate.ok) return { ok: false, skipped: true, reason: gate.reason };
  const cost = price * tickets;
  if (before.ruby < cost) return { ok: false, skipped: true, reason: `钻石不足：买 ${tickets} 张需 ${cost} 钻，当前 ${before.ruby}` };
  let reply;
  try {
    reply = await client.request('CommonBuyGoodsRequest', { goods: [{ resource: ARENA_TICKET_RES, num: tickets }] },
      'CommonBuyGoodsResponse', timeout);
  } catch (error) {
    return { ok: false, reason: '购买挑战券被拒绝：' + error.message, raw: String(error?.message ?? error), notSent: error?.notSent === true };
  }
  // 回执必须包含挑战券，否则视为未确认（不可当成成功再买一次）
  const assets = Array.isArray(reply?.reward?.asset) ? reply.reward.asset : [];
  const gainedAsset = assets.find(row => row?.id === ARENA_TICKET_ID);
  const gained = gainedAsset ? toNumber(gainedAsset.num) : NaN;
  if (!Number.isSafeInteger(gained) || gained < tickets) {
    buyCooldown.set(client, { at: Date.now() });
    return { ok: false, pending: true, reason: `已发送购买请求，回执只确认 ${Number.isFinite(gained) ? gained : 0} 张（期望 ${tickets}），等待服务端刷新`, before };
  }
  await wait(400);
  let after = null;
  try {
    after = await readArenaWallet(client, timeout);
  } catch { /* 资源刷新失败不影响已确认的购买 */ }
  const spent = after && before.ruby != null && after.ruby != null ? before.ruby - after.ruby : cost;
  if (after && Number.isSafeInteger(after.tickets) && after.tickets <= before.tickets) {
    buyCooldown.set(client, { at: Date.now() });
    return { ok: true, count: gained, spent: spent > 0 ? spent : cost, price, before, after, pending: true,
      note: `已花 ${spent > 0 ? spent : cost} 钻买 ${gained} 张挑战券，资源列表还没刷新` };
  }
  return { ok: true, count: gained, spent: spent > 0 ? spent : cost, price, cost, before, after,
    note: `已花 ${spent > 0 ? spent : cost} 钻买 ${gained} 张挑战券（现有 ${after?.tickets ?? before.tickets + gained} 张）` };
}

// evaluateArena 里生成「补买 1 张挑战券」的动作；付费动作必须带 RUBY 成本，
// 由日常策略在未开 allowPaid 时统一拦下。
export function planTicketPurchase({ settings, ledger, info, reset, resources, client = null }) {
  const options = settings?.arena;
  if (!options?.buyTicket) return { reason: '未开启自动购买' };
  const limit = Math.max(0, Math.trunc(Number(options.buyTicketLimit) || 0));
  if (!(limit > 0)) return { reason: '每日自动购买上限为 0' };
  const used = Math.max(0, Number(ledger?.snapshot?.().counters?.[ARENA_TICKET_BUDGET] ?? 0));
  if (used >= limit) return { reason: `今日已买 ${used} 张（上限 ${limit}）` };
  const pending = client && buyCooldown.get(client);
  if (pending && Date.now() - pending.at < 60_000) return { reason: '刚买过挑战券，等待到账（1 分钟内不重复购买）' };
  const price = arenaTicketPrice();
  if (!price) return { reason: '缺少挑战券价格配置（ItemPriceCfg）' };
  const ruby = toNumber(resources?.list?.find(row => Number(row?.res) === 4)?.amount ?? NaN);
  if (!Number.isSafeInteger(ruby) || ruby < 0) return { reason: '未能确认钻石余额' };
  if (ruby < price) return { reason: `钻石不足（需 ${price} 钻，当前 ${ruby}）` };
  const selfId = uidText(info?.myself?.id);
  if (!selfId) return { reason: '尚未取得玩家标识' };
  const key = `arena-ticket-buy:${selfId}:${reset}:${used + 1}`;
  if (ledger?.hasKey?.(key)) return { reason: '本次补买已提交，等待到账' };
  return {
    action: {
      request: 'CommonBuyGoodsRequest', response: 'CommonBuyGoodsResponse',
      body: { goods: [{ resource: ARENA_TICKET_RES, num: 1 }] },
      costs: [{ id: 'RUBY', num: price }],
      counters: { [ARENA_TICKET_BUDGET]: 1 },
      cost: `钻石 ×${price}`,
      note: `挑战券用尽，自动购买 1 张（${price} 钻）`,
      arenaBuyTicket: true, arenaKey: key, arenaReset: reset,
    },
  };
}

function evaluateArena({ task, probe, dailyResetTime, client, now, settings, ledger }) {
  if (!task) return { status: 'waiting', reason: '尚未取得今日竞技场任务' };
  const options = settings?.arena;
  const challengeLimit = options ? (options.challengeHigher ? options.challengeLimit : 0) : task.targetProgress;
  const sweepLimit = options?.sweepLower ? options.sweepLimit : 0;
  if (!challengeLimit && !sweepLimit) return { status: 'done', reason: '竞技场挑战和扫荡均已关闭或次数为 0' };
  if (!options && task.progress >= challengeLimit) return { status: 'done', reason: '已完成竞技场每日战斗次数' };
  const info = probe('ArenaInfoRequest');
  if (!Number.isSafeInteger(info?.dailyChallengeTimes) || info.dailyChallengeTimes < 0) return { status: 'waiting', reason: '尚未取得竞技场今日挑战次数' };
  const reset = dailyResetTime || (Math.floor((now + 28800) / 86400) + 1) * 86400 - 28800;
  const previous = client && attempted.get(client);
  const selfId = uidText(info.myself?.id);
  const prefix = 'arena:' + selfId + ':' + reset + ':';
  const records = ledger?.keyRecords() ?? previous?.records ?? {};
  const usage = arenaUsage(records, prefix, info.dailyChallengeTimes);
  if (!options && info.dailyChallengeTimes >= challengeLimit) return { usage, status: 'done', reason: '已完成竞技场每日战斗次数' };
  const challengesLeft = Math.max(0, challengeLimit - usage.challenges);
  const sweepsLeft = Math.max(0, sweepLimit - usage.sweeps);
  // An unclassified battle consumes one of the remaining slots across both modes.
  if (usage.unknown >= challengesLeft + sweepsLeft) return { usage, status: 'done', reason: '已达到竞技场每日战斗次数上限' };
  if ((usage.waiting && (options || ledger)) || (previous?.reset === reset && info.dailyChallengeTimes < previous.confirmedTimes)
    || task.progress > info.dailyChallengeTimes) return { usage, status: 'waiting', reason: '等待竞技场挑战次数更新' };
  const resources = probe('AllResourceRequest');
  const tickets = toNumber(resources?.list?.find(row => row.res === ARENA_TICKET_RES)?.amount ?? NaN);
  if (!Number.isSafeInteger(tickets) || tickets < 0) return { usage, status: 'waiting', reason: '未能确认挑战券余额' };
  // 券用尽：先看能不能补买一张（开关 + 每日额度 + 钻石 + 价格），能买就交一个付费动作；
  // 不能买就维持原来的等待回券。
  if (tickets === 0) {
    const buy = planTicketPurchase({ settings, ledger, info, reset, resources, client });
    if (buy.action) return { usage, status: 'ready', actions: [buy.action] };
    // 开关关着就维持原提示；开着但买不了（额度/钻石/冷却）才解释原因。
    if (options?.buyTicket && buy.reason) return { usage, status: 'waiting', reason: `挑战券不足：${buy.reason}` };
    return { usage, status: 'waiting', reason: '等待挑战券恢复，回券后继续剩余场次' };
  }
  const self = info?.myself;
  if (!selfId || !Number.isSafeInteger(self.rankNo) || self.rankNo < 1 || !Array.isArray(info.challenges)) {
    return { usage, status: 'waiting', reason: '尚未取得竞技场排名或对手名单' };
  }
  // ArenaModel builds the visible list from top3, challenges and (when missing)
  // myself. ArenaChallengeItem enables entries 4+ outside the top ten; rows
  // ranked below the player are sweep targets with a different protocol.
  const ranks = new Map();
  const contested = new Set();
  for (const row of [...(info.top3 ?? []), ...info.challenges, self]) {
    if (ranks.has(row.rankNo) && uidText(ranks.get(row.rankNo).id) !== uidText(row.id)) contested.add(row.rankNo);
    ranks.set(row.rankNo, row);
  }
  const roster = [...ranks.values()];
  roster.sort((a, b) => a.rankNo - b.rankNo);
  const selectable = roster.filter((row, i) => !contested.has(row.rankNo)
    && (self.rankNo <= 10 || (i >= 3 && row.rankNo > 3 && info.challenges.includes(row)))
    && Number.isSafeInteger(row.rankNo) && row.rankNo > 0 && row.rankNo !== self.rankNo
    && uidText(row.id) && uidText(row.id) !== selfId && Number.isFinite(toNumber(row.power)));
  const targets = selectable.filter(row => row.rankNo < self.rankNo);
  const byPower = (a, b) => toNumber(a.power) - toNumber(b.power) || b.rankNo - a.rankNo;
  const filtered = challengesLeft > 0 ? filterOpponentsByPower(targets, self.power, options?.maxPowerRatio) : {};
  const fallback = options?.fallbackWeakest === true && filtered.overLimit?.length > 0;
  let target = fallback ? filtered.overLimit.sort(byPower)[0]
    : filtered.candidates?.sort(options?.target === 'rank' ? (a, b) => a.rankNo - b.rankNo : byPower)[0];
  const sweep = !target && sweepsLeft > 0;
  if (sweep) target = selectable.filter(row => row.rankNo > self.rankNo).sort(byPower)[0];
  if (!target) {
    const reasons = [];
    if (challengesLeft > 0) reasons.push(filtered.reason || '没有排名在自己之前的可挑战对手');
    if (sweepsLeft > 0) reasons.push('没有可扫荡的低排名对手');
    return { usage, status: 'waiting', reason: reasons.join('，') };
  }
  const snapshot = JSON.stringify([reset, task.progress, info.dailyChallengeTimes, selfId, self.rankNo, sweep, fallback, target.rankNo,
    roster.map(row => [row.rankNo, uidText(row.id)])]);
  if (previous?.reset === reset && previous.snapshots.has(snapshot)) {
    return { usage, status: 'waiting', reason: '已尝试过本轮名单，等待对手名单或挑战次数更新' };
  }
  const verb = sweep ? '扫荡' : fallback ? '兜底挑战' : '挑战';
  return { usage, status: 'ready', actions: [{ request: sweep ? 'ArenaSweepRequest' : 'ArenaChallengeRequest', response: sweep ? null : 'ArenaChallengeResponse',
    body: { rank: target.rankNo, challengeId: uidText(target.id) }, arenaSnapshot: snapshot, arenaReset: reset, arenaSlot: prefix + info.dailyChallengeTimes,
    cost: '挑战券 ×1', note: verb + '第 ' + target.rankNo + ' 名对手（战力 ' + toNumber(target.power) + '）' + (sweep ? '' : filtered.note ?? '') }] };
}

export async function readArena(client, getSettings, timeout, ledger) {
  const request = name => client.request(name + 'Request', {}, name + 'Response', timeout);
  const daily = await request('DailyTaskInfo');
  const task = daily.dailyTask?.find(row => row.id === 1005);
  const info = await request('ArenaInfo');
  const resources = await request('AllResource');
  const plan = evaluateArena({ task, client, ledger, settings: getSettings(), dailyResetTime: daily.dailyResetTime,
    now: (Date.now() + (client.serverClockOffsetMs || 0)) / 1000,
    probe: name => name === 'ArenaInfoRequest' ? info : resources });
  const tickets = toNumber(resources.list?.find(row => row.res === 5)?.amount);
  return { plan, info, task, tickets: Number.isSafeInteger(tickets) ? tickets : null };
}

// 补买挑战券：动作由 evaluateArena 生成，这里负责发送、回执校验与额度记账。
async function runBuyArenaTicket({ client, protocol, action, timeout, allowAction, getSettings, performWrite }) {
  if (!protocol.CommonBuyGoodsRequest || !protocol.CommonBuyGoodsResponse) throw new Error('缺少通用购买协议定义');
  if (!allowAction(1005, action)) return skipped('竞技场挑战已关闭');
  const settings = getSettings();
  const limit = Math.max(0, Math.trunc(Number(settings?.arena?.buyTicketLimit) || 0));
  if (!(limit > 0)) return skipped('挑战券自动购买上限为 0');
  if (!arenaTicketPrice()) return skipped('缺少挑战券价格配置（ItemPriceCfg）');
  // 额度与钻石预算已由日常守卫（guard.before / budgetPreview）按 action.counters、action.costs 记账，
  // 这里只做发送与回执校验，绝不重复 reserve，否则每日上限会被双倍消耗。
  const body = await performWrite(() => client.request('CommonBuyGoodsRequest', action.body, 'CommonBuyGoodsResponse', timeout));
  const assets = Array.isArray(body?.reward?.asset) ? body.reward.asset : [];
  const got = assets.find(row => row?.id === ARENA_TICKET_ID);
  if (!got || toNumber(got.num) < 1) {
    buyCooldown.set(client, { at: Date.now() });
    throw new Error('购买回执未确认挑战券到账，已暂停 1 分钟内重复购买');
  }
  // 买到后 60 秒内不再买，等资源列表刷新，避免读不到新券时连扣钻石。
  buyCooldown.set(client, { at: Date.now() });
  return { body, bought: toNumber(got.num) };
}

async function runArena({ client, protocol, action, timeout, allowAction, ledger, getSettings = () => null, performWrite = write => write() }) {
  if (busy.has(client)) return skipped('正在核对上一场竞技场挑战');
  busy.add(client);
  try {
    if (action.arenaBuyTicket) {
      return await runBuyArenaTicket({ client, protocol, action, timeout, allowAction, getSettings, performWrite });
    }
    const request = name => client.request(name + 'Request', {}, name + 'Response', timeout);
    const { info, plan: fresh } = await readArena(client, getSettings, timeout, ledger);
    const current = fresh.actions?.[0];
    if (!current) return skipped(fresh.reason);
    if (current.request !== action.request || current.arenaSnapshot !== action.arenaSnapshot || current.body.challengeId !== action.body.challengeId
      || current.body.rank !== action.body.rank) return skipped('竞技场排名或对手名单已更新，请按最新名单再挑战');
    if (!allowAction(1005, action)) return skipped('竞技场挑战已关闭');
    if (!protocol[current.request] || (current.response && !protocol[current.response])) throw new Error('缺少竞技场挑战或扫荡协议定义');
    let previous = attempted.get(client);
    if (!previous || previous.reset !== current.arenaReset) {
      previous = { reset: current.arenaReset, snapshots: new Set(), confirmedTimes: 0, records: {} };
      attempted.set(client, previous);
    }
    const challengeId = wireUid(current.body.challengeId);
    const payload = { rank: current.body.rank, challengeId };
    const key = current.arenaSlot;
    const details = { reset: current.arenaReset, sweep: !current.response };
    if (ledger) {
      // Slots only disambiguate the current game day. Discard older role records.
      const rolePrefix = 'arena:' + uidText(info.myself.id) + ':';
      for (const [oldKey, record] of Object.entries(ledger.keyRecords())) {
        if (!oldKey.startsWith(rolePrefix) || record.details.reset >= details.reset) continue;
        if (record.confirmed) ledger.releaseCompletedKey(oldKey);
        else ledger.cancel(record);
      }
    }
    const ticket = ledger?.reserve({}, {}, {}, { uniqueKey: key, details });
    const record = { details, confirmed: false };
    previous.records[key] = record;
    previous.snapshots.add(current.arenaSnapshot);
    const release = () => { ledger?.cancel(ticket); delete previous.records[key]; };
    let body;
    try {
      body = current.response
        ? await performWrite(() => client.request(current.request, payload, current.response, timeout))
        : await performWrite(() => client.sendWatch(current.request, payload));
    } catch (error) {
      if (error.notSent || (error.prompt && error.request === current.request)) {
        release();
        previous.snapshots.delete(current.arenaSnapshot);
      }
      throw error;
    }
    if (body?.isChange) {
      release();
      return skipped('对手排名已变更，本轮未挑战，等待新名单');
    }
    let confirmedTimes = info.dailyChallengeTimes + 1;
    // Sweeps have no dedicated response. Verify the server-side battle count.
    if (!uidText(body?.reportId)) {
      const after = await request('ArenaInfo');
      if (!(after.dailyChallengeTimes >= confirmedTimes)) throw new Error('未确认竞技场战报或挑战次数变化');
      confirmedTimes = after.dailyChallengeTimes;
    }
    ledger?.confirm(ticket);
    record.confirmed = true;
    previous.confirmedTimes = confirmedTimes;
    return { body };
  } finally {
    busy.delete(client);
  }
}

export const arenaDailyDriver = {
  id: 1005, title: '竞技场战斗',
  probes: [['ArenaInfoRequest', {}], ['AllResourceRequest', {}]],
  evaluate: evaluateArena, run: runArena,
};
