// 海商王开放推送 SCTradeOpen 回归：协议补充、真实抓包解码与下游接线。
// 官方 bundle 缺这条消息时，codec 抛 Unknown message type，client 整帧跳过，
// tradeWindow 永远为 null，活动一直报「海商王本期尚未开放」。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { getProtocol } from '../src/proto.mjs';
import { createCodec } from '../src/codec.mjs';
import { activityCatalogPushNames, activityLifecycle, pushedActivityEntries } from '../src/activity-catalog.mjs';
import { watchMerchant } from '../src/merchant-monitor.mjs';
import { rewardData } from '../src/missing-rewards.mjs';

const root = path.resolve(import.meta.dirname, '..');
const source = file => fs.readFileSync(path.join(root, file), 'utf8');
let passed = 0, total = 0;
const test = async (name, work) => { total++; await work(); passed++; console.log('通过：' + name); };

// 三份 protocol-errors 诊断快照里的 frameHex：本期、上一期、另一区服。
const FRAMES = [
  { hex: '0000002302000089540b534354726164654f70656e000a0f08d10f10808e90d90618809aa5d906',
    trade: { period: 2001, startTime: 1797523200, endTime: 1797868800 } },
  { hex: '0000002302000089540b534354726164654f70656e000a0f08d10f108082fbd80618808e90d906',
    trade: { period: 2001, startTime: 1797177600, endTime: 1797523200 } },
  { hex: '0000002302000089540b534354726164654f70656e000a0f08a51f1080c885d9061880d49ad906',
    trade: { period: 4005, startTime: 1797350400, endTime: 1797696000 } },
];

const protocol = getProtocol();

await test('协议表补齐 SCTradeOpen 后基础消息仍可编解码', () => {
  assert.equal(typeof protocol.SCTradeOpen?.encode, 'function', 'SCTradeOpen 缺少编码实现');
  assert.equal(typeof protocol.SCTradeOpen?.decode, 'function', 'SCTradeOpen 缺少解码实现');
  assert.equal(typeof protocol.LoginRequest?.encode, 'function');
  assert.equal(typeof protocol.TradeInfoRequest?.encode, 'function');
});

await test('真实抓包帧能解出期次与起止时间，不再整帧跳过', () => {
  const codec = createCodec(protocol);
  for (const frame of FRAMES) {
    const decoded = codec.decode(Buffer.from(frame.hex, 'hex'));
    assert.equal(decoded.name, 'SCTradeOpen');
    assert.equal(decoded.skipped, undefined, '不该被标记为 skipped');
    assert.deepEqual({ ...decoded.body.trade }, frame.trade);
  }
});

await test('补充定义可编码，且与抓包字节一致', () => {
  const codec = createCodec(protocol);
  for (const frame of FRAMES) {
    const encoded = Buffer.from(codec.encode('SCTradeOpen', 35156, { trade: frame.trade }));
    // 抓包序号各不相同，只比较消息名与正文，不比较序号。
    assert.equal(encoded.subarray(10, 21).toString(), 'SCTradeOpen');
    assert.equal(encoded.subarray(22).toString('hex'), Buffer.from(frame.hex, 'hex').subarray(22).toString('hex'));
    assert.deepEqual({ ...codec.decode(encoded).body.trade }, frame.trade);
  }
});

await test('归一化后的期次能生成海商王活动条目，且窗口内判定为进行中', () => {
  const client = { festivals: [] };
  client.tradeWindow = rewardData({ ...FRAMES[0].trade });
  const now = FRAMES[0].trade.startTime + 3600;
  const rows = pushedActivityEntries(client, now);
  const merchant = rows.find(row => row.id === 'merchant');
  assert.equal(merchant?.name, '海商王');
  assert.equal(merchant.startTime, FRAMES[0].trade.startTime);
  assert.equal(merchant.endTime, FRAMES[0].trade.endTime);
  assert.equal(activityLifecycle(merchant, now), 'active');
  assert.equal(activityLifecycle(merchant, FRAMES[0].trade.endTime + 1), 'ended');
  assert.equal(activityLifecycle(merchant, FRAMES[0].trade.startTime - 1), 'upcoming');
  // 换成上一期后条目跟着变，避免陈旧期次粘住。
  client.tradeWindow = rewardData({ ...FRAMES[1].trade });
  const previous = pushedActivityEntries(client, now).find(row => row.id === 'merchant');
  assert.equal(previous.startTime, FRAMES[1].trade.startTime);
  assert.equal(activityLifecycle(previous, now), 'ended');
});

