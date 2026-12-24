/**
 * ============================================================
 * 纯 Web 临时聊天室 —— 服务端入口
 * ------------------------------------------------------------
 * 提供：
 *   GET  /api/health                 健康检查
 *   GET  /api/config                 前端用到的限制参数（TTL/上传大小/语音上限）
 *   POST /api/rooms/:room/upload     原始二进制上传（不走 multipart，省依赖）
 *   GET  /api/media/:room/:id        媒体/文件下载（支持 Range，视频可拖动）
 *   WS   /ws                         聊天 + 在线状态 + 语音音频中转
 *
 * 静态页面由 nginx 直接托管（web/ 目录），本进程只干 API 与 WS。
 * ============================================================
 */

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { config } from './config.js';
import { Store } from './store.js';
import { WsHub } from './ws-hub.js';
import { Captcha, clientIp } from './captcha.js';
import { logger } from './logger.js';
import { resolveKind, magicMatches, sanitizeFileName, isSafeInlineMime, contentDisposition } from './mime.js';

const log = logger('http');

function json(res, status, body) {
  if (res.writableEnded) return;
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(text);
}

/** 读 JSON 请求体（限制大小，防止大包攻击） */
function readJsonBody(req, limit = 16384) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error('bad_json'));
      }
    });
    req.on('error', reject);
  });
}

/* ------------------------------------------------------------------ */
/* 上传                                                                */
/* ------------------------------------------------------------------ */

async function handleUpload(req, res, roomId, store) {
  if (req.method !== 'POST') {
    return json(res, 405, { ok: false, error: 'method_not_allowed' });
  }

  const deviceId = String(req.headers['x-device-id'] || '');
  if (!config.deviceIdPattern.test(deviceId)) {
    req.resume();
    return json(res, 400, { ok: false, error: 'bad_device' });
  }

  const declaredLength = Number(req.headers['content-length'] || 0);
  if (Number.isFinite(declaredLength) && declaredLength > config.maxUploadBytes) {
    req.resume();
    return json(res, 413, { ok: false, error: 'too_large', message: `文件不能超过 ${config.maxUploadMb}MB` });
  }

  const rawMime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase().slice(0, 100);
  // x-voice: 1 表示「按住说话」录的语音消息，需要内联播放；
  // 普通文件选择器选的音频不带这个头，按文件处理（强制下载）
  const wantVoice = req.headers['x-voice'] === '1';
  const kind = resolveKind(rawMime, { voice: wantVoice });
  const name = sanitizeFileName(req.headers['x-file-name']);

  const id = randomBytes(12).toString('hex');
  const finalPath = store.filePath(id);
  const tmpPath = `${finalPath}.part`;
  let size = 0;

  const limiter = new Transform({
    transform(chunk, _enc, cb) {
      size += chunk.length;
      if (size > config.maxUploadBytes) {
        const err = new Error('too_large');
        err.code = 'TOO_LARGE';
        cb(err);
        return;
      }
      cb(null, chunk);
    },
  });

  try {
    await pipeline(req, limiter, fs.createWriteStream(tmpPath));
  } catch (err) {
    await fsp.unlink(tmpPath).catch(() => {});
    if (err?.code === 'TOO_LARGE') {
      return json(res, 413, { ok: false, error: 'too_large', message: `文件不能超过 ${config.maxUploadMb}MB` });
    }
    log.warn('上传中断', { roomId, err: String(err) });
    return json(res, 400, { ok: false, error: 'upload_failed' });
  }

  if (size === 0) {
    await fsp.unlink(tmpPath).catch(() => {});
    return json(res, 400, { ok: false, error: 'empty_file' });
  }

  // 图片/视频校验文件头，防止伪装类型
  if (kind !== 'file') {
    let head = Buffer.alloc(0);
    try {
      const fh = await fsp.open(tmpPath, 'r');
      const buf = Buffer.alloc(16);
      const { bytesRead } = await fh.read(buf, 0, 16, 0);
      await fh.close();
      head = buf.subarray(0, bytesRead);
    } catch {
      head = Buffer.alloc(0);
    }
    if (!magicMatches(kind, rawMime, head)) {
      await fsp.unlink(tmpPath).catch(() => {});
      return json(res, 400, { ok: false, error: 'bad_file_type', message: '文件内容与类型不符' });
    }
  }

  await fsp.rename(tmpPath, finalPath);

  const meta = {
    id,
    roomId,
    deviceId,
    kind,
    mime: kind === 'file' ? 'application/octet-stream' : rawMime,
    name,
    size,
  };
  store.addPending(meta);

  return json(res, 200, {
    ok: true,
    attachment: { id: meta.id, kind: meta.kind, name: meta.name, size: meta.size, mime: meta.mime },
  });
}

