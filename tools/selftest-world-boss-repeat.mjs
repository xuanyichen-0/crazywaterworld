// 世界 Boss 反复派遣：轮次、战报伤害、失败与等待日志。全部使用虚构舰队和临时账本。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createUsageLedger, defaultSettings } from '../src/automation-settings.mjs';
import { readWorldBoss, runWorldBoss, worldBossDamageHistory } from '../src/world-boss.mjs';
import { reconcileBossFleets } from '../src/fleet-availability.mjs';

const temporaryRoot = fs.realpathSync(os.tmpdir());
const directory = fs.mkdtempSync(path.join(temporaryRoot, 'cw-world-boss-repeat-'));
const player = { playerId: '9007199254740995', worldId: '1001003', level: 40 };
const now = () => Math.floor(Date.now() / 1000);
const today = () => Math.floor((now() + 28800) / 86400);
const baseKey = () => 'world-boss:' + player.worldId + ':' + today();
const ids = ['1远征船', '2远征船'];
let sequence = 0, passed = 0;
const test = async (name, work) => { await work(); passed++; console.log('通过：' + name); };
const format = entry => [entry.label, entry.note, entry.reason, entry.error].filter(Boolean).join(' · ');

function fixture({ repeat = true, repeatLimit = 0, mode = 'ok' } = {}) {
  const accountId = 'boss-repeat-' + ++sequence;
  const file = path.join(directory, accountId + '.json');
  const settings = defaultSettings();
  Object.assign(settings.worldBoss, { enabled: true, repeat, repeatLimit, checkEverySeconds: 60, fleetIds: [...ids] });
  const state = { fuel: 5000, count: 0, mode, reports: [], fleets: ids.map(buildingId => ({
    buildingId, state: 1, curGridIdx: 0, targetGridIdx: 0, treasureLootUid: 0, durability: 100, maxDura: 100 })) };
  const config = { tables: {
    ModuleOpenCfg: { data: [{ moduleId: '世界', playerLevel: 16 }] },
    WorldParamCfg: { data: [{ paramName: '进攻首领消耗汽油', paramValue: 300 }] },
  } };
  const ledger = createUsageLedger(accountId, { file });
  const reports = [], writes = [], client = new EventEmitter();
  client.connected = true; client.serverClockOffsetMs = 0;
  client.request = async (name, body = {}, response, timeout) => {
    if (name === 'ChallengeWorldBossRequest') {
      assert.equal(response, 'OkResponse');
      if (state.mode === 'rejected') throw Object.assign(new Error('虚构服务端拒绝'), { prompt: true, request: name });
      if (state.mode === 'timeout') throw new Error('虚构网络超时');
      writes.push({ name, body: structuredClone(body), at: now() });
      state.count += 1;
      state.fuel -= 300 * body.fleetBuildingIds.length;
      for (const id of body.fleetBuildingIds) Object.assign(state.fleets.find(fleet => fleet.buildingId === id),
        { state: 2, targetGridIdx: 100 });
      return {};
    }
    if (name === 'CampaignReportsRequest') {
      const pageNo = body.pageNo ?? 0, size = 20;
      const rows = state.reports.slice(pageNo * size, pageNo * size + size);
      return { reports: structuredClone(rows), total: state.reports.length };
    }
    if (name === 'WorldBossInfoRequest') return { info: { bossId: 2, gridIdx: 100, bestDamage: 0, gotRewardLevel: 0 } };
    if (name === 'CounterInfoRequest') return { counters: [{ type: 'DAILY_WORLD_BOSS_TIMES', num: state.count, updateTime: now() }] };
    if (name === 'MyFleetsRequest') return { fleets: structuredClone(state.fleets) };
    if (name === 'OnWaterRequest') return { building: ids.map((buildingId, index) => ({ buildingId, level: 1,
      fleet: { formation: { presetId: 1, heroPositions: [{ heroId: '虚构英雄' + index, pos: { x: 1, y: 1 } }] } } })) };
    if (name === 'AllItemRequest') return { items: [{ itemId: '汽油', num: state.fuel }] };
    assert.fail('未预期的请求：' + name);
  };
  const options = { getSettings: () => settings, ledger, enabled: () => true, report: entry => reports.push(entry) };
  return { file, state, settings, config, ledger, reports, writes, client, options,
    run: () => runWorldBoss(client, config, player, options),
    preview: () => readWorldBoss(client, config, player, settings, ledger),
    sendHome: () => {
      for (const fleet of state.fleets) Object.assign(fleet, { state: 1, curGridIdx: 0, targetGridIdx: 0 });
      reconcileBossFleets(ledger, state.fleets, player.worldId);
    },
    addReport: (sentAt, damage, uid) => state.reports.push({ uid, type: 5, win: false,
      createTime: Math.max(sentAt, Math.min(now(), sentAt + 30)), received: false, worldBoss: { bossId: 2, damage } }),
  };
}

