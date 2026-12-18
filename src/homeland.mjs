// 家园工坊（DualCombine）：配置表、棋盘分析、以及可复用的执行动作。
// 该模块只依赖一个已连接的 GameClient，不关心 HTTP/UI，便于 CLI 与控制台复用。
import fs from 'node:fs';
import path from 'node:path';
import { generatorStats, observedRate, recordProduce, statsSummary, statsVersion } from './homeland-stats.mjs';

// DualCombineCellState（取自游戏包 v79）：
//   0 = DCS_LOCKED 锁定（木板/尘封），1 = DCS_HALF_LOCKED 半锁（蛛网），2 = DCS_UNLOCKED 已解锁。
// 实测：非解锁格上的棋子既不能作移动源也不能作目标（服务端返回 "cell locked"）。
// 解锁方式：把「已解锁的同款棋子」拖到蛛网格上，因此解锁动作的源格必须是 state=2。
export const CELL_LOCKED = 0;
export const CELL_HALF_LOCKED = 1;
export const CELL_UNLOCKED = 2;

const CFG_DIR = path.resolve(import.meta.dirname, '..', 'work', 'dualcombine');

let cache = null;

export function tables() {
  if (!cache) {
    const read = (name) => JSON.parse(fs.readFileSync(path.join(CFG_DIR, `${name}.json`), 'utf8'));
    const pieces = read('DualCombinePieceCfg');
    const byId = new Map(pieces.map((p) => [p.pieceId, p]));
    // 反向链：nextId → 上一级，用来从目标产物倒推基础棋子
    const prevOf = new Map();
    for (const piece of pieces) if (piece.nextId) prevOf.set(piece.nextId, piece.pieceId);
    const produce = read('DualCombineProduceCfg');
    const produceLib = read('DualCombineProduceLibCfg');
    const libBy = new Map();
    for (const row of produceLib) {
      if (!libBy.has(row.libId)) libBy.set(row.libId, []);
      libBy.get(row.libId).push(row);
    }
    cache = {
      pieces,
      byId,
      prevOf,
      produce,
      produceLib,
      libBy,
      // 生成器棋子 → 产出表；掉落率跟 libId 绑定（塑料6~11 共用 塑料5 的 lib）
      genLib: new Map(produce.map((gen) => [gen.produceid, gen.libId])),
      baseCost: new Map(),
      costVersion: -1,
      craftCostOf,
      params: read('DualCombineParamCfg'),
    };
  }
  refreshCosts();
  return cache;
}

// 生成器棋子（海水过滤器 / 咸鱼风干机…）自己也要先合出来：合它花的体力，
// 按它的使用次数（ProduceCfg.count，0 = 无限次）摊到每次产出上。
// 例：玻璃5（海水过滤器）= 16 个玻璃1 ≈ 16.3 体力，count=12 → 每次多摊 1.36 体力。
function craftCostOf(pieceId) {
  const { byId } = cache;
  const piece = byId.get(pieceId);
  if (!piece || piece.level <= 1) return 0;
  const unit = cache.baseCost.get(piece.pieceGroup)?.cost;
  return unit == null ? 0 : 2 ** (piece.level - 1) * unit;
}

// 基础棋子的「实际体力单价」：生成器一次产出花 cost 点体力，按掉落率折算到每个 1 级棋子。
//   主产物多为 100%，约 1 体力/个；副产品（鱼皮/纸/玩具）只 10% 副带掉落，约 10 体力/个。
// 掉落率优先用实测采样（homeland-stats），样本不足才用配置 weight——
// 这样活动和保底机制造成的偏移会被自动吸收。
function refreshCosts() {
  const version = statsVersion();
  if (cache.costVersion === version) return;
  const { pieces, byId, produce, libBy } = cache;
  const baseCost = new Map();
  const resolving = new Set();

  const unitCostOf = (group) => {
    const hit = baseCost.get(group);
    if (hit) return hit.cost;
    if (resolving.has(group)) return null; // 环保护
    resolving.add(group);
    let best = null;
    for (const gen of produce) {
      const rows = libBy.get(gen.libId) ?? [];
      const total = rows.reduce((sum, row) => sum + Number(row.weight || 0), 0) || 100;
      const row = rows.find((item) => {
        const piece = byId.get(item.pieceId);
        return piece && piece.level === 1 && piece.pieceGroup === group;
      });
      if (!row) continue;
      const observed = observedRate(gen.libId, row.pieceId);
      const rate = observed ?? Number(row.weight || 0) / total;
      if (!rate) continue;
      const uses = Number(gen.count || 0);
      const amort = uses > 0 ? craftCost(gen.produceid) / uses : 0;
      const cost = (Number(gen.cost ?? 1) + amort) / rate;
      const cand = { cost, rate, from: gen.produceid, amort, observed: observed != null,
        samples: (generatorStats(gen.libId)?.total ?? 0) };
      if (!best || cost < best.cost) best = cand;
    }
    resolving.delete(group);
    if (best) baseCost.set(group, best);
    return best ? best.cost : null;
  };

  // 构建过程必须用「正在算的这张表」，不能读 cache.baseCost（那是上一次的结果）
  function craftCost(pieceId) {
    const piece = byId.get(pieceId);
    if (!piece || piece.level <= 1) return 0;
    const unit = unitCostOf(piece.pieceGroup);
    return unit == null ? 0 : 2 ** (piece.level - 1) * unit;
  }
  for (const piece of pieces) unitCostOf(piece.pieceGroup);

  cache.baseCost = baseCost;
  cache.costVersion = version;
}

// 从基础棋子到目标产物的整条链（含端点）
export function chainOf(pieceCfgId) {
  const out = [pieceCfgId];
  let cur = pieceCfgId;
  let guard = 0;
  while (tables().prevOf.has(cur) && guard++ < 30) {
    cur = tables().prevOf.get(cur);
    out.unshift(cur);
  }
  return out;
}

export function levelOf(pieceCfgId) {
  return tables().byId.get(pieceCfgId)?.level ?? 0;
}

export function priceOf(pieceCfgId) {
  return tables().byId.get(pieceCfgId)?.price ?? 0;
}

// 配置表里的数值参数（DualCombineParamCfg 是 [{paramName, paramValue}] 的数组）
export function paramValue(name, fallback = 0) {
  const hit = tables().params.find((param) => param.paramName === name);
  const num = Number(hit?.paramValue);
  return Number.isFinite(num) ? num : fallback;
}

// 棋子展示信息：页面统一按「原名（类型）Lv?」显示，类型取 pieceGroup。
// byproduct 标记「副产品」（只能副带掉落），页面会单独打标签，避免和二级产物混淆。
export function pieceInfo(pieceCfgId) {
  const cfg = pieceCfgId ? tables().byId.get(pieceCfgId) : null;
  const group = cfg?.pieceGroup ?? '';
  const base = group ? tables().baseCost.get(group) : null;
  return {
    name: cfg?.name ?? '',
    group,
    type: cfg?.type ?? '',
    level: cfg?.level ?? 0,
    byproduct: Boolean(base && base.rate < 0.5),
    dropRate: base ? Number((base.rate * 100).toFixed(0)) : null,
  };
}

// 订单家园币：DualCombineOrder 只下发需求（reqs），不下发奖励字段，
// 所以只能按棋子售价合计；限时订单（orderType=1）额外加「限时订单额外金币」倍率（配置键名，勿改）。
// 返回值带 estimated 标记，页面显示为「预估」，避免和服务端真实结算混淆。
export function orderReward(need, orderType = 0) {
  const base = (need ?? []).reduce((sum, item) => sum + priceOf(item.pieceCfgId) * (item.count ?? 1), 0);
  const bonus = Number(orderType) === 1 ? paramValue('限时订单额外金币', 0.5) : 0;
  return Math.round(base * (1 + bonus));
}

// 某个分组的 1 级棋子实际要多少体力（掉落率折算）；没有生成器能产出的分组返回 null。
export function baseCostOf(group) {
  return tables().baseCost.get(group) ?? null;
}

// 副产品：只能靠主产物生成器「副带」掉落（掉落率 < 50%），例如鱼皮 / 纸 / 玩具。
// 二级产物（鱼2、布2 这类偶尔直接掉落的 2 级棋子）不算副产品，按正常合成链路折算。
export function isByproductGroup(group) {
  const hit = tables().baseCost.get(group);
  return Boolean(hit && hit.rate < 0.5);
}

// 体力口径：1 级棋子按「实际体力单价」计，每升一级翻倍。
// 之前一律假设 1 体力/个，导致鱼皮、纸、玩具这类副产品的收益比被高估十倍。
export function staminaOf(pieceCfgId) {
  const cfg = tables().byId.get(pieceCfgId);
  if (!cfg || !cfg.level) return 0;
  const hit = tables().baseCost.get(cfg.pieceGroup);
  const unit = hit ? hit.cost : 1;
  return Math.max(1, Math.round(unit * 2 ** (cfg.level - 1)));
}

// 棋盘快照：只保留有棋子的格
export function snapshot(board) {
  const map = new Map();
  for (const cell of board?.cells ?? []) {
    const id = cell.piece?.pieceCfgId;
    if (!id) continue;
    map.set(cell.cellId, {
      cellId: cell.cellId,
      pieceCfgId: id,
      produceLeft: cell.piece?.produceLeft ?? 0,
      state: cell.state ?? CELL_LOCKED,
      level: levelOf(id),
      nextId: tables().byId.get(id)?.nextId ?? '',
    });
  }
  return map;
}

// 生成器判定：服务端对「无限次生成器」下发 -1，有限次为正数，普通棋子为 0。
// 早期只判 >0，把钩/针/塑料/金属/石头这些无限生成器当成了普通棋子（既不出现在生成器列表，
// 又可能被拿去交单或解锁），是「生成器老是不见」的根因。
export function isGenerator(piece) {
  return Number(piece?.produceLeft ?? 0) !== 0;
}

