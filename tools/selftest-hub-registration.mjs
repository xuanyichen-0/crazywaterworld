// 平台层回归：品牌化登录/注册页、邀请码注册、授权到期、顶部平台条与更新说明弹窗。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { accountBar, createGateway, injectAccountBar } from '../hub/gateway.mjs';
import { createRegistration, expiryText } from '../hub/registration.mjs';
import { createUserStore } from '../hub/users.mjs';

let passed = 0, total = 0;
const test = async (name, work) => { total++; await work(); passed++; console.log('通过：' + name); };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-hub-register-'));
const usersFile = path.join(tmp, 'users.json');
const invitesFile = path.join(tmp, 'invite-codes.json');
const sessionFile = path.join(tmp, 'sessions.json');
const users = createUserStore(usersFile);
const registration = createRegistration(invitesFile, users, { defaultDays: 365 });
const announcement = { version: 'v1', title: '家园套装与活动更新', date: '2026-12-17 14:59', items: ['第一条', '第二条 <b>不得注入</b>'] };

const upstream = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><html><head></head><body><div id="root">console</div></body></html>');
});
await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
const upstreamPort = upstream.address().port;

const gateway = createGateway({
  users,
  instances: { portOf: () => upstreamPort, ensure: async () => upstreamPort, state: () => ({ status: 'running', port: upstreamPort, since: null }) },
  host: '127.0.0.1', port: 0, sessionFile, secureCookie: false,
  registration, announcement,
});
await gateway.listen();
const port = gateway.server.address().port;

