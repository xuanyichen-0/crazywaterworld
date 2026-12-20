// 家园（Homeland）概况与楼层布置规划。
// 与 src/homeland.mjs 的「家园工坊 / DualCombine」是两套玩法：
//   HomelandRequest → HomelandResponse{level,floor,techLevel,task,hero,orna,feat}
//   HomelandOrna{ornaId,floor,pos,index} 描述每层每件家具的摆放
//   HomelandPutRequest{ornaId,floor,pos,index?,fromFloor?} 支持同层调整与跨层调入
//   HomelandBatchRemoveRequest{floor} 可把整层摆件收回仓库
// 本模块负责家园概况读取、楼层布置规划与按方案的一键布置（写操作默认关闭）。
// 套装参考图（哪套家具该摆在哪一格）来自客户端配置表，当前仓库没有该表，
// 因此 target 由调用方给出：可以从另一层现有分布复制（targetFromFloor），也可以自定义。
import { toNumber } from './client.mjs';

const num = value => {
  const n = Number(toNumber(value));
  return Number.isFinite(n) ? n : 0;
};

export function summarizeHomeland(body) {
  const orna = Array.isArray(body?.orna) ? body.orna : [];
  const byFloor = new Map();
  for (const item of orna) {
    if (!item || typeof item !== 'object') continue;
    const floor = num(item.floor);
    if (!byFloor.has(floor)) byFloor.set(floor, []);
    byFloor.get(floor).push({ ornaId: num(item.ornaId), pos: num(item.pos), index: num(item.index) });
  }
  const floors = [...byFloor.entries()].sort((a, b) => a[0] - b[0]).map(([floor, pieces]) => ({
    floor,
    count: pieces.length,
    pieces: pieces.sort((a, b) => a.pos - b.pos || a.ornaId - b.ornaId),
  }));
  return {
    level: num(body?.level),
    openedFloors: num(body?.floor),
    techLevel: num(body?.techLevel),
    feat: num(body?.feat),
    taskCount: Array.isArray(body?.task) ? body.task.length : 0,
    heroCount: Array.isArray(body?.hero) ? body.hero.length : 0,
    ornaCount: orna.length,
    floors,
  };
}

export async function homelandOverview(client, timeout = 15000) {
  const body = await client.request('HomelandRequest', {}, 'HomelandResponse', timeout);
  return summarizeHomeland(body);
}

// 对照目标布局算出需要保留、调入/移位、收回与缺件的条目。
// target: [{ ornaId, pos }]；同款家具按 ornaId 计一次，不重复占用。
// 只使用已有家具：其他楼层优先，同层次之；仓库里没有的一律记为 missing，绝不购买。
export function planFloorLayout(orna, { floor, target = [] } = {}) {
  const wanted = Array.isArray(target) ? target : [];
  const current = (Array.isArray(orna) ? orna : [])
    .filter(item => item && num(item.floor) === num(floor))
    .map(item => ({ ornaId: num(item.ornaId), pos: num(item.pos), index: num(item.index) }));
  const elsewhere = (Array.isArray(orna) ? orna : [])
    .filter(item => item && num(item.floor) !== num(floor))
    .map(item => ({ ornaId: num(item.ornaId), pos: num(item.pos), index: num(item.index), floor: num(item.floor) }));

  const usedElsewhere = new Set();
  const keep = [];
  const moveIn = [];
  const missing = [];
  const targetIds = new Map();
  for (const item of wanted) {
    const ornaId = num(item?.ornaId), pos = num(item?.pos);
    // 位置编号从 0 开始（真实数据里大量 pos=0），不能用 !pos 判空。
    if (!ornaId || !Number.isInteger(pos) || pos < 0) continue;
    const key = `${ornaId}:${pos}`;
    if (targetIds.has(key)) continue;
    targetIds.set(key, true);
    if (current.some(piece => piece.ornaId === ornaId && piece.pos === pos)) {
      keep.push({ ornaId, pos });
      continue;
    }
    // 同层同款但位置不对 → 原位调整；其他楼层同款 → 跨层调入（fromFloor）。
    const local = current.find(piece => piece.ornaId === ornaId
      && !wanted.some(w => num(w.pos) === piece.pos && num(w.ornaId) === ornaId));
    const remote = elsewhere.find(piece => piece.ornaId === ornaId && !usedElsewhere.has(piece));
    if (local) moveIn.push({ ornaId, pos, fromPos: local.pos, fromFloor: num(floor), fromIndex: local.index });
    else if (remote) {
      usedElsewhere.add(remote);
      moveIn.push({ ornaId, pos, fromPos: remote.pos, fromFloor: remote.floor, fromIndex: remote.index });
    } else missing.push({ ornaId, pos });
  }
  const wantedKeys = new Set([...targetIds.keys()]);
  const remove = current.filter(piece => !wantedKeys.has(`${piece.ornaId}:${piece.pos}`));
  return {
    floor: num(floor),
    actualCount: current.length,
    targetCount: targetIds.size,
    keep,
    moveIn,
    remove,
    missing,
    // 需移位/新增数量，与新版家园页的提示一致。
    needMove: moveIn.length,
    needNew: missing.length,
  };
}

