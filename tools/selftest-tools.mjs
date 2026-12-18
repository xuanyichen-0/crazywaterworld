import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { toolsPage } from '../src/tools.mjs';
import { renderVersionedPage } from '../src/console-version.mjs';
import * as T from '../src/tools-calc.mjs';

const D = T.TOOLS_DATA;

// ---- 数据完整性 ----
assert.equal(Object.keys(D.supply.shapes).length, 44, '44 种补给形状');
assert.equal(Object.keys(D.supply.traitWeights).length, 18, '18 条高级属性');
assert.equal(D.supply.stars.length, 8, '超凡5星~传说3星共 8 档');
assert.equal(D.supply.heroes.length, 38, '可选英雄 38 名');
assert.equal(Object.keys(D.supply.order).length, 37, '37 名英雄有推荐词条');
assert.equal(D.star.frag.length, 50);
assert.equal(D.star.frag.reduce((a, b) => a + b, 0), 3120);
assert.equal(D.star.screw.reduce((a, b) => a + b, 0), 800);
assert.equal(D.weapon.legend.length, 101);
assert.equal(D.weapon.t3.mid.length, 101);
assert.equal(D.heroExp.length, 500);
assert.equal(D.heroExp[0][1], 200);
assert.equal(D.heroExp[499][1], 30000000);
assert.deepEqual(D.collection.shards.normal, [25, 60, 125, 240, 300]);
assert.equal(D.collection.exp.normal.length, 199);
assert.equal(D.collection.exp.super.length, 199);
assert.equal(D.collection.badge.length, 99);
assert.equal(D.seastar.beasts.length, 6);
assert.equal(D.season.seasons.length, 6);
assert.equal(Object.keys(D.season.rewards).length, 32);
assert.equal(D.weekly.DAYS.length, 7);
assert.equal(D.homeland.pieces.length, 156);
assert.equal(D.tech.ROOMS.length, 6);
assert.equal(D.tech.TECH_ROWS.length, 20);
assert.equal(D.agri.ROWS.length, 16);
assert.equal(D.stage.length, 21);
assert.equal(D.supplyRef.chain.length, 10);
assert.equal(D.supplyRef.composeGold.length, 9);

