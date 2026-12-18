// 回归测试：用 data/protocol-errors 里的真实帧验证 SCChatReceive 兼容解码
import fs from 'node:fs';
import path from 'node:path';
import { loadProtocol } from '../src/proto.mjs';

const dir = path.resolve(import.meta.dirname, '../data/protocol-errors');
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
let checked = 0, ok = 0, failed = 0;

for (const file of files) {
  const snap = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
  if (snap.header?.name !== 'SCChatReceive') continue;
  const hex = snap.frameHex;
  if (!hex) continue;
  checked++;
  const buf = Buffer.from(hex, 'hex');
  const offset = snap.header.payloadOffset ?? 24;
  const payload = buf.subarray(offset);
  const protocol = loadProtocol();
  try {
    const msg = protocol.SCChatReceive.decode(payload);
    ok++;
    const content = msg.message?.content;
    const text = content?.text || (content?.systemMsgId ? `[系统消息 ${content.systemMsgId}]` : '');
    const params = (content?.systemMsgParams ?? []).filter(Boolean).join(' | ');
    console.log(`✓ ${file.slice(0, 34)}  channel=${msg.channel}  ts=${msg.message?.timestamp}  text=${JSON.stringify(text)}  params=${JSON.stringify(params)}`);
  } catch (error) {
    failed++;
    console.log(`✗ ${file.slice(0, 34)}  ${error.message}`);
  }
}

console.log(`\n共 ${checked} 帧：通过 ${ok}，失败 ${failed}`);
process.exit(failed ? 1 : 0);