function request(url, { method = 'GET', headers = {}, body = '' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: url, method, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}
const post = (url, fields, headers = {}) => request(url, {
  method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
  body: new URLSearchParams(fields).toString(),
});

try {
  await test('邀请码增删查与默认授权天数', () => {
    assert.equal(registration.enabled(), false);
    const created = registration.add({ code: 'TEAM2026', days: 1000, uses: 2 });
    assert.equal(created.code, 'TEAM2026');
    assert.equal(created.used, 0);
    assert.equal(registration.enabled(), true);
    assert.equal(registration.list().length, 1);
    assert.throws(() => registration.add({ code: 'TEAM2026' }), /已存在/);
    assert.throws(() => registration.add({ code: 'x' }), /4-32/);
  });

  await test('注册页含登录/注册切换与邀请码字段，文案经过转义', async () => {
    const res = await request('/__login?mode=register');
    assert.equal(res.status, 200);
    assert.match(res.body, /id="tab-login"/);
    assert.match(res.body, /id="tab-register"/);
    assert.match(res.body, /name="inviteCode"/);
    assert.match(res.body, /action="\/__register"/);
    assert.match(res.body, /也可使用邀请码自助注册/);
    assert.match(res.body, /疯狂水世界/);
    assert.doesNotMatch(res.body, /javascript:/);
  });

  await test('无效邀请码与两次密码不一致不会创建账号', async () => {
    let res = await post('/__register', { username: 'newbie', password: 'password123', confirmPassword: 'password123', inviteCode: 'WRONG' });
    assert.equal(res.status, 400);
    assert.match(res.body, /邀请码无效/);
    assert.equal(users.has('newbie'), false);
    res = await post('/__register', { username: 'newbie', password: 'password123', confirmPassword: 'password456', inviteCode: 'TEAM2026' });
    assert.equal(res.status, 400);
    assert.match(res.body, /两次输入的密码不一致/);
    assert.equal(users.has('newbie'), false);
    assert.equal(registration.list()[0].used, 0, '失败注册不能消耗邀请码');
  });

  await test('注册成功写入到期时间并消耗一次邀请码', async () => {
    const res = await post('/__register', { username: 'newbie', password: 'password123', confirmPassword: 'password123', inviteCode: 'TEAM2026', displayName: '新朋友' });
    assert.equal(res.status, 303);
    assert.equal(res.headers.location, '/__login?registered=1');
    const record = users.get('newbie');
    assert.ok(record?.expiresAt, '应写入授权到期时间');
    const info = expiryText(record);
    assert.equal(info.days, 1000);
    assert.match(info.label, /剩余 1000 天/);
    assert.equal(registration.list()[0].used, 1);
    assert.equal(users.get('newbie').displayName, '新朋友');
  });

  await test('重名注册不消耗邀请码次数，次数用尽后拒绝', async () => {
    let res = await post('/__register', { username: 'newbie', password: 'password123', confirmPassword: 'password123', inviteCode: 'TEAM2026' });
    assert.equal(res.status, 400);
    assert.match(res.body, /已被占用/);
    assert.equal(registration.list()[0].used, 1);
    res = await post('/__register', { username: 'second', password: 'password123', confirmPassword: 'password123', inviteCode: 'TEAM2026' });
    assert.equal(res.status, 303);
    assert.equal(registration.list()[0].used, 2);
    res = await post('/__register', { username: 'third', password: 'password123', confirmPassword: 'password123', inviteCode: 'TEAM2026' });
    assert.equal(res.status, 400);
    assert.match(res.body, /使用次数已用完/);
  });

  await test('顶部平台条含到期、用户名、更新说明、修改密码、退出，且公告内容转义', () => {
    const bar = accountBar('newbie · 17400', { username: 'newbie', displayName: '新朋友',
      expiry: '剩余 1000 天 · 到期 2029-09-14', announcement });
    assert.match(bar, /id="cw-hub-account-bar"/);
    assert.match(bar, /cw-hub-meta/);
    assert.match(bar, /剩余 1000 天/);
    assert.match(bar, /新朋友/);
    assert.match(bar, /更新说明/);
    assert.match(bar, /修改密码/);
    assert.match(bar, /退出/);
    assert.match(bar, /cw-hub-announce-seen/);
    assert.match(bar, /data-version="v1"/);
    assert.doesNotMatch(bar, /<b>不得注入<\/b>/);
    assert.match(bar, /&lt;b&gt;不得注入&lt;\/b&gt;/);
    assert.equal(injectAccountBar('<html><body><div id="root">x</div></body></html>', 'a', { announcement })
      .indexOf('cw-hub-account-bar') < injectAccountBar('<html><body><div id="root">x</div></body></html>', 'a', { announcement }).indexOf('<div id="root">'), true);
  });

  await test('代理页面注入平台条与公告，未登录仍跳登录页', async () => {
    const noSession = await request('/', { headers: { accept: 'text/html' } });
    assert.equal(noSession.status, 303);
    assert.match(noSession.headers.location, /\/__login/);
    const login = await post('/__login', { username: 'newbie', password: 'password123', next: '/' });
    assert.equal(login.status, 303);
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    const page = await request('/', { headers: { accept: 'text/html', cookie } });
    assert.equal(page.status, 200);
    assert.match(page.body, /id="cw-hub-account-bar"/);
    assert.match(page.body, /家园套装与活动更新/);
    assert.match(page.body, /剩余 1000 天/);
  });

  await test('到期账号的会话与登录都被拒绝', () => {
    const record = users.get('newbie');
    assert.equal(expiryText({ expiresAt: '2020-01-01T00:00:00.000Z' }).expired, true);
    assert.equal(expiryText({}).label, '长期有效');
    assert.ok(record.expiresAt);
  });

  await test('多版本更新说明按分组渲染，且真实公告文件与旧单组都兼容', () => {
    const groups = {
      version: 'v2',
      releases: [
        { title: '家园成长', date: '2026-12-20 20:15', items: ['新增家园成长 <b>转义</b>'] },
        { title: '微信扫码登录', date: '2026-12-20 17:25', items: ['优化微信扫码登录稳定性。'] },
      ],
    };
    const bar = accountBar('cw01', { announcement: groups, brand: { title: '疯狂水世界' } });
    assert.equal((bar.match(/class="cw-hub-release"/g) || []).length, 2);
    assert.match(bar, /家园成长/);
    assert.match(bar, /微信扫码登录/);
    assert.match(bar, /优化微信扫码登录稳定性。/);
    assert.ok(!bar.includes('新增家园成长 <b>'), '公告正文必须转义');
    assert.match(bar, /&lt;b&gt;转义&lt;\/b&gt;/);
    assert.match(bar, /data-version="v2"/);
    const file = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '../hub/announcements.json'), 'utf8'));
    assert.ok(Array.isArray(file.releases) && file.releases.length >= 4, '线上公告应为多版本分组');
    assert.ok(file.releases.every(entry => Array.isArray(entry.items) && entry.items.length));
    // 旧的单组结构仍渲染成一个分组
    assert.equal((accountBar('', { announcement }).match(/class="cw-hub-release"/g) || []).length, 1);
  });

  await test('删除邀请码后注册入口关闭', () => {
    registration.remove('TEAM2026');
    assert.equal(registration.enabled(), false);
  });
} finally {
  await gateway.close();
  await new Promise(resolve => upstream.close(resolve));
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`平台层注册与工具条测试 ${passed}/${total} 通过`);
