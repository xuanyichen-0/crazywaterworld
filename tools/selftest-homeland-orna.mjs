// 家园（Homeland）概况与楼层布置规划回归，含页面双标签与只读接口接线断言。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadProtocol } from '../src/proto.mjs';
import { applyFloorLayout, planFloorLayout, summarizeHomeland, targetFromFloor } from '../src/homeland-orna.mjs';

let passed = 0, total = 0;
const tests = [];
const test = (name, work) => tests.push({ name, work });
const root = path.resolve(import.meta.dirname, '..');

test('协议表具备家园概况与楼层摆放所需消息', () => {
  const protocol = loadProtocol();
  for (const name of ['HomelandRequest', 'HomelandResponse', 'HomelandOrna',
    'HomelandPutRequest', 'HomelandBatchRemoveRequest']) {
    assert.equal(typeof protocol[name]?.encode, 'function', name + ' 缺少 encode');
    assert.equal(typeof protocol[name]?.decode, 'function', name + ' 缺少 decode');
  }
  const body = protocol.HomelandResponse.decode(protocol.HomelandResponse.encode({
    level: 12, floor: 3, techLevel: 5, feat: 0,
    task: [], hero: [], orna: [{ ornaId: 101, floor: 1, pos: 2, index: 0 }],
  }).finish());
  assert.equal(body.level, 12);
  assert.equal(body.floor, 3);
  assert.equal(body.orna.length, 1);
});

test('概况汇总按楼层分组并保留等级/科技/件数', () => {
  const view = summarizeHomeland({
    level: 12, floor: 3, techLevel: 7, feat: { low: 6492, high: 0 },
    task: [{}, {}], hero: [{}],
    orna: [
      { ornaId: 101, floor: 2, pos: 5, index: 1 },
      { ornaId: 102, floor: 1, pos: 3, index: 0 },
      { ornaId: 103, floor: 2, pos: 1, index: 0 },
    ],
  });
  assert.equal(view.level, 12);
  assert.equal(view.openedFloors, 3);
  assert.equal(view.techLevel, 7);
  assert.equal(view.ornaCount, 3);
  assert.equal(view.taskCount, 2);
  assert.equal(view.heroCount, 1);
  assert.equal(view.floors.length, 2);
  assert.equal(view.floors[0].floor, 1);
  assert.equal(view.floors[1].count, 2);
  assert.deepEqual(view.floors[1].pieces.map(p => p.pos), [1, 5], '同层按位置排序');
});

test('一键布置规划：保留、同层调整、跨层调入、收回与缺件', () => {
  const orna = [
    { ornaId: 101, floor: 1, pos: 1, index: 0 },
    { ornaId: 102, floor: 1, pos: 4, index: 0 }, // 本层多余，应收回
    { ornaId: 103, floor: 2, pos: 7, index: 0 }, // 可跨层调入
  ];
  const plan = planFloorLayout(orna, { floor: 1,
    target: [{ ornaId: 101, pos: 1 }, { ornaId: 103, pos: 3 }, { ornaId: 999, pos: 9 }] });
  assert.equal(plan.actualCount, 2);
  assert.equal(plan.targetCount, 3);
  assert.deepEqual(plan.keep, [{ ornaId: 101, pos: 1 }]);
  assert.equal(plan.moveIn.length, 1);
  assert.equal(plan.moveIn[0].fromFloor, 2, '优先从其他楼层调入');
  assert.equal(plan.moveIn[0].pos, 3);
  assert.deepEqual(plan.remove.map(p => p.ornaId), [102], '本层其他摆件收回仓库');
  assert.deepEqual(plan.missing, [{ ornaId: 999, pos: 9 }], '缺件只登记，不购买');
  assert.equal(plan.needMove, 1);
  assert.equal(plan.needNew, 1);
});

test('同层同款位置不对时走原位调整，且不重复占用同一件家具', () => {
  const orna = [{ ornaId: 201, floor: 3, pos: 8, index: 0 }];
  const plan = planFloorLayout(orna, { floor: 3, target: [{ ornaId: 201, pos: 2 }] });
  assert.equal(plan.moveIn.length, 1);
  assert.equal(plan.moveIn[0].fromPos, 8);
  assert.equal(plan.moveIn[0].fromFloor, 3);
  assert.equal(plan.needNew, 0);
  const dup = planFloorLayout(orna, { floor: 3,
    target: [{ ornaId: 201, pos: 2 }, { ornaId: 201, pos: 2 }] });
  assert.equal(dup.targetCount, 1, '重复目标位置只计一次');
});

