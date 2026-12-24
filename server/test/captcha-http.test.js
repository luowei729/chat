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
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'chat-cap-http-'));
  const port = 19000 + Math.floor(Math.random() * 800);
  const child = spawn(process.execPath, ['index.js'], {
    cwd: serverDir,
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      MESSAGE_TTL_DAYS: '7',
      MAX_UPLOAD_MB: '5',
      SWEEP_INTERVAL_SECONDS: '9999',
      CAPTCHA_ENABLED: '1',
      CAPTCHA_SECRET: 'test-secret-for-captcha-http-suite-123456',
      // 把人类时延门槛降到 150ms，测试需要等这么一会儿再提交
      CAPTCHA_MIN_SOLVE_MS: '150',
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tryWs(port) {
  return new Promise((resolve) => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws?room=1&device=device_cccc3333&name=tester`,
    );
    ws.on('open', () => {
      ws.close();
      resolve({ opened: true });
    });
    ws.on('error', (err) => resolve({ opened: false, message: err.message }));
  });
}

test('未通过验证时：API 与 WS 均被拒绝，challenge 可用', async () => {
  const srv = await startServer();
  try {
    // 1) status 返回未验证
    const st = await (await fetch(`${srv.base}/api/captcha/status`)).json();
    assert.equal(st.ok, true);
    assert.equal(st.verified, false);
    assert.equal(st.blocked, false);

    // 2) 上传、媒体接口未验证 → 401
    const up = await fetch(`${srv.base}/api/rooms/1/upload`, {
      method: 'POST',
      headers: {
        'x-device-id': 'device_cccc3333',
        'x-file-name': 'a.txt',
        'content-type': 'text/plain',
      },
      body: Buffer.from('hello'),
    });
    assert.equal(up.status, 401);
    const upBody = await up.json();
    assert.equal(upBody.error, 'captcha_required');

    const media = await fetch(`${srv.base}/api/media/1/${'a'.repeat(24)}`);
    assert.equal(media.status, 401);

    // 3) WS 握手被拒绝（401）
    const wsRes = await tryWs(srv.port);
    assert.equal(wsRes.opened, false);
    assert.match(wsRes.message, /401|Unexpected server response/);

    // 4) challenge 可以获取，9 个选项
    const chRes = await fetch(`${srv.base}/api/captcha/challenge`, { method: 'POST' });
    assert.equal(chRes.status, 200);
    const ch = await chRes.json();
    assert.equal(ch.ok, true);
    assert.equal(ch.options.length, 9);
    assert.match(ch.prompt, /请选出数字 \d 的动态图/);

    // 5) 立即提交（过快）→ too_fast，不消耗挑战、不计入错误次数
    const fast = await fetch(`${srv.base}/api/captcha/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challengeId: ch.challengeId, answerId: 'x', interactions: 3 }),
    });
    const fastBody = await fast.json();
    assert.equal(fastBody.code, 'too_fast');

    // 6) 无交互提交（纯脚本）→ no_interaction
    await sleep(200);
    const noInter = await fetch(`${srv.base}/api/captcha/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challengeId: ch.challengeId, answerId: 'x' }),
    });
    const noInterBody = await noInter.json();
    assert.equal(noInterBody.code, 'no_interaction');

    // 7) 带交互且等够时间后提交错误答案：wrong
    const bad = await fetch(`${srv.base}/api/captcha/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challengeId: ch.challengeId, answerId: 'not-the-answer', interactions: 2 }),
    });
    assert.equal(bad.status, 400);
    const badBody = await bad.json();
    assert.equal(badBody.ok, false);
    assert.equal(badBody.code, 'wrong');
    assert.equal(badBody.fails, 1);
  } finally {
    await srv.stop();
  }
});

test('阶梯封禁：错 2 次 → 封 3 分钟（403 blocked）', async () => {
  const srv = await startServer();
  try {
    const xff = { 'x-forwarded-for': '198.51.100.77' };
    for (let i = 1; i <= 2; i++) {
      const ch = await (
        await fetch(`${srv.base}/api/captcha/challenge`, { method: 'POST', headers: xff })
      ).json();
      assert.equal(ch.ok, true);
      await sleep(200);
      const res = await fetch(`${srv.base}/api/captcha/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...xff },
        body: JSON.stringify({ challengeId: ch.challengeId, answerId: 'wrong', interactions: 1 }),
      });
      const body = await res.json();
      if (i < 2) {
        assert.equal(body.code, 'wrong');
      } else {
        assert.equal(res.status, 403);
        assert.equal(body.code, 'blocked');
        assert.equal(body.permanent, false);
        assert.ok(body.blockedUntil > Date.now() + 2 * 60 * 1000);
      }
    }

    // 封禁期间：challenge 403 blocked，status 显示 blocked
    const chRes = await fetch(`${srv.base}/api/captcha/challenge`, {
      method: 'POST',
      headers: xff,
    });
    assert.equal(chRes.status, 403);
    const chBody = await chRes.json();
    assert.equal(chBody.code, 'blocked');

    const st = await (
      await fetch(`${srv.base}/api/captcha/status`, { headers: xff })
    ).json();
    assert.equal(st.blocked, true);
    assert.ok(st.retryAfterSeconds > 0 && st.retryAfterSeconds <= 180);
  } finally {
    await srv.stop();
  }
});
