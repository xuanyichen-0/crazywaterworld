// 多用户网关：统一入口，登录后把请求反向代理到该用户自己的实例。
// 实例只监听 127.0.0.1，因此除网关外没有其他进入方式。
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { expiryText } from './registration.mjs';

const SESSION_COOKIE = 'cw_session';
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_MAX_FAILS = 8;
// SSE 心跳的填充长度：足以跨过 gzip/代理的缓冲阈值，又不至于浪费带宽。
const KEEPALIVE_PAD = 2048;
// 被 CDN 缓冲时，主动结束 SSE 连接的周期（毫秒）。未设置则按需自动判断。
const SSE_CYCLE_ENV = process.env.CW_HUB_SSE_CYCLE_MS;
// 经 Cloudflare 时默认 10 秒一轮，本地直连不受影响。
const SSE_CYCLE_DEFAULT_MS = 10_000;
// 控制台页引用的 apple-touch-icon 此前在实例侧没有对应路由，公网会返回 JSON 404。
// 由网关直接给一张 180×180 的 PNG，独立长效缓存，不随每次 HTML 重复传输。
const TOUCH_ICON_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAALQAAAC0CAIAAACyr5FlAAACg0lEQVR42u3d0W3DMBBEwSshjaSAVObqXJvdQD7Jo3g7wKtgNYATS6Lr5/dP+rcygeAQHIJDcAgOwSE4BIfgEBwSHIJDcAiOlj7v1+f9sgMccMABBxyrZPABBxxwwAEHHHA0yeADDjjggAOOtTL4gAMOOOCAY60MPuCAAw444Fgrgw844IADDjjggKNJRrgPOOCAAw44lstI9gEHHHDAAccOGbE+4IADDjjg2CQj0wcccMABBxxwwHFARqAPOOCAAw44tspI8wEHHHDAAcduGVE+4IADDjjgaJCR4wMOOOCAAw444DgsI8QHHHDAAQccbTISfMABBxxwwNEpY7wPOOCAAw44mmXM9gEHHEk4OlnMJlJMUDIWx3NMzFNSTFAyAcddIAZAKSYouQ/HVBMXKSkmKHk0jmQQT4ZSTFDyIByu9y1KiglKzuBwIa+GUkxQ0oHDFRqmpJigZDEO0ydAKSYogUObcVDiYwUUf5D6V5YJX4Ix4etzJtx4A8ItewXdsqfEwz6UeEwQFA8YU+LVBC81MeF1SCa8SA2EIxgcwQCHw1vgcOwTHA6MgwMOOPhwSC0ccMABRwgOP6kBBxxwwAHHRT7GTwcHHHDAAUebj4Td4IADDjjggAOOwz5CRoMDDjjggKPBR85icMABBxxw7PYRNRcccMABBxxbfaRtBQcccMABBxxwHPAROBQccMABBxybfGSuBAcccMABxw4fsRPBAQcccMCx3EfyPnDAAQcccMABR5OP8HHggAMOOOBY6MMycMABBxxwrPJhEzjggAMOOFb5sAYccMABBxxwwLHdhx3ggAMOOOAQHIJDcAgOwSE4BIcEh+AQHIJDcAgOwaHb+gI/4slaLSqqnAAAAABJRU5ErkJggg==', 'base64');
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function parseCookies(header) {
  const out = Object.create(null);
  for (const part of String(header ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    if (key) out[key] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return out;
}

function cookieHeader(token, secure, maxAgeSeconds) {
  const parts = [`${SESSION_COOKIE}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSeconds}`];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

export const DEFAULT_BRAND = { title: '疯狂水世界', subtitle: '挂机控制台 · 让托管更省心' };

// 登录/注册同页切换：管理员分配账号之外，也支持凭邀请码自助注册。
// 纯前端切 tab，不引入任何外部资源；错误信息与 next 都做 HTML 转义。
function loginPage({ error = '', notice = '', next = '/', mode = 'login', brand = DEFAULT_BRAND,
  registrationEnabled = false, values = {} } = {}) {
  const register = mode === 'register';
  const title = String(brand?.title || DEFAULT_BRAND.title);
  const subtitle = String(brand?.subtitle || DEFAULT_BRAND.subtitle);
  const val = key => escapeHtml(values[key] ?? '');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${register ? '注册' : '登录'} · ${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px;
    font: 14px/1.6 system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
    color: #16181b; background: #effffb;
    box-shadow: inset 0 0 0 8px rgba(60,220,190,.35), inset 0 0 90px rgba(60,220,190,.18); }
  .card { width: 100%; max-width: 360px; padding: 32px 28px 30px; border-radius: 18px;
    background: #fff; box-shadow: 0 18px 60px rgba(16,60,60,.13); text-align: center; }
  h1 { margin: 0; font-size: 22px; font-weight: 800; letter-spacing: .02em; }
  .sub { margin: 6px 0 22px; font-size: 12px; color: #8b9298; }
  .tabs { display: flex; gap: 4px; padding: 4px; margin-bottom: 20px; border-radius: 10px; background: #f1f3f4; }
  .tabs button { flex: 1; padding: 8px; font: inherit; font-weight: 600; color: #6c757b;
    background: transparent; border: 0; border-radius: 8px; cursor: pointer; }
  .tabs button.on { color: #16181b; background: #fff; box-shadow: 0 1px 5px rgba(0,0,0,.08); }
  form { display: grid; gap: 14px; text-align: left; }
  form[hidden] { display: none; }
  label { display: grid; gap: 6px; font-size: 12px; color: #6c757b; }
  input { padding: 11px 13px; font: inherit; color: #16181b; background: #fff;
    border: 1px solid #d9dee1; border-radius: 9px; }
  input:focus { outline: none; border-color: #16181b; box-shadow: 0 0 0 3px rgba(60,220,190,.22); }
  .primary { padding: 12px; font: inherit; font-weight: 600; color: #fff; background: #16181b;
    border: 0; border-radius: 9px; cursor: pointer; }
  .primary:hover { background: #30343a; }
  .msg { padding: 9px 12px; border-radius: 8px; font-size: 12.5px; }
  .err { background: rgba(220,70,70,.1); color: #a82b2b; }
  .note { background: rgba(60,160,140,.12); color: #167a68; }
  .hint { margin: 14px 0 0; font-size: 11.5px; color: #9aa1a6; text-align: center; }
</style>
</head>
<body>
<div class="card">
  <h1>${escapeHtml(title)}</h1>
  <p class="sub">${escapeHtml(subtitle)}</p>
  <div class="tabs">
    <button type="button" id="tab-login" class="${register ? '' : 'on'}">登录</button>
    <button type="button" id="tab-register" class="${register ? 'on' : ''}">注册</button>
  </div>
  ${error ? `<div class="msg err">${escapeHtml(error)}</div>` : ''}
  ${notice ? `<div class="msg note">${escapeHtml(notice)}</div>` : ''}
  <form id="form-login" method="post" action="/__login" ${register ? 'hidden' : ''}>
    <input type="hidden" name="next" value="${escapeHtml(next)}">
    <label>账号<input name="username" value="${val('username')}" autocomplete="username" autocapitalize="off" required autofocus></label>
    <label>密码<input name="password" type="password" autocomplete="current-password" required></label>
    <button class="primary" type="submit">登录</button>
  </form>
  <form id="form-register" method="post" action="/__register" ${register ? '' : 'hidden'}>
    <input type="hidden" name="next" value="${escapeHtml(next)}">
    <label>账号（2-32 位小写字母、数字、下划线或连字符）<input name="username" value="${val('username')}" autocomplete="username" autocapitalize="off" required></label>
    <label>显示名<input name="displayName" value="${val('displayName')}" maxlength="24"></label>
    <label>密码（至少 8 位）<input name="password" type="password" autocomplete="new-password" minlength="8" required></label>
    <label>确认密码<input name="confirmPassword" type="password" autocomplete="new-password" minlength="8" required></label>
    <label>邀请码<input name="inviteCode" value="${val('inviteCode')}" autocapitalize="off" required></label>
    <button class="primary" type="submit">注册</button>
  </form>
  <p class="hint">${registrationEnabled ? '注册需要有效邀请码，授权天数由邀请码决定' : '请使用管理员分配给你的账号登录'}</p>
</div>
<script>
(function(){
  var login=document.getElementById('form-login'), register=document.getElementById('form-register');
  var tl=document.getElementById('tab-login'), tr=document.getElementById('tab-register');
  function set(mode){
    var isRegister=mode==='register';
    login.hidden=isRegister; register.hidden=!isRegister;
    tl.className=isRegister?'':'on'; tr.className=isRegister?'on':'';
    try{ (isRegister?register:login).querySelector('input:not([type=hidden])').focus(); }catch(e){}
  }
  tl.addEventListener('click',function(){set('login');});
  tr.addEventListener('click',function(){set('register');});
})();
</script>
</body>
</html>`;
}

// 注入到控制台页面右侧中间的小工具条：改账号 / 切换账号。
// 控制台本身是独立构建的前端，改它要重新打包，所以在网关侧注入，零侵入。
// 位置放在右侧垂直居中：控制台顶部有工具栏、底部有固定导航，四角都会打架。
// info 是稳定的实例信息（账号、端口、启动时间），不随每次请求变化，
// 因此注入后的 ETag 仍然可缓存；内容变化时浏览器会自动拉新页面。
// 顶部平台条：品牌/账号、授权到期、更新说明弹窗、修改密码、退出。
// 由网关注入到控制台 HTML，控制台本身仍可独立构建，不需要改前端源码。
export function accountBar(info = '', options = {}) {
  const { username = '', displayName = '', expiry = '', announcement = null, brand = DEFAULT_BRAND } = options;
  const meta = info ? `<span class="cw-hub-meta" title="页面由网关注入；数据来自该账号自己的控制台实例">${escapeHtml(info)}</span>` : '';
  const expiryHtml = expiry ? `<span class="cw-hub-expiry">${escapeHtml(expiry)}</span>` : '';
  const who = escapeHtml(displayName || username);
  // 公告按版本分组：旧版单组 {title,date,items} 自动兼容成一个分组。
  const releases = (Array.isArray(announcement?.releases) ? announcement.releases : [])
    .filter(entry => entry && Array.isArray(entry.items) && entry.items.length);
  if (!releases.length && Array.isArray(announcement?.items) && announcement.items.length) {
    releases.push({ title: announcement.title ?? '', date: announcement.date ?? '', items: announcement.items });
  }
  const releaseHtml = releases.map(entry => `<section class="cw-hub-release">
    <div class="cw-hub-modal-head"><b>${escapeHtml(entry.title ?? '')}</b><span>${escapeHtml(entry.date ?? '')}</span></div>
    <ul>${entry.items.map(item => `<li>${escapeHtml(item)}</li>`).join('')}</ul>
  </section>`).join('');
  const modal = announcement ? `<div id="cw-hub-announce" class="cw-hub-modal" hidden data-version="${escapeHtml(announcement.version ?? '')}">
  <div class="cw-hub-modal-card" role="dialog" aria-modal="true" aria-label="更新说明">
    <h2>更新说明</h2>
    ${releaseHtml}
    <button id="cw-hub-announce-ok" type="button">知道了</button>
  </div>
</div>` : '';
  return `<style>
#cw-hub-account-bar{position:relative;z-index:2147483000;display:flex;align-items:center;gap:10px;
  flex-wrap:wrap;padding:6px 12px;font:12px/1.5 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;
  color:#20262b;background:rgba(255,255,255,.96);border-bottom:1px solid rgba(60,200,175,.55);
  box-shadow:0 2px 10px rgba(16,60,60,.07)}
#cw-hub-account-bar .cw-hub-brand{font-weight:700;font-size:13px}
#cw-hub-account-bar .cw-hub-meta{font-size:11px;color:#7b858b}
#cw-hub-account-bar .cw-hub-expiry{font-size:11px;color:#167a68}
#cw-hub-account-bar .cw-hub-user{margin-left:auto;font-size:11px;color:#7b858b}
#cw-hub-account-bar .cw-hub-actions{display:flex;gap:6px;align-items:center}
#cw-hub-account-bar .cw-hub-actions a,#cw-hub-account-bar .cw-hub-actions button{
  padding:5px 10px;font:600 11.5px/1.4 inherit;color:#2563c9;text-decoration:none;cursor:pointer;
  background:#fff;border:1px solid #9dc4f5;border-radius:7px}
#cw-hub-account-bar .cw-hub-actions a:hover,#cw-hub-account-bar .cw-hub-actions button:hover{background:#eef5ff}
.cw-hub-modal{position:fixed;inset:0;z-index:2147483001;display:grid;place-items:center;padding:20px;
  background:rgba(10,18,20,.55);font:14px/1.7 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
.cw-hub-modal[hidden]{display:none}
.cw-hub-modal-card{width:100%;max-width:620px;max-height:82vh;overflow:auto;padding:24px 26px 20px;
  border-radius:16px;background:#fff;color:#20262b;box-shadow:0 24px 70px rgba(0,0,0,.28)}
.cw-hub-modal-card h2{margin:0 0 16px;font-size:18px}
.cw-hub-release{margin:0 0 18px;padding-bottom:6px;border-bottom:1px solid #eef0f1}
.cw-hub-release:last-of-type{border-bottom:0;margin-bottom:6px}
.cw-hub-modal-head{display:flex;gap:10px;align-items:baseline;justify-content:space-between;
  padding-bottom:10px;border-bottom:1px solid #eef0f1;font-size:14px}
.cw-hub-modal-head span{flex:none;font-size:11.5px;color:#8b9298}
.cw-hub-modal-card ul{margin:14px 0;padding-left:20px}
.cw-hub-modal-card li{margin:0 0 10px;font-size:13px}
#cw-hub-announce-ok{display:block;margin-left:auto;padding:8px 22px;font:600 13px/1.5 inherit;
  color:#fff;background:#16181b;border:0;border-radius:9px;cursor:pointer}
@media print{#cw-hub-account-bar,.cw-hub-modal{display:none}}
</style>
<div id="cw-hub-account-bar">
  <span class="cw-hub-brand">${escapeHtml(brand?.title || DEFAULT_BRAND.title)}</span>
  ${meta}${expiryHtml}
  <span class="cw-hub-user">${who}</span>
  <span class="cw-hub-actions">
    ${announcement ? '<button id="cw-hub-announce-open" type="button">更新说明</button>' : ''}
    <a href="/homeland" title="家园工坊：棋盘、订单、一键合并/解锁">家园</a>
    <a href="/__account" title="账号设置：改显示名、改密码">修改密码</a>
    <a href="/__logout" title="退出登录，换个账号登录">退出</a>
  </span>
</div>${modal}
<script>
(function(){
  var modal=document.getElementById('cw-hub-announce'); if(!modal)return;
  var version=modal.getAttribute('data-version')||'', key='cw-hub-announce-seen';
  function open(){modal.hidden=false;}
  function close(){modal.hidden=true;try{localStorage.setItem(key,version);}catch(e){}}
  var openBtn=document.getElementById('cw-hub-announce-open');
  if(openBtn)openBtn.addEventListener('click',open);
  var ok=document.getElementById('cw-hub-announce-ok');
  if(ok)ok.addEventListener('click',close);
  modal.addEventListener('click',function(e){if(e.target===modal)close();});
  var seen=''; try{seen=localStorage.getItem(key)||'';}catch(e){}
  if(version&&seen!==version)open();
})();
</script>`;
}

// 保留无状态版本的导出，方便自检和文档引用。
export const ACCOUNT_BAR = accountBar();

export function accountBarInfo(username, state) {
  if (!state || state.status === 'stopped') return username;
  const since = state.since ? new Date(state.since) : null;
  const stamp = since && !Number.isNaN(since.valueOf())
    ? `${String(since.getMonth() + 1).padStart(2, '0')}-${String(since.getDate()).padStart(2, '0')} `
      + `${String(since.getHours()).padStart(2, '0')}:${String(since.getMinutes()).padStart(2, '0')}`
    : '';
  return `${username}${state.port ? ` · ${state.port}` : ''}${stamp ? ` · ${stamp} 启动` : ''}`;
}

export function injectAccountBar(html, info = '', options = {}) {
  if (html.includes('cw-hub-account-bar')) return html;
  const bar = info || Object.keys(options).length ? accountBar(info, options) : ACCOUNT_BAR;
  // 顶部条要占文档流的第一行，不能盖住控制台自己的页头；放在 <body> 之后最稳。
  const body = /<body\b[^>]*>/i.exec(html);
  if (body) return html.slice(0, body.index + body[0].length) + bar + html.slice(body.index + body[0].length);
  if (/<\/body>/i.test(html)) return html.replace(/<\/body>/i, () => `${bar}</body>`);
  return html + bar;
}

function decodeBody(buffer, encoding) {
  const type = String(encoding ?? '').toLowerCase();
  if (!type || type === 'identity') return buffer.toString('utf8');
  if (type === 'gzip') return zlib.gunzipSync(buffer).toString('utf8');
  if (type === 'deflate') return zlib.inflateSync(buffer).toString('utf8');
  if (type === 'br') return zlib.brotliDecompressSync(buffer).toString('utf8');
  throw new Error(`不支持的上游压缩格式 ${type}`);
}

function accountPage({ username, displayName, note = '', error = '', next = '/' }) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>账号设置 · 挂机控制台</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px;
    font: 14px/1.6 system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
    background: #f4f4f2; color: #1c1c1a; }
  @media (prefers-color-scheme: dark) { body { background: #17171a; color: #ececea; } }
  .wrap { width: 100%; max-width: 420px; display: grid; gap: 16px; }
  .card { display: grid; gap: 12px; padding: 22px 22px 24px;
    border: 1px solid rgba(128,128,128,.28); border-radius: 14px; background: rgba(255,255,255,.5); }
  @media (prefers-color-scheme: dark) { .card { background: rgba(255,255,255,.04); } }
  h1 { margin: 0; font-size: 16px; font-weight: 500; }
  h2 { margin: 0; font-size: 13px; font-weight: 600; opacity: .8; }
  .who { font-size: 13px; opacity: .78; }
  .who b { opacity: 1; font-weight: 600; }
  label { display: grid; gap: 6px; font-size: 12px; opacity: .72; }
  input { padding: 9px 11px; font: inherit; color: inherit; background: transparent;
    border: 1px solid rgba(128,128,128,.38); border-radius: 8px; }
  input:focus { outline: 2px solid rgba(90,140,220,.55); outline-offset: 1px; }
  button { padding: 10px; font: inherit; font-weight: 500; color: #fff; background: #3568c4;
    border: 0; border-radius: 8px; cursor: pointer; }
  button:hover { background: #2d5aae; }
  .row { display: flex; gap: 10px; }
  .row > * { flex: 1; }
  .msg { padding: 8px 11px; border-radius: 8px; font-size: 12.5px; }
  .err { background: rgba(220,70,70,.12); color: #a82b2b; }
  .ok { background: rgba(30,150,90,.13); color: #1a7a4a; }
  @media (prefers-color-scheme: dark) {
    .err { color: #ff9b9b; } .ok { color: #7bdca7; }
  }
  .links { display: flex; gap: 14px; font-size: 12.5px; }
  .links a { color: #3568c4; text-decoration: none; }
  .links a:hover { text-decoration: underline; }
  .hint { font-size: 11.5px; opacity: .6; line-height: 1.5; }
</style>
</head>
<body>
<div class="wrap">
  <div class="card">
    <h1>账号设置</h1>
    <div class="who">当前账号 <b>${escapeHtml(username)}</b>（显示名 ${escapeHtml(displayName)}）</div>
    ${error ? `<div class="msg err">${escapeHtml(error)}</div>` : ''}
    ${note ? `<div class="msg ok">${escapeHtml(note)}</div>` : ''}
  </div>

  <form class="card" method="post" action="/__account">
    <h2>修改显示名</h2>
    <input type="hidden" name="action" value="name">
    <label>显示名（1-24 个字符，仅影响界面显示）<input name="displayName" value="${escapeHtml(displayName)}" maxlength="24" required></label>
    <button type="submit">保存显示名</button>
  </form>

  <form class="card" method="post" action="/__account">
    <h2>修改密码</h2>
    <input type="hidden" name="action" value="password">
    <label>当前密码<input name="currentPassword" type="password" autocomplete="current-password" required></label>
    <label>新密码（至少 8 位）<input name="newPassword" type="password" autocomplete="new-password" minlength="8" required></label>
    <label>确认新密码<input name="confirmPassword" type="password" autocomplete="new-password" minlength="8" required></label>
    <button type="submit">更新密码</button>
    <div class="hint">改完密码后，该账号在其他设备上的登录会失效，需要用新密码重新登录。</div>
  </form>

  <div class="links">
    <a href="${escapeHtml(next)}">← 返回控制台</a>
    <a href="/__logout">切换账号（退出登录）</a>
  </div>
</div>
</body>
</html>`;
}

function readBody(req, limit = 8192) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export function createGateway({ users, instances, host = '127.0.0.1', port = 8080, sessionFile,
  secureCookie = false, registration = null, announcement = null, brand = DEFAULT_BRAND }) {
  const sessions = new Map();
  const failures = new Map();

  if (sessionFile && fs.existsSync(sessionFile)) {
    try {
      const saved = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
      const now = Date.now();
      for (const [token, entry] of Object.entries(saved.sessions ?? {})) {
        if (entry.expiresAt > now) sessions.set(token, entry);
      }
    } catch {
      // 会话文件损坏就从空开始，不影响登录
    }
  }

  function persistSessions() {
    if (!sessionFile) return;
    const now = Date.now();
    const data = { version: 1, sessions: {} };
    for (const [token, entry] of sessions) {
      if (entry.expiresAt > now) data.sessions[token] = entry;
    }
    fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
    const tmp = `${sessionFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, sessionFile);
  }

  function clientIp(req) {
    // Cloudflare 会覆盖这个头为真实来源 IP，客户端伪造不了；登录限流必须用它，
    // 否则攻击者每换一个 X-Forwarded-For 就能重置失败计数。
    const cf = req.headers['cf-connecting-ip'];
    if (typeof cf === 'string' && cf.trim()) return cf.trim();
    const forwarded = req.headers['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded) {
      const parts = forwarded.split(',').map(part => part.trim()).filter(Boolean);
      // XFF 最左一段可被客户端伪造，可信代理追加的真实地址在末尾。
      if (parts.length) return parts[parts.length - 1];
    }
    return req.socket.remoteAddress ?? 'unknown';
  }

  // 显式配置优先（设为 0 可强制关闭）；未配置时只在认出 Cloudflare 才启用。
  // 判断依据是 CF 专属的 cf-ray / cf-connecting-ip 请求头，本地直连不会带。
  function sseCycleFor(req) {
    if (SSE_CYCLE_ENV !== undefined && SSE_CYCLE_ENV !== '') {
      const ms = Number(SSE_CYCLE_ENV);
      return Number.isFinite(ms) && ms >= 0 ? ms : SSE_CYCLE_DEFAULT_MS;
    }
    if (req.headers['cf-ray'] || req.headers['cf-connecting-ip']) return SSE_CYCLE_DEFAULT_MS;
    return 0;
  }

  function blocked(ip) {
    const entry = failures.get(ip);
    if (!entry) return false;
    if (Date.now() > entry.resetAt) {
      failures.delete(ip);
      return false;
    }
    return entry.count >= LOGIN_MAX_FAILS;
  }

  function noteFailure(ip) {
    const entry = failures.get(ip);
    if (!entry || Date.now() > entry.resetAt) {
      failures.set(ip, { count: 1, resetAt: Date.now() + LOGIN_WINDOW_MS });
      return;
    }
    entry.count += 1;
  }

  function currentUser(req) {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (!token) return null;
    const entry = sessions.get(token);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      sessions.delete(token);
      return null;
    }
    // 账号被停用或删除后，已签发的会话必须立刻失效，不能等它自然过期。
    const record = users.get(entry.username);
    if (!record || !record.enabled || (record.expiresAt && Date.parse(record.expiresAt) <= Date.now())) {
      sessions.delete(token);
      return null;
    }
    return { username: entry.username, token };
  }

  function send(res, status, body, headers = {}) {
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
    res.end(body);
  }

  async function handleLogin(req, res) {
    const ip = clientIp(req);
    if (blocked(ip)) {
      res.writeHead(429, { 'Content-Type': 'text/html; charset=utf-8', 'Retry-After': '600' });
      res.end(loginPage({ error: '尝试次数过多，请 10 分钟后再试', ...pageOptions() }));
      return;
    }

    const raw = await readBody(req);
    const form = new URLSearchParams(raw);
    const username = String(form.get('username') ?? '').trim().toLowerCase();
    const password = String(form.get('password') ?? '');
    const next = String(form.get('next') ?? '/');
    const target = next.startsWith('/') && !next.startsWith('//') ? next : '/';

    const record = users.verify(username, password);
    if (!record) {
      noteFailure(ip);
      res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(loginPage({ error: '用户名或密码不正确', next: target, ...pageOptions() }));
      return;
    }
    if (record.expiresAt && Date.parse(record.expiresAt) <= Date.now()) {
      res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(loginPage({ error: '账号授权已到期，请联系管理员续期', next: target, ...pageOptions() }));
      return;
    }

    failures.delete(ip);

    // 配置要求安全 Cookie 时，请求必须确实走 HTTPS。
    // 否则浏览器会丢掉 Secure Cookie，表现为「登录后马上又跳回登录页」，
    // 这种问题极难自查，所以这里直接报出原因。
    const proto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim()
      || (req.socket.encrypted ? 'https' : 'http');
    if (secureCookie && proto !== 'https') {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(loginPage({
        error: '服务已要求 HTTPS，但当前请求不是 HTTPS。请经反向代理访问，或临时把 secureCookie 设为 false 自查。',
        next: target,
        ...pageOptions(),
      }));
      return;
    }

    const token = crypto.randomBytes(32).toString('base64url');
    const expiresAt = Date.now() + SESSION_TTL_MS;
    sessions.set(token, { username, expiresAt });
    persistSessions();
    users.touchLogin(username);

    // 实例懒启动：登录后才拉起，闲置用户不占内存。
    try {
      await instances.ensure(username);
    } catch (error) {
      res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(loginPage({ error: `控制台启动失败：${error.message}`, next: target, ...pageOptions() }));
      return;
    }

    res.writeHead(303, {
      Location: target,
      'Set-Cookie': cookieHeader(token, secureCookie, Math.floor(SESSION_TTL_MS / 1000)),
      'Cache-Control': 'no-store',
    });
    res.end();
  }

  function handleLogout(req, res) {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (token) {
      sessions.delete(token);
      persistSessions();
    }
    res.writeHead(303, {
      Location: '/__login',
      'Set-Cookie': cookieHeader('', secureCookie, 0),
      'Cache-Control': 'no-store',
    });
    res.end();
  }

  const pageOptions = () => ({ brand, registrationEnabled: Boolean(registration?.enabled?.()) });

  // 自助注册：邀请码决定授权天数与可用次数；成功后回登录页，不自动签发会话。
  async function handleRegister(req, res) {
    const ip = clientIp(req);
    const page = (status, error, values = {}) => {
      res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(loginPage({ error, mode: 'register', values, ...pageOptions() }));
    };
    if (!registration?.enabled?.()) return page(403, '当前未开放自助注册，请联系管理员获取邀请码');
    if (blocked(ip)) return page(429, '尝试次数过多，请 10 分钟后再试');

    const form = new URLSearchParams(await readBody(req));
    const values = {
      username: String(form.get('username') ?? '').trim().toLowerCase(),
      displayName: String(form.get('displayName') ?? '').trim(),
      inviteCode: String(form.get('inviteCode') ?? '').trim(),
    };
    const password = String(form.get('password') ?? '');
    if (password !== String(form.get('confirmPassword') ?? '')) {
      noteFailure(ip);
      return page(400, '两次输入的密码不一致', values);
    }
    try {
      registration.register({ username: values.username, displayName: values.displayName,
        code: values.inviteCode, password });
    } catch (error) {
      noteFailure(ip);
      return page(400, error.message, values);
    }
    failures.delete(ip);
    res.writeHead(303, { Location: '/__login?registered=1', 'Cache-Control': 'no-store' });
    res.end();
  }

  // 账号自助：查看 / 改显示名 / 改密码。改密码后其他设备的会话立即失效。
  async function handleAccount(req, res, user) {
    const ip = clientIp(req);
    const record = users.get(user.username);
    if (!record) {
      res.writeHead(303, { Location: '/__login', 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    if (req.method === 'GET') {
      const ok = new URL(req.url ?? '/__account', 'http://localhost').searchParams.get('ok');
      const note = ok === 'password'
        ? '密码已更新，其他设备上的登录已失效。'
        : ok === 'name' ? '显示名已更新。' : '';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(accountPage({ username: record.username, displayName: record.displayName, note }));
      return;
    }

    if (req.method !== 'POST') {
      send(res, 405, '不支持的请求方法');
      return;
    }

    const failPage = (status, error) => {
      res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(accountPage({
        username: record.username,
        displayName: users.get(record.username)?.displayName ?? record.displayName,
        error,
      }));
    };

    if (blocked(ip)) {
      failPage(429, '尝试次数过多，请 10 分钟后再试');
      return;
    }

    const form = new URLSearchParams(await readBody(req));
    const action = String(form.get('action') ?? '');

    if (action === 'name') {
      try {
        users.setDisplayName(record.username, String(form.get('displayName') ?? ''));
      } catch (error) {
        failPage(400, error.message);
        return;
      }
      res.writeHead(303, { Location: '/__account?ok=name', 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    if (action === 'password') {
      const current = String(form.get('currentPassword') ?? '');
      const next = String(form.get('newPassword') ?? '');
      const confirm = String(form.get('confirmPassword') ?? '');
      if (next !== confirm) {
        failPage(400, '两次输入的新密码不一致');
        return;
      }
      if (!users.verify(record.username, current)) {
        noteFailure(ip);
        failPage(400, '当前密码不正确');
        return;
      }
      try {
        users.setPassword(record.username, next);
      } catch (error) {
        failPage(400, error.message);
        return;
      }
      let dropped = false;
      for (const [token, entry] of sessions) {
        if (entry.username === record.username && token !== user.token) {
          sessions.delete(token);
          dropped = true;
        }
      }
      if (dropped) persistSessions();
      res.writeHead(303, { Location: '/__account?ok=password', 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    failPage(400, '未知操作');
  }

  function proxy(req, res, username) {
    let port;
    try {
      port = instances.portOf(username);
    } catch {
      port = null;
    }
    if (!port) {
      res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(loginPage({ error: '控制台实例未运行，请重新登录以启动', ...pageOptions() }));
      return;
    }

    const headers = { ...req.headers };
    for (const key of HOP_BY_HOP) delete headers[key];
    headers.host = `127.0.0.1:${port}`;
    headers['x-forwarded-for'] = clientIp(req);
    headers['x-forwarded-proto'] = secureCookie ? 'https' : 'http';

    // 注入账号工具条需要改写响应体，但不必因此丢掉压缩：上游按能力压缩，
    // 网关解压注入后再按客户端能力压回，避免整页明文穿过隧道。
    const clientGzip = /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''));
    const wantsHtml = String(req.headers.accept ?? '').toLowerCase().includes('text/html')
      && req.method !== 'HEAD';

    const proxyReq = http.request({ host: '127.0.0.1', port, method: req.method, path: req.url, headers }, proxyRes => {
      const outHeaders = { ...proxyRes.headers };
      for (const key of HOP_BY_HOP) delete outHeaders[key];

      // SSE 必须逐块下发，不能让任何中间层缓冲，否则事件会攒到最后才到。
      const isStream = String(proxyRes.headers['content-type'] ?? '').includes('text/event-stream');

      // 页面类响应注入账号工具条；其余（JS/CSS/图片/接口）原样透传。
      const contentType = String(proxyRes.headers['content-type'] ?? '').toLowerCase();
      const injectable = wantsHtml
        && proxyRes.statusCode === 200
        && contentType.includes('text/html');
      if (injectable) {
        const chunks = [];
        proxyRes.on('data', chunk => chunks.push(chunk));
        proxyRes.on('end', () => {
          let html;
          try {
            const record = users.get(username) ?? null;
            html = injectAccountBar(
              decodeBody(Buffer.concat(chunks), proxyRes.headers['content-encoding']),
              accountBarInfo(username, instances.state(username)),
              {
                username,
                displayName: record?.displayName ?? username,
                expiry: expiryText(record).label,
                announcement,
                brand,
              },
            );
          } catch (error) {
            if (!res.headersSent) {
              res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
              res.end(`页面处理失败：${error.message}`);
            } else res.destroy();
            return;
          }
          // ETag 必须对应「注入之后」的最终内容，否则浏览器会用上游的
          // 未注入版本标识缓存改写过的页面，账号条变化也不会失效。
          // 两种编码是不同表示，所以把编码也计入摘要并保留 Vary。
          const etag = '"' + crypto.createHash('sha1')
            .update(html).update(clientGzip ? '|gzip' : '|identity').digest('hex').slice(0, 16) + '"';
          outHeaders['content-type'] = 'text/html; charset=utf-8';
          outHeaders['cache-control'] = 'no-cache';
          outHeaders.etag = etag;
          outHeaders.vary = 'Accept-Encoding';
          delete outHeaders['content-encoding'];
          if (req.headers['if-none-match'] === etag) {
            res.writeHead(304, outHeaders);
            res.end();
            return;
          }
          let body = Buffer.from(html, 'utf8');
          if (clientGzip) {
            body = zlib.gzipSync(body, { level: 6 });
            outHeaders['content-encoding'] = 'gzip';
          }
          outHeaders['content-length'] = String(body.length);
          if (!res.headersSent) res.writeHead(proxyRes.statusCode ?? 200, outHeaders);
          res.end(body);
        });
        proxyRes.on('error', () => {
          if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('后端实例响应中断');
          } else {
            res.destroy();
          }
        });
        return;
      }

      if (isStream) {
        outHeaders['cache-control'] = 'no-cache, no-transform';
        outHeaders['x-accel-buffering'] = 'no';
        delete outHeaders['content-length'];
      }
      res.writeHead(proxyRes.statusCode ?? 502, outHeaders);
      if (isStream) {
        res.flushHeaders?.();

        // 部分 CDN（实测 Cloudflare 隧道）会把 text/event-stream 的响应体攒到
        // 连接关闭才一次性下发，实时事件在浏览器里表现为「页面永远不更新」。
        // 对策：主动在一轮周期后结束连接，浏览器 EventSource 会自动重连，
        // 缓冲的内容就在关闭的瞬间被送达。start 处下发的 retry 指令让重连
        // 间隔缩到 0.5 秒，整体延迟约等于一个周期。直连本机时不启用。
        const cycleMs = sseCycleFor(req);
        if (cycleMs > 0) {
          res.write('retry: 500\n\n');
        }
        proxyRes.pipe(res);

        // 上游只在有事件时才写，空闲期没有任何字节。
        // Cloudflare 隧道与部分反代会把 100 秒无数据的连接判为超时，
        // 所以网关每 20 秒补一个 SSE 注释行保活（客户端会忽略注释）。
        const beat = setInterval(() => {
          if (res.writableEnded || res.destroyed) return;
          res.write(`: keepalive ${' '.repeat(KEEPALIVE_PAD)}\n\n`);
        }, 20_000);

        // 周期结束时先断上游再收下游，确保缓冲内容完整落盘。
        const cycle = cycleMs > 0 ? setTimeout(() => {
          proxyRes.unpipe(res);
          proxyRes.destroy();
          if (!res.writableEnded) res.end();
        }, cycleMs) : null;

        const stop = () => {
          clearInterval(beat);
          if (cycle) clearTimeout(cycle);
        };
        res.on('close', stop);
        res.on('finish', stop);
        proxyRes.on('end', stop);
        proxyRes.on('error', stop);
        req.on('close', () => {
          stop();
          proxyRes.destroy();
        });
        return;
      }
      proxyRes.pipe(res);
    });

    proxyReq.on('error', error => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`后端实例无响应：${error.message}`);
    });

    req.pipe(proxyReq);
  }

  const server = http.createServer(async (req, res) => {
    const url = req.url ?? '/';
    const pathname = url.split('?')[0];

    try {
      if (pathname === '/__icon.png') {
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Cache-Control': 'public, max-age=31536000, immutable',
          'X-Content-Type-Options': 'nosniff',
          'Content-Length': String(TOUCH_ICON_PNG.length),
        });
        res.end(TOUCH_ICON_PNG);
        return;
      }

      if (pathname === '/__login') {
        if (req.method === 'GET') {
          const user = currentUser(req);
          if (user) {
            res.writeHead(303, { Location: '/', 'Cache-Control': 'no-store' });
            res.end();
            return;
          }
          const params = new URL(url, 'http://localhost').searchParams;
          const rawNext = params.get('next') || '/';
          const next = rawNext.startsWith('/') && !rawNext.startsWith('//') ? rawNext : '/';
          const notice = params.get('registered') === '1' ? '注册成功，请用新账号登录'
            : pageOptions().registrationEnabled ? '也可使用邀请码自助注册' : '请使用管理员分配给你的账号登录';
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(loginPage({ notice, next, mode: params.get('mode') === 'register' ? 'register' : 'login', ...pageOptions() }));
          return;
        }
        if (req.method === 'POST') {
          await handleLogin(req, res);
          return;
        }
        send(res, 405, '不支持的请求方法');
        return;
      }

      if (pathname === '/__register') {
        if (req.method === 'POST') {
          await handleRegister(req, res);
          return;
        }
        if (req.method === 'GET') {
          res.writeHead(303, { Location: '/__login?mode=register', 'Cache-Control': 'no-store' });
          res.end();
          return;
        }
        send(res, 405, '不支持的请求方法');
        return;
      }

      if (pathname === '/__logout') {
        handleLogout(req, res);
        return;
      }

      if (pathname === '/__whoami') {
        const user = currentUser(req);
        if (!user) {
          send(res, 401, '未登录');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ username: user.username, instance: instances.state(user.username) }));
        return;
      }

      if (pathname === '/__account') {
        const accountUser = currentUser(req);
        if (!accountUser) {
          res.writeHead(303, { Location: '/__login?next=%2F__account', 'Cache-Control': 'no-store' });
          res.end();
          return;
        }
        await handleAccount(req, res, accountUser);
        return;
      }

      const user = currentUser(req);
      if (!user) {
        // 未登录时统一跳登录页，并记住原本要访问的地址。
        const next = pathname + (url.includes('?') ? url.slice(url.indexOf('?')) : '');
        res.writeHead(303, {
          Location: `/__login?next=${encodeURIComponent(next)}`,
          'Cache-Control': 'no-store',
        });
        res.end();
        return;
      }

      // 实例没在跑就按需拉起：网关重启、实例崩溃后用户不必重新登录。
      if (!instances.portOf(user.username)) {
        try {
          await instances.ensure(user.username);
        } catch (error) {
          res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(loginPage({ error: `控制台启动失败：${error.message}`, ...pageOptions() }));
          return;
        }
      }

      proxy(req, res, user.username);
    } catch (error) {
      if (!res.headersSent) send(res, 500, `网关错误：${error.message}`);
      else res.destroy();
    }
  });

  // 定期清理过期会话，避免内存和文件长期堆积。
  const sweeper = setInterval(() => {
    const now = Date.now();
    let changed = false;
    for (const [token, entry] of sessions) {
      if (entry.expiresAt <= now) {
        sessions.delete(token);
        changed = true;
      }
    }
    for (const [ip, entry] of failures) if (entry.resetAt <= now) failures.delete(ip);
    if (changed) persistSessions();
  }, 3600_000);
  sweeper.unref();

  return {
    async listen(onReady) {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          resolve();
        });
      });
      onReady?.(`http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`);
      return server;
    },
    close() {
      clearInterval(sweeper);
      persistSessions();
      return new Promise(resolve => server.close(resolve));
    },
    server,
  };
}
