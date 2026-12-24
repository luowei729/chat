/**
 * ============================================================
 * 人机验证（动态噪点，防截图 / 防 OCR / 防脚本）
 * ------------------------------------------------------------
 * 渲染原理（与服务端 captcha.js 配套）：
 *   · 每帧生成 50% 白点的随机雪花噪点；
 *   · 数字笔画区域内使用**固定在屏幕坐标**上的噪点纹理（约 62% 白点），
 *     并随数字在画面中横向循环、上下起伏移动；
 *   · 人眼连续看：背景雪花不停闪，数字区域是一块「不闪的雪花」在移动
 *     → 数字轮廓浮现出来；
 *   · 单独截一帧：满屏随机雪花，看不出任何内容。
 *
 * 交互：
 *   · 展示 3x3 共 9 张动态图（被封禁过后升为 4x4 共 16 张），
 *     提示「请选出数字 X 的图」；
 *   · 选对 → 服务端签发 30 天免验证 Cookie，关闭弹窗进入应用；
 *   · 选错 → 直接换一组图，不向用户展示错误次数与封禁规则；
 *   · 被封禁时只展示剩余等待时间。
 * ============================================================
 */

import { $ } from './util.js';

/* 噪点网格尺寸：低分辨率放大显示（CSS pixelated），颗粒感明显且省性能 */
const GW = 112;
const GH = 76;
/* 物体局部遮罩尺寸（比画布略小，形状在画布里占 ~75% 宽度） */
const MASK = 84;

/** 可复现的伪随机（物体固定纹理用） */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 把服务端下发的图元绘制到 MASK×MASK 的遮罩上
 * @param {Array} prims 图元数组（0..1 归一化坐标）：
 *   stroke  —— w 线宽, pts 折线顶点（数字笔画，圆头圆角）
 *   poly / circle / ellipse —— 兼容旧格式
 * @returns {Uint8Array} 0/1 数组，1 表示在遮罩内部
 */
