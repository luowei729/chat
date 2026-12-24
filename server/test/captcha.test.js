import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { Captcha, CAPTCHA_CONSTANTS, COOKIE_NAME, DIGITS } from '../captcha.js';

const BASE = 1_700_000_000_000;

async function makeCaptcha() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'chat-cap-'));
  const clock = { now: BASE };
  const cap = new Captcha({ dataDir: dir, now: () => clock.now });
  await cap.init();
  return { cap, clock, dir };
}

/** 从内部挑战表取正确答案（模拟「用户看懂了图」） */
function answerOf(cap, challengeId) {
  const ch = cap.challenges.get(challengeId);
  assert.ok(ch, '挑战应当存在');
  return ch.answerId;
}

/** 造一个带 cookie 的请求对象（仅需 headers） */
function reqWithCookie(cookie) {
  return { headers: { cookie, 'x-forwarded-for': '203.0.113.5' } };
}

test('数字库 0-9 齐全且标签正确', () => {
  assert.equal(DIGITS.length, 10);
  const keys = DIGITS.map((d) => d.key);
  for (let i = 0; i <= 9; i++) assert.ok(keys.includes(String(i)));
  for (const d of DIGITS) {
    assert.ok(Array.isArray(d.prims) && d.prims.length > 0);
    for (const p of d.prims) {
      assert.equal(p.t, 'stroke');
      assert.ok(p.w > 0.05 && p.w < 0.25);
      assert.ok(Array.isArray(p.pts) && p.pts.length >= 2);
      for (const [x, y] of p.pts) assert.ok(x >= 0 && x <= 1 && y >= 0 && y <= 1);
    }
  }
});

test('挑战生成：9 个选项、不含数字字段、选项 id 唯一、提示含目标数字', async () => {
  const { cap } = await makeCaptcha();
  const r = cap.createChallenge('1.1.1.1');
  assert.equal(r.ok, true);
  assert.equal(r.options.length, 9);
  assert.match(r.prompt, /^请选出数字 \d 的动态图$/);
  const ids = new Set(r.options.map((o) => o.id));
  assert.equal(ids.size, 9);
  // 下发给前端的数据不能带数字语义名称，否则脚本直接对号入座
  for (const o of r.options) {
    assert.ok(Array.isArray(o.prims) && o.prims.length > 0);
    assert.equal(o.label, undefined);
    assert.equal(o.digit, undefined);
    assert.equal(o.key, undefined);
  }
  // 9 张图对应不同数字（不重复）
  const shapes = r.options.map((o) => JSON.stringify(o.prims));
  assert.equal(new Set(shapes).size, 9);
  void CAPTCHA_CONSTANTS;
});

test('同一形状两次生成坐标不同（随机镜像/缩放/旋转/平移）', async () => {
  const { cap } = await makeCaptcha();
  const a = cap.createChallenge('1.1.1.1').options;
  const b = cap.createChallenge('1.1.1.1').options;
  const pa = JSON.stringify(a.map((o) => o.prims));
  const pb = JSON.stringify(b.map((o) => o.prims));
  assert.notEqual(pa, pb);
});

test('答对：签发 30 天 Cookie，verified 为 true', async () => {
  const { cap, clock } = await makeCaptcha();
  const ch = cap.createChallenge('1.1.1.1');
  const answer = answerOf(cap, ch.challengeId);

  const r = cap.verify('1.1.1.1', ch.challengeId, answer);
  assert.equal(r.ok, true);
  assert.ok(typeof r.cookie === 'string' && r.cookie.includes('.'));

  const req = reqWithCookie(`${COOKIE_NAME}=${r.cookie}`);
  assert.equal(cap.isVerified(req), true);
  const st = cap.statusFor(req);
  assert.equal(st.verified, true);
  assert.equal(st.blocked, false);

  // 29 天后仍然有效
  clock.now = BASE + 29 * 86400 * 1000;
  assert.equal(cap.isVerified(req), true);
  // 31 天后过期
  clock.now = BASE + 31 * 86400 * 1000;
  assert.equal(cap.isVerified(req), false);
});

test('伪造 / 篡改 Cookie 无效', async () => {
  const { cap } = await makeCaptcha();
  const ch = cap.createChallenge('1.1.1.1');
  const cookie = cap.verify('1.1.1.1', ch.challengeId, answerOf(cap, ch.challengeId)).cookie;
  const [payload, sig] = cookie.split('.');
  const tampered = `${payload.slice(0, -2)}xx.${sig}`;
  assert.equal(cap.isVerified(reqWithCookie(`${COOKIE_NAME}=${tampered}`)), false);
  assert.equal(cap.isVerified(reqWithCookie(`${COOKIE_NAME}=${payload}.bad`)), false);
  assert.equal(cap.isVerified(reqWithCookie(`${COOKIE_NAME}=garbage`)), false);
});

test('挑战一次性：同一挑战提交两次，第二次为过期', async () => {
  const { cap } = await makeCaptcha();
  const ch = cap.createChallenge('1.1.1.1');
  const answer = answerOf(cap, ch.challengeId);
  assert.equal(cap.verify('1.1.1.1', ch.challengeId, answer).ok, true);
  const again = cap.verify('1.1.1.1', ch.challengeId, answer);
  assert.equal(again.ok, false);
  assert.equal(again.code, 'expired');
});

