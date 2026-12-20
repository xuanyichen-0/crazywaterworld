// 家园成长：概况、升级条件、家园科技、家居套装、楼层开放与打扫任务。
// 数据源是 HomelandResponse（level/floor/techLevel/task/hero/orna/feat）与客户端配置表：
//   HomelandLevelCfg 升级条件（cost=累计消费家园币、playerLevel、levelProgress=闯关关数）
//   HomelandTechCfg 顺序解锁的科技（homelandLevel、unlockCost、attr）
//   HomelandHouseSuitCfg + HomelandFurnitureCfg 套装分档与家具种类
//   HomelandFloorCfg + HomelandCleanTaskCfg 楼层开放等级与打扫任务
//   HomelandShopCfg + HomelandShopResponse.product（DispShopProduct）可购买的缺件
// 写操作都通过「无配套 Response」的请求发送，用 sendWatch 守 PromptResponse。
import { toNumber } from './client.mjs';
import { pullWallet } from './homeland.mjs';

const num = value => {
  const n = Number(toNumber(value));
  return Number.isFinite(n) ? n : 0;
};
const rows = (config, table) => (Array.isArray(config?.tables?.[table]?.data) ? config.tables[table].data : []);
const str = value => String(value ?? '');
const byId = list => new Map(list.map(row => [num(row.id ?? row.level), row]));

