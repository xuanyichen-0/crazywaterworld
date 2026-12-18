// 主界面的在线福利。1.16 的表名仍是 AliPay，但只有“全渠道在线奖励”属于这个入口。
import { clock, dayOf, positive, table } from './activity-actions.mjs';
import { toNumber } from './client.mjs';

const START = 'onlineWelfare:clock';
const key = stage => 'onlineWelfare:' + stage;
const request = 'GotChannelRewardRequest';
const observed = new WeakMap();
// 未确认记录只有在“发出后极短窗口内、服务器回读仍明确显示该档未领取”时才可能恢复核验；
// 结果不明的记录（如回执丢失）不在此列。
const RECOVERY_WINDOW_MS = 60 * 1000;
const tomorrow = now => (dayOf(now) + 1) * 86400 - 28800;
const waiting = (reason, checkAt) => ({ ready: false, reason, checkAt });

function tiers(config) {
  const rows = table(config, 'AliPayOnlineRewardCfg');
  const gifts = table(config, 'FreeRewardCfg');
  if (!Array.isArray(rows) || rows.length !== 7 || !Array.isArray(gifts)) return null;
  for (const [i, row] of rows.entries()) {
    if (row?.id !== '全渠道在线奖励' + (i + 1) || !positive(row.time)) return null;
    const matches = gifts.filter(gift => gift?.id === row.id);
    if (matches.length !== 1 || !Array.isArray(matches[0].reward) || !matches[0].reward.length) return null;
  }
  return rows;
}

// 客户端按已领前缀找下一档，未领取的条目可能不下发。只接受同一套连续进度。
async function progress(client, rows) {
  const info = await client.request('ChannelRewardInfoRequest', {}, 'ChannelRewardInfoResponse', 6500);
  if (!Array.isArray(info?.rewardInfo)) throw Error('未取得在线福利状态');
  const byId = new Map();
  for (const item of info.rewardInfo) {
    if (typeof item?.rewardId !== 'string' || !item.rewardId || typeof item.received !== 'boolean') throw Error('渠道奖励记录不完整');
    if (!item.rewardId.startsWith('全渠道在线奖励')) continue;
    if (byId.has(item.rewardId) || !rows.some(row => row.id === item.rewardId)) throw Error('在线福利档位不匹配');
    if (item.gotTs != null && (!Number.isSafeInteger(item.gotTs) || item.gotTs < 0 || item.gotTs > clock(client) + 1))
      throw Error('在线福利领取时间异常');
    byId.set(item.rewardId, item);
  }
  const items = rows.map(row => byId.get(row.id));
  const count = items.filter(item => item?.received).length;
  if (items.slice(0, count).some(item => !item?.received)) throw Error('在线福利已领档位不连续');
  return { count, items };
}

