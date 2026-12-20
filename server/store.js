/**
 * ============================================================
 * 存储层（无数据库）
 * ------------------------------------------------------------
 * 结构：
 *   <DATA_DIR>/rooms/<roomId>.json   —— 一个房间一个 JSON，消息数组
 *   <DATA_DIR>/files/<attachmentId>  —— 上传的原始文件（无扩展名）
 *
 * 为什么不用数据库：
 *   纯 Web 临时聊天室，数据量小、生命周期只有 7 天；
 *   JSON + 原子写入足够，零依赖、容易备份，也方便整目录清理。
 *
 * 7 天自动完整删除：
 *   · 每次读写都会过滤过期消息；
 *   · 后台定时任务扫描所有房间，删除过期消息 + 对应文件；
 *   · 空房间的 JSON 文件也一并删除；
 *   · 上传后未发送成消息的孤儿文件超过 1 小时回收；
 *   · 房间为空且无消息时磁盘不留下任何残留。
 * ============================================================
 */

import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { config as defaultConfig } from './config.js';
import { logger } from './logger.js';

const log = logger('store');

export class Store {
  constructor(config = defaultConfig) {
    this.config = config;
    this.roomsDir = path.join(config.dataDir, 'rooms');
    this.filesDir = path.join(config.dataDir, 'files');
    /** @type {Map<string, {id:string, messages:any[]}>} */
    this.rooms = new Map();
    /** 已上传但还没被消息引用的附件 @type {Map<string, any>} */
    this.pending = new Map();
    /** 每个房间的写入队列，避免并发写盘把新旧快照写反 */
    this.writeChains = new Map();
    this.startedAt = Date.now();
  }

  async init() {
    await fsp.mkdir(this.roomsDir, { recursive: true });
    await fsp.mkdir(this.filesDir, { recursive: true });

    let names = [];
    try {
      names = await fsp.readdir(this.roomsDir);
    } catch {
      names = [];
    }

    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const roomId = name.slice(0, -5);
      if (!this.config.roomIdPattern.test(roomId)) continue;
      try {
        const raw = await fsp.readFile(path.join(this.roomsDir, name), 'utf8');
        const data = JSON.parse(raw);
        if (Array.isArray(data?.messages)) {
          this.rooms.set(roomId, { id: roomId, messages: data.messages });
        }
      } catch (err) {
        log.warn('房间文件损坏，已忽略', { roomId, err: String(err) });
      }
    }

