/**
 * FarmHarvestResponse 回归测试。
 *
 * 背景：客户端协议包只导出了 FarmHarvestRequest，服务器却会回 FarmHarvestResponse。
 * 旧行为是 codec 抛 Unknown message type → client.onMessage 直接 failConnection，
 * 于是每次农田收获都会断开整条连接，在途操作全被标成「结果待确认」。
 *
 * 这里用 protocol-errors 里的真实抓包帧覆盖两条路径：
 *   A. 补了协议定义 → 正常解码出 reward，请求被 resolve
 *   B. 协议里仍然没有该类型 → 只跳过这一帧，连接保持，等待方拿到空结果
 */
import assert from 'node:assert/strict';
import { GameClient } from '../src/client.mjs';
import { getProtocol } from '../src/proto.mjs';

// 完整帧（含 header）。seq=27933，payload 18 字节。
const FRAMES = {
  小麦: '0000002c0200006d1d134661726d48617276657374526573706f6e7365000a100a0c08001206e5b08fe9baa618051001',
  土豆: '0000002c020000286f134661726d48617276657374526573706f6e7365000a100a0c08001206e59c9fe8b18618051001',
};

function feed(client, hex, { name = 'FarmHarvestResponse', timeoutMs = 1500 } = {}) {
  const events = { state: null, warn: null, message: null };
  // 每帧的 seq 不同，接收序号要贴着它前一个，否则会被判成 gap 而不投递。
  const seq = Buffer.from(hex, 'hex').readInt32BE(5);
  client.recvSeqNo = seq - 1;
  client.on('state', (event) => { events.state = event; });
  client.on('warn', (text) => { events.warn = text; });
  client.on('message', (payload) => { events.message = payload; });
  const body = new Promise((resolve) => {
    client.pending.push({
      name: 'FarmHarvestRequest',
      responseName: name,
      resolve,
      timer: setTimeout(() => resolve('TIMEOUT'), timeoutMs),
    });
    client.onMessage(new Uint8Array(Buffer.from(hex, 'hex')));
  });
  return body.then((value) => ({ body: value, events, seq }));
}

// ---- A: 协议已补全 ----
const protocol = getProtocol();
assert.ok(protocol.FarmHarvestResponse, '协议里应该有 FarmHarvestResponse');

for (const [crop, hex] of Object.entries(FRAMES)) {
  const client = new GameClient({ protocol });
  const { body, events } = await feed(client, hex);
  assert.notEqual(body, 'TIMEOUT', `${crop}：请求不应该超时`);
  assert.equal(events.state, null, `${crop}：不应该触发连接状态变化`);
  assert.equal(body.reward?.[0]?.reward?.name, crop, `${crop}：应该解出作物名`);
  assert.equal(body.reward?.[0]?.reward?.num, 5, `${crop}：应该解出收获数量 5`);
  console.log(`A ${crop}: ${JSON.stringify(body)}`);
}

// 回编码必须与服务器字节完全一致，否则字段定义就是错的。
const payloadHex = FRAMES.小麦.slice(60); // header 30 字节之后就是 payload
const encoded = Buffer.from(protocol.FarmHarvestResponse.encode(
  protocol.FarmHarvestResponse.decode(Buffer.from(payloadHex, 'hex')),
).finish()).toString('hex');
assert.equal(encoded, payloadHex, '回编码应该与抓包字节一致');

// ---- B: 协议缺失时的兜底 ----
const stripped = { ...protocol };
delete stripped.FarmHarvestResponse;
const client = new GameClient({ protocol: stripped });
const { body, events, seq } = await feed(client, FRAMES.小麦);
assert.notEqual(body, 'TIMEOUT', '缺失协议时也应该立刻给等待方结果，而不是干等超时');
assert.deepEqual(body, {}, '缺失协议时返回空 body');
assert.equal(events.state, null, '缺失协议时不应该断开连接');
assert.match(events.warn ?? '', /FarmHarvestResponse/, '应该给出一次告警');
assert.equal(client.recvSeqNo, seq, '跳过的帧也必须推进接收序号，否则下一帧会被判成 gap');
console.log(`B 兜底: body=${JSON.stringify(body)} warn=${events.warn}`);

console.log('\n全部通过：农田收获不再触发断线。');
