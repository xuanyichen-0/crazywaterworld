// 家园工坊自动任务：每轮挂机执行「交可交订单 → 解锁蛛网格 → 合并同款」。
// homelandAuto 额外执行一次「最高收益订单选单 → 耗体力补料 → 交原订单」，默认关闭。
import { pull, runMerges, runUnlocks, runOrders, runBestOrder, analyze, claimDailyStamina, drainChests } from './homeland.mjs';

const DEFAULT_LIMITS = { maxUnlocks: 2, maxMerges: 12, maxOrders: 6 };

// 每日免费体力一天只试一次：成功、已领过、或明确失败都记下当天，避免每轮刷错误日志。
// 体力已满时不记录，等消耗掉之后再领，免得浪费。
const staminaClaimDay = new WeakMap();
const todayKey = () => new Date().toISOString().slice(0, 10);

export async function runHomelandRound(client, { enabled = () => false, maxUnlocks, maxMerges, maxOrders } = {}) {
  const wantUnlock = enabled('homelandUnlock');
  const wantMerge = enabled('homelandMerge');
  const wantOrder = enabled('homelandOrder');
  const wantAuto = enabled('homelandAuto');
  const wantStamina = enabled('homelandStamina');
  const wantChest = enabled('homelandChest');
  const label = '家园工坊';
  if (!wantUnlock && !wantMerge && !wantOrder && !wantAuto && !wantStamina && !wantChest) return { label, skipped: true, reason: '开关未开启' };
  if (client?.connected === false) return { label, skipped: true, reason: '未连接' };

  // 先领体力：领取不影响棋盘，放最前面可以保证即便后续棋盘拉取失败也不丢当天的机会。
  let staminaGain = 0;
  let staminaNote = '';
  if (wantStamina && staminaClaimDay.get(client) !== todayKey()) {
    try {
      const result = await claimDailyStamina(client);
      staminaClaimDay.set(client, todayKey());
      if (result.ok) {
        staminaGain = result.gained ?? 0;
        staminaNote = `领体力 +${staminaGain}`;
      } else {
        staminaNote = `领体力失败：${result.error}`;
      }
    } catch (error) {
      staminaNote = `领体力失败：${error.message}`;
    }
  }

  // 宝箱放在最前面：棋盘左上角的「可下放物品」先下放到空格，再自动收进物品栏，
  // 这样后面的合并/交单看到的是干净棋盘，也不会因为宝箱占格而误报「空格不足」。
  let chestStored = 0;
  let chestNote = '';
  if (wantChest) {
    try {
      const result = await drainChests(client, { max: 10 });
      chestStored = result.stored;
      if (result.failed.length) chestNote = result.failed[0].error;
    } catch (error) {
      chestNote = `宝箱处理失败：${error.message}`;
    }
  }

  let board;
  try {
    board = await pull(client);
  } catch (error) {
    // 未解锁家园（角色等级不足）或协议缺失时，不要每轮刷错误日志。
    return { label, skipped: true, reason: error.message };
  }

  const before = analyze(board);
  // analyze 已把「可交订单」所需棋子从合并池排除，所以先交单不会毁掉要合的材料。
  const readySlots = wantOrder
    ? before.orders.filter((order) => order.ready).map((order) => order.slot).slice(0, maxOrders ?? DEFAULT_LIMITS.maxOrders)
    : [];
  if (!wantAuto && !before.merges.length && !before.unlocks.length && !readySlots.length) {
    if (staminaGain > 0 || chestStored > 0) {
      return { label, ok: !chestNote, skipped: false, reason: chestNote,
        detail: [
          chestStored ? `拾取宝箱 ${chestStored} 件` : '',
          staminaGain > 0 ? `领体力 +${staminaGain}` : '',
        ].filter(Boolean).join(' · '),
        taskKey: chestStored ? 'homelandChest' : 'homelandStamina',
        stamina: staminaGain, chest: chestStored, orders: 0, merged: 0, unlocked: 0, failed: 0 };
    }
    return { label, skipped: true, reason: chestNote || staminaNote || '没有可交订单、可合并或可解锁的棋子' };
  }

  // 顺序：交单（释放格子）→ 解锁（释放蛛网）→ 合并（消化剩余）
  const orders = readySlots.length ? await runOrders(client, { slots: readySlots }) : { done: [], failed: [], pending: [] };
  const unlocks = wantUnlock
    ? await runUnlocks(client, { max: maxUnlocks ?? DEFAULT_LIMITS.maxUnlocks })
    : { done: [], failed: [] };
  const merges = wantMerge
    ? await runMerges(client, { max: maxMerges ?? DEFAULT_LIMITS.maxMerges })
    : { done: [], failed: [] };
  // 自动补单放在零体力整理之后：先释放格子、合并已有进度，再重新拉盘选单。
  // 每轮最多一笔，失败或体力不足会留下已有合成进度，下一轮重新评估，不重复提交旧单。
  let auto = { skipped: true, used: 0, done: [], failed: [], pending: [] };
  if (wantAuto) {
    try {
      auto = await runBestOrder(client);
    } catch (error) {
      auto = { skipped: false, used: 0, done: [], pending: [],
        failed: [{ code: 'auto', error: error.message }] };
    }
  }

  const ordersOk = orders.done.filter((step) => step.ok).length;
  const ordersPending = (orders.pending ?? []).length;
  const autoOrders = (auto.done ?? []).filter((step) => step.ok && !step.skipped).length;
  const autoPending = (auto.pending ?? []).length;
  const autoUsed = Number(auto.used || 0);
  const unlockedOk = unlocks.done.filter((step) => step.ok).length;
  const mergedOk = merges.done.filter((step) => step.ok).length;
  const failed = [...orders.failed, ...unlocks.failed, ...merges.failed, ...(auto.failed ?? [])];
  // 自动选单的细节要说清楚是哪一单、补料花了多少体力、交没交出去，挂机日志会原样带出。
  const picked = auto.selection;
  const pickNote = picked
    ? `自动选单 slot ${picked.slot}（+${picked.reward} 家园币${picked.ready ? '，材料已齐' : picked.ratio != null ? '，' + picked.ratio + ' 家园币/体力' : ''}）`
    : '';
  const detail = [
    chestStored ? `拾取宝箱 ${chestStored} 件` : '',
    staminaGain > 0 ? `领体力 +${staminaGain}` : '',
    ordersOk ? `交单 ${ordersOk} 笔` : '',
    ordersPending ? `交单待确认 ${ordersPending} 笔` : '',
    pickNote,
    autoUsed ? `补料消耗 ${autoUsed} 体力` : '',
    autoOrders ? `自动交单 ${autoOrders} 笔` : '',
    autoPending ? `自动交单待确认 ${autoPending} 笔` : '',
    unlockedOk ? `解锁 ${unlockedOk} 格` : '',
    mergedOk ? `合并 ${mergedOk} 步` : '',
  ].filter(Boolean).join(' · ') || auto.reason || auto.error || '本次没有实际改动';
  const changed = ordersOk + ordersPending + autoOrders + autoPending + unlockedOk + mergedOk + chestStored
    + (autoUsed > 0 ? 1 : 0);
  // 自动选单开着但本轮没做成时，把选单器给出的原因（无单可做 / 体力不足 / 合成失败）原样带出，
  // 让每轮挂机日志都能回答“为什么这轮没动作”。
  const autoReason = auto.error || auto.reason || (wantAuto ? '没有当前可合成且预计体力足够的订单' : '');

  return {
    label,
    ok: failed.length === 0 && !chestNote,
    skipped: changed === 0,
    reason: failed.length ? failed[0].error || '执行失败'
      : chestNote || (changed === 0 ? autoReason || '没有可执行的动作' : ''),
    detail,
    // 日志归类用：优先反映本轮真正发生的动作
    taskKey: autoOrders || autoPending || autoUsed ? 'homelandAuto'
      : ordersOk || ordersPending ? 'homelandOrder'
        : chestStored && !mergedOk ? 'homelandChest'
          : mergedOk || unlockedOk ? 'homelandMerge' : wantAuto ? 'homelandAuto' : 'homelandMerge',
    autoChecked: wantAuto,
    chest: chestStored,
    orders: ordersOk + autoOrders,
    autoOrder: auto.selection?.slot ?? null,
    staminaUsed: autoUsed,
    merged: mergedOk,
    unlocked: unlockedOk,
    failed: failed.length,
  };
}
