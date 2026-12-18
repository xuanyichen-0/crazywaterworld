import fs from 'node:fs';
import path from 'node:path';

let pageCache = null;

/**
 * 补给计算页面：读取当前账号游戏内补给（背包推送 + 英雄穿戴），
 * 复用 tools-calc.mjs 的纯计算函数给出合成金币 / 生产期望，
 * 拼图摆法与穿戴方案走只读 API（基于游戏真实库存）。
 * 页面不执行任何会消耗/改变游戏状态的操作。
 */
export function supplyPage() {
  const htmlFile = path.resolve(import.meta.dirname, 'supply-page.html');
  const calcFile = path.resolve(import.meta.dirname, 'tools-calc.mjs');
  const stamp = Math.max(fs.statSync(htmlFile).mtimeMs, fs.statSync(calcFile).mtimeMs);
  if (pageCache && pageCache.stamp === stamp) return pageCache.text;
  const html = fs.readFileSync(htmlFile, 'utf8');
  const calc = fs.readFileSync(calcFile, 'utf8')
    .replace(/^export\s+/gm, '')
    .replace(/<\/script/gi, '<\\/script');
  if (!html.includes('/*__TOOLS_CALC__*/')) throw new Error('补给计算页面缺少脚本占位符');
  pageCache = { stamp, text: html.replace('/*__TOOLS_CALC__*/', () => calc) };
  return pageCache.text;
}
