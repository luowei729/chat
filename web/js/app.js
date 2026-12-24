/**
 * ============================================================
 * 纯 Web 临时聊天室 —— 前端主逻辑
 * ------------------------------------------------------------
 * 路由：
 *   /            → 输入房间号
 *   /<房间号>    → 直接进入该房间（例如 /1）
 *   进房后地址栏保持 /<房间号>，可直接复制分享。
 *
 * 功能：
 *   · 随机设备 id（localStorage 持久化），随机昵称可修改
 *   · 文字 / 图片 / 视频 / 文件消息
 *   · 每条消息可「复制」「删除」（自己的删除=所有人撤回，别人的=仅本地隐藏）
 *   · 房间级多人语音（服务端 WS 中转 ADPCM 音频）
 *   · 断线自动重连、未读提示、消息 7 天自动清理提示
 * ============================================================
 */

import { fetchConfig, mediaUrl, uploadFile } from './api.js';
import { ensureCaptcha } from './captcha.js';
import { VoiceClient } from './voice.js';
import {
  $,
  avatarColor,
  copyText,
  el,
  firstChar,
  formatSeparator,
  formatSize,
  formatDuration,
  getDeviceId,
  getHiddenSet,
  getNickname,
  isDesktopLike,
  newClientId,
  randomNickname,
  saveHiddenSet,
  setNickname,
} from './util.js';

/* ------------------------------------------------------------------ */
/* 常量与小工具                                                        */
/* ------------------------------------------------------------------ */

const ROOM_RE = /^[A-Za-z0-9_-]{1,32}$/;
const SEP_INTERVAL_MS = 5 * 60 * 1000;

const ALLOWED_IMAGE = new Set([
  'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/bmp', 'image/avif',
]);
const ALLOWED_VIDEO = new Set([
  'video/mp4', 'video/webm', 'video/quicktime', 'video/ogg',
]);

function kindForFile(file) {
  const mime = (file.type || '').toLowerCase();
  if (ALLOWED_IMAGE.has(mime)) return 'image';
  if (ALLOWED_VIDEO.has(mime)) return 'video';
  return 'file';
}

/** 语音气泡里的声波图标（固定 SVG，不含任何用户输入） */
const VOICE_WAVE_SVG =
  '<svg class="voice-wave" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">' +
  '<path d="M4 12h1.5M8 8.5v7M12 5v14M16 8.5v7M20 10.5v3" stroke="currentColor" ' +
  'stroke-width="2" stroke-linecap="round" fill="none"/></svg>';

/** 按住说话录音参数（对齐微信习惯） */
const MAX_VOICE_MS = 60000; // 最长 60 秒自动发送
const MIN_VOICE_MS = 800; // 太短不发送
const CANCEL_SLIDE_PX = 70; // 上滑超过这个距离松手即取消

/* ------------------------------------------------------------------ */
/* 全局状态                                                            */
/* ------------------------------------------------------------------ */

const state = {
  deviceId: getDeviceId(),
  name: getNickname(),
  roomId: null,
  connId: 0,
  online: 0,

  ws: null,
  wsOpen: false,
  reconnectTimer: null,
  reconnectAttempt: 0,
  pingTimer: null,
  leaving: false,

  messages: [],
  hidden: new Set(),
  pending: new Map(), // clientId → pending 记录
  lastRenderedTs: 0,
  stickToBottom: true,

  config: { ttlDays: 7, maxUploadMb: 100, maxVoice: 8, maxTextLength: 4000 },

  voice: {
    intent: false, // 用户希望处于语音中（断线重连后自动重新加入）
    joined: false,
    muted: false,
    joinedAt: 0,
    participants: [],
    levels: new Map(),
    timer: null,
  },

  actionMessage: null,
  /** 菜单锚定的那条消息所在的行元素（用于定位） */
  actionRow: null,
  confirmAction: null,
  toastTimer: null,
  unread: 0,
  /* 输入区模式：false=键盘输字，true=微信式「按住说话」 */
  voiceMode: false,
};

/** 菜单打开时间：手机长按后松手浏览器会补发一次 click，用它忽略掉，避免菜单刚弹出就被关掉 */
let menuOpenedAt = 0;
/** 程序滚动保护窗口：到此前的时间内的滚动事件不关闭菜单 */
let suppressMenuCloseUntil = 0;

/* ------------------------------------------------------------------ */
/* DOM 引用                                                            */
/* ------------------------------------------------------------------ */

const entryView = $('entry-view');
const roomView = $('room-view');
const entryRoom = $('entry-room');
const entryName = $('entry-name');
const entryGo = $('entry-go');
const entryDevice = $('entry-device');

const roomTitle = $('room-title');
const roomSub = $('room-sub');
const messagesEl = $('messages');
const inputEl = $('input');
const btnSend = $('btn-send');
const btnPlus = $('btn-plus');
const btnMode = $('btn-mode');
const iconMic = $('icon-mic');
const iconKbd = $('icon-kbd');
const btnHoldTalk = $('btn-hold-talk');
const btnInputMic = $('btn-input-mic');
const composerEl = document.querySelector('.composer');
const attachPanel = $('attach-panel');
const btnNewMsg = $('btn-new-msg');
const connBanner = $('conn-banner');

const recordOverlay = $('record-overlay');
const recordPanel = $('record-panel');
const recordTime = $('record-time');
const recordHint = $('record-hint');

const voiceBanner = $('voice-banner');
const voiceBannerText = $('voice-banner-text');
const voicePanel = $('voice-panel');
const voiceTimerEl = $('voice-timer');
const voiceParticipantsEl = $('voice-participants');
const btnMute = $('btn-mute');
const btnVoiceJoin = $('btn-voice-join');
const btnVoice = $('btn-voice');

const msgMenu = $('msg-menu');
const menuCopy = $('menu-copy');
const menuDelete = $('menu-delete');
const confirmModal = $('confirm-modal');
const confirmText = $('confirm-text');
const confirmOk = $('confirm-ok');
const confirmCancel = $('confirm-cancel');
const lightbox = $('lightbox');
const lightboxBody = $('lightbox-body');
const lightboxDownload = $('lightbox-download');
const toastEl = $('toast');

/** 消息区里两层容器：服务端消息列表 + 乐观发送中的消息 */
const listEl = el('div', 'msg-list');
const pendingEl = el('div', 'pending-list');

/* ------------------------------------------------------------------ */
/* Toast                                                               */
/* ------------------------------------------------------------------ */

function toast(text, duration = 2200) {
  if (!text) return;
  toastEl.textContent = text;
  toastEl.hidden = false;
  toastEl.classList.add('show');
  if (state.toastTimer) clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    toastEl.classList.remove('show');
    state.toastTimer = setTimeout(() => {
      toastEl.hidden = true;
    }, 200);
  }, duration);
}

/* ------------------------------------------------------------------ */
/* 语音客户端                                                          */
/* ------------------------------------------------------------------ */

const voice = new VoiceClient({
  sendBinary: (bytes) => {
    const ws = state.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    if (ws.bufferedAmount > 512 * 1024) return false;
    try {
      ws.send(bytes);
      return true;
    } catch {
      return false;
    }
  },
  onError: (msg) => {
    toast(msg, 3200);
    // 打开麦克风失败：退回未加入状态，并通知服务端离开
    if (state.voice.intent) {
      state.voice.intent = false;
      wsSend({ t: 'voice:leave' });
      voice.stop();
      updateVoiceUI(state.voice.participants);
    }
  },
  onLevels: (levels, selfConnId) => {
    state.voice.levels = levels;
    applySpeakingHighlight(levels, selfConnId);
  },
  onToggleMuteRequest: () => toggleMute(),
  onHangupRequest: () => leaveVoice(true),
});

/* ------------------------------------------------------------------ */
/* 路由                                                                */
/* ------------------------------------------------------------------ */

function roomFromPath() {
  let seg = location.pathname.replace(/^\/+|\/+$/g, '');
  if (!seg || seg === 'index.html') return '';
  try {
    seg = decodeURIComponent(seg);
  } catch {
    return null;
  }
  return ROOM_RE.test(seg) ? seg : null;
}

function showEntry({ push = false } = {}) {
  leaveRoom();
  if (push && location.pathname !== '/') {
    history.pushState({}, '', '/');
  }
  roomView.hidden = true;
  entryView.hidden = false;
  entryRoom.value = '';
  entryName.value = getNickname();
  entryDevice.textContent = `本机随机 ID：${state.deviceId}`;
  document.title = '临时聊天室';
  setTimeout(() => entryRoom.focus(), 50);
}

