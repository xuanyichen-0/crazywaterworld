// 英雄补给自动化：垃圾袋生产补给、领取高级补给、自动拼图穿戴、自动合成。
// 复用 /supply 的读取与求解链路（SuppliesRequest + AllHeroRequest + supply-planner）。
// 协议核对：
//   SuppliesRequest{} -> SuppliesResponse{Supply[]:DispSupply}
//   SupplyProduceRequest{cost[]:ItemNum{itemId,num}}（无专用回包，靠 SCUpdateSupply/库存变化确认）
//   SupplySeniorProduceRequest{}（无参数，领取高级生产进度）
//   SupplyBatchComposeRequest{level,retain[]} / SupplyComposeRequest{uids[],senior}
//   PutOnSupplyRequest（英雄/补给/槽位）/ TakeOffSupplyRequest（卸下）
// 默认全部关闭。生产会消耗垃圾袋、合成会消耗补给，均为玩家显式开启后才执行，且遵守保留量。
import { exactAutomationId } from './automation-policy.mjs';
import { normalizeGameSupplies, planPuzzle } from './supply-planner.mjs';

const rows = (config, name) => config?.tables?.[name]?.data ?? [];
const valid = n => Number.isSafeInteger(n) && n >= 0;
const idOf = v => (v && typeof v === 'object' && 'low' in v) ? (BigInt(v.low) + BigInt(v.high || 0) * 4294967296n).toString() : String(v ?? '');
const active = new WeakSet();
const lastRun = new WeakMap();

const BAG_LABELS = [
  ['普通', '普通补给材料', '普通垃圾袋'], ['优秀', '优秀补给材料', '优秀垃圾袋'],
  ['稀有', '稀有补给材料', '稀有垃圾袋'], ['史诗', '史诗补给材料', '史诗垃圾袋'],
  ['传说', '传说补给材料', '传说垃圾袋'],
];

// 读取补给库存与英雄穿戴：一次 SuppliesRequest + 一次 AllHeroRequest，按 uid 去重。
export async function readSupplyInventory(client, config, session = {}) {
  const state = { supplies: [], worn: [], bagCounts: {}, reason: '' };
  try {
    const reply = await client.request('SuppliesRequest', {}, 'SuppliesResponse', 15000);
    const list = reply?.Supply || reply?.supply || [];
    if (!Array.isArray(list)) throw new Error('补给库存回包无效');
    state.supplies = list.map(s => ({ ...s }));
  } catch (error) { state.reason = '补给库存读取失败：' + error.message; return state; }
  try {
    const heroes = await client.request('AllHeroRequest', {}, 'AllHeroResponse', 15000);
    for (const hero of (heroes?.heroes || [])) {
      if (!hero?.heroId || !Array.isArray(hero.sups)) continue;
      for (const s of hero.sups) state.worn.push({ ...s, heroId: String(hero.heroId) });
    }
  } catch { /* 穿戴读取失败不影响库存视角 */ }
  const counts = {};
  for (const [key, itemId] of BAG_LABELS) {
    const item = rows(config, 'ItemCfg').find(r => r.id === itemId);
    counts[key] = { itemId, label: item?.show_name || item?.name || key };
  }
  state.bagCounts = counts;
  return state;
}

// 读取物品栏里的垃圾袋数量。用 ItemsInfoRequest 若可用，否则返回 null（保守跳过生产）。
async function readBagNumbers(client) {
  const candidates = ['ItemsInfoRequest', 'BagItemRequest', 'AllItemRequest'];
  for (const name of candidates) {
    const T = client.protocol?.[name];
    if (!T) continue;
    try {
      const reply = await client.request(name, {}, name.replace(/Request$/, 'Response'));
      const items = reply?.items || reply?.item || reply?.bag || reply?.Item;
      if (Array.isArray(items)) {
        const map = {};
        for (const it of items) {
          const key = String(it?.itemId || it?.id || '');
          const num = Number(it?.num ?? it?.count ?? 0);
          if (key && Number.isFinite(num)) map[key] = num;
        }
        return map;
      }
    } catch { /* 换下一个候选接口 */ }
  }
  return null;
}

