// 首屏外链化回归：内联 JS/CSS 抽成内容哈希资源后的瘦 HTML、immutable 缓存与子页协商缓存。
// 全程离线：临时数据目录 + createConsole({ port: 0 })，不连游戏服务器。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-page-assets-'));
process.env.CW_DATA_DIR = dir;
process.env.CW_CONFIG_PACK = path.join(dir, 'config.json');
fs.writeFileSync(process.env.CW_CONFIG_PACK, '[]');

const { createConsole } = await import('../src/server.mjs');
const { PAGE } = await import('../src/page.mjs');
const { renderVersionedPage } = await import('../src/console-version.mjs');
const { buildPageAssets, ASSET_PREFIX } = await import('../src/page-assets.mjs');

let passed = 0, total = 0;
const test = async (name, work) => { total++; await work(); passed++; console.log('通过：' + name); };

await test('抽取规则：大段内联资源外链化，主题初始化与模块脚本保持内联/外链', () => {
  const source = `<html><head><script id="theme-init">var theme=1;</script>`
    + `<style>@layer page;</style><style id="cw-finish">body{color:red}</style>`
    + `<script src="/ui/x.js"></script>`
    + `<body><script>function main(){return 1}</script><script type="module" src="/ui/m.js"></script>`;
  const { html, assets } = buildPageAssets(source);
  assert.equal(assets.size, 3, '两个 style + 一个主 script');
  assert.ok(html.includes('<script id="theme-init">var theme=1;</script>'), '主题脚本必须留在首屏');
  assert.ok(html.includes('<script src="/ui/x.js"></script>'));
  assert.ok(html.includes('<script type="module" src="/ui/m.js"></script>'));
  assert.equal((html.match(/<link rel="stylesheet"/g) || []).length, 2);
  for (const asset of assets.values()) {
    assert.match(asset.name, /^console-[0-9a-f]{16}\.(js|css)$/);
    assert.equal(asset.url, ASSET_PREFIX + asset.name);
    assert.match(asset.cache, /immutable/);
  }
  const again = buildPageAssets(source);
  assert.deepEqual([...again.assets.keys()].sort(), [...assets.keys()].sort(), '内容哈希必须稳定');
  const changed = buildPageAssets(source.replace('return 1', 'return 2'));
  assert.notDeepEqual([...changed.assets.keys()].sort(), [...assets.keys()].sort(), '内容变化必须换哈希');
});

await test('重复内容只生成一份资源', () => {
  const source = '<style>a{}</style><style>a{}</style><script>b()</script>';
  const { html, assets } = buildPageAssets(source);
  assert.equal(assets.size, 2);
  const urls = [...assets.values()].map(asset => asset.url);
  for (const url of urls) assert.equal((html.match(new RegExp(url, 'g')) || []).length, url.includes('.css') ? 2 : 1);
});

const app = createConsole({ port: 0 });
await app.listen();
const port = app.server.address().port;

function request(pathname, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}
const asText = res => res.headers['content-encoding'] === 'gzip' ? zlib.gunzipSync(res.body).toString('utf8') : res.body.toString('utf8');