function renderMask(prims) {
  const c = document.createElement('canvas');
  c.width = MASK;
  c.height = MASK;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff';
  ctx.strokeStyle = '#fff';
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  for (const p of prims || []) {
    if (!p || !p.t) continue;
    if (p.t === 'stroke' && Array.isArray(p.pts) && p.pts.length >= 2) {
      // 数字笔画：按线宽描边，圆头圆角，粗轮廓更容易在噪点中辨认
      ctx.lineWidth = Math.max(2, (Number(p.w) || 0.12) * MASK);
      ctx.beginPath();
      p.pts.forEach(([x, y], i) => {
        const px = x * MASK;
        const py = y * MASK;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.stroke();
    } else if (p.t === 'poly' && Array.isArray(p.pts)) {
      ctx.beginPath();
      p.pts.forEach(([x, y], i) => {
        const px = x * MASK;
        const py = y * MASK;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.closePath();
      ctx.fill();
    } else if (p.t === 'circle' || p.t === 'ellipse') {
      const rx = (p.t === 'circle' ? p.r : p.rx) * MASK;
      const ry = (p.t === 'circle' ? p.r : p.ry) * MASK;
      ctx.save();
      ctx.translate(p.cx * MASK, p.cy * MASK);
      ctx.rotate(p.rot || 0);
      ctx.beginPath();
      ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  const data = ctx.getImageData(0, 0, MASK, MASK).data;
  const out = new Uint8Array(MASK * MASK);
  for (let i = 0; i < out.length; i++) {
    out[i] = data[i * 4 + 3] > 128 ? 1 : 0;
  }
  return out;
}

/**
 * 启动一个选项的动态噪点动画
 * @returns {{stop: () => void}}
 *
 * 导出用于测试（验证静态帧无密度差、时序帧差能还原数字）。
 */
export function startNoiseAnimation(canvas, option) {
  canvas.width = GW;
  canvas.height = GH;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  const mask = renderMask(option.prims);
  /**
   * 固定在**屏幕坐标**上的纹理（不随帧变化，也不随物体移动）
   * ------------------------------------------------------------
   * 关键点一：不能把固定纹理绑定到物体局部坐标
   *   那样物体移动时，屏幕同一像素会在每帧取到不同的局部纹理值，
   *   物体区域仍然在「闪」，人眼就看不到形状。
   *
   * 关键点二：固定纹理的**白点密度必须与背景完全相同（50%）**
   *   之前用 62% 密度，单张静态截图里物体区域平均更亮，
   *   数字轮廓就直接显出来了（静态可识别 = 验证失效）。
   *   密度一致后，单帧里物体区域与背景都是 50% 随机噪点，
   *   统计上无法区分；只有连续观看多帧时，
   *   背景每帧重新随机（在闪）、物体区域始终不变（不闪），
   *   人眼的时间积分才能把形状「滤」出来。
   *
   * 正确做法：整张画布有一层不动的纹理 fixed[y*GW+x]：
   *   · 物体遮罩覆盖处 → 取这层不动纹理（不闪）；
   *   · 遮罩之外 → 每帧重新随机 0/255（背景在闪）。
   */
  const prng = mulberry32(Number(option.seed) || 1);
  const fixed = new Uint8Array(GW * GH);
  for (let i = 0; i < fixed.length; i++) {
    fixed[i] = prng() < 0.5 ? 255 : 0;
  }

  const img = ctx.createImageData(GW, GH);
  const data = img.data;
  const amp = Number(option.amplitude) || 0.09;
  const phase = Number(option.phase) || 0;
  const start = performance.now();

  let raf = 0;
  let stopped = false;
  let last = 0;

  /**
   * 数字的移动：在画面中央做小幅「摆动」
   * ------------------------------------------------------------
   * 之前用横向循环（从左滚到右再循环），结果数字有一半时间被画面边缘裁掉，
   * 人眼只能看到半截笔画，根本认不出是哪个数字。
   * 现在中心固定在画布中央，横向/纵向只做小幅正弦摆动：
   *   · 数字始终完整留在画面内；
   *   · 仍然在动，单帧依旧只是噪点。
   */
  const frame = (now) => {
    if (stopped) return;
    raf = requestAnimationFrame(frame);
    // 限制到约 22fps：视觉足够，CPU 占用低
    if (now - last < 45) return;
    last = now;

    const t = (now - start) / 1000;
    const swingX = 0.055; // 横向摆动幅度（占画布宽度比例）
    const cx = (0.5 + Math.sin(t * 1.7 + phase) * swingX) * GW;
    const cy = (0.5 + Math.sin(t * 2.3 + phase) * amp) * GH;
    const ox = Math.round(cx - MASK / 2);
    const oy = Math.round(cy - MASK / 2);

    for (let y = 0; y < GH; y++) {
      const my = y - oy;
      for (let x = 0; x < GW; x++) {
        const idx = (y * GW + x) * 4;
        let v;
        const mx = x - ox;
        if (mx >= 0 && mx < MASK && my >= 0 && my < MASK && mask[my * MASK + mx]) {
          // 物体遮罩内：屏幕固定纹理（该位置多帧保持同一个值，不闪）
          v = fixed[y * GW + x];
        } else {
          // 背景：每帧重新随机（持续闪烁）
          v = Math.random() < 0.5 ? 0 : 255;
        }
        data[idx] = v;
        data[idx + 1] = v;
        data[idx + 2] = v;
        data[idx + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
  };

  raf = requestAnimationFrame(frame);
  return {
    stop() {
      stopped = true;
      cancelAnimationFrame(raf);
    },
  };
}

/* ------------------------------------------------------------------ */
/* 弹窗控制                                                            */
/* ------------------------------------------------------------------ */

let gateEl = null;
let gridEl = null;
let promptEl = null;
let msgEl = null;
let refreshBtn = null;

let animations = [];
let currentChallengeId = '';
let submitting = false;
let blockedUntil = 0;
let blockTimer = null;
let passedCallback = null;
/** 本轮验证中用户产生的交互次数（点击/触摸/按键），随提交上报给服务端 */
let interactionCount = 0;
/** 当前这组图加载完成的时间（用于排查过快提交） */
let challengeShownAt = 0;

function stopAnimations() {
  for (const a of animations) {
    try {
      a.stop();
    } catch {
      /* 忽略 */
    }
  }
  animations = [];
}

function stopBlockTimer() {
  if (blockTimer) {
    clearInterval(blockTimer);
    blockTimer = null;
  }
}

function renderBlockedCountdown() {
  const left = Math.max(0, Math.ceil((blockedUntil - Date.now()) / 1000));
  if (left <= 0) {
    stopBlockTimer();
    msgEl.textContent = '';
    msgEl.classList.remove('blocked');
    loadChallenge().catch(() => {});
    return;
  }
  const m = Math.floor(left / 60);
  const s = left % 60;
  msgEl.textContent = `请 ${m}:${String(s).padStart(2, '0')} 后重试`;
  msgEl.classList.add('blocked');
}

function showBlocked(data) {
  stopAnimations();
  stopBlockTimer();
  gridEl.textContent = '';
  refreshBtn.hidden = true;
  msgEl.classList.add('blocked');
  // 永久封禁：没有倒计时，也不给重试入口
  if (data && data.permanent) {
    promptEl.textContent = '访问已被禁止';
    msgEl.textContent = '';
    return;
  }
  promptEl.textContent = '暂时无法验证';
  blockedUntil = Number(data && data.blockedUntil) || Date.now();
  renderBlockedCountdown();
  if (!blockTimer && blockedUntil > Date.now()) {
    blockTimer = setInterval(renderBlockedCountdown, 1000);
  }
}

async function loadChallenge() {
  stopAnimations();
  stopBlockTimer();
  gridEl.textContent = '';
  promptEl.textContent = '正在加载…';
  msgEl.textContent = '';
  msgEl.classList.remove('blocked');
  refreshBtn.hidden = true;
  currentChallengeId = '';

  let data = null;
  try {
    const res = await fetch('/api/captcha/challenge', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
    });
    data = await res.json().catch(() => null);
  } catch {
    data = null;
  }

  if (data && data.ok) {
    currentChallengeId = data.challengeId;
    challengeShownAt = Date.now();
    // 服务端已给出完整提示，如「请选出数字 7 的图」
    promptEl.textContent = data.prompt || '请选择对应的图';
    const options = data.options || [];
    // 16 张图（封禁过后的困难模式）用 4 列网格，9 张图用 3 列
    gridEl.classList.toggle('captcha-grid-hard', options.length > 9);
    for (const opt of options) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'captcha-option';
      btn.setAttribute('aria-label', '动态验证图选项');
      const canvas = document.createElement('canvas');
      btn.appendChild(canvas);
      btn.addEventListener('click', () => submitAnswer(opt.id));
      gridEl.appendChild(btn);
      animations.push(startNoiseAnimation(canvas, opt));
    }
    refreshBtn.hidden = false;
    return;
  }

  if (data && data.code === 'blocked') {
    showBlocked(data);
    return;
  }
  if (data && data.code === 'rate_limited') {
    promptEl.textContent = '操作过于频繁';
    msgEl.textContent = '请稍后再试';
    refreshBtn.hidden = false;
    return;
  }
  promptEl.textContent = '加载失败';
  msgEl.textContent = '点击「换一组」重试';
  refreshBtn.hidden = false;
}

async function submitAnswer(answerId) {
  if (submitting || !currentChallengeId) return;
  // 刚加载完图就点（< 0.8 秒）：人不可能看清，本地拦一下，避免无谓的服务端拒绝
  if (challengeShownAt && Date.now() - challengeShownAt < 800) {
    msgEl.textContent = '请看清后再选择';
    return;
  }
  submitting = true;
  msgEl.textContent = '';
  // 本次提交属于一次人类交互（点击选项）
  interactionCount += 1;
  try {
    const res = await fetch('/api/captcha/verify', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        challengeId: currentChallengeId,
        answerId,
        interactions: interactionCount,
      }),
    });
    const data = await res.json().catch(() => null);

    if (data && data.ok) {
      // 通过：Cookie 已由服务端写入，30 天内免验证
      stopAnimations();
      stopBlockTimer();
      gateEl.hidden = true;
      const cb = passedCallback;
      passedCallback = null;
      if (cb) cb();
      return;
    }

    if (data && data.code === 'blocked') {
      showBlocked(data);
      return;
    }

    if (data && data.code === 'rate_limited') {
      msgEl.textContent = '操作过于频繁，请稍后再试';
      return;
    }

    // 选错 / 过期 / 过快 / 无交互：直接换一组图，不展示错误次数与封禁规则
    await loadChallenge();
    if (data && (data.code === 'too_fast' || data.code === 'no_interaction')) {
      msgEl.textContent = '请看清后再选择';
    }
  } catch {
    msgEl.textContent = '网络错误，请重试';
  } finally {
    submitting = false;
  }
}

/**
 * 检查验证状态：已验证直接放行；未验证则弹出验证弹窗，
 * 通过后调用 onPassed。
 * @param {() => void} onPassed
 */
export async function ensureCaptcha(onPassed) {
  gateEl = $('captcha-gate');
  gridEl = $('captcha-grid');
  promptEl = $('captcha-prompt');
  msgEl = $('captcha-msg');
  refreshBtn = $('captcha-refresh');
  passedCallback = onPassed;

  const onRefresh = () => {
    msgEl.textContent = '';
    msgEl.classList.remove('blocked');
    loadChallenge().catch(() => {});
  };
  refreshBtn.addEventListener('click', onRefresh);

  /**
   * 记录用户在验证弹窗上的真实交互（点击/触摸/按键）
   * 提交时随答案一起上报，服务端据此拦下纯 HTTP 抓图脚本。
   */
  const bumpInteraction = () => {
    if (gateEl && !gateEl.hidden) interactionCount += 1;
  };
  gateEl.addEventListener('pointerdown', bumpInteraction, { passive: true });
  gateEl.addEventListener('touchstart', bumpInteraction, { passive: true });
  gateEl.addEventListener('keydown', bumpInteraction);

  let status = null;
  try {
    const res = await fetch('/api/captcha/status', {
      credentials: 'same-origin',
      cache: 'no-store',
    });
    if (res.ok) status = await res.json();
  } catch {
    status = null;
  }

  // 网络异常拿不到状态时放行：真正的防护在服务端 API/WS 鉴权，
  // 避免因为短暂网络问题把用户永久挡在验证弹窗。
  if (!status || status.verified) {
    onPassed();
    return;
  }

  gateEl.hidden = false;
  if (status.blocked) {
    showBlocked(status);
    return;
  }
  await loadChallenge();
}