function enterRoom(roomId, { push = true } = {}) {
  if (!ROOM_RE.test(roomId)) {
    toast('房间号只支持 1-32 位字母、数字、下划线、连字符');
    return;
  }
  if (state.roomId === roomId) return;

  leaveRoom();
  state.roomId = roomId;
  state.hidden = getHiddenSet(roomId);
  state.messages = [];
  state.lastRenderedTs = 0;
  state.online = 0;
  state.stickToBottom = true;
  state.unread = 0;
  state.voice.intent = false;
  state.voice.joined = false;
  state.voice.participants = [];
  state.voice.muted = false;

  if (push && location.pathname !== `/${roomId}`) {
    history.pushState({}, '', `/${encodeURIComponent(roomId)}`);
  }
  document.title = `房间 ${roomId}`;
  entryView.hidden = true;
  roomView.hidden = false;
  roomTitle.textContent = `房间 ${roomId}`;
  roomSub.textContent = '连接中…';
  updateVoiceUI([]);
  renderAll();

  connectWS();
}

function leaveRoom() {
  state.leaving = true;
  state.roomId = null;
  state.voice.intent = false;
  state.voice.joined = false;
  stopVoiceTimer();
  // 退出房间时：停止正在录的语音与正在播的语音
  cancelActiveRecording();
  stopVoicePlayback();
  try {
    voice.stop();
  } catch {
    /* 忽略 */
  }
  closeSocket();
  clearPendingAll(false);
  state.voice.participants = [];
  state.voice.levels.clear();
}

/* ------------------------------------------------------------------ */
/* WebSocket                                                           */
/* ------------------------------------------------------------------ */

function closeSocket() {
  if (state.reconnectTimer) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }
  if (state.pingTimer) {
    clearInterval(state.pingTimer);
    state.pingTimer = null;
  }
  const ws = state.ws;
  state.ws = null;
  state.wsOpen = false;
  if (ws) {
    try {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onclose = null;
      ws.onerror = null;
      ws.close();
    } catch {
      /* 忽略 */
    }
  }
  voice.setNetworkReady(false);
}

function wsSend(obj) {
  const ws = state.ws;
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify(obj));
    return true;
  } catch {
    return false;
  }
}

function connectWS() {
  if (!state.roomId) return;
  state.leaving = false;
  closeSocketKeepRoom();

  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const url = `${proto}://${location.host}/ws?room=${encodeURIComponent(state.roomId)}&device=${encodeURIComponent(state.deviceId)}&name=${encodeURIComponent(state.name)}`;
  let ws;
  try {
    ws = new WebSocket(url);
  } catch {
    scheduleReconnect();
    return;
  }
  ws.binaryType = 'arraybuffer';
  state.ws = ws;

  ws.onopen = () => {
    if (state.ws !== ws) return;
    state.wsOpen = true;
    state.reconnectAttempt = 0;
    connBanner.hidden = true;
    updateRoomSub();
    state.pingTimer = setInterval(() => {
      if (state.ws === ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ t: 'ping' }));
      }
    }, 20000);
  };

  ws.onmessage = (ev) => {
    if (state.ws !== ws) return;
    if (typeof ev.data === 'string') {
      let data;
      try {
        data = JSON.parse(ev.data);
      } catch {
        return;
      }
      handleServerMessage(data);
    } else if (ev.data instanceof ArrayBuffer) {
      voice.handleBinary(ev.data);
    }
  };

  ws.onclose = () => {
    if (state.ws !== ws) return;
    state.wsOpen = false;
    if (state.pingTimer) {
      clearInterval(state.pingTimer);
      state.pingTimer = null;
    }
    voice.setNetworkReady(false);
    if (!state.leaving && state.roomId) {
      connBanner.hidden = false;
      connBanner.textContent = '连接已断开，正在重连…';
      updateRoomSub();
      scheduleReconnect();
    }
  };
  ws.onerror = () => {
    /* onclose 会接着触发 */
  };
}

/** 重连前清理旧 socket 但不清 state.roomId */
function closeSocketKeepRoom() {
  if (state.reconnectTimer) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }
  if (state.pingTimer) {
    clearInterval(state.pingTimer);
    state.pingTimer = null;
  }
  const ws = state.ws;
  state.ws = null;
  state.wsOpen = false;
  if (ws) {
    try {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onclose = null;
      ws.onerror = null;
      ws.close();
    } catch {
      /* 忽略 */
    }
  }
}

function scheduleReconnect() {
  if (state.leaving || !state.roomId) return;
  if (state.reconnectTimer) return;
  state.reconnectAttempt++;
  const delay = Math.min(8000, 700 * Math.pow(1.8, state.reconnectAttempt - 1)) + Math.random() * 400;
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    if (state.roomId) connectWS();
  }, delay);
}

function updateRoomSub() {
  if (!state.roomId) return;
  if (!state.wsOpen) {
    roomSub.textContent = '连接中…';
    return;
  }
  roomSub.textContent = `${state.online} 人在线 · 消息保留 ${state.config.ttlDays} 天`;
}

/* ------------------------------------------------------------------ */
/* 服务端事件                                                          */
/* ------------------------------------------------------------------ */

function handleServerMessage(data) {
  switch (data.t) {
    case 'init': {
      state.connId = data.you.connId;
      state.online = data.presence || 0;
      if (data.limits) state.config = { ...state.config, ...data.limits };
      state.messages = Array.isArray(data.messages) ? data.messages : [];
      // 断线重连后，未确认的乐观消息无法确定是否已落库，统一清掉并提示
      if (state.pending.size > 0) {
        clearPendingAll(true);
        toast('连接中断，未发送完成的消息已取消');
      }
      renderAll();
      updateRoomSub();

      if (state.voice.intent) {
        // 断线重连：服务器上旧连接已销毁，需要重新加入语音并重置编解码状态
        voice.resetForReconnect(state.connId);
        wsSend({ t: 'voice:join' });
      }
      updateVoiceUI(data.voice?.participants || []);
      break;
    }
    case 'presence':
      state.online = data.count || 0;
      updateRoomSub();
      break;
    case 'msg': {
      const msg = data.message;
      if (!msg || !msg.id) break;
      if (data.clientId && state.pending.has(data.clientId)) {
        removePending(data.clientId);
      }
      appendServerMessage(msg);
      break;
    }
    case 'del': {
      hideMessageLocally(data.id, false);
      break;
    }
    case 'voice:played': {
      // 有人听了语音：更新本地已听列表并刷新提示
      const target = state.messages.find((m) => m.id === data.id);
      if (target) {
        target.playedBy = Array.isArray(data.playedBy) ? data.playedBy : target.playedBy || [];
        refreshVoiceStatus(target);
      }
      break;
    }
    case 'voice:state': {
      const list = Array.isArray(data.participants) ? data.participants : [];
      updateVoiceUI(list);
      break;
    }
    case 'error': {
      if (data.clientId && state.pending.has(data.clientId)) {
        const p = state.pending.get(data.clientId);
        if (p && p.kind === 'text' && p.text && !inputEl.value.trim()) {
          inputEl.value = p.text;
          autoResizeInput();
          updateSendBtn();
        }
        removePending(data.clientId);
      }
      if (data.code === 'voice_full' || data.code === 'forbidden' || data.code === 'bad_message') {
        if (data.code === 'voice_full') {
          state.voice.intent = false;
          voice.stop();
          updateVoiceUI(state.voice.participants.filter((p) => p.connId !== state.connId));
        }
      }
      if (data.message) toast(data.message);
      break;
    }
    default:
      break;
  }
}

/* ------------------------------------------------------------------ */
/* 消息渲染                                                            */
/* ------------------------------------------------------------------ */

function renderAll() {
  listEl.textContent = '';
  pendingEl.textContent = '';
  state.lastRenderedTs = 0;

  const notice = el('div', 'notice');
  notice.textContent = `聊天记录将在 ${state.config.ttlDays} 天后自动删除；请勿发送重要隐私文件`;
  listEl.appendChild(notice);

  for (const msg of state.messages) {
    if (state.hidden.has(msg.id)) continue;
    appendRenderedMessage(msg, false);
  }
  // 恢复未确认的 pending（正常情况下重连会清空）
  for (const p of state.pending.values()) {
    if (p.node && p.node.parentNode !== pendingEl) pendingEl.appendChild(p.node);
  }
  scrollToBottom(true);
}

function needsSeparator(ts) {
  return !state.lastRenderedTs || ts - state.lastRenderedTs > SEP_INTERVAL_MS;
}

