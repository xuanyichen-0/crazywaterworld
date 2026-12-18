// 补给计算（游戏内读取 + 摆法/穿戴方案）
//
// 数据链路（均由 CDN 配置表提供，随游戏版本更新）：
//   DispSupply.shapeId -> HeroSupplyShapeCfg.name -> 工具箱形状 key
//   DispSupply.supId   -> HeroSupplyCfg.filter  -> 工具箱星级标签（超凡N星 / 传说N星）
//   DispSupply.attr[].attr (数字) -> SelectSupplyPackCfg.randAttr -> 工具箱词条名
//
// 拼图复用 tools-calc.mjs 的 supplyPuzzle（纯本地求解）。本模块只负责把游戏内
// 真实补给转成求解器输入，并把求解结果翻译成「哪件补给穿到哪个槽位」的穿戴方案。
// 所有操作只产出方案，不发送任何会消耗/改变游戏状态的请求。
import { supplyData, supplyTraits, supplyPuzzle } from './tools-calc.mjs';

// 游戏品质名 -> 工具箱星级前缀。工具箱只覆盖红色（超凡）与橙色（传说）品质。
const QUALITY_PREFIX = { RED: '超凡', ORANGE: '传说', PURPLE: '史诗', BLUE: '稀有' };

// SelectSupplyPackCfg 的 randAttr[0] 是游戏内显示名，name 里含工具箱词条简称。
// 这里把游戏显示名归一到工具箱词条；未列出的按包含关系在运行时兜底匹配。
const ATTR_ALIAS = {
  'PVP增伤': '竞技增伤', 'PVP减伤': '竞技减伤', '威仪': '威慑',
  '高伤减少': '高伤防御', '低伤增加': '低伤增强', '法强破除': '技强破除',
};

let configCache = null;
let configStamp = null;

/** 用当前配置表构建一次映射，配置版本变化后自动重建。 */
function mappings(config) {
  const stamp = config?.tables ? Object.keys(config.tables).length + ':' + (config.tables?.HeroSupplyCfg?.data?.length || 0) : 'none';
  if (configCache && configStamp === stamp) return configCache;
  const tables = config?.tables || {};
  const rows = (name) => (Array.isArray(tables[name]?.data) ? tables[name].data : []);

  // shapeId -> 形状名
  const shapeById = new Map(rows('HeroSupplyShapeCfg').map(r => [Number(r.shapeId), r.name]));
  // supId -> { star, starLabel, qualityIndex }
  const supplyById = new Map();
  for (const r of rows('HeroSupplyCfg')) {
    const prefix = QUALITY_PREFIX[r.quality] || r.quality || '';
    supplyById.set(r.id, {
      star: Number(r.star) || 0,
      starLabel: prefix ? prefix + (Number(r.star) || 0) + '星' : (r.filter || ''),
      qualityIndex: Number(r.qualityIndex) || 0,
    });
  }
  // attr 数字 -> 工具箱词条。
  // 关键：DispSupply.attr.attr 的 id 是 AdditionAttrOverviewCfg 的 1-based 行号
  // （实测 id 5=攻击百分比、42=威仪、43=压制），直接取该表 name 列即工具箱词条。
  // 旧实现误用 SelectSupplyPackCfg.randAttr[1]（那是属性值系数，多个词条共用同一
  // 数字，如 335 对应 6 个词条），导致词条几乎全部读不到、被兜底成「压制」。
  const attrById = new Map();
  const traits = new Set(supplyTraits());
  const attrRows = rows('AdditionAttrOverviewCfg');
  attrRows.forEach((r, i) => {
    const id = i + 1;
    const raw = String(r.name || r.id || '');
    const trait = ATTR_ALIAS[raw] || (traits.has(raw) ? raw : '');
    if (trait && traits.has(trait)) attrById.set(id, trait);
  });
  // 兼容旧包：若属性总览表缺失，退回从 SelectSupplyPackCfg 的 randAttr[0] 显示名推断。
  if (!attrById.size) {
    for (const r of rows('SelectSupplyPackCfg')) {
      const rand = Array.isArray(r.randAttr) ? r.randAttr : [];
      const id = Number(rand[1]);
      if (!Number.isFinite(id)) continue;
      const raw = String(rand[0] || '');
      const trait = ATTR_ALIAS[raw] || raw;
      if (traits.has(trait) && !attrById.has(id)) attrById.set(id, trait);
    }
  }
  configCache = { shapeById, supplyById, attrById, traits };
  configStamp = stamp;
  return configCache;
}

function toInt64(value) {
  if (value == null) return '';
  if (typeof value === 'object') {
    for (const key of ['toString', 'low', 'value', 'id']) {
      if (value[key] != null && typeof value[key] !== 'function') return String(value[key]);
    }
    if (typeof value.toString === 'function') return value.toString();
  }
  return String(value);
}

