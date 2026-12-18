// 走江踏浪 · 布局分析器（离线手填盘面 + 求解建议）。
// 规则引擎移植自 fk.zk288.cn「走江踏浪 · 布局计算器」，与游戏配置
// SnowBallPartnerCfg（战力 1~512、弹数 1/2/4）、SnowBallItemCfg（冰/火各 5 张）
// 及 SnowBallParamCfg（倍率 1/10、休息区解锁分数）一致。
// 本模块为纯计算：不连接游戏、不发送任何请求，仅用于离线推演与走法建议。
//
// 棋盘 30 格：0–24 为 5 行 × 5 列战场，25–29 为危险线；我方 13 格：
// 0–9 上阵区（上排 0–4、下排 5–9），10–12 休息区（按 slots 解锁 1~3 格）。
// 伙伴：正数 = 李追远（进攻），负数 = 秦璃（每回合对同列邪祟扣血）。

export const POWERS = [1, 2, 4, 8, 16, 32, 64, 128, 256, 512];
export const KIND_LABELS = { normal: '邪祟', boss: '大型邪祟', bottle: '血瓷瓶', scroll: '追远密卷' };
export const MULTIPLIERS = [1, 10];

// 棋子美术来自参考站 CDN（外链）；加载失败时 UI 会回退为文字，不影响计算。
const ART_BASE = 'https://cdn.zk288.cn/static/images/fk/wave/';
export const BOARD_ART = Object.fromEntries(
  ['flame', 'stones', 'sand', 'normal', 'boss', 'li', 'qin', 'bottle', 'scroll', 'fire', 'ice', 'hp', 'power', 'frozen', 'frozenBoss', 'drink']
    .map((name) => [name, ART_BASE + name + '.png'])
);

// 页面交互状态初值（参考站 UI 层依赖此常量）。
export const EMPTY_UI = {
  hint: null, alternative: null, altText: '', manual: false, source: -1,
  fire: [], ice: false, busy: false, sheet: '', error: '',
};

export function createBoard() {
  return {
    field: [], team: Array(13).fill(0), slots: 1, turn: 1, mult: 1,
    drink: -1, fire: 0, ice: 0, firesLeft: 5, icesLeft: 5, pending: false,
  };
}

export const isCreep = (cell) => cell.kind === 'normal' || cell.kind === 'boss';
export const creepSize = (cell) => (cell.kind === 'boss' ? 2 : 1);
export const creepInColumn = (cell, col) => cell.at % 5 === col || (cell.kind === 'boss' && cell.at % 5 + 1 === col);
export const creepAt = (field, at) => field.find((cell) => at >= cell.at && at < cell.at + creepSize(cell));
const inRange = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;

export function validateBoard(board) {
  if (!board || typeof board !== 'object') return false;
  if (!Array.isArray(board.field) || board.field.length > 30) return false;
  if (!Array.isArray(board.team) || board.team.length !== 13) return false;
  if (!inRange(board.slots, 1, 3) || !inRange(board.turn, 1, 1000000)) return false;
  if (!MULTIPLIERS.includes(board.mult)) return false;
  if (!inRange(board.drink, -1, 99999999)) return false;
  if (![board.fire, board.ice].every((v) => inRange(v, 0, 99999999))) return false;
  if (![board.firesLeft, board.icesLeft].every((v) => inRange(v, 0, 5))) return false;
  if (typeof board.pending !== 'boolean') return false;
  const taken = new Set();
  for (const cell of board.field) {
    if (!cell || !Object.prototype.hasOwnProperty.call(KIND_LABELS, cell.kind)) return false;
    if (!inRange(cell.at, 0, 29) || !inRange(cell.hp, 1, 99999999) || !inRange(cell.initial, cell.hp, 99999999)) return false;
    if (cell.at % 5 + creepSize(cell) > 5) return false;
    for (let i = cell.at; i < cell.at + creepSize(cell); i++) {
      if (taken.has(i)) return false;
      taken.add(i);
    }
  }
  return board.team.every((v, i) => v === 0 || (i < 10 + board.slots && Number.isInteger(v) && POWERS.includes(Math.abs(v))));
}