/* ------------------------------------------------------------------ */
/* 媒体读取                                                            */
/* ------------------------------------------------------------------ */

async function serveMedia(req, res, roomId, attachmentId, url, store) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return json(res, 405, { ok: false, error: 'method_not_allowed' });
  }
  if (!config.roomIdPattern.test(roomId) || !config.attachmentIdPattern.test(attachmentId)) {
    return json(res, 404, { ok: false, error: 'not_found' });
  }
  const found = store.findAttachment(roomId, attachmentId);
  if (!found) {
    return json(res, 404, { ok: false, error: 'not_found' });
  }
  const file = store.filePath(attachmentId);
  let stat;
  try {
    stat = await fsp.stat(file);
  } catch {
    return json(res, 404, { ok: false, error: 'not_found' });
  }
  if (!stat.isFile()) return json(res, 404, { ok: false, error: 'not_found' });

  const { attachment } = found;
  const kind = attachment.kind;
  const forceDownload = url.searchParams.get('download') === '1' || kind === 'file';
  const mime = isSafeInlineMime(kind, attachment.mime) ? attachment.mime : 'application/octet-stream';

  const headers = {
    'Content-Type': mime,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, max-age=3600',
    'Accept-Ranges': 'bytes',
    'Content-Disposition': contentDisposition(attachment.name || 'file', forceDownload),
  };

  let start = 0;
  let end = stat.size - 1;
  let status = 200;

  const rangeHeader = req.headers.range;
  if (typeof rangeHeader === 'string' && rangeHeader.startsWith('bytes=')) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (m) {
      const [, s, e] = m;
      if (s === '' && e !== '') {
        // 后缀范围：最后 N 字节
        const suffix = Number(e);
        if (Number.isFinite(suffix) && suffix > 0) {
          start = Math.max(0, stat.size - suffix);
          end = stat.size - 1;
          status = 206;
        }
      } else if (s !== '') {
        start = Number(s);
        end = e === '' ? stat.size - 1 : Number(e);
        if (Number.isFinite(start) && Number.isFinite(end) && start <= end && start < stat.size) {
          end = Math.min(end, stat.size - 1);
          status = 206;
        } else {
          res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
          res.end();
          return;
        }
      }
    }
  }

  headers['Content-Length'] = end >= start ? end - start + 1 : 0;
  if (status === 206) {
    headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
  }
  res.writeHead(status, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  pipeline(fs.createReadStream(file, { start, end }), res).catch(() => {
    /* 客户端中途断开（拖动视频）属正常，忽略 */
  });
}

/* ------------------------------------------------------------------ */
/* 启动                                                                */
/* ------------------------------------------------------------------ */