/**
 * 把 SCUpdateSupply 的 DispSupply[] 归一化成可展示、可求解的补给条目。
 * 每条：{ uid, shape, star, starLabel, trait, attrs, qualityIndex, locked }
 */
export function normalizeGameSupplies(rawSupplies, config) {
  const m = mappings(config);
  const list = Array.isArray(rawSupplies) ? rawSupplies : [];
  const data = supplyData();
  const out = [];
  for (const s of list) {
    const shape = m.shapeById.get(Number(s.shapeId)) || '';
    // 只保留工具箱求解器认识的形状（其余形状无法参与拼图，但仍列出）。
    const starInfo = m.supplyById.get(s.supId) || { star: 0, starLabel: '', qualityIndex: 0 };
    const attrs = [];
    let trait = '';
    // 协议里 attr 是单个 EnhanceAttrValue{attr,value,rating}，旧客户端也可能给数组。
    const rawAttrs = Array.isArray(s.attr) ? s.attr : (s.attr && typeof s.attr === 'object' ? [s.attr] : []);
    for (const a of rawAttrs) {
      const id = Number(a?.attr);
      const name = m.attrById.get(id) || '';
      const value = Number(a?.value) || 0;
      if (name) { attrs.push({ id, name, value }); if (!trait) trait = name; }
      else if (id || value) attrs.push({ id, name: '', value });
    }
    out.push({
      uid: toInt64(s.uid),
      shape,
      shapeKnown: Boolean(data.shapes[shape]),
      supId: String(s.supId || ''),
      star: starInfo.star,
      starLabel: starInfo.starLabel,
      qualityIndex: starInfo.qualityIndex,
      trait,
      attrs,
      locked: Boolean(s.lock),
    });
  }
  return out;
}

// 未知词条用中性标签，不再错误地兜底成「压制」（会让加权统计把无关补给误判为推荐命中）。
const UNKNOWN_TRAIT = '未知属性';

/** 游戏补给 -> 工具箱 supplyPuzzle 的 inv 输入 { trait: { star: { shape: count } } } */
export function suppliesToInventory(supplies) {
  const fallbackTrait = UNKNOWN_TRAIT;
  const inv = {};
  for (const s of supplies) {
    if (!s.shapeKnown) continue;
    const trait = s.trait || fallbackTrait;
    const star = s.starLabel || '';
    (inv[trait] ||= {});
    (inv[trait][star] ||= {});
    inv[trait][star][s.shape] = (inv[trait][star][s.shape] || 0) + 1;
  }
  return inv;
}

/**
 * 生成摆法 + 穿戴方案。穿戴方案把求解布局中的每个格子映射回具体 uid：
 * 同名同星同词条的补给按 uid 顺序依次消耗。
 */
export function planPuzzle(supplies, { heroName = '', heroWeight = 1, timeLimit = 1500, rows = 6, cols = 6, blocked = [] } = {}) {
  const inv = suppliesToInventory(supplies);
  const result = supplyPuzzle({ inv, heroName, heroWeight, timeLimit, rows, cols, blocked });
  const buckets = new Map();
  for (const s of supplies) {
    if (!s.shapeKnown) continue;
    const key = [s.shape, s.starLabel, s.trait || UNKNOWN_TRAIT].join('|');
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(s);
  }
  const cursor = new Map();
  const wear = [];
  for (const item of (result.layout || [])) {
    const key = [item.name, item.star || '', item.trait || UNKNOWN_TRAIT].join('|');
    const bucket = buckets.get(key) || [];
    const i = cursor.get(key) || 0;
    cursor.set(key, i + 1);
    const supply = bucket[i] || null;
    wear.push({
      name: item.name, star: item.star || '', trait: item.trait || '',
      cells: item.cells, shape: item.shape, uid: supply?.uid || '',
      supId: supply?.supId || '', locked: Boolean(supply?.locked),
      rank: item.rank ?? -1, score: item.score,
    });
  }
  return {
    inventory: inv,
    stats: {
      gameSupplies: supplies.length,
      usable: supplies.filter(s => s.shapeKnown).length,
      locked: supplies.filter(s => s.locked).length,
      placed: (result.layout || []).length,
      cellsUsed: result.cellsUsed,
    },
    result: {
      items: result.items, cap: result.cap, free: result.free,
      timedOut: result.timedOut, notes: result.notes, picks: result.picks,
      board: result.board, dropped: result.dropped,
      layout: (result.layout || []).map(it => ({
        name: it.name, trait: it.trait, star: it.star,
        cells: it.cells, color: it.color, rank: it.rank ?? -1, score: it.score,
      })),
      heroRecommendation: result.heroRecommendation || null,
    },
    wear,
  };
}