// ---- 补给拼图求解器 ----
function assertValidLayout(res, inv, opts = {}) {
  const rows = opts.rows || 6, cols = opts.cols || 6;
  const blocked = new Set((opts.blocked || []).map(b => b[0] + ',' + b[1]));
  const used = new Set();
  let cells = 0;
  for (const it of res.layout) {
    const shape = D.supply.shapes[it.name];
    assert.ok(shape, '形状存在: ' + it.name);
    assert.equal(it.cells.length, shape.length, '占格数与形状一致');
    // 每个格子都必须能平移回原形状
    const minX = Math.min(...it.cells.map(c => c[0])), minY = Math.min(...it.cells.map(c => c[1]));
    const norm = it.cells.map(c => [c[0] - minX, c[1] - minY]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const orig = shape.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    assert.deepEqual(norm, orig, '摆放与形状一致（不旋转）');
    for (const [x, y] of it.cells) {
      assert.ok(x >= 0 && x < cols && y >= 0 && y < rows, '在盘面内');
      const k = x + ',' + y;
      assert.ok(!blocked.has(k), '不覆盖禁用格');
      assert.ok(!used.has(k), '不重叠');
      used.add(k); cells++;
    }
  }
  assert.equal(cells, res.cellsUsed, 'cellsUsed 一致');
  assert.ok(res.layout.length <= (opts.cap || 12), '不超过件数上限');
  // 已摆放的件数不超过库存
  const have = {};
  for (const trait of Object.keys(inv)) for (const star of Object.keys(inv[trait])) for (const shape of Object.keys(inv[trait][star])) {
    const k = trait + '|' + star + '|' + shape;
    have[k] = (have[k] || 0) + inv[trait][star][shape];
  }
  const usedInv = {};
  for (const it of res.layout) { const k = it.trait + '|' + it.star + '|' + it.name; usedInv[k] = (usedInv[k] || 0) + 1; }
  for (const k of Object.keys(usedInv)) assert.ok(usedInv[k] <= (have[k] || 0), '用量不超过库存: ' + k);
}

// 12 个直三格正好铺满 6×6
let res = T.supplyPuzzle({ inv: { 压制: { 超凡5星: { 恶魔手雷: 12 } } }, timeLimit: 1500 });
assert.equal(res.layout.length, 12, '12 个直三格铺满盘面');
assert.equal(res.cellsUsed, 36);
assert.equal(res.dropped.length, 0);
assertValidLayout(res, { 压制: { 超凡5星: { 恶魔手雷: 12 } } });

// 混合 4 格件与传说显示名、推荐词条加权
const inv = { 威慑: { 超凡5星: { 恶魔手雷: 1 }, 超凡4星: { 恶魔头盔: 2 }, 传说3星: { 恶魔头盔: 1 } }, 压制: { 超凡4星: { 彩虹派: 2 } } };
res = T.supplyPuzzle({ inv, heroName: '大嘴山姆', timeLimit: 1500 });
assertValidLayout(res, inv);
assert.equal(res.layout.length, 6, '6 件全部放下');
assert.equal(res.cellsUsed, 3 + 4 * 5);
assert.equal(res.score, (800 + 150) + (700 + 150) * 2 + (100 + 150) + (700 + 5) * 2, '星级×100 + 英雄推荐加权');
assert.ok(res.picks.some(p => p.trait === '威慑' && p.n === 4));

// 超过 12 件上限时只保留高权重
const many = { 压制: { 超凡4星: { 恶魔头盔: 6, 异形冲锋枪: 4 }, 传说3星: { 恶魔头盔: 6 } } };
res = T.supplyPuzzle({ inv: many, timeLimit: 1200 });
assertValidLayout(res, many);
assert.ok(res.layout.length <= 12 && res.dropped.length > 0, '超上限时丢弃低优先级件');
assert.ok(res.layout.every(it => it.star === '超凡4星'), '高星级优先保留');

// 禁用格：不允许覆盖
res = T.supplyPuzzle({ inv: { 压制: { 超凡5星: { 恶魔手雷: 12 } } }, blocked: [[0, 0], [5, 5]], timeLimit: 1200 });
assertValidLayout(res, { 压制: { 超凡5星: { 恶魔手雷: 12 } } }, { blocked: [[0, 0], [5, 5]] });
assert.equal(res.cap, 11, '禁用 2 格后上限 11 件');

// 空库存
res = T.supplyPuzzle({ inv: {}, timeLimit: 500 });
assert.equal(res.layout.length, 0);

// 词条推荐与计分
assert.deepEqual(T.supplyRecTraits('大嘴山姆'), ['威慑', '抗性增强', '护甲增强', '竞技减伤', '固伤减少', '生命']);
assert.equal(T.supplyTraitScore('威慑', '大嘴山姆'), 10);
assert.equal(T.supplyTraitScore('压制', '大嘴山姆'), 5);
assert.equal(T.supplyTraitScore('压制', ''), 10);
assert.equal(T.supplyTraitScore('技能强度', ''), 5, '权重 4 最低按 5 计');

// 英雄推荐加权必须真正影响摆法：低一星的推荐词条可反超高一星的非推荐词条
const heroInv = { 威慑: { 超凡4星: { 恶魔手雷: 1 } }, 压制: { 超凡5星: { 恶魔手雷: 1 } } };
const plain = T.supplyPuzzle({ inv: heroInv, timeLimit: 800 });
const boosted = T.supplyPuzzle({ inv: heroInv, heroName: '大嘴山姆', timeLimit: 800 });
const diff = r => r.layout.find(x => x.trait === '威慑').score - r.layout.find(x => x.trait === '压制').score;
assert.ok(diff(plain) < 0, '未选英雄时高星级胜出');
assert.ok(diff(boosted) > 0, '选英雄后推荐词条反超星级');
assert.equal(plain.heroRecommendation, null, '未选英雄不返回推荐信息');
assert.deepEqual(boosted.heroRecommendation.traits.map(x => x.trait), T.supplyRecTraits('大嘴山姆'));
assert.ok(boosted.layout.some(it => it.rank === 0), '命中第 1 推荐带 rank');
assert.ok(T.supplyHeroTraitWeight('威慑', '大嘴山姆') > T.supplyHeroTraitWeight('压制', '大嘴山姆'));
assert.equal(T.supplyHeroTraitWeight('压制', ''), 10, '未选英雄退回通用权重');
assert.equal(T.supplyHeroTraitWeight('威慑', '大嘴山姆', 0), 10, '强度 0 关闭加权');

// ---- 补给合成与生产 ----
let plan = T.supplyComposePlan({ counts: [10, 0, 0, 0, 0, 0, 0, 0, 0, 0], targetIndex: 2 });
assert.equal(plan.made, 1);
assert.equal(plan.gold, 3 * 1200 + 2500);
assert.deepEqual(plan.leftovers.map(x => x.count), [1, 0, 1, 0, 0, 0, 0, 0, 0, 0]);
plan = T.supplyComposePlan({ counts: [0, 0, 0, 0, 0, 0, 0, 0, 3, 3], targetIndex: 9 });
assert.equal(plan.made, 4, '3 件超凡4星 + 3 件超凡5星 → 4 件超凡5星');
assert.equal(plan.gold, 100000);
assert.equal(plan.reroll, 1, '超凡5星 3 合 1 重铸次数');
assert.equal(plan.rerollGold, 100000);
plan = T.supplyComposePlan({ counts: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], targetIndex: 9 });
assert.equal(plan.made, 0);

