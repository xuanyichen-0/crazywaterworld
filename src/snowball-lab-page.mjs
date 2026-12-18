import fs from 'node:fs';
import path from 'node:path';

let pageCache = null;

/**
 * 走江踏浪·布局分析器：把 snowball-lab.mjs（纯规则引擎）去掉 export 后内联到页面，
 * 完全在浏览器本地手填盘面并求解，不依赖账号连接与游戏协议。
 */
export function snowballLabPage() {
  const htmlFile = path.resolve(import.meta.dirname, 'snowball-lab-page.html');
  const engineFile = path.resolve(import.meta.dirname, 'snowball-lab.mjs');
  const stamp = Math.max(fs.statSync(htmlFile).mtimeMs, fs.statSync(engineFile).mtimeMs);
  if (pageCache && pageCache.stamp === stamp) return pageCache.text;
  const html = fs.readFileSync(htmlFile, 'utf8');
  const engine = fs.readFileSync(engineFile, 'utf8')
    .replace(/^export\s+/gm, '')
    .replace(/<\/script/gi, '<\\/script');
  if (!html.includes('/*__SNOWBALL_LAB_ENGINE__*/')) throw new Error('布局分析器页面缺少引擎占位符');
  pageCache = { stamp, text: html.replace('/*__SNOWBALL_LAB_ENGINE__*/', () => engine) };
  return pageCache.text;
}
