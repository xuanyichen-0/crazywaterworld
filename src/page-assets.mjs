// 首屏外链化：把 src/page.mjs 生成的内联 JS/CSS 抽成内容哈希资源。
// PAGE 仍是「源文档」，自检和版本标识都基于它；这里只在服务启动时做一次
// 渲染时转换，浏览器拿到的 HTML 只剩骨架，脚本与样式可长期缓存。
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';

export const ASSET_PREFIX = '/__assets/';
const IMMUTABLE = 'public, max-age=31536000, immutable';

const PATTERNS = [
  { kind: 'css', re: /<style\b([^>]*)>([\s\S]*?)<\/style>/gi },
  { kind: 'js', re: /<script\b([^>]*)>([\s\S]*?)<\/script>/gi },
];

function fingerprint(body) {
  return '"' + createHash('sha1').update(body).digest('hex').slice(0, 16) + '"';
}

function skipped(kind, attrs, content) {
  if (!content.trim()) return true;
  if (kind !== 'js') return false;
  // 外链脚本、模块脚本与主题初始化脚本（须在首屏前同步执行）保持原样。
  return /\bsrc\s*=/.test(attrs) || /\btype\s*=\s*["']?module/.test(attrs)
    || /\bid\s*=\s*["']?theme-init/.test(attrs);
}

/** 返回瘦版 HTML 与内容哈希资源表；同名内容只保留一份。 */
export function buildPageAssets(page) {
  if (typeof page !== 'string') throw new TypeError('控制台页面必须为字符串');
  const found = [];
  for (const { kind, re } of PATTERNS) {
    for (const match of page.matchAll(re)) {
      const attrs = match[1] || '', content = match[2] || '';
      if (skipped(kind, attrs, content)) continue;
      found.push({ start: match.index, end: match.index + match[0].length, kind, content });
    }
  }
  found.sort((a, b) => a.start - b.start);

  const assets = new Map();
  let html = '', cursor = 0;
  for (const item of found) {
    if (item.start < cursor) continue; // 忽略嵌套误匹配
    const ext = item.kind === 'js' ? '.js' : '.css';
    const hash = createHash('sha256').update(item.content).digest('hex').slice(0, 16);
    const name = 'console-' + hash + ext;
    const url = ASSET_PREFIX + name;
    if (!assets.has(name)) {
      const raw = Buffer.from(item.content, 'utf8');
      const gzip = gzipSync(raw, { level: 9 });
      assets.set(name, {
        name, url,
        type: item.kind === 'js' ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8',
        cache: IMMUTABLE,
        raw, gzip,
        etag: fingerprint(raw), gzipEtag: fingerprint(gzip),
      });
    }
    html += page.slice(cursor, item.start)
      + (item.kind === 'js' ? `<script src="${url}"></script>` : `<link rel="stylesheet" href="${url}">`);
    cursor = item.end;
  }
  html += page.slice(cursor);
  return { html, assets };
}

/** 与 serveClientAsset 同风格的只读资源路由，不解析任意文件路径。 */
export function servePageAsset(req, res, pathname, assets) {
  if (!pathname.startsWith(ASSET_PREFIX)) return false;
  const asset = assets.get(pathname.slice(ASSET_PREFIX.length));
  if (!asset || !['GET', 'HEAD'].includes(req.method)) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    res.end('Not found');
    return true;
  }
  const gzip = /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''));
  const body = gzip ? asset.gzip : asset.raw;
  const headers = {
    'content-type': asset.type,
    'cache-control': asset.cache,
    'x-content-type-options': 'nosniff',
    vary: 'Accept-Encoding',
    etag: gzip ? asset.gzipEtag : asset.etag,
  };
  if (req.headers['if-none-match'] === headers.etag) {
    res.writeHead(304, headers);
    res.end();
  } else {
    res.writeHead(200, { ...headers, 'content-length': body.length,
      ...(gzip ? { 'content-encoding': 'gzip' } : {}) });
    res.end(req.method === 'HEAD' ? undefined : body);
  }
  return true;
}
