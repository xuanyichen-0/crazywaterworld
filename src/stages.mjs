import { setTimeout as sleep } from 'node:timers/promises';
import { waitForChallenge } from './battle-pacing.mjs';
import { adjustStance } from './stance-adjust.mjs';

export function stageFailureLimit(value = 3) {
  const count = Number(value);
  if (!Number.isSafeInteger(count) || count < 1) throw new Error('失败次数需要填写正整数');
  return count;
}

export async function runStages(client, player, config, {
  maxFailures = 3, maxWins = Infinity, maxBattles = Infinity, allowMutate = false, onStep = () => {}, onBattle = () => {},
  signal, wait = sleep, beforeBattle, schedule = work => work(),
  executeBattle = work => work(), enabled = () => true, onLineupPhase,
  stanceAdjust = null, onStance = () => {},
} = {}) {
  maxFailures = stageFailureLimit(maxFailures);
  // 只有「失败停止次数 > 触发次数」才可能真的触发站位调整，否则直接停用。
  const stance = stanceAdjust?.enabled && Number.isInteger(Number(stanceAdjust.failures))
    && Number(stanceAdjust.failures) >= 1 && maxFailures > Number(stanceAdjust.failures)
    ? { threshold: Number(stanceAdjust.failures), tried: [] } : null;
  if (maxBattles !== Infinity) {
    const count = Number(maxBattles);
    if (!Number.isSafeInteger(count) || count < 1) throw new Error('挑战次数需要填写正整数');
    maxBattles = count;
  }
  const rows = config?.tables?.StageCfg?.data;
  if (!Array.isArray(rows) || !rows.length) throw new Error('缺少 StageCfg，无法核对关卡等级要求');
  let stage;
  let wins = 0;
  let failures = 0;
  // `failures` is a *streak* (reset on a win) for maxFailures. The battle cap
  // needs its own total: wins + streak would undercount interleaved results
  // and let a batch run past the requested number of challenges.
  let battles = 0;
  for (;;) {
    signal?.throwIfAborted();
    if (wins >= maxWins) return { wins, battles, reachedLimit: true, reason: `本次已通过 ${wins} 关` };
    if (battles >= maxBattles) return { wins, battles, reachedLimit: true, reason: `本次已完成 ${battles} 次挑战` };
    const result = await schedule(async () => {
      signal?.throwIfAborted();
      if (!enabled() || client.connected === false) throw new Error('账号状态已变化，主线推关已停止');
      // 排到首场时，前面已发送的挂机战斗才完成结算并更新主线进度。
      stage ??= player?.mainlineStage;
      if (!Number.isInteger(stage) || stage < 1 || !Number.isInteger(player?.level) || player.level < 1) {
        throw new Error('登录响应缺少有效的主线关卡或角色等级');
      }
      const row = rows.find((entry) => entry.stage === stage);
      if (!row || !Number.isInteger(row.playerLevel)) return { reason: `配置表中没有第 ${stage} 关的等级要求` };
      if (player.level < row.playerLevel) return { reason: `第 ${stage} 关需要角色等级 ${row.playerLevel}，本次登录等级 ${player.level}` };
      if (!allowMutate) return { reason: `可从第 ${stage} 关开始，同一关连续失败 ${maxFailures} 次停止。预览结束` };
      const battle = await executeBattle(async () => {
        try {
          await waitForChallenge(client, { signal, wait, beforeSend: async () => {
            if (!enabled() || client.connected === false) throw new Error('账号状态已变化，未发送主线挑战');
            await beforeBattle?.(signal);
            signal?.throwIfAborted();
            if (!enabled() || client.connected === false) throw new Error('账号状态已变化，未发送主线挑战');
          } });
          signal?.throwIfAborted();
          if (!enabled() || client.connected === false) throw new Error('账号状态已变化，未发送主线挑战');
        } catch (error) {
          error.notSent = true;
          throw error;
        }
        const result = await client.request('ChallengeStageRequest', { stage }, 'ChallengeStageResponse');
        if (result?.initialData?.mainlineStage !== stage || typeof result?.stats?.isLeftWin !== 'boolean') {
          throw new Error(`第 ${stage} 关战报缺失或关卡不符，已停止`);
        }
        const won = result.stats.isLeftWin;
        if (won) {
          onStep(stage);
          wins++;
          failures = 0;
        } else failures++;
        battles++;
        // 战果在恢复阵容前确认，恢复失败仍保留实际进度和连败计数。
        onBattle({ stage, won, wins, failures, battles });
        return { won };
      }, { mode: 'mainline', stage, signal, enabled, onLineupPhase });
      // 阵容恢复完成后才调整站位：下一场会以此为新的「挑战前阵容」快照。
      if (stance && !battle.won && failures >= stance.threshold
        && failures % stance.threshold === 0 && failures < maxFailures) {
        try {
          const outcome = await adjustStance(client, config, stance);
          stance.tried = outcome.tried;
          onStance({ ...outcome, failures });
        } catch (error) {
          onStance({ changed: false, error: error.message, failures });
        }
      }
      return battle;
    });
    if (result.reason) return { wins, battles, reason: result.reason };
    if (!result.won) {
      if (failures >= maxFailures) return { wins, battles, reason: `第 ${stage} 关连续战败 ${failures} 次，已停止` };
      continue;
    }
    stage++;
  }
}