let prod = T.supplyProductionPlan({ shards: { 稀有: 100 }, bags: {} });
assert.equal(prod.progress, 100);
assert.equal(prod.normal, 1);
assert.equal(prod.senior, 0);
assert.equal(prod.restProgress, 0);
assert.ok(Math.abs(prod.pieces['史诗4星'] - 0.96) < 1e-9);
assert.ok(Math.abs(prod.pieces['传说3星'] - 0.42) < 1e-9);
assert.ok(Math.abs(prod.points - 19.8) < 1e-9, '普通生产期望 19.8 分');
prod = T.supplyProductionPlan({ shards: { 传说: 1000 }, bags: {} });
assert.equal(prod.usedShards, 800, '碎片周上限 800 片');
assert.equal(prod.progress, 8000);
assert.equal(prod.normal, 80);
assert.equal(prod.senior, 8);
assert.ok(Math.abs(prod.points - (80 * 19.8 + 8 * 270)) < 1e-6, '高级生产期望 270 分');
prod = T.supplyProductionPlan({ shards: {}, bags: { 普通: 1, 传说: 1 } });
assert.equal(prod.progress, 5 + 80, '垃圾袋不占碎片额度');
assert.equal(prod.usedShards, 0);

// ---- 英雄升星 ----
let star = T.calcStarUp(0, 50);
assert.equal(star.totalFrag, 3120);
assert.equal(star.totalScrew, 800);
assert.equal(star.steps.length, 50);
assert.equal(star.steps[0].from, '0星-0');
assert.equal(star.steps[49].to, '10星');
assert.equal(T.starLevelIndex('10星'), 50);
assert.equal(T.starLevelIndex('3星-2'), 17);
assert.equal(T.calcStarUp(50, 50).error, '目标与当前等级相同');
assert.ok(T.calcStarUp(30, 10).error);

// ---- 专武 ----
let wp = T.calcWeaponLegend(0, 100);
assert.deepEqual([wp.basic, wp.mid, wp.high, wp.levels], [2290, 2265, 6825, 100]);
wp = T.calcWeaponLegend(20, 21);
assert.deepEqual([wp.basic, wp.mid, wp.high], [0, 70, 0]);
wp = T.calcWeaponT3(0, 100);
assert.deepEqual([wp.mid, wp.high, wp.special], [755, 900, 3400]);
assert.ok(T.calcWeaponLegend(50, 50).error);

// ---- 英雄经验 ----
const totalExp = D.heroExp.reduce((s, r) => s + r[1], 0);
let he = T.calcHeroExp(1, 500);
assert.equal(he.need, totalExp - 200);
assert.equal(he.sum, totalExp - 200);
assert.equal(he.total, totalExp);
assert.equal(he.percent, 100);
he = T.calcHeroExp(2, 3);
assert.equal(he.need, 300);
assert.equal(T.calcHeroExp(1, 2).need, 300);
assert.equal(T.calcHeroExp(1, 500).need, D.heroExp.slice(1).reduce((s, r) => s + r[1], 0), '1→500 逐级累加与总表减 200 一致');
assert.equal(T.fmtExp(1501550600), '15.02 亿');
assert.ok(T.calcHeroExp(10, 5).error);

