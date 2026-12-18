// 竞技场挑战券自动购买自测（不打真实服务端）
// 覆盖：开关、每日上限、钻石不足、回执校验、资源刷新、planTicketPurchase 生成动作。
import assert from 'node:assert/strict';
import { buyArenaTicket, planTicketPurchase, arenaTicketPrice } from '../src/arena.mjs';

let passed = 0;
const test = async (name, work) => { await work(); passed++; console.log('通过：' + name); };

const PRICE = arenaTicketPrice();
assert(PRICE > 0, 'ItemPriceCfg 应该有 ARENA_POINT 的钻石价格');

const uid = '952291394:37401';

function fixture({ tickets = 0, ruby = 1000, replyMode = 'ok' } = {}) {
  const state = { tickets, ruby, calls: [] };
  const client = {
    connected: true,
    request: async (name, payload) => {
      state.calls.push(name);
      if (name === 'AllResourceRequest') {
        const amount = (v) => ({ low: v, high: 0, unsigned: false });
        return { list: [{ res: 5, amount: amount(state.tickets) }, { res: 4, amount: amount(state.ruby) }] };
      }
      if (name === 'CommonBuyGoodsRequest') {
        const num = payload?.goods?.[0]?.num ?? 0;
        if (replyMode === 'reject') {
          const error = new Error('server prompt: invalid item');
          error.prompt = true;
          error.request = 'CommonBuyGoodsRequest';
          throw error;
        }
        state.tickets += replyMode === 'missing-asset' ? 0 : num;
        state.ruby -= PRICE * num;
        if (replyMode === 'missing-asset') return { reward: { asset: [] } };
        return { reward: { asset: [{ type: 1, id: 'ARENA_POINT', num: { low: num, high: 0, unsigned: false } }] } };
      }
      throw new Error('未预期请求：' + name);
    },
  };
  return { state, client };
}

const ledgerWith = (counters = {}, keys = []) => ({
  snapshot: () => ({ counters }),
  hasKey: (key) => keys.includes(key),
});

await test('开关关闭时不买', async () => {
  const { state, client } = fixture();
  const r = await buyArenaTicket(client, { settings: { arena: { buyTicket: false, buyTicketLimit: 3 } } });
  assert.equal(r.ok, false);
  assert.match(r.reason, /未开启/);
  assert.equal(state.calls.includes('CommonBuyGoodsRequest'), false);
});

await test('买到 1 张：券 +1、钻石 -价格、回执确认', async () => {
  const { state, client } = fixture({ tickets: 0, ruby: 500 });
  const r = await buyArenaTicket(client, { settings: { arena: { buyTicket: true, buyTicketLimit: 3 } } });
  assert.equal(r.ok, true, r.reason || '');
  assert.equal(r.gained ?? r.count, 1);
  assert.equal(state.tickets, 1);
  assert.equal(state.ruby, 500 - PRICE);
  assert.equal(r.spent, PRICE);
});

await test('每日上限达到后不再调用购买', async () => {
  const { state, client } = fixture();
  const settings = { arena: { buyTicket: true, buyTicketLimit: 2 } };
  const r = await buyArenaTicket(client, { settings, ledger: ledgerWith({ arenaTicketBuys: 2 }) });
  assert.equal(r.ok, false);
  assert.match(r.reason, /上限/);
  assert.equal(state.calls.includes('CommonBuyGoodsRequest'), false);
});

await test('钻石不足不购买', async () => {
  const { state, client } = fixture({ ruby: PRICE - 1 });
  const r = await buyArenaTicket(client, { settings: { arena: { buyTicket: true, buyTicketLimit: 3 } } });
  assert.equal(r.ok, false);
  assert.match(r.reason, /钻石不足/);
  assert.equal(state.calls.includes('CommonBuyGoodsRequest'), false);
});