function addSeparator(ts) {
  const sep = el('div', 'time-sep', formatSeparator(ts));
  listEl.appendChild(sep);
}

function appendRenderedMessage(msg, doScroll = true) {
  if (needsSeparator(msg.ts)) addSeparator(msg.ts);
  state.lastRenderedTs = msg.ts;
  const row = buildMessageRow(msg);
  listEl.appendChild(row);
  if (doScroll) afterAppend(msg.senderId === state.deviceId);
}

function appendServerMessage(msg) {
  if (state.messages.some((m) => m.id === msg.id)) return;
  state.messages.push(msg);
  if (state.hidden.has(msg.id)) return;
  appendRenderedMessage(msg);
  if (msg.senderId !== state.deviceId && document.hidden) {
    state.unread++;
    document.title = `(${state.unread}) 房间 ${state.roomId}`;
  }
}

function buildMessageRow(msg) {
  const isSelf = msg.senderId === state.deviceId;
  const row = el('div', `msg${isSelf ? ' self' : ''}`);
  row.dataset.id = msg.id;
  row.dataset.connId = '';
  row.dataset.senderId = msg.senderId;

  const avatar = el('div', 'avatar', firstChar(msg.senderName));
  avatar.style.background = avatarColor(msg.senderId);
  avatar.title = msg.senderName;

  const wrap = el('div', 'msg-wrap');
  // 自己的消息也显示昵称，并加上「（我）」便于在多人群聊里一眼分清
  wrap.appendChild(el('div', 'msg-name', isSelf ? `${msg.senderName}（我）` : msg.senderName));

  let content;
  if (msg.kind === 'image' && msg.attachment) {
    content = buildImageContent(msg);
  } else if (msg.kind === 'video' && msg.attachment) {
    content = buildVideoContent(msg);
  } else if (msg.kind === 'voice' && msg.attachment) {
    content = buildVoiceContent(msg, isSelf);
  } else if (msg.kind === 'file' && msg.attachment) {
    content = buildFileContent(msg);
  } else {
    const bubble = el('div', 'bubble', msg.text || '');
    content = bubble;
  }
  wrap.appendChild(content);
  row.appendChild(avatar);
  row.appendChild(wrap);

  const action = el('button', 'msg-action', '⋯');
  action.type = 'button';
  action.title = '复制 / 删除';
  action.setAttribute('aria-label', '消息操作');
  action.addEventListener('click', (ev) => {
    ev.stopPropagation();
    openMessageMenu(msg, row);
  });
  row.appendChild(action);

  // 移动端长按 / 桌面右键 也呼出操作菜单
  let pressTimer = null;
  row.addEventListener('touchstart', (ev) => {
    if (ev.touches.length !== 1) return;
    pressTimer = setTimeout(() => {
      pressTimer = null;
      openMessageMenu(msg, row);
    }, 550);
  }, { passive: true });
  const cancelPress = () => {
    if (pressTimer) {
      clearTimeout(pressTimer);
      pressTimer = null;
    }
  };
  row.addEventListener('touchend', cancelPress);
  row.addEventListener('touchmove', cancelPress);
  row.addEventListener('touchcancel', cancelPress);
  row.addEventListener('contextmenu', (ev) => {
    ev.preventDefault();
    openMessageMenu(msg, row);
  });

  return row;
}

function buildImageContent(msg) {
  const att = msg.attachment;
  const card = el('div', 'media-card');
  const img = document.createElement('img');
  img.className = 'media-img';
  img.loading = 'lazy';
  img.alt = att.name || '图片';
  img.src = mediaUrl(state.roomId, att.id);
  img.addEventListener('click', () => openLightbox(att));
  img.addEventListener('load', () => {
    if (state.stickToBottom) scrollToBottom(false);
  });
  img.addEventListener('error', () => {
    card.textContent = '';
    card.appendChild(el('div', 'media-error', '图片已过期或加载失败'));
  });
  card.appendChild(img);
  return card;
}

function buildVideoContent(msg) {
  const att = msg.attachment;
  const card = el('div', 'media-card video-card');
  const video = document.createElement('video');
  video.className = 'media-video';
  video.controls = true;
  video.playsInline = true;
  video.preload = 'metadata';
  video.src = mediaUrl(state.roomId, att.id);
  video.addEventListener('error', () => {
    card.textContent = '';
    card.appendChild(el('div', 'media-error', '视频已过期或加载失败'));
  });
  card.appendChild(video);
  return card;
}

function buildFileContent(msg) {
  const att = msg.attachment;
  const a = document.createElement('a');
  a.className = 'file-card';
  a.href = mediaUrl(state.roomId, att.id, true);
  a.download = att.name || 'file';
  const ext = (att.name.includes('.') ? att.name.split('.').pop() : 'FILE').slice(0, 5).toUpperCase();
  const icon = el('div', 'file-icon', ext);
  const info = el('div', 'file-info');
  info.appendChild(el('div', 'file-name', att.name || '文件'));
  info.appendChild(el('div', 'file-size', formatSize(att.size)));
  a.appendChild(icon);
  a.appendChild(info);
  return a;
}

/* ------------------------------------------------------------------ */
/* 语音消息（按住说话）                                                */
/* ------------------------------------------------------------------ */

/** 当前正在播放的语音（同一时间只播一条，再点同一条则停止） */
let playingAudio = null;
let playingBtn = null;

function voiceSeconds(ms) {
  // 微信习惯：最短显示 1"
  return Math.max(1, Math.round((Number(ms) || 0) / 1000));
}

/** 微信风格：时长越长气泡越宽，60 秒封顶 */
function voiceBubbleWidth(seconds) {
  return 78 + Math.min(60, Math.max(1, seconds)) * 2;
}

/**
 * 语音消息的「未听 / 已听」文案（仅对收到的语音显示）
 * ------------------------------------------------------------
 * 为什么自己的语音不显示：
 *   自己的语音气泡就在自己这边，「我有没有听过」没有意义，
 *   而且会和自己的消息挤在一起显得很乱；微信也是只给对方的消息标未读。
 *   自己发送时直接返回 null，调用方不渲染状态标签。
 */
function voiceStatusOf(msg, isSelf) {
  if (isSelf) return null;
  const playedBy = Array.isArray(msg.playedBy) ? msg.playedBy : [];
  return playedBy.includes(state.deviceId) ? '已听' : '未听';
}

function buildVoiceContent(msg, isSelf) {
  const att = msg.attachment;
  const seconds = voiceSeconds(att.durationMs);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'bubble voice-bubble';
  btn.style.minWidth = `${voiceBubbleWidth(seconds)}px`;
  btn.title = '点击播放';
  btn.innerHTML = VOICE_WAVE_SVG;
  btn.appendChild(el('span', 'voice-duration', `${seconds}"`));
  btn.addEventListener('click', () => toggleVoicePlayback(btn, msg));

  const container = el('div', 'voice-content');
  container.appendChild(btn);

  // 只有对方发来的语音才显示「未听 / 已听」提示（未听时带红点）
  const statusText = voiceStatusOf(msg, isSelf);
  if (statusText) {
    const status = el('span', 'voice-status', statusText);
    if (statusText === '未听') status.classList.add('unread');
    container.appendChild(status);
  }
  return container;
}

/** 语音播放 / 已听状态变化后，只刷新这一条消息的提示文字 */
function refreshVoiceStatus(msg) {
  if (!msg || msg.kind !== 'voice') return;
  const row = listEl.querySelector(`.msg[data-id="${msg.id}"]`);
  if (!row) return;
  const statusEl = row.querySelector('.voice-status');
  if (!statusEl) return;
  const isSelf = msg.senderId === state.deviceId;
  const text = voiceStatusOf(msg, isSelf);
  if (!text) return;
  statusEl.textContent = text;
  statusEl.classList.toggle('unread', text === '未听');
}

function stopVoicePlayback() {
  if (playingAudio) {
    try {
      playingAudio.pause();
    } catch {
      /* 忽略 */
    }
    playingAudio = null;
  }
  if (playingBtn) playingBtn.classList.remove('playing');
  playingBtn = null;
}

function toggleVoicePlayback(btn, msg) {
  if (playingBtn === btn) {
    stopVoicePlayback();
    return;
  }
  stopVoicePlayback();
  const att = msg.attachment;
  const audio = new Audio(mediaUrl(state.roomId, att.id));
  playingAudio = audio;
  playingBtn = btn;
  btn.classList.add('playing');
  markVoicePlayed(msg);
  const done = () => {
    if (playingAudio === audio) stopVoicePlayback();
  };
  audio.addEventListener('ended', done);
  audio.addEventListener('error', () => {
    done();
    toast('语音已过期或加载失败');
  });
  audio.play().catch(() => {
    done();
    toast('无法播放，请再点一次');
  });
}