// 生成生产计划：每种垃圾袋 = 库存 - 保留量，只投入超出的部分，按品质从高到低。
export function planProduction(config, settings, bagNumbers) {
  const cfg = settings.supplyAuto ?? {};
  if (!cfg.produce || !bagNumbers) return [];
  const selected = new Set(Array.isArray(cfg.produceBags) ? cfg.produceBags.map(String) : []);
  const plan = [];
  for (const [key, itemId] of BAG_LABELS) {
    if (!selected.size || selected.has(key) || selected.has(itemId)) {
      const reserve = Math.max(0, Number(cfg.reserves?.[key] ?? 0) || 0);
      const have = Math.max(0, Number(bagNumbers[itemId] || 0) || 0);
      const spend = have - reserve;
      if (spend > 0) plan.push({ itemId, key, num: spend });
    }
  }
  return plan;
}

// 按「不要装备哪些属性」与「最低补给星级」过滤拼图候选，避免自动穿戴用户明确排除的补给。
export function filterSupplyCandidates(supplies, settings = {}) {
  const cfg = settings.supplyAuto ?? {};
  const excluded = new Set((Array.isArray(cfg.excludedAttributes) ? cfg.excludedAttributes : []).map(String));
  const minLevel = Math.max(0, Number(cfg.minLevel || 0) || 0);
  return (Array.isArray(supplies) ? supplies : []).filter(item => {
    if (item?.locked) return false;
    if (excluded.has(String(item?.trait ?? ''))) return false;
    if (minLevel > 0 && (Number(item?.star) || 0) < minLevel) return false;
    return true;
  });
}

// 只读规划：给出本轮将执行的动作，不发送任何请求。
export async function planSupplyAutomation(client, config, player, settings) {
  const cfg = settings.supplyAuto ?? {};
  const notes = [], actions = [];
  if (!cfg.enabled) { notes.push('英雄补给自动化总开关未开启'); return { actions, notes }; }
  const inv = await readSupplyInventory(client, config);
  if (inv.reason) { notes.push(inv.reason); return { actions, notes }; }
  notes.push('补给库存 ' + inv.supplies.length + ' 件，已穿戴 ' + inv.worn.length + ' 件');
  if (cfg.produce) {
    const bagNumbers = await readBagNumbers(client);
    const plan = planProduction(config, settings, bagNumbers);
    if (!bagNumbers) notes.push('无法读取垃圾袋数量，生产已跳过');
    else if (!plan.length) notes.push('没有超过保留量的垃圾袋，暂不生产');
    for (const p of plan) actions.push({ kind: 'supplyProduce', itemId: p.itemId, num: p.num, label: '生产：投入' + p.key + '垃圾袋 ×' + p.num });
  }
  if (cfg.claimSenior) actions.push({ kind: 'supplySenior', label: '领取高级补给生产进度' });
  if (cfg.autoCompose && valid(cfg.composeTargetLevel) && cfg.composeTargetLevel > 0) {
    actions.push({ kind: 'supplyCompose', level: cfg.composeTargetLevel, label: '自动合成至 ' + cfg.composeTargetLevel + ' 星（保留词条由配置控制）' });
  }
  if (cfg.puzzle) {
    const normalized = filterSupplyCandidates(normalizeGameSupplies([...inv.supplies, ...inv.worn], config), settings);
    const heroIds = (Array.isArray(cfg.heroIds) ? cfg.heroIds : []).map(String).filter(Boolean);
    let heroName = '';
    if (heroIds.length) {
      const heroes = rows(config, 'HeroCfg');
      heroName = heroes.find(h => String(h.heroId || h.id) === heroIds[0])?.name || '';
    }
    const solved = planPuzzle(normalized, { heroName, heroWeight: 1, timeLimit: 1500 });
    const wear = (solved.wear || []).filter(w => w.uid && !w.locked);
    notes.push('拼图已生成 ' + wear.length + ' 件可穿戴方案' + (heroName ? '（英雄：' + heroName + '）' : ''));
    if (!heroIds.length && wear.length) notes.push('未选择穿戴英雄，未生成穿戴动作');
    for (const [index, w] of wear.slice(0, 30).entries()) {
      const heroId = heroIds.length ? heroIds[index % heroIds.length] : '';
      if (!heroId) continue;
      actions.push({ kind: 'supplyEquip', uid: w.uid, heroId, name: w.name,
        label: '为英雄 ' + heroId + ' 穿戴 ' + w.name + ' ' + w.trait + '（' + w.star + '）' });
    }
  }
  return { actions, notes, inventory: inv, bagCounts: inv.bagCounts };
}

