// 新增工具（远征规划 / 藏品升星套装 / 商店钻石价目）的离线校验
import assert from 'node:assert/strict';
import * as T from '../src/tools-calc.mjs';
import { toolsPage } from '../src/tools.mjs';

const raids = T.expeditionRaids(35);
assert.equal(raids.length, 31);
assert.ok(raids.filter(r => r.unlocked).length >= 2, '35 级至少解锁 2 个远征副本');
assert.ok(raids.every(r => r.unlocked === (r.unlock <= 35)));
const plan = T.expeditionPlan({ level: 35, dailySteps: 6, dayNeed: 30 });
assert.ok(plan.raidId > 0 && plan.needDays === 5, '每日 6 次、目标 30 关 → 5 天');
const passDone = T.expeditionPass(500).filter(r => r.done);
assert.ok(passDone.length > 0 && passDone.every(r => r.score <= 500));

const star = T.antiqueStarCost('RED', 1, 5);
assert.equal(star.total, 40, '红藏品 1→5 星消耗 40 碎片');
assert.equal(T.antiqueStarCost('BLUE', 1, 1).total, 0);
const suit = T.antiqueSuitLevelCost('BLUE', 1, 2);
assert.deepEqual([suit.gold, suit.exp], [50, 370], '蓝藏品套装 1→2 级：50 金币 370 经验');
const m = T.antiqueMasterLevel(2);
assert.equal(m.stars, 5);
assert.equal(T.antiqueList('BLUE', '').length, 12);
assert.equal(T.antiqueList('RED', '').length, 20);
assert.ok(T.antiqueList('RED', '').every(x => x.color === 'RED'));
assert.equal(T.antiqueSuits('BLUE').length, 4);
assert.equal(T.antiqueSuits('RED').length, 5);
assert.equal(T.priceSearch('抽卡券')[0].ruby, 400);
assert.equal(T.priceSearch('').length, 172);
assert.equal(T.priceCurrency().count, 172);

const page = toolsPage();
assert.equal((page.match(/defineTool\(\{/g) || []).length, 18, '18 个工具');
for (const id of ['expedition', 'antique', 'prices']) assert.ok(page.includes(`id: '${id}'`), `工具 ${id} 存在`);
assert.ok(page.includes('expeditionPlan') && page.includes('antiqueStarCost') && page.includes('priceSearch'));
console.log('tools-extra ok: 远征规划、藏品升星套装、商店钻石价目');
