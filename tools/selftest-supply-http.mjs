// HTTP wiring for the supply planner: standalone page route, misc entry and read-only API.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-supply-http-'));
process.env.CW_DATA_DIR = path.join(root, 'data');
fs.mkdirSync(process.env.CW_DATA_DIR);
fs.writeFileSync(path.join(process.env.CW_DATA_DIR, 'accounts.json'), JSON.stringify({ version: 1, activeId: 'a', accounts: [{ id: 'a', label: 'A', url: 'ws://127.0.0.1:1', login: {}, automation: {} }] }));
const { createConsole } = await import('../src/server.mjs');
const { PAGE } = await import('../src/page.mjs');
const { supplyPage } = await import('../src/supply-page.mjs');
const app = createConsole({ port: 0 });
const checks = [];
const check = (name, ok, extra = '') => { checks.push([name, ok, extra]); };
try {
  const url = await app.listen();
  check('主控制台杂项含补给计算入口', PAGE.includes("location.href='/supply'") && PAGE.includes('>补给计算<'));
  const sp = supplyPage();
  check('补给页含三个功能标签', sp.includes('data-pane="puzzle"') && sp.includes('data-pane="compose"') && sp.includes('data-pane="produce"'));
  check('补给页含穿戴方案表', sp.includes('id="wearTable"') && sp.includes('id="wornTable"'));
  check('补给页内联计算函数', sp.includes('function supplyComposePlan') && sp.includes('function supplyProductionPlan'));
  check('补给页占位符已替换', !sp.includes('__TOOLS_CALC__'));
  check('补给页文案改为补给库存', sp.includes('补给库存') && sp.includes('垃圾回收站合成'));
  const serverSrc = fs.readFileSync(new URL('../src/server.mjs', import.meta.url), 'utf8');
  check('服务端主动读取 SuppliesRequest 库存', /request\('SuppliesRequest'[\s\S]{0,120}SuppliesResponse/.test(serverSrc));
  check('服务端仍读取英雄穿戴补给', serverSrc.includes("request('AllHeroRequest'"));
  const html = await (await fetch(url + '/supply')).text();
  check('GET /supply 返回页面', html.includes('补给计算') && html.includes('id="wearTable"'));
  const versioned = html.includes('name="cw-console-version"');
  check('GET /supply 注入版本标识', versioned);
  // 只读 API 在无游戏连接时应返回错误而非崩溃。
  let apiStatus = 0, apiBody = '';
  try { const r = await fetch(url + '/api/supply?account=a'); apiStatus = r.status; apiBody = await r.text(); }
  catch (e) { apiBody = e.message; }
  check('GET /api/supply 存在且可响应', apiStatus === 200 || apiStatus >= 400, apiStatus + ' ' + apiBody.slice(0, 120));
} finally { await app.close?.(); }
for (const [name, ok, extra] of checks) console.log((ok ? '  ok  ' : 'FAIL  ') + name + (ok ? '' : ' · ' + extra));
console.log(`\n补给 HTTP 接线：${checks.filter(c => c[1]).length}/${checks.length} 通过`);
if (checks.some(c => !c[1])) process.exitCode = 1;
