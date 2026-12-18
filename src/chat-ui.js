// 聊天面板：世界 / 联盟 / 系统 / 私聊。数据走 /api/chat 与 /api/chat/send，
// 与后端 chat.mjs 一一对应；收到 SSE 的 chat-changed 后由 page.mjs 转成 cw-chat-update。
const chatChannelNames = { world: '世界', guild: '联盟', system: '系统', private: '私聊' };
const chatState = { channel: 'world', peer: '', peerName: '', rows: [], threads: [], hint: '', error: '', loading: false, owner: null, emoji: null, emojiOpen: false, seq: 0 };
const chatRoot = $('chat-root');

chatRoot.innerHTML = [
  '<div class="chat-layout">',
  '  <div class="chat-side">',
  '    <div class="chat-channels" role="tablist" aria-label="聊天频道">',
  Object.entries(chatChannelNames).map(([key, name]) =>
    '<button type="button" role="tab" data-chat-channel="' + key + '" aria-selected="false">' + name + '</button>').join(''),
  '    </div>',
  '    <div class="chat-threads" hidden></div>',
  '  </div>',
  '  <div class="chat-main">',
  '    <div class="chat-head">',
  '      <strong class="chat-title">世界</strong>',
  '      <span class="chat-hint"></span>',
  '      <button type="button" class="chat-refresh">刷新</button>',
  '    </div>',
  '    <div class="chat-rows" role="log" aria-live="polite"></div>',
  '    <div class="chat-compose">',
  '      <textarea class="chat-input" maxlength="150" rows="2" placeholder="说点什么…（Enter 发送，Shift+Enter 换行）"></textarea>',
  '      <div class="chat-actions">',
  '        <button type="button" class="chat-emoji">表情</button>',
  '        <button type="button" class="chat-send" data-variant="primary">发送</button>',
  '      </div>',
  '    </div>',
  '    <div class="chat-emoji-panel" hidden></div>',
  '  </div>',
  '</div>'
].join('\n');

const chatRowsEl = chatRoot.querySelector('.chat-rows');
const chatThreadsEl = chatRoot.querySelector('.chat-threads');
const chatTitleEl = chatRoot.querySelector('.chat-title');
const chatHintEl = chatRoot.querySelector('.chat-hint');
const chatInputEl = chatRoot.querySelector('.chat-input');
const chatSendEl = chatRoot.querySelector('.chat-send');
const chatEmojiEl = chatRoot.querySelector('.chat-emoji');
const chatEmojiPanel = chatRoot.querySelector('.chat-emoji-panel');

function chatTime(seconds) {
  const value = Number(seconds) || 0;
  if (!value) return '';
  const date = new Date(value * 1000);
  const hh = String(date.getHours()).padStart(2, '0'), mm = String(date.getMinutes()).padStart(2, '0');
  const sameDay = new Date().toDateString() === date.toDateString();
  return sameDay ? hh + ':' + mm : (date.getMonth() + 1) + '/' + date.getDate() + ' ' + hh + ':' + mm;
}

function chatPaintChannels() {
  for (const button of chatRoot.querySelectorAll('[data-chat-channel]')) {
    const selected = button.dataset.chatChannel === chatState.channel;
    button.setAttribute('aria-selected', String(selected));
    button.tabIndex = selected ? 0 : -1;
  }
  chatTitleEl.textContent = chatState.channel === 'private' && chatState.peerName
    ? '与 ' + chatState.peerName : chatChannelNames[chatState.channel] || '聊天';
  chatHintEl.textContent = chatState.error || chatState.hint || (chatState.loading ? '读取中…' : '');
  chatHintEl.classList.toggle('is-error', Boolean(chatState.error));
  const canSend = chatState.channel !== 'system' && !(chatState.channel === 'private' && !chatState.peer);
  chatSendEl.disabled = !canSend || chatState.loading;
  chatEmojiEl.disabled = chatState.channel === 'system';
  chatInputEl.disabled = chatState.channel === 'system';
  chatInputEl.placeholder = chatState.channel === 'system' ? '系统频道只显示公告'
    : chatState.channel === 'private' && !chatState.peer ? '先从右侧选择一个私聊会话'
      : '说点什么…（Enter 发送，Shift+Enter 换行）';
}

function chatSticker(url, alt) {
  const img = document.createElement('img');
  img.className = 'chat-sticker';
  img.src = url;
  img.alt = alt || '表情';
  img.loading = 'lazy';
  return img;
}