await test('回执没有挑战券 → 视为未确认，不重复购买', async () => {
  const { client } = fixture({ replyMode: 'missing-asset' });
  const r = await buyArenaTicket(client, { settings: { arena: { buyTicket: true, buyTicketLimit: 3 } } });
  assert.equal(r.ok, false);
  assert.equal(r.pending, true);
  // 冷却生效：紧接着再买会被拦
  const again = await buyArenaTicket(client, { settings: { arena: { buyTicket: true, buyTicketLimit: 3 } } });
  assert.equal(again.ok, false);
  assert.match(again.reason, /等待到账/);
});

await test('服务端拒绝（invalid item）不占用成功路径', async () => {
  const { client } = fixture({ replyMode: 'reject' });
  const r = await buyArenaTicket(client, { settings: { arena: { buyTicket: true, buyTicketLimit: 3 } } });
  assert.equal(r.ok, false);
  assert.match(r.reason, /拒绝/);
});

await test('planTicketPurchase 生成带钻石成本与计数的动作', async () => {
  const resources = { list: [{ res: 5, amount: { low: 0, high: 0, unsigned: false } }, { res: 4, amount: { low: 1000, high: 0, unsigned: false } }] };
  const plan = planTicketPurchase({
    settings: { arena: { buyTicket: true, buyTicketLimit: 3 } },
    ledger: ledgerWith({ arenaTicketBuys: 0 }),
    info: { myself: { id: { low: 952291394, high: 37401, unsigned: false } } },
    reset: 1796860800,
    resources,
  });
  assert(plan.action, '应生成购买动作');
  assert.equal(plan.action.request, 'CommonBuyGoodsRequest');
  assert.deepEqual(plan.action.body, { goods: [{ resource: 5, num: 1 }] });
  assert.deepEqual(plan.action.costs, [{ id: 'RUBY', num: PRICE }]);
  assert.deepEqual(plan.action.counters, { arenaTicketBuys: 1 });
  assert.match(plan.action.note, /挑战券用尽/);
});

await test('planTicketPurchase 在额度用尽/钻石不足时不生成动作', async () => {
  const resources = { list: [{ res: 5, amount: { low: 0, high: 0, unsigned: false } }, { res: 4, amount: { low: 10, high: 0, unsigned: false } }] };
  const base = {
    settings: { arena: { buyTicket: true, buyTicketLimit: 3 } },
    info: { myself: { id: { low: 1, high: 0, unsigned: false } } },
    reset: 1796860800, resources,
  };
  assert.equal(planTicketPurchase({ ...base, ledger: ledgerWith({ arenaTicketBuys: 3 }) }).action, undefined);
  assert.match(planTicketPurchase({ ...base, ledger: ledgerWith({}) }).reason, /钻石不足/);
  assert.equal(planTicketPurchase({ ...base, ledger: ledgerWith({}), settings: { arena: { buyTicket: false, buyTicketLimit: 3 } } }).action, undefined);
});

await test('预算预检：关闭「允许自动花钻石」时买券动作仍保留，成本计入独立计数器', async () => {
  const { budgetPreview, actionCounters } = await import('../src/automation-policy.mjs');
  const { defaultSettings } = await import('../src/automation-settings.mjs');
  const settings = defaultSettings();
  settings.resources.allowDiamonds = false;
  settings.schedule.arena = true;
  settings.arena.buyTicket = true;
  const action = {
    request: 'CommonBuyGoodsRequest', response: 'CommonBuyGoodsResponse',
    body: { goods: [{ resource: 5, num: 1 }] },
    costs: [{ id: 'RUBY', num: PRICE }], counters: { arenaTicketBuys: 1 },
    arenaBuyTicket: true, label: '挑战券补买',
  };
  assert.deepEqual(actionCounters(action), { arenaTicketBuys: 1, arenaTicketDiamonds: PRICE });
  const seen = budgetPreview([action], new Map([['RUBY', 1000]]), settings, { counters: {} });
  assert.equal(seen.actions.length, 1, '应保留买券动作：' + JSON.stringify(seen.notes));
  assert.equal(seen.notes.length, 0, '不应有拦截说明：' + JSON.stringify(seen.notes));
  // 关掉买券开关后必须被拦下
  settings.arena.buyTicket = false;
  const blocked = budgetPreview([action], new Map([['RUBY', 1000]]), settings, { counters: {} });
  assert.equal(blocked.actions.length, 0);
});

