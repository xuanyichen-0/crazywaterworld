// 二合产出采样：记录每次点生成器「实际掉出了什么」，用来校正掉落率。
//
// 静态配置里的 weight 只是设计值，实际会因活动、版本、保底机制而偏移；
// 攒够样本后用实测频率替代配置值，订单收益比与合成体力估算会更贴近真实。
// 文件：<data>/homeland-stats.json
//   { "generators": { "钩5": { "total": 120, "counts": { "鱼1": 104, "鱼2": 3, "鱼皮1": 13 } } } }
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './accounts.mjs';

const FILE = path.join(DATA_DIR, 'homeland-stats.json');
// 单个生成器最多记这么多条；超过就按比例折半，防止文件无限膨胀
const MAX_TOTAL = 5000;
// 少于此样本数仍以配置值为准，避免小样本把估算带偏
export const MIN_SAMPLES = 20;

let store = null;
let version = 0;
let dirty = false;
let timer = null;

function loadStore() {
  if (store) return store;
  try {
    const parsed = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    store = parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    store = {};
  }
  if (!store.generators || typeof store.generators !== 'object') store.generators = {};
  return store;
}

function flush() {
  timer = null;
  if (!dirty || !store) return;
  dirty = false;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(FILE, `${JSON.stringify(store)}\n`, 'utf8');
  } catch {
    // 磁盘满 / 只读目录都不能影响点生成器
  }
}

function schedule() {
  dirty = true;
  if (timer) return;
  timer = setTimeout(flush, 3000);
  if (typeof timer.unref === 'function') timer.unref();
}

export function recordProduce(generatorId, pieceId) {
  const gen = String(generatorId || '').trim();
  const piece = String(pieceId || '').trim();
  if (!gen || !piece) return;
  const data = loadStore();
  const row = (data.generators[gen] ||= { total: 0, counts: {} });
  row.total = Number(row.total || 0) + 1;
  row.counts[piece] = Number(row.counts[piece] || 0) + 1;
  if (row.total > MAX_TOTAL) {
    row.total = 0;
    for (const key of Object.keys(row.counts)) {
      row.counts[key] = Math.floor(row.counts[key] / 2);
      row.total += row.counts[key];
      if (!row.counts[key]) delete row.counts[key];
    }
  }
  data.updatedAt = new Date().toISOString();
  version += 1;
  schedule();
}

/** 采样版本号：变了说明期望值需要重算 */
export function statsVersion() {
  return version;
}

export function generatorStats(generatorId) {
  const data = loadStore();
  const row = data.generators[String(generatorId || '')];
  if (!row) return null;
  return { total: Number(row.total || 0), counts: { ...(row.counts || {}) } };
}

/** 实测频率；样本不足或没记录返回 null，调用方回落到配置权重 */
export function observedRate(generatorId, pieceId) {
  const row = generatorStats(generatorId);
  if (!row || row.total < MIN_SAMPLES) return null;
  const hit = Number(row.counts[String(pieceId || '')] || 0);
  return hit / row.total;
}

/** 页面用：总样本数、覆盖的生成器数 */
export function statsSummary() {
  const data = loadStore();
  const generators = Object.entries(data.generators);
  const samples = generators.reduce((sum, [, row]) => sum + Number(row.total || 0), 0);
  return { generators: generators.length, samples, updatedAt: data.updatedAt || '' };
}