/**
 * 标记语音消息已被我听
 * ------------------------------------------------------------
 * 自己的消息无需上报（服务端也会忽略），收到对方语音时：
 *   1. 本地立刻更新为「已听」（不等待服务器往返）；
 *   2. 通过 WS 上报，服务端持久化并广播给所有人，
 *      这样发送者那边会同步变成「已听」。
 */
function markVoicePlayed(msg) {
  if (!msg || msg.kind !== 'voice') return;
  if (msg.senderId === state.deviceId) return;
  if (!Array.isArray(msg.playedBy)) msg.playedBy = [];
  if (!msg.playedBy.includes(state.deviceId)) {
    msg.playedBy.push(state.deviceId);
  }
  refreshVoiceStatus(msg);
  wsSend({ t: 'voice:played', id: msg.id });
}

function afterAppend(isOwn) {
  requestAnimationFrame(() => {
    if (isOwn || state.stickToBottom) scrollToBottom(true);
    else btnNewMsg.hidden = false;
    if (document.hidden && !isOwn) return;
  });
}

function isNearBottom() {
  return messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 120;
}

function scrollToBottom(smooth = false) {
  btnNewMsg.hidden = true;
  state.stickToBottom = true;
  // 程序滚动不是用户操作，不应把用户刚打开的消息菜单关掉
  suppressMenuCloseUntil = Date.now() + 500;
  if (smooth) messagesEl.scrollTo({ top: messagesEl.scrollHeight, behavior: 'smooth' });
  else messagesEl.scrollTop = messagesEl.scrollHeight;
}

/* ------------------------------------------------------------------ */
/* 乐观消息（发送中 / 上传中）                                         */
/* ------------------------------------------------------------------ */

function addPendingRow({ clientId, kind, text, previewUrl, name, size, file, durationMs }) {
  const row = el('div', `msg self pending pending-${kind}`);
  row.dataset.clientId = clientId;
  const avatar = el('div', 'avatar', firstChar(state.name));
  avatar.style.background = avatarColor(state.deviceId);
  const wrap = el('div', 'msg-wrap');
  // 自己发送中/上传中的消息也带上昵称（我）
  wrap.appendChild(el('div', 'msg-name', `${state.name}（我）`));

  if (kind === 'text') {
    wrap.appendChild(el('div', 'bubble', text));
  } else if (kind === 'voice') {
    const seconds = voiceSeconds(durationMs);
    const card = document.createElement('div');
    card.className = 'bubble voice-bubble';
    card.style.minWidth = `${voiceBubbleWidth(seconds)}px`;
    card.innerHTML = VOICE_WAVE_SVG;
    card.appendChild(el('span', 'voice-duration', `${seconds}"`));
    wrap.appendChild(card);
  } else if ((kind === 'image' || kind === 'video') && previewUrl) {
    const card = el('div', 'media-card');
    if (kind === 'image') {
      const img = document.createElement('img');
      img.className = 'media-img';
      img.src = previewUrl;
      img.alt = name || '图片';
      card.appendChild(img);
    } else {
      const video = document.createElement('video');
      video.className = 'media-video';
      video.src = previewUrl;
      video.controls = true;
      video.playsInline = true;
      video.muted = true;
      card.appendChild(video);
    }
    wrap.appendChild(card);
  } else {
    const card = el('div', 'file-card');
    card.appendChild(el('div', 'file-icon', 'FILE'));
    const info = el('div', 'file-info');
    info.appendChild(el('div', 'file-name', name || '文件'));
    info.appendChild(el('div', 'file-size', formatSize(size)));
    card.appendChild(info);
    wrap.appendChild(card);
  }

  const status = el('div', 'pending-status', kind === 'text' ? '发送中…' : '上传中…');
  const bar = el('div', 'progress');
  const inner = el('div', 'progress-inner');
  bar.appendChild(inner);
  wrap.appendChild(status);
  if (kind !== 'text') wrap.appendChild(bar);

  row.appendChild(avatar);
  row.appendChild(wrap);
  pendingEl.appendChild(row);
  scrollToBottom(true);

  const record = {
    clientId,
    kind,
    text,
    file,
    previewUrl: previewUrl || null,
    node: row,
    statusNode: status,
    barInner: inner,
  };
  state.pending.set(clientId, record);
  return record;
}

function updatePendingProgress(record, ratio) {
  if (!record || !record.node) return;
  const pct = Math.round(ratio * 100);
  record.statusNode.textContent = `上传中 ${pct}%`;
  if (record.barInner) record.barInner.style.width = `${pct}%`;
}

function removePending(clientId, revoke = true) {
  const p = state.pending.get(clientId);
  if (!p) return null;
  state.pending.delete(clientId);
  if (p.node && p.node.parentNode) p.node.parentNode.removeChild(p.node);
  if (revoke && p.previewUrl) {
    try {
      URL.revokeObjectURL(p.previewUrl);
    } catch {
      /* 忽略 */
    }
  }
  return p;
}

function clearPendingAll(notify = false) {
  for (const clientId of [...state.pending.keys()]) {
    removePending(clientId, true);
  }
  pendingEl.textContent = '';
}

/* ------------------------------------------------------------------ */
/* 发送文字                                                            */
/* ------------------------------------------------------------------ */

function sendText() {
  const raw = inputEl.value;
  const text = raw.replace(/\r\n/g, '\n');
  if (!text.trim()) return;
  if (!state.wsOpen) {
    toast('连接已断开，正在重连，请稍后再发送');
    return;
  }
  if ([...text].length > state.config.maxTextLength) {
    toast(`消息不能超过 ${state.config.maxTextLength} 字`);
    return;
  }
  const clientId = newClientId();
  addPendingRow({ clientId, kind: 'text', text });
  const ok = wsSend({ t: 'msg', clientId, kind: 'text', text });
  if (!ok) {
    removePending(clientId);
    toast('发送失败，连接已断开');
    return;
  }
  inputEl.value = '';
  autoResizeInput();
  updateSendBtn();
}

/* ------------------------------------------------------------------ */
/* 发送文件（图片 / 视频 / 文件）                                      */
/* ------------------------------------------------------------------ */

async function handleFiles(fileList) {
  const files = [...fileList];
  if (!files.length) return;
  if (!state.roomId) return;
  if (!state.wsOpen) {
    toast('连接已断开，正在重连，请稍后再发送');
    return;
  }
  const maxBytes = state.config.maxUploadMb * 1024 * 1024;

  for (const file of files) {
    if (file.size > maxBytes) {
      toast(`「${file.name}」超过 ${state.config.maxUploadMb}MB 上限`);
      continue;
    }
    if (file.size === 0) {
      toast(`「${file.name}」是空文件`);
      continue;
    }
    const kind = kindForFile(file);
    const clientId = newClientId();
    let previewUrl = null;
    if (kind === 'image' || kind === 'video') {
      try {
        previewUrl = URL.createObjectURL(file);
      } catch {
        previewUrl = null;
      }
    }
    const record = addPendingRow({
      clientId,
      kind,
      previewUrl,
      name: file.name,
      size: file.size,
      file,
    });

    let attachment;
    try {
      attachment = await uploadFile({
        roomId: state.roomId,
        deviceId: state.deviceId,
        file,
        onProgress: (p) => updatePendingProgress(record, p),
      });
    } catch (err) {
      removePending(clientId);
      toast(err?.message || '上传失败');
      continue;
    }

    record.kind = attachment.kind;
    record.statusNode.textContent = '发送中…';
    if (record.barInner) record.barInner.style.width = '100%';

    if (!state.pending.has(clientId)) continue; // 期间可能已离房
    const ok = wsSend({
      t: 'msg',
      clientId,
      kind: attachment.kind,
      attachment: { id: attachment.id },
    });
    if (!ok) {
      removePending(clientId);
      toast('连接已断开，发送失败');
    }
  }
}

/* ------------------------------------------------------------------ */
/* 按住说话：录音 → 上传 → 发送语音消息                                 */
/* ------------------------------------------------------------------ */

/**
 * 录音状态机
 * ------------------------------------------------------------
 * pointerdown → 申请麦克风 → MediaRecorder 开始录
 * pointermove → 手指上滑超过阈值 → 标记取消（滑回可恢复）
 * pointerup   → 取消不上传；否则停录并上传 → WS 发送 voice 消息
 *
 * 用 Pointer Events 一套代码同时覆盖触摸与鼠标（PC 上也能按住说话）。
 */