try {
  await test('反复派遣按轮次记账：首战第 1 轮，之后 :0 是第 2 轮', async () => {
    const f = fixture();
    await f.run();
    assert.equal(f.writes.length, 1);
    assert.equal(f.ledger.keyRecords()[baseKey()].details.round, 1);
    assert(f.reports.some(entry => entry.ok && /第 1 轮/.test(entry.label)), '派出日志要带轮次');
    f.addReport(f.writes[0].at, 1234, 101);
    f.sendHome();
    await f.run();
    assert.equal(f.writes.length, 2, '返航并核对后继续派下一轮');
    assert.equal(f.ledger.keyRecords()[baseKey() + ':0'].details.round, 2);
    const preview = await f.preview();
    assert.equal(preview.rounds.length, 2);
    assert.equal(preview.rounds[0].damage, 1234);
    assert.equal(worldBossDamageHistory(f.ledger, player).max, 1234);
    assert.equal(preview.nextKey, baseKey() + ':1');
  });

  await test('战报伤害写入账本并只报一次，多队合击累加同一时间窗', async () => {
    const f = fixture();
    await f.run();
    const sentAt = f.writes[0].at;
    f.addReport(sentAt, 1000, 201);
    f.addReport(sentAt, 234, 202);
    f.sendHome();
    await f.run();
    const details = f.ledger.keyRecords()[baseKey()].details;
    assert.equal(details.damage, 1234);
    assert.equal(details.damagePieces, 2);
    const results = f.reports.filter(entry => /第 1 轮战果/.test(entry.label));
    assert.equal(results.length, 1, '同一轮战果只报一次');
    assert.match(format(results[0]), /伤害 1,234/);
    assert.doesNotMatch(format(results[0]), /累计/);
    // 第三轮检查（舰队在途）不能重复上报第 1 轮
    await f.run();
    assert.equal(f.reports.filter(entry => /第 1 轮战果/.test(entry.label)).length, 1);
  });

  await test('每轮伤害按发送时间窗口区分，不会把下一轮战报算进上一轮', async () => {
    const f = fixture();
    await f.run();
    const firstAt = f.writes[0].at;
    f.addReport(firstAt, 500, 301);
    f.sendHome();
    await f.run();
    assert.equal(f.ledger.keyRecords()[baseKey()].details.damage, 500);
    const secondAt = f.writes[1].at;
    f.addReport(secondAt, 800, 302);
    f.sendHome();
    await f.run();
    assert.equal(f.ledger.keyRecords()[baseKey()].details.damage, 500, '第 2 轮战报不能算进第 1 轮');
    assert.equal(f.ledger.keyRecords()[baseKey() + ':0'].details.damage, 800);
    const preview = await f.preview();
    assert.equal(worldBossDamageHistory(f.ledger, player).max, 800, '最高值是单轮最高，不是合计');
    const second = f.reports.filter(entry => /第 2 轮战果/.test(entry.label));
    assert.equal(second.length, 1);
    assert.match(format(second[0]), /伤害 800/);
    assert.doesNotMatch(format(second[0]), /累计/);
  });

  await test('等待与失败都留下日志，并带轮次和原因', async () => {
    const busy = fixture();
    await busy.run();
    busy.state.fleets[0].state = 2; busy.state.fleets[0].targetGridIdx = 100;
    busy.state.fleets[1].state = 2; busy.state.fleets[1].targetGridIdx = 100;
    await busy.run();
    assert(!busy.reports.some(entry => entry.ok && entry.status === 'confirmed' && /第 2 轮/.test(entry.label)), '在途时不能派第 2 轮');
    const wait = busy.reports.at(-1);
    assert(wait.skipped, '等待原因要记录');
    assert.match(wait.reason, /没有空闲且符合条件的舰队|舰队正在执行其他任务|世界Boss/);

    const rejected = fixture({ mode: 'rejected' });
    await rejected.run();
    const failed = rejected.reports.find(entry => entry.ok === false);
    assert(failed, '失败要记录');
    assert.match(failed.error, /第 1 轮/);
    assert.match(failed.error, /虚构服务端拒绝/);
    assert.equal(rejected.ledger.pendingCounters().worldBossPetrol ?? 0, 0, '拒绝后释放预留');

    const timeout = fixture({ mode: 'timeout' });
    await timeout.run();
    const unknown = timeout.reports.find(entry => entry.ok === false);
    assert.equal(unknown.status, 'unknown');
    assert.match(unknown.error, /第 1 轮/);
  });

  await test('达到每日上限停止派遣，并保留最后一轮的伤害收尾', async () => {
    const f = fixture({ repeatLimit: 1 });
    await f.run();
    assert.equal(f.writes.length, 1);
    f.addReport(f.writes[0].at, 4321, 401);
    f.state.fleets.forEach(fleet => Object.assign(fleet, { state: 1, curGridIdx: 0, targetGridIdx: 0 }));
    const stopped = await f.run();
    assert.equal(f.writes.length, 1, '上限后不再派出');
    assert.equal(stopped.stopForDay, true);
    assert.equal(stopped.pendingDamage, 0, '战报核对后没有待核对轮次');
    assert.match(f.reports.at(-1).reason, /达到设定上限/);
    assert(f.reports.some(entry => /第 1 轮战果/.test(entry.label)), '最后一次检查仍要补伤害');
    const preview = await f.preview();
    assert.equal(worldBossDamageHistory(f.ledger, player).max, 4321);
  });

  await test('反复派遣关闭时，历史多轮仍会补战报伤害', async () => {
    const f = fixture();
    await f.run();
    f.addReport(f.writes[0].at, 777, 501);
    f.sendHome();
    await f.run();
    f.settings.worldBoss.repeat = false;
    f.state.fleets.forEach(fleet => Object.assign(fleet, { state: 1, curGridIdx: 0, targetGridIdx: 0 }));
    await f.run();
    assert.equal(f.ledger.keyRecords()[baseKey()].details.damage, 777);
  });
  await test('伤害记录只留最近 10 条和最高值', async () => {
    const f = fixture();
    for (let i = 0; i < 12; i++) {
      const key = i === 0 ? baseKey() : baseKey() + ':' + (i - 1);
      f.ledger.reserve({}, {}, {}, { uniqueKey: key, details: {
        kind: 'worldBossBatch', bossId: 2, day: today(), sentAt: now() - 1200 + i, round: i + 1, damage: (i + 1) * 10000 } });
    }
    const history = worldBossDamageHistory(f.ledger, player);
    assert.equal(history.count, 12);
    assert.equal(history.recent.length, 10, '只返回最近 10 条');
    assert.equal(history.recent[0].round, 3);
    assert.equal(history.recent.at(-1).round, 12);
    assert.equal(history.max, 120000, '最高值取全部轮次');
  });
} finally {
  fs.rmSync(directory, { recursive: true, force: true });
}
console.log(`世界Boss反复派遣自测通过：${passed} 项`);
