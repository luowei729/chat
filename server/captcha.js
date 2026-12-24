/**
 * ============================================================
 * 动态噪点人机验证（防截图 / 防 OCR / 防脚本扒聊天记录）
 * ------------------------------------------------------------
 * 原理（类似「随机点运动图」）：
 *   · 每张验证图每一帧都重新生成 50% 白点的随机雪花噪点；
 *   · 物体形状区域的噪点是一块**固定不变的**噪声纹理（密度约 62%），
 *     并随物体在画面中移动；
 *   · 人眼连续观看时：
 *       - 背景雪花不停闪烁；
 *       - 物体区域是一块「不闪烁的雪花」在移动 → 形状轮廓浮现；
 *   · 单独截任何一帧：整幅图都是随机噪点，看不到任何形状（截图/OCR 都失效）。
 *
 * 题目：随机抽 9 个数字（0-9，共 9 张图）下发给前端分别渲染，
 *      提示用户选出指定「数字」的那一张（如「请选出数字 7 的图」）。
 *      每个选项的图元坐标都做随机缩放/旋转/平移，每次生成都不一样；
 *      下发给前端的只有抽象图元与随机 id，不含数字本身，避免脚本直接读答案。
 *
 * 惩罚（按 IP）：
 *   · 连续错 1~2 次：仅提示；
 *   · 第 3 次错：封禁 3 分钟；
 *   · 之后每再错一次，封禁时长翻倍（6/12/24…分钟，上限 24 小时）；
 *   · 验证通过后清零，并签发 30 天免验证 Cookie（HMAC 签名）。
 * ============================================================
 */

import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { logger } from './logger.js';

const log = logger('captcha');

/* ------------------------------------------------------------------ */
/* 常量                                                                */
/* ------------------------------------------------------------------ */

/** 挑战有效期：90 秒，一次性使用（缩短以限制抓图后离线分析的时间） */
const CHALLENGE_TTL_MS = 90 * 1000;
/** 内存中最多保留的挑战数，防抖刷 */
const MAX_CHALLENGES = 5000;

/** 人类解题最小耗时（ms）：从出题到提交更快则判为机器人 */
const DEFAULT_MIN_SOLVE_MS = 900;
/** 提交时必须存在的交互事件数（前端记录） */
const MIN_INTERACTIONS = 1;
/** 出题限频：每 IP 在窗口内最多出题次数 */
const ISSUE_WINDOW_MS = 60 * 1000;
const ISSUE_LIMIT = 6;

/** 免验证 Cookie 名称与有效期（30 天） */
export const COOKIE_NAME = 'chat_cap';
const COOKIE_MAX_AGE_SEC = 30 * 24 * 60 * 60;

/**
 * 阶梯封禁：
 *   第 2 次错 → 封 3 分钟
 *   解封后再错 1 次（第 3 次）→ 封 10 分钟
 *   解封后再错 1 次（第 4 次）→ 永久封禁
 */
const BLOCK_MINUTES = [3, 10];
/** 连续错到该次数开始封禁 */
const FAILS_TO_FIRST_BLOCK = 2;
/** 连续错到该次数永久封禁 */
const FAILS_TO_PERMANENT = 4;

/** 选项数量（3x3 共 9 张动态图） */
const OPTION_COUNT = 9;
/** 困难模式选项数量（4x4 共 16 张动态图）：被封禁过一次后启用，增加破解难度 */
const HARD_OPTION_COUNT = 16;

/* ------------------------------------------------------------------ */
/* 数字笔画库（0-9）                                                    */
/* ------------------------------------------------------------------ */
/**
 * 每个数字由若干「笔画」组成（归一化 0..1 坐标）：
 *   { t:'stroke', w: 线宽, pts: [[x,y], ...] }
 * 前端把笔画按线宽画到遮罩上，得到数字剪影。
 *
 * 为什么用数字而不是图形：
 *   噪点动态图里数字笔画粗、轮廓确定性高，人眼扫一眼就能认；
 *   图形轮廓细节多，在 50% 噪点覆盖下常常辨认不出。
 *
 * 坐标经 transformPrims 随机缩放/轻微旋转/平移后才下发。
 */
