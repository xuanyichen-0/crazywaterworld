import { cachePackageProtocol, readProtocolSource, protocolSourceInfo } from './protocol-source.mjs';
export { PROTO_BUNDLE } from './protocol-source.mjs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const TARGET = 'chunks:///_virtual/proto-bundle.js';

// 线上抓包发现服务器会推送 FarmHarvestResponse，但客户端 bundle 只导出了
// FarmHarvestRequest（连 Cocos 客户端自己都不解这条回包）。缺定义时代码会走
// 「没有配套 Response 就静默发送」的分支，而服务器仍然回包，于是 codec 抛
// Unknown message type，client.onMessage 把整条连接判为解码失败 —— 每次收获都断线。
// 字段由 23 份 protocol-errors 诊断快照反推（小麦/土豆各一组，结构一致，共 18 字节）：
//   0a 10                          reward[0]，16 字节
//     0a 0c  08 00 12 06 "小麦" 18 05   reward[0].reward = { id: 0, name: "小麦", num: 5 }
//     10 01                             reward[0].index  = 1
// num 与 FarmlandPlantCfg.produceNum 一致（小麦/土豆都是 5），可确认 third 字段就是数量。
const SUPPLEMENTAL_MESSAGES = {
  FarmHarvestAsset: {
    fields: {
      id: { type: 'int32', id: 1 },
      name: { type: 'string', id: 2 },
      num: { type: 'int32', id: 3 },
    },
  },
  FarmHarvestReward: {
    fields: {
      reward: { type: 'FarmHarvestAsset', id: 1 },
      index: { type: 'int32', id: 2 },
    },
  },
  FarmHarvestResponse: {
    fields: {
      reward: { rule: 'repeated', type: 'FarmHarvestReward', id: 1 },
    },
  },
  // 服务器在登录时单独推送海商王开放期次，官方 bundle 只有 SCAllActivity.trade
  // （DispPeriodTime），没有 SCTradeOpen 本身。缺定义时 codec 抛 Unknown message
  // type，client 整帧跳过，tradeWindow 始终为 null，活动一直判定「本期尚未开放」。
  // 字段由 119 份 protocol-errors 诊断快照反推，三种 payload 结构一致：
  //   0a 0f                     field 1 = 15 字节的 DispPeriodTime
  //     08 d1 0f               period     = 2001（另一区服为 4005）
  //     10 80 8e 90 d9 06     startTime  = 1797523200（2026-12-18 00:00 +08）
  //     18 80 9a a5 d9 06     endTime    = 1797868800（2026-12-22 00:00 +08）
  // 与 DispPeriodTime 的 period/startTime/endTime（int32，id 1/2/3）逐字段吻合。
  TradeOpenPeriod: {
    fields: {
      period: { type: 'int32', id: 1 },
      startTime: { type: 'int32', id: 2 },
      endTime: { type: 'int32', id: 3 },
    },
  },
  SCTradeOpen: {
    fields: {
      trade: { type: 'TradeOpenPeriod', id: 1 },
    },
  },
};

// 只在官方 bundle 缺少对应定义时补，未来客户端包自带就不覆盖。
function supplementProtocol(protocol) {
  const missing = Object.keys(SUPPLEMENTAL_MESSAGES).filter((name) => !protocol[name]);
  if (!missing.length) return patchChatReceive(protocol);
  const root = require('protobufjs').Root.fromJSON({ nested: SUPPLEMENTAL_MESSAGES });
  for (const name of missing) protocol[name] = root.lookupType(name);
  return patchChatReceive(protocol);
}

