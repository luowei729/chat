/**
 * ============================================================
 * WebSocket 中心
 * ------------------------------------------------------------
 * 负责三件事：
 *   1. 房间消息广播（文字/图片/视频/文件元数据）
 *   2. 在线人数与语音参与者状态同步
 *   3. **语音音频中转**：客户端把 ADPCM 音频帧发上来，
 *      服务端只做 4 字节头（发言者 connId）+ 转发，不解码不混音。
 *
 * 为什么语音选「服务端 WS 中转」：
 *   · 不需要 WebRTC / TURN / 媒体服务器，部署极简；
 *   · 所有 NAT 都能通，不依赖打洞成功率；
 *   · 音频在客户端用 IMA ADPCM 压缩（16kHz 单声道 ≈ 8KB/s），
 *     8 人满员全双工也只有约 3.5Mbps 出流量，2C 云服务器无压力。
 *
 * 帧格式（S→C 二进制）：
 *   [4 字节大端 connId][ADPCM 数据...]
 * 每个连接固定 20ms 一帧（320 采样 → 160 字节）。
 * ============================================================
 */

import { WebSocketServer, WebSocket } from 'ws';
import { config as defaultConfig } from './config.js';
import { logger } from './logger.js';

const log = logger('ws');

const MAX_TEXT_FRAME = 64 * 1024; // 入站 JSON 帧上限
const MAX_AUDIO_FRAME = 1024; // 入站音频帧上限（正常 160 字节）
const SEND_BACKPRESSURE = 512 * 1024; // 某连接积压超过 512KB 时丢弃音频帧

function cleanName(raw, maxLen) {
  let s = String(raw || '').trim();
  s = s.replace(/[\u0000-\u001f\u007f]/g, '');
  if (!s) s = '访客';
  const chars = [...s];
  if (chars.length > maxLen) s = chars.slice(0, maxLen).join('');
  return s;
}