const rec = {
  active: false,
  cancelling: false,
  pointerId: null,
  startY: 0,
  startedAt: 0,
  durationMs: 0,
  mime: '',
  mediaRecorder: null,
  stream: null,
  chunks: [],
  timer: null,
  autoStopTimer: null,
  wantSend: false,
};

/** 选择当前浏览器支持的最佳录音格式（按服务端 AUDIO_MIMES 白名单） */
function pickRecorderMime() {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4',
    'audio/mp4;codecs=mp4a.40.2',
    'audio/ogg;codecs=opus',
  ];
  for (const m of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(m)) return m;
    } catch {
      /* 忽略 */
    }
  }
  return '';
}

function recorderExt(baseMime) {
  const base = String(baseMime || '').split(';')[0].trim().toLowerCase();
  if (base === 'audio/webm') return 'webm';
  if (base === 'audio/mp4' || base === 'audio/x-m4a' || base === 'audio/m4a') return 'm4a';
  if (base === 'audio/ogg') return 'ogg';
  if (base === 'audio/mpeg') return 'mp3';
  return 'webm';
}

function updateRecordOverlay() {
  if (!rec.active) return;
  const secs = Math.floor((Date.now() - rec.startedAt) / 1000);
  recordTime.textContent = formatDuration(secs);
  recordPanel.classList.toggle('cancelling', rec.cancelling);
  recordHint.textContent = rec.cancelling ? '松开手指，取消发送' : '松开 发送';
  btnHoldTalk.classList.toggle('cancelling', rec.cancelling);
  btnHoldTalk.textContent = rec.cancelling ? '松开 取消' : '松开 发送';
}

function showRecordOverlay() {
  recordOverlay.hidden = false;
  document.body.classList.add('recording');
  btnHoldTalk.classList.add('active');
  updateRecordOverlay();
}

function hideRecordOverlay() {
  recordOverlay.hidden = true;
  document.body.classList.remove('recording');
  recordPanel.classList.remove('cancelling');
  btnHoldTalk.classList.remove('active', 'cancelling');
  btnHoldTalk.textContent = '按住 说话';
  if (rec.timer) {
    clearInterval(rec.timer);
    rec.timer = null;
  }
  if (rec.autoStopTimer) {
    clearTimeout(rec.autoStopTimer);
    rec.autoStopTimer = null;
  }
}

function releaseRecStream() {
  if (rec.stream) {
    for (const t of rec.stream.getTracks()) {
      try {
        t.stop();
      } catch {
        /* 忽略 */
      }
    }
    rec.stream = null;
  }
}

function micErrorMessage(err) {
  const name = err?.name || '';
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return '需要麦克风权限，请在浏览器地址栏或设置中允许后重试';
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return '没有找到可用的麦克风';
  if (name === 'NotReadableError') return '麦克风被其他应用占用';
  return `无法打开麦克风：${err?.message || '未知错误'}`;
}

async function onHoldStart(ev) {
  if (ev.button !== undefined && ev.button !== 0) return; // 只响应左键 / 触摸
  ev.preventDefault();
  if (rec.active) return;

  if (state.voice.joined) {
    toast('语音通话中，暂不支持发送语音消息');
    return;
  }
  if (!state.wsOpen) {
    toast('连接已断开，正在重连，请稍后再试');
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    toast('当前浏览器不支持录音，请使用新版 Chrome / Safari / Edge');
    return;
  }

  rec.active = true;
  rec.cancelling = false;
  rec.wantSend = false;
  rec.pointerId = ev.pointerId;
  rec.startY = ev.clientY;
  rec.chunks = [];
  rec.durationMs = 0;
  rec.mediaRecorder = null;
  rec.startedAt = Date.now();

  try {
    btnHoldTalk.setPointerCapture(ev.pointerId);
  } catch {
    /* 个别浏览器不支持，忽略 */
  }

  // 先展示浮层：申请权限期间给用户即时反馈
  showRecordOverlay();

  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
      },
      video: false,
    });
  } catch (err) {
    rec.active = false;
    hideRecordOverlay();
    releaseRecStream();
    toast(micErrorMessage(err), 3200);
    return;
  }

  // 等权限期间用户已经松手：直接放弃
  if (!rec.active) {
    for (const t of stream.getTracks()) {
      try {
        t.stop();
      } catch {
        /* 忽略 */
      }
    }
    hideRecordOverlay();
    return;
  }

  rec.stream = stream;
  const picked = pickRecorderMime();
  let recorder;
  try {
    recorder = picked ? new MediaRecorder(stream, { mimeType: picked }) : new MediaRecorder(stream);
  } catch {
    try {
      recorder = new MediaRecorder(stream);
    } catch {
      rec.active = false;
      hideRecordOverlay();
      releaseRecStream();
      toast('当前浏览器无法录音');
      return;
    }
  }

  rec.mediaRecorder = recorder;
  rec.mime = recorder.mimeType || picked || 'audio/webm';
  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) rec.chunks.push(e.data);
  };
  recorder.onstop = () => onRecorderStop(recorder);
  recorder.onerror = () => {
    /* 个别错误：后面 onstop 会接手收尾 */
  };

  rec.startedAt = Date.now();
  if (rec.timer) clearInterval(rec.timer);
  rec.timer = setInterval(updateRecordOverlay, 200);
  updateRecordOverlay();

  try {
    recorder.start(200);
  } catch {
    rec.active = false;
    hideRecordOverlay();
    releaseRecStream();
    rec.mediaRecorder = null;
    toast('录音启动失败');
    return;
  }

  // 最长 60 秒自动停止并发送（与微信一致）
  rec.autoStopTimer = setTimeout(() => {
    if (!rec.active) return;
    rec.active = false;
    rec.pointerId = null;
    stopRecorder(true);
  }, MAX_VOICE_MS + 100);
}

function onHoldMove(ev) {
  if (!rec.active) return;
  if (rec.pointerId !== null && ev.pointerId !== undefined && ev.pointerId !== rec.pointerId) return;
  const dy = ev.clientY - rec.startY;
  const next = dy < -CANCEL_SLIDE_PX;
  if (next !== rec.cancelling) {
    rec.cancelling = next;
    updateRecordOverlay();
  }
}

function onHoldEnd(ev) {
  if (!rec.active) return;
  if (rec.pointerId !== null && ev.pointerId !== undefined && ev.pointerId !== rec.pointerId) return;
  rec.active = false;
  rec.pointerId = null;

  if (!rec.mediaRecorder) {
    // 还没等到麦克风权限就松手了
    hideRecordOverlay();
    releaseRecStream();
    return;
  }
  stopRecorder(!rec.cancelling);
}

/** 停止录音器；send=false 表示取消 */
function stopRecorder(send) {
  rec.wantSend = !!send;
  const recorder = rec.mediaRecorder;
  if (!recorder) return;
  rec.durationMs = Math.max(0, Date.now() - rec.startedAt);
  if (recorder.state === 'recording' || recorder.state === 'paused') {
    try {
      recorder.stop();
    } catch {
      onRecorderStop(recorder);
    }
  } else {
    onRecorderStop(recorder);
  }
}

function onRecorderStop(recorder) {
  if (rec.mediaRecorder === recorder) rec.mediaRecorder = null;
  const chunks = rec.chunks;
  const mime = rec.mime || recorder.mimeType || 'audio/webm';
  const wantSend = rec.wantSend;
  const durationMs = rec.durationMs || Math.max(0, Date.now() - rec.startedAt);

  rec.chunks = [];
  hideRecordOverlay();
  releaseRecStream();

  if (!wantSend) return;
  if (durationMs < MIN_VOICE_MS) {
    toast('说话时间太短');
    return;
  }

  const blob = new Blob(chunks, { type: mime });
  if (!blob.size) {
    toast('录音失败，请重试');
    return;
  }
  const baseMime = String(mime).split(';')[0].trim();
  const file = new File([blob], `voice.${recorderExt(baseMime)}`, { type: baseMime });
  sendVoiceFile(file, Math.min(durationMs, MAX_VOICE_MS));
}

/** 退出房间/切页时强制结束录音（不发送） */
function cancelActiveRecording() {
  if (!rec.active && !rec.mediaRecorder && !rec.stream) return;
  rec.active = false;
  rec.pointerId = null;
  rec.wantSend = false;
  const recorder = rec.mediaRecorder;
  if (recorder) {
    if (recorder.state === 'recording' || recorder.state === 'paused') {
      try {
        recorder.stop();
      } catch {
        onRecorderStop(recorder);
      }
    } else {
      onRecorderStop(recorder);
    }
  }
  rec.mediaRecorder = null;
  rec.chunks = [];
  hideRecordOverlay();
  releaseRecStream();
}