// 前一档的服务端领取时间优先。缺少时间时沿用本账号的确认记录或首次观察时间。
// 只读活动页不写账本，自动和手动领取在同一账号队列内保存计时并核销未决记录。
function plan(client, rows, { count, items }, ledger, persist) {
  const now = clock(client);
  const records = ledger?.keyRecords() ?? {};
  for (let stage = 1; stage <= count; stage++) {
    const saved = records[key(stage)];
    if (persist && saved && !saved.confirmed) {
      ledger.resolveKey(key(stage), true, { claimedAt: items[stage - 1].gotTs || now });
    }
  }
  const current = rows[count], stage = count + 1;
  if (!current) return { ...waiting('7 档已全部领取', tomorrow(now)), count };
  const saved = records[key(stage)];
  // 已标记 recoveredAt 的过期未确认记录允许一次重试（只使用一次软票据，不再占位）。
  if (saved && !saved.confirmed && !saved.details?.recoveredAt)
    return { ...waiting('第 ' + stage + ' 档待回读确认，未重复领取', now + 60), count, stage, pending: true };
  // 没有每日重置指令。仅当服务端明确将已领档恢复为未领，且已跨日，才允许重新领取。
  const reset = saved?.confirmed && items[count]?.received === false && !items[count].gotTs
    && positive(saved.details?.claimedAt) && dayOf(saved.details.claimedAt) < dayOf(now);
  // recoveredAt（已过期、允许重试一次）的记录：按“未领取”继续走可领取计算。
  const retrying = Boolean(saved && !saved.confirmed && saved.details?.recoveredAt);
  if (saved && !reset && !retrying) return { ...waiting('第 ' + stage + ' 档已确认，等待服务器同步', now + 300), count };
  const previous = records[key(count)];
  const last = items[count - 1]?.gotTs || (previous?.confirmed && previous.details?.claimedAt);
  const stored = records[START]?.details;
  const local = observed.get(client);
  const since = reset ? tomorrow(now) - 86400 : 0;
  const known = [stored, local].find(s => s?.stage === stage && s.at >= since && s.at <= now);
  const login = Math.floor((client.readyAtMs + (client.serverClockOffsetMs ?? 0)) / 1000);
  const at = last || known?.at || (!count && positive(login) && login >= since && login <= now ? login : now);
  const start = { stage, at };
  observed.set(client, start);
  if (persist && (!stored || stored.stage !== stage || stored.at !== at)) {
    if (records[START]) ledger.resolveKey(START, true, start);
    else ledger.confirm(ledger.reserve({}, {}, {}, { uniqueKey: START, details: start }));
  }
  const nextAt = at + current.time;
  const ready = now >= nextAt;
  const duration = current.time % 60 === 0 ? current.time / 60 + ' 分钟' : current.time + ' 秒';
  return { count, stage, id: current.id, ready, nextAt, reset, checkAt: Math.min(nextAt, tomorrow(now)),
    reason: '第 ' + stage + ' 档' + (ready ? '可领取' : '计时中，本档时长 ' + duration) };
}

// GotRewardResponse 在真正发放奖励时带非空 reward.asset；空回包视为未发放，
// 不能据此确认，也不能据此重试（结果未知，交给回读判定）。
function gotRewardConfirmed(reply) {
  if (!reply || typeof reply !== 'object') return false;
  const reward = reply.reward;
  if (!reward || typeof reward !== 'object') return false;
  const asset = reward.asset;
  return Array.isArray(asset) && asset.length > 0;
}
function rewardSignature(reply) {
  const asset = reply?.reward?.asset;
  if (!Array.isArray(asset) || asset.length === 0) return null;
  return asset
    .map(row => [row?.id ?? '', toNumber(row?.num ?? 0), row?.type ?? 0].join(':'))
    .sort()
    .join('|');
}

export async function onlineWelfareState(client, config, player, ledger, { persist = false } = {}) {
  if (!positive(player?.level) || player.level < 2) return waiting('角色 2 级开放在线福利', clock(client) + 600);
  const rows = tiers(config);
  if (!rows) return waiting('缺少全渠道在线福利配置，请更新游戏资源', clock(client) + 600);
  return plan(client, rows, await progress(client, rows), ledger, persist);
}

export function scheduleOnlineWelfare(schedule, result) {
  schedule.clearTask('onlineWelfare');
  schedule.defer('onlineWelfare', Math.max(schedule.now() + 1, result.checkAt));
}

