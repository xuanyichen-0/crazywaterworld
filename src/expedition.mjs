// 远征副本自动化：读取远征进度、扫荡已通关副本、自动挑战下一关、选增益、领最终奖励。
// 协议核对（自定义 codec decode/encode）：
//   ExpeditionInfoRequest{} -> ExpeditionInfoResponse{raidId,stageFormId,endTime,passedStage,hero[],buff[],gotFinal,isFirst,formation,stageBuff[],stagePower,passedRaid[]}
//   ExpeditionSweepRequest{raidId} -> ExpeditionSweepResponse{endTime,passedStage,reward}（无专用错误回包，按进度确认）
//   ExpeditionChallengeRequest{raidId,stageId} -> ExpeditionChallengeResponse{raidId,stageId,hero[],...}
//   ExpeditionChooseBuffRequest{raidId,buffId} -> ExpeditionChooseBuffResponse{hero[],buff[]}
//   ExpeditionGotFinalRewardRequest{raidId} -> Ack
// 默认全部关闭，由 settings.expedition 控制；只走免费动作，不做钻石扫荡。
const rows = (config, name) => config?.tables?.[name]?.data ?? [];
const valid = n => Number.isSafeInteger(n) && n >= 0;
const idOf = v => (v && typeof v === 'object' && 'low' in v) ? (BigInt(v.low) + BigInt(v.high || 0) * 4294967296n).toString() : String(v ?? '');
const active = new WeakSet();

// 增益优选：恢复/治疗 > 攻击增伤 > 防御护盾，同档按配置 param。仅决定自动选增益顺序。
export function buffScore(row) {
  if (!row || !valid(row.buffId)) return -1;
  // 多数增益名是「英雄{0}」模板，真实属性在 attr[0]（如 生命百分比 / 攻击百分比）。
  const attrName = Array.isArray(row.attr) ? String(row.attr[0] ?? '') : '';
  const text = String(row.buffName ?? '') + String(row.desc ?? '') + attrName;
  let score = 0;
  if (/恢复|治疗|加血|复活|生命/.test(text)) score += 1000;
  else if (/攻击|增伤|伤害|暴击|破甲|法强/.test(text)) score += 400;
  else if (/防御|减伤|护盾|抗性/.test(text)) score += 200;
  if (row.type === '持续' || row.type === '叠加' || row.type === '永久') score += 50;
  const param = Number(row.param);
  const ratio = Array.isArray(row.attr) && Number.isFinite(Number(row.attr[1])) ? Number(row.attr[1]) : param;
  if (Number.isFinite(ratio) && ratio > 0) score += Math.min(100, Math.round(ratio * 100));
  return score;
}

export function expeditionRaids(config) {
  return rows(config, 'ExpeditionRaidCfg')
    .filter(r => valid(r.raidId) && r.raidId > 0)
    .map(r => ({ raidId: r.raidId,
      name: String(r.dungeonName ?? ('远征' + r.raidId)).replace(/\{0\}/g, String(r.dungeonParam ?? r.raidId)),
      unlockLv: valid(r.unlockLv) ? r.unlockLv : 0,
      heroCount: valid(r.heroCount) ? r.heroCount : 0,
      buffCount: valid(r.buffCount) ? r.buffCount : 0 }));
}

export function expeditionStages(config, raidId) {
  return rows(config, 'ExpeditionStageCfg').filter(r => r.raidId === raidId && valid(r.stageId)).sort((a, b) => a.stageId - b.stageId);
}