export function setCreep(board, at, kind, hp) {
  const existing = creepAt(board.field, at);
  const rest = board.field.filter((cell) => cell !== existing);
  let value = 1;
  if (kind) {
    if (kind === 'boss' && (at % 5 === 4 || creepAt(rest, at + 1))) throw new Error('大型邪祟需向右占两格，请选连续空格');
    if (!inRange(hp, 1, 99999999)) throw new Error('请填写 1 至 99999999 的血量');
    rest.push({ at, kind, hp, initial: existing && existing.kind === kind ? Math.max(existing.initial, hp) : hp });
    value = hp;
  }
  return Object.assign({}, board, { field: rest });
}

export function canMove(board, from, to) {
  const mover = board.team[from], target = board.team[to];
  if (!mover) return false;
  if (!inRange(from, 0, 9 + board.slots) || !inRange(to, 0, 9) || from === to) return false;
  if (mover === target) return Math.abs(mover) < 512;
  return from < 10 || !target;
}

export function allMoves(board) {
  const list = [];
  for (let from = 0; from < 10 + board.slots; from++) {
    for (let to = 0; to < 10; to++) {
      if (!canMove(board, from, to)) continue;
      if (from < 10 && from > to && board.team[to] && board.team[to] !== board.team[from]) continue;
      list.push({ from, to, fire: [], ice: false });
    }
  }
  return list;
}

export const maxFireCount = (board) => Math.min(board.firesLeft, Math.floor(board.fire / board.mult));
export const canUseIce = (board) => board.icesLeft > 0 && board.ice >= board.mult;

export function burnColumns(field, columns) {
  for (const col of columns) {
    if (!inRange(col, 0, 4) || !field.some((cell) => cell.hp > 0 && isCreep(cell) && creepInColumn(cell, col))) {
      throw new Error('火焰符只能用于仍有邪祟的列');
    }
    for (const cell of field) if (isCreep(cell) && creepInColumn(cell, col)) cell.hp = 0;
  }
}

/** 执行一步；preview 可选 Map，记录结算后每格剩余血量。返回 null 表示越线失败（由调用方判定 dead）。 */
export function applyAction(board, action, preview) {
  const { from, to, fire, ice } = action;
  if (!canMove(board, from, to)) throw new Error('请选择空格、可交换的伙伴或同级同类伙伴');
  if (board.drink >= 0 && board.drink < board.mult) throw new Error('饮料不足，请核对倍率和库存');
  if ((ice && !canUseIce(board)) || fire.length > maxFireCount(board)) throw new Error('符纸不足或本局次数已用完');

  const team = board.team.slice();
  const mover = team[from], target = team[to];
  team[to] = mover === target ? 2 * mover : mover;
  team[from] = mover === target ? 0 : target;

  const field = board.field.map((cell) => Object.assign({}, cell)).sort((a, b) => b.at - a.at);
  let collected = 0, lost = 0, kills = 0, points = 10, dead = false;
  burnColumns(field, fire);

  for (let round = 0; round < 4; round++) {
    for (let col = 0; col < 5; col++) {
      if (round === 0) {
        const qinDamage = Math.min(0, team[col]) + Math.min(0, team[col + 5]);
        if (qinDamage) for (const cell of field) if (cell.hp > 0 && isCreep(cell) && creepInColumn(cell, col)) cell.hp += qinDamage;
      }
      for (let row = col; row < 10; row += 5) {
        const power = team[row];
        if (power <= 0) continue;
        const hitTimes = power === 1 ? 1 : power < 8 ? 2 : 4;
        if (round >= hitTimes) continue;
        const victim = field.find((cell) => cell.hp > 0 && creepInColumn(cell, col));
        if (!victim) break;
        if (isCreep(victim)) victim.hp -= Math.ceil(power / hitTimes);
        else {
          victim.hp = 0;
          const slot = team.indexOf(0, 10);
          if (slot >= 10 && slot < 10 + board.slots) { team[slot] = victim.kind === 'bottle' ? -1 : 1; collected++; }
          else lost++;
        }
      }
    }
  }

  const nextField = [];
  for (const cell of field) {
    if (preview && isCreep(cell)) preview.set(cell.at, Math.max(0, cell.hp));
    if (cell.hp <= 0) { if (isCreep(cell)) { kills++; points += cell.initial; } continue; }
    if (!ice && isCreep(cell)) {
      if (cell.at >= 25) dead = true;
      else if (!creepAt(nextField, cell.at + 5) && !(creepSize(cell) !== 1 && creepAt(nextField, cell.at + 6))) cell.at += 5;
    }
    nextField.push(cell);
  }

  return {
    board: Object.assign({}, board, {
      team, field: nextField, turn: board.turn + 1, pending: true,
      drink: board.drink < 0 ? -1 : board.drink - board.mult,
      fire: board.fire - fire.length * board.mult, ice: board.ice - Number(ice) * board.mult,
      firesLeft: board.firesLeft - fire.length, icesLeft: board.icesLeft - Number(ice),
    }),
    dead, kills, points: points * board.mult, collected, lost,
  };
}

