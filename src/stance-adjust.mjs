// 挑战「支持站位调整」：连续战败达到设定次数后，只换英雄站位、不改阵容成员。
// 与「保存阵容」无关：直接用 GetFormationRequest 读主线阵型，按
// FormationTypePositionCfg 中该阵型允许的格位生成新站位，再 SaveFormationRequest 写回。
// 这样挂机配置里的临时阵容切换/恢复机制仍然照常工作（下一场会以上一场的站位为快照）。
import { toNumber } from './client.mjs';

const num = value => {
  const n = Number(toNumber(value));
  return Number.isFinite(n) ? n : 0;
};
const rows = (config, table) => (Array.isArray(config?.tables?.[table]?.data) ? config.tables[table].data : []);
export const MAINLINE_MODULE = 1;
export const DEFAULT_STANCE_FAILURES = 50;
export const MIN_STANCE_FAILURES = 20;

// 归一化挑战页参数与挂机配置：失败停止次数必须高于触发次数，否则永远触发不到。
export function stancePlan(settings, manual = {}) {
  const failures = Math.max(MIN_STANCE_FAILURES, Math.min(99,
    num(manual.failures ?? settings?.progression?.stanceAdjustFailures) || DEFAULT_STANCE_FAILURES));
  const enabled = Boolean(manual.enabled ?? settings?.progression?.stanceAdjust);
  const maxFailures = num(manual.maxFailures);
  return { enabled: enabled && (!maxFailures || maxFailures > failures), failures };
}

export function stanceSignature(formation) {
  return (Array.isArray(formation?.heroPositions) ? formation.heroPositions : [])
    .map(item => `${num(item?.pos?.x)},${num(item?.pos?.y)}`).join('|');
}

// 固定种子的洗牌，保证每次调用产生可复现、无外部状态的候选站位。
function shuffled(list, seed) {
  const out = [...list];
  let state = (seed >>> 0) || 1;
  for (let i = out.length - 1; i > 0; i--) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const j = state % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// 只使用当前阵型允许的格位，英雄 ID 顺序、阵型 id 与海兽 uid 全部保持不变。
export function stanceVariants(config, formation, { rounds = 16 } = {}) {
  const presetId = num(formation?.presetId) || 1;
  const heroes = (Array.isArray(formation?.heroPositions) ? formation.heroPositions : [])
    .map(item => String(item?.heroId ?? '')).filter(Boolean);
  const allowed = rows(config, 'FormationTypePositionCfg')
    .filter(row => num(row.id) === presetId && Array.isArray(row.position) && row.position.length >= 2)
    .map(row => ({ x: num(row.position[0]), y: num(row.position[1]) }));
  if (!heroes.length || allowed.length < heroes.length) return [];
  const seen = new Set();
  const out = [];
  for (let round = 0; round < rounds; round++) {
    const seats = shuffled(allowed, Math.imul(round + 1, 2654435761) + 12345).slice(0, heroes.length);
    const key = seats.map(pos => `${pos.x},${pos.y}`).join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      presetId,
      petUid: formation?.petUid ?? 0,
      heroPositions: heroes.map((heroId, index) => ({ heroId, pos: { ...seats[index] } })),
    });
  }
  return out;
}

// 读取主线阵型 → 选一组没试过的新站位 → 写回。tried 由调用方跨轮保存。
export async function adjustStance(client, config, state = {}) {
  const reply = await client.request('GetFormationRequest', { module: MAINLINE_MODULE }, 'GetFormationResponse', 10000);
  const formation = reply?.formation;
  if (!formation || !formation.heroPositions?.length) throw new Error('读取主线阵容失败，无法调整站位');
  const current = stanceSignature(formation);
  const tried = Array.isArray(state.tried) ? state.tried : [];
  const variants = stanceVariants(config, formation, { rounds: 24 });
  const pick = variants.find(item => stanceSignature(item) !== current && !tried.includes(stanceSignature(item)))
    ?? variants.find(item => stanceSignature(item) !== current);
  if (!pick) return { changed: false, reason: '没有可用的新站位', tried };
  await client.request('SaveFormationRequest',
    { module: MAINLINE_MODULE, formation: pick }, 'SaveFormationResponse', 10000);
  const signature = stanceSignature(pick);
  return {
    changed: true, signature, presetId: num(pick.presetId),
    heroes: pick.heroPositions.length,
    tried: [...tried, signature].slice(-24),
  };
}