// 棋盘分析：订单 → 解锁 → 合并。
// 顺序很重要：先把「已可交订单」所需的棋子占住，否则自动合并会把订单材料合掉。
export function analyze(board, { maxMerges = 40, maxUnlocks = 6 } = {}) {
  const map = snapshot(board);
  const unlocked = [...map.values()].filter((p) => p.state === CELL_UNLOCKED);
  const webbed = [...map.values()].filter((p) => p.state !== CELL_UNLOCKED);
  const reserved = new Set();

  // 0) 订单：按需求计数（只算已解锁、非生成器的棋子）
  const counts = new Map();
  for (const p of unlocked) {
    if (isGenerator(p)) continue;
    counts.set(p.pieceCfgId, (counts.get(p.pieceCfgId) ?? 0) + 1);
  }
  const orders = (board?.orders ?? []).map((order) => {
    const need = (order.reqs ?? []).map((req) => ({
      pieceCfgId: req.pieceCfgId,
      count: req.count,
      have: counts.get(req.pieceCfgId) ?? 0,
      ...pieceInfo(req.pieceCfgId),
    }));
    const stamina = need.reduce((sum, n) => sum + staminaOf(n.pieceCfgId) * n.count, 0);
    // 「还需体力」只用于展示缺口；价值期望的分母用订单全部需求的累计体力，
    // 这样同一张订单的性价比不会因为棋盘上刚好有材料而虚高。
    const remainStamina = need.reduce((sum, n) => sum + staminaOf(n.pieceCfgId) * Math.max(0, n.count - n.have), 0);
    const reward = orderReward(need, order.orderType);
    const ready = need.every((n) => n.have >= n.count);
    return {
      slot: order.slot,
      // 槽位交掉后会立刻补新单，校验时必须靠 orderId 区分新旧（int64 可能是 Long）
      orderId: toNumber(order.orderId),
      kind: order.kind,
      orderType: order.orderType,
      expireTs: toNumber(order.expireTs),
      need,
      stamina,
      remainStamina,
      // 家园币收益（预估）与性价比：每 1 点体力换多少家园币，用来横向比较订单值不值得做。
      reward,
      rewardEstimated: true,
      ratio: ready || stamina <= 0 ? null : Number((reward / stamina).toFixed(2)),
      ready,
    };
  });
  // 按价值期望从高到低：可直交的排最前，其余按「家园币 / 订单所需体力」降序
  orders.sort((a, b) => {
    if (a.ready !== b.ready) return a.ready ? -1 : 1;
    const ra = a.ratio ?? Number.POSITIVE_INFINITY;
    const rb = b.ratio ?? Number.POSITIVE_INFINITY;
    if (ra !== rb) return rb - ra;
    return Number(a.slot ?? 0) - Number(b.slot ?? 0);
  });

  // 已可交的订单先占位（同一棋子被多单共用时会多留，宁可少合）
  const needLeft = new Map();
  for (const order of orders) {
    if (!order.ready) continue;
    for (const n of order.need) needLeft.set(n.pieceCfgId, (needLeft.get(n.pieceCfgId) ?? 0) + n.count);
  }
  for (const p of unlocked) {
    if (isGenerator(p) || reserved.has(p.cellId)) continue;
    const left = needLeft.get(p.pieceCfgId) ?? 0;
    if (left <= 0) continue;
    reserved.add(p.cellId);
    needLeft.set(p.pieceCfgId, left - 1);
  }

  // 1) 解锁：找到「半锁/锁定格上的棋子」与「已解锁格上的同款」
  //    生成器绝不作为解锁材料：拖过去会与目标格合并，等于把生成器吃掉。
  const unlocks = [];
  for (const target of webbed) {
    if (unlocks.length >= maxUnlocks) break;
    const source = unlocked.find((p) => p.pieceCfgId === target.pieceCfgId && !reserved.has(p.cellId) && !isGenerator(p));
    if (!source) continue;
    reserved.add(source.cellId);
    unlocks.push({
      fromCellId: source.cellId,
      toCellId: target.cellId,
      pieceCfgId: target.pieceCfgId,
      level: target.level,
      kind: 'unlock',
    });
  }

  // 2) 合并：同款两两配对，低等级优先；生成器与满级不参与
  const merges = [];
  const work = new Map(
    unlocked
      .filter((p) => !reserved.has(p.cellId) && !isGenerator(p) && p.nextId)
      .map((p) => [p.cellId, { ...p }]),
  );
  let guard = 0;
  while (merges.length < maxMerges && guard++ < 500) {
    const groups = new Map();
    for (const [cellId, p] of work) {
      if (!groups.has(p.pieceCfgId)) groups.set(p.pieceCfgId, []);
      groups.get(p.pieceCfgId).push(cellId);
    }
    const ready = [...groups.entries()]
      .filter(([, list]) => list.length >= 2)
      .sort((a, b) => levelOf(a[0]) - levelOf(b[0]));
    if (!ready.length) break;
    const [pieceCfgId, list] = ready[0];
    const [from, to] = list;
    const nextId = tables().byId.get(pieceCfgId).nextId;
    merges.push({ fromCellId: from, toCellId: to, pieceCfgId, nextId, level: levelOf(pieceCfgId), kind: 'merge' });
    work.delete(from);
    work.set(to, { pieceCfgId: nextId, level: levelOf(nextId), produceLeft: 0, nextId: tables().byId.get(nextId)?.nextId ?? '' });
  }

  const generators = [...map.values()]
    .filter((p) => isGenerator(p))
    .map((p) => ({
      cellId: p.cellId,
      pieceCfgId: p.pieceCfgId,
      left: p.produceLeft,
      unlimited: p.produceLeft < 0,
      level: p.level,
      // 实测：生成器即使落在网/锁格上也能点产出（服务端只校验 cellId），
      // 所以这里只标 locked 供页面提示，不据此禁用。
      state: p.state,
      locked: p.state !== CELL_UNLOCKED,
    }));

  return { map, unlocks, merges, orders, generators, reservedForOrders: [...reserved] };
}