// 执行：生产/领取/合成/穿戴，全部带 enabled 守卫。穿戴只处理计划阶段确认过的 uid。
// int64 uid：协议既能接受字符串也能接受 {low,high}，传字符串让 codec 自行转换。
const toProtoUid = uid => (uid && typeof uid === 'object' && 'low' in uid)
  ? { low: Number(uid.low) | 0, high: Number(uid.high) | 0, unsigned: true } : String(uid);
export async function runSupplyAutomation(client, config, player, {
  getSettings = () => ({}), enabled = () => true, onStep = () => {}, ledger,
} = {}) {
  if (!enabled() || active.has(client)) return { ran: false, reason: '未开启或正在执行' };
  const settings = getSettings(), cfg = settings.supplyAuto ?? {};
  const intervalMinutes = Math.max(1, Number(cfg.scanIntervalMinutes || 10) || 10);
  const now = Date.now();
  if (now - (lastRun.get(client) || 0) < intervalMinutes * 60000) {
    return { ran: false, reason: '补给扫描间隔未到（' + intervalMinutes + ' 分钟）' };
  }
  lastRun.set(client, now);
  active.add(client);
  try {
    const plan = await planSupplyAutomation(client, config, player, settings);
    if (plan.actions.length === 0) { onStep({ title: '英雄补给', skipped: true, reason: plan.notes.join('；') || '没有可执行动作' }); return plan; }
    let done = 0;
    for (const action of plan.actions) {
      if (!enabled() || client.connected === false) throw new Error('账号状态已变化，英雄补给已停止');
      try {
        if (action.kind === 'supplyProduce') {
          await client.request('SupplyProduceRequest', { cost: [{ itemId: action.itemId, num: action.num }] }, 'Ack');
        } else if (action.kind === 'supplySenior') {
          await client.request('SupplySeniorProduceRequest', {}, 'Ack');
        } else if (action.kind === 'supplyCompose') {
          const retain = [];
          const min = Number(cfg.retainMinLevel || 0), max = Number(cfg.retainMaxLevel || 0);
          if (min > 0 || max > 0) retain.push(min, max);
          await client.request('SupplyBatchComposeRequest', { level: action.level, retain }, 'Ack');
        } else if (action.kind === 'supplyEquip') {
          // 穿戴英雄在计划阶段按所选英雄列表轮转分配，执行阶段只处理已确认的 uid 与 heroId。
          const heroId = String(action.heroId || '');
          if (!heroId) continue;
          await client.request('PutOnSupplyRequest', { heroId, uid: toProtoUid(action.uid), pos: done % 8 }, 'Ack');
        } else continue;
        done++;
        onStep({ title: '英雄补给 · ' + action.label, ok: true, taskKey: 'supplyAuto' });
      } catch (error) {
        onStep({ title: '英雄补给 · ' + action.label, ok: false, taskKey: 'supplyAuto', error: error.message });
        break;
      }
    }
    return { ...plan, done };
  } finally { active.delete(client); }
}

export function supplySettingsView(settings = {}) {
  const cfg = settings.supplyAuto ?? {};
  return { enabled: !!cfg.enabled, produce: !!cfg.produce, claimSenior: !!cfg.claimSenior,
    puzzle: !!cfg.puzzle, autoCompose: !!cfg.autoCompose,
    composeTargetLevel: Number(cfg.composeTargetLevel || 0), heroIds: cfg.heroIds ?? [],
    minLevel: Number(cfg.minLevel || 0), excludedAttributes: cfg.excludedAttributes ?? [] };
}
