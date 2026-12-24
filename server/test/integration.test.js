import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.resolve(__dirname, '..');

async function startServer() {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'chat-it-'));
  const port = 18800 + Math.floor(Math.random() * 800);
  const child = spawn(process.execPath, ['index.js'], {
    cwd: serverDir,
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      MESSAGE_TTL_DAYS: '7',
      MAX_UPLOAD_MB: '5',
      SWEEP_INTERVAL_SECONDS: '9999',
      // 本文件测试的是消息/语音/上传逻辑本身，人机验证由 captcha 测试单独覆盖
      CAPTCHA_ENABLED: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) {
        ready = true;
        break;
      }
    } catch {
      /* 等待启动 */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!ready) {
    child.kill('SIGKILL');
    throw new Error('测试服务启动失败');
  }
  return {
    base,
    port,
    dataDir,
    async stop() {
      child.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 300));
      try {
        child.kill('SIGKILL');
      } catch {
        /* 已退出 */
      }
      await fsp.rm(dataDir, { recursive: true, force: true });
    },
  };
}

function connect(port, room, device, name) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws?room=${encodeURIComponent(room)}&device=${encodeURIComponent(device)}&name=${encodeURIComponent(name)}`,
    );
    const inbox = [];
    const waiters = [];
    ws.on('message', (data, isBinary) => {
      const item = isBinary ? { binary: true, data: Buffer.from(data) } : { binary: false, data: JSON.parse(data.toString()) };
      const idx = waiters.findIndex((w) => w.pred(item));
      if (idx >= 0) {
        const [w] = waiters.splice(idx, 1);
        clearTimeout(w.timer);
        w.resolve(item);
      } else {
        inbox.push(item);
      }
    });
    ws.on('open', () => {
      resolve({
        ws,
        inbox,
        next(pred, timeout = 3000) {
          const idx = inbox.findIndex(pred);
          if (idx >= 0) return Promise.resolve(inbox.splice(idx, 1)[0]);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              const i = waiters.findIndex((w) => w.resolve === res);
              if (i >= 0) waiters.splice(i, 1);
              rej(new Error('等待 WS 消息超时'));
            }, timeout);
            waiters.push({ pred, resolve: res, timer });
          });
        },
        send(obj) {
          ws.send(JSON.stringify(obj));
        },
        sendBinary(buf) {
          ws.send(buf, { binary: true });
        },
        close() {
          try {
            ws.close();
          } catch {
            /* 忽略 */
          }
        },
      });
    });
    ws.on('error', reject);
  });
}

test('端到端：进房/文字/上传图片/媒体读取/撤回/语音中转', async () => {
  const srv = await startServer();
  const A = await connect(srv.port, '1', 'device_aaaa1111', '甲');
  const B = await connect(srv.port, '1', 'device_bbbb2222', '乙');
  try {
    const initA = (await A.next((m) => !m.binary && m.data.t === 'init')).data;
    const initB = (await B.next((m) => !m.binary && m.data.t === 'init')).data;
    assert.equal(initA.roomId, '1');
    assert.equal(initA.limits.ttlDays, 7);
    assert.ok(initA.you.connId > 0);
    assert.equal(initA.you.deviceId, 'device_aaaa1111');
    assert.notEqual(initA.you.connId, initB.you.connId);

    // 1) 文字消息广播
    A.send({ t: 'msg', clientId: 'c1', kind: 'text', text: '你好，世界' });
    const gotB = (await B.next((m) => !m.binary && m.data.t === 'msg')).data;
    const gotA = (await A.next((m) => !m.binary && m.data.t === 'msg')).data;
    assert.equal(gotB.message.text, '你好，世界');
    assert.equal(gotB.message.kind, 'text');
    assert.equal(gotB.message.senderName, '甲');
    assert.equal(gotA.clientId, 'c1');
    assert.equal(gotA.message.id, gotB.message.id);

    // 2) 上传图片（PNG 魔数）
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('fake-png-body'),
    ]);
    const upRes = await fetch(`${srv.base}/api/rooms/1/upload`, {
      method: 'POST',
      headers: {
        'x-device-id': 'device_aaaa1111',
        'x-file-name': encodeURIComponent('测试图片.png'),
        'content-type': 'image/png',
      },
      body: png,
    });
    assert.equal(upRes.status, 200);
    const up = await upRes.json();
    assert.equal(up.ok, true);
    assert.equal(up.attachment.kind, 'image');
    assert.equal(up.attachment.name, '测试图片.png');
    assert.equal(up.attachment.size, png.length);

    // 3) 发送图片消息
    A.send({ t: 'msg', clientId: 'c2', kind: 'image', attachment: { id: up.attachment.id } });
    const imgB = (await B.next((m) => !m.binary && m.data.t === 'msg' && m.data.message.kind === 'image')).data;
    assert.equal(imgB.message.attachment.id, up.attachment.id);
    assert.equal(imgB.message.attachment.name, '测试图片.png');

    // 4) 读取媒体 + Range
    const mediaUrl = `${srv.base}/api/media/1/${up.attachment.id}`;
    const full = await fetch(mediaUrl);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('content-type'), 'image/png');
    assert.equal(Buffer.from(await full.arrayBuffer()).length, png.length);
    const ranged = await fetch(mediaUrl, { headers: { range: 'bytes=0-3' } });
    assert.equal(ranged.status, 206);
    assert.deepEqual(Buffer.from(await ranged.arrayBuffer()), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    // 5) 魔数不符的文件被拒
    const badRes = await fetch(`${srv.base}/api/rooms/1/upload`, {
      method: 'POST',
      headers: {
        'x-device-id': 'device_aaaa1111',
        'x-file-name': 'evil.png',
        'content-type': 'image/png',
      },
      body: Buffer.from('<html>not png</html>'),
    });
    assert.equal(badRes.status, 400);

    // 6) 普通文件上传 + 强制下载
    const fileRes = await fetch(`${srv.base}/api/rooms/1/upload`, {
      method: 'POST',
      headers: {
        'x-device-id': 'device_aaaa1111',
        'x-file-name': encodeURIComponent('资料.txt'),
        'content-type': 'text/plain',
      },
      body: Buffer.from('hello file'),
    });
    const fileUp = await fileRes.json();
    assert.equal(fileUp.attachment.kind, 'file');
    A.send({ t: 'msg', clientId: 'c3', kind: 'file', attachment: { id: fileUp.attachment.id } });
    const fileMsg = (await B.next((m) => !m.binary && m.data.t === 'msg' && m.data.message.kind === 'file')).data;
    const dl = await fetch(`${srv.base}/api/media/1/${fileUp.attachment.id}`);
    assert.equal(dl.status, 200);
    assert.match(dl.headers.get('content-disposition') || '', /attachment/);
    assert.equal(Buffer.from(await dl.arrayBuffer()).toString(), 'hello file');

    // 7) 撤回自己的消息：所有人收到 del，文件立即删除
    A.send({ t: 'del', id: imgB.message.id });
    const delB = (await B.next((m) => !m.binary && m.data.t === 'del')).data;
    assert.equal(delB.id, imgB.message.id);
    const afterDel = await fetch(mediaUrl);
    assert.equal(afterDel.status, 404);

    // 8) 别人不能撤回 A 的消息
    B.send({ t: 'del', id: gotB.message.id });
    const errB = (await B.next((m) => !m.binary && m.data.t === 'error')).data;
    assert.equal(errB.code, 'forbidden');

    // 9) 语音：加入 → 状态同步 → 音频帧中转（带 connId 头）
    A.send({ t: 'voice:join' });
    const state1 = (await A.next((m) => !m.binary && m.data.t === 'voice:state' && m.data.participants.length === 1)).data;
    assert.equal(state1.participants[0].connId, initA.you.connId);

    B.send({ t: 'voice:join' });
    const state2 = (await B.next((m) => !m.binary && m.data.t === 'voice:state' && m.data.participants.length === 2)).data;
    assert.equal(state2.participants.length, 2);
    await A.next((m) => !m.binary && m.data.t === 'voice:state' && m.data.participants.length === 2);

    const frame = Buffer.from([0xaa, 0xbb, 0xcc, 0xdd]);
    A.sendBinary(frame);
    const audio = await B.next((m) => m.binary);
    assert.equal(audio.data.readUInt32BE(0), initA.you.connId);
    assert.deepEqual(audio.data.subarray(4), frame);

    // A 不应该收到自己的音频
    await assert.rejects(A.next((m) => m.binary, 400));

    // 静音状态广播
    A.send({ t: 'voice:mute', muted: true });
    const mutedState = await B.next(
      (m) => !m.binary && m.data.t === 'voice:state' && m.data.participants.some((p) => p.muted),
    );
    assert.ok(mutedState);

    // 离开语音
    A.send({ t: 'voice:leave' });
    const leftState = await B.next(
      (m) =>
        !m.binary &&
        m.data.t === 'voice:state' &&
        m.data.participants.length === 1 &&
        m.data.participants[0].connId === initB.you.connId,
    );
    assert.equal(leftState.data.participants[0].connId, initB.you.connId);
  } finally {
    A.close();
    B.close();
    await srv.stop();
  }
});

test('房间号非法时 WS 握手被拒绝', async () => {
  const srv = await startServer();
  try {
    await assert.rejects(
      connect(srv.port, 'bad room!', 'device_aaaa1111', '甲'),
      /400|Unexpected server response/,
    );
  } finally {
    await srv.stop();
  }
});