function chatRowNode(row) {
  const item = document.createElement('div');
  item.className = 'chat-row' + (row.own ? ' is-own' : '') + (row.system ? ' is-system' : '');
  item.title = row.sender + (row.time ? ' · ' + chatTime(row.time) : '');
  if (row.avatar) {
    const avatar = document.createElement('img');
    avatar.className = 'chat-avatar';
    avatar.src = row.avatar;
    avatar.alt = '';
    avatar.loading = 'lazy';
    item.append(avatar);
  } else if (!row.system) {
    const avatar = document.createElement('span');
    avatar.className = 'chat-avatar is-empty';
    avatar.textContent = String(row.sender || '?').slice(0, 1);
    item.append(avatar);
  }
  const body = document.createElement('div');
  body.className = 'chat-body';
  if (!row.system) {
    const meta = document.createElement('div');
    meta.className = 'chat-meta';
    const who = document.createElement('span');
    who.className = 'chat-sender';
    who.textContent = row.own ? '我' : row.sender || '未知玩家';
    const at = document.createElement('span');
    at.className = 'chat-at';
    at.textContent = chatTime(row.time);
    meta.append(who, at);
    body.append(meta);
  }
  const text = document.createElement('div');
  text.className = 'chat-text';
  if (row.sticker) text.append(chatSticker(row.sticker, row.text));
  else text.textContent = row.text || '';
  body.append(text);
  item.append(body);
  return item;
}

function chatPaintRows() {
  const nearBottom = chatRowsEl.scrollHeight - chatRowsEl.scrollTop - chatRowsEl.clientHeight < 80;
  chatRowsEl.replaceChildren();
  if (chatState.channel === 'private' && !chatState.peer) {
    const pick = document.createElement('p');
    pick.className = 'chat-empty';
    pick.textContent = '从上方列表选择一个会话，或等待新消息';
    chatRowsEl.append(pick);
    return;
  }
  if (!chatState.rows.length) {
    const empty = document.createElement('p');
    empty.className = 'chat-empty';
    empty.textContent = chatState.loading ? '读取中…' : chatState.error || '暂无消息';
    chatRowsEl.append(empty);
    return;
  }
  const fragment = document.createDocumentFragment();
  for (const row of chatState.rows) fragment.append(chatRowNode(row));
  chatRowsEl.append(fragment);
  if (nearBottom) chatRowsEl.scrollTop = chatRowsEl.scrollHeight;
}

function chatPaintThreads() {
  const show = chatState.channel === 'private';
  chatThreadsEl.hidden = !show;
  if (!show) return;
  chatThreadsEl.replaceChildren();
  const list = document.createElement('div');
  list.className = 'chat-thread-list';
  if (chatState.peer) {
    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'chat-thread is-active';
    back.textContent = '← 返回会话列表';
    back.onclick = () => {
      chatState.peer = '';
      chatState.peerName = '';
      chatState.rows = chatState.threads;
      chatPaintChannels();
      chatPaintRows();
      chatPaintThreads();
    };
    list.append(back);
  }
  for (const row of chatState.threads) {
    if (!row.peerId) continue;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'chat-thread' + (row.peerId === chatState.peer ? ' is-active' : '');
    const name = document.createElement('span');
    name.className = 'chat-thread-name';
    name.textContent = row.sender || row.peerId;
    const preview = document.createElement('span');
    preview.className = 'chat-thread-preview';
    preview.textContent = row.text || '';
    button.append(name, preview);
    button.onclick = () => {
      chatState.peer = row.peerId;
      chatState.peerName = row.sender || row.peerId;
      void chatLoad();
    };
    list.append(button);
  }
  if (!list.childElementCount) {
    const empty = document.createElement('p');
    empty.className = 'chat-empty';
    empty.textContent = '还没有私聊会话';
    list.append(empty);
  }
  chatThreadsEl.append(list);
}

function chatReset(owner) {
  chatState.rows = [];
  chatState.threads = [];
  chatState.hint = '';
  chatState.error = '';
  chatState.owner = owner;
  chatState.peer = '';
  chatState.peerName = '';
  chatPaintChannels();
  chatPaintRows();
  chatPaintThreads();
}

async function chatLoad() {
  if (!current) {
    chatState.error = '请先选择账号';
    chatPaintChannels();
    return;
  }
  if (chatState.owner !== current) chatReset(current);
  const seq = ++chatState.seq;
  chatState.loading = true;
  chatState.error = '';
  chatPaintChannels();
  try {
    const query = new URLSearchParams({ channel: chatState.channel });
    if (chatState.channel === 'private' && chatState.peer) query.set('peer', chatState.peer);
    const data = await call('/api/chat?' + query.toString());
    if (seq !== chatState.seq) return;
    const rows = Array.isArray(data?.rows) ? data.rows : [];
    chatState.rows = rows;
    if (chatState.channel === 'private' && !chatState.peer) chatState.threads = rows;
    chatState.hint = data?.hint || '';
  } catch (error) {
    if (seq !== chatState.seq) return;
    chatState.rows = [];
    chatState.error = error?.message || '聊天读取失败';
  } finally {
    if (seq === chatState.seq) {
      chatState.loading = false;
      chatPaintChannels();
      chatPaintRows();
      chatPaintThreads();
    }
  }
}