export function summarize(board) {
  const { map, unlocks, merges, orders, generators } = analyze(board);
  const cells = (board?.cells ?? []).map((cell) => {
    const id = cell.piece?.pieceCfgId ?? '';
    const cfg = id ? tables().byId.get(id) : null;
    return {
      cellId: cell.cellId,
      state: cell.state ?? CELL_LOCKED,
      pieceCfgId: id,
      name: cfg?.name ?? '',
      group: cfg?.pieceGroup ?? '',
      level: cfg?.level ?? 0,
      nextId: cfg?.nextId ?? '',
      produceLeft: cell.piece?.produceLeft ?? 0,
      price: cfg?.price ?? 0,
      // type: 普通 / 产品 / 生产器 / 可使用 —— 页面据此决定「使用」按钮是否出现
      type: cfg?.type ?? '',
      desc: cfg?.desc ?? '',
      isGenerator: isGenerator(cell.piece),
      // 网/锁格里的道具点不动，不标「用」，避免双击后被服务端拒绝
      usable: cfg?.type === '可使用' && (cell.state ?? CELL_LOCKED) === CELL_UNLOCKED,
    };
  });
  const counts = { pieceCells: map.size, unlockedCells: cells.filter((c) => c.state === CELL_UNLOCKED).length, lockedCells: cells.filter((c) => c.state !== CELL_UNLOCKED).length };
  // 物品栏（仓库）：pieces 里的每条可能是 {piece:{...}} 也可能直接是棋子对象，两种都兼容。
  const warehouseRaw = board?.warehouse ?? null;
  const warehousePieces = (Array.isArray(warehouseRaw?.pieces) ? warehouseRaw.pieces : []).map((entry) => {
    const piece = entry?.piece ?? entry ?? {};
    const id = piece.pieceCfgId ?? entry?.pieceCfgId ?? '';
    const cfg = id ? tables().byId.get(id) : null;
    return {
      uid: Number(piece.uid ?? entry?.uid ?? 0),
      pieceCfgId: id,
      name: cfg?.name ?? '',
      level: cfg?.level ?? 0,
      group: cfg?.pieceGroup ?? '',
      price: cfg?.price ?? 0,
    };
  });
  const warehouseCap = Number(warehouseRaw?.warehouseCap ?? 0);
  const warehouse = {
    cap: warehouseCap,
    buyTimes: Number(warehouseRaw?.buyTimes ?? 0),
    used: warehousePieces.length,
    full: warehouseCap > 0 && warehousePieces.length >= warehouseCap,
    pieces: warehousePieces,
  };
  return {
    at: new Date().toISOString(),
    cells,
    counts,
    generators,
    orders,
    plan: { merges, unlocks, readyOrders: orders.filter((o) => o.ready).map((o) => o.slot) },
    warehouse,
    chestCount: board?.chestCount ?? 0,
    slotCount: board?.slotCount ?? 0,
    buyStaminaTimes: Number(board?.buyStaminaTimes ?? 0),
    craftTargets: craftTargets(board),
    // 期望值模型：每个分组当前用的单价与数据来源（实测 / 配置），页面用来标「实测」
    costModel: [...tables().baseCost.entries()].map(([group, hit]) => ({
      group,
      unit: Number(hit.cost.toFixed(2)),
      rate: Number((hit.rate * 100).toFixed(1)),
      generator: hit.from,
      observed: Boolean(hit.observed),
      samples: hit.samples ?? 0,
    })),
    stats: statsSummary(),
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 生成器棋子的产出组（同组共用掉落表，采样也按组归并） */
export function libOfGenerator(pieceCfgId) {
  return tables().genLib.get(pieceCfgId) || pieceCfgId;
}

export async function pull(client) {
  return client.request('DualCombineInfoRequest', {}, 'DualCombineInfoResponse', 15000);
}

async function moveCell(client, fromCellId, toCellId) {
  await client.sendWatch('DualCombineMoveRequest', { fromCellId, toCellId }, { window: 600 });
  await sleep(250);
}

// 执行解锁：源格（已解锁）→ 目标格（蛛网/锁定）
export async function runUnlocks(client, { max = 4, verify = true } = {}) {
  const done = [];
  const failed = [];
  for (let i = 0; i < max; i += 1) {
    let board;
    try {
      board = await pull(client);
    } catch (error) {
      failed.push({ stage: 'pull', error: error.message });
      break;
    }
    const { unlocks } = analyze(board, { maxUnlocks: 1 });
    const step = unlocks[0];
    if (!step) break;
    try {
      await moveCell(client, step.fromCellId, step.toCellId);
    } catch (error) {
      failed.push({ ...step, error: error.message });
      break;
    }
    if (verify) {
      const after = await pull(client);
      const target = (after.cells ?? []).find((c) => c.cellId === step.toCellId);
      const ok = target && target.state === CELL_UNLOCKED;
      if (!ok) {
        failed.push({ ...step, error: `目标格仍为 state=${target?.state}` });
        break;
      }
      done.push({ ...step, ok: true, stateAfter: target?.state });
    } else {
      done.push({ ...step, ok: true });
    }
  }
  return { done, failed };
}

// 按棋子 ID 解锁一格：拿「已解锁的同款」作材料，拖到网/锁同款上（会合并为下一级并解锁该格）。
// 用于「一键解锁并合成」：不再依赖 analyze 的解锁队列，避免订单占位（reserved）挡住源格。
export async function unlockByPiece(client, pieceCfgId) {
  const board = await pull(client);
  const cells = board?.cells ?? [];
  const target = cells.find((cell) => (cell.state ?? CELL_LOCKED) !== CELL_UNLOCKED && cell.piece?.pieceCfgId === pieceCfgId);
  if (!target) return { ok: false, code: 'no-target', error: `没有锁在网/锁格里的「${pieceCfgId}」` };
  const source = cells.find((cell) => (cell.state ?? CELL_LOCKED) === CELL_UNLOCKED
    && cell.piece?.pieceCfgId === pieceCfgId && !isGenerator(cell.piece) && cell.cellId !== target.cellId);
  if (!source) return { ok: false, code: 'no-source', error: `棋盘上没有可作解锁材料的已解锁「${pieceCfgId}」` };
  try {
    await moveCell(client, source.cellId, target.cellId);
  } catch (error) {
    return { ok: false, code: 'rejected', error: translateBoardError(error), raw: String(error?.message ?? error) };
  }
  const after = await pull(client);
  const cell = (after?.cells ?? []).find((item) => item.cellId === target.cellId);
  const ok = (cell?.state ?? CELL_LOCKED) === CELL_UNLOCKED;
  const nextId = cell?.piece?.pieceCfgId ?? '';
  return {
    ok, code: ok ? 'done' : 'stuck',
    cellId: target.cellId, fromCellId: source.cellId,
    pieceCfgId: nextId,
    name: tables().byId.get(nextId)?.name || nextId,
    state: cell?.state ?? null,
    error: ok ? undefined : `解锁后目标格仍为 state=${cell?.state}`,
  };
}

// 执行合并：每步重拉校验，出现不一致立即停止（避免棋盘漂移后连续误操作）
export async function runMerges(client, { max = 10, verify = true } = {}) {
  const done = [];
  const failed = [];
  for (let i = 0; i < max; i += 1) {
    let board;
    try {
      board = await pull(client);
    } catch (error) {
      failed.push({ stage: 'pull', error: error.message });
      break;
    }
    const { merges } = analyze(board, { maxMerges: 1 });
    const step = merges[0];
    if (!step) break;
    try {
      await moveCell(client, step.fromCellId, step.toCellId);
    } catch (error) {
      failed.push({ ...step, error: error.message });
      break;
    }
    if (!verify) {
      done.push({ ...step, ok: true });
      continue;
    }
    const after = await pull(client);
    const from = (after.cells ?? []).find((c) => c.cellId === step.fromCellId);
    const to = (after.cells ?? []).find((c) => c.cellId === step.toCellId);
    const fromEmpty = !from?.piece?.pieceCfgId;
    const toId = to?.piece?.pieceCfgId ?? '';
    const ok = fromEmpty && (toId === step.nextId || levelOf(toId) > step.level);
    if (!ok) {
      failed.push({ ...step, error: `校验失败 from=${from?.piece?.pieceCfgId ?? '空'} to=${toId}` });
      break;
    }
    done.push({ ...step, ok: true, result: toId });
  }
  return { done, failed };
}

// 提交订单：不再用本地材料预检拦住提交，直接交给服务器判定；
// 提交后旧单还在也不直接算失败，标成「待确认」，避免明明交成功却弹失败。
export async function runOrders(client, { slots = [], verify = true, expectedOrderIds = null } = {}) {
  const done = [];
  const failed = [];
  const pending = [];
  for (const slot of slots) {
    let board;
    try {
      board = await pull(client);
    } catch (error) {
      failed.push({ slot, error: error.message });
      break;
    }
    const before = analyze(board).orders.find((o) => o.slot === slot);
    if (!before) {
      // 页面状态可能比游戏慢（自动托管刚交过 / 订单刚过期）。结果都是「这一单不用再交了」，
      // 按已完成处理，别让人以为提交失败。
      done.push({ slot, ok: true, skipped: true, note: '订单已不存在（可能已被自动托管提交或已过期）' });
      continue;
    }
    const expectedOrderId = Number(expectedOrderIds?.[slot] ?? 0);
    if (expectedOrderId && before.orderId !== expectedOrderId) {
      failed.push({ slot, orderId: before.orderId, expectedOrderId, code: 'order-changed',
        error: '订单已刷新，已取消提交，避免误交新订单' });
      continue;
    }
    // 仓库里的材料、锁定格上的棋子都可能让本地分析显示「缺料」，但服务器允许提交；
    // 本地预检只用于提示，不阻止发送。被服务端拒绝时 sendWatch 会抛出真实原因。
    try {
      await client.sendWatch('DualCombineSubmitOrderRequest', { slot }, { window: 1200 });
      await sleep(350);
    } catch (error) {
      failed.push({ slot, error: error.message });
      continue;
    }
    if (!verify) {
      done.push({ slot, ok: true });
      continue;
    }
    // 提交后校验：槽位会立刻补新单，所以不能只看 slot 在不在。
    // 有 orderId 就按 orderId 认；旧协议没下发 orderId 时退回「slot + 需求内容 + 到期时间」比对。
    const keyOfNeed = (list) => (list ?? [])
      .map((row) => `${row.pieceCfgId}x${row.count}`).sort().join('|');
    const beforeKey = keyOfNeed(before.need);
    const beforeExpire = toNumber(before.expireTs);
    const sameOrder = (next) => (next?.orders ?? []).some((order) => {
      if (before.orderId) return toNumber(order.orderId) === before.orderId;
      if (Number(order.slot) !== Number(slot)) return false;
      // 需求相同但到期时间变了，说明是新补的一张单，不是原来那张。
      const expire = toNumber(order.expireTs);
      if (beforeExpire && expire && expire !== beforeExpire) return false;
      return keyOfNeed(order.reqs) === beforeKey;
    });
    // 服务端刷新有延迟：多拉几次，任意一次发现旧单不在了就算成功
    let still = true;
    for (const wait of [300, 600, 1000, 1500, 2000, 3000]) {
      await sleep(wait);
      still = sameOrder(await pull(client));
      if (!still) break;
    }
    if (still) {
      // 请求已经发出，可能只是界面还没刷新；不当作失败，避免「明明交成功却弹失败」。
      pending.push({ slot, pending: true, ok: false, orderId: before.orderId,
        note: '请求已发送，界面还未刷新，稍后确认' });
    } else {
      done.push({ slot, ok: true, orderId: before.orderId });
    }
  }
  return { done, failed, pending };
}

// 点生成器（消耗体力）：每点一次重拉确认剩余次数
export async function runProduce(client, { cellId, times = 1 } = {}) {
  const done = [];
  const failed = [];
  for (let i = 0; i < times; i += 1) {
    try {
      const reply = await client.request('DualCombineProduceRequest', { cellId }, 'DualCombineProduceResponse', 10000);
      const produced = reply?.newPiece?.piece?.pieceCfgId ?? '';
      const generatorId = reply?.produceCell?.piece?.pieceCfgId ?? '';
      // 采样：记下这台生成器实际掉了什么，供期望值校正
      if (produced && generatorId) recordProduce(libOfGenerator(generatorId), produced);
      done.push({
        nth: i + 1,
        pieceCfgId: produced,
        landedCellId: reply?.newPiece?.cellId ?? null,
        left: reply?.produceCell?.piece?.produceLeft ?? null,
      });
    } catch (error) {
      failed.push({ nth: i + 1, error: error.message });
      break;
    }
    await sleep(250);
  }
  return { done, failed };
}

// ---- 手动棋盘操作 -----------------------------------------------------------
// 把服务端拒绝原因翻成人话：页面是给人点的，直接显示英文 prompt 很劝退。
function translateBoardError(error) {
  const raw = String(error?.message ?? error);
  if (/cell locked/i.test(raw)) return '目标格还没解锁（蛛网/锁定区不能放棋子）';
  if (/space|board full|full/i.test(raw)) return '棋盘已满，先合掉或交单腾出空格';
  if (/stamina/i.test(raw)) return '体力不足，点不动生成器了';
  if (/cd|cooldown/i.test(raw)) return '生成器还在冷却，稍等一下';
  if (/not connected|closed|ECONN|socket|timeout/i.test(raw)) return '游戏连接已断开（可能账号在别处登录），请到控制台重新连接';
  return raw;
}

// 一步手动移动/合并：先校验「以最新棋盘为准」，再发请求，最后回读校验。
// 返回 board 让调用方直接算新状态，避免前端再拉一次全量。
export async function movePiece(client, { fromCellId, toCellId } = {}) {
  const from = Number(fromCellId);
  const to = Number(toCellId);
  if (!from || !to) return { ok: false, code: 'invalid', error: '缺少源格或目标格编号' };
  if (from === to) return { ok: false, code: 'same', error: '源格和目标格是同一格' };

  const before = await pull(client);
  const src = (before.cells ?? []).find((cell) => cell.cellId === from);
  const dst = (before.cells ?? []).find((cell) => cell.cellId === to);
  if (!src?.piece?.pieceCfgId) return { ok: false, code: 'empty-source', error: '源格是空的（棋盘可能刚被托管改动，已刷新）', board: before };
  if (!dst) return { ok: false, code: 'no-target', error: '目标格不存在', board: before };
  if (src.state !== CELL_UNLOCKED) return { ok: false, code: 'locked-source', error: '源格在蛛网/锁定区，棋子动不了', board: before };
  if (dst.state !== CELL_UNLOCKED) return { ok: false, code: 'locked-target', error: '目标格在蛛网/锁定区，先解锁再来', board: before };

  const srcId = src.piece.pieceCfgId;
  const dstId = dst.piece?.pieceCfgId ?? '';
  const expected = dstId ? (dstId === srcId ? 'merge' : 'swap') : 'move';
  const nextId = tables().byId.get(srcId)?.nextId ?? '';

  try {
    await client.sendWatch('DualCombineMoveRequest', { fromCellId: from, toCellId: to }, { window: 1200 });
  } catch (error) {
    return { ok: false, code: 'rejected', error: translateBoardError(error), raw: String(error?.message ?? error), board: before };
  }
  await sleep(300);

  const after = await pull(client);
  const srcNow = (after.cells ?? []).find((cell) => cell.cellId === from)?.piece?.pieceCfgId ?? '';
  const dstNow = (after.cells ?? []).find((cell) => cell.cellId === to)?.piece?.pieceCfgId ?? '';
  let ok = false;
  let note = '';
  if (expected === 'merge') {
    ok = dstNow === nextId || levelOf(dstNow) > levelOf(srcId);
    note = ok ? `${srcId} ×2 → ${dstNow}（Lv${levelOf(dstNow)}）` : `没有合成：目标格现在是 ${dstNow || '空'}`;
  } else if (expected === 'move') {
    ok = dstNow === srcId && !srcNow;
    note = ok ? `${srcId} 已移动到 ${to}` : `没有移动成功（源格 ${srcNow || '空'}，目标格 ${dstNow || '空'}）`;
  } else {
    ok = dstNow === srcId && srcNow === dstId;
    note = ok ? `${srcId} ↔ ${dstId} 已交换位置` : `没有交换成功（源格 ${srcNow || '空'}，目标格 ${dstNow || '空'}）`;
  }
  return {
    ok, kind: expected, expected, fromCellId: from, toCellId: to,
    fromPiece: srcId, toPiece: dstId, result: dstNow, note, board: after,
  };
}

// 双击「可使用」棋子（体力瓶 / 家园币）：UsePieceRequest 没有响应包，靠回读格子是否清空判断。
export async function usePiece(client, { cellId } = {}) {
  const id = Number(cellId);
  if (!id) return { ok: false, error: '缺少格子编号' };
  const before = await pull(client);
  const cell = (before.cells ?? []).find((item) => item.cellId === id);
  const pieceId = cell?.piece?.pieceCfgId ?? '';
  if (!pieceId) return { ok: false, error: '这一格是空的（棋盘可能刚刷新）', board: before };
  if (cell.state !== CELL_UNLOCKED) return { ok: false, error: '这一格还没解锁，用不了', board: before };
  const cfg = tables().byId.get(pieceId);
  if (cfg?.type !== '可使用') return { ok: false, error: `「${cfg?.name ?? pieceId}」不是可使用道具`, board: before };

  const walletBefore = await pullWallet(client).catch(() => null);
  try {
    await client.sendWatch('DualCombineUsePieceRequest', { cellId: id }, { window: 1200 });
  } catch (error) {
    return { ok: false, error: translateBoardError(error), raw: String(error?.message ?? error), board: before };
  }
  await sleep(400);

  const after = await pull(client);
  const left = (after.cells ?? []).find((item) => item.cellId === id)?.piece?.pieceCfgId ?? '';
  const walletAfter = await pullWallet(client).catch(() => null);
  return {
    ok: !left,
    kind: 'use',
    cellId: id,
    pieceCfgId: pieceId,
    name: cfg?.name ?? pieceId,
    left,
    staminaBefore: walletBefore?.stamina ?? null,
    staminaAfter: walletAfter?.stamina ?? null,
    rubyBefore: walletBefore?.ruby ?? null,
    rubyAfter: walletAfter?.ruby ?? null,
    note: left ? `「${cfg?.name ?? pieceId}」还在原地，可能没被使用` : `已使用「${cfg?.name ?? pieceId}」`,
    board: after,
  };
}

// 物品栏（仓库）→ 棋盘：TakeFromWarehouseRequest 只带 pieceUid，落点由服务端挑空格。
export async function takeFromWarehouse(client, { pieceUid } = {}) {
  const uid = Number(pieceUid);
  if (!uid) return { ok: false, error: '缺少物品编号' };
  const before = await pull(client);
  const list = Array.isArray(before?.warehouse?.pieces) ? before.warehouse.pieces : [];
  const entry = list.find((item) => Number((item?.piece ?? item)?.uid ?? item?.uid) === uid);
  if (!entry) return { ok: false, error: '物品栏里没有这件棋子（可能已被取走，已刷新）', board: before };
  const pieceId = (entry?.piece ?? entry)?.pieceCfgId ?? '';
  const cfg = pieceId ? tables().byId.get(pieceId) : null;
  if (!emptyUnlockedCell(before)) {
    return { ok: false, error: '棋盘上没有空格，先合掉或交单腾出一格', board: before };
  }

  const countBefore = countPiece(before, pieceId);
  try {
    await client.sendWatch('DualCombineTakeFromWarehouseRequest', { pieceUid: uid }, { window: 1500 });
  } catch (error) {
    return { ok: false, error: translateBoardError(error), raw: String(error?.message ?? error), board: before };
  }
  await sleep(350);

  const after = await pull(client);
  const stillStored = (after?.warehouse?.pieces ?? []).some((item) => Number((item?.piece ?? item)?.uid ?? item?.uid) === uid);
  const onBoard = (after.cells ?? []).some((cell) => Number(cell.piece?.uid) === uid) || countPiece(after, pieceId) > countBefore;
  const ok = !stillStored && onBoard;
  return {
    ok,
    kind: 'take',
    pieceUid: uid,
    pieceCfgId: pieceId,
    name: cfg?.name ?? pieceId,
    note: ok ? `${cfg?.name ?? pieceId} 已放入棋盘` : '没有放入成功（物品栏仍占用或棋盘没变化）',
    board: after,
  };
}

// 棋盘 → 物品栏：PutToWarehouseRequest 带 cellId。
export async function putToWarehouse(client, { cellId } = {}) {
  const id = Number(cellId);
  if (!id) return { ok: false, error: '缺少格子编号' };
  const before = await pull(client);
  const cell = (before.cells ?? []).find((item) => item.cellId === id);
  const pieceId = cell?.piece?.pieceCfgId ?? '';
  if (!pieceId) return { ok: false, error: '这一格是空的（棋盘可能刚刷新）', board: before };
  if (cell.state !== CELL_UNLOCKED) return { ok: false, error: '这一格还没解锁，动不了', board: before };
  const cap = Number(before?.warehouse?.warehouseCap ?? 0);
  const used = (before?.warehouse?.pieces ?? []).length;
  if (cap > 0 && used >= cap) return { ok: false, error: `物品栏已满（${used}/${cap}），先取出一件`, board: before };

  const cfg = tables().byId.get(pieceId);
  try {
    await client.sendWatch('DualCombinePutToWarehouseRequest', { cellId: id }, { window: 1500 });
  } catch (error) {
    return { ok: false, error: translateBoardError(error), raw: String(error?.message ?? error), board: before };
  }
  await sleep(350);

  const after = await pull(client);
  const gone = !((after.cells ?? []).find((item) => item.cellId === id)?.piece?.pieceCfgId);
  const stored = (after?.warehouse?.pieces ?? []).length > used;
  const ok = gone && stored;
  return {
    ok,
    kind: 'put',
    cellId: id,
    pieceCfgId: pieceId,
    name: cfg?.name ?? pieceId,
    note: ok ? `${cfg?.name ?? pieceId} 已放入物品栏` : '没有放入物品栏',
    board: after,
  };
}

const emptyUnlockedCell = (board) =>
  (board?.cells ?? []).some((cell) => cell.state === CELL_UNLOCKED && !cell.piece?.pieceCfgId);

// ---- 宝箱：棋盘左上角的「可下放物品」----------------------------------------
// 游戏里宝箱图标在左上角（DualCombineInfoResponse.chestCount），点一下会把里面的
// 物品直接下放到棋盘空格；不处理就一直占格子。取出后立刻存入物品栏，避免挤占合成空间。
export async function takeFromChest(client) {
  const before = await pull(client);
  const chest = Number(before?.chestCount ?? 0);
  if (!(chest > 0)) return { ok: false, code: 'empty', error: '没有待下放的宝箱', board: before };
  if (!emptyUnlockedCell(before)) {
    return { ok: false, code: 'board', error: '棋盘没有空格，先腾出一格再下放宝箱', board: before };
  }
  const beforeUids = new Set((before.cells ?? [])
    .map((cell) => Number(cell.piece?.uid ?? 0)).filter(Boolean));
  try {
    await client.sendWatch('DualCombineTakeFromChestRequest', {}, { window: 1500 });
  } catch (error) {
    return { ok: false, error: translateBoardError(error), raw: String(error?.message ?? error), board: before };
  }
  await sleep(400);
  const after = await pull(client);
  const added = (after.cells ?? []).filter((cell) => {
    const uid = Number(cell.piece?.uid ?? 0);
    return Boolean(cell.piece?.pieceCfgId) && uid > 0 && !beforeUids.has(uid);
  });
  return {
    ok: added.length > 0,
    code: added.length ? 'ok' : 'unknown',
    chestBefore: chest,
    chestCount: Number(after?.chestCount ?? 0),
    cells: added.map((cell) => ({
      cellId: cell.cellId,
      pieceCfgId: cell.piece.pieceCfgId,
      name: tables().byId.get(cell.piece.pieceCfgId)?.name ?? cell.piece.pieceCfgId,
    })),
    error: added.length ? undefined : '已请求下放，但棋盘上没有出现新棋子（可能被服务端拒绝）',
    board: after,
  };
}

// 取完所有宝箱并自动存入物品栏。物品栏满或棋盘没空格就停下，剩下的留到下一轮。
export async function drainChests(client, { max = 10 } = {}) {
  const items = [];
  const failed = [];
  let stored = 0;
  for (let i = 0; i < max; i += 1) {
    let board;
    try {
      board = await pull(client);
    } catch (error) {
      failed.push({ stage: 'pull', error: error.message });
      break;
    }
    const chest = Number(board?.chestCount ?? 0);
    if (chest <= 0) break;
    const cap = Number(board?.warehouse?.warehouseCap ?? 0);
    const used = (board?.warehouse?.pieces ?? []).length;
    if (cap > 0 && used >= cap) {
      failed.push({ stage: 'warehouse', error: `物品栏已满（${used}/${cap}），宝箱先不下放` });
      break;
    }
    if (!emptyUnlockedCell(board)) {
      failed.push({ stage: 'board', error: '棋盘没有空格，宝箱先不下放' });
      break;
    }
    const result = await takeFromChest(client);
    if (!result.ok) {
      failed.push({ stage: 'chest', error: result.error });
      break;
    }
    for (const cell of result.cells) {
      items.push(cell);
      const moved = await putToWarehouse(client, { cellId: cell.cellId });
      if (moved.ok) stored += 1;
      else failed.push({ cellId: cell.cellId, pieceCfgId: cell.pieceCfgId, error: moved.error });
    }
  }
  return { ok: items.length > 0 && failed.length === 0, items, stored, failed };
}

const countPiece = (board, pieceCfgId) =>
  (board?.cells ?? []).filter((cell) => cell.piece?.pieceCfgId === pieceCfgId).length;

// 由棋盘 + 体力/钻石拼出页面要的完整状态（GET 与手动操作共用）。
export async function stateOf(client, board) {
  const summary = summarize(board);
  try {
    const wallet = await pullWallet(client, { withHomeCoin: true });
    summary.wallet = wallet;
    summary.stamina = { amount: wallet.stamina, known: wallet.stamina != null };
  } catch (error) {
    summary.wallet = { stamina: null, ruby: null, homeCoin: null };
    summary.stamina = { amount: null, known: false, error: error.message };
  }
  return summary;
}

// ---- 体力 -------------------------------------------------------------------
// DUAL_COMBINE_STAMINA 是全局资源 id 8，走 AllResourceRequest 取当前值；
// DualCombineInfoResponse 里只有 buyStaminaTimes / lastFreeStaminaTime，没有当前体力。
export const STAMINA_RESOURCE_ID = 8;
export const RUBY_RESOURCE_ID = 4;
// 家园币：不是全局资源，而是背包物品（ItemCfg.id = '家园币'），走 AllItemRequest 读取。
// 家园订单奖励、金币棋子产物、家园商店/科技/打扫都花这一种。
export const HOME_COIN_ITEM_ID = '家园币';
// 自然恢复上限 200；但体力可以超过 200（每日免费/礼包），超过后不再自然恢复，领取本身不受影响。
export const STAMINA_CAP = 200;
// 二合商店的 ShopType（游戏内 `DUAL_COMBINE_SHOP = 15`）
export const DUAL_COMBINE_SHOP = 15;

function toNumber(value) {
  if (typeof value === 'number') return value;
  if (value && typeof value === 'object') {
    if (typeof value.toNumber === 'function') return value.toNumber();
    if (typeof value.low === 'number') return value.low + (Number(value.high) || 0) * 4294967296;
  }
  return 0;
}

export async function pullStamina(client) {
  const reply = await client.request('AllResourceRequest', {}, 'AllResourceResponse', 10000);
  const list = Array.isArray(reply?.list) ? reply.list : [];
  const hit = list.find((entry) => Number(entry?.res) === STAMINA_RESOURCE_ID);
  return { amount: hit ? toNumber(hit.amount) : 0, known: Boolean(hit) };
}

// 一次拿体力、钻石与家园币。体力/钻石在 AllResource；家园币是背包物品，默认不读
// （背包响应较大），只有页面展示时传 withHomeCoin 才额外请求一次。
export async function pullWallet(client, { withHomeCoin = false } = {}) {
  const reply = await client.request('AllResourceRequest', {}, 'AllResourceResponse', 10000);
  const list = Array.isArray(reply?.list) ? reply.list : [];
  const pick = (id) => {
    const hit = list.find((entry) => Number(entry?.res) === id);
    return hit ? toNumber(hit.amount) : null;
  };
  let homeCoin = null;
  if (withHomeCoin) {
    try {
      const bag = await client.request('AllItemRequest', {}, 'AllItemResponse', 10000);
      const items = Array.isArray(bag?.items) ? bag.items : [];
      const row = items.find((item) => item?.itemId === HOME_COIN_ITEM_ID);
      homeCoin = row ? toNumber(row.num) : 0;
    } catch {
      homeCoin = null;
    }
  }
  return { stamina: pick(STAMINA_RESOURCE_ID), ruby: pick(RUBY_RESOURCE_ID), homeCoin };
}

const normalizeAsset = (asset) => {
  const type = Number(asset?.type ?? 0);
  const id = String(asset?.id ?? '');
  // type=0 是棋子，补上「原名（类型）Lv?」需要的字段；type=1 是货币（RUBY 等），查不到配置。
  const info = type === 0 ? pieceInfo(id) : { name: '', group: '', type: '', level: 0 };
  return { type, id, num: toNumber(asset?.num), ...info };
};

// 二合商店：商品、价格、限购全部由服务端下发（客户端配置里只有货架映射）。
export async function fetchShop(client) {
  const info = await client.request('ShopInfoRequest', { type: DUAL_COMBINE_SHOP }, 'ShopInfoResponse', 12000);
  const products = (Array.isArray(info?.product) ? info.product : []).map((item) => ({
    id: Number(item?.id ?? 0),
    asset: normalizeAsset(item?.asset),
    price: normalizeAsset(item?.price),
    discount: Number(item?.discount ?? 0),
    buyTimes: Number(item?.buyTimes ?? 0),
    limitBuyTimes: Number(item?.limitBuyTimes ?? 0),
    sort: Number(item?.sort ?? 0),
  })).sort((a, b) => (a.sort - b.sort) || (a.id - b.id));
  return {
    type: DUAL_COMBINE_SHOP,
    products,
    refreshTimes: Number(info?.refreshTimes ?? 0),
    nextRefreshTime: toNumber(info?.nextRefreshTime),
  };
}

// 买商店商品：请求没有对应响应包，发完重拉商店核对 buyTimes 变化。
export async function buyShopProduct(client, { id, num = 1 }) {
  const count = Math.max(1, Math.min(99, Number(num) || 1));
  const before = await fetchShop(client);
  const target = before.products.find((item) => item.id === Number(id));
  if (!target) return { ok: false, error: '商店里没有这个商品（可能已刷新）' };
  const walletBefore = await pullWallet(client).catch(() => null);
  try {
    await client.sendWatch('BuyShopProductRequest', { type: DUAL_COMBINE_SHOP, id: Number(id), num: count }, { window: 800 });
    await sleep(400);
    const after = await fetchShop(client);
    const updated = after.products.find((item) => item.id === Number(id));
    const walletAfter = await pullWallet(client).catch(() => null);
    return {
      ok: true,
      id: Number(id),
      num: count,
      product: updated ?? null,
      before: target,
      walletBefore,
      walletAfter,
    };
  } catch (error) {
    return { ok: false, error: error.message, raw: String(error?.message ?? error) };
  }
}

export async function refreshShop(client) {
  try {
    await client.sendWatch('RefreshShopRequest', { type: DUAL_COMBINE_SHOP }, { window: 800 });
    await sleep(400);
    const shop = await fetchShop(client);
    return { ok: true, shop };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

// 花钻石买体力：isDailyFree=false，价格/次数由服务端（DualCombineStaminaBuyCfg / buyStaminaTimes）控制。
export async function claimPaidStamina(client) {
  const walletBefore = await pullWallet(client).catch(() => null);
  try {
    const reply = await client.request('DualCombineBuyStaminaRequest', { isDailyFree: false }, 'DualCombineBuyStaminaResponse', 12000);
    const walletAfter = await pullWallet(client).catch(() => null);
    return {
      ok: true,
      rubyBefore: walletBefore?.ruby ?? null,
      rubyAfter: walletAfter?.ruby ?? null,
      staminaBefore: walletBefore?.stamina ?? null,
      staminaAfter: walletAfter?.stamina ?? null,
      gained: walletBefore && walletAfter ? walletAfter.stamina - walletBefore.stamina : null,
      cost: walletBefore && walletAfter ? walletBefore.ruby - walletAfter.ruby : null,
      buyStaminaTimes: reply?.buyStaminaTimes ?? null,
    };
  } catch (error) {
    const raw = String(error?.message ?? error);
    const friendly = /ruby|diamond|not enough/i.test(raw) ? '钻石不足，无法购买体力'
      : /times|limit/i.test(raw) ? '今天的购买次数已用完'
        : raw;
    return { ok: false, error: friendly, raw, ruby: walletBefore?.ruby ?? null };
  }
}

// 每日免费体力：游戏内是「看广告 → 领取」，协议上就是 isDailyFree=true 这一次购买。
// isDailyFree=false 是花宝石买（100 宝石 = 100 体力，按 buyStaminaTimes 限次），本工具不自动花宝石。
export async function claimDailyStamina(client) {
  const before = await pullStamina(client).catch(() => null);
  try {
    const reply = await client.request('DualCombineBuyStaminaRequest', { isDailyFree: true }, 'DualCombineBuyStaminaResponse', 12000);
    const after = await pullStamina(client).catch(() => null);
    return {
      ok: true,
      before: before?.amount ?? null,
      after: after?.amount ?? null,
      gained: before && after ? after.amount - before.amount : null,
      buyStaminaTimes: reply?.buyStaminaTimes ?? null,
      lastFreeStaminaTime: toNumber(reply?.lastFreeStaminaTime),
    };
  } catch (error) {
    const raw = String(error?.message ?? error);
    // 服务端原文是英文 prompt，翻一下，页面与挂机日志都更好读。
    const friendly = /daily free stamina claimed/i.test(raw) ? '今天已经领过免费体力了，明天再来'
      : /stamina (is )?full/i.test(raw) ? '体力已满，服务端拒绝了本次领取'
        : raw;
    return { ok: false, error: friendly, raw, before: before?.amount ?? null };
  }
}

// ---- 指定产物一键合成 ------------------------------------------------------
// 目标清单覆盖配置里的**全部分组**，不再只看当前棋盘能不能合：
// 能合的带体力估算，合不了的也列出来并说明缺什么（例如布的副产物「纸」只有针5以上才掉）。
// 掉落表按 libId 挂在生成器上（钩7~11 共用 钩6 的表），所以查表必须走 genLib 映射。

// 棋盘上产这个分组的全部生成器（同组可以有多台：玻璃5 有限次 + 塑料5 无限次）
function generatorsOfGroup(group, generators) {
  const tb = tables();
  const out = [];
  for (const gen of generators) {
    const libId = tb.genLib.get(gen.pieceCfgId) || gen.pieceCfgId;
    const rows = tb.libBy.get(libId) ?? [];
    const row = rows.find((item) => {
      const piece = tb.byId.get(item.pieceId);
      return piece && piece.level === 1 && piece.pieceGroup === group;
    });
    if (!row) continue;
    const totalWeight = rows.reduce((sum, item) => sum + Number(item.weight || 0), 0) || 1;
    const genCfg = tb.produce.find((item) => item.produceid === gen.pieceCfgId);
    const uses = Number(genCfg?.count || 0);
    out.push({
      gen,
      uses,
      rebuild: uses > 0 ? tb.craftCostOf(gen.pieceCfgId) : 0,
      baseId: row.pieceId,
      share: Math.min(1, Number(row.weight || 0) / totalWeight) || 1,
      left: gen.unlimited ? Number.POSITIVE_INFINITY : Math.max(0, Number(gen.left ?? 0)),
    });
  }
  // 掉落率高的做基准（副产品 10% 的那台不适合当主力）
  return out.sort((a, b) => b.share - a.share || a.rebuild - b.rebuild);
}

// 棋盘上已有的生成器里，按「同组合计可用次数」算出产这个分组的最优方案。
// 关键点：剩余次数必须合计。只挑一台时，「玻璃5 剩 6 次」会把 7 级水（64 次）判成
// 「生成器次数不足」，而棋盘上其实还有另一台可用的。
function boardPlanOfGroup(group, generators) {
  const usable = generatorsOfGroup(group, generators);
  if (!usable.length) return null;
  const best = usable[0];
  const unlimited = usable.some((item) => item.left === Number.POSITIVE_INFINITY);
  const left = unlimited
    ? Number.POSITIVE_INFINITY
    : usable.reduce((sum, item) => sum + item.left, 0);
  const produces = Math.max(1, Math.ceil(1 / best.share));
  let cost1 = produces;
  if (!unlimited && best.uses > 0) {
    cost1 += Math.ceil(Math.max(0, produces - left) / best.uses) * best.rebuild;
  }
  return {
    baseId: best.baseId,
    share: best.share,
    cost1: Math.max(1, Math.ceil(cost1)),
    gen: best.gen,
    uses: best.uses,
    rebuild: best.rebuild,
    left,
    unlimited,
    source: 'board',
    generators: usable.map((item) => item.gen),
  };
}

// 从一条链的底料算到某个等级要多少体力（含随机损耗）
function chainCostAt(pieceId, plan) {
  const level = levelOf(pieceId);
  const baseLevel = levelOf(plan.baseId);
  if (!level || level < baseLevel) return 0;
  const pieces = 2 ** (level - baseLevel);
  const produces = Math.max(1, Math.ceil(pieces / plan.share));
  if (plan.source === 'prereq') {
    // 前置生成器：每次点击的体力 + 造生成器的成本（有限次按次数摊，无限次单列到 setup）
    return Math.ceil(produces * (plan.perClick || 1)) + (plan.setup || 0);
  }
  let cost = produces;
  if (plan.uses > 0) cost += Math.ceil(Math.max(0, produces - plan.left) / plan.uses) * plan.rebuild;
  return Math.ceil(cost);
}

// 棋盘上没有该分组的生成器：看这台生成器本身能不能先合出来（水 ← 玻璃5 ← 塑料5）
function prereqPlanOfGroup(group, generators, depth) {
  const tb = tables();
  if (depth >= 3) return null;
  const genId = generatorForGroup(group);
  if (!genId) return null;
  const genPiece = tb.byId.get(genId);
  if (!genPiece) return null;
  const upstream = planOfGroup(genPiece.pieceGroup, generators, depth + 1);
  if (!upstream) return null;
  const genCost = chainCostAt(genId, upstream);
  if (!(genCost > 0)) return null;
  const libId = tb.genLib.get(genId) || genId;
  const rows = tb.produceLib.filter((item) => item.libId === libId);
  const totalWeight = rows.reduce((sum, row) => sum + Number(row.weight || 0), 0) || 1;
  const row = rows.find((item) => {
    const piece = tb.byId.get(item.pieceId);
    return piece && piece.level === 1 && piece.pieceGroup === group;
  });
  if (!row) return null;
  const share = Math.min(1, Number(row.weight || 0) / totalWeight) || 1;
  const uses = Number(tb.produce.find((item) => item.produceid === genId)?.count || 0);
  return {
    baseId: row.pieceId,
    share,
    cost1: Math.max(1, Math.ceil(uses > 0 ? 1 + genCost / uses : 1)),
    gen: null,
    uses,
    rebuild: 0,
    left: 0,
    source: 'prereq',
    prerequisite: genId,
    setup: uses > 0 ? 0 : Math.ceil(genCost),
    perClick: uses > 0 ? 1 + genCost / uses : 1,
  };
}

function planOfGroup(group, generators, depth = 0) {
  return boardPlanOfGroup(group, generators) || prereqPlanOfGroup(group, generators, depth);
}

// 合不了时说清楚缺什么，避免只显示一个空下拉
function reasonForGroup(group) {
  const tb = tables();
  const genId = generatorForGroup(group);
  if (genId) {
    const genName = tb.byId.get(genId)?.name || genId;
    const upGroup = tb.byId.get(genId)?.pieceGroup || '';
    return `棋盘上没有「${genName}」，也合不出它（${upGroup} 组缺少生成器）`;
  }
  return `没有能产出「${group}」的生成器，只能从宝箱 / 商店 / 活动获取`;
}

// 单次合成的体力提示上限：只用于下拉里的提示，不再阻止「棋盘上已有」的目标。
// 深链目标（长裤 582、海藻鸡尾酒等）也要能一键补完，不能卡在 400。
const CRAFT_COST_LIMIT = 5000;

export function craftTargets(board) {
  const tb = tables();
  const { generators } = analyze(board);
  // 「已有」只用于下拉里的文字提示，不再参与能不能合。
  // 棋盘本来就允许并存多个同款，格子状态（已解锁 / 蛛网 / 锁）也不影响合成。
  const owned = new Set((board?.cells ?? []).map((cell) => cell.piece?.pieceCfgId).filter(Boolean));

  // 分组按配置里 1 级棋子的出现顺序排，保证下拉里的类别稳定
  const groups = [];
  for (const piece of tb.pieces) {
    if (piece.level !== 1) continue;
    if (!groups.includes(piece.pieceGroup)) groups.push(piece.pieceGroup);
  }

  const buckets = [];
  for (const group of groups) {
    const head = tb.pieces.find((piece) => piece.pieceGroup === group && piece.level === 1);
    if (!head) continue;
    const rows = [];
    const plan = planOfGroup(group, generators, 0);
    const reason = plan ? '' : reasonForGroup(group);
    let cur = head.pieceId;
    let guard = 0;
    while (cur && guard++ < 20) {
      const cfg = tb.byId.get(cur);
      if (!cfg) break;
      const item = {
        pieceCfgId: cur,
        name: cfg.name ?? cur,
        group: cfg.pieceGroup ?? group,
        type: cfg.type ?? '',
        level: cfg.level ?? guard,
        cost: null,
        share: null,
        baseLevel: 1,
        basePieceCfgId: plan?.baseId ?? '',
        // 副产品的判定：1 级掉落率 < 50%，只能副带掉落
        byproduct: plan ? plan.share < 0.5 : false,
        craftable: Boolean(plan),
        blocked: '',
        reason,
        owned: owned.has(cur),
        generatorCellId: plan?.gen?.cellId ?? null,
        generatorPieceCfgId: plan?.gen?.pieceCfgId ?? plan?.prerequisite ?? '',
        generatorLeft: plan?.gen ? plan.left : 0,
        unlimited: plan ? Boolean(plan.unlimited) : false,
        requiresGenerator: plan?.prerequisite ?? '',
        requiresGeneratorName: plan?.prerequisite
          ? (tb.byId.get(plan.prerequisite)?.name || plan.prerequisite) : '',
        setup: plan?.setup ?? 0,
      };
      if (plan) {
        item.cost = chainCostAt(cur, plan);
        item.share = plan.share;
        // 体力估算只作提示：超出单次上限时不隐藏、不假装「已有」，直接说清楚原因
        if (item.cost > CRAFT_COST_LIMIT) {
          item.blocked = `预计约 ${item.cost} 体力，超出单次上限（${CRAFT_COST_LIMIT}）`;
        }
      } else {
        item.blocked = reason;
      }
      rows.push(item);
      cur = cfg.nextId || '';
    }
    // 能合的类别排前面，合不了的（钩 / 针 / 宝箱…）沉到后面，但一样列出来
    buckets.push({ group, rows, anyCraftable: rows.some((row) => !row.blocked) });
  }
  buckets.sort((a, b) => (a.anyCraftable === b.anyCraftable ? 0 : a.anyCraftable ? -1 : 1));
  return buckets.flatMap((bucket) =>
    bucket.rows.sort((a, b) => a.level - b.level || (a.cost ?? 1e9) - (b.cost ?? 1e9)));
}

// 链上同级两两合并（只碰目标链，且不超过目标等级），返回本轮合并次数。
// failed：合并请求被服务端拒绝（不是断线）。用来区分「真的没得合」和
// 「服务端不让合」——例如造第二台同款生成器时，部分版本会拒绝同级合并。
async function mergeChainStep(client, chainSet, targetLevel) {
  const board = await pull(client);
  const groups = new Map();
  for (const cell of board?.cells ?? []) {
    const id = cell.piece?.pieceCfgId;
    if (!id || cell.state !== CELL_UNLOCKED || !chainSet.has(id)) continue;
    if (levelOf(id) >= targetLevel) continue;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(cell.cellId);
  }
  let count = 0;
  let failed = null;
  const ordered = [...groups.entries()].sort((a, b) => levelOf(a[0]) - levelOf(b[0]));
  for (const [pieceCfgId, list] of ordered) {
    for (let i = 0; i + 1 < list.length; i += 2) {
      try { await moveCell(client, list[i], list[i + 1]); count += 1; }
      catch (error) {
        // 断线/被顶号必须抛出去，否则会当成「没有可合并」继续点生成器白烧体力
        if (/not connected|closed|ECONN|socket/i.test(String(error?.message ?? error))) throw error;
        failed = { pieceCfgId, error: String(error?.message ?? error) };
      }
    }
  }
  return { count, failed };
}

// 棋盘被副产物挤满时腾格子：把已解锁、非生成器的同款棋子两两合掉（低等级优先）。
// 合并是「源格拖到目标格」，本身不占新格，合一次就多一个空格，所以满盘也能自救。
// 已可交订单占用的棋子不参与（analyze 会把它们标成 reserved），避免把要交的材料合掉。
export async function compactBoard(client, { need = 1, max = 16, exclude = null } = {}) {
  let merged = 0;
  for (let i = 0; i < max; i += 1) {
    let board;
    try {
      board = await pull(client);
    } catch (error) {
      if (/not connected|closed|ECONN|socket/i.test(String(error?.message ?? error))) throw error;
      break;
    }
    const free = (board?.cells ?? []).filter((cell) => !cell.piece?.pieceCfgId && cell.state === CELL_UNLOCKED).length;
    if (free >= need) break;
    // 多取几个候选，跳过目标链上的棋子（它们由 mergeChainStep 负责，优先级更高）
    const { merges } = analyze(board, { maxMerges: 12 });
    const step = merges.find((item) => !exclude
      || (!exclude.has(item.pieceCfgId) && !exclude.has(item.nextId)));
    if (!step) break;
    try {
      await moveCell(client, step.fromCellId, step.toCellId);
      merged += 1;
    } catch (error) {
      if (/not connected|closed|ECONN|socket/i.test(String(error?.message ?? error))) throw error;
      break;
    }
  }
  return merged;
}

function translateCraftError(error) {
  const raw = String(error?.message ?? error);
  if (/stamina/i.test(raw)) return '体力不足，已停止';
  if (/cell locked/i.test(raw)) return '有棋子位于未解锁格，无法合并';
  if (/space|full/i.test(raw)) return '棋盘已满，先腾出空格';
  return raw;
}

// 某个分组是「哪台生成器产出来的」——用来在缺前置生成器时先把它合出来。
// 例：水 ← 玻璃5（海水过滤器）；珍珠 ← 石头5；鱼 ← 钩4/钩5。
export function generatorForGroup(group) {
  const { produce, libBy, byId } = tables();
  for (const gen of produce) {
    const rows = libBy.get(gen.libId) ?? [];
    if (rows.some((row) => {
      const piece = byId.get(row.pieceId);
      return piece && piece.level === 1 && piece.pieceGroup === group;
    })) return gen.produceid;
  }
  return '';
}

// 棋盘上当前「还能用」的产这个分组的生成器。同组可以有多台（玻璃5 有限次 + 塑料5 无限次），
// 必须一起算：只盯一台时，「玻璃5 剩 6 次」会把 64 次的 7 级水直接判成「次数不足」。
function liveGenerators(group, board) {
  const tb = tables();
  const out = [];
  for (const gen of analyze(board).generators) {
    const libId = tb.genLib.get(gen.pieceCfgId) || gen.pieceCfgId;
    const rows = tb.libBy.get(libId) ?? [];
    const hit = rows.some((item) => {
      const piece = tb.byId.get(item.pieceId);
      return piece && piece.level === 1 && piece.pieceGroup === group;
    });
    if (!hit) continue;
    if (!gen.unlimited && Number(gen.left) <= 0) continue;
    out.push({ ...gen, libId });
  }
  // 剩余次数少的先用掉，让它尽快消失腾格子；无限次留到最后
  return out.sort((a, b) => (a.unlimited ? 1e9 : a.left) - (b.unlimited ? 1e9 : b.left));
}

function freeCells(board) {
  return (board?.cells ?? []).filter((cell) => !cell.piece?.pieceCfgId && cell.state === CELL_UNLOCKED).length;
}

export async function craftToTarget(client, { target, budget = Number.POSITIVE_INFINITY, depth = 0, want = 1 } = {}) {
  const cfg = tables().byId.get(target);
  if (!cfg) return { ok: false, error: `未知产物：${target}` };
  const chain = chainOf(target);
  const chainSet = new Set(chain);
  const targetLevel = cfg.level;
  const group = cfg.pieceGroup;
  const isGenTarget = tables().genLib.has(target);
  const label = cfg.name || target;
  // want 是「这次要新增几个」，不是「棋盘上应该有几个」：
  // 棋盘允许同时存在多台生成器和多个同款产物，点一次合成就是在现有基础上再多一个。
  const wantN = Math.max(1, Math.trunc(Number(want) || 1));
  // 计数不分格子状态：网/锁格里的同款既不算「已完成」，也不阻止合成。
  const countTarget = (board) => (board?.cells ?? [])
    .filter((cell) => cell.piece?.pieceCfgId === target).length;
  // 生成器同理：锁在网/锁格上的生成器仍然可以点产出（服务端只校验 cellId）。
  const countGens = (board) => (board?.cells ?? [])
    .filter((cell) => cell.piece?.pieceCfgId === target && isGenerator(cell.piece)).length;
  const countOf = isGenTarget ? countGens : countTarget;

  let first = await pull(client);
  const baseCount = countOf(first);
  const needCount = baseCount + wantN;
  const satisfied = (board) => countOf(board) >= needCount;
  let plan = craftTargets(first).find((item) => item.pieceCfgId === target);

  if (!plan) return { ok: false, code: 'unknown', error: `未知产物：${label}` };
  // 配置里根本没有生成器产这个分组（钩 / 针 / 塑料 / 宝箱…），说清楚来源而不是笼统报错
  if (!plan.craftable) {
    return { ok: false, code: 'no-generator', error: `合不出「${label}」：${plan.reason}` };
  }
  if (plan.blocked) {
    return { ok: false, code: 'limit', error: `合不出「${label}」：${plan.blocked}` };
  }

  // 前置产物不足：这条链依赖的生成器还没在棋盘上（要水却没有海水过滤器），
  // 先把那台生成器合出来，再回头做目标。深链（水←玻璃5←塑料5）要允许继续往下递归。
  if (!plan.generatorCellId && plan.requiresGenerator && depth < 4) {
    const genId = plan.requiresGenerator;
    if (genId && genId !== target) {
      const pre = await craftToTarget(client, { target: genId, budget, depth: depth + 1 });
      if (pre.ok) {
        first = await pull(client);
        plan = craftTargets(first).find((item) => item.pieceCfgId === target);
      } else {
        const genName = tables().byId.get(genId)?.name || genId;
        return { ok: false, code: 'prerequisite', used: pre.used ?? 0, merged: pre.merged ?? 0,
          error: `前置产物「${genName}」没合出来：${pre.error}` };
      }
    }
  }

  if (!plan || !plan.generatorCellId) {
    return { ok: false, code: 'no-generator',
      error: `当前棋盘没有能产出「${label}」的生成器（需要从 ${chain[0]} 起步的那条链）` };
  }

  // 棋盘上已有的低阶同链棋子先抵掉一部分，避免把「已有 6 个水1」当成从零开始而误报体力不足。
  // 目标等级及以上的不算材料：已有的水7不会参与合成另一个水7，数进来会低估体力。
  const baseLevel = plan.baseLevel ?? levelOf(chain[0]);
  let present = 0;
  for (const cell of first.cells ?? []) {
    const id = cell.piece?.pieceCfgId;
    // 非解锁格不能合并，不能算材料（数量统计里仍然算「已有」，但那是另一回事）
    if (!id || !chainSet.has(id) || isGenerator(cell.piece) || cell.state !== CELL_UNLOCKED) continue;
    const level = levelOf(id);
    if (level >= targetLevel) continue;
    present += 2 ** (level - baseLevel);
  }
  const totalPieces = 2 ** (targetLevel - baseLevel) * wantN;
  const remainingPieces = Math.max(0, totalPieces - present);
  const share = plan.share || 1;
  const needPieces = Math.max(0, Math.ceil(remainingPieces / share));
  const wallet = await pullWallet(client).catch(() => null);
  const stamina = wallet?.stamina ?? null;
  if (needPieces > 0 && stamina != null && stamina < needPieces) {
    return { ok: false, code: 'stamina', need: needPieces, stamina, present,
      error: `体力不足：合成「${label}」还需要约 ${needPieces} 点体力，当前只有 ${stamina} 点，还差 ${needPieces - stamina} 点` };
  }
  // 注意：不再因为有「生成器次数不足」就提前返回。次数不够时在主循环里现场补造一台
  // （海水过滤器 12 次、7 级水要 64 次 → 大约需要 5 台），补造本身也算在体力估算里。
  // limit 是「点击生成器的总次数」额度，必须用含补造成本的 plan.cost 校准：
  // 只按 needPieces（还差几个 1 级棋子）会把「补造生成器要点的上游次数」漏掉，
  // 结果点到一半就被预算截断，表现成「明明还能合却失败」。
  const planCost = Number.isFinite(plan.cost) && plan.cost > 0 ? plan.cost : needPieces;
  const limit = Math.max(1, Math.min(budget, Math.max(needPieces, planCost)));
  let used = 0;
  let merged = 0;
  let builtGens = 0;
  const got = [];
  let board = first;

  // 棋盘满时自救：目标链上的棋子交给 mergeChainStep，这里只合「别的组」的副产物，
  // 避免为了腾格子把订单要交的目标棋子合掉。
  const protect = new Set(chain.filter((id) => levelOf(id) <= targetLevel));
  const generatorPieceId = plan.generatorPieceCfgId || generatorForGroup(group);
  const generatorName = tables().byId.get(generatorPieceId)?.name || generatorPieceId;

  // 每轮最多点 6 次生成器；深链（长裤约 582 体力）不能卡在固定的 40 轮。
  const maxRounds = Math.max(60, Math.ceil(limit / 3) + 20);
  for (let round = 0; round < maxRounds; round += 1) {
    if (satisfied(board)) break;

    let step = { count: 0, failed: null };
    try {
      step = await mergeChainStep(client, chainSet, targetLevel);
    } catch (error) {
      return { ok: false, code: 'disconnected', used, merged,
        error: '游戏连接已断开（可能账号在别处登录），请点「连接」后重试' };
    }
    merged += step.count;
    // 一对同级棋子都合不动：说明这批材料确实推进不了，直接如实报错。
    // 只要还有别的对合并成功（count>0），就继续推进，别被一次偶发失败打断。
    if (step.failed && step.count === 0 && depth > 0) {
      return { ok: false, code: 'merge-failed', used, merged,
        error: `「${label}」合成受阻：${step.failed.error}` };
    }
    if (step.count > 0) { board = await pull(client); continue; }

    if (used >= limit) break;

    // 生成器次数用完：现场补一台。同款允许并存，旧的那台不必先耗尽。
    const gens = liveGenerators(group, board);
    if (!gens.length) {
      if (!generatorPieceId || builtGens >= 8 || depth >= 4) {
        return { ok: false, code: 'generator', used, merged,
          error: `「${label}」的生成器已用完，且无法再补一台${generatorPieceId ? `（${generatorName}补不出来）` : '（没有对应的生成器配方）'}` };
      }
      builtGens += 1;
      // 补造的预算不按外层剩余次数截断：外层 limit 数的是「产出水/珍珠的点击」，
      // 造一台生成器要点的上游次数是另一笔账（含在 plan.cost 里），截断会让它半途而废。
      // 真正的兜底是内层自己的体力检查与 builtGens/depth 上限。
      // 补造一台新的同款生成器（允许并存），预算由内层自己的体力检查兜底。
      const built = await craftToTarget(client, {
        target: generatorPieceId, budget: Number.POSITIVE_INFINITY, depth: depth + 1, want: 1,
      });
      if (!built.ok) {
        return { ok: false, code: 'generator', used, merged,
          error: `补造「${generatorName}」失败：${built.error}` };
      }
      board = await pull(client);
      continue;
    }

    // 空格不够：先把别的组的副产物合掉腾地方。副产物把棋盘挤满是最常见的卡死原因。
    const free = freeCells(board);
    if (free < 2) {
      let packed = 0;
      try {
        packed = await compactBoard(client, { need: 2, max: 20, exclude: protect });
      } catch (error) {
        return { ok: false, code: 'disconnected', used, merged,
          error: '游戏连接已断开（可能账号在别处登录），请点「连接」后重试' };
      }
      if (packed > 0) { merged += packed; board = await pull(client); continue; }
      return { ok: false, code: 'board', used, merged,
        error: `棋盘空格不足（剩 ${free} 格），已合并副产物仍无空位，请先交单或清理低阶棋子` };
    }

    const gen = gens[0];
    const genLeft = gen.unlimited ? Number.POSITIVE_INFINITY : Math.max(0, Number(gen.left));
    // 一次批量不超过该生成器剩余次数，避免点到最后一次时服务端报错
    const batch = Math.min(free - 1, limit - used, genLeft, 6);
    let okCount = 0;
    let stop = false;
    for (let i = 0; i < batch; i += 1) {
      try {
        const reply = await client.request('DualCombineProduceRequest', { cellId: gen.cellId }, 'DualCombineProduceResponse', 10000);
        used += 1;
        okCount += 1;
        const piece = reply?.newPiece?.piece?.pieceCfgId;
        if (piece) {
          got.push(piece);
          recordProduce(libOfGenerator(gen.pieceCfgId), piece);
        }
      } catch (error) {
        const raw = String(error?.message ?? error);
        const disconnected = /not connected|closed|ECONN|socket/i.test(raw);
        if (disconnected) {
          return { ok: false, code: 'disconnected', used, merged,
            error: '游戏连接已断开（可能账号在别处登录），请点「连接」后重试' };
        }
        // 生成器刚好用尽（本地计数与服务端不同步）：不算失败，下一轮换一台
        if (/produceLeft|no such|not exist|empty|invalid|generator|cannot/i.test(raw)) { stop = true; break; }
        if (okCount === 0) {
          return { ok: false, code: 'produce', used, merged,
            error: translateCraftError(error), raw };
        }
        break;
      }
      await sleep(150);
    }
    if (stop && okCount === 0) {
      // 这台确实点不动了，下一轮 liveGenerators 会把它过滤掉或换一台
      await sleep(200);
    }
    board = await pull(client);
  }

  const done = satisfied(board);
  const after = await pullWallet(client).catch(() => null);
  return {
    ok: done,
    code: done ? 'done' : 'incomplete',
    target,
    name: label,
    used,
    merged,
    builtGenerators: builtGens,
    stamina: after?.stamina ?? null,
    got: got.slice(0, 40),
    count: countOf(board),
    error: done ? undefined : `体力或生成器受限，本次没合出「${label}」（消耗 ${used} 点体力，合并 ${merged} 步）`,
  };
}

// 页面：单独放在 HTML 文件里，改样式不用动 JS 字符串转义。
// 按 mtime 缓存，改完文件刷新页面即可生效，不必重启实例。
let pageCache = null;
export function homelandPage() {
  const file = path.resolve(import.meta.dirname, 'homeland-page.html');
  const mtimeMs = fs.statSync(file).mtimeMs;
  if (pageCache && pageCache.mtimeMs === mtimeMs) return pageCache.text;
  pageCache = { mtimeMs, text: fs.readFileSync(file, 'utf8') };
  return pageCache.text;
}

// ---- 订单一键补齐 -----------------------------------------------------------
// 把一条订单还缺的产物逐个合出来；棋盘上已有的不重复合。
// 只合成、不交单：交单会吃掉材料，是否交仍由人在页面上决定。
function unlockedCount(board, pieceCfgId) {
  return (board?.cells ?? []).filter((cell) => cell.state === CELL_UNLOCKED
    && !isGenerator(cell.piece) && cell.piece?.pieceCfgId === pieceCfgId).length;
}

export async function craftOrder(client, { slot, budget = Number.POSITIVE_INFINITY, depth = 0 } = {}) {
  const first = await pull(client);
  const order = (first.orders ?? []).find((item) => Number(item.slot) === Number(slot));
  if (!order) return { ok: false, error: '订单不存在或已刷新' };
  const results = [];
  let used = 0;
  const totalBudget = Number.isFinite(Number(budget)) ? Math.max(1, Number(budget)) : Number.POSITIVE_INFINITY;

  for (const req of order.reqs ?? []) {
    const pieceCfgId = req.pieceCfgId;
    const need = Number(req.count || 0);
    const name = tables().byId.get(pieceCfgId)?.name || pieceCfgId;
    // 每次都重新读棋盘：上一件合出来的棋子会改变格子占用与现有数量
    const board = await pull(client);
    const have = unlockedCount(board, pieceCfgId);
    if (have >= need) {
      results.push({ pieceCfgId, name, need, have, skipped: true });
      continue;
    }
    // 一条订单的所有需求共用总预算；默认不限，由 craftToTarget 的体力检查兜底。
    const result = await craftToTarget(client, {
      target: pieceCfgId, budget: totalBudget, depth, want: need - have,
    });
    used += Number(result.used || 0);
    results.push({
      pieceCfgId, name, need, have,
      used: result.used ?? 0, merged: result.merged ?? 0,
      ok: Boolean(result.ok),
      error: result.error || '',
    });
    if (!result.ok) {
      return { ok: false, used, results, error: `「${name}」没补出来：${result.error}` };
    }
  }
  return { ok: true, used, results };
}

// 从当前订单中挑选一笔值得自动完成的订单。
// 已齐材料的订单优先（不再耗体力），其余按「预估家园币 / 总需求体力」降序。
// 无法合成或按当前估算体力明显不足的订单直接跳过，避免自动挂机烧掉体力后卡在高成本订单上。
export function selectBestOrder(board, { stamina = null } = {}) {
  const targets = new Map(craftTargets(board).map((item) => [item.pieceCfgId, item]));
  const knownStamina = stamina != null && Number.isFinite(Number(stamina)) ? Number(stamina) : null;
  const candidates = analyze(board).orders.map((order) => {
    const missing = order.need.filter((item) => item.have < item.count);
    const craftable = missing.every((item) => {
      const target = targets.get(item.pieceCfgId);
      return Boolean(target?.craftable && !target.blocked);
    });
    return { ...order, craftable };
  }).filter((order) => {
    // 收益估算为 0 的订单不值得为它烧体力（配置缺价 / 只有材料返还）。
    if (!(order.reward > 0)) return false;
    if (order.ready) return true;
    return order.craftable && order.ratio != null
      && (knownStamina == null || order.remainStamina <= knownStamina);
  });

  candidates.sort((a, b) => {
    if (a.ready !== b.ready) return a.ready ? -1 : 1;
    if (a.ready) return b.reward - a.reward || Number(a.slot) - Number(b.slot);
    return (b.ratio ?? 0) - (a.ratio ?? 0) || b.reward - a.reward
      || a.remainStamina - b.remainStamina || Number(a.slot) - Number(b.slot);
  });
  return candidates[0] ?? null;
}

// 一键完成最高收益订单：选择 → 补缺料（只在需要时耗体力）→ 提交原订单。
// 每次调用最多提交一笔；持续执行由主挂机循环的 homelandAuto 开关调度。
export async function runBestOrder(client, { budget = Number.POSITIVE_INFINITY } = {}) {
  const board = await pull(client);
  const wallet = await pullWallet(client).catch(() => null);
  const selection = selectBestOrder(board, { stamina: wallet?.stamina ?? null });
  if (!selection) {
    return { ok: false, skipped: true, code: 'no-order', used: 0,
      error: '没有当前可合成且预计体力足够的订单', done: [], failed: [], pending: [] };
  }

  let craft = { ok: true, used: 0, results: [] };
  if (!selection.ready) {
    craft = await craftOrder(client, { slot: selection.slot, budget });
    if (!craft.ok) {
      return { ...craft, selection, done: [], pending: [],
        failed: [{ slot: selection.slot, code: craft.code || 'craft', error: craft.error }] };
    }
  }

  // 合成可能耗时较长。提交时重新核对 orderId，槽位若已补成新单就不允许误交。
  const submission = await runOrders(client, {
    slots: [selection.slot], expectedOrderIds: { [selection.slot]: selection.orderId },
  });
  return {
    ok: submission.failed.length === 0,
    skipped: false,
    selection,
    used: Number(craft.used || 0),
    craft,
    ...submission,
    error: submission.failed[0]?.error,
  };
}