// 纯函数：把协议数据 + 配置表整理成页面需要的结构，不发任何请求。
export function homelandGrowth(config, body, player = {}, wallet = {}, shop = []) {
  const level = num(body?.level);
  const techLevel = num(body?.techLevel);
  const feat = num(body?.feat);
  const orna = Array.isArray(body?.orna) ? body.orna : [];
  const hero = Array.isArray(body?.hero) ? body.hero : [];
  const doneTasks = new Set((Array.isArray(body?.task) ? body.task : []).map(num));

  const levelRows = rows(config, 'HomelandLevelCfg');
  const techRows = rows(config, 'HomelandTechCfg');
  const furniture = rows(config, 'HomelandFurnitureCfg');
  const furnitureById = byId(furniture);
  const furnitureBySuit = new Map();
  for (const item of furniture) {
    const key = num(item.suitId);
    if (!furnitureBySuit.has(key)) furnitureBySuit.set(key, []);
    furnitureBySuit.get(key).push(item);
  }
  const suitRows = rows(config, 'HomelandHouseSuitCfg');
  const cleanTasks = byId(rows(config, 'HomelandCleanTaskCfg'));
  const shopCfg = rows(config, 'HomelandShopCfg');
  const products = new Map((Array.isArray(shop) ? shop : []).map(p => [num(p?.id), p]));
  const coin = wallet?.homeCoin == null ? null : num(wallet.homeCoin);

  // 概况：家园币是背包物品，体力是全局资源，读不到时保持 null 而不是显示 0。
  const overview = {
    level,
    levelName: levelRows.find(row => num(row.level) === level)?.name ?? '',
    openedFloors: num(body?.floor),
    techLevel,
    feat,
    coin,
    stamina: wallet?.stamina == null ? null : num(wallet.stamina),
    furniturePlaced: orna.length,
    furnitureKinds: furniture.length,
    heroCount: hero.length,
  };

  // 升级条件：累计消费家园币、角色等级、已通过关卡（当前关卡 - 1）。
  const nextLevel = [...levelRows].filter(r => num(r.level) > level).sort((a, b) => num(a.level) - num(b.level))[0] ?? null;
  const requirements = nextLevel ? [
    { key: 'feat', label: '累计消费家园币', current: feat, required: num(nextLevel.cost), ok: feat >= num(nextLevel.cost) },
    { key: 'playerLevel', label: '角色等级', current: num(player?.level), required: num(nextLevel.playerLevel),
      ok: num(player?.level) >= num(nextLevel.playerLevel) },
    ...(num(nextLevel.levelProgress) > 0 ? [{ key: 'stage', label: '已通过关卡', current: Math.max(0, num(player?.mainlineStage) - 1),
      required: num(nextLevel.levelProgress), ok: num(player?.mainlineStage) - 1 >= num(nextLevel.levelProgress) }] : []),
  ] : [];
  const growth = nextLevel ? {
    nextLevel: num(nextLevel.level), name: str(nextLevel.name), requirements,
    met: requirements.filter(r => r.ok).length, total: requirements.length,
    canUpgrade: requirements.every(r => r.ok),
    note: [nextLevel.desc1, nextLevel.desc2, nextLevel.desc3].filter(Boolean).join('；'),
  } : { nextLevel: null, name: '', requirements: [], met: 0, total: 0, canUpgrade: false, note: '' };

  // 科技：按 level 顺序解锁，下一项即 techLevel+1。
  const nextTech = [...techRows].filter(r => num(r.level) > techLevel)
    .sort((a, b) => num(a.level) - num(b.level))[0] ?? null;
  const techCost = num(nextTech?.unlockCost?.[1]);
  const tech = nextTech ? {
    level: techLevel, nextLevel: num(nextTech.level), name: str(nextTech.name),
    homelandLevel: num(nextTech.homelandLevel), cost: techCost,
    attr: str(nextTech.attr?.[0]) + ' +' + num(nextTech.attr?.[1]),
    description: str(nextTech.desc).replace('{0}', str(nextTech.attr?.[0])).replace('{1}', '+' + num(nextTech.attr?.[1])),
    canUpgrade: level >= num(nextTech.homelandLevel) && (coin ?? 0) >= techCost,
    reason: level < num(nextTech.homelandLevel) ? `需要家园 ${num(nextTech.homelandLevel)} 级`
      : (coin ?? 0) < techCost ? '家园币不足或低于保留量' : '',
  } : { level: techLevel, nextLevel: null, name: '', cost: 0, canUpgrade: false };

  // 已摆放家具的 ornaId 就是 HomelandFurnitureCfg.id，据此统计每套收集种类。
  const placed = new Map();
  for (const piece of orna) {
    const item = furnitureById.get(num(piece?.ornaId));
    if (!item) continue;
    const key = num(item.suitId);
    if (!placed.has(key)) placed.set(key, new Set());
    placed.get(key).add(num(item.id));
  }
  const suits = suitRows.map(cfg => {
    const suitId = num(cfg.id);
    const all = furnitureBySuit.get(suitId) ?? [];
    const owned = placed.get(suitId) ?? new Set();
    const stageNum = (Array.isArray(cfg.stageNum) ? cfg.stageNum : []).map(num);
    const activeStage = stageNum.filter(n => owned.size >= n).length;
    const nextStage = stageNum.find(n => owned.size < n) ?? null;
    const missing = all.filter(item => !owned.has(num(item.id))).map(item => {
      const cfgRow = shopCfg.find(row => row.furnitureId === item.furnitureId);
      const product = cfgRow ? products.get(num(cfgRow.id)) : null;
      const price = num(cfgRow?.price?.[1]);
      const bought = num(product?.buyTimes);
      const limit = num(product?.limitBuyTimes) || num(cfgRow?.limitCount);
      return {
        ornaId: num(item.id), name: str(item.name), shopId: cfgRow ? num(cfgRow.id) : null,
        price, bought, limit, unlockLevel: num(cfgRow?.unlockLevel),
        available: Boolean(cfgRow) && level >= num(cfgRow?.unlockLevel)
          && (!limit || bought < limit) && (coin ?? 0) >= price,
      };
    });
    const affordable = missing.filter(item => item.available).sort((a, b) => a.price - b.price)[0] ?? null;
    const attr = stageNum.map((need, index) => ({
      need, active: owned.size >= need,
      text: str(cfg.stageAttr?.[index]?.[0]) + ' +' + num(cfg.stageAttr?.[index]?.[1]),
    }));
    return {
      id: suitId, name: str(cfg.name), activeStage, totalStage: stageNum.length,
      owned: owned.size, kinds: all.length, nextStage,
      needForNext: nextStage == null ? 0 : Math.max(0, nextStage - owned.size),
      attr, missing: missing.length, buy: affordable,
    };
  });

  // 楼层：开放等级、打扫任务完成度、按套装统计已装扮件数。
  const floors = rows(config, 'HomelandFloorCfg').map(cfg => {
    const floor = num(cfg.floor);
    const taskIds = (Array.isArray(cfg.taskIds) ? cfg.taskIds : []).map(num);
    const tasks = taskIds.map(id => {
      const row = cleanTasks.get(id);
      return {
        id, done: doneTasks.has(id), cost: num(row?.cost?.[1]),
        rewards: (Array.isArray(row?.rewards) ? row.rewards : []).map(r => `${str(r?.[0])} ×${num(r?.[1])}`),
      };
    });
    const decorated = new Map();
    for (const piece of orna.filter(p => num(p?.floor) === floor)) {
      const item = furnitureById.get(num(piece?.ornaId));
      if (!item) continue;
      const suit = suitRows.find(s => num(s.id) === num(item.suitId));
      const name = suit ? str(suit.name) : `套装 ${num(item.suitId)}`;
      decorated.set(name, (decorated.get(name) ?? 0) + 1);
    }
    return {
      floor, unlockLevel: num(cfg.unlockLevel), unlocked: level >= num(cfg.unlockLevel),
      heroNum: num(cfg.showHeroNum), tasks,
      doneCount: tasks.filter(t => t.done).length, taskCount: tasks.length,
      decorated: [...decorated.entries()].map(([name, count]) => ({ name, count })),
      pieceCount: orna.filter(p => num(p?.floor) === floor).length,
      nextTask: tasks.find(t => !t.done) ?? null,
    };
  });

  return { overview, growth, tech, suits, floors };
}