const DIGITS = [
  {
    key: '0',
    label: '0',
    prims: [
      { t: 'stroke', w: 0.13, pts: [[0.5, 0.14], [0.66, 0.19], [0.75, 0.33], [0.76, 0.5], [0.75, 0.67], [0.66, 0.81], [0.5, 0.86], [0.34, 0.81], [0.25, 0.67], [0.24, 0.5], [0.25, 0.33], [0.34, 0.19], [0.5, 0.14]] },
    ],
  },
  {
    key: '1',
    label: '1',
    prims: [
      { t: 'stroke', w: 0.14, pts: [[0.34, 0.3], [0.52, 0.15], [0.52, 0.85]] },
    ],
  },
  {
    key: '2',
    label: '2',
    prims: [
      { t: 'stroke', w: 0.13, pts: [[0.24, 0.3], [0.33, 0.18], [0.5, 0.14], [0.67, 0.22], [0.71, 0.38], [0.6, 0.55], [0.25, 0.85], [0.77, 0.85]] },
    ],
  },
  {
    key: '3',
    label: '3',
    prims: [
      { t: 'stroke', w: 0.13, pts: [[0.25, 0.2], [0.42, 0.14], [0.62, 0.19], [0.69, 0.33], [0.58, 0.46], [0.43, 0.5], [0.57, 0.52], [0.71, 0.62], [0.73, 0.76], [0.59, 0.86], [0.4, 0.87], [0.25, 0.8]] },
    ],
  },
  {
    key: '4',
    label: '4',
    prims: [
      { t: 'stroke', w: 0.13, pts: [[0.67, 0.86], [0.67, 0.16], [0.22, 0.64], [0.79, 0.64]] },
    ],
  },
  {
    key: '5',
    label: '5',
    prims: [
      { t: 'stroke', w: 0.13, pts: [[0.72, 0.15], [0.32, 0.15], [0.28, 0.46], [0.44, 0.41], [0.63, 0.45], [0.75, 0.57], [0.75, 0.72], [0.62, 0.85], [0.43, 0.87], [0.26, 0.8]] },
    ],
  },
  {
    key: '6',
    label: '6',
    prims: [
      { t: 'stroke', w: 0.13, pts: [[0.68, 0.17], [0.5, 0.2], [0.34, 0.36], [0.25, 0.58], [0.27, 0.73], [0.39, 0.85], [0.52, 0.87], [0.67, 0.82], [0.75, 0.7], [0.71, 0.57], [0.59, 0.49], [0.45, 0.48], [0.33, 0.54], [0.27, 0.64]] },
    ],
  },
  {
    key: '7',
    label: '7',
    prims: [
      { t: 'stroke', w: 0.13, pts: [[0.23, 0.16], [0.77, 0.16], [0.6, 0.45], [0.46, 0.86]] },
    ],
  },
  {
    key: '8',
    label: '8',
    prims: [
      { t: 'stroke', w: 0.12, pts: [[0.5, 0.14], [0.65, 0.2], [0.68, 0.34], [0.5, 0.46], [0.32, 0.35], [0.34, 0.2], [0.5, 0.14], [0.5, 0.46], [0.7, 0.54], [0.74, 0.72], [0.62, 0.85], [0.5, 0.87], [0.36, 0.85], [0.26, 0.72], [0.3, 0.54], [0.5, 0.46]] },
    ],
  },
  {
    key: '9',
    label: '9',
    prims: [
      { t: 'stroke', w: 0.13, pts: [[0.34, 0.19], [0.5, 0.14], [0.67, 0.21], [0.74, 0.38], [0.67, 0.52], [0.52, 0.56], [0.37, 0.51], [0.29, 0.41]] },
      { t: 'stroke', w: 0.13, pts: [[0.74, 0.42], [0.7, 0.68], [0.52, 0.87]] },
    ],
  },
];

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