test('位置 0 是合法格位，不能被当成空值过滤', () => {
  const orna = [
    { ornaId: 30001, floor: 1, pos: 0, index: 2 },
    { ornaId: 40001, floor: 1, pos: 0, index: 1 },
    { ornaId: 50001, floor: 2, pos: 3, index: 4 },
  ];
  const plan = planFloorLayout(orna, { floor: 1,
    target: [{ ornaId: 30001, pos: 0 }, { ornaId: 50001, pos: 0 }] });
  assert.equal(plan.targetCount, 2);
  assert.deepEqual(plan.keep, [{ ornaId: 30001, pos: 0 }]);
  assert.equal(plan.moveIn.length, 1);
  assert.equal(plan.moveIn[0].pos, 0);
  assert.deepEqual(plan.remove.map(p => p.ornaId), [40001]);
  assert.deepEqual(targetFromFloor(orna, 1).map(p => p.pos), [0, 0]);
});

test('空数据与无效输入不抛错', () => {
  assert.equal(summarizeHomeland(null).ornaCount, 0);
  assert.equal(summarizeHomeland({ orna: null }).floors.length, 0);
  assert.equal(planFloorLayout(null, {}).targetCount, 0);
  assert.equal(planFloorLayout([], { floor: 1, target: [{ ornaId: 0, pos: 0 }] }).targetCount, 0);
});

