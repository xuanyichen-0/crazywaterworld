// HTTP wiring for the lineup rotation task: page markup, status, validation and stop.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-rot-http-'));
process.env.CW_DATA_DIR = path.join(root, 'data');
fs.mkdirSync(process.env.CW_DATA_DIR);
fs.writeFileSync(path.join(process.env.CW_DATA_DIR, 'accounts.json'), JSON.stringify({ version: 1, activeId: 'a', accounts: [{ id: 'a', label: 'A', url: 'ws://127.0.0.1:1', login: {}, automation: {} }] }));
const { createConsole } = await import('../src/server.mjs');
const { PAGE } = await import('../src/page.mjs');
const app = createConsole({ port: 0 });
const checks = [];
const check = (name, ok, extra = '') => { checks.push([name, ok, extra]); };
try {
  const url = await app.listen();
  check('页面含轮换挑战卡片', PAGE.includes('id="rotation-steps"') && PAGE.includes('id="rotation-start"'));
  check('页面含模式/副本/轮次控件', PAGE.includes('id="rotation-mode"') && PAGE.includes('id="rotation-raid"') && PAGE.includes('id="rotation-rounds"'));
  check('分类页签副标题已移除', !PAGE.includes('config-tab-meta'));
  const html = await (await fetch(url)).text();
  check('服务端返回页面含轮换卡片', html.includes('id="rotation-steps"'));
  const view = await (await fetch(url + '/api/stages/rotation?account=a')).json();
  check('轮换状态接口可用', view.running === false && Array.isArray(view.steps)
    && view.mode === 'mainline' && view.rounds === 1, JSON.stringify(view).slice(0, 160));
  const bad = await fetch(url + '/api/stages/rotation/start?account=a', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirm: true, steps: [] }),
  });
  const badBody = await bad.text();
  check('非法计划被拒绝', bad.status === 400 && /一轮请选择/.test(badBody), bad.status + ' ' + badBody.slice(0, 200));
  const badRounds = await fetch(url + '/api/stages/rotation/start?account=a', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ confirm: true, rounds: 11, steps: [{ lineupId: 'x', count: 1 }] }),
  });
  check('超过 10 轮的计划被拒绝', badRounds.status === 400 && /挑战轮次/.test(await badRounds.text()));
  const badRaid = await fetch(url + '/api/stages/rotation/start?account=a', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ confirm: true, mode: 'trial', raidId: 999999, steps: [{ lineupId: 'x', count: 1 }] }),
  });
  check('无效试炼副本被拒绝', badRaid.status === 400 && /有效的试炼副本/.test(await badRaid.text()));
  const stop = await fetch(url + '/api/stages/rotation/stop?account=a', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirm: true }),
  });
  check('停止接口可用', stop.status === 200);
} finally { await app.close?.(); }
for (const [name, ok, extra] of checks) console.log((ok ? '  ok  ' : 'FAIL  ') + name + (ok ? '' : ' · ' + extra));
console.log(`\n轮换 HTTP 接线：${checks.filter(c => c[1]).length}/${checks.length} 通过`);
if (checks.some(c => !c[1])) process.exitCode = 1;