// ---- 伤害计算 ----
let rep = T.damageReport({ tab: 'pa', ignore: 0, values: JSON.parse(JSON.stringify(T.DAMAGE_INITIAL)) });
assert.equal(rep.dmgText, '114,243');
assert.equal(rep.kills, '10');
assert.equal(rep.margins[0].label, '攻击 +10%');
assert.equal(rep.steps.length, 5);
assert.equal(rep.steps[1].cls, 'flat');
const core = T.damageCore({ mode: 'phys', atk: 1000, inc: 50, red: 75, pierce: 0, armor: 0, hit: 100, dodge: 0, crit: 0, critRes: 0, hp: 10000, spd: 0, ignore: 0, frost: 'none' });
assert.ok(Math.abs(core.c1 - 0.75) < 1e-12);
const coreCap = T.damageCore({ mode: 'phys', atk: 1000, inc: 0, red: 100, pierce: 0, armor: 0, hit: 100, dodge: 0, crit: 120, critRes: 0, hp: 10000, spd: 1.5, ignore: 0, frost: 'e5' });
assert.equal(coreCap.c1, 0.25, '减伤上限 75%');
assert.equal(coreCap.netCrit, 120);
assert.equal(coreCap.critMul, 2.2, '暴击溢出等额转倍率');
assert.equal(coreCap.frostHit, 'cap');
assert.equal(coreCap.spdEff, 0.65);
const skillDef = T.damageReport({ tab: 'ed', ignore: 0, values: JSON.parse(JSON.stringify(T.DAMAGE_INITIAL)) });
assert.equal(skillDef.isDef, true);
assert.equal(skillDef.resultLabel, '单次承受能量伤害');
assert.equal(skillDef.steps.length, 4, '能量伤害无命中乘区');

// ---- 硅晶 ----
let si = T.simulateSilicon({ crystal: { primary: 100 }, tierIndex: 0, score: 0, activityScore: 0 });
assert.equal(si.finalScore, 121);
assert.equal(si.curTierText, '第4档(80)');
assert.equal(si.tierProgress, 41);
assert.deepEqual(si.pReward, { primary: 1, middle: 2, high: 0, quality: 0, special: 0 });
assert.equal(si.details.at(-1), '积分池耗尽，推演结束。');
assert.ok(T.simulateSilicon({ crystal: {} }).error);
si = T.simulateSilicon({ crystal: { middle: 800 }, tierIndex: 0, score: 0, activityScore: 0 });
assert.ok(si.finalScore > 8000, '大量积分触发达标轮次反哺');
assert.ok(si.rReward.middle > 0 || si.rReward.highAlloy > 0);

// ---- 海兽升星 ----
let ss = T.calcSeastar({ fromStar: 0, toStar: 5, stone: 0, red: 0, orange: 0, purple: 0 });
assert.equal(ss.totalStones, 31);
assert.equal(ss.totalExp, 7750);
assert.equal(ss.needStones, 31);
assert.equal(ss.needRed, 31 * 1200);
ss = T.calcSeastar({ fromStar: 0, toStar: 5, stone: 3, red: 100, orange: 0, purple: 0 });
assert.equal(ss.folded, 3);
assert.equal(ss.needStones, 28);
assert.equal(ss.needRed, Math.ceil((31 - (3 + 100 / 1200)) * 1200 - 1e-9));
ss = T.calcSeastar({ fromStar: 3, toStar: 2 });
assert.ok(ss.error);

// ---- 装备合成 ----
let eq = T.calcEquip({ inputs: [{ mat: 100, univ: 0 }, { mat: 0, univ: 0 }, { mat: 0, univ: 0 }, { mat: 0, univ: 0 }], targetIndex: 1 });
assert.equal(eq.count, 0);
assert.equal(eq.leftovers[0].val, 20);
assert.equal(eq.leftovers[1].val, 20);
eq = T.calcEquip({ inputs: [{ mat: 0, univ: 0 }, { mat: 160, univ: 0 }, { mat: 0, univ: 0 }, { mat: 0, univ: 0 }], targetIndex: 1 });
assert.equal(eq.count, 1);
assert.equal(eq.targetName, '紫色');
eq = T.calcEquip({ inputs: [{ mat: 0, univ: 0 }, { mat: 0, univ: 0 }, { mat: 0, univ: 0 }, { mat: 800, univ: 0 }], targetIndex: 3 });
assert.equal(eq.count, 1);
assert.equal(eq.emoji, '🟥');

// ---- 藏品 ----
let col = T.calcCollection({ quality: '传说', starFrom: 0, starTo: 5, setFrom: 1, setTo: 2, masterFrom: 1, masterTo: 2, revSetFrom: 1, revMasterFrom: 1, revStarFrom: 0, expStock: 0, badgeStock: 0, shardStock: 25 });
assert.equal(col.shardNeed, 750);
assert.equal(col.expNeed, 370);
assert.equal(col.badgeNeed, 5);
assert.equal(col.shardResult.node, 1, '25 碎片可从 0星 升到 1星');
assert.equal(col.shardResult.remaining, 0);
col = T.calcCollection({ quality: '超凡', starFrom: 0, starTo: 1, setFrom: 1, setTo: 2, masterFrom: 1, masterTo: 1, revSetFrom: 1, revMasterFrom: 1, revStarFrom: 0, expStock: 930, badgeStock: 0, shardStock: 0 });
assert.equal(col.expNeed, 930, '超凡藏品 1→2 级经验');
assert.equal(col.expResult.level, 2);
assert.equal(col.expResult.remaining, 0);