async function chatSend() {
  if (chatState.channel === 'system' || chatSendEl.disabled) return;
  const text = chatInputEl.value.trim();
  if (!text) return;
  if (text.length > 150) { chatState.error = '消息不能超过 150 个字'; chatPaintChannels(); return; }
  chatSendEl.disabled = true;
  chatState.error = '';
  chatPaintChannels();
  try {
    const body = { confirm: true, channel: chatState.channel, text };
    if (chatState.channel === 'private') body.peer = chatState.peer;
    const reply = await call('/api/chat/send', { method: 'POST', body: JSON.stringify(body) });
    chatInputEl.value = '';
    if (reply?.status === 'unknown') chatState.hint = '已发出，服务器未回显，稍后刷新确认';
    await chatLoad();
  } catch (error) {
    chatState.error = error?.message || '发送失败';
    chatPaintChannels();
  } finally {
    chatSendEl.disabled = false;
    chatPaintChannels();
  }
}

function chatPaintEmojiPanel() {
  chatEmojiPanel.hidden = !chatState.emojiOpen;
  if (!chatState.emojiOpen) return;
  chatEmojiPanel.replaceChildren();
  const data = chatState.emoji;
  if (!data) {
    const loading = document.createElement('p');
    loading.className = 'chat-empty';
    loading.textContent = '读取表情中…';
    chatEmojiPanel.append(loading);
    return;
  }
  if (data.hint) {
    const hint = document.createElement('p');
    hint.className = 'chat-empty';
    hint.textContent = data.hint;
    chatEmojiPanel.append(hint);
  }
  const grid = document.createElement('div');
  grid.className = 'chat-emoji-grid';
  for (const item of data.items ?? []) {
    const button = document.createElement('button');
    button.type = 'button';
    button.title = item.name || '';
    if (item.sticker) button.append(chatSticker(item.sticker, item.name));
    else button.textContent = item.name || '表情';
    button.onclick = async () => {
      chatState.emojiOpen = false;
      chatPaintEmojiPanel();
      if (chatState.channel === 'system' || !current) return;
      try {
        const body = { confirm: true, channel: chatState.channel, emoji: item.id };
        if (chatState.channel === 'private') body.peer = chatState.peer;
        await call('/api/chat/send', { method: 'POST', body: JSON.stringify(body) });
        await chatLoad();
      } catch (error) {
        chatState.error = error?.message || '表情发送失败';
        chatPaintChannels();
      }
    };
    grid.append(button);
  }
  chatEmojiPanel.append(grid);
}

async function chatToggleEmoji() {
  chatState.emojiOpen = !chatState.emojiOpen;
  chatPaintEmojiPanel();
  if (!chatState.emojiOpen || chatState.emoji) return;
  try {
    chatState.emoji = await call('/api/chat/emojis');
  } catch (error) {
    chatState.emojiOpen = false;
    chatState.error = error?.message || '表情读取失败';
    chatPaintChannels();
  }
  chatPaintEmojiPanel();
}

for (const button of chatRoot.querySelectorAll('[data-chat-channel]')) {
  button.onclick = () => {
    chatState.channel = button.dataset.chatChannel;
    chatState.peer = '';
    chatState.peerName = '';
    chatState.emojiOpen = false;
    chatPaintEmojiPanel();
    void chatLoad();
  };
}
chatRoot.querySelector('.chat-refresh').onclick = () => void chatLoad();
chatSendEl.onclick = () => void chatSend();
chatEmojiEl.onclick = () => void chatToggleEmoji();
chatInputEl.onkeydown = event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    void chatSend();
  }
};

let chatRefreshTimer = 0;
window.addEventListener('cw-chat-update', event => {
  const channels = event?.detail?.channels;
  if (Array.isArray(channels) && channels.length && !channels.includes(chatState.channel)) return;
  clearTimeout(chatRefreshTimer);
  chatRefreshTimer = setTimeout(() => {
    if (!chatRoot.closest('section')?.classList.contains('hidden')) void chatLoad();
  }, 400);
});

chatPaintChannels();
chatPaintRows();
chatPaintThreads();
if (current) void chatLoad();
// 供标签页激活时调用，避免依赖脚本插入位置。
window.cwChatOpen = () => void chatLoad();