export class WsHub {
  constructor({ server, store, config = defaultConfig, authorize }) {
    this.store = store;
    this.config = config;
    /** 连接授权回调（人机验证 / 封禁检查）：返回 {ok:true} 或 {ok:false,code} */
    this.authorize = typeof authorize === 'function' ? authorize : () => ({ ok: true });
    /** @type {Map<string, {id:string, conns:Set<any>, voice:Map<number, any>}>} */
    this.rooms = new Map();
    this.nextConnId = 1;
    this.conns = new Set();

    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_TEXT_FRAME,
      perMessageDeflate: false,
    });

    server.on('upgrade', (req, socket, head) => {
      socket.on('error', () => {});
      this.handleUpgrade(req, socket, head);
    });

    // 心跳：清理掉线但没断开 TCP 的连接（手机切网常见）
    this.heartbeatTimer = setInterval(() => {
      for (const conn of this.conns) {
        if (!conn.alive) {
          conn.ws.terminate();
          continue;
        }
        conn.alive = false;
        try {
          conn.ws.ping();
        } catch {
          /* 忽略 */
        }
      }
    }, 25000);
    this.heartbeatTimer.unref?.();
  }

  /* ------------------------------------------------------------------ */
  /* 连接建立                                                            */
  /* ------------------------------------------------------------------ */

  handleUpgrade(req, socket, head) {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }
    if (url.pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    const roomId = url.searchParams.get('room') || '';
    const deviceId = url.searchParams.get('device') || '';
    const name = cleanName(url.searchParams.get('name'), this.config.maxNameLength);

    if (!this.config.roomIdPattern.test(roomId) || !this.config.deviceIdPattern.test(deviceId)) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    // 人机验证 / 封禁拦截（防止绕过页面直接连 WS 拿聊天记录）
    const auth = this.authorize(req);
    if (!auth || !auth.ok) {
      const line = auth && auth.code === 'blocked' ? '403 Forbidden' : '401 Unauthorized';
      socket.write(`HTTP/1.1 ${line}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
      return;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.handleConnection(ws, roomId, deviceId, name);
    });
  }

  handleConnection(ws, roomId, deviceId, name) {
    const room = this.getRoom(roomId, true);
    const conn = {
      id: this.nextConnId++,
      ws,
      roomId,
      deviceId,
      name,
      alive: true,
      voiceConnected: false,
      muted: false,
      msgWindowStart: Date.now(),
      msgWindowCount: 0,
      audioWindowStart: Date.now(),
      audioWindowCount: 0,
      joinedAt: Date.now(),
    };
    if (this.nextConnId > 0x7fffffff) this.nextConnId = 1;

    room.conns.add(conn);
    this.conns.add(conn);

    ws.on('pong', () => {
      conn.alive = true;
    });
    ws.on('message', (data, isBinary) => {
      conn.alive = true;
      if (isBinary) this.onBinary(conn, data);
      else this.onJson(conn, data);
    });
    ws.on('close', () => this.onClose(conn));
    ws.on('error', () => {});
    ws.on('unexpected-response', () => {});

    // 初始化：房间内全部未过期消息 + 语音状态 + 自己的 connId
    this.send(conn, {
      t: 'init',
      roomId,
      you: { connId: conn.id, deviceId, name },
      messages: this.store.getMessages(roomId),
      presence: room.conns.size,
      voice: {
        participants: this.voiceParticipants(room),
        max: this.config.maxVoice,
      },
      limits: {
        ttlDays: this.config.ttlDays,
        maxUploadMb: this.config.maxUploadMb,
        maxTextLength: this.config.maxTextLength,
        maxVoice: this.config.maxVoice,
      },
      now: Date.now(),
    });

    this.broadcastPresence(room);
    log.info('连接加入', { roomId, connId: conn.id, online: room.conns.size });
  }

  onClose(conn) {
    this.conns.delete(conn);
    const room = this.rooms.get(conn.roomId);
    if (!room) return;
    const wasVoice = room.voice.delete(conn.id);
    conn.voiceConnected = false;
    room.conns.delete(conn);

    if (room.conns.size === 0) {
      this.rooms.delete(conn.roomId);
    } else {
      if (wasVoice) this.broadcastVoiceState(room);
      this.broadcastPresence(room);
    }
    log.info('连接离开', { roomId: conn.roomId, connId: conn.id });
  }

  /* ------------------------------------------------------------------ */
  /* JSON 消息处理                                                       */
  /* ------------------------------------------------------------------ */

  onJson(conn, raw) {
    let data;
    try {
      data = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!data || typeof data !== 'object') return;
    const room = this.rooms.get(conn.roomId);
    if (!room) return;

    switch (data.t) {
      case 'ping':
        this.send(conn, { t: 'pong', now: Date.now() });
        break;
      case 'msg':
        this.onMessage(conn, room, data);
        break;
      case 'del':
        this.onDelete(conn, room, data);
        break;
      case 'voice:played':
        this.onVoicePlayed(conn, room, data);
        break;
      case 'voice:join':
        this.onVoiceJoin(conn, room);
        break;
      case 'voice:leave':
        this.onVoiceLeave(conn, room);
        break;
      case 'voice:mute':
        this.onVoiceMute(conn, room, data);
        break;
      default:
        break;
    }
  }

  /** 简单滑动窗口限流：每个连接 10 秒最多 30 条消息 */
  allowMessage(conn) {
    const now = Date.now();
    if (now - conn.msgWindowStart > 10000) {
      conn.msgWindowStart = now;
      conn.msgWindowCount = 0;
    }
    conn.msgWindowCount++;
    return conn.msgWindowCount <= 30;
  }

  onMessage(conn, room, data) {
    if (!this.allowMessage(conn)) {
      this.sendError(conn, 'rate_limited', '发送太快了，请稍后再试');
      return;
    }
    const clientId =
      typeof data.clientId === 'string' && data.clientId.length <= 64
        ? data.clientId
        : undefined;

    if (data.kind === 'text') {
      const text = typeof data.text === 'string' ? data.text.replace(/\u0000/g, '') : '';
      if (!text.trim()) {
        this.sendError(conn, 'bad_message', '消息不能为空', clientId);
        return;
      }
      if ([...text].length > this.config.maxTextLength) {
        this.sendError(conn, 'bad_message', '消息太长了', clientId);
        return;
      }
      const message = {
        id: this.store.newId(),
        roomId: room.id,
        senderId: conn.deviceId,
        senderName: conn.name,
        kind: 'text',
        text,
        ts: Date.now(),
      };
      this.commitMessage(room, message, clientId);
      return;
    }

    if (data.kind === 'image' || data.kind === 'video' || data.kind === 'file' || data.kind === 'voice') {
      const attId = data.attachment?.id;
      if (typeof attId !== 'string') {
        this.sendError(conn, 'bad_message', '附件无效', clientId);
        return;
      }
      // takePending 保证：同一设备、同一房间、1 小时内上传、且只能用一次
      const pending = this.store.takePending(attId, room.id, conn.deviceId);
      if (!pending) {
        this.sendError(conn, 'bad_message', '附件已失效，请重新上传', clientId);
        return;
      }
      const attachment = {
        id: pending.id,
        name: pending.name,
        size: pending.size,
        mime: pending.mime,
        // 以服务端判定的类型为准，不信任客户端传的 kind
        kind: pending.kind,
      };
      if (pending.kind === 'voice') {
        // 语音时长（毫秒）：由客户端上报；上限 10 分钟防止伪造离谱数值
        const d = Number(data.durationMs);
        attachment.durationMs =
          Number.isFinite(d) && d > 0 ? Math.min(Math.round(d), 600000) : 0;
      }
      const message = {
        id: this.store.newId(),
        roomId: room.id,
        senderId: conn.deviceId,
        senderName: conn.name,
        kind: pending.kind,
        ts: Date.now(),
        attachment,
        // 语音消息：记录哪些设备已经听过（未听/已听提示用）
        ...(pending.kind === 'voice' ? { playedBy: [] } : {}),
      };
      this.commitMessage(room, message, clientId);
      return;
    }

    this.sendError(conn, 'bad_message', '不支持的消息类型', clientId);
  }

  async commitMessage(room, message, clientId) {
    try {
      await this.store.addMessage(room.id, message);
    } catch (err) {
      log.error('消息写入失败', { err: String(err) });
      return;
    }
    this.broadcast(room, { t: 'msg', message, ...(clientId ? { clientId } : {}) });
  }

  async onDelete(conn, room, data) {
    const id = typeof data.id === 'string' ? data.id : '';
    if (!this.config.messageIdPattern.test(id)) return;
    const existing = this.store.getMessages(room.id).find((m) => m.id === id);
    if (!existing) return;
    if (existing.senderId !== conn.deviceId) {
      this.sendError(conn, 'forbidden', '只能删除自己的消息');
      return;
    }
    await this.store.deleteMessage(room.id, id);
    this.broadcast(room, { t: 'del', id, by: conn.deviceId });
  }

  /**
   * 语音消息被播放：记录并广播，让发送者看到「已听」
   * 自己发的语音自己播放不算数，直接忽略。
   */
  async onVoicePlayed(conn, room, data) {
    const id = typeof data.id === 'string' ? data.id : '';
    if (!this.config.messageIdPattern.test(id)) return;
    const msg = this.store.getMessages(room.id).find((m) => m.id === id);
    if (!msg || msg.kind !== 'voice') return;
    if (msg.senderId === conn.deviceId) return;

    const updated = await this.store.markVoicePlayed(room.id, id, conn.deviceId);
    if (!updated) return;
    this.broadcast(room, {
      t: 'voice:played',
      id,
      by: conn.deviceId,
      playedBy: updated.playedBy,
    });
  }

  /* ------------------------------------------------------------------ */
  /* 语音（WS 中转）                                                     */
  /* ------------------------------------------------------------------ */

  voiceParticipants(room) {
    return [...room.voice.values()].map((c) => ({
      connId: c.id,
      deviceId: c.deviceId,
      name: c.name,
      muted: !!c.muted,
      joinedAt: c.voiceJoinedAt || c.joinedAt,
    }));
  }

  onVoiceJoin(conn, room) {
    if (conn.voiceConnected) {
      this.send(conn, { t: 'voice:state', participants: this.voiceParticipants(room), max: this.config.maxVoice });
      return;
    }
    if (room.voice.size >= this.config.maxVoice) {
      this.sendError(conn, 'voice_full', `语音房间已满（最多 ${this.config.maxVoice} 人）`);
      return;
    }
    conn.voiceConnected = true;
    conn.muted = false;
    conn.voiceJoinedAt = Date.now();
    room.voice.set(conn.id, conn);
    this.broadcastVoiceState(room);
    log.info('语音加入', { roomId: room.id, connId: conn.id, count: room.voice.size });
  }

  onVoiceLeave(conn, room) {
    if (!room.voice.has(conn.id)) return;
    room.voice.delete(conn.id);
    conn.voiceConnected = false;
    conn.muted = false;
    this.broadcastVoiceState(room);
    log.info('语音离开', { roomId: room.id, connId: conn.id, count: room.voice.size });
  }

  onVoiceMute(conn, room, data) {
    if (!room.voice.has(conn.id)) return;
    conn.muted = data.muted === true;
    this.broadcastVoiceState(room);
  }

  broadcastVoiceState(room) {
    this.broadcast(room, {
      t: 'voice:state',
      participants: this.voiceParticipants(room),
      max: this.config.maxVoice,
    });
  }

  /**
   * 收到客户端 ADPCM 音频帧 → 加上 4 字节 connId 头 → 转发给同房间其它语音成员
   */
  onBinary(conn, data) {
    if (!conn.voiceConnected) return;
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (buf.length === 0 || buf.length > MAX_AUDIO_FRAME) return;

    // 帧率保护：正常 50 帧/秒（20ms 一帧），上限 120 帧/秒
    const now = Date.now();
    if (now - conn.audioWindowStart > 1000) {
      conn.audioWindowStart = now;
      conn.audioWindowCount = 0;
    }
    conn.audioWindowCount++;
    if (conn.audioWindowCount > 120) return;

    const room = this.rooms.get(conn.roomId);
    if (!room || room.voice.size <= 1) return;

    const frame = Buffer.allocUnsafe(4 + buf.length);
    frame.writeUInt32BE(conn.id >>> 0, 0);
    buf.copy(frame, 4);

    for (const peer of room.voice.values()) {
      if (peer.id === conn.id) continue;
      const ws = peer.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN) continue;
      // 慢客户端保护：积压太多就丢帧，避免服务器内存被拖垮
      if (ws.bufferedAmount > SEND_BACKPRESSURE) continue;
      try {
        ws.send(frame, { binary: true });
      } catch {
        /* 忽略单个发送失败 */
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* 工具                                                                */
  /* ------------------------------------------------------------------ */

  getRoom(roomId, create = false) {
    let room = this.rooms.get(roomId);
    if (!room && create) {
      room = { id: roomId, conns: new Set(), voice: new Map() };
      this.rooms.set(roomId, room);
    }
    return room || null;
  }

  send(conn, obj) {
    const ws = conn.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(obj));
    } catch {
      /* 忽略 */
    }
  }

  sendError(conn, code, message, clientId) {
    this.send(conn, { t: 'error', code, message, ...(clientId ? { clientId } : {}) });
  }

  broadcast(room, obj) {
    const text = JSON.stringify(obj);
    for (const conn of room.conns) {
      const ws = conn.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN) continue;
      if (ws.bufferedAmount > 2 * 1024 * 1024) continue;
      try {
        ws.send(text);
      } catch {
        /* 忽略 */
      }
    }
  }

  broadcastPresence(room) {
    this.broadcast(room, { t: 'presence', count: room.conns.size });
  }

  close() {
    clearInterval(this.heartbeatTimer);
    for (const conn of this.conns) {
      try {
        conn.ws.terminate();
      } catch {
        /* 忽略 */
      }
    }
    this.wss.close();
  }
}