async function sendAndConfirm(client, fresh, ticket, { now, allowed, skip, inspect, active, ledger }) {
  const id = key(fresh.stage);
  let reply = null, sent = false;
  try {
    reply = await client.request(request, { rewardId: fresh.id }, ['GotRewardResponse', 'OkResponse'], 6500, { beforeSend: allowed });
    sent = true;
  } catch (error) {
    if (error.notSent || (error.prompt && error.request === request)) {
      ledger.cancel(ticket);
      return skip(error.notSent ? '发送前已停止领取' : '服务器拒绝领取，稍后重新检查', now + 300);
    }
    // 通用回包丢失时只读进度，不能用超时推断本次未发出。
  }
  if (active()) {
    const after = await inspect();
    if (after.count >= fresh.stage) return { label: '在线福利第 ' + fresh.stage + ' 档', ok: true, status: 'confirmed',
      note: '已领 ' + after.count + '/7', checkAt: after.checkAt };
    // 回读未变化：GotRewardResponse 明确带了奖励资产，说明已经发放；服务器档位
    // 回读/同步滞后（回包缺领取时间时尤其常见），以回执为准确认，计时段随后续回读接续。
    const signature = sent && gotRewardConfirmed(reply) ? rewardSignature(reply) : null;
    if (signature) {
      const record = ledger.keyRecords()[id];
      if (record && !record.confirmed) ledger.resolveKey(id, true, { claimedAt: now, rewardAssets: signature });
      return { label: '在线福利第 ' + fresh.stage + ' 档', ok: true, status: 'confirmed', note: '已领回执确认，档位回读同步中', checkAt: after.checkAt };
    }
  }
  return { ...skip('第 ' + fresh.stage + ' 档结果待核对，未重复领取'), status: 'pending' };
}

export async function claimOnlineWelfare(client, config, { player, ledger, enabled }) {
  const active = () => client.connected !== false && enabled();
  const skip = (reason, checkAt = clock(client) + 60) => ({ label: '在线福利', skipped: true, reason, checkAt });
  if (!active() || !ledger) return skip('账号或领奖授权不可用');
  const inspect = () => onlineWelfareState(client, config, player, ledger, { persist: true });
  let before = await inspect();

  // 未确认记录（上次领取结果未知）：只有在回读仍显示该档未领取、刚发出不久、
  // 未重试过、且只有这一条未决时，才允许重试一次（请求可能因排队/重连丢了回包）。
  let retrying = false;
  if (!before.ready && before.pending) {
    const stage = before.stage ?? (before.count ?? 0) + 1;
    const record = ledger.keyRecords()?.[key(stage)];
    const elapsedMs = (clock(client) - (record?.details?.attemptedAt ?? 0)) * 1000;
    const justSent = !!record && !record.confirmed && !record.details?.recoveredAt
      && elapsedMs >= 0 && elapsedMs <= RECOVERY_WINDOW_MS
      && (ledger.snapshot?.()?.uncertain ?? 0) <= 1;
    if (!justSent) return { ...skip(before.reason, before.checkAt), status: 'pending' };
    // 旧记录标过期（保留 recoveredAt 标记作为“已用过恢复”的凭证），plan 读到后按未领取重新计算。
    ledger.resolveKey(key(stage), false, { ...record.details, recoveredAt: clock(client) });
    retrying = true;
    before = await inspect();
  }
  if (!before.ready) return { ...skip(before.reason, before.checkAt), ...(before.pending ? { status: 'pending' } : {}) };
  if (!active()) return skip('在线福利已停止');
  const fresh = await inspect();
  if (!fresh.ready || fresh.id !== before.id || fresh.nextAt !== before.nextAt)
    return skip('在线福利进度有变化，已重新核对', Math.max(clock(client) + 1, fresh.checkAt));
  const now = clock(client);
  const allowed = () => active() && clock(client) >= fresh.nextAt && dayOf(clock(client)) === dayOf(now);
  if (!allowed()) return skip('在线福利领取条件已变化');
  const id = key(fresh.stage);
  if (fresh.reset) ledger.releaseCompletedKey(id);
  let ticket;
  if (retrying) {
    // 重试：旧记录已在上面标过期，这里直接沿用其占位，成功后一并确认。
    const old = ledger.keyRecords()?.[id];
    if (!old || old.confirmed) return { ...skip('第 ' + fresh.stage + ' 档待回读确认，未重复领取', now + 60), status: 'pending' };
    ticket = { id: old.id, day: null, recovered: true };
  } else {
    try {
      ticket = ledger.reserve({}, {}, {}, { uniqueKey: id, details: { attemptedAt: now } });
    } catch (error) {
      return { ...skip('第 ' + fresh.stage + ' 档待回读确认，未重复领取', now + 60), status: 'pending' };
    }
  }
  return sendAndConfirm(client, fresh, ticket, { now, allowed, skip, inspect, active, ledger });
}