async function sendVoiceFile(file, durationMs) {
  if (!state.roomId) return;
  if (!state.wsOpen) {
    toast('连接已断开，发送失败');
    return;
  }
  const maxBytes = state.config.maxUploadMb * 1024 * 1024;
  if (file.size > maxBytes) {
    toast(`语音文件超过 ${state.config.maxUploadMb}MB 上限`);
    return;
  }

  const clientId = newClientId();
  const record = addPendingRow({
    clientId,
    kind: 'voice',
    name: file.name,
    size: file.size,
    durationMs,
  });

  let attachment;
  try {
    attachment = await uploadFile({
      roomId: state.roomId,
      deviceId: state.deviceId,
      file,
      // x-voice: 1 → 服务端把它归为语音消息（内联播放），而不是普通文件
      extraHeaders: { 'x-voice': '1' },
      onProgress: (p) => updatePendingProgress(record, p),
    });
  } catch (err) {
    removePending(clientId);
    toast(err?.message || '语音发送失败');
    return;
  }

  if (record.statusNode) record.statusNode.textContent = '发送中…';
  if (record.barInner) record.barInner.style.width = '100%';
  if (!state.pending.has(clientId)) return;

  const ok = wsSend({
    t: 'msg',
    clientId,
    kind: 'voice',
    attachment: { id: attachment.id },
    durationMs,
  });
  if (!ok) {
    removePending(clientId);
    toast('连接已断开，发送失败');
  }
}

/* ------------------------------------------------------------------ */
/* 语音 / 键盘 输入模式切换（仿微信）                                   */
/* ------------------------------------------------------------------ */

function setVoiceMode(on) {
  state.voiceMode = !!on;
  composerEl.classList.toggle('voice-mode', state.voiceMode);
  btnHoldTalk.hidden = !state.voiceMode;
  iconMic.hidden = state.voiceMode;
  iconKbd.hidden = !state.voiceMode;
  btnMode.classList.toggle('voice', state.voiceMode);
  btnMode.title = state.voiceMode ? '切换到键盘输入' : '按住说话';
  btnMode.setAttribute('aria-label', btnMode.title);
  if (state.voiceMode) {
    inputEl.blur();
    attachPanel.hidden = true;
    btnPlus.classList.remove('open');
  } else {
    setTimeout(() => inputEl.focus(), 30);
  }
  // 切换模式后同步「发送 / +」按钮的显示
  updateSendBtn();
}

/* ------------------------------------------------------------------ */
/* 删除 / 复制                                                         */
/* ------------------------------------------------------------------ */

function openMessageMenu(msg, row) {
  state.actionMessage = msg;
  state.actionRow = row || null;
  menuOpenedAt = Date.now();
  msgMenu.hidden = false;
  positionMessageMenu(row);

  /**
   * 再补算两次位置
   * ------------------------------------------------------------
   * 菜单刚显示时，消息区可能正在自动滚到底部或滚动条刚出现，
   * 行元素的 rect 会在下一帧发生变化（实测会差 10px 左右），
   * 只算一次会让菜单贴到气泡边上。下一帧与稍后再各校正一次。
   */
  requestAnimationFrame(() => {
    if (!msgMenu.hidden && state.actionRow === row) positionMessageMenu(row);
  });
  setTimeout(() => {
    if (!msgMenu.hidden && state.actionRow === row) positionMessageMenu(row);
  }, 180);
}

/**
 * 把操作菜单贴在消息气泡旁边
 * ------------------------------------------------------------
 * 为什么不用底部弹层：
 *   底部弹层离手指目标远，用户还要在列表里重新找刚才点的那条；
 *   贴在气泡外侧（自己消息→右边→菜单在左侧，对方消息→左边→菜单在右侧）
 *   既能一眼看出「这是对哪条消息的操作」，也不遮挡消息内容。
 *
 * 位置计算用 fixed：不受消息区滚动容器裁剪；
 * 放不下时自动换到另一侧，并限制在视口内。
 */
function positionMessageMenu(row) {
  const anchor = row ? row.querySelector('.msg-wrap') || row : null;
  if (!anchor) return;

  const rect = anchor.getBoundingClientRect();
  const menuRect = msgMenu.getBoundingClientRect();
  const mw = menuRect.width || 128;
  const mh = menuRect.height || 38;
  const gap = 10;
  const margin = 8;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const isSelf = row.classList.contains('self');

  // 默认放在气泡外侧：对方消息（靠左）→ 菜单放右侧；自己消息（靠右）→ 放左侧
  let side = isSelf ? 'left' : 'right';
  let left = side === 'left' ? rect.left - mw - gap : rect.right + gap;

  // 空间不够自动换边
  if (side === 'left' && left < margin) {
    side = 'right';
    left = rect.right + gap;
  } else if (side === 'right' && left + mw > vw - margin) {
    side = 'left';
    left = rect.left - mw - gap;
  }

  // 左右仍然超出（消息特别宽）：退化为贴边显示
  if (left + mw > vw - margin) left = vw - mw - margin;
  if (left < margin) left = margin;

  // 垂直方向与该条消息居中对齐，并限制在视口内
  let top = rect.top + rect.height / 2 - mh / 2;
  if (top < margin) top = margin;
  if (top + mh > vh - margin) top = vh - mh - margin;

  msgMenu.dataset.side = side;
  msgMenu.style.left = `${Math.round(left)}px`;
  msgMenu.style.top = `${Math.round(top)}px`;
}

function closeMessageMenu() {
  msgMenu.hidden = true;
  state.actionMessage = null;
  state.actionRow = null;
}

async function onMenuCopy() {
  const msg = state.actionMessage;
  if (!msg) return closeMessageMenu();
  let text = '';
  if (msg.kind === 'text') text = msg.text || '';
  else if (msg.attachment) text = location.origin + mediaUrl(state.roomId, msg.attachment.id);
  closeMessageMenu();
  const ok = await copyText(text);
  toast(ok ? '已复制' : '复制失败，请手动复制');
}

function onMenuDelete() {
  const msg = state.actionMessage;
  closeMessageMenu();
  if (!msg) return;

  if (msg.senderId === state.deviceId) {
    // 自己的消息：所有人可见的消息将被撤回
    confirmText.textContent = '删除后所有人都将看不到这条消息，确定删除吗？';
    confirmModal.hidden = false;
    state.confirmAction = () => {
      if (!state.wsOpen) {
        toast('连接已断开，请稍后再试');
        return;
      }
      wsSend({ t: 'del', id: msg.id });
    };
  } else {
    // 别人的消息：只在本地界面隐藏
    hideMessageLocally(msg.id, true);
    toast('已在本机删除');
  }
}

/** 从界面与内存移除一条消息；persistLocal=true 时记入本机隐藏列表 */
function hideMessageLocally(id, persistLocal) {
  if (persistLocal) {
    state.hidden.add(id);
    saveHiddenSet(state.roomId, state.hidden);
  }
  const idx = state.messages.findIndex((m) => m.id === id);
  if (idx >= 0) state.messages.splice(idx, 1);
  const node = listEl.querySelector(`.msg[data-id="${id}"]`);
  if (node && node.parentNode) node.parentNode.removeChild(node);
}

/* ------------------------------------------------------------------ */
/* 图片预览                                                            */
/* ------------------------------------------------------------------ */

function openLightbox(att) {
  lightboxBody.textContent = '';
  const img = document.createElement('img');
  img.src = mediaUrl(state.roomId, att.id);
  img.alt = att.name || '图片';
  lightboxBody.appendChild(img);
  lightboxDownload.href = mediaUrl(state.roomId, att.id, true);
  lightboxDownload.download = att.name || 'image';
  lightbox.hidden = false;
}

function closeLightbox() {
  lightbox.hidden = true;
  lightboxBody.textContent = '';
}

/* ------------------------------------------------------------------ */
/* 语音 UI                                                             */
/* ------------------------------------------------------------------ */