// 只读：读取当前远征进度与可执行项，不改变游戏状态。
// 协议只有一个活跃远征（InfoRequest 无参数），不是每个副本一份状态。
export async function readExpedition(client, config, player, settings = {}) {
  const cfg = settings.expedition ?? {};
  const state = { raids: expeditionRaids(config), info: null, reason: '', active: null, nextStage: null,
    canSweep: false, canChallenge: false, canFinal: false, recommendedBuffs: [] };
  if (!state.raids.length) { state.reason = '缺少远征副本配置'; return state; }
  const buffs = rows(config, 'ExpeditionBuffsCfg');
  let info;
  try { info = await client.request('ExpeditionInfoRequest', {}, 'ExpeditionInfoResponse'); }
  catch (error) { state.reason = '远征状态读取失败：' + error.message; return state; }
  if (!info || !valid(info.raidId)) { state.reason = '远征状态未同步（当前可能没有进行中的远征）'; return state; }
  state.info = info;
  const raidId = info.raidId;
  const raid = state.raids.find(r => r.raidId === raidId);
  const stages = expeditionStages(config, raidId);
  // passedStage 语义随版本不同：可能直接是配置 stageId（如 100105），也可能是关内序号（如 5）。
  // 若能匹配某个配置 stageId 就按完整 id 处理，否则按序号换算，保证 nextStage 始终落在配置里。
  const rawPassed = valid(info.passedStage) ? info.passedStage : 0;
  let passed = rawPassed;
  if (rawPassed > 0 && !stages.some(s => s.stageId === rawPassed) && stages.length) {
    const byOrdinal = stages[rawPassed - 1];
    if (byOrdinal) passed = byOrdinal.stageId;
  }
  const heroes = Array.isArray(info.hero) ? info.hero : [];
  const heldBuffs = new Map((info.buff ?? []).map(b => [b.buffId, Number(b.num) || 0]));
  const activeRaid = { raidId, name: raid?.name ?? ('远征' + raidId), passedStage: passed, rawPassed,
    heroIds: heroes.map(h => idOf(h.heroId)), heroCount: heroes.length,
    gotFinal: info.gotFinal === true, endTime: valid(info.endTime) ? info.endTime : null,
    clearedCount: stages.filter(s => s.stageId <= passed).length, totalStages: stages.length,
    passedRaids: Array.isArray(info.passedRaid) ? info.passedRaid : [] };
  state.active = activeRaid;
  const next = stages.find(s => s.stageId > passed);
  state.nextStage = next ? { stageId: next.stageId } : null;
  activeRaid.allCleared = !next;
  if (cfg.sweep && activeRaid.clearedCount > 0) state.canSweep = true;
  if (cfg.finalReward && !activeRaid.gotFinal && !next) state.canFinal = true;
  if (cfg.challenge && next) {
    const minPct = Number(cfg.challengeMinTeamHpPct ?? 0);
    const dead = heroes.some(h => Number(h.hp) <= 0);
    if (cfg.challengeStopOnHeroDeath && dead) state.reason = '有英雄阵亡，已停止自动挑战';
    else if (minPct > 0 && heroes.length) {
      const maxHp = Math.max(...heroes.map(h => Number(h.hp) || 0), 1);
      if (heroes.some(h => (Number(h.hp) || 0) / maxHp * 100 < minPct)) state.reason = '英雄血量低于 ' + minPct + '%';
    } else state.canChallenge = true;
  }
  state.recommendedBuffs = buffs
    .filter(b => valid(b.buffId) && Number(heldBuffs.get(b.buffId) || 0) < (valid(b.maxLayer) && b.maxLayer > 0 ? b.maxLayer : 99))
    .sort((a, b) => buffScore(b) - buffScore(a))
    .slice(0, 6)
    .map(b => ({ buffId: b.buffId, name: b.buffName, score: buffScore(b) }));
  return state;
}

// 只读规划：预览与实际执行共用。
export function planExpedition(state, settings = {}) {
  const cfg = settings.expedition ?? {};
  const actions = [], notes = [];
  if (state.reason) notes.push(state.reason);
  else if (state.active) {
    notes.push('远征 ' + state.active.name + '：已过 ' + state.active.passedStage + ' 关（' + state.active.clearedCount + '/' + state.active.totalStages + '）');
    if (state.active.gotFinal) notes.push('已领取最终奖励');
    if (state.recommendedBuffs?.length) notes.push('增益建议：' + state.recommendedBuffs.slice(0, 3).map(b => b.name).join('、'));
  }
  const a = state.active;
  if (!a) return { actions, notes };
  if (cfg.sweep && state.canSweep) actions.push({ kind: 'expeditionSweep', raidId: a.raidId, label: '扫荡远征 ' + a.name, costs: [] });
  if (cfg.finalReward && state.canFinal) actions.push({ kind: 'expeditionFinal', raidId: a.raidId, label: '领取远征最终奖励', costs: [] });
  if (cfg.challenge && state.canChallenge && state.nextStage) actions.push({ kind: 'expeditionChallenge', raidId: a.raidId,
    stageId: state.nextStage.stageId, label: '挑战远征 ' + a.name + ' 下一关', costs: [] });
  return { actions, notes };
}

