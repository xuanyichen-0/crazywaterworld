import { runStages } from './stages.mjs';
import { runTrialStages } from './trials.mjs';
import { selectedSavedLineup } from './lineup-execution.mjs';

export const ROTATION_MAX_LINEUPS = 8;
export const ROTATION_MAX_PER_LINEUP = 500;
export const ROTATION_MAX_TOTAL = 500;
export const ROTATION_MAX_ROUNDS = 10;
export const ROTATION_MODES = ['mainline', 'trial'];

function normalizedMode(value) {
  const mode = value === undefined || value === null || value === '' ? 'mainline' : value;
  if (!ROTATION_MODES.includes(mode)) throw new Error('请选择主线推关或试炼副本');
  return mode;
}

function normalizedRounds(value) {
  const rounds = value === undefined || value === null || value === '' ? 1 : Number(value);
  if (!Number.isSafeInteger(rounds) || rounds < 1 || rounds > ROTATION_MAX_ROUNDS) {
    throw new Error(`挑战轮次须为 1–${ROTATION_MAX_ROUNDS} 的整数`);
  }
  return rounds;
}

function normalizedRaid(payload, config, mode) {
  if (mode !== 'trial') return { raidId: null, raidName: '' };
  const raidId = Number(payload.raidId);
  const raid = (config?.tables?.TrialRaidCfg?.data ?? []).find(row => row.raidId === raidId);
  if (!raid) throw new Error('请选择有效的试炼副本');
  return { raidId: raid.raidId, raidName: raid.title || `副本 ${raid.raidId}` };
}

// The plan is validated against the account's saved presets at the moment the
// run starts. Deleted presets and duplicate entries can never reach a battle.
export function normalizeRotationPlan(payload, settings, config) {
  if (!payload || !Array.isArray(payload.steps)) throw new Error('请先添加要轮换的阵容');
  if (payload.steps.length < 1 || payload.steps.length > ROTATION_MAX_LINEUPS) {
    throw new Error(`一轮请选择 1–${ROTATION_MAX_LINEUPS} 套阵容`);
  }
  const mode = normalizedMode(payload.mode);
  const rounds = normalizedRounds(payload.rounds);
  const { raidId, raidName } = normalizedRaid(payload, config, mode);
  const used = new Set();
  let perRoundBattles = 0;
  const steps = payload.steps.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`第 ${index + 1} 套阵容配置无效`);
    const preset = selectedSavedLineup(settings, { presetId: entry.lineupId });
    if (!preset) throw new Error(`第 ${index + 1} 套请选择已保存的阵容`);
    if (used.has(preset.id)) throw new Error(`阵容「${preset.name}」重复，请合并后设置挑战次数`);
    if (!Number.isSafeInteger(entry.count) || entry.count < 1 || entry.count > ROTATION_MAX_PER_LINEUP) {
      throw new Error(`阵容「${preset.name}」的挑战次数须为 1–${ROTATION_MAX_PER_LINEUP} 的整数`);
    }
    used.add(preset.id);
    perRoundBattles += entry.count;
    return { lineupId: preset.id, name: preset.name, count: entry.count };
  });
  if (perRoundBattles > ROTATION_MAX_TOTAL) {
    throw new Error(`每轮最多挑战 ${ROTATION_MAX_TOTAL} 次，当前为 ${perRoundBattles} 次`);
  }
  return { mode, raidId, raidName, rounds, steps, perRoundBattles, totalBattles: perRoundBattles * rounds };
}

function idleState() {
  return {
    running: false, stopping: false, reason: '尚未开启', mode: 'mainline', raidId: null, raidName: '',
    round: 0, rounds: 1, perRoundBattles: 0, activeIndex: -1,
    steps: [], totalBattles: 0, completedBattles: 0, wins: 0, failures: 0,
    startedAt: null, finishedAt: null, lineupPhase: 'idle', lineupRestorePending: false,
  };
}

