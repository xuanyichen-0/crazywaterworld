import fs from 'node:fs';
import path from 'node:path';

let pageCache = null;

/**
 * 攻略工具箱页面：把 tools-calc.mjs（数据 + 纯计算函数）去掉 export 后内联进 tools-page.html，
 * 页面完全在浏览器本地计算，不依赖账号连接与游戏协议。
 */
export function toolsPage() {
  const htmlFile = path.resolve(import.meta.dirname, 'tools-page.html');
  const calcFile = path.resolve(import.meta.dirname, 'tools-calc.mjs');
  const stamp = Math.max(fs.statSync(htmlFile).mtimeMs, fs.statSync(calcFile).mtimeMs);
  if (pageCache && pageCache.stamp === stamp) return pageCache.text;
  const html = fs.readFileSync(htmlFile, 'utf8');
  const calc = fs.readFileSync(calcFile, 'utf8')
    .replace(/^export\s+/gm, '')
    .replace(/<\/script/gi, '<\\/script');
  if (!html.includes('/*__TOOLS_CALC__*/')) throw new Error('攻略工具箱页面缺少脚本占位符');
  pageCache = { stamp, text: html.replace('/*__TOOLS_CALC__*/', () => calc) };
  return pageCache.text;
}
