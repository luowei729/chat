/**
 * 通用小工具：DOM 引用、随机 id、时间/大小格式化、剪贴板、本地存储
 */

export const $ = (id) => document.getElementById(id);

export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

/** 生成 n 字节随机数的十六进制串 */
export function randomHex(byteCount) {
  const arr = new Uint8Array(byteCount);
  crypto.getRandomValues(arr);
  let out = '';
  for (const b of arr) out += b.toString(16).padStart(2, '0');
  return out;
}

/** 浏览器端一次性随机 id（消息乐观更新的对账用） */
export function newClientId() {
  return `c_${Date.now().toString(36)}_${randomHex(6)}`;
}

/* ------------------------------------------------------------------ */
/* 设备身份（随机生成，存 localStorage）                               */
/* ------------------------------------------------------------------ */

const K_DEVICE = 'chat.deviceId';
const K_NAME = 'chat.nickname';
const K_HIDDEN_PREFIX = 'chat.hidden.';

function safeGet(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSet(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* 隐私模式下可能禁用，忽略 */
  }
}

export function getDeviceId() {
  let id = safeGet(K_DEVICE);
  if (!id || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) {
    // 小写字母 + 数字，避免任何编码/大小写困扰
    id = `d_${randomHex(10)}`;
    safeSet(K_DEVICE, id);
  }
  return id;
}

export function randomNickname() {
  const n = 1000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 9000);
  return `访客${n}`;
}

export function getNickname() {
  let name = safeGet(K_NAME);
  if (!name) name = randomNickname();
  return name;
}

export function setNickname(name) {
  const clean = String(name || '').trim().replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 24);
  if (!clean) return getNickname();
  safeSet(K_NAME, clean);
  try {
    sessionStorage.setItem(K_NAME, clean);
  } catch {
    /* 忽略 */
  }
  return clean;
}

/* ------------------------------------------------------------------ */
/* 本机隐藏消息记录（删除别人的消息只影响自己）                         */
/* ------------------------------------------------------------------ */

export function getHiddenSet(roomId) {
  try {
    const raw = localStorage.getItem(K_HIDDEN_PREFIX + roomId);
    const arr = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(arr) ? arr : []);
  } catch {
    return new Set();
  }
}

export function saveHiddenSet(roomId, set) {
  try {
    // 只保留最近 1000 条，避免本地存储无限增长
    const arr = [...set].slice(-1000);
    localStorage.setItem(K_HIDDEN_PREFIX + roomId, JSON.stringify(arr));
  } catch {
    /* 忽略 */
  }
}

/* ------------------------------------------------------------------ */
/* 展示格式化                                                          */
/* ------------------------------------------------------------------ */

export function pad2(n) {
  return n < 10 ? `0${n}` : `${n}`;
}

/** 时间分隔条：今天 HH:mm / 昨天 HH:mm / M月D日 HH:mm */
export function formatSeparator(ts) {
  const d = new Date(ts);
  const now = new Date();
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const sameDay = (a, b) =>
    a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (sameDay(d, now)) return hm;
  const yesterday = new Date(now.getTime() - 86400000);
  if (sameDay(d, yesterday)) return `昨天 ${hm}`;
  if (d.getFullYear() === now.getFullYear()) {
    return `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
  }
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
}

export function formatDuration(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds));
  const m = Math.floor(s / 60);
  const sec = s % 60;
  if (m >= 60) return `${Math.floor(m / 60)}:${pad2(m % 60)}:${pad2(sec)}`;
  return `${pad2(m)}:${pad2(sec)}`;
}

export function formatSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

const AVATAR_COLORS = [
  '#5b8def', '#e07a5f', '#3d9970', '#9b6bd6', '#e0a03d', '#4aa3c7',
  '#d96b9a', '#6f8f4e', '#7c7f96', '#c25b5b', '#4f9d9d', '#b07a3d',
];

/** 按设备 id 稳定地挑一个头像底色（同一人每次看到颜色一致） */
export function avatarColor(seed) {
  let h = 0;
  const s = String(seed || '');
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
}

export function firstChar(name) {
  const chars = [...String(name || '?').trim()];
  return chars.length ? chars[0].toUpperCase() : '?';
}

/* ------------------------------------------------------------------ */
/* 剪贴板（兼容 iOS 非用户手势 / 旧浏览器）                            */
/* ------------------------------------------------------------------ */

export async function copyText(text) {
  const value = String(text ?? '');
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    /* 走回退方案 */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.top = '0';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, value.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

/** 是否桌面（可 hover，用于决定 Enter 发送 / Shift+Enter 换行） */
export function isDesktopLike() {
  try {
    return window.matchMedia('(hover: hover) and (pointer: fine)').matches;
  } catch {
    return true;
  }
}