function updateVoiceUI(participants) {
  const list = Array.isArray(participants) ? participants : [];
  state.voice.participants = list;

  const self = list.find((p) => p.connId === state.connId);
  const inVoice = !!self;

  if (inVoice) {
    state.voice.muted = !!self.muted;
    if (!state.voice.joined) {
      state.voice.joined = true;
      state.voice.joinedAt = self.joinedAt || Date.now();
      startVoiceTimer();
    }
    if (!voice.isActive) {
      // 服务端已确认，启动采集与播放
      voice.start(state.connId);
    }
  } else {
    if (state.voice.joined) {
      state.voice.joined = false;
      stopVoiceTimer();
      if (!state.voice.intent) voice.stop();
    }
    if (!state.voice.intent && voice.isActive) voice.stop();
  }

  voice.setParticipants(list.map((p) => p.connId));

  // 顶部横幅：有语音进行中且自己没加入
  const activeCount = list.length;
  if (activeCount > 0 && !inVoice) {
    voiceBanner.hidden = false;
    voiceBannerText.textContent = `语音通话进行中 · ${activeCount} 人`;
  } else {
    voiceBanner.hidden = true;
  }

  btnVoice.classList.toggle('active', inVoice);

  // 语音面板
  if (inVoice) {
    voicePanel.hidden = false;
    btnMute.textContent = state.voice.muted ? '取消静音' : '静音';
    btnMute.classList.toggle('active', state.voice.muted);
    voiceParticipantsEl.textContent = '';
    for (const p of list) {
      const chip = el('div', 'voice-chip');
      chip.dataset.connId = String(p.connId);
      const dot = el('span', 'chip-dot');
      const nameEl = el('span', 'chip-name', p.deviceId === state.deviceId ? `${p.name}（我）` : p.name);
      chip.appendChild(dot);
      chip.appendChild(nameEl);
      if (p.muted) chip.appendChild(el('span', 'chip-muted', '已静音'));
      if (voice.isActive && p.deviceId === state.deviceId) chip.classList.add('self-chip');
      voiceParticipantsEl.appendChild(chip);
    }
    applySpeakingHighlight(state.voice.levels, state.connId);
    updateVoiceTimer();
  } else {
    voicePanel.hidden = true;
    stopVoiceTimer();
  }
}

function applySpeakingHighlight(levels, selfConnId) {
  const chips = voiceParticipantsEl.querySelectorAll('.voice-chip');
  for (const chip of chips) {
    const id = Number(chip.dataset.connId);
    const level = levels.get(id) || 0;
    chip.classList.toggle('speaking', level > 0.025);
  }
  btnVoice.classList.toggle('speaking', (levels.get(selfConnId) || 0) > 0.025);
}

function startVoiceTimer() {
  stopVoiceTimer();
  state.voice.timer = setInterval(updateVoiceTimer, 1000);
  updateVoiceTimer();
}

function stopVoiceTimer() {
  if (state.voice.timer) {
    clearInterval(state.voice.timer);
    state.voice.timer = null;
  }
}

function updateVoiceTimer() {
  if (!state.voice.joined) return;
  const secs = (Date.now() - state.voice.joinedAt) / 1000;
  voiceTimerEl.textContent = formatDuration(secs);
}

async function joinVoice() {
  if (!state.roomId) return;
  if (!state.wsOpen) {
    toast('连接已断开，正在重连，请稍后再试');
    return;
  }
  if (!voice.isSupported()) {
    toast('当前浏览器不支持麦克风采集，请使用 Chrome / Safari / Edge');
    return;
  }
  if (state.voice.intent) return;
  // 加入实时语音前先停掉正在播的语音消息，避免两路声音打架
  stopVoicePlayback();
  state.voice.intent = true;
  state.voice.muted = false;
  await voice.prepare(); // 趁用户手势解锁 AudioContext
  const ok = wsSend({ t: 'voice:join' });
  if (!ok) {
    state.voice.intent = false;
    toast('加入语音失败，连接已断开');
  }
}

function toggleMute() {
  if (!state.voice.joined) return;
  state.voice.muted = !state.voice.muted;
  voice.setMuted(state.voice.muted);
  wsSend({ t: 'voice:mute', muted: state.voice.muted });
  btnMute.textContent = state.voice.muted ? '取消静音' : '静音';
  btnMute.classList.toggle('active', state.voice.muted);
}

function leaveVoice(notifyServer = true) {
  if (!state.voice.intent && !state.voice.joined) return;
  state.voice.intent = false;
  state.voice.joined = false;
  state.voice.muted = false;
  stopVoiceTimer();
  try {
    voice.stop();
  } catch {
    /* 忽略 */
  }
  if (notifyServer) wsSend({ t: 'voice:leave' });
  const left = state.voice.participants.filter((p) => p.connId !== state.connId);
  updateVoiceUI(left);
  if (notifyServer) toast('已退出语音');
}

/* ------------------------------------------------------------------ */
/* 输入框                                                              */
/* ------------------------------------------------------------------ */

function autoResizeInput() {
  inputEl.style.height = 'auto';
  const h = Math.min(120, Math.max(40, inputEl.scrollHeight));
  inputEl.style.height = `${h}px`;
}

function updateSendBtn() {
  const hasText = !!inputEl.value.trim();
  // 仿微信：键盘模式有文字时，右下「+」变成绿色「发送」；
  // 语音模式不显示发送按钮，只保留「+」用于发图片/文件
  const showSend = hasText && !state.voiceMode;
  btnSend.hidden = !showSend;
  btnSend.disabled = !showSend;
  btnPlus.hidden = showSend;
}

/* ------------------------------------------------------------------ */
/* 事件绑定                                                            */
/* ------------------------------------------------------------------ */