test('服务端暴露家园概况与楼层布置接口，页面有双标签和一键布置控件', () => {
  const server = fs.readFileSync(path.join(root, 'src', 'server.mjs'), 'utf8');
  assert.match(server, /GET \/api\/homeland\/overview/);
  assert.match(server, /POST \/api\/homeland\/layout/);
  assert.match(server, /homelandOverview\(/);
  assert.match(server, /applyFloorLayout\(/);
  const page = fs.readFileSync(path.join(root, 'src', 'homeland-page.html'), 'utf8');
  for (const needle of ['id="tabHome"', 'id="tabWorkshop"', 'id="homeView"',
    'id="workshopLayout"', '/api/homeland/overview', '/api/homeland/layout',
    'id="layoutFloor"', 'id="layoutSource"', 'id="layoutPreview"', 'id="layoutApply"']) {
    assert.ok(page.includes(needle), '页面缺少 ' + needle);
  }
});

// 模拟客户端：记录所有请求，可选让某一步被服务端拒绝。
function fakeClient(orna, { failAt = null } = {}) {
  const calls = [];
  return {
    calls,
    async request(name, body, responseName) {
      calls.push({ kind: 'request', name, body, responseName });
      if (name === 'HomelandRequest') return { level: 1, floor: 3, techLevel: 0, orna };
      if (name === 'HomelandPutRequest') {
        if (failAt === 'put') throw new Error('server prompt: 家具冲突');
        return { orna: { ornaId: body.ornaId, floor: body.floor, pos: body.pos, index: 0 } };
      }
      throw new Error('unexpected request ' + name);
    },
    async sendWatch(name, body) {
      calls.push({ kind: 'sendWatch', name, body });
      if (failAt === 'remove') throw new Error('server prompt: 不可收回');
      return { sent: 1, name };
    },
  };
}

const ORNA = [
  { ornaId: 101, floor: 1, pos: 1, index: 11 },
  { ornaId: 102, floor: 1, pos: 4, index: 12 },
  { ornaId: 103, floor: 2, pos: 7, index: 13 },
];

test('复制楼层分布可生成目标方案，规划结果带来源实例编号', () => {
  assert.deepEqual(targetFromFloor(ORNA, 1), [{ ornaId: 101, pos: 1 }, { ornaId: 102, pos: 4 }]);
  assert.deepEqual(targetFromFloor(ORNA, 9), []);
  assert.deepEqual(targetFromFloor(null, 1), []);
  const plan = planFloorLayout(ORNA, { floor: 1, target: [{ ornaId: 103, pos: 3 }] });
  assert.equal(plan.moveIn[0].fromIndex, 13);
  assert.equal(plan.remove.length, 2);
});

test('预览模式只读，不发送任何写请求', async () => {
  const client = fakeClient(ORNA);
  const result = await applyFloorLayout(client, { floor: 1, target: [{ ornaId: 103, pos: 3 }] });
  assert.equal(result.mode, 'preview');
  assert.equal(result.applied, false);
  assert.equal(result.targetCount, 1);
  assert.equal(result.needMove, 1);
  assert.equal(result.remove.length, 2);
  assert.deepEqual(client.calls.map(c => c.name), ['HomelandRequest'], '不应发写请求');
});

test('应用模式按「先收回再摆放」执行，跨层调入带 fromFloor 且不猜 index', async () => {
  const client = fakeClient(ORNA);
  const result = await applyFloorLayout(client, { floor: 1,
    target: [{ ornaId: 101, pos: 1 }, { ornaId: 103, pos: 3 }], apply: true });
  assert.equal(result.mode, 'apply');
  assert.equal(result.applied, true);
  const writes = client.calls.filter(c => c.name !== 'HomelandRequest');
  assert.deepEqual(writes.map(c => c.name), ['HomelandRemoveRequest', 'HomelandPutRequest']);
  assert.deepEqual(writes[0].body, { floor: 1, index: 12 }, '按 index 精确收回多余摆件');
  assert.deepEqual(writes[1].body, { ornaId: 103, floor: 1, pos: 3, fromFloor: 2 });
  assert.equal(writes[1].responseName, 'HomelandPutResponse');
  assert.equal(result.done.length, 2);
  assert.equal(result.failed.length, 0);
  assert.equal(result.overview.ornaCount, 3, '结束后复核概况');
  assert.equal(client.calls.at(-1).name, 'HomelandRequest');
});

test('同层调整先收回再从仓库摆放（不带 fromFloor），服务拒绝时立即中止并回报已完成步骤', async () => {
  const client = fakeClient([{ ornaId: 201, floor: 3, pos: 8, index: 21 }]);
  const result = await applyFloorLayout(client, { floor: 3, target: [{ ornaId: 201, pos: 2 }], apply: true });
  assert.deepEqual(client.calls[1].body, { floor: 3, index: 21 }, '原位收回');
  assert.deepEqual(client.calls[2].body, { ornaId: 201, floor: 3, pos: 2 }, '从仓库摆回不带 fromFloor');
  assert.equal(result.done.length, 2);

  const failing = fakeClient(ORNA, { failAt: 'remove' });
  const broken = await applyFloorLayout(failing, { floor: 1, target: [{ ornaId: 103, pos: 3 }], apply: true });
  assert.equal(broken.failed.length, 1);
  assert.match(broken.failed[0].error, /不可收回/);
  assert.equal(broken.done.length, 0);
  assert.ok(!failing.calls.some(c => c.name === 'HomelandPutRequest'), '收回失败后不能继续摆放');
  assert.equal(broken.applied, false);

  const putFail = fakeClient(ORNA, { failAt: 'put' });
  const partial = await applyFloorLayout(putFail, { floor: 1,
    target: [{ ornaId: 101, pos: 1 }, { ornaId: 103, pos: 3 }], apply: true });
  assert.equal(partial.done.length, 1, '收回已完成');
  assert.equal(partial.failed.length, 1);
  assert.equal(partial.applied, true, '部分完成也要如实汇报');
});

test('目标为空时拒绝执行，不会把整层家具收回仓库', async () => {
  const client = fakeClient(ORNA);
  const preview = await applyFloorLayout(client, { floor: 1, target: [] });
  assert.equal(preview.targetCount, 0);
  assert.equal(preview.remove.length, 2);
  assert.match(preview.blocked, /拒绝执行/);
  const applied = await applyFloorLayout(client, { floor: 1, target: [], apply: true });
  assert.equal(applied.applied, false);
  assert.equal(applied.done.length, 0);
  assert.deepEqual(client.calls.map(c => c.name), ['HomelandRequest', 'HomelandRequest']);
});

test('单次操作上限之外的条目只跳过、不静默执行', async () => {
  const client = fakeClient(ORNA);
  const result = await applyFloorLayout(client, { floor: 1, target: [{ ornaId: 103, pos: 3 }],
    apply: true, limit: 1 });
  assert.equal(result.done.length, 1);
  assert.equal(result.skipped.length, 2);
  assert.match(result.skipped[0].reason, /上限/);
  assert.ok(!client.calls.some(c => c.name === 'HomelandPutRequest'));
});

for (const { name, work } of tests) {
  total++;
  await work();
  passed++;
  console.log('通过：' + name);
}
console.log(`家园概况与布置规划测试 ${passed}/${total} 通过`);