    // 启动时先清一次，防止停机期间过期的数据继续占空间
    await this.pruneExpired();
    log.info('存储初始化完成', {
      rooms: this.rooms.size,
      files: await this.countFiles(),
      ttlDays: this.config.ttlDays,
    });
  }

  /* ------------------------------------------------------------------ */
  /* 基础访问                                                            */
  /* ------------------------------------------------------------------ */

  getRoom(roomId, create = false) {
    let room = this.rooms.get(roomId);
    if (!room && create) {
      room = { id: roomId, messages: [] };
      this.rooms.set(roomId, room);
    }
    return room || null;
  }

  getMessages(roomId) {
    const room = this.rooms.get(roomId);
    if (!room) return [];
    // 读的时候也过滤一次，保证返回给客户端的绝不过期
    const cutoff = Date.now() - this.config.ttlMs;
    return room.messages.filter((m) => m.ts >= cutoff);
  }

  roomFile(roomId) {
    return path.join(this.roomsDir, `${roomId}.json`);
  }

  filePath(attachmentId) {
    if (!this.config.attachmentIdPattern.test(attachmentId)) return null;
    return path.join(this.filesDir, attachmentId);
  }

  newId() {
    return randomBytes(12).toString('hex');
  }

  /* ------------------------------------------------------------------ */
  /* 消息写入与删除                                                      */
  /* ------------------------------------------------------------------ */

  async addMessage(roomId, message) {
    const room = this.getRoom(roomId, true);
    room.messages.push(message);

    // 超出单房间上限：丢弃最旧的消息，并删除其附件文件
    while (room.messages.length > this.config.maxRoomMessages) {
      const old = room.messages.shift();
      await this.deleteAttachmentFile(old?.attachment?.id);
    }

    await this.saveRoom(room);
  }

  async deleteMessage(roomId, messageId) {
    const room = this.getRoom(roomId);
    if (!room) return null;
    const idx = room.messages.findIndex((m) => m.id === messageId);
    if (idx < 0) return null;
    const [removed] = room.messages.splice(idx, 1);
    await this.deleteAttachmentFile(removed?.attachment?.id);
    await this.saveRoom(room);
    return removed;
  }

  /**
   * 标记语音消息已被某设备听过
   * ------------------------------------------------------------
   * 语音消息需要一个「已听 / 未听」状态给发送者看：
   *   · 播放端听完后上报，这里记录设备 id；
   *   · 重复上报幂等，只保留最近 50 个设备避免无界增长；
   *   · 状态存在消息 JSON 里，7 天过期时随消息一起清掉。
   * @returns {Promise<object|null>} 更新后的消息；消息不存在或不是语音时返回 null
   */
  async markVoicePlayed(roomId, messageId, deviceId) {
    const room = this.getRoom(roomId);
    if (!room) return null;
    const msg = room.messages.find((m) => m.id === messageId);
    if (!msg || msg.kind !== 'voice') return null;
    if (!Array.isArray(msg.playedBy)) msg.playedBy = [];
    if (msg.playedBy.includes(deviceId)) return msg;
    msg.playedBy.push(deviceId);
    if (msg.playedBy.length > 50) msg.playedBy = msg.playedBy.slice(-50);
    await this.saveRoom(room);
    return msg;
  }

  async saveRoom(room) {
    const prev = this.writeChains.get(room.id) || Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        // 房间可能已被清理删除
        if (!this.rooms.has(room.id)) return;
        const file = this.roomFile(room.id);
        const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
        const body = JSON.stringify({ v: 1, id: room.id, savedAt: Date.now(), messages: room.messages });
        try {
          await fsp.writeFile(tmp, body, 'utf8');
          await fsp.rename(tmp, file);
        } catch (err) {
          await fsp.unlink(tmp).catch(() => {});
          log.warn('保存房间失败', { roomId: room.id, err: String(err) });
        }
      });
    this.writeChains.set(room.id, next);
    await next;
  }

  /* ------------------------------------------------------------------ */
  /* 附件：上传后待发送                                                  */
  /* ------------------------------------------------------------------ */

  addPending(meta) {
    this.pending.set(meta.id, { ...meta, createdAt: Date.now() });
    return meta;
  }

  /** 取走并校验待发送附件（必须同房间、同设备、未过期） */
  takePending(attachmentId, roomId, deviceId) {
    const p = this.pending.get(attachmentId);
    if (!p) return null;
    if (p.roomId !== roomId || p.deviceId !== deviceId) return null;
    if (Date.now() - p.createdAt > this.config.pendingGraceMs) {
      this.pending.delete(attachmentId);
      return null;
    }
    this.pending.delete(attachmentId);
    return p;
  }

  /** 在房间消息里按附件 id 找附件元数据（用于媒体下载） */
  findAttachment(roomId, attachmentId) {
    const room = this.getRoom(roomId);
    if (!room) return null;
    const cutoff = Date.now() - this.config.ttlMs;
    for (let i = room.messages.length - 1; i >= 0; i--) {
      const m = room.messages[i];
      if (m.ts < cutoff) continue;
      if (m.attachment?.id === attachmentId) {
        return { message: m, attachment: m.attachment };
      }
    }
    return null;
  }

  async deleteAttachmentFile(attachmentId) {
    if (!attachmentId) return;
    const file = this.filePath(attachmentId);
    if (!file) return;
    await fsp.unlink(file).catch(() => {});
  }

  /* ------------------------------------------------------------------ */
  /* 定时清理                                                            */
  /* ------------------------------------------------------------------ */

  async pruneExpired() {
    const now = Date.now();
    const cutoff = now - this.config.ttlMs;
    let removedMessages = 0;
    let removedFiles = 0;
    let removedRooms = 0;

    // 1) 先回收过期的待发送附件
    for (const [id, p] of this.pending) {
      if (now - p.createdAt > this.config.pendingGraceMs) {
        this.pending.delete(id);
        await this.deleteAttachmentFile(id);
        removedFiles++;
      }
    }

    // 2) 清理房间里的过期消息
    for (const [roomId, room] of [...this.rooms.entries()]) {
      const kept = [];
      let changed = false;
      for (const m of room.messages) {
        if (m.ts < cutoff) {
          changed = true;
          removedMessages++;
          await this.deleteAttachmentFile(m?.attachment?.id);
          if (m?.attachment?.id) removedFiles++;
        } else {
          kept.push(m);
        }
      }
      if (changed) {
        room.messages = kept;
        if (kept.length === 0) {
          // 空房间：内存和磁盘都不留痕迹
          this.rooms.delete(roomId);
          await fsp.unlink(this.roomFile(roomId)).catch(() => {});
          removedRooms++;
        } else {
          await this.saveRoom(room);
        }
      }
    }

    // 3) 扫描 files 目录，删除孤儿文件与残留临时文件
    const referenced = new Set();
    for (const room of this.rooms.values()) {
      for (const m of room.messages) {
        if (m.attachment?.id) referenced.add(m.attachment.id);
      }
    }
    for (const id of this.pending.keys()) referenced.add(id);

    let fileNames = [];
    try {
      fileNames = await fsp.readdir(this.filesDir);
    } catch {
      fileNames = [];
    }
    for (const name of fileNames) {
      const full = path.join(this.filesDir, name);
      if (name.includes('.tmp') || name.endsWith('.part')) {
        // 临时文件超过 1 小时一定是异常中断留下的
        try {
          const st = await fsp.stat(full);
          if (now - st.mtimeMs > this.config.orphanGraceMs) {
            await fsp.unlink(full).catch(() => {});
            removedFiles++;
          }
        } catch {
          /* 文件可能已被删除 */
        }
        continue;
      }
      if (referenced.has(name)) continue;
      try {
        const st = await fsp.stat(full);
        if (now - st.mtimeMs > this.config.orphanGraceMs) {
          await fsp.unlink(full).catch(() => {});
          removedFiles++;
        }
      } catch {
        /* 忽略 */
      }
    }

    if (removedMessages || removedFiles || removedRooms) {
      log.info('清理过期数据完成', { removedMessages, removedFiles, removedRooms });
    }
    return { removedMessages, removedFiles, removedRooms };
  }

  async countFiles() {
    try {
      return (await fsp.readdir(this.filesDir)).length;
    } catch {
      return 0;
    }
  }

  stats() {
    let messages = 0;
    for (const room of this.rooms.values()) messages += room.messages.length;
    return {
      rooms: this.rooms.size,
      messages,
      pending: this.pending.size,
      startedAt: this.startedAt,
    };
  }
}
