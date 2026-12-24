import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  Captcha,
  CAPTCHA_CONSTANTS,
  COOKIE_NAME,
  DIGITS,
  pickOptionDigits,
} from '../captcha.js';

const BASE = 1_700_000_000_000;

/**
 * 创建测试实例
 * @param {{minSolveMs?: number}} [opts] 默认 0：关闭「过快提交」门槛，
 *   避免每个用例都要推进时钟；专门测反自动化的用例会显式传值。
 */
async function makeCaptcha(opts = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'chat-cap-'));
  const clock = { now: BASE };
  const cap = new Captcha({
    dataDir: dir,
    now: () => clock.now,
    minSolveMs: opts.minSolveMs !== undefined ? opts.minSolveMs : 0,
  });
  await cap.init();
  return { cap, clock, dir };
}

/** 提交答案的「标准人类 meta」 */
const HUMAN_META = { interactions: 1 };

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
  assert.match(r.prompt, /^请选出数字 \d 的图$/);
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

test('挑战 90 秒过期', async () => {
  const { cap, clock } = await makeCaptcha();
  const ch = cap.createChallenge('1.1.1.1');
  const answer = answerOf(cap, ch.challengeId);
  clock.now = BASE + 91 * 1000;
  const r = cap.verify('1.1.1.1', ch.challengeId, answer);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'expired');
});

test('阶梯封禁：错 2 次封 3 分钟，再错封 10 分钟，再错永久封禁', async () => {
  const { cap, clock } = await makeCaptcha();
  const ip = '9.9.9.9';

  // 第 1 次错：不封禁
  let ch = cap.createChallenge(ip);
  let r = cap.verify(ip, ch.challengeId, 'wrong');
  assert.equal(r.code, 'wrong');
  assert.equal(r.fails, 1);
  assert.equal(cap.blockOf(ip).blocked, false);

  // 第 2 次错：封 3 分钟
  ch = cap.createChallenge(ip);
  r = cap.verify(ip, ch.challengeId, 'wrong');
  assert.equal(r.code, 'blocked');
  assert.equal(r.permanent, false);
  assert.equal(r.blockedUntil, clock.now + 3 * 60 * 1000);

  // 封禁期间不能出题、不能验证
  const blockedChallenge = cap.createChallenge(ip);
  assert.equal(blockedChallenge.ok, false);
  assert.equal(blockedChallenge.code, 'blocked');
  assert.equal(cap.verify(ip, 'x', 'wrong').code, 'blocked');

  // 3 分钟后解封，再错 1 次（第 3 次）→ 封 10 分钟
  clock.now += 3 * 60 * 1000 + 1;
  ch = cap.createChallenge(ip);
  assert.equal(ch.ok, true);
  r = cap.verify(ip, ch.challengeId, 'wrong');
  assert.equal(r.code, 'blocked');
  assert.equal(r.permanent, false);
  assert.equal(r.blockedUntil, clock.now + 10 * 60 * 1000);

  // 10 分钟后解封，再错 1 次（第 4 次）→ 永久封禁
  clock.now += 10 * 60 * 1000 + 1;
  ch = cap.createChallenge(ip);
  assert.equal(ch.ok, true);
  r = cap.verify(ip, ch.challengeId, 'wrong');
  assert.equal(r.code, 'blocked');
  assert.equal(r.permanent, true);

  // 永久封禁：再久之后也不能出题或验证
  clock.now += 365 * 24 * 3600 * 1000;
  const forever = cap.createChallenge(ip);
  assert.equal(forever.ok, false);
  assert.equal(forever.code, 'blocked');
  assert.equal(forever.permanent, true);
  assert.equal(cap.blockOf(ip).blocked, true);
  assert.equal(cap.blockOf(ip).permanent, true);
});

