/**
 * HTTP 接口封装：配置获取、文件上传、媒体地址
 */

export async function fetchConfig() {
  const res = await fetch('/api/config', { cache: 'no-store' });
  if (!res.ok) throw new Error('读取配置失败');
  const data = await res.json();
  if (!data || !data.ok) throw new Error('配置异常');
  return data;
}

export function mediaUrl(roomId, attachmentId, download = false) {
  return `/api/media/${encodeURIComponent(roomId)}/${attachmentId}${download ? '?download=1' : ''}`;
}

/**
 * 上传文件（原始二进制流，不走 multipart）
 * ------------------------------------------------------------
 * 为什么不用 FormData：
 *   服务端就不用引 multipart 解析库；文档直传还能拿到精确进度。
 *   文件名走 X-File-Name（URL 编码，支持中文），类型走 Content-Type。
 *
 * @returns {Promise<{id:string,kind:string,name:string,size:number,mime:string}>}
 */
export function uploadFile({ roomId, deviceId, file, onProgress, extraHeaders }) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/rooms/${encodeURIComponent(roomId)}/upload`);
    xhr.setRequestHeader('x-device-id', deviceId);
    xhr.setRequestHeader('x-file-name', encodeURIComponent(file.name || 'file'));
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
    // 语音消息需要 x-voice: 1，服务端据此区分「内联播放的语音」与「普通音频文件」
    if (extraHeaders) {
      for (const [k, v] of Object.entries(extraHeaders)) xhr.setRequestHeader(k, String(v));
    }
    xhr.responseType = 'json';
    xhr.timeout = 10 * 60 * 1000;

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && typeof onProgress === 'function') {
        onProgress(Math.min(1, ev.loaded / ev.total));
      }
    };

    xhr.onload = () => {
      const data = xhr.response;
      if (xhr.status >= 200 && xhr.status < 300 && data && data.ok && data.attachment) {
        resolve(data.attachment);
      } else {
        const err = new Error(data?.message || data?.error || `上传失败（${xhr.status}）`);
        err.code = data?.error;
        err.status = xhr.status;
        reject(err);
      }
    };
    xhr.onerror = () => reject(new Error('网络异常，上传失败'));
    xhr.ontimeout = () => reject(new Error('上传超时'));
    xhr.onabort = () => reject(new Error('已取消上传'));

    xhr.send(file);
  });
}
