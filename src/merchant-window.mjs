// 海商王开放期次的本地缓存。
// 服务器现在用 SCTradeOpen 单独推送期次（SCAllActivity.trade 常常为空），且重连
// 不保证重推。仅靠在线推送时，控制台会长期把活动判成「本期尚未开放」。
// 每次拿到有效窗口就按账号落盘，重连时按有效期恢复，新的推送到达再覆盖。
import { createHash } from 'node:crypto';
import path from 'node:path';
import { atomicJson, readJson } from './json-store.mjs';
import { dataDirectory } from './usage-ledger.mjs';

const file = account => path.join(dataDirectory(), 'trade-window',
  createHash('sha256').update(String(account)).digest('hex') + '.json');

function valid(row) {
  return row && Number.isSafeInteger(row.period) && row.period > 0
    && Number.isSafeInteger(row.startTime) && row.startTime > 0
    && Number.isSafeInteger(row.endTime) && row.endTime > row.startTime;
}

const plain = row => ({ period: row.period, startTime: row.startTime, endTime: row.endTime });

export function readTradeWindow(account, now = Date.now() / 1000) {
  try {
    const row = readJson(file(account), null);
    return valid(row) && row.endTime > now ? plain(row) : null;
  } catch { return null; } // 缓存损坏不得影响连接与挂机
}

export function saveTradeWindow(account, row) {
  if (!valid(row)) return;
  try {
    const current = readJson(file(account), null);
    if (valid(current) && current.period === row.period && current.startTime === row.startTime
      && current.endTime === row.endTime) return;
    atomicJson(file(account), plain(row));
  } catch { /* 缓存写入失败不影响挂机 */ }
}