function bindEvents() {
  // 进房页
  entryGo.addEventListener('click', () => {
    const room = entryRoom.value.trim();
    if (!room) {
      toast('请输入房间号');
      entryRoom.focus();
      return;
    }
    if (!ROOM_RE.test(room)) {
      toast('房间号只支持 1-32 位字母、数字、下划线、连字符');
      return;
    }
    state.name = setNickname(entryName.value || randomNickname());
    enterRoom(room, { push: true });
  });
  const entryKey = (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      entryGo.click();
    }
  };
  entryRoom.addEventListener('keydown', entryKey);
  entryName.addEventListener('keydown', entryKey);

  // 顶栏
  $('btn-back').addEventListener('click', () => showEntry({ push: true }));
  $('btn-share').addEventListener('click', async () => {
    if (!state.roomId) return;
    const url = `${location.origin}/${encodeURIComponent(state.roomId)}`;
    const ok = await copyText(url);
    toast(ok ? '房间链接已复制，发给好友即可加入' : `房间链接：${url}`, 2600);
  });
  btnVoice.addEventListener('click', () => {
    if (state.voice.joined) {
      // 已加入时点顶栏按钮：选中输入框？这里直接滚动到语音面板提示
      voicePanel.scrollIntoView({ block: 'nearest' });
      return;
    }
    joinVoice();
  });

  // 语音面板
  btnVoiceJoin.addEventListener('click', joinVoice);
  btnMute.addEventListener('click', toggleMute);
  $('btn-voice-leave').addEventListener('click', () => leaveVoice(true));

  // 输入框
  inputEl.addEventListener('input', () => {
    autoResizeInput();
    updateSendBtn();
  });
  inputEl.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
      if (isDesktopLike()) {
        ev.preventDefault();
        sendText();
      }
    }
  });
  btnSend.addEventListener('click', sendText);

  /* ---------- 按住说话（语音消息） ---------- */
  btnMode.addEventListener('click', () => setVoiceMode(!state.voiceMode));
  // 输入框内的小麦克风：点一下直接切到「按住说话」模式（微信同款交互）
  btnInputMic.addEventListener('click', () => setVoiceMode(true));
  btnHoldTalk.addEventListener('pointerdown', onHoldStart);
  btnHoldTalk.addEventListener('pointermove', onHoldMove);
  btnHoldTalk.addEventListener('pointerup', onHoldEnd);
  btnHoldTalk.addEventListener('pointercancel', onHoldEnd);
  // 移动端长按会弹上下文菜单/量字，必须屏蔽
  btnHoldTalk.addEventListener('contextmenu', (ev) => ev.preventDefault());

  // 附件菜单
  btnPlus.addEventListener('click', (ev) => {
    ev.stopPropagation();
    attachPanel.hidden = !attachPanel.hidden;
    btnPlus.classList.toggle('open', !attachPanel.hidden);
  });
  attachPanel.addEventListener('click', (ev) => {
    const btn = ev.target.closest('.attach-item');
    if (!btn) return;
    const which = btn.dataset.attach;
    const input = which === 'image' ? $('file-image') : which === 'video' ? $('file-video') : $('file-file');
    input.click();
    attachPanel.hidden = true;
    btnPlus.classList.remove('open');
  });
  for (const inputId of ['file-image', 'file-video', 'file-file']) {
    const inp = $(inputId);
    inp.addEventListener('change', () => {
      const files = [...inp.files];
      inp.value = '';
      handleFiles(files);
    });
  }
  document.addEventListener('click', (ev) => {
    if (!attachPanel.hidden && !attachPanel.contains(ev.target) && ev.target !== btnPlus) {
      attachPanel.hidden = true;
      btnPlus.classList.remove('open');
    }
  });

  // 滚动与未读
  messagesEl.addEventListener('scroll', () => {
    state.stickToBottom = isNearBottom();
    if (state.stickToBottom) btnNewMsg.hidden = true;
    // 菜单是按视口定位的，用户手动滚动后锚点位置变了，收起避免错位。
    // 但自动滚到底部（新消息/自己发送）不算，否则菜单刚弹出就被关。
    if (!msgMenu.hidden && Date.now() >= suppressMenuCloseUntil) closeMessageMenu();
  });
  btnNewMsg.addEventListener('click', () => scrollToBottom(true));

  // 消息操作菜单（贴在消息旁边）
  menuCopy.addEventListener('click', (ev) => {
    ev.stopPropagation();
    onMenuCopy();
  });
  menuDelete.addEventListener('click', (ev) => {
    ev.stopPropagation();
    onMenuDelete();
  });
  msgMenu.addEventListener('click', (ev) => ev.stopPropagation());
  // 点其它地方收起菜单（忽略长按/右键刚弹出时的合成点击）
  document.addEventListener('click', () => {
    if (Date.now() - menuOpenedAt < 350) return;
    if (!msgMenu.hidden) closeMessageMenu();
  });
  // 窗口尺寸变化（旋转屏幕/改窗口大小）后位置会失效，直接收起
  window.addEventListener('resize', () => {
    if (!msgMenu.hidden) closeMessageMenu();
  });

  // 删除确认
  confirmCancel.addEventListener('click', () => {
    confirmModal.hidden = true;
    state.confirmAction = null;
  });
  confirmOk.addEventListener('click', () => {
    const fn = state.confirmAction;
    confirmModal.hidden = true;
    state.confirmAction = null;
    if (fn) fn();
  });
  confirmModal.addEventListener('click', (ev) => {
    if (ev.target === confirmModal) {
      confirmModal.hidden = true;
      state.confirmAction = null;
    }
  });

  // 图片预览
  $('lightbox-close').addEventListener('click', closeLightbox);
  lightbox.addEventListener('click', (ev) => {
    if (ev.target === lightbox) closeLightbox();
  });

  // 键盘
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      if (!lightbox.hidden) closeLightbox();
      else if (!confirmModal.hidden) {
        confirmModal.hidden = true;
        state.confirmAction = null;
      } else if (!msgMenu.hidden) closeMessageMenu();
      else if (!attachPanel.hidden) {
        attachPanel.hidden = true;
        btnPlus.classList.remove('open');
      }
    }
  });

  // 拖拽 / 粘贴文件
  messagesEl.addEventListener('dragover', (ev) => ev.preventDefault());
  messagesEl.addEventListener('drop', (ev) => {
    ev.preventDefault();
    if (ev.dataTransfer?.files?.length) handleFiles(ev.dataTransfer.files);
  });
  document.addEventListener('paste', (ev) => {
    if (!state.roomId) return;
    const files = [...(ev.clipboardData?.files || [])];
    if (files.length) {
      ev.preventDefault();
      handleFiles(files);
    }
  });

  // 回到前台：恢复标题并尝试重连
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      state.unread = 0;
      document.title = `房间 ${state.roomId || ''}`.trim();
      // 切回前台时浏览器工具栏高度可能变了，重新同步一次
      syncViewport();
      /**
       * 回来时如果连接已断（后台被系统挂起/切网），立即重连而不是等退避计时；
       * 重连成功后服务端 init 会自动重新加入语音（voice.intent 为 true 时）。
       */
      if (state.roomId && !state.wsOpen) {
        if (state.reconnectTimer) {
          clearTimeout(state.reconnectTimer);
          state.reconnectTimer = null;
        }
        state.reconnectAttempt = 0;
        connectWS();
      }
    }
  });

  // 浏览器前进后退
  window.addEventListener('popstate', () => {
    const room = roomFromPath();
    if (room === '' || room === null) {
      if (room === null) toast('房间号不合法');
      if (state.roomId) showEntry({ push: false });
      else entryView.hidden = false;
    } else if (room !== state.roomId) {
      enterRoom(room, { push: false });
    }
  });

  // 离开页面时主动退出语音，减少幽灵参与者
  window.addEventListener('pagehide', () => {
    try {
      if (state.voice.joined) wsSend({ t: 'voice:leave' });
    } catch {
      /* 忽略 */
    }
  });
}

/* ------------------------------------------------------------------ */
/* 可视视口高度同步（手机浏览器兼容）                                    */
/* ------------------------------------------------------------------ */

/**
 * 把实际可见视口的尺寸写入 CSS 变量 --app-height / --app-top
 * ------------------------------------------------------------
 * 为什么需要：
 *   部分手机浏览器（夸克 / UC / 部分 WebView）的底部工具栏是「盖」在
 *   页面上的，而且 100vh / 100dvh 不会随工具栏收起更新，
 *   结果 #app 比真正可见区域高，最下面的输入栏被顶到工具栏下面看不到。
 *
 * visualViewport.height 是当前真正可见的高度：
 *   · 底部工具栏出现/收起 → 变化
 *   · 软键盘弹出/收起   → 变化
 *   · iOS 地址栏折叠     → 变化
 * 每次变化都同步给 CSS，输入栏就始终贴在可见区域底部。
 */
let lastViewportHeight = 0;
let lastViewportTop = -1;

function syncViewport() {
  // 后台标签页不做无谓的布局计算
  if (document.visibilityState === 'hidden') return;

  const vv = window.visualViewport;
  const height = Math.round((vv ? vv.height : window.innerHeight) || 0);
  const top = Math.max(0, Math.round((vv ? vv.offsetTop : 0) || 0));
  if (!height) return;

  const root = document.documentElement;
  const heightChanged = height !== lastViewportHeight;
  if (heightChanged) {
    lastViewportHeight = height;
    root.style.setProperty('--app-height', `${height}px`);
  }
  if (top !== lastViewportTop) {
    lastViewportTop = top;
    root.style.setProperty('--app-top', `${top}px`);
  }

  // 高度变化后如果用户本来就在底部，保持消息贴着输入栏
  if (heightChanged && state.roomId && state.stickToBottom) {
    requestAnimationFrame(() => {
      if (state.roomId && state.stickToBottom) messagesEl.scrollTop = messagesEl.scrollHeight;
    });
  }
}

function bindViewport() {
  syncViewport();
  window.addEventListener('resize', syncViewport, { passive: true });
  window.addEventListener('orientationchange', () => setTimeout(syncViewport, 250));
  const vv = window.visualViewport;
  if (vv) {
    vv.addEventListener('resize', syncViewport, { passive: true });
    vv.addEventListener('scroll', syncViewport, { passive: true });
  }
  // 个别浏览器（夸克 / UC 等）工具栏收起/展开时既不触发 resize
  // 也不更新 visualViewport 的事件，这里用 1 秒轮询兜底：
  // 只读两个数值且值不变时不写 DOM，开销可以忽略。
  setInterval(syncViewport, 1000);
  // 首帧与稍后再各校准一次，避免首屏抖动
  requestAnimationFrame(syncViewport);
  setTimeout(syncViewport, 350);
}

/* ------------------------------------------------------------------ */
/* 启动                                                                */
/* ------------------------------------------------------------------ */

async function init() {
  bindViewport();
  messagesEl.appendChild(listEl);
  messagesEl.appendChild(pendingEl);

  bindEvents();

  /**
   * 人机验证放在最前面：
   * 未通过前不加载配置、不决定界面、不连 WS（服务端 WS 也会拒绝），
   * 避免未验证时提前展示入口或房间。
   * 验证通过后（30 天 Cookie）直接进入 startApp。
   */
  await ensureCaptcha(startApp);
}

async function startApp() {
  try {
    const cfg = await fetchConfig();
    state.config = { ...state.config, ...cfg };
  } catch {
    /* 配置拉取失败用默认值，不阻塞进入 */
  }

  const room = roomFromPath();
  if (room === null) {
    showEntry();
    toast('房间号只支持 1-32 位字母、数字、下划线、连字符');
  } else if (room) {
    enterRoom(room, { push: false });
  } else {
    showEntry();
  }
}

init();