// 游戏 1.14.6 起 SCChatReceive 的 field 1 由 int32 改成嵌套消息 ChatChannel
// （内层 field 1 = 频道类型，field 2 = 频道 id）。旧的手写 codec 仍按 varint
// 读取，会把长度字节当值，随后整帧错位并抛 "index out of range"，一条聊天都收不到。
//
// 微信包较新时官方 codec 自己就带了 ChatChannel 定义，那种情况下优先用官方的——
// 手写补丁拿不到 channel.id 和新增字段。只有官方解不出来（老包仍是 varint）时
// 才退回兼容解码器。两条路的 channel 都归一成频道号数字，下游判定不受影响。
function patchChatReceive(protocol) {
  const type = protocol.SCChatReceive;
  const ChatMessage = protocol.ChatMessage;
  if (!type || type.__cwCompat || typeof type.decode !== 'function' || !ChatMessage) return protocol;
  const original = type.decode;

  // 用一段最小合法帧探测：field 1 = 长度 2 的嵌套 { type: 2 }。
  const probe = Buffer.from([0x0a, 0x02, 0x08, 0x02]);
  const channelOf = (message) => {
    const value = message?.channel;
    if (value && typeof value === 'object') return { type: value.type, id: value.id };
    return { type: value, id: undefined };
  };
  let officialWorks = false;
  try {
    const decoded = original.call(type, probe);
    officialWorks = channelOf(decoded).type === 2;
  } catch { officialWorks = false; }

  if (officialWorks) {
    type.decode = function decode(reader, length) {
      const message = original.call(type, reader, length);
      const channel = channelOf(message);
      // 下游（推送分发、清屏、发送回声比对）都按频道号数字比较。
      message.channelId = channel.id;
      message.channel = channel.type;
      if (message.channel === undefined || message.channel === null) message.channel = 1;
      return message;
    };
    type.__cwCompat = true;
    return protocol;
  }

  const readNestedHead = (reader, message) => {
    const length = reader.uint32();
    const stop = reader.pos + length;
    while (reader.pos < stop) {
      const tag = reader.uint32();
      const field = tag >>> 3;
      const wire = tag & 7;
      if (field === 1 && wire === 0) message.channel = reader.int32();
      else reader.skipType(wire);
    }
    reader.pos = stop;
  };

  type.decode = function decode(reader, length) {
    // 原手写 codec 在这里会先把 Buffer 包成 Reader，补丁必须保持一致，
    // 否则直接传 Buffer 时 pos/len 为 undefined，循环一次都不会执行。
    if (typeof reader.pos !== 'number' || typeof reader.len !== 'number') {
      reader = require('protobufjs/minimal').Reader.create(reader);
    }
    const end = length === undefined ? reader.len : reader.pos + length;
    const message = new type();
    while (reader.pos < end) {
      const tag = reader.uint32();
      const field = tag >>> 3;
      const wire = tag & 7;
      if (field === 1) {
        if (wire === 0) message.channel = reader.int32();
        else if (wire === 2) readNestedHead(reader, message);
        else reader.skipType(wire);
      } else if (field === 2 && wire === 2) {
        message.message = ChatMessage.decode(reader, reader.uint32());
      } else {
        reader.skipType(wire);
      }
      // 新版多出的未知字段可能让位置略过边界，截断而不是抛错，避免整条连接受影响。
      if (reader.pos > end) { reader.pos = end; break; }
    }
    // 原实现把 channel 视为必填；新版频道号在嵌套里，缺失时按世界频道兜底。
    if (message.channel === undefined || message.channel === null) message.channel = 1;
    return message;
  };
  type.__cwCompat = true;
  return protocol;
}

function instanceOf(n, t) {
  return t != null && typeof Symbol !== 'undefined' && t[Symbol.hasInstance]
    ? !!t[Symbol.hasInstance](n)
    : n instanceof t;
}

const SWC_HELPERS = {
  _instanceof: { _: instanceOf },
  _type_of: { _: (v) => typeof v },
};

const emptyHelpers = new Proxy({}, { get: () => () => undefined });

function makeSystem(collector) {
  return {
    register(name, deps, declare) {
      if (typeof name !== 'string') {
        collector.outer = { deps: name, declare: deps };
        return;
      }
      if (name === TARGET) collector.target = { deps, declare };
    },
  };
}

function moduleRequire(name) {
  const base = name.slice(name.lastIndexOf('/') + 1);
  if (SWC_HELPERS[base]) return SWC_HELPERS[base];
  return emptyHelpers;
}

export function loadProtocol(bundlePath) {
  return evaluateProtocol(readProtocolSource(bundlePath));
}