await test('期次缓存按账号隔离，过期窗口不会被恢复', async () => {
  const { readTradeWindow, saveTradeWindow } = await import('../src/merchant-window.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-trade-window-'));
  const previous = process.env.CW_DATA_DIR;
  process.env.CW_DATA_DIR = directory;
  try {
    saveTradeWindow('account-a', FRAMES[0].trade);
    assert.deepEqual(readTradeWindow('account-a', FRAMES[0].trade.startTime + 1), FRAMES[0].trade);
    assert.equal(readTradeWindow('account-b', FRAMES[0].trade.startTime + 1), null, '不同账号不能串用期次');
    assert.equal(readTradeWindow('account-a', FRAMES[0].trade.endTime + 1), null, '过期窗口不能恢复');
    saveTradeWindow('account-a', FRAMES[1].trade);
    assert.deepEqual(readTradeWindow('account-a', FRAMES[1].trade.startTime + 1), FRAMES[1].trade, '新期次应覆盖旧缓存');
    saveTradeWindow('account-a', null);
    assert.deepEqual(readTradeWindow('account-a', FRAMES[1].trade.startTime + 1), FRAMES[1].trade, '空值不得清掉缓存');
    assert.match(source('src/server.mjs'), /readTradeWindow\(session\.id\)/, '服务端未在重连时恢复期次');
    assert.match(source('src/server.mjs'), /saveTradeWindow\(session\.id, instance\.tradeWindow\)/, '服务端未落盘期次');
  } finally {
    if (previous === undefined) delete process.env.CW_DATA_DIR; else process.env.CW_DATA_DIR = previous;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

await test('推送已接入活动目录、挂机唤醒与商情监控', () => {
  assert(activityCatalogPushNames.has('SCTradeOpen'), '活动目录推送名单缺少 SCTradeOpen');
  assert.match(source('src/server.mjs'), /name === 'SCTradeOpen'[\s\S]{0,200}instance\.tradeWindow\s*=/,
    '服务端未把 SCTradeOpen 写入 tradeWindow');
  assert.match(source('src/loop.mjs'), /wakeActivities\(\).*SCTradeOpen|name === 'SCTradeOpen'[\s\S]{0,120}wakeActivities\(\)/,
    '挂机调度未响应 SCTradeOpen');
  assert.match(source('src/merchant-monitor.mjs'), /name === 'SCTradeOpen'[\s\S]{0,220}eventKey\(body\.trade\)/,
    '商情监控未响应海商王期次变化');
});

await test('活动目录推送不带期次时不会误清空监控，新推送仍会替换期次', () => {
  const client = new EventEmitter();
  const monitor = watchMerchant(client);
  const off = monitor.subscribe(() => {});
  try {
    const event = FRAMES[2].trade;
    monitor.observe({ event, time: event.startTime + 60 });
    client.emit('message', { name: 'SCAllActivity', body: {} });
    assert.deepEqual(monitor.snapshot().event, event, 'trade 为空不代表期次结束');
    client.emit('message', { name: 'SCTradeOpen', body: { trade: FRAMES[0].trade } });
    assert.deepEqual(monitor.snapshot().event, FRAMES[0].trade, '新期次未替换监控快照');
  } finally { off(); }
});

console.log(`海商王开放推送测试 ${passed}/${total} 通过`);