function randomBetween(min, max) {
  return min + Math.random() * (max - min);
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/**
 * 生成一组选项对应的数字
 * - 普通模式（9 张）：从 0-9 中随机抽 9 个不同数字；
 * - 困难模式（16 张）：数字只有 10 个，答案数字只出现 1 次，
 *   其余 15 张从另外 9 个数字里抽取（允许重复；每张的随机变换/种子/相位
 *   都不同，看起来各不相同），保证答案唯一。
 * @param {number} count
 * @returns {{digits: Array, answerIndex: number}}
 */
export function pickOptionDigits(count) {
  const pool = shuffle(DIGITS.slice());
  if (count <= pool.length) {
    const digits = pool.slice(0, count);
    return { digits, answerIndex: Math.floor(Math.random() * digits.length) };
  }
  const answer = pool[0];
  const distractors = pool.slice(1);
  const digits = [answer, ...distractors];
  while (digits.length < count) {
    digits.push(distractors[Math.floor(Math.random() * distractors.length)]);
  }
  shuffle(digits);
  return { digits, answerIndex: digits.indexOf(answer) };
}

/**
 * 对图元做随机变换：缩放 / 轻微旋转 / 平移
 * ------------------------------------------------------------
 * 目的：同一数字每次生成的坐标都不同，脚本无法靠硬编码坐标识别。
 * 不做水平镜像：2/3/4/5/6/7/9 镜像后不再是正常数字，人眼会认错。
 */
function transformPrims(prims) {
  const scale = randomBetween(0.86, 1.02);
  const angle = randomBetween(-0.16, 0.16);
  const dx = randomBetween(-0.02, 0.02);
  const dy = randomBetween(-0.02, 0.02);
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);

  const mapPoint = (x, y) => {
    const px = (x - 0.5) * scale;
    const py = (y - 0.5) * scale;
    return [
      +(px * cos - py * sin + 0.5 + dx).toFixed(3),
      +(px * sin + py * cos + 0.5 + dy).toFixed(3),
    ];
  };

  return prims.map((p) => {
    if (p.t === 'stroke') {
      return { t: 'stroke', w: p.w, pts: p.pts.map(([x, y]) => mapPoint(x, y)) };
    }
    if (p.t === 'poly') {
      return { t: 'poly', pts: p.pts.map(([x, y]) => mapPoint(x, y)) };
    }
    if (p.t === 'circle') {
      const [cx, cy] = mapPoint(p.cx, p.cy);
      return { t: 'circle', cx, cy, r: +(p.r * scale).toFixed(3) };
    }
    const [cx, cy] = mapPoint(p.cx, p.cy);
    return {
      t: 'ellipse',
      cx,
      cy,
      rx: +(p.rx * scale).toFixed(3),
      ry: +(p.ry * scale).toFixed(3),
      rot: +(angle).toFixed(3),
    };
  });
}

/** 解析请求 Cookie */
export function parseCookies(header) {
  const out = {};
  if (typeof header !== 'string' || !header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

/** 取真实客户端 IP（nginx 已设置 X-Forwarded-For / X-Real-IP） */
export function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff) {
    const first = xff.split(',')[0].trim();
    if (first) return first.slice(0, 64);
  }
  const real = req.headers['x-real-ip'];
  if (typeof real === 'string' && real.trim()) return real.trim().slice(0, 64);
  const sock = req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : 'unknown';
  return String(sock).slice(0, 64);
}

/* ------------------------------------------------------------------ */
/* Captcha 主体                                                        */
/* ------------------------------------------------------------------ */

export class Captcha {
  /**
   * @param {object} opts
   * @param {string} opts.dataDir 持久化目录（secret 与封禁状态）
   * @param {() => number} [opts.now] 时钟（测试可注入）
   * @param {boolean} [opts.enabled] 是否启用；false 时全部放行（测试用）
   */
  constructor({ dataDir, now, enabled, minSolveMs } = {}) {
    this.dataDir = dataDir || '/opt/chat-web/data';
    this.secretFile = path.join(this.dataDir, 'captcha-secret');
    this.stateFile = path.join(this.dataDir, 'captcha-state.json');
    this.now = now || (() => Date.now());
    this.enabled = enabled !== false;
    this.minSolveMs =
      minSolveMs !== undefined
        ? minSolveMs
        : Number(process.env.CAPTCHA_MIN_SOLVE_MS || DEFAULT_MIN_SOLVE_MS);

    this.secret = '';
    /** @type {Map<string, {answerId: string, exp: number, createdAt: number}>} */
    this.challenges = new Map();
    /** 每个 IP 当前有效的挑战 id（新题会作废旧题） @type {Map<string, string>} */
    this.activeByIp = new Map();
    /** 每个 IP 的出题时间戳，用于限频 @type {Map<string, number[]>} */
    this.issueLog = new Map();
    /** @type {Map<string, {fails: number, blockedUntil: number, updatedAt: number}>} */
    this.entries = new Map();
    this.saveTimer = null;
  }

  async init() {
    await fsp.mkdir(this.dataDir, { recursive: true });
    await this.loadSecret();
    await this.loadState();
    if (!this.enabled) log.warn('人机验证已关闭（CAPTCHA_ENABLED=0）');
  }