// One finite background run per account. Each battle goes through the same
// account queue and lineup executor as a manual mainline or trial run, so the
// temporary formation is restored before the next lineup's batch begins.
export function createLineupRotationTask() {
  let controller = null;
  let state = idleState();
  const view = () => ({ ...state, steps: state.steps.map(step => ({ ...step })) });
  return {
    view,
    lineupRestored() {
      if (state.lineupRestorePending) {
        state.lineupPhase = 'idle';
        state.lineupRestorePending = false;
        state.reason = '阵容核对已完成，可重新开启轮换挑战';
      }
      return view();
    },
    start(plan, open, onError, onProgress = () => {}) {
      if (controller) throw new Error('这个账号已经开启了轮换挑战');
      if (!plan?.steps?.length || !Number.isSafeInteger(plan.totalBattles)) throw new Error('轮换计划无效');
      const mode = plan.mode === 'trial' ? 'trial' : 'mainline';
      const rounds = Number.isSafeInteger(plan.rounds) && plan.rounds >= 1 ? plan.rounds : 1;
      controller = new AbortController();
      const { signal } = controller;
      state = {
        ...idleState(), running: true, reason: '正在准备', mode, raidId: plan.raidId ?? null,
        raidName: plan.raidName ?? '', rounds,
        perRoundBattles: plan.perRoundBattles ?? plan.totalBattles, totalBattles: plan.totalBattles,
        startedAt: Date.now(),
        steps: plan.steps.map(step => ({ ...step, battles: 0, roundBattles: 0, wins: 0, failures: 0,
          status: 'pending', reason: '等待执行' })),
      };
      (async () => {
        try {
          const { client, player, config, schedule, makeExecutor, enabled, wait, beforeBattle } = await open();
          roundsLoop:
          for (let round = 1; round <= rounds; round++) {
            signal.throwIfAborted();
            state.round = round;
            for (const step of state.steps) {
              step.roundBattles = 0;
              step.status = 'pending';
              step.reason = '等待执行';
            }
            state.reason = `第 ${round}/${rounds} 轮开始`;
            onProgress({ type: 'round-start', round, rounds });
            for (let index = 0; index < state.steps.length; index++) {
              signal.throwIfAborted();
              const step = state.steps[index];
              state.activeIndex = index;
              step.status = 'running';
              step.reason = '正在准备阵容';
              state.reason = `第 ${round}/${rounds} 轮 · 正在执行 ${index + 1}/${state.steps.length}：${step.name}`;
              onProgress({ type: 'step-start', step: { ...step }, index, round });
              const options = {
                allowMutate: true, maxBattles: step.count, maxFailures: step.count,
                signal, wait, enabled, schedule, beforeBattle,
                executeBattle: makeExecutor(step.lineupId),
                onLineupPhase({ phase }) {
                  state.lineupPhase = phase;
                  state.lineupRestorePending = phase === 'pending' || phase === 'conflict';
                },
                onBattle(info) {
                  const stage = info.level ?? info.stage;
                  const won = info.won === true;
                  if (won && mode === 'mainline') player.mainlineStage = stage + 1;
                  step.battles++;
                  step.roundBattles++;
                  step.wins += won ? 1 : 0;
                  step.failures += won ? 0 : 1;
                  state.completedBattles++;
                  state.wins += won ? 1 : 0;
                  state.failures += won ? 0 : 1;
                  step.reason = `第 ${stage} 关${won ? '胜利' : '未通关'} · 本轮 ${step.roundBattles}/${step.count} 次`;
                  state.reason = `第 ${round}/${rounds} 轮 · ${step.name}：${step.reason}`;
                  onProgress({ type: 'battle', step: { ...step }, index, round, stage, won });
                },
              };
              const result = mode === 'trial'
                ? await runTrialStages(client, player, config, plan.raidId, options)
                : await runStages(client, player, config, options);
              step.reason = result.reason;
              if (step.roundBattles !== step.count) {
                step.status = 'stopped';
                state.reason = `${step.name}提前结束：${result.reason}`;
                break roundsLoop;
              }
              step.status = 'done';
              state.reason = `${step.name}本轮已完成 ${step.count} 次挑战`;
              onProgress({ type: 'step-done', step: { ...step }, index, round });
            }
          }
          if (state.steps.every(step => step.status === 'done')) {
            state.reason = `全部完成：${rounds} 轮 × ${state.perRoundBattles} 次 = ${state.completedBattles} 次，胜 ${state.wins} 次，负 ${state.failures} 次`;
          }
        } catch (error) {
          const step = state.steps[state.activeIndex];
          if (step && step.status === 'running') {
            step.status = signal.aborted ? 'stopped' : 'error';
            step.reason = error.message;
          }
          state.reason = error.message;
          if (error.lineupRestorePending) {
            state.reason = error.lineupRecovery?.reason || error.lineupRestoreError?.message || error.message;
            state.lineupRestorePending = true;
            if (state.lineupPhase !== 'conflict') state.lineupPhase = 'pending';
          }
          if (!signal.aborted || state.lineupRestorePending) onError?.(error);
        } finally {
          if (signal.aborted && !state.lineupRestorePending) state.reason = signal.reason?.message || '轮换挑战已停止';
          controller = null;
          state.running = state.stopping = false;
          state.activeIndex = -1;
          state.finishedAt = Date.now();
          onProgress({ type: 'finished', state: view() });
        }
      })();
      return view();
    },
    stop(reason = '已手动停止轮换') {
      if (controller) {
        state.stopping = true;
        state.reason = '正在停止，等待当前战报与阵容恢复';
        controller.abort(new Error(reason));
      }
      return view();
    },
  };
}