// 「复制某层布局」用的目标方案：把该层现有的 {ornaId,pos} 直接当成目标。
export function targetFromFloor(orna, floor) {
  return (Array.isArray(orna) ? orna : [])
    .filter(item => item && num(item.floor) === num(floor))
    .map(item => ({ ornaId: num(item.ornaId), pos: num(item.pos) }));
}

// 一键布置：默认只回传方案（apply:false），不会发任何写请求。
// apply:true 时按「先收回多余 → 再逐件摆放」执行，遇到服务拒绝立即停下，
// 并把已完成/失败步骤一起返回，避免失败后继续把家具越摆越乱。
// HomelandRemoveRequest / HomelandBatchRemoveRequest 没有配套 Response，用 sendWatch
// 发送并守一小段 PromptResponse：守到即被拒，没守到视为成功。
// HomelandPutRequest.index 是可选字段，疑似仓库实例序号，而 HomelandResponse 不下发
// 仓库清单，猜错会让服务端挑错摆件，所以这里只发必填的 ornaId/floor/pos 与跨层
// 时必要的 fromFloor，由服务端按 ornaId + 来源楼层定位家具。
export async function applyFloorLayout(client, { floor, target = [], apply = false, limit = 40 } = {}) {
  const read = () => client.request('HomelandRequest', {}, 'HomelandResponse', 15000);
  const body = await read();
  const orna = Array.isArray(body?.orna) ? body.orna : [];
  const plan = planFloorLayout(orna, { floor, target });
  const result = { ...plan, applied: false, mode: apply ? 'apply' : 'preview',
    blocked: null, done: [], failed: [], skipped: [] };
  // 目标布局为空时，规划结果会变成「把整层家具全收回仓库」。宁可拒绝也不执行。
  if (!plan.targetCount) {
    result.blocked = '目标布局为空或位置无效，已拒绝执行（避免把整层家具收回仓库）';
    return result;
  }
  if (!apply) return result;
  const capped = Math.max(1, Math.min(60, num(limit) || 40));
  const steps = [
    ...plan.remove.map(piece => ({ kind: 'remove', piece })),
    ...plan.moveIn.map(piece => ({ kind: 'put', piece })),
  ];
  for (const { kind, piece } of steps) {
    if (result.done.length >= capped) {
      result.skipped.push({ kind, ornaId: piece.ornaId, reason: '已达单次操作上限' });
      continue;
    }
    try {
      if (kind === 'remove') {
        await client.sendWatch('HomelandRemoveRequest', { floor: plan.floor, index: num(piece.index) }, { window: 350 });
        result.done.push({ kind, ornaId: piece.ornaId, pos: piece.pos });
      } else {
        const payload = { ornaId: piece.ornaId, floor: plan.floor, pos: piece.pos };
        if (piece.fromFloor !== plan.floor) payload.fromFloor = piece.fromFloor;
        await client.request('HomelandPutRequest', payload, 'HomelandPutResponse', 15000);
        result.done.push({ kind, ornaId: piece.ornaId, pos: piece.pos, fromFloor: piece.fromFloor });
      }
    } catch (error) {
      result.failed.push({ kind, ornaId: piece.ornaId, error: error.message });
      break;
    }
  }
  result.applied = result.done.length > 0;
  // 复核真实状态：服务端可能拒绝了没回 Prompt 的操作，页面按概况显示即可发现差异。
  try { result.overview = summarizeHomeland(await read()); }
  catch { /* 复核失败不影响已完成的动作汇报 */ }
  return result;
}