function evaluateProtocol(src) {
  const collector = { outer: null, target: null };

  const System = makeSystem(collector);
  const defined = new Map();
  const cache = new Map();

  function define(name, factory) {
    defined.set(name, factory);
  }

  function req(name) {
    if (cache.has(name)) return cache.get(name);
    const factory = defined.get(name);
    if (!factory) return moduleRequire(name);
    const mod = { exports: {} };
    cache.set(name, mod.exports);
    factory(req, mod, mod.exports);
    cache.set(name, mod.exports);
    return mod.exports;
  }

  const runtimeRequire = (name) => moduleRequire(name);

  new Function('define', 'require', 'System', 'console', src)(
    define,
    req,
    System,
    console,
  );

  const entry = [...defined.keys()].find((k) => /^src\/chunks\/bundle\..*\.js$/.test(k));
  if (entry) req(entry);

  // WeChat's game.js wraps the Cocos output in a define() entry. APP channel
  // builds ship the Cocos System.register tree directly, so there is no
  // bundle.* entry; executing the outer module registers the protocol module.
  if (collector.outer) {
    const outerApi = collector.outer.declare(() => {}, { id: '', meta: { url: '' } });
    outerApi.execute();
  }

  if (!collector.target) throw new Error(`module not captured: ${TARGET}`);
  if (collector.target.deps.length !== 2) {
    throw new Error(`unexpected deps: ${JSON.stringify(collector.target.deps)}`);
  }

  let exports = {};
  const _export = (k, v) => {
    if (typeof k === 'object') Object.assign(exports, k);
    else exports[k] = v;
  };
  const api = collector.target.declare(_export, { id: TARGET, meta: { url: TARGET } });
  const minimal = require('protobufjs/minimal');
  api.setters[1]({ default: minimal });
  api.execute();

  const protocol = exports.protocol;
  if (!protocol) throw new Error('protocol table not exported');
  return supplementProtocol(protocol);
}

const sourceByProtocol = new WeakMap();
let latestProtocol = null;
const REQUIRED_MESSAGES = ['LoginRequest', 'LoginResponse', 'PingRequest', 'PingResponse', 'Ack', 'Nack'];

// The cache is only adopted after the selected file has loaded and its basic
// codecs have passed validation. Never silently reuse an older protocol when
// a newly discovered package is corrupt or incompatible.
export function getProtocol(bundlePath) {
  let source;
  try {
    source = protocolSourceInfo(bundlePath);
    if (latestProtocol?.source.signature === source.signature && latestProtocol.source.kind === source.kind
      && latestProtocol.oneOff === Boolean(bundlePath)) return latestProtocol.protocol;
    const code = readProtocolSource(source.file);
    const protocol = evaluateProtocol(code);
    for (const name of REQUIRED_MESSAGES) {
      const message = protocol[name];
      if (typeof message?.encode !== 'function' || typeof message?.decode !== 'function')
        throw new Error('缺少基础消息编解码：' + name);
      // Generated protobuf messages may encode required fields unconditionally.
      // Their defaults live on the constructor's prototype, not on a plain {}.
      const body = typeof message === 'function' ? new message() : message.create?.() ?? {};
      const bytes = message.encode(body).finish();
      message.decode(bytes);
    }
    if (protocolSourceInfo(bundlePath).signature !== source.signature)
      throw new Error('协议文件在加载期间发生变化，请重试连接');
    if (!bundlePath && /\.wxapkg$/i.test(source.file)) {
      try { cachePackageProtocol(code); }
      catch (error) { process.emitWarning('协议已加载，无法保存本地更新副本：' + error.message); }
    }
    sourceByProtocol.set(protocol, source);
    latestProtocol = { protocol, source, oneOff: Boolean(bundlePath) };
    return protocol;
  } catch (cause) {
    const error = new Error('无法加载当前协议，已阻止建立新连接：' + cause.message, { cause });
    error.name = 'ProtocolUpdateError';
    error.code = 'PROTOCOL_UPDATE_FAILED';
    error.source = source ?? null;
    throw error;
  }
}

export function getProtocolSource(protocol) {
  return sourceByProtocol.get(protocol) ?? null;
}

export function describe(protocol) {
  const keys = Object.keys(protocol);
  let messages = 0;
  let enums = 0;
  const services = [];
  for (const k of keys) {
    const v = protocol[k];
    if (typeof v === 'function' && typeof v.encode === 'function') messages++;
    else if (typeof v === 'function' && /Service/.test(k)) services.push(k);
    else if (v && typeof v === 'object' && !v.encode) enums++;
  }
  return { total: keys.length, messages, enums, services };
}