await test('预算预检：每日上限用尽后不再放行', async () => {
  const { budgetPreview } = await import('../src/automation-policy.mjs');
  const { defaultSettings } = await import('../src/automation-settings.mjs');
  const settings = defaultSettings();
  settings.schedule.arena = true;
  settings.arena.buyTicket = true;
  settings.arena.buyTicketLimit = 2;
  const action = { request: 'CommonBuyGoodsRequest', costs: [{ id: 'RUBY', num: PRICE }], counters: { arenaTicketBuys: 1 }, arenaBuyTicket: true, label: '挑战券补买' };
  const blocked = budgetPreview([action], new Map([['RUBY', 1000]]), settings, { counters: { arenaTicketBuys: 2 } });
  assert.equal(blocked.actions.length, 0);
  assert.match(blocked.notes.join(' '), /上限/);
});

await test('评估：券为 0 且开关开启时，产生补买动作而不是只等待回券', async () => {
  const { arenaDailyDriver } = await import('../src/arena.mjs');
  const wrap = v => ({ low: v, high: 0, unsigned: false });
  const info = { dailyChallengeTimes: 0, arenaPoint: 0, myself: { id: wrap(1), rankNo: 10, power: wrap(100) }, challenges: [], top3: [] };
  const resources = { list: [{ res: 5, amount: wrap(0) }, { res: 4, amount: wrap(1000) }] };
  const makeSettings = over => ({ arena: { challengeHigher: true, challengeLimit: 5, target: 'weakest', maxPowerRatio: 0,
    fallbackWeakest: false, sweepLower: false, sweepLimit: 0, buyTicket: true, buyTicketLimit: 3, ...over } });
  const base = {
    task: { targetProgress: 5, progress: 0 }, dailyResetTime: 1796860800, client: { connected: true },
    now: 1796828000, ledger: { keyRecords: () => ({}), snapshot: () => ({ counters: {} }), hasKey: () => false },
    probe: name => (name === 'ArenaInfoRequest' ? info : resources),
  };
  const plan = arenaDailyDriver.evaluate({ ...base, settings: makeSettings() });
  assert.equal(plan.status, 'ready');
  assert.equal(plan.actions.length, 1);
  assert.equal(plan.actions[0].arenaBuyTicket, true);
  assert.deepEqual(plan.actions[0].body, { goods: [{ resource: 5, num: 1 }] });
  assert.deepEqual(plan.actions[0].costs, [{ id: 'RUBY', num: PRICE }]);

  // 开关关闭时只等待回券
  const off = arenaDailyDriver.evaluate({ ...base, settings: makeSettings({ buyTicket: false }) });
  assert.equal(off.status, 'waiting');
  assert.match(off.reason, /等待挑战券恢复/);

  // 券还有 1 张时不会买券（本例没有可挑战对手，所以是等待而不是购买动作）
  const withTicket = arenaDailyDriver.evaluate({ ...base, settings: makeSettings(),
    probe: name => (name === 'ArenaInfoRequest' ? info : { list: [{ res: 5, amount: wrap(1) }, { res: 4, amount: wrap(1000) }] }) });
  assert.equal(Boolean(withTicket.actions?.some(a => a.arenaBuyTicket)), false, '有券时不该买券');
  assert.equal(/自动购买/.test(withTicket.reason ?? ''), false, '有券时不该提示买券');
});

console.log('\n竞技场买券自测全部通过（' + passed + ' 项）');