// One background run per console account. The stop signal cancels the delay;
// an already submitted battle is settled before another run can start.
export function createStageTask() {
  let controller = null;
  let state = { running: false, stopping: false, wins: 0, failures: 0, stage: null, reason: '尚未开启',
    lineupPhase: 'idle', lineupRestorePending: false };
  const view = () => ({ ...state });
  return {
    view,
    lineupRestored() {
      if (state.lineupRestorePending) {
        state.lineupPhase = 'idle';
        state.lineupRestorePending = false;
        state.reason = '阵容核对已完成，请重新开始挑战';
      }
      return view();
    },
    start({ maxFailures, stanceAdjust = null }, open, onError) {
      if (controller) throw new Error('这个账号已经开启了主线推关');
      maxFailures = stageFailureLimit(maxFailures);
      controller = new AbortController();
      const { signal } = controller;
      state = { running: true, stopping: false, maxFailures, stage: null, wins: 0, failures: 0, reason: '正在准备',
        lineupPhase: 'idle', lineupRestorePending: false, stanceEnabled: Boolean(stanceAdjust?.enabled),
        stanceAdjustments: 0, stanceReason: '' };
      (async () => {
        try {
          const { client, player, config, beforeBattle, schedule, executeBattle, enabled, wait } = await open();
          state.stage = player?.mainlineStage;
          state.reason = '挑战中';
          const result = await runStages(client, player, config, {
            allowMutate: true, signal, maxFailures, beforeBattle, schedule, executeBattle, enabled, wait,
            stanceAdjust,
            onStance(outcome) {
              if (outcome.changed) {
                state.stanceAdjustments += 1;
                state.stanceReason = `连败 ${outcome.failures} 次，已调整站位（第 ${state.stanceAdjustments} 次）`;
              } else state.stanceReason = `站位调整未完成：${outcome.error || outcome.reason || '未知原因'}`;
            },
            onLineupPhase({ phase }) {
              state.lineupPhase = phase;
              state.lineupRestorePending = phase === 'pending' || phase === 'conflict';
            },
            onBattle({ stage, won, wins, failures }) {
              if (won) player.mainlineStage = stage + 1;
              Object.assign(state, { stage: player.mainlineStage, wins, failures, reason: won ? `第 ${stage} 关胜利` : `第 ${stage} 关战败` });
            },
          });
          state.reason = result.reason;
        } catch (error) {
          state.reason = error.message;
          if (error.lineupRestorePending) {
            state.reason = error.lineupRecovery?.reason || error.lineupRestoreError?.message || error.message;
            state.lineupRestorePending = true;
            if (state.lineupPhase !== 'conflict') state.lineupPhase = 'pending';
          }
          if (!signal.aborted || state.lineupRestorePending) onError?.(error);
        } finally {
          if (signal.aborted && !state.lineupRestorePending) state.reason = signal.reason.message;
          controller = null;
          state.running = state.stopping = false;
        }
      })();
      return view();
    },
    stop(reason = '已手动停止') {
      if (controller) {
        state.stopping = true;
        controller.abort(new Error(reason));
      }
      return view();
    },
  };
}
