/**
 * ============================================================
 * 服务端配置（全部来自环境变量，有合理默认值）
 * ------------------------------------------------------------
 * 设计原则：
 *   1. 纯 Web 方案不依赖数据库，配置项极少；
 *   2. 所有会写磁盘的路径集中在这里，方便备份/清理；
 *   3. TTL 默认 7 天，可用 MESSAGE_TTL_DAYS 调整。
 * ============================================================
 */

function intEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export const config = {
  /** 只监听本机，对外由 nginx 反代 */
  host: process.env.HOST || '127.0.0.1',
  port: intEnv('PORT', 8787),

  /** 数据目录：房间消息 JSON + 上传文件 */
  dataDir: process.env.DATA_DIR || '/opt/chat-web/data',

  /** 聊天记录与附件的保留时间（默认 7 天，到期整条删除并清掉文件） */
  ttlDays: intEnv('MESSAGE_TTL_DAYS', 7),
  get ttlMs() {
    return this.ttlDays * 24 * 60 * 60 * 1000;
  },

  /** 单文件上传上限（MB），默认 100MB；nginx client_max_body_size 需不小于它 */
  maxUploadMb: intEnv('MAX_UPLOAD_MB', 100),
  get maxUploadBytes() {
    return this.maxUploadMb * 1024 * 1024;
  },

  /** 同一房间同时参与语音的人数上限 */
  maxVoice: intEnv('MAX_VOICE', 8),

  /** 单条文字消息最大长度 */
  maxTextLength: 4000,
  /** 昵称最大长度（按字符数，不是字节） */
  maxNameLength: 24,
  /** 房间内最多保留的消息条数（超出时丢弃最旧的，防止内存/JSON 过大） */
  maxRoomMessages: intEnv('MAX_ROOM_MESSAGES', 3000),
  /** 单个房间的 JSON 文件最大条数同 maxRoomMessages */

  /** 后台清理任务间隔（秒） */
  sweepIntervalMs: intEnv('SWEEP_INTERVAL_SECONDS', 600) * 1000,
  /** 未被任何消息引用的文件，超过这个时间才会被当作孤儿删除 */
  orphanGraceMs: 60 * 60 * 1000,
  /** 已上传但尚未发送成消息的文件，超过这个时间回收 */
  pendingGraceMs: 60 * 60 * 1000,

  /** 房间号：1-32 位字母数字下划线连字符（例如 1、room-2、abc_3） */
  roomIdPattern: /^[A-Za-z0-9_-]{1,32}$/,
  /** 设备随机 id：8-64 位字母数字下划线连字符 */
  deviceIdPattern: /^[A-Za-z0-9_-]{8,64}$/,
  /** 附件 id：24 位小写十六进制 */
  attachmentIdPattern: /^[a-f0-9]{24}$/,
  /** 消息 id：24 位小写十六进制 */
  messageIdPattern: /^[a-f0-9]{24}$/,
};