test('挑战 5 分钟过期', async () => {
  const { cap, clock } = await makeCaptcha();
  const ch = cap.createChallenge('1.1.1.1');
  const answer = answerOf(cap, ch.challengeId);
  clock.now = BASE + 6 * 60 * 1000;
  const r = cap.verify('1.1.1.1', ch.challengeId, answer);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'expired');
});

test('连续 3 次选错封禁 3 分钟，再错翻倍（6 → 12）', async () => {
  const { cap, clock } = await makeCaptcha();
  const ip = '9.9.9.9';

  // 前两次错：不封禁
  for (let i = 1; i <= 2; i++) {
    const ch = cap.createChallenge(ip);
    const r = cap.verify(ip, ch.challengeId, 'wrong-answer');
    assert.equal(r.ok, false);
    assert.equal(r.code, 'wrong');
    assert.equal(r.fails, i);
    assert.equal(cap.statusFor(reqWithCookie('')).blocked, false);
  }

  // 第 3 次错：封禁 3 分钟
  let ch = cap.createChallenge(ip);
  let r = cap.verify(ip, ch.challengeId, 'wrong-answer');
  assert.equal(r.ok, false);
  assert.equal(r.code, 'blocked');
  assert.equal(r.blockedUntil, clock.now + 3 * 60 * 1000);

  // 封禁期间不能出题
  const blockedChallenge = cap.createChallenge(ip);
  assert.equal(blockedChallenge.ok, false);
  assert.equal(blockedChallenge.code, 'blocked');

  // 封禁期间不能验证（即使答案正确）
  const fakeCh = { challengeId: 'x' };
  assert.equal(cap.verify(ip, fakeCh.challengeId, 'x').code, 'blocked');

  // 封禁结束：再错一次 → 6 分钟
  clock.now += 3 * 60 * 1000 + 1;
  ch = cap.createChallenge(ip);
  assert.equal(ch.ok, true);
  r = cap.verify(ip, ch.challengeId, 'wrong-answer');
  assert.equal(r.code, 'blocked');
  assert.equal(r.blockedUntil, clock.now + 6 * 60 * 1000);

  // 再错 → 12 分钟
  clock.now += 6 * 60 * 1000 + 1;
  ch = cap.createChallenge(ip);
  r = cap.verify(ip, ch.challengeId, 'wrong-answer');
  assert.equal(r.blockedUntil, clock.now + 12 * 60 * 1000);
});

test('成功后清零错误计数与封禁', async () => {
  const { cap, clock } = await makeCaptcha();
  const ip = '9.9.9.8';

  // 先错 2 次
  for (let i = 0; i < 2; i++) {
    const ch = cap.createChallenge(ip);
    cap.verify(ip, ch.challengeId, 'wrong');
  }
  // 答对 → 清零
  const ch = cap.createChallenge(ip);
  const ok = cap.verify(ip, ch.challengeId, answerOf(cap, ch.challengeId));
  assert.equal(ok.ok, true);
  assert.equal(cap.entries.has(ip), false);

  // 再错 1 次：重新从 fails=1 计数，不封禁
  const ch2 = cap.createChallenge(ip);
  const r = cap.verify(ip, ch2.challengeId, 'wrong');
  assert.equal(r.code, 'wrong');
  assert.equal(r.fails, 1);
});

test('封禁状态持久化：重启后仍然封禁', async () => {
  const { cap, clock, dir } = await makeCaptcha();
  const ip = '7.7.7.7';
  for (let i = 0; i < 3; i++) {
    const ch = cap.createChallenge(ip);
    cap.verify(ip, ch.challengeId, 'wrong');
  }
  await cap.saveState();

  // 重启（文件未过期）
  const cap2 = new Captcha({ dataDir: dir, now: () => clock.now });
  await cap2.init();
  const st = cap2.statusFor(reqWithCookie(''));
  // 新实例的 clientIp 取不到 7.7.7.7（没有 xff），直接读内部 blockOf 验证
  const block = cap2.blockOf(ip);
  assert.equal(block.blocked, true);
  assert.equal(block.fails, 3);
  void st;
});

test('封禁时长封顶 24 小时', async () => {
  const { cap, clock } = await makeCaptcha();
  const ip = '8.8.8.8';
  let blockedUntil = 0;
  // 持续错误并跳过封禁，直到封顶
  for (let i = 0; i < 20; i++) {
    clock.now = blockedUntil + 1 || clock.now;
    const ch = cap.createChallenge(ip);
    const r = cap.verify(ip, ch.challengeId, 'wrong');
    if (r.code === 'blocked') blockedUntil = r.blockedUntil;
  }
  const e = cap.entries.get(ip);
  const span = e.blockedUntil - (clock.now);
  assert.ok(span <= 24 * 60 * 60 * 1000 + 1000, `封禁不应超过 24h: ${span}`);
  assert.equal(e.blockedUntil, clock.now + CAPTCHA_CONSTANTS.MAX_BLOCK_MINUTES * 60000);
});

test('CAPTCHA_ENABLED=0 时全部放行', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'chat-cap-off-'));
  const cap = new Captcha({ dataDir: dir, enabled: false });
  await cap.init();
  assert.equal(cap.isVerified(reqWithCookie('')), true);
  assert.equal(cap.statusFor(reqWithCookie('')).verified, true);
});
