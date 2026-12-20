// 家园成长（升级条件/科技/套装/楼层打扫）回归，含服务端接线与页面断言。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { getConfig } from '../src/config.mjs';
import { homelandGrowth, runHomelandAction } from '../src/homeland-growth.mjs';

let passed = 0, total = 0;
const tests = [];
const test = (name, work) => tests.push({ name, work });
const root = path.resolve(import.meta.dirname, '..');
const config = getConfig({ allowStale: true });
const rows = name => config.tables[name].data ?? [];

// 造一份贴近线上家园的数据：12 级、科技 75、累计消费 6492、角色 45 级、已过 999 关。
function fixture() {
  const furniture = rows('HomelandFurnitureCfg');
  const tie = furniture.filter(row => Number(row.suitId) === 1).slice(0, 15);
  const orna = tie.map((row, index) => ({ ornaId: row.id, floor: index < 11 ? 1 : 2, pos: index, index: index + 1 }));
  return {
    body: { level: 12, floor: 3, techLevel: 75, feat: 6492, task: [1, 2, 3, 4, 5, 6, 7, 8], hero: [], orna },
    player: { level: 45, mainlineStage: 1000 },
    wallet: { homeCoin: 87, stamina: 9 },
    shop: [],
  };
}

test('本地配置表具备复刻家园成长所需的全部表', () => {
  for (const name of ['HomelandLevelCfg', 'HomelandTechCfg', 'HomelandHouseSuitCfg',
    'HomelandFurnitureCfg', 'HomelandFloorCfg', 'HomelandCleanTaskCfg', 'HomelandShopCfg']) {
    assert.ok(Array.isArray(config.tables[name]?.data) && config.tables[name].data.length, name + ' 缺失');
  }
  assert.ok(rows('HomelandHouseSuitCfg').some(r => r.name === '铁皮房'));
  assert.equal(rows('HomelandFurnitureCfg').filter(r => Number(r.suitId) === 1).length, 25);
  assert.equal(rows('HomelandFloorCfg').find(r => r.floor === 4).unlockLevel, 19);
});

test('升级条件按累计消费、角色等级、已通过关卡逐项判定', () => {
  const { body, player, wallet } = fixture();
  const view = homelandGrowth(config, body, player, wallet);
  assert.equal(view.growth.nextLevel, 13);
  assert.equal(view.growth.total, 3);
  assert.equal(view.growth.met, 2);
  assert.equal(view.growth.canUpgrade, false);
  assert.deepEqual(view.growth.requirements.map(r => [r.key, r.current, r.required, r.ok]), [
    ['feat', 6492, 6300, true], ['playerLevel', 45, 36, true], ['stage', 999, 1000, false],
  ]);
  assert.equal(view.overview.coin, 87);
  assert.equal(view.overview.stamina, 9);
  assert.equal(view.overview.feat, 6492);
  const won = homelandGrowth(config, body, { ...player, mainlineStage: 1002 }, wallet);
  assert.equal(won.growth.canUpgrade, true, '关卡达标后应可升级');
});

test('科技按顺序取下一条，属性、需求与家园币余额共同决定可升级', () => {
  const { body, player, wallet, shop } = fixture();
  const tech = homelandGrowth(config, body, player, wallet, shop).tech;
  assert.equal(tech.nextLevel, 76);
  assert.equal(tech.name, '生命');
  assert.equal(tech.cost, 110);
  assert.equal(tech.attr, '最终生命 +15750');
  assert.equal(tech.homelandLevel, 10);
  assert.equal(tech.canUpgrade, false);
  assert.match(tech.reason, /家园币不足/);
  const rich = homelandGrowth(config, body, player, { ...wallet, homeCoin: 200 }, shop).tech;
  assert.equal(rich.canUpgrade, true);
});

test('家居套装按已摆放家具统计种类、分档属性与缺件', () => {
  const { body, player, wallet } = fixture();
  const view = homelandGrowth(config, body, player, wallet);
  const tie = view.suits.find(s => s.name === '铁皮房');
  assert.equal(tie.id, 1);
  assert.equal(tie.owned, 15);
  assert.equal(tie.kinds, 25);
  assert.equal(tie.activeStage, 2);
  assert.equal(tie.nextStage, 18);
  assert.equal(tie.needForNext, 3);
  assert.equal(tie.attr.length, 3);
  assert.equal(tie.attr[2].text, '最终生命 +22500');
  const other = view.suits.find(s => s.name === '黄金牧场');
  assert.equal(other.kinds, 23);
  assert.equal(other.activeStage, 0);
  assert.equal(other.missing, 23);
});