  async loadSecret() {
    const envSecret = process.env.CAPTCHA_SECRET;
    if (envSecret && envSecret.length >= 16) {
      this.secret = envSecret;
      return;
    }
    try {
      const raw = (await fsp.readFile(this.secretFile, 'utf8')).trim();
      if (raw.length >= 32) {
        this.secret = raw;
        return;
      }
    } catch {
      /* 首次运行：下面生成 */
    }
    this.secret = crypto.randomBytes(32).toString('hex');
    try {
      await fsp.writeFile(this.secretFile, this.secret, { mode: 0o600 });
    } catch (err) {
      log.warn('保存验证码密钥失败，本次使用临时密钥', { err: String(err) });
    }
  }

  async loadState() {
    try {
      const raw = await fsp.readFile(this.stateFile, 'utf8');
      const data = JSON.parse(raw);
      if (data && data.ips && typeof data.ips === 'object') {
        for (const [ip, e] of Object.entries(data.ips)) {
          if (!e || typeof e.fails !== 'number') continue;
          this.entries.set(ip, {
            fails: e.fails,
            permanent: e.permanent === true,
            blockedUntil: typeof e.blockedUntil === 'number' ? e.blockedUntil : 0,
            updatedAt: typeof e.updatedAt === 'number' ? e.updatedAt : 0,
          });
        }
      }
    } catch {
      /* 没有状态文件属正常 */
    }
  }