// 读取：家园概况 + 家具商店 + 钱包（家园币、体力）。商店/钱包失败不阻断主数据。
export async function readHomelandGrowth(client, config, player) {
  const body = await client.request('HomelandRequest', {}, 'HomelandResponse', 15000);
  let shop = [], wallet = {};
  try {
    const reply = await client.request('HomelandShopRequest', {}, 'HomelandShopResponse', 10000);
    shop = Array.isArray(reply?.product) ? reply.product : [];
  } catch { /* 商品列表读不到时只展示已有家具统计 */ }
  try { wallet = await pullWallet(client, { withHomeCoin: true }); }
  catch { /* 钱包读不到时显示未知，不误报为 0 */ }
  return homelandGrowth(config, body, player, wallet, shop);
}

// 写操作：全部要求调用方显式确认，且只发服务端已有定义的请求。
export async function runHomelandAction(client, config, payload = {}) {
  const action = str(payload.action);
  const value = num(payload.id);
  const count = Math.max(1, Math.min(99, num(payload.num) || 1));
  const floor = num(payload.floor);
  let request, body, label;
  if (action === 'levelUp') { request = 'HomelandLevelUpRequest'; body = {}; label = '升级家园'; }
  else if (action === 'techUp') { request = 'HomelandTechUpRequest'; body = {}; label = '升级家园科技'; }
  else if (action === 'buy') {
    if (!rows(config, 'HomelandShopCfg').some(row => num(row.id) === value)) throw new Error('找不到这件家具的商品编号');
    request = 'HomelandShopBuyRequest'; body = { id: value, num: count }; label = `购买家具 ×${count}`;
  } else if (action === 'clean') {
    if (!byId(rows(config, 'HomelandCleanTaskCfg')).has(value)) throw new Error('找不到这个打扫任务');
    request = 'HomelandFinishTaskRequest'; body = { taskId: value }; label = `打扫任务 ${value}`;
  } else if (action === 'unlockFloor') {
    if (!rows(config, 'HomelandFloorCfg').some(row => num(row.floor) === floor)) throw new Error('找不到这个楼层');
    request = 'HomelandUnlockRequest'; body = { floor }; label = `解锁第 ${floor} 层`;
  } else throw new Error('未知的家园操作');
  await client.sendWatch(request, body, { window: 400 });
  return { ok: true, action, label, request, id: value || null };
}