let version, expected;
try {
  await test('首页只返回瘦 HTML，脚本与样式改为内容哈希外链', async () => {
    const home = await request('/', { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(home.status, 200);
    assert.equal(home.headers['content-encoding'], 'gzip');
    assert.equal(home.headers['cache-control'], 'no-cache');
    version = home.headers['x-cw-console-version'];
    assert.ok(version?.startsWith('cw-'));
    assert.equal(version.endsWith(createHash('sha256').update(PAGE).digest('hex').slice(0, 16)), true,
      '版本仍按完整源文档计算，改脚本也会让旧页面失效');
    const html = asText(home);
    expected = buildPageAssets(renderVersionedPage(PAGE, version));
    assert.equal(html, expected.html);
    assert.ok(html.length < PAGE.length / 3, `瘦 HTML 应远小于源文档：${html.length} vs ${PAGE.length}`);
    assert.ok(home.body.length < Buffer.byteLength(PAGE) / 8, 'gzip 首屏应显著变小');
    assert.equal((html.match(/<script src="\/__assets\//g) || []).length, 1);
    assert.equal((html.match(/<link rel="stylesheet" href="\/__assets\//g) || []).length, 2);
    assert.ok(!html.includes('@layer properties, theme, base'), '大段样式已不在 HTML 里');
    assert.ok(html.includes('<script id="theme-init">'), '主题初始化仍在首屏');
    assert.ok(html.includes('id="tab-overview"'), 'SSR 骨架保留');
  });

  await test('外链资源内容完整可解析，带 immutable / nosniff / Vary', async () => {
    assert.equal(expected.assets.size, 3);
    for (const asset of expected.assets.values()) {
      const res = await request(asset.url);
      assert.equal(res.status, 200, asset.url);
      assert.equal(res.headers['content-type'], asset.type);
      assert.match(res.headers['cache-control'], /max-age=31536000, immutable/);
      assert.equal(res.headers['x-content-type-options'], 'nosniff');
      assert.match(res.headers.vary, /Accept-Encoding/);
      assert.equal(res.body.toString('utf8'), asset.raw.toString('utf8'), '资源内容必须与源内联内容一致');
      if (asset.name.endsWith('.js')) new vm.Script(res.body.toString('utf8'));
    }
  });

  await test('资源按客户端能力压缩，两种编码 ETag 不同且可协商 304', async () => {
    const asset = [...expected.assets.values()].find(item => item.name.endsWith('.js'));
    const plain = await request(asset.url);
    const zipped = await request(asset.url, { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(zipped.headers['content-encoding'], 'gzip');
    assert.equal(asText(zipped), asset.raw.toString('utf8'));
    assert.ok(zipped.body.length < plain.body.length / 2, '压缩应明显变小');
    assert.notEqual(plain.headers.etag, zipped.headers.etag, '不同表示不能共用标识');
    assert.equal(asset.etag, plain.headers.etag);
    assert.equal(asset.gzipEtag, zipped.headers.etag);
    const again = await request(asset.url, { headers: { 'accept-encoding': 'gzip', 'if-none-match': zipped.headers.etag } });
    assert.equal(again.status, 304);
    assert.equal(again.body.length, 0);
  });

  await test('HEAD 不返回资源体，未知资源 404 且不缓存', async () => {
    const asset = [...expected.assets.values()][0];
    const head = await request(asset.url, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.body.length, 0);
    assert.equal(Number(head.headers['content-length']), asset.raw.length);
    const missing = await request(ASSET_PREFIX + 'console-deadbeef.js');
    assert.equal(missing.status, 404);
    assert.equal(missing.headers['cache-control'], 'no-store');
  });

  await test('首页复访仍按最终瘦 HTML 协商 304', async () => {
    const first = await request('/');
    const again = await request('/', { headers: { 'if-none-match': first.headers.etag } });
    assert.equal(again.status, 304);
    assert.equal(again.body.length, 0);
  });

  await test('五个子页补上 gzip / ETag / nosniff 并支持 304', async () => {
    for (const page of ['/homeland', '/tools', '/supply', '/snowball', '/snowball-lab']) {
      const res = await request(page, { headers: { 'accept-encoding': 'gzip' } });
      assert.equal(res.status, 200, page);
      assert.equal(res.headers['content-encoding'], 'gzip', page);
      assert.equal(res.headers['x-content-type-options'], 'nosniff', page);
      assert.ok(res.headers.etag, page);
      assert.match(res.headers['cache-control'], /no-cache/);
      assert.ok(asText(res).includes('cw-console-version'), page);
      const again = await request(page, { headers: { 'if-none-match': res.headers.etag } });
      assert.equal(again.status, 304, page);
    }
  });
} finally {
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log(`首屏外链化回归测试 ${passed}/${total} 通过`);