// ---- 赛季进度 ----
let se = T.calcSeason({ seasonIndex: 3, weekIndex: 1, prizeIndex: 0, days: '2', hours: '5', selectedDay: 0 });
assert.equal(se.dayInRound, 5);
assert.equal(se.weekNum, 1);
assert.equal(se.seasonDay, 5);
assert.equal(se.roundType, '幸运转盘');
assert.equal(se.theme, '梦游超人（幸运转盘）');
assert.equal(se.totalDays, 49);
assert.equal(se.phase, '常规发展期');
se = T.calcSeason({ seasonIndex: 3, weekIndex: 0, prizeIndex: 4, days: '', hours: '', selectedDay: 1 });
assert.equal(se.weekNum, 4);
assert.equal(se.seasonDay, 22);
se = T.calcSeason({ seasonIndex: 3, weekIndex: 7, days: '', hours: '', selectedDay: 7 });
assert.equal(se.seasonDay, 49);
assert.equal(se.phase, '终局倒计时冲刺期');
assert.ok(T.calcSeason({ seasonIndex: 0, weekIndex: 0, prizeIndex: 0, days: '', hours: '', selectedDay: 3 }).pending, '未选周次/大奖时只给本周第几天');
assert.ok(T.calcSeason({ seasonIndex: 0, weekIndex: 1, prizeIndex: 0, days: '', hours: '', selectedDay: 0 }).error, '未填倒计时且未点选天数');
assert.ok(T.calcSeason({ seasonIndex: 0, weekIndex: 1, prizeIndex: 0, days: '9', hours: '', selectedDay: 0 }).error);

// ---- 家园图鉴 ----
const rank = T.homelandRanking('order', '');
assert.ok(rank.length > 10);
for (let i = 1; i < rank.length; i++) assert.ok(rank[i - 1].rate >= rank[i].rate, '按每体力金币降序');
assert.ok(rank.every(r => r.energy > 0));
const best = T.homelandGroupBest('order');
assert.equal(best.length, new Set(rank.map(r => r.group)).size);
const saleRank = T.homelandRanking('sale', '珍珠');
assert.ok(saleRank.every(r => r.group === '珍珠'));

// ---- 页面与接线 ----
const page = toolsPage();
assert.ok(page.length > 150000, '页面包含数据与脚本');
assert.ok(!page.includes('__TOOLS_CALC__'), '脚本占位符已替换');
assert.ok(!/^export\s/m.test(page), '内联脚本不含 export');
assert.equal((page.match(/defineTool\(\{/g) || []).length, 18, '18 个工具');
for (const id of ['supply', 'star', 'weapon', 'heroexp', 'damage', 'seastar', 'collection', 'equip', 'silicon', 'season', 'weekly', 'homeland', 'tech', 'agri', 'stage', 'expedition', 'antique', 'prices']) {
  assert.ok(page.includes("id: '" + id + "'"), '工具存在: ' + id);
}
assert.equal((page.match(/<script>/g) || []).length, 1, '仅一个内联脚本块');
assert.equal((page.match(/<\/script>/g) || []).length, 1, '内联脚本未被提前闭合');
const versioned = renderVersionedPage(page, 'cw-test-version');
assert.ok(versioned.includes('<meta name="cw-console-version" content="cw-test-version">'));
const server = fs.readFileSync(path.resolve(import.meta.dirname, '../src/server.mjs'), 'utf8');
assert.ok(server.includes("route === 'GET /tools'"), '服务端注册 /tools 路由');
assert.ok(server.includes("from './tools.mjs'"), '服务端引入 toolsPage');
const mainPage = fs.readFileSync(path.resolve(import.meta.dirname, '../src/page.mjs'), 'utf8');
assert.ok(mainPage.includes("location.href='/tools'"), '主页面有攻略工具箱入口');

console.log('tools ok: 补给拼图求解、补给合成/生产期望、英雄升星、专武、英雄经验、伤害、硅晶、海兽、装备、藏品、赛季、家园图鉴与 /tools 页面接线');