test('楼层开放等级、打扫进度与按套装统计的装扮件数', () => {
  const { body, player, wallet } = fixture();
  const floors = homelandGrowth(config, body, player, wallet).floors;
  assert.equal(floors.length, 5);
  assert.equal(floors[0].doneCount, 3);
  assert.equal(floors[0].taskCount, 3);
  assert.equal(floors[1].doneCount, 5);
  assert.equal(floors[0].pieceCount, 11);
  assert.deepEqual(floors[0].decorated, [{ name: '铁皮房', count: 11 }]);
  assert.ok(floors[0].tasks[0].rewards.length);
  assert.equal(floors[3].unlocked, false);
  assert.equal(floors[3].unlockLevel, 19);
  assert.equal(floors[3].nextTask.id, 14);
});

test('商店缺件按解锁等级、限购与家园币余额判断可购买', () => {
  const { body, player, wallet } = fixture();
  const first = rows('HomelandShopCfg')[0];
  const shop = [{ id: first.id, buyTimes: 0, limitBuyTimes: first.limitCount }];
  const rich = { ...wallet, homeCoin: 1000 };
  const view = homelandGrowth(config, { ...body, orna: [] }, player, rich, shop);
  const suit = view.suits.find(s => s.name === '铁皮房');
  assert.ok(suit.buy, '有余额和商店商品时应给出可购买缺件');
  assert.equal(suit.buy.shopId, first.id);
  assert.equal(suit.buy.price, 20);
  const soldOut = homelandGrowth(config, { ...body, orna: [] }, player, rich,
    [{ id: first.id, buyTimes: first.limitCount, limitBuyTimes: first.limitCount }]);
  assert.notEqual(soldOut.suits.find(s => s.name === '铁皮房').buy?.shopId, first.id, '已限购的商品不能再推荐');
});

test('写动作只发定义好的请求，未知动作与非法编号直接拒绝', async () => {
  const calls = [];
  const client = { sendWatch: async (name, body) => { calls.push({ name, body }); return { sent: 1, name }; } };
  await runHomelandAction(client, config, { action: 'levelUp' });
  await runHomelandAction(client, config, { action: 'techUp' });
  await runHomelandAction(client, config, { action: 'buy', id: 1, num: 3 });
  await runHomelandAction(client, config, { action: 'clean', id: 1 });
  await runHomelandAction(client, config, { action: 'unlockFloor', floor: 4 });
  assert.deepEqual(calls.map(c => c.name), ['HomelandLevelUpRequest', 'HomelandTechUpRequest',
    'HomelandShopBuyRequest', 'HomelandFinishTaskRequest', 'HomelandUnlockRequest']);
  assert.deepEqual(calls[2].body, { id: 1, num: 3 });
  assert.deepEqual(calls[3].body, { taskId: 1 });
  assert.deepEqual(calls[4].body, { floor: 4 });
  await assert.rejects(() => runHomelandAction(client, config, { action: 'buy', id: 999999 }), /找不到/);
  await assert.rejects(() => runHomelandAction(client, config, { action: 'clean', id: 999999 }), /找不到/);
  await assert.rejects(() => runHomelandAction(client, config, { action: 'whatever' }), /未知/);
});

test('服务端暴露成长读取与写操作接口，页面有四个新区块', () => {
  const server = fs.readFileSync(path.join(root, 'src', 'server.mjs'), 'utf8');
  assert.match(server, /GET \/api\/homeland\/growth/);
  assert.match(server, /POST \/api\/homeland\/action/);
  assert.match(server, /readHomelandGrowth\(/);
  assert.match(server, /runHomelandAction\(/);
  assert.match(server, /needConfirm\(payload\);\r?\n\s*const \{ session: actionSession/);
  const page = fs.readFileSync(path.join(root, 'src', 'homeland-page.html'), 'utf8');
  for (const needle of ['id="growthBody"', 'id="techBody"', 'id="suitBody"', 'id="floorBody"',
    'id="growthRefresh"', '/api/homeland/growth', '/api/homeland/action', '家园成长', '家园科技', '家居套装', '楼层与打扫']) {
    assert.ok(page.includes(needle), '页面缺少 ' + needle);
  }
});

for (const { name, work } of tests) {
  total++;
  await work();
  passed++;
  console.log('通过：' + name);
}
console.log(`家园成长与套装测试 ${passed}/${total} 通过`);