// 执行：按配置完成扫荡/挑战/选增益/领最终奖励，全部带 enabled 守卫；不消耗钻石。
export async function runExpedition(client, config, player, {
  getSettings = () => ({}), enabled = () => true, onStep = () => {},
  executeBattle = work => work(), schedule = work => work(), signal,
} = {}) {
  if (!enabled() || active.has(client)) return { ran: false, reason: '未开启或正在执行' };
  active.add(client);
  try {
    const settings = getSettings(), cfg = settings.expedition ?? {};
    const state = await readExpedition(client, config, player, settings);
    if (state.reason || !state.active) { onStep({ title: '远征副本', skipped: true, reason: state.reason || '当前没有进行中的远征' }); return state; }
    const a = state.active, raidId = a.raidId;
    if (cfg.sweep && state.canSweep) {
      try {
        const reply = await client.request('ExpeditionSweepRequest', { raidId }, 'ExpeditionSweepResponse');
        if (!reply || !valid(reply.passedStage)) throw new Error('扫荡回包未确认进度');
        onStep({ title: '远征 · ' + a.name + ' 已扫荡', ok: true, taskKey: 'expeditionSweep', note: '通关至 ' + reply.passedStage });
      } catch (error) { onStep({ title: '远征 · 扫荡', ok: false, taskKey: 'expeditionSweep', error: error.message }); }
    }
    if (cfg.challenge && state.canChallenge && state.nextStage) {
      const stageId = state.nextStage.stageId;
      try {
        const reply = await schedule(() => executeBattle(async () => {
          if (!enabled() || client.connected === false) throw new Error('账号状态已变化，取消远征挑战');
          return client.request('ExpeditionChallengeRequest', { raidId, stageId }, 'ExpeditionChallengeResponse');
        }, { mode: 'expedition', raidId, stage: stageId, signal, enabled }));
        if (reply?.stageId !== stageId) throw new Error('远征挑战回包不匹配，结果待核对');
        const buffs = rows(config, 'ExpeditionBuffsCfg').filter(b => valid(b.buffId)).sort((x, y) => buffScore(y) - buffScore(x));
        for (const buff of buffs.slice(0, Math.max(0, a.heroCount ? a.heroCount * 2 : 6))) {
          if (!enabled()) break;
          try { await client.request('ExpeditionChooseBuffRequest', { raidId, buffId: buff.buffId }, 'ExpeditionChooseBuffResponse'); }
          catch { break; }
        }
        onStep({ title: '远征 · ' + a.name + ' 挑战关卡 ' + stageId, ok: true, taskKey: 'expeditionChallenge' });
      } catch (error) { onStep({ title: '远征 · 挑战', ok: false, taskKey: 'expeditionChallenge', error: error.message }); }
    }
    if (cfg.finalReward && state.canFinal) {
      try { await client.request('ExpeditionGotFinalRewardRequest', { raidId }, 'Ack');
        onStep({ title: '远征 · 领取最终奖励', ok: true, taskKey: 'expeditionReward' }); }
      catch (error) { onStep({ title: '远征 · 领取最终奖励', ok: false, taskKey: 'expeditionReward', error: error.message }); }
    }
    return state;
  } finally { active.delete(client); }
}

export function expeditionSettingsView(settings = {}) {
  const cfg = settings.expedition ?? {};
  return { enabled: !!cfg.enabled, sweep: !!cfg.sweep, challenge: !!cfg.challenge,
    finalReward: !!cfg.finalReward,
    stopOnHeroDeath: !!(cfg.challengeStopOnHeroDeath ?? cfg.stopOnHeroDeath),
    minHpPct: Number(cfg.challengeMinTeamHpPct ?? 0) };
}
