/**
 * 聊天归档 —— 把游戏聊天按类型追加写入 JSONL 文件。
 *
 * 与 protocol.log 的区别:
 *   protocol.log 是诊断用的协议帧流水, 私聊正文被刻意剔除, 且 5MB 双文件轮转,
 *   实际只保留约一分钟。聊天归档则是长期存档: 按频道分文件、只追加、不轮转、不清理。
 *
 * 文件布局:
 *   <dir>/world.jsonl    世界频道
 *   <dir>/guild.jsonl    联盟频道
 *   <dir>/system.jsonl   系统公告
 *   <dir>/private.jsonl  私聊 (收发双向)
 *
 * 每行一条 JSON, 至少包含 ts / kind / account / time / text。
 */

import fs from 'node:fs';
import path from 'node:path';

export const CHAT_ARCHIVE_KINDS = ['world', 'guild', 'system', 'private'];

// 读归档：按「行号」向前翻页，比按时间戳翻页精确（同一秒的多条不会漏）。
// 返回给页面的字段与实时消息保持一致；id 用负数，避免和实时消息自增的正数 id 撞 React key。
export function readChatArchive(dir, kind, { limit = 200, before = null } = {}) {
  if (!CHAT_ARCHIVE_KINDS.includes(kind)) return { rows: [], nextBefore: null, total: 0 };
  const file = (dir || '') + '/' + kind + '.jsonl';
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return { rows: [], nextBefore: null, total: 0 };
  }
  const lines = raw.split('\n');
  const collected = [];
  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const text = lines[i].trim();
    if (!text) continue;
    collected.push({ lineNo, text });
  }
  const total = collected.length;
  const cutoff = before == null ? Number.POSITIVE_INFINITY : Number(before);
  const older = collected.filter((item) => item.lineNo < cutoff);
  const page = older.slice(Math.max(0, older.length - Math.max(1, limit)));
  const rows = [];
  for (const { lineNo, text } of page) {
    let record;
    try { record = JSON.parse(text); } catch { continue; }
    rows.push({
      id: -lineNo,
      time: Number(record.time) || 0,
      sender: String(record.sender ?? ''),
      senderId: String(record.senderId ?? ''),
      peerId: String(record.peerId ?? ''),
      text: String(record.text ?? ''),
      own: Boolean(record.own),
      system: Boolean(record.system),
      avatar: '',
      sticker: '',
    });
  }
  return { rows, nextBefore: page.length ? page[0].lineNo : null, total };
}

export function createChatArchive(dir) {
  const handles = new Map();
  let closed = false;
  let warned = false;

  /** 懒打开句柄; 打开失败只在首次报警, 之后静默, 避免刷屏拖慢聊天。 */
  function handle(kind) {
    const cached = handles.get(kind);
    if (cached !== undefined) return cached;
    let fd = null;
    try {
      fs.mkdirSync(dir, { recursive: true });
      fd = fs.openSync(path.join(dir, kind + '.jsonl'), 'a');
    } catch (error) {
      fd = null;
      if (!warned) {
        warned = true;
        process.stderr.write('[chat-archive] 无法打开归档文件: ' + error.message + '\n');
      }
    }
    handles.set(kind, fd);
    return fd;
  }

  return {
    dir,
    /**
     * 追加一条聊天记录。任何异常都被吞掉 —— 归档失败绝不允许影响聊天本身。
     * @param {'world'|'guild'|'system'|'private'} kind
     * @param {object} record 已解析好的聊天字段
     */
    append(kind, record) {
      if (closed || !record || !CHAT_ARCHIVE_KINDS.includes(kind)) return;
      const fd = handle(kind);
      if (fd === null) return;
      try {
        fs.writeSync(fd, JSON.stringify({ ts: new Date().toISOString(), kind, ...record }) + '\n');
      } catch { /* 磁盘满、句柄失效等都不得影响聊天 */ }
    },
    /** 已有记录可直接遍历读取, 不需要经过本模块。 */
    fileOf(kind) {
      return CHAT_ARCHIVE_KINDS.includes(kind) ? path.join(dir, kind + '.jsonl') : '';
    },
    close() {
      if (closed) return;
      closed = true;
      for (const fd of handles.values()) {
        if (fd === null) continue;
        try { fs.fsyncSync(fd); } catch { /* 忽略 */ }
        try { fs.closeSync(fd); } catch { /* 忽略 */ }
      }
      handles.clear();
    },
  };
}