test('成功后清零错误计数与封禁', async () => {
  const { cap } = await makeCaptcha();
  const ip = '9.9.9.8';

  // 先错 1 次
  let ch = cap.createChallenge(ip);
  let r = cap.verify(ip, ch.challengeId, 'wrong');
  assert.equal(r.fails, 1);

  // 答对 → 清零
  ch = cap.createChallenge(ip);
  const ok = cap.verify(ip, ch.challengeId, answerOf(cap, ch.challengeId));
  assert.equal(ok.ok, true);
  assert.equal(cap.entries.has(ip), false);

  // 再错 1 次：重新从 fails=1 计数，不封禁
  const ch2 = cap.createChallenge(ip);
  r = cap.verify(ip, ch2.challengeId, 'wrong');
  assert.equal(r.code, 'wrong');
  assert.equal(r.fails, 1);
});

test('封禁状态持久化：重启后仍然封禁（含永久封禁）', async () => {
  const { cap, clock, dir } = await makeCaptcha();
  const ip = '7.7.7.7';
  // 错 2 次 → 封 3 分钟
  for (let i = 0; i < 2; i++) {
    const ch = cap.createChallenge(ip);
    cap.verify(ip, ch.challengeId, 'wrong');
  }
  await cap.saveState();

  const cap2 = new Captcha({ dataDir: dir, now: () => clock.now, minSolveMs: 0 });
  await cap2.init();
  const block = cap2.blockOf(ip);
  assert.equal(block.blocked, true);
  assert.equal(block.fails, 2);

  // 升级到永久封禁并再次重启
  clock.now += 3 * 60 * 1000 + 1;
  const ch = cap2.createChallenge(ip);
  cap2.verify(ip, ch.challengeId, 'wrong'); // 第 3 次 → 10 分钟
  clock.now += 10 * 60 * 1000 + 1;
  const ch2 = cap2.createChallenge(ip);
  cap2.verify(ip, ch2.challengeId, 'wrong'); // 第 4 次 → 永久
  await cap2.saveState();

  const cap3 = new Captcha({ dataDir: dir, now: () => clock.now, minSolveMs: 0 });
  await cap3.init();
  assert.equal(cap3.blockOf(ip).permanent, true);
  assert.equal(cap3.blockOf(ip).blocked, true);
});

test('过于快速的提交被拒（too_fast）且挑战不被消耗', async () => {
  const { cap } = await makeCaptcha({ minSolveMs: 900 });
  const ch = cap.createChallenge('5.5.5.5');
  const answer = answerOf(cap, ch.challengeId);
  // 立刻提交
  const r = cap.verify('5.5.5.5', ch.challengeId, answer, HUMAN_META);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'too_fast');
  // 挑战应仍然存在（未被消耗）
  assert.ok(cap.challenges.has(ch.challengeId));
});

test('无人类交互的提交被拒（no_interaction）', async () => {
  const { cap, clock } = await makeCaptcha({ minSolveMs: 1 });
  const ch = cap.createChallenge('5.5.5.6');
  const answer = answerOf(cap, ch.challengeId);
  // 时钟推进过「过快」门槛，但提交不带 interactions（纯 HTTP 脚本典型特征）
  clock.now += 10;
  const r = cap.verify('5.5.5.6', ch.challengeId, answer, {});
  assert.equal(r.ok, false);
  assert.equal(r.code, 'no_interaction');
});

test('单 IP 同时只保留一个有效挑战：新题作废旧题', async () => {
  const { cap } = await makeCaptcha();
  const ip = '6.6.6.6';
  const first = cap.createChallenge(ip);
  const firstAnswer = answerOf(cap, first.challengeId);
  // 再要一组题
  const second = cap.createChallenge(ip);
  assert.equal(second.ok, true);
  // 旧挑战已被作废
  const r = cap.verify(ip, first.challengeId, firstAnswer);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'expired');
});

test('出题限频：60 秒内超过上限返回 rate_limited', async () => {
  const { cap } = await makeCaptcha();
  const ip = '4.4.4.4';
  for (let i = 0; i < CAPTCHA_CONSTANTS.ISSUE_LIMIT; i++) {
    assert.equal(cap.createChallenge(ip).ok, true);
  }
  const r = cap.createChallenge(ip);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'rate_limited');
});

