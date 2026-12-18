// 网关（xiaotutu.top 入口）回归：HTML 注入时的压缩、缓存协商、会话来源与图标路由。
// 旧实现为注入工具条删掉 Accept-Encoding，导致 1.4MB 明文整页穿过隧道，
// 且把上游「未注入内容」的 ETag 原样发给浏览器，缓存标识与响应体不一致。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { ACCOUNT_BAR, accountBar, accountBarInfo, injectAccountBar, createGateway } from '../hub/gateway.mjs';

let passed = 0, total = 0;
const test = async (name, work) => { total++; await work(); passed++; console.log('通过：' + name); };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-hub-selftest-'));
const sessionFile = path.join(tmp, 'sessions.json');
const TOKEN = 'selftest-token';
const HTML = '<!doctype html><html><body>' + 'x'.repeat(12000) + '</body></html>';
const GZIP_HTML = zlib.gzipSync(Buffer.from(HTML));

fs.writeFileSync(sessionFile, JSON.stringify({ version: 1, sessions: {
  [TOKEN]: { username: 'alice', expiresAt: Date.now() + 3600_000 },
} }));

const upstream = http.createServer((req, res) => {
  if (req.url === '/gz') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'gzip', etag: '"upstream-only"' });
    res.end(GZIP_HTML);
    return;
  }
  if (req.url === '/plain') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body>plain</body></html>');
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end('{"ok":true}');
});

const users = {
  get: username => username === 'alice' ? { username, enabled: true, displayName: '测试' } : null,
  verify: () => null,
  touchLogin() {},
  setDisplayName() {},
  setPassword() {},
};
let instances;
const gateway = createGateway({
  users,
  instances: {
    portOf: () => instances.port,
    ensure: async () => instances.port,
    state: () => ({ status: 'running', port: 17400, since: '2026-12-18T09:05:00+08:00' }),
  },
  host: '127.0.0.1',
  port: 0,
  sessionFile,
  secureCookie: false,
});

await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
instances = { port: upstream.address().port };
await gateway.listen();
const port = gateway.server.address().port;

function request(url, { method = 'GET', headers = {}, body = '' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: url, method, headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}
const asPage = (url, options) => request(url, { ...options, headers: { accept: 'text/html', cookie: `cw_session=${TOKEN}`, ...options?.headers } });

try {
  await test('注入片段导出稳定且带账号实例标注', () => {
    assert.ok(ACCOUNT_BAR.includes('cw-hub-account-bar'));
    assert.ok(accountBar('alice · 17400').includes('cw-hub-meta'));
    assert.equal(accountBarInfo('alice', { status: 'stopped', port: null, since: null }), 'alice');
    assert.match(accountBarInfo('alice', { status: 'running', port: 17400, since: '2026-12-18T09:05:00+08:00' }), /alice · 17400 · 12-18 09:05 启动/);
    assert.equal(injectAccountBar('<html><body>hi</body></html>', 'alice · 17400').match(/id="cw-hub-account-bar"/g).length, 1);
    assert.equal(injectAccountBar(injectAccountBar('<body>hi</body>')).match(/id="cw-hub-account-bar"/g).length, 1, '重复注入不应叠加工具条');
    assert.equal(injectAccountBar('<body><a href="$&">x</a></body>').includes('$&'), true);
  });

  await test('上游已 gzip 时仍注入工具条并保持端到端压缩', async () => {
    const res = await asPage('/gz', { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-encoding'], 'gzip');
    const html = zlib.gunzipSync(res.body).toString('utf8');
    assert.ok(html.includes('cw-hub-account-bar'), '工具条未注入');
    assert.ok(html.includes('alice · 17400'), '实例标注未注入');
    assert.equal(Number(res.headers['content-length']), res.body.length);
    assert.ok(res.body.length < html.length / 2, '压缩后应显著小于注入后的明文');
    assert.notEqual(res.headers.etag, '"upstream-only"', 'ETag 不能沿用未注入内容的标识');
    assert.match(res.headers.vary, /Accept-Encoding/);
  });

  await test('客户端不支持 gzip 时返回明文，且 ETag 与压缩版不同', async () => {
    const plain = await asPage('/gz');
    assert.equal(plain.status, 200);
    assert.equal(plain.headers['content-encoding'], undefined);
    assert.ok(plain.body.toString('utf8').includes('cw-hub-account-bar'));
    const gz = await asPage('/gz', { headers: { 'accept-encoding': 'gzip' } });
    assert.notEqual(gz.headers.etag, plain.headers.etag, '不同编码表示需要不同标识');
  });

  await test('注入后的 ETag 能被浏览器用于 304 协商', async () => {
    const first = await asPage('/gz', { headers: { 'accept-encoding': 'gzip' } });
    const again = await asPage('/gz', { headers: { 'accept-encoding': 'gzip', 'if-none-match': first.headers.etag } });
    assert.equal(again.status, 304, '重复访问应命中协商缓存');
    assert.equal(again.body.length, 0);
  });

  await test('上游未压缩的页面也由网关压缩，不再明文穿过隧道', async () => {
    const res = await asPage('/plain', { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(res.headers['content-encoding'], 'gzip');
    assert.ok(zlib.gunzipSync(res.body).toString('utf8').includes('cw-hub-account-bar'));
    assert.equal(res.headers['cache-control'], 'no-cache');
  });

  await test('HEAD 与非 HTML 响应不做注入', async () => {
    const head = await asPage('/gz', { method: 'HEAD', headers: { 'accept-encoding': 'gzip' } });
    assert.equal(head.body.length, 0);
    const api = await request('/api/whatever', { headers: { accept: 'application/json', cookie: `cw_session=${TOKEN}` } });
    assert.equal(api.body.toString('utf8'), '{"ok":true}');
  });

  await test('触摸图标由网关直供且长效缓存，不再 404', async () => {
    const res = await request('/__icon.png');
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-type'], 'image/png');
    assert.match(res.headers['cache-control'], /immutable/);
    assert.equal(res.body.subarray(1, 4).toString(), 'PNG');
  });

  await test('登录失败限流按真实来源 IP，伪造 XFF 不能重置计数', async () => {
    const base = { 'cf-connecting-ip': '203.0.113.7', 'content-type': 'application/x-www-form-urlencoded' };
    let last;
    for (let i = 0; i < 9; i++) {
      last = await request('/__login', { method: 'POST', headers: { ...base, 'x-forwarded-for': `198.51.100.${i + 1}` }, body: 'username=alice&password=wrong' });
      if (i < 8) assert.equal(last.status, 401, `第 ${i + 1} 次应为 401`);
    }
    assert.equal(last.status, 429, '同一真实 IP 达到上限后应限流');
  });
} finally {
  await gateway.close();
  await new Promise(resolve => upstream.close(resolve));
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`网关注入与缓存测试 ${passed}/${total} 通过`);