// ---- 求解 ----

const better = (a, b) => {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
};

export function rankOf(board, action) {
  const result = applyAction(board, action);
  if (result.dead) return null;
  const risk = result.board.field.filter((cell) => isCreep(cell) && cell.at >= 25);
  const rank = [
    -risk.length,
    -risk.reduce((sum, cell) => sum + cell.hp, 0),
    result.collected - result.lost,
    result.points,
    result.kills,
    Number(action.from >= 10),
    Number(board.team[action.from] === board.team[action.to]),
  ];
  return { action, result, rank };
}

const searchActions = (board, moves, fire, ice) => {
  const results = [];
  for (const move of moves) {
    const ranked = rankOf(board, Object.assign({}, move, { fire, ice }));
    if (ranked) results.push(ranked);
  }
  return results;
};

const pickBest = (list) => list.reduce((best, item) => (!best || better(item.rank, best.rank) ? item : best), undefined);

/** 所有可行方案，优先级：不用符 → 冰符 → 1~N 个火符组合（仅覆盖危险线威胁列）。 */
export function searchAll(board) {
  if (board.drink !== -1 && board.drink < board.mult) return [];
  const moves = allMoves(board);
  const plain = searchActions(board, moves, [], false);
  if (plain.length || !moves.length) return plain;
  const maxFire = maxFireCount(board);
  const withIce = canUseIce(board) ? searchActions(board, moves, [], true) : [];
  const threatCols = [0, 1, 2, 3, 4].filter((col) =>
    board.field.some((cell) => cell.at >= 25 && isCreep(cell) && creepInColumn(cell, col)));
  for (let count = 1; count <= Math.min(maxFire, threatCols.length); count++) {
    const results = [];
    for (let mask = 1; mask < 1 << threatCols.length; mask++) {
      const cols = threatCols.filter((_, i) => mask & (1 << i));
      if (cols.length !== count) continue;
      const redundant = cols.some((col, i) => !board.field.some((cell) =>
        isCreep(cell) && creepInColumn(cell, col) && !cols.slice(0, i).some((c) => creepInColumn(cell, c))));
      if (redundant) continue;
      results.push(...searchActions(board, moves, cols, false));
    }
    if (results.length) return results.concat(withIce);
    if (withIce.length) break;
  }
  return withIce;
}

/** 单轮最佳。 */
export function solveOneRound(board) {
  if (board.pending) return null;
  const best = pickBest(searchAll(board));
  return best ? { action: best.action, next: null } : null;
}