test('CAPTCHA_ENABLED=0 时全部放行', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'chat-cap-off-'));
  const cap = new Captcha({ dataDir: dir, enabled: false });
  await cap.init();
  assert.equal(cap.isVerified(reqWithCookie('')), true);
  assert.equal(cap.statusFor(reqWithCookie('')).verified, true);
});

test('困难模式选项数字：16 张时答案唯一，其余从其它 9 个数字抽取', () => {
  for (let round = 0; round < 20; round++) {
    const { digits, answerIndex } = pickOptionDigits(CAPTCHA_CONSTANTS.HARD_OPTION_COUNT);
    assert.equal(digits.length, 16);
    const answer = digits[answerIndex];
    // 答案数字在 16 张里只出现 1 次（只作为答案），保证答案唯一
    const sameAsAnswer = digits.filter((d) => d.key === answer.key).length;
    assert.equal(sameAsAnswer, 1);
    // 其余 15 张都来自另外 9 个数字，不允许出现答案数字
    for (let i = 0; i < digits.length; i++) {
      if (i !== answerIndex) assert.notEqual(digits[i].key, answer.key);
    }
    // 干扰项允许重复（16 > 10），但种类不超过 9
    const otherKinds = new Set(digits.filter((_, i) => i !== answerIndex).map((d) => d.key));
    assert.ok(otherKinds.size <= 9 && otherKinds.size >= 1);
  }
});

test('困难模式：被封禁过一次（fails>=2）后出题变为 16 张图（3 分钟与 10 分钟封禁后均是）', async () => {
  const { cap, clock } = await makeCaptcha();
  const ip = '9.9.9.7';

  // 未犯错：9 张图
  let ch = cap.createChallenge(ip);
  assert.equal(ch.ok, true);
  assert.equal(ch.options.length, 9);

  // 错 1 次（不封禁）：仍是 9 张
  let r = cap.verify(ip, ch.challengeId, 'wrong');
  assert.equal(r.code, 'wrong');
  ch = cap.createChallenge(ip);
  assert.equal(ch.options.length, 9);

  // 错第 2 次 → 封 3 分钟
  r = cap.verify(ip, ch.challengeId, 'wrong');
  assert.equal(r.code, 'blocked');
  assert.equal(r.permanent, false);

  // 3 分钟解封后：16 张图（4×4）
  clock.now += 3 * 60 * 1000 + 1;
  ch = cap.createChallenge(ip);
  assert.equal(ch.ok, true);
  assert.equal(ch.options.length, 16);
  assert.equal(new Set(ch.options.map((o) => o.id)).size, 16);
  assert.match(ch.prompt, /^请选出数字 \d 的图$/);
  // 16 图同样不含数字语义字段
  for (const o of ch.options) {
    assert.equal(o.label, undefined);
    assert.equal(o.digit, undefined);
    assert.equal(o.key, undefined);
  }
  // 困难模式下答对同样可以解除封禁计数
  const answer = answerOf(cap, ch.challengeId);
  const ok = cap.verify(ip, ch.challengeId, answer);
  assert.equal(ok.ok, true);
  assert.equal(cap.entries.has(ip), false);

  // 重新验证困难模式：再错 2 次 → 3 分钟 → 再错 1 次 → 10 分钟 → 解封后仍是 16 张图
  ch = cap.createChallenge(ip);
  assert.equal(ch.options.length, 9);
  cap.verify(ip, ch.challengeId, 'wrong'); // 第 1 次
  ch = cap.createChallenge(ip);
  cap.verify(ip, ch.challengeId, 'wrong'); // 第 2 次 → 封 3 分钟
  clock.now += 3 * 60 * 1000 + 1;
  ch = cap.createChallenge(ip);
  assert.equal(ch.options.length, 16);
  r = cap.verify(ip, ch.challengeId, 'wrong'); // 第 3 次 → 封 10 分钟
  assert.equal(r.code, 'blocked');
  assert.equal(r.permanent, false);
  clock.now += 10 * 60 * 1000 + 1;
  ch = cap.createChallenge(ip);
  assert.equal(ch.options.length, 16);
});
