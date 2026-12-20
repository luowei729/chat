/**
 * ============================================================
 * 文件类型判断与魔数校验
 * ------------------------------------------------------------
 * 为什么必须校验魔数：
 *   浏览器上传时 Content-Type 是客户端控制的，
 *   只信它的话，攻击者可以把 HTML/JS 伪装成 image/png 上传，
 *   再诱导别人打开链接 —— 虽然我们用 nosniff + attachment 兜底，
 *   但第一道防线应该在入库时就把类型不符的文件拒掉。
 *
 * 白名单策略：
 *   只允许常见的图片/视频格式；其它一律按「文件」存储并强制下载。
 *   SVG 被刻意排除：它本质是 XML，内嵌脚本可造成 XSS。
 * ============================================================
 */

const IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/avif',
]);

const VIDEO_MIMES = new Set([
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/ogg',
]);

/**
 * 语音消息（按住说话）允许的音频格式。
 * MediaRecorder 各浏览器输出的差异：
 *   Chrome / Android / Edge → audio/webm (opus)
 *   Safari / iOS            → audio/mp4 (aac)
 *   Firefox                 → audio/ogg (opus)
 */
export const AUDIO_MIMES = new Set([
  'audio/webm',
  'audio/mp4',
  'audio/x-m4a',
  'audio/m4a',
  'audio/ogg',
  'audio/mpeg',
  'audio/aac',
  'audio/wav',
]);

/**
 * 音频默认按「文件」处理（强制下载），只有请求头 x-voice: 1 时才当语音消息内联播放。
 * 为什么要区分：用户通过「文件」按钮发的 mp3 可能是一首音乐，
 * 当成 60 秒上限的语音条反而不方便；而「按住说话录的」才是语音消息。
 */
export function resolveKind(mime, opts = {}) {
  if (opts.voice === true && AUDIO_MIMES.has(mime)) return 'voice';
  if (IMAGE_MIMES.has(mime)) return 'image';
  if (VIDEO_MIMES.has(mime)) return 'video';
  return 'file';
}

export function isSafeInlineMime(kind, mime) {
  if (kind === 'image') return IMAGE_MIMES.has(mime);
  if (kind === 'video') return VIDEO_MIMES.has(mime);
  if (kind === 'voice') return AUDIO_MIMES.has(mime);
  return false;
}

/**
 * 校验文件头是否与声明的类型一致
 * @param {'image'|'video'|'file'} kind
 * @param {string} mime
 * @param {Buffer} b 文件前 16 字节
 */
export function magicMatches(kind, mime, b) {
  if (kind === 'file') return true;
  if (kind === 'voice') {
    switch (mime) {
      case 'audio/webm':
        // EBML / Matroska 头
        return b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3;
      case 'audio/mp4':
      case 'audio/x-m4a':
      case 'audio/m4a':
        // MP4/M4A 的 ftyp 盒子固定在第 4-8 字节
        return b.length >= 8 && b.toString('latin1', 4, 8) === 'ftyp';
      case 'audio/ogg':
        return b.length >= 4 && b.toString('latin1', 0, 4) === 'OggS';
      case 'audio/mpeg':
        // ID3 标签 或 帧同步 0xFFE?
        if (b.length >= 3 && b.toString('latin1', 0, 3) === 'ID3') return true;
        return b.length >= 2 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0;
      case 'audio/aac':
        // ADTS 同步字 0xFFF
        return b.length >= 2 && b[0] === 0xff && (b[1] & 0xf6) === 0xf0;
      case 'audio/wav':
        return (
          b.length >= 12 &&
          b.toString('latin1', 0, 4) === 'RIFF' &&
          b.toString('latin1', 8, 12) === 'WAVE'
        );
      default:
        return false;
    }
  }
  if (kind === 'image') {
    switch (mime) {
      case 'image/jpeg':
        return b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
      case 'image/png':
        return b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
      case 'image/gif':
        return b.length >= 3 && b.toString('latin1', 0, 3) === 'GIF';
      case 'image/webp':
        return (
          b.length >= 12 &&
          b.toString('latin1', 0, 4) === 'RIFF' &&
          b.toString('latin1', 8, 12) === 'WEBP'
        );
      case 'image/bmp':
        return b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d;
      case 'image/avif':
        return (
          b.length >= 12 &&
          b.toString('latin1', 4, 8) === 'ftyp' &&
          /avif|avis/.test(b.toString('latin1', 8, 16))
        );
      default:
        return false;
    }
  }
  if (kind === 'video') {
    switch (mime) {
      case 'video/mp4':
      case 'video/quicktime':
        // MP4/MOV 的 ftyp 盒子固定在第 4-8 字节
        return b.length >= 8 && b.toString('latin1', 4, 8) === 'ftyp';
      case 'video/webm':
        return (
          b.length >= 4 &&
          b[0] === 0x1a &&
          b[1] === 0x45 &&
          b[2] === 0xdf &&
          b[3] === 0xa3
        );
      case 'video/ogg':
        return b.length >= 4 && b.toString('latin1', 0, 4) === 'OggS';
      default:
        return false;
    }
  }
  return false;
}

/** 清理文件名：去控制字符、路径分隔符，限制长度 */
export function sanitizeFileName(raw) {
  let name = '';
  try {
    name = decodeURIComponent(raw || '');
  } catch {
    name = String(raw || '');
  }
  // 取最后一段，防止 ../ 之类
  name = name.split(/[\\/]/).pop() || '';
  name = name.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!name) name = 'file';
  // 按字符截断（保留扩展名更难，直接截断即可）
  const chars = [...name];
  if (chars.length > 160) {
    const ext = name.includes('.') ? name.slice(name.lastIndexOf('.')) : '';
    const base = chars.slice(0, 160 - [...ext].length).join('');
    name = base + ext;
  }
  return name;
}

/** Content-Disposition 头：同时给 ASCII 回退名与 RFC 5987 UTF-8 名 */
export function contentDisposition(name, download) {
  const type = download ? 'attachment' : 'inline';
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) =>
    '%' + c.charCodeAt(0).toString(16).toUpperCase(),
  );
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