/** 两轮前瞻：在第一轮各候选中优先选「下一轮还能不靠符守住」的方案。 */
export function solveTwoRound(board, withNext = true) {
  const list = searchAll(board);
  const best = pickBest(list);
  if (!best) return null;
  if (!withNext || (board.drink !== -1 && board.drink < 2 * board.mult)) return { action: best.action, next: null };
  const cache = new Map();
  let chosen = null, chosenScore = [], bestAlsoSafe = false;
  for (const item of list) {
    const nextBoard = item.result.board;
    const key = nextBoard.team.join(',') + '|' + nextBoard.field.map((c) => `${c.at}:${c.hp}:${c.kind}`).join(',');
    let nextRank = cache.get(key);
    if (!nextRank) {
      const nextBest = pickBest(searchAll(nextBoard));
      nextRank = nextBest ? [1].concat(nextBest.rank) : [0, 0, 0, 0, 0, 0, 0, 0];
      cache.set(key, nextRank);
    }
    if (item === best) bestAlsoSafe = !!nextRank[0];
    const score = [nextRank[0], -(item.action.fire.length + Number(item.action.ice)), item.rank[2],
      nextRank[1], nextRank[2], item.rank[3] + nextRank[4]].concat(item.rank);
    if (!chosen || better(score, chosenScore)) { chosenScore = score; chosen = { action: item.action, next: !!nextRank[0] }; }
  }
  if (chosen && chosen.next && !bestAlsoSafe) chosen.replacesDeadEnd = true;
  return chosen;
}

export function positionLabel(index) {
  if (index >= 10) return '休息区' + (index - 9);
  return (index < 5 ? '上排' : '下排') + (index % 5 + 1) + '列';
}

export function actionTitle(board, action) {
  const mover = board.team[action.from] > 0 ? '李追远' : '秦璃';
  const target = board.team[action.to];
  const verb = target ? (target === board.team[action.from] ? '合成' : '交换') : (action.from >= 10 ? '上阵' : '移动');
  const parts = [];
  if (action.fire.length) parts.push('烧第' + action.fire.map((c) => c + 1).join('、') + '列');
  if (action.ice) parts.push('冰冻');
  parts.push(positionLabel(action.from) + ' ' + mover + ' · ' + verb + ' → ' + positionLabel(action.to));
  return parts.join(' → ');
}

