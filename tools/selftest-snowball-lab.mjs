import fs from 'node:fs';
import assert from 'node:assert/strict';
import {
  createBoard, setCreep, validateBoard, canMove, allMoves, maxFireCount, canUseIce,
  applyAction, rankOf, searchAll, solveOneRound, solveTwoRound, renderState,
  creepAt, creepInColumn, positionLabel, actionTitle, POWERS,
} from '../src/snowball-lab.mjs';
import { snowballLabPage } from '../src/snowball-lab-page.mjs';

let passed = 0;
function test(name, fn) {
  try { fn(); console.log('  ✓', name); passed++; }
  catch (e) { console.error('  ✗', name, '\n   ', e.stack); process.exitCode = 1; }
}

function scene() {
  let b = createBoard();
  b = setCreep(b, 0, 'normal', 10);
  b = setCreep(b, 7, 'normal', 20);
  b = setCreep(b, 13, 'boss', 30);
  b.team[0] = 4; b.team[1] = -4; b.ice = 1; b.fire = 1;
  return b;
}

console.log('走江踏浪布局分析器自测');

test('棋盘校验与战力档位', () => {
  const b = scene();
  assert.ok(validateBoard(b));
  assert.deepEqual(POWERS, [1, 2, 4, 8, 16, 32, 64, 128, 256, 512]);
  assert.equal(creepSizeOf(b.field[2]), 2);
});
function creepSizeOf(cell) { return cell.kind === 'boss' ? 2 : 1; }

test('大怪占两列、跨列命中', () => {
  const b = scene();
  const boss = b.field.find((c) => c.kind === 'boss');
  assert.equal(creepAt(b.field, 13), boss);
  assert.equal(creepAt(b.field, 14), boss);
  assert.ok(creepInColumn(boss, 3));
  assert.ok(creepInColumn(boss, 4));
  assert.ok(!creepInColumn(boss, 2));
});

test('火符只用于有邪祟的列；冰符受库存限制', () => {
  const b = scene();
  assert.equal(maxFireCount(b), 1);
  assert.equal(canUseIce(b), true);
  // scene 中邪祟占列 0、2、3、4；列 1 无邪祟
  assert.throws(() => applyAction(b, { from: 0, to: 5, fire: [1], ice: false }), /火焰符只能用于/);
});

test('移动与合成规则', () => {
  const b = createBoard();
  b.team[0] = 4; b.team[1] = 4; b.team[5] = -8;
  assert.equal(canMove(b, 0, 1), true, '同级同类可合成');
  assert.equal(canMove(b, 0, 5), true, '前进到空格合法（5 号位此时空）');
  assert.equal(canMove(b, 5, 2), true, '下排换列到空格合法');
  // 倒退到异类的过滤在 allMoves 里：from=5(下排,-8) → to=0(上排,4)
  b.team[0] = 8; // 让 0 号位成为异类，避免走到合成分支
  assert.equal(canMove(b, 5, 0), true, 'canMove 本身不设方向限制');
  assert.equal(allMoves(b).some((m) => m.from === 5 && m.to === 0), false, 'allMoves 过滤下排倒退到异类');
  assert.equal(allMoves(b).length > 0, true);
});

test('结算：击杀计分、推进、危险线判定', () => {
  let b = createBoard();
  b = setCreep(b, 10, 'normal', 3); // 第3行1列，血量低可被一击
  b.team[0] = 8;
  const res = applyAction(b, { from: 0, to: 5, fire: [], ice: false });
  assert.ok(res.kills >= 1);
  assert.ok(res.points >= 10);
  assert.equal(res.board.turn, 2);
  assert.equal(res.board.pending, true);
});

test('危险线越线失败（dead）', () => {
  let b = createBoard();
  b = setCreep(b, 29, 'normal', 100); // 已在危险线（25–29），结算时判定越线失败
  b.team[0] = 1; // 1 列伙伴打不到 5 列的怪
  const res = applyAction(b, { from: 0, to: 5, fire: [], ice: false });
  assert.equal(res.dead, true);
});

test('求解：searchAll 返回可行方案且评分有序', () => {
  const b = scene();
  const list = searchAll(b);
  assert.ok(list.length >= 1);
  for (let i = 1; i < list.length; i++) {
    // rank 字典序：前者不应劣于后者
    const a = list[0].rank, c = list[i].rank;
    let ge = true;
    for (let k = 0; k < a.length; k++) if (a[k] < c[k]) { ge = false; break; }
    assert.ok(ge, '首项 rank 应为最优');
  }
  assert.ok(solveOneRound(b));
  assert.ok(solveTwoRound(b, true));
});

test('两轮前瞻返回可渲染的动作与预览', () => {
  const b = scene();
  const sol = solveTwoRound(b, true);
  assert.ok(sol.action);
  assert.equal(typeof sol.next, 'boolean');
  const view = renderState(b, sol);
  assert.equal(view.cells.length, 30);
  assert.ok(view.title);
  assert.ok(view.arrow);
  assert.ok(positionLabel(10).startsWith('休息区'));
  assert.ok(actionTitle(b, sol.action));
});

test('页面工厂注入引擎与脚本语法', () => {
  const html = snowballLabPage();
  assert.ok(html.includes('function applyAction'), '内联引擎');
  assert.ok(html.includes('function solveTwoRound'), '内联求解器');
  assert.ok(!html.includes('__SNOWBALL_LAB_ENGINE__'), '占位符已替换');
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.equal(scripts.length, 2);
  for (const s of scripts) new Function(s);
});

test('服务端挂载 /snowball-lab 路由并从在线页链接', () => {

  const server = fs.readFileSync(new URL('../src/server.mjs', import.meta.url), 'utf8');
  assert.ok(server.includes("route === 'GET /snowball-lab'"), '路由已挂载');
  const online = fs.readFileSync(new URL('../src/snowball-page.html', import.meta.url), 'utf8');
  assert.ok(online.includes('/snowball-lab'), '在线页含入口链接');
});

console.log(`\n布局分析器自测 ${passed} 项通过`);