  saveStateSoon() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveState().catch(() => {});
    }, 50);
    this.saveTimer.unref?.();
  }

  async saveState() {
    const now = this.now();
    // 清理 7 天未更新且已无封禁的记录，防止文件无限增长
    // 永久封禁的记录永不清理
    for (const [ip, e] of this.entries) {
      if (!e.permanent && now - e.updatedAt > 7 * 24 * 60 * 60 * 1000 && e.blockedUntil <= now) {
        this.entries.delete(ip);
      }
    }
    const tmp = `${this.stateFile}.tmp`;
    try {
      await fsp.writeFile(tmp, JSON.stringify({ ips: Object.fromEntries(this.entries) }), 'utf8');
      await fsp.rename(tmp, this.stateFile);
    } catch (err) {
      log.warn('保存验证码状态失败', { err: String(err) });
    }
  }

  /* ------------------------------------------------------------------ */
  /* Cookie（30 天免验证）                                                */
  /* ------------------------------------------------------------------ */

  issueCookie(now = this.now()) {
    const payload = Buffer.from(
      JSON.stringify({ exp: now + COOKIE_MAX_AGE_SEC * 1000, v: 1 }),
    ).toString('base64url');
    const sig = crypto.createHmac('sha256', this.secret).update(payload).digest('base64url');
    return `${payload}.${sig}`;
  }

  verifyCookieValue(value) {
    if (typeof value !== 'string' || !value.includes('.')) return false;
    const dot = value.lastIndexOf('.');
    const payload = value.slice(0, dot);
    const sig = value.slice(dot + 1);
    if (!payload || !sig) return false;
    const expect = crypto.createHmac('sha256', this.secret).update(payload).digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expect);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
    try {
      const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      return typeof data.exp === 'number' && data.exp > this.now();
    } catch {
      return false;
    }
  }

  /** 当前请求是否已通过验证（有效 Cookie） */
  isVerified(req) {
    if (!this.enabled) return true;
    const cookies = parseCookies(req.headers && req.headers.cookie);
    return this.verifyCookieValue(cookies[COOKIE_NAME]);
  }

  /** 给响应加上 Set-Cookie（30 天） */
  attachCookie(req, res, value) {
    const proto = String((req.headers && req.headers['x-forwarded-proto']) || '')
      .split(',')[0]
      .trim();
    const secure = proto === 'https' ? '; Secure' : '';
    res.setHeader(
      'Set-Cookie',
      `${COOKIE_NAME}=${value}; Path=/; Max-Age=${COOKIE_MAX_AGE_SEC}; HttpOnly; SameSite=Lax${secure}`,
    );
  }

  /* ------------------------------------------------------------------ */
  /* 封禁状态                                                            */
  /* ------------------------------------------------------------------ */

  blockOf(ip, now = this.now()) {
    const e = this.entries.get(ip);
    if (!e) return { blocked: false, permanent: false, blockedUntil: 0, fails: 0 };
    return {
      blocked: !!e.permanent || e.blockedUntil > now,
      permanent: !!e.permanent,
      blockedUntil: e.blockedUntil,
      fails: e.fails,
    };
  }

  registerFailure(ip, now = this.now()) {
    const e = this.entries.get(ip) || { fails: 0, blockedUntil: 0, permanent: false, updatedAt: 0 };
    if (!e.permanent) {
      e.fails += 1;
      e.updatedAt = now;
      if (e.fails >= FAILS_TO_PERMANENT) {
        // 解封后第 3 次错（总第 4 次）→ 永久封禁
        e.permanent = true;
        e.blockedUntil = 0;
      } else if (e.fails >= FAILS_TO_FIRST_BLOCK) {
        // 第 2 次错 → 3 分钟；解封后第 2 次错（总第 3 次）→ 10 分钟
        const stage = Math.min(e.fails - FAILS_TO_FIRST_BLOCK, BLOCK_MINUTES.length - 1);
        e.blockedUntil = now + BLOCK_MINUTES[stage] * 60 * 1000;
      }
    }
    this.entries.set(ip, e);
    this.saveStateSoon();
    const blocked = !!e.permanent || e.blockedUntil > now;
    return {
      blocked,
      permanent: !!e.permanent,
      fails: e.fails,
      blockedUntil: e.blockedUntil,
    };
  }

  /** 综合状态：是否已验证 / 是否被封禁（给前端轮询与鉴权用） */
  statusFor(req) {
    if (!this.enabled) {
      return {
        verified: true,
        blocked: false,
        blockedUntil: 0,
        retryAfterSeconds: 0,
        fails: 0,
        cookieDays: COOKIE_MAX_AGE_SEC / 86400,
      };
    }
    const now = this.now();
    const ip = clientIp(req);
    const block = this.blockOf(ip, now);
    const verified = !block.blocked && this.isVerified(req);
    return {
      verified,
      blocked: block.blocked,
      permanent: block.permanent,
      blockedUntil: block.blockedUntil,
      retryAfterSeconds:
        block.blocked && !block.permanent ? Math.ceil((block.blockedUntil - now) / 1000) : 0,
      fails: block.fails,
      cookieDays: COOKIE_MAX_AGE_SEC / 86400,
    };
  }

  /* ------------------------------------------------------------------ */
  /* 题目生成与验证                                                       */
  /* ------------------------------------------------------------------ */

  cleanupChallenges(now = this.now()) {
    for (const [id, ch] of this.challenges) {
      if (ch.exp <= now) {
        this.challenges.delete(id);
        if (this.activeByIp.get(ch.ip) === id) this.activeByIp.delete(ch.ip);
      }
    }
    // 极端情况下（大量请求）超出上限，删最旧的
    while (this.challenges.size > MAX_CHALLENGES) {
      const first = this.challenges.keys().next().value;
      const ch = this.challenges.get(first);
      this.challenges.delete(first);
      if (ch && this.activeByIp.get(ch.ip) === first) this.activeByIp.delete(ch.ip);
    }
    // 清理出题限频记录
    for (const [ip, ts] of this.issueLog) {
      const kept = ts.filter((t) => now - t < ISSUE_WINDOW_MS);
      if (kept.length === 0) this.issueLog.delete(ip);
      else if (kept.length !== ts.length) this.issueLog.set(ip, kept);
    }
  }

  /**
   * 生成一组验证题
   * @returns {{ok:true,challengeId:string,prompt:string,options:Array,expiresInSeconds:number}|{ok:false,code:string,blockedUntil?:number}}
   */
  createChallenge(ip) {
    const now = this.now();
    this.cleanupChallenges(now);

    const block = this.blockOf(ip, now);
    if (block.blocked) {
      return {
        ok: false,
        code: 'blocked',
        permanent: block.permanent,
        blockedUntil: block.blockedUntil,
      };
    }

    // 出题限频：限制脚本高频抓图采样
    const log = this.issueLog.get(ip) || [];
    const recent = log.filter((t) => now - t < ISSUE_WINDOW_MS);
    if (recent.length >= ISSUE_LIMIT) {
      this.issueLog.set(ip, recent);
      return { ok: false, code: 'rate_limited', retryAfterSeconds: 30 };
    }
    recent.push(now);
    this.issueLog.set(ip, recent);

    // 单 IP 只保留一个有效挑战：新题立刻作废旧题，
    // 防止批量抓取很多题后离线挑选最容易分析的
    const oldId = this.activeByIp.get(ip);
    if (oldId) this.challenges.delete(oldId);

    // 被封禁过（错 2 次进入 3 分钟封禁 / 再错进入 10 分钟封禁）后升为 16 张图（4×4），
    // 增加人工辨认与脚本破解的难度；未犯错或只错 1 次时仍为 9 张（3×3）
    const hard = block.fails >= FAILS_TO_FIRST_BLOCK;
    const optionCount = hard ? HARD_OPTION_COUNT : OPTION_COUNT;
    const { digits: chosen, answerIndex } = pickOptionDigits(optionCount);

    const options = chosen.map((digit) => ({
      id: crypto.randomBytes(9).toString('hex'),
      prims: transformPrims(digit.prims),
      seed: crypto.randomInt(1, 0x7fffffff),
      phase: +randomBetween(0, Math.PI * 2).toFixed(3),
    }));

    const challengeId = crypto.randomBytes(12).toString('hex');
    this.challenges.set(challengeId, {
      ip,
      answerId: options[answerIndex].id,
      exp: now + CHALLENGE_TTL_MS,
      createdAt: now,
    });
    this.activeByIp.set(ip, challengeId);

    return {
      ok: true,
      challengeId,
      // 提示只给目标数字，选项数据里不含数字本身（需视觉辨认）
      prompt: `请选出数字 ${chosen[answerIndex].label} 的图`,
      options,
      expiresInSeconds: Math.floor(CHALLENGE_TTL_MS / 1000),
    };
  }

  /**
   * 校验答案
   * @param {string} ip
   * @param {string} challengeId
   * @param {string} answerId
   * @param {{interactions?: number, elapsedMs?: number}} [meta] 前端上报的人类交互信息
   * @returns {{ok:true,cookie:string}|{ok:false,code:string,fails?:number,blockedUntil?:number,remainingBeforeBlock?:number}}
   */
  verify(ip, challengeId, answerId, meta = {}) {
    const now = this.now();

    const preBlock = this.blockOf(ip, now);
    if (preBlock.blocked) {
      return {
        ok: false,
        code: 'blocked',
        permanent: preBlock.permanent,
        blockedUntil: preBlock.blockedUntil,
        fails: preBlock.fails,
      };
    }

    const ch = typeof challengeId === 'string' ? this.challenges.get(challengeId) : null;
    if (!ch || ch.exp <= now) {
      this.challenges.delete(challengeId);
      return { ok: false, code: 'expired' };
    }

    /**
     * 反自动化门槛（仅当 minSolveMs > 0 时启用，测试可关）：
     *   1. 从出题到提交太快的 → 判为机器人（不消耗挑战，但拒绝通过）；
     *   2. 提交没有人类交互事件（点击/触摸/指针）→ 纯 HTTP 抓图脚本典型特征。
     * 这两项不能阻止有决心的攻击者伪造，但会拦住直接调接口的批量脚本。
     */
    if (this.minSolveMs > 0) {
      if (now - ch.createdAt < this.minSolveMs) {
        return { ok: false, code: 'too_fast', retryAfterMs: this.minSolveMs };
      }
      const interactions = Number(meta && meta.interactions);
      if (!Number.isFinite(interactions) || interactions < MIN_INTERACTIONS) {
        return { ok: false, code: 'no_interaction' };
      }
    }

    // 一次性：无论对错都作废
    this.challenges.delete(challengeId);
    if (this.activeByIp.get(ip) === challengeId) this.activeByIp.delete(ip);

    if (typeof answerId === 'string' && answerId === ch.answerId) {
      this.entries.delete(ip);
      this.saveStateSoon();
      return { ok: true, cookie: this.issueCookie(now) };
    }

    const fail = this.registerFailure(ip, now);
    return {
      ok: false,
      code: fail.blocked ? 'blocked' : 'wrong',
      fails: fail.fails,
      permanent: fail.permanent,
      blockedUntil: fail.blockedUntil,
      remainingBeforeBlock: fail.blocked
        ? 0
        : Math.max(0, FAILS_TO_FIRST_BLOCK - fail.fails),
    };
  }
}

/** 导出给测试/前端参考的常量 */
export const CAPTCHA_CONSTANTS = {
  CHALLENGE_TTL_MS,
  COOKIE_MAX_AGE_SEC,
  BLOCK_MINUTES,
  FAILS_TO_FIRST_BLOCK,
  FAILS_TO_PERMANENT,
  ISSUE_WINDOW_MS,
  ISSUE_LIMIT,
  OPTION_COUNT,
  HARD_OPTION_COUNT,
  DIGIT_COUNT: DIGITS.length,
};

export { DIGITS };