/** 渲染一步之后的盘面预览：每格剩余血量、危险、信物、箭头位置等。 */
export function renderState(board, hint, originFrom, originFire, originIce) {
  const action = hint ? hint.action : null;
  const from = action ? action.from : (originFrom === undefined ? -1 : originFrom);
  const to = action ? action.to : -1;
  const iceOn = action ? !!action.ice : !!originIce;
  const fireCols = action ? action.fire : (originFire || []);
  const preview = new Map();
  const result = action ? applyAction(board, action, preview) : null;
  const cells = Array.from({ length: 30 }, (_, at) => {
    const cell = creepAt(board.field, at);
    const col = at % 5;
    const left = preview.get(at);
    const isBoss = !!cell && cell.kind === 'boss';
    const above = !cell && at < 25 ? creepAt(board.field, at + 5) : undefined;
    const compact = !!above && above.kind === 'boss' && !creepAt(board.field, above.at - 5) && !creepAt(board.field, above.at - 4);
    const below = at >= 5 && at < 25 ? creepAt(board.field, at + 5) : undefined;
    const headSide = (() => {
      if (!below || below.kind !== 'boss') return '';
      if (creepAt(board.field, below.at - 5) || creepAt(board.field, below.at - 4)) return '';
      return below.at === at + 5 ? 'head-left' : 'head-right';
    })();
    const bossCompact = isBoss && at >= 5 && (creepAt(board.field, at - 5) || creepAt(board.field, at - 4));
    return {
      at,
      prediction: left === undefined || left === (cell ? cell.hp : undefined) ? '' : left === 0 ? '击杀' : '剩' + left,
      kind: cell ? cell.kind : '',
      sprite: iceOn && !!cell && isCreep(cell) ? (isBoss ? 'frozenBoss' : 'frozen') : (cell ? cell.kind : ''),
      compact: bossCompact ? true : compact,
      range: isBoss ? `${col + 1}、${col + 2}列` : `${col + 1}列`,
      row: Math.floor(at / 5) + 1,
      leftFire: fireCols.includes(col), rightFire: isBoss && fireCols.includes(col + 1),
      label: cell ? KIND_LABELS[cell.kind] : '', value: cell && isCreep(cell) ? String(cell.hp) : '',
      tail: !!cell && cell.at !== at, headSide,
      danger: !!cell && isCreep(cell) && at >= 25,
      marked: iceOn ? !!cell && isCreep(cell) : fireCols.includes(col) || (!!cell && fireCols.some((c) => creepInColumn(cell, c))),
    };
  });
  const teamCells = board.team.slice(0, 10 + board.slots).map((value, i) => ({
    i, label: value > 0 ? '李追远' : value < 0 ? '秦璃' : '空位', power: Math.abs(value),
    position: positionLabel(i), color: value > 0 ? 'li' : value < 0 ? 'qin' : '',
    mark: i === from ? 'origin' : i === to ? 'dest' : '',
  }));
  const colText = action ? Array.from(new Set([...(from < 10 ? [from % 5] : []), to % 5, ...fireCols])).sort().map((c) => c + 1).join('、') : '';
  const creeps = result ? result.board.field.filter(isCreep) : [];
  const risk = creeps.filter((cell) => cell.at >= 25);
  const summary = result ? `第${colText}列 · 击杀 ${result.kills} 只` + (result.collected ? ` · 获得伙伴 ${result.collected}` : '') + (result.lost ? ` · 休息区已满，错过 ${result.lost} 名伙伴` : '') : '';
  const forecast = result ? (risk.length ? '下轮危险线 ' + risk.map((cell) => cells[cell.at].range + '剩' + cell.hp + '血').join('，')
    : creeps.length ? '下轮危险线暂无邪祟' : '已录入邪祟全部清除') : '';
  const nextTip = result && result.board.drink >= 0 && result.board.drink < result.board.mult ? '下轮饮料不足，请先补充'
    : hint && hint.next === true ? '现有棋面下轮也能无符守住'
    : hint && hint.next === false ? '下轮暂无无符解，留意补给' : '';
  return {
    cells, arrow: action && result && !result.dead ? buildArrow(from, to, !!board.team[to]) : null,
    topBoss: board.field.some((cell) => cell.kind === 'boss' && cell.at < 5),
    front: teamCells.slice(0, 10), reserve: teamCells.slice(10),
    summary, forecast, title: action ? actionTitle(board, action) : '',
    danger: board.field.filter((cell) => isCreep(cell) && cell.at >= 25).length, next: nextTip,
  };
}

export function buildArrow(from, to, isCombine) {
  const fx = from >= 10 ? from - 10 + 1.2 : from % 5 + 0.5;
  const fy = Math.floor(from / 5) + (from >= 10 ? 0.5 : 0.4);
  const dx = to % 5 + 0.5 - fx;
  const dy = (Math.floor(to / 5) + 0.4 - fy) * 0.96;
  const len = Math.hypot(dx, dy) || 1;
  const tail = Math.min(from >= 10 ? 0.34 : 0.25, 0.16 * len);
  const head = Math.min(isCombine && dy < 0 ? 0.19 : 0.36, 0.19 * len);
  return { left: (fx + tail * dx / len) * 20, top: (fy + tail * dy / len / 0.96) * 100 / 3,
    width: (len - tail - head) * 20, angle: 180 * Math.atan2(dy, dx) / Math.PI };
}