const store = new Store(config);
const captcha = new Captcha({
  dataDir: config.dataDir,
  enabled: process.env.CAPTCHA_ENABLED !== '0',
});

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = url.pathname;

    /* ---------------- 人机验证（公开接口，但受封禁限制） ---------------- */
    if (pathname === '/api/captcha/status' && req.method === 'GET') {
      return json(res, 200, { ok: true, ...captcha.statusFor(req) });
    }

    if (pathname === '/api/captcha/challenge' && req.method === 'POST') {
      req.resume();
      const r = captcha.createChallenge(clientIp(req));
      return json(res, r.ok ? 200 : 403, r);
    }

    if (pathname === '/api/captcha/verify' && req.method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return json(res, 400, { ok: false, code: 'bad_request' });
      }
      const r = captcha.verify(
        clientIp(req),
        String(body.challengeId || ''),
        String(body.answerId || ''),
        // 反自动化：前端记录的交互次数（点击/触摸/按键），纯 HTTP 脚本拿不到
        { interactions: Number(body.interactions) },
      );
      if (r.ok && r.cookie) {
        captcha.attachCookie(req, res, r.cookie);
        return json(res, 200, { ok: true });
      }
      return json(res, r.code === 'blocked' ? 403 : 400, r);
    }

    /* ---------------- 鉴权：其它 API 需已验证且未被封禁 ---------------- */
    if (
      pathname.startsWith('/api/') &&
      pathname !== '/api/health' &&
      pathname !== '/api/config'
    ) {
      const st = captcha.statusFor(req);
      if (st.blocked) {
        return json(res, 403, {
          ok: false,
          error: 'blocked',
          blockedUntil: st.blockedUntil,
          retryAfterSeconds: st.retryAfterSeconds,
        });
      }
      if (!st.verified) {
        return json(res, 401, { ok: false, error: 'captcha_required' });
      }
    }

    if (pathname === '/api/health' && req.method === 'GET') {
      const stats = store.stats();
      return json(res, 200, {
        ok: true,
        uptimeSeconds: Math.round(process.uptime()),
        ...stats,
        ttlDays: config.ttlDays,
        maxVoice: config.maxVoice,
      });
    }

    if (pathname === '/api/config' && req.method === 'GET') {
      return json(res, 200, {
        ok: true,
        ttlDays: config.ttlDays,
        maxUploadMb: config.maxUploadMb,
        maxVoice: config.maxVoice,
        maxTextLength: config.maxTextLength,
      });
    }

    const uploadMatch = /^\/api\/rooms\/([A-Za-z0-9_-]{1,32})\/upload$/.exec(pathname);
    if (uploadMatch) {
      return await handleUpload(req, res, uploadMatch[1], store);
    }

    const mediaMatch = /^\/api\/media\/([A-Za-z0-9_-]{1,32})\/([a-f0-9]{24})$/.exec(pathname);
    if (mediaMatch) {
      return await serveMedia(req, res, mediaMatch[1], mediaMatch[2], url, store);
    }

    return json(res, 404, { ok: false, error: 'not_found' });
  } catch (err) {
    log.error('请求处理异常', { err: String(err), url: req.url });
    if (!res.headersSent) return json(res, 500, { ok: false, error: 'internal_error' });
    res.destroy();
  }
});

const hub = new WsHub({
  server,
  store,
  config,
  /** WS 同样要求通过人机验证且未被封禁，防止绕过页面直连 */
  authorize: (req) => {
    const st = captcha.statusFor(req);
    if (st.blocked) return { ok: false, code: 'blocked' };
    if (!st.verified) return { ok: false, code: 'captcha_required' };
    return { ok: true };
  },
});

let sweepTimer = null;

async function start() {
  await captcha.init();
  await store.init();
  server.listen(config.port, config.host, () => {
    log.info('服务已启动', {
      host: config.host,
      port: config.port,
      dataDir: config.dataDir,
      ttlDays: config.ttlDays,
      maxUploadMb: config.maxUploadMb,
      maxVoice: config.maxVoice,
      captcha: captcha.enabled,
    });
  });

  sweepTimer = setInterval(() => {
    store.pruneExpired().catch((err) => log.error('定时清理失败', { err: String(err) }));
  }, config.sweepIntervalMs);
  sweepTimer.unref?.();
}

function shutdown(signal) {
  log.info('收到退出信号，开始关闭', { signal });
  if (sweepTimer) clearInterval(sweepTimer);
  try {
    hub.close();
  } catch {
    /* 忽略 */
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (err) => log.error('未处理的异步错误', { err: String(err) }));

start().catch((err) => {
  log.error('启动失败', { err: String(err) });
  process.exit(1);
});
