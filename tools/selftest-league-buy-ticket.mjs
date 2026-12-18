// 积分赛挑战券自动购买：额度、钻石、价格校验；买成功后券增加、钻石减少。
import assert from 'node:assert/strict';
import { buyLeagueTicket } from '../src/league-challenge.mjs';

let passed = 0;
const test = async (name, work) => { await work(); passed++; console.log('通过：' + name); };

const config = { tables: { LeagueBuyPointCfg: { data: [{ times: 1, price: 50 }] } } };

function fixture({ tickets = 0, ruby = 1000, buy = 1, reject = false, counters = {} } = {}) {
  const state = { tickets, ruby };
  const calls = [];
  const client = {
    connected: true,
    request: async (name, payload) => {
      if (name === 'AllResourceRequest') {
        return { list: [
          { res: 6, amount: { low: state.tickets, high: 0 } },
          { res: 4, amount: { low: state.ruby, high: 0 } },
        ] };
      }
      if (name === 'LeagueBuyPointRequest') {
        calls.push(payload);
        if (reject) throw new Error('server prompt: daily buy times reached');
        state.tickets += Number(payload.count || 1);
        state.ruby -= 50 * Number(payload.count || 1);
        return { dailyPointTimes: 1 };
      }
      throw new Error('未预期请求：' + name);
    },
  };
  const ledger = {
    snapshot: () => ({ counters }),
    reserve: (costs, limits) => {
      const key = Object.keys(costs)[0];
      const used = Number(counters[key] ?? 0);
      if (limits && Number(limits[key]) <= used) throw new Error('额度不足');
      counters[key] = used + Number(costs[key]);
      return { key: key + ':' + used };
    },
    confirm: () => {},
    cancel: () => {},
  };
  return { client, ledger, state, calls, counters };
}

try {
  await test('券不足时买 1 张，钻石 -50、券 +1', async () => {
    const f = fixture({ tickets: 0, ruby: 1000 });
    const result = await buyLeagueTicket(f.client, config, { buyTicketLimit: 3 }, f.ledger, () => true);
    assert.equal(result.ok, true, result.reason || '');
    assert.equal(f.state.tickets, 1);
    assert.equal(f.state.ruby, 950);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].count, 1);
  });

  await test('达到每日上限后不再购买', async () => {
    const f = fixture({ counters: { leagueTicketBuys: 3 } });
    const result = await buyLeagueTicket(f.client, config, { buyTicketLimit: 3 }, f.ledger, () => true);
    assert.equal(result.ok, undefined);
    assert.match(result.reason, /上限/);
    assert.equal(f.calls.length, 0, '不应发请求');
  });

  await test('钻石不足时不购买', async () => {
    const f = fixture({ ruby: 20 });
    const result = await buyLeagueTicket(f.client, config, { buyTicketLimit: 3 }, f.ledger, () => true);
    assert.match(result.reason, /钻石不足/);
    assert.equal(f.calls.length, 0);
  });

  await test('上限为 0 时视为关闭', async () => {
    const f = fixture({});
    const result = await buyLeagueTicket(f.client, config, { buyTicketLimit: 0 }, f.ledger, () => true);
    assert.match(result.reason, /上限为 0/);
    assert.equal(f.calls.length, 0);
  });

  await test('服务端拒绝时不确认额度（不会白扣每日次数）', async () => {
    const f = fixture({ reject: true });
    const result = await buyLeagueTicket(f.client, config, { buyTicketLimit: 3 }, f.ledger, () => true);
    assert.match(result.reason, /失败/);
    assert.equal(f.state.ruby, 1000, '不应扣钻石');
  });

  await test('开关关闭时不发请求', async () => {
    const f = fixture({});
    const result = await buyLeagueTicket(f.client, config, { buyTicketLimit: 3 }, f.ledger, () => false);
    assert.match(result.reason, /已关闭/);
    assert.equal(f.calls.length, 0);
  });
} finally {
  console.log(`积分赛买券自测通过：${passed} 项`);
}
