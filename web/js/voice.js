/**
 * ============================================================
 * 语音客户端（WebSocket 中转 + IMA ADPCM 压缩）
 * ------------------------------------------------------------
 * 链路：
 *   麦克风 → AudioWorklet(采集) → 重采样到 16kHz → ADPCM 编码
 *        → WebSocket 二进制帧 → 服务端加 connId 头转发 → 其它成员
 *        → ADPCM 解码 → AudioBufferSourceNode 按时间轴排队播放
 *
 * 为什么这样设计：
 *   · 不依赖 WebRTC / TURN，任何网络都能通，服务器只转发字节；
 *   · 16kHz ADPCM 约 8KB/s，8 人满员服务器出流量约 3.5Mbps；
 *   · 播放端做了 120ms 抖动缓冲与时钟追赶，弱网下不爆音。
 *
 * 手机后台保活（尽力而为，覆盖 iOS Safari / 鸿蒙浏览器 / 微信内置浏览器）：
 *   1. 循环播放一个「几乎无声」的 WAV（<audio loop>）：
 *      这是移动端浏览器公认最稳的保活方式 —— 系统把它当作在放音频的页面，
 *      不会冻结 JS/WebSocket/音频线程；iOS Safari、Chromium 内核浏览器、
 *      微信 X5 内核都适用（iOS volume 只读 → 用绝对静音波形，其它平台用微幅波形）；
 *   2. iOS 16.4+ 声明 audioSession.type = 'play-and-record'，
 *      把页面登记为「通话类」音频会话，切后台/锁屏时允许继续采集与播放；
 *   3. MediaSession 注册通话控制，锁屏界面可静音/挂断；
 *   4. Wake Lock 防止屏幕自动熄灭（支持的浏览器）；
 *   5. 采集链路保持「被渲染」：AudioWorklet 输出经 0 增益接到 destination，
 *      再加一个只丢弃数据的 MediaRecorder 维持平台级采集会话 ——
 *      Chromium 后台只驱动接到 destination 的音频节点，且 Android 系系统
 *      会掐掉没有活跃采集会话的后台麦克风（鸿蒙浏览器后台麦失效就出在这里）；
 *   6. AudioContext statechange / visibilitychange / pageshow / 看门狗：
 *      切回前台或被系统打断（interrupted）后自动恢复上下文、麦克风与静音循环；
 *      采集停摆、轨道被掐、后台 3A 输出全零时自动重启采集（必要时临时关 3A）。
 *   浏览器没有原生前台服务权限，若系统强制杀进程则无法保活，
 *   这是 Web 的边界。
 * ============================================================
 */

import {
  AdpcmDecoder,
  AdpcmEncoder,
  Resampler,
  VOICE_FRAME_SAMPLES,
  VOICE_SAMPLE_RATE,
} from './codec.js';

const JITTER_BUFFER_SECONDS = 0.12;

function micErrorText(err) {
  const name = err?.name || '';
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return '需要麦克风权限，请在浏览器地址栏或设置中允许后重试';
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return '没有找到可用的麦克风';
  if (name === 'NotReadableError') return '麦克风被其他应用占用';
  return `无法打开麦克风：${err?.message || '未知错误'}`;
}

export class VoiceClient {
  /**
   * @param {object} opts
   * @param {(bytes: Uint8Array) => boolean} opts.sendBinary 发送音频帧，返回是否已交给 WS
   * @param {(msg: string) => void} opts.onError
   * @param {(levels: Map<number, number>, selfConnId: number) => void} [opts.onLevels]
   * @param {() => void} [opts.onToggleMuteRequest]
   * @param {() => void} [opts.onHangupRequest]
   */
  constructor(opts) {
    this.sendBinary = opts.sendBinary;
    this.onError = opts.onError || (() => {});
    this.onLevels = opts.onLevels || (() => {});
    this.onToggleMuteRequest = opts.onToggleMuteRequest || (() => {});
    this.onHangupRequest = opts.onHangupRequest || (() => {});

    this.ctx = null;
    this.workletLoaded = false;
    this.selfConnId = 0;
    this.active = false;
    this.starting = false;
    this.startToken = 0;
    this.muted = false;
    this.networkReady = false;

    this.micStream = null;
    this.sourceNode = null;
    this.workletNode = null;
    /** worklet 输出接到 destination 的 0 增益节点（让采集链路成为被渲染的活跃音频图） */
    this.workletMute = null;
    this.scriptNode = null;
    this.scriptMute = null;
    this.captureActive = false;
    /** 后台保活用 MediaRecorder（丢弃数据，仅维持平台“正在采集”会话） */
    this.keepAliveRecorder = null;
    /** 最近一次收到采集回调的时间 / 最近一次收到非零采样的时间 */
    this.lastCaptureAt = 0;
    this.lastNonZeroAt = 0;
    /** 采集恢复节流与后台全零恢复计数 */
    this.restarting = false;
    this.lastRestartAt = 0;
    this.restartDelay = 2000;
    this.bgZeroRestarts = 0;
    /** 是否临时关闭 3A（回声消除/降噪/自动增益）—— 用于绕过后台 3A 输出全零的 bug */
    this.forceNo3A = false;

    this.encoder = new AdpcmEncoder();
    this.resampler = null;
    this.pending = new Float32Array(0);

    /** @type {Map<number, {decoder: AdpcmDecoder, nextTime: number, sources: Set<AudioBufferSourceNode>}>} */
    this.speakers = new Map();
    this.levels = new Map();
    this.levelTimer = null;

    this.wakeLock = null;
    this.keepAliveOsc = null;
    this.keepAliveGain = null;
    this.prevAudioSessionType = null;

    /* 后台保活：循环播放的静音 <audio> 与看门狗 */
    this.silentAudio = null;
    this.silentUrl = null;
    this.watchdogTimer = null;
    this.ctxStateBound = false;
    this.wxBridgeBound = false;
    this.gestureResumeBound = false;
    this.resumeAttempts = 0;

    this.onVisibilityBound = this.onVisibilityChange.bind(this);
    document.addEventListener('visibilitychange', this.onVisibilityBound);
    /**
     * 页面从 bfcache 恢复 / 从后台唤醒时，浏览器可能把 AudioContext 挂起，
     * pageshow 与 visibilitychange 都监听一次更稳。
     */
    window.addEventListener('pageshow', () => {
      if (this.active) this.tryResumeAudio();
    });
  }

  isSupported() {
    return !!(
      typeof navigator !== 'undefined' &&
      navigator.mediaDevices &&
      navigator.mediaDevices.getUserMedia &&
      (window.AudioContext || window.webkitAudioContext)
    );
  }

  /* ------------------------------------------------------------------ */
  /* 生命周期                                                            */
  /* ------------------------------------------------------------------ */

  /**
   * 用户点击「加入语音」时同步调用，趁用户手势把 AudioContext 建好并解锁自动播放
   */
  async prepare() {
    try {
      await this.ensureContext();
      if (this.ctx && this.ctx.state !== 'running') {
        await this.ctx.resume().catch(() => {});
      }
      /**
       * 必须趁用户手势把静音循环和音频会话解锁
       * ------------------------------------------------------------
       * iOS Safari / 微信内置浏览器要求媒体播放由用户手势触发。
       * 等服务端确认 voice:state 再播放就太晚了（已脱离手势），
       * 所以点击「加入语音」时就先把后台保活音轨启动起来。
       */
      this.setupAudioSession();
      this.setupSilentLoop();
      this.setupMediaSession();
      this.bindResumeOnGesture();
    } catch {
      /* 后面 start 会再报错 */
    }
  }

  /**
   * 服务端确认自己已进入语音后调用，开始采集与播放
   */
  async start(connId) {
    this.selfConnId = connId;
    this.networkReady = true;
    this.muted = false;

    if (!this.isSupported()) {
      this.onError('当前浏览器不支持麦克风采集，请更换 Chrome / Safari / Edge');
      return;
    }
    if (this.active || this.starting) return;
    this.starting = true;
    const token = ++this.startToken;
    // 每次新通话重置采集恢复状态
    this.forceNo3A = false;
    this.bgZeroRestarts = 0;
    this.restartDelay = 2000;
    this.lastRestartAt = 0;
    this.lastCaptureAt = 0;
    this.lastNonZeroAt = 0;

    try {
      await this.ensureContext();
      if (token !== this.startToken) return;
      if (this.ctx.state !== 'running') await this.ctx.resume().catch(() => {});
      if (token !== this.startToken) return;
      this.setupAudioSession();
      this.setupMediaSession();
      this.setupKeepAlive();
      this.setupSilentLoop();
      await this.requestWakeLock();
      await this.startCapture(token);
      if (token !== this.startToken) return;
      this.active = true;
      this.startLevelTimer();
      this.startWatchdog();
    } catch (err) {
      this.cleanupAudio();
      this.onError(micErrorText(err));
    } finally {
      this.starting = false;
    }
  }

  async stop() {
    this.cleanupAudio();
  }

  cleanupAudio() {
    // 递增 token：正在异步启动中的 start() 检查到后会自行放弃
    this.startToken++;
    this.starting = false;
    this.active = false;
    this.networkReady = false;
    this.restarting = false;
    this.forceNo3A = false;
    this.bgZeroRestarts = 0;
    this.restartDelay = 2000;
    this.lastRestartAt = 0;
    this.stopCapture();
    this.clearSpeakers();
    this.stopKeepAlive();
    this.stopSilentLoop();
    this.stopWatchdog();
    this.releaseWakeLock();
    this.teardownMediaSession();
    this.restoreAudioSession();
    this.stopLevelTimer();
    this.levels.clear();
    if (this.ctx && this.ctx.state === 'running') {
      this.ctx.suspend().catch(() => {});
    }
    if (this.levelTimer) {
      clearTimeout(this.levelTimer);
      this.levelTimer = null;
    }
  }

  /** WS 断开/重连时调用：重连后 connId 会变、远端连接全部重建 */
  resetForReconnect(newConnId) {
    this.selfConnId = newConnId;
    this.clearSpeakers();
    this.encoder = new AdpcmEncoder();
    this.pending = new Float32Array(0);
    this.levels.clear();
    this.networkReady = true;
  }

  setNetworkReady(ready) {
    this.networkReady = !!ready;
    if (!ready) {
      this.clearSpeakers();
      this.levels.clear();
    }
  }

  setMuted(muted) {
    this.muted = !!muted;
  }

  get isActive() {
    return this.active;
  }

  /* ------------------------------------------------------------------ */
  /* AudioContext 与采集                                                 */
  /* ------------------------------------------------------------------ */

  async ensureContext() {
    if (this.ctx) return this.ctx;
    let ctx;
    try {
      ctx = new AudioContext({ sampleRate: VOICE_SAMPLE_RATE, latencyHint: 'interactive' });
    } catch {
      ctx = new AudioContext();
    }
    this.ctx = ctx;
    if (Math.abs(ctx.sampleRate - VOICE_SAMPLE_RATE) > 1) {
      this.resampler = new Resampler(ctx.sampleRate, VOICE_SAMPLE_RATE);
    }
    /**
     * 监听 AudioContext 被系统挂起（切后台 / 来电 / 锁屏）
     * state: running / suspended / interrupted（Safari 特有）
     * 只要还在通话中就尝试拉起来，恢复失败也没关系，
     * 看门狗与回到前台的事件会继续重试。
     */
    if (!this.ctxStateBound) {
      this.ctxStateBound = true;
      ctx.addEventListener('statechange', () => {
        if (!this.active) return;
        if (ctx.state !== 'running') {
          ctx.resume().catch(() => {});
        }
      });
    }
    return ctx;
  }

  async startCapture(token = this.startToken) {
    if (this.captureActive) return;
    const ctx = await this.ensureContext();

    /**
     * 音频约束
     * ------------------------------------------------------------
     * 默认开启 3A（回声消除 / 降噪 / 自动增益）：
     *   外放时对方声音会灌回麦克风，没有回声消除会形成啸叫。
     * forceNo3A 为 true 时全部关闭：
     *   部分 Android 14+ / 鸿蒙 Chromium 内核在后台时，
     *   3A 处理器会持续输出全零采样（Chromium issue 502356103），
     *   表现为「后台麦没声音」，关掉 3A 可以恢复采集。
     */
    const constraints = this.forceNo3A
      ? {
          audio: {
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
            channelCount: 1,
          },
          video: false,
        }
      : {
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
            channelCount: 1,
          },
          video: false,
        };

    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    if (token !== this.startToken) {
      for (const t of stream.getTracks()) t.stop();
      return;
    }
    this.micStream = stream;
    this.pending = new Float32Array(0);
    this.encoder = new AdpcmEncoder();
    this.lastCaptureAt = Date.now();
    this.lastNonZeroAt = Date.now();

    // 轨道被系统回收（切后台被系统掐麦）时立刻尝试恢复
    for (const track of stream.getAudioTracks ? stream.getAudioTracks() : []) {
      try {
        track.addEventListener('ended', () => {
          if (this.active) this.ensureCaptureAlive();
        });
        track.addEventListener('mute', () => {
          if (this.active) this.ensureCaptureAlive();
        });
      } catch {
        /* 个别旧浏览器不支持事件，忽略 */
      }
    }

    /**
     * 额外挂一个只丢弃数据的 MediaRecorder
     * ------------------------------------------------------------
     * Android 系浏览器（含鸿蒙浏览器）只有在「正在采集/录制」的会话
     * 被明确登记时，才会给后台页面保留麦克风使用权。
     * AudioWorklet 单独工作时，切后台后系统可能直接掐掉麦克风。
     * MediaRecorder 启动后，浏览器/系统的采集会话保持活跃，
     * 数据在 ondataavailable 里直接丢弃（每 5 秒一片，内存有界）。
     */
    this.startCaptureKeepAliveRecorder(stream);

    const source = ctx.createMediaStreamSource(stream);
    this.sourceNode = source;

    // 优先 AudioWorklet（音频线程，稳定）；失败则退回 ScriptProcessor
    if (ctx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
      try {
        if (!this.workletLoaded) {
          await ctx.audioWorklet.addModule('/audio-worklet.js');
          if (token !== this.startToken) return;
          this.workletLoaded = true;
        }
        /**
         * numberOfOutputs 必须是 1，并且连到 destination（经 0 增益）
         * ------------------------------------------------------------
         * Chromium 的音频图是从 destination 往回拉取的：
         * 之前写成 numberOfOutputs: 0 且不接 destination，
         * 前台时还能被处理，但页面切后台后就可能被优化掉，
         * 表现为「静音循环还在响（页面没冻结），但麦克风没有数据」——
         * 这正是鸿蒙浏览器后台麦失效的原因。
         * 接一个 0 增益节点到 destination：节点成为活跃渲染图的一部分，
         * 后台也会被持续拉取；增益为 0 不会把麦克风声音放出来。
         */
        const node = new AudioWorkletNode(ctx, 'pcm-capture', {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: 1,
          channelCountMode: 'explicit',
        });
        node.port.onmessage = (ev) => {
          if (this.captureActive) this.pushCaptured(ev.data);
        };
        const mute = ctx.createGain();
        mute.gain.value = 0;
        source.connect(node);
        node.connect(mute);
        mute.connect(ctx.destination);
        this.workletNode = node;
        this.workletMute = mute;
        this.captureActive = true;
        return;
      } catch (err) {
        console.warn('[voice] AudioWorklet 不可用，退回 ScriptProcessor', err);
      }
    }

    const bufSize = 1024;
    const node = ctx.createScriptProcessor(bufSize, 1, 1);
    node.onaudioprocess = (ev) => {
      if (!this.captureActive) return;
      const ch = ev.inputBuffer.getChannelData(0);
      this.pushCaptured(new Float32Array(ch));
    };
    // ScriptProcessor 需要连到 destination 才会被驱动；串一个 0 增益节点避免自己听到自己
    const mute = ctx.createGain();
    mute.gain.value = 0;
    source.connect(node);
    node.connect(mute);
    mute.connect(ctx.destination);
    this.scriptNode = node;
    this.scriptMute = mute;
    this.captureActive = true;
  }

  /** 启动只丢弃数据的 MediaRecorder，维持平台级采集会话（后台保麦） */
  startCaptureKeepAliveRecorder(stream) {
    this.stopKeepAliveRecorder();
    if (typeof MediaRecorder === 'undefined') return;
    try {
      let rec;
      try {
        rec = new MediaRecorder(stream, { audioBitsPerSecond: 16000 });
      } catch {
        rec = new MediaRecorder(stream);
      }
      rec.ondataavailable = () => {
        /* 丢弃编码数据，只为让浏览器/系统认为仍在采集 */
      };
      rec.onerror = () => {};
      rec.start(5000);
      this.keepAliveRecorder = rec;
    } catch {
      this.keepAliveRecorder = null;
    }
  }

  stopKeepAliveRecorder() {
    const rec = this.keepAliveRecorder;
    this.keepAliveRecorder = null;
    if (!rec) return;
    try {
      rec.ondataavailable = null;
      rec.onerror = null;
      if (rec.state !== 'inactive') rec.stop();
    } catch {
      /* 忽略 */
    }
  }

  stopCapture() {
    this.captureActive = false;
    this.stopKeepAliveRecorder();
    if (this.workletNode) {
      try {
        this.workletNode.port.onmessage = null;
        this.workletNode.disconnect();
      } catch {
        /* 忽略 */
      }
      this.workletNode = null;
    }
    if (this.workletMute) {
      try {
        this.workletMute.disconnect();
      } catch {
        /* 忽略 */
      }
      this.workletMute = null;
    }
    if (this.scriptNode) {
      try {
        this.scriptNode.onaudioprocess = null;
        this.scriptNode.disconnect();
        this.scriptMute?.disconnect();
      } catch {
        /* 忽略 */
      }
      this.scriptNode = null;
      this.scriptMute = null;
    }
    if (this.sourceNode) {
      try {
        this.sourceNode.disconnect();
      } catch {
        /* 忽略 */
      }
      this.sourceNode = null;
    }
    if (this.micStream) {
      for (const t of this.micStream.getTracks()) {
        try {
          t.stop();
        } catch {
          /* 忽略 */
        }
      }
      this.micStream = null;
    }
    this.pending = new Float32Array(0);
    this.lastCaptureAt = 0;
  }

  /**
   * 采集回调：重采样 → 攒满 320 采样 → ADPCM 编码 → 发送
   */
  pushCaptured(raw) {
    if (!raw || !raw.length) return;

    // 记录采集活性：看门狗据此判断采集链路是否停摆 / 是否全零
    this.lastCaptureAt = Date.now();
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] !== 0) {
        this.lastNonZeroAt = Date.now();
        // 收到真实信号：把重启退避重置回最短，下次异常能尽快恢复
        this.restartDelay = 2000;
        break;
      }
    }

    let samples = this.resampler ? this.resampler.push(raw) : raw;
    if (!samples.length) return;

    // 语音活动检测（仅用于 UI 说话高亮）
    let sum = 0;
    for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
    this.levels.set(this.selfConnId, Math.sqrt(sum / samples.length));
    this.scheduleLevels();

    if (this.pending.length) {
      const merged = new Float32Array(this.pending.length + samples.length);
      merged.set(this.pending);
      merged.set(samples, this.pending.length);
      this.pending = merged;
    } else {
      this.pending = samples.slice ? samples.slice() : new Float32Array(samples);
    }

    while (this.pending.length >= VOICE_FRAME_SAMPLES) {
      const frame = this.pending.slice(0, VOICE_FRAME_SAMPLES);
      this.pending = this.pending.slice(VOICE_FRAME_SAMPLES);
      if (!this.active && !this.captureActive) return;
      // 静音 / 断网时不编码也不发送，保证与接收端解码器状态仍然一致
      if (this.muted || !this.networkReady) continue;
      const bytes = this.encoder.encodeFrame(frame);
      this.sendBinary(bytes);
    }
  }

  /* ------------------------------------------------------------------ */
  /* 播放（服务端转发的音频帧）                                          */
  /* ------------------------------------------------------------------ */

  handleBinary(buffer) {
    if (!this.ctx || !this.active) return;
    if (!(buffer instanceof ArrayBuffer) || buffer.byteLength <= 4) return;

    const view = new DataView(buffer);
    const speakerId = view.getUint32(0, false);
    if (speakerId === this.selfConnId) return;

    const payload = new Uint8Array(buffer, 4);
    if (payload.length === 0) return;

    let st = this.speakers.get(speakerId);
    if (!st) {
      st = { decoder: new AdpcmDecoder(), nextTime: 0, sources: new Set() };
      this.speakers.set(speakerId, st);
    }

    const samples = st.decoder.decodeFrame(payload);

    let sum = 0;
    for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
    this.levels.set(speakerId, Math.sqrt(sum / samples.length));
    this.scheduleLevels();

    const ctx = this.ctx;
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});

    const now = ctx.currentTime;
    let when = st.nextTime;
    if (!when || when < now + 0.02) {
      // 首帧或欠载：重新建立一点抖动缓冲
      when = now + JITTER_BUFFER_SECONDS;
    }
    if (when > now + 0.8) {
      // 积压太多（切后台回来常见）：丢掉旧的，重新对齐
      this.stopSpeakerSources(st);
      when = now + JITTER_BUFFER_SECONDS;
    }

    try {
      const audioBuf = ctx.createBuffer(1, samples.length, VOICE_SAMPLE_RATE);
      audioBuf.copyToChannel(samples, 0);
      const src = ctx.createBufferSource();
      src.buffer = audioBuf;
      src.connect(ctx.destination);
      src.onended = () => {
        st.sources.delete(src);
        try {
          src.disconnect();
        } catch {
          /* 忽略 */
        }
      };
      src.start(when);
      st.sources.add(src);
      st.nextTime = when + audioBuf.duration;
    } catch {
      /* 播放失败忽略，下一帧会重试 */
    }
  }

  /** 语音成员变化时清理已离开者的播放队列 */
  setParticipants(ids) {
    const alive = new Set(ids);
    for (const [speakerId, st] of [...this.speakers.entries()]) {
      if (!alive.has(speakerId)) {
        this.stopSpeakerSources(st);
        this.speakers.delete(speakerId);
        this.levels.delete(speakerId);
      }
    }
  }

  stopSpeakerSources(st) {
    for (const src of st.sources) {
      try {
        src.stop();
      } catch {
        /* 忽略 */
      }
      try {
        src.disconnect();
      } catch {
        /* 忽略 */
      }
    }
    st.sources.clear();
    st.nextTime = 0;
  }

  clearSpeakers() {
    for (const st of this.speakers.values()) this.stopSpeakerSources(st);
    this.speakers.clear();
  }

  /* ------------------------------------------------------------------ */
  /* 说话电平（UI 高亮）                                                 */
  /* ------------------------------------------------------------------ */

  scheduleLevels() {
    if (this.levelTimer) return;
    this.levelTimer = setTimeout(() => {
      this.levelTimer = null;
      if (!this.active) return;
      const map = new Map(this.levels);
      this.onLevels(map, this.selfConnId);
      // 电平衰减：没有新帧进来的说话者下一轮自动归零
      for (const key of [...this.levels.keys()]) {
        this.levels.set(key, this.levels.get(key) * 0.35);
      }
    }, 120);
  }

  startLevelTimer() {
    if (this.levelTimer) return;
    this.levelTimer = setTimeout(() => {
      this.levelTimer = null;
      if (!this.active) return;
      const map = new Map(this.levels);
      this.onLevels(map, this.selfConnId);
      for (const key of [...this.levels.keys()]) {
        this.levels.set(key, this.levels.get(key) * 0.35);
      }
      this.levelTimer = null;
    }, 200);
  }

  stopLevelTimer() {
    if (this.levelTimer) {
      clearTimeout(this.levelTimer);
      this.levelTimer = null;
    }
  }

  /* ------------------------------------------------------------------ */
  /* 后台保活相关                                                        */
  /* ------------------------------------------------------------------ */

  async requestWakeLock() {
    try {
      if (!('wakeLock' in navigator)) return;
      this.wakeLock = await navigator.wakeLock.request('screen');
      this.wakeLock.addEventListener('release', () => {
        this.wakeLock = null;
      });
    } catch {
      /* 不支持或用户拒绝，忽略 */
    }
  }

  releaseWakeLock() {
    try {
      this.wakeLock?.release();
    } catch {
      /* 忽略 */
    }
    this.wakeLock = null;
  }

  onVisibilityChange() {
    if (!this.active && !this.starting) return;
    if (document.visibilityState === 'visible') {
      /**
       * 回到前台：
       *   · 后台临时关闭的 3A 恢复回来（重新开启回声消除），
       *   · 重置后台恢复计数与退避时间，
       *   · 恢复被系统打断的音频上下文、麦克风与 Wake Lock。
       */
      const needRestore3A = this.forceNo3A;
      this.forceNo3A = false;
      this.bgZeroRestarts = 0;
      this.restartDelay = 2000;
      if (needRestore3A && this.active) {
        this.restartCapture();
      } else {
        this.tryResumeAudio();
      }
      if (!this.wakeLock) this.requestWakeLock();
    } else {
      /**
       * 进入后台：
       *   · 确保静音循环音轨在播（系统才会把页面当成「音频应用」而不冻结）；
       *   · 尝试让 AudioContext 保持 running；
       *   · 确保采集链路健康（被系统掐麦/节点被优化掉时自动重启）。
       */
      this.ensureSilentLoopPlaying();
      if (this.ctx && this.ctx.state !== 'running') {
        this.ctx.resume().catch(() => {});
      }
      this.ensureCaptureAlive();
    }
  }

  /**
   * 检测当前平台 <audio>.volume 是否可写
   * ------------------------------------------------------------
   * iOS Safari 的 HTMLMediaElement.volume 是**只读**的：
   *   赋 0.5 之后读回来仍是 1，实际播放也按 100% 音量。
   * 而 Chromium（含鸿蒙浏览器 / 微信 X5）会尊重 volume 设置。
   *
   * 这个差异决定了保活音轨必须用哪种波形：
   *   · volume 可写 → 用微幅 ±1 波形 + volume 0.05：
   *       波形非全零，Chromium 才认为「正在播放音频」而不会冻结页面；
   *       音量极低，人耳听不到。若用全静音，Chromium 会把它优化掉，
   *       切后台后页面被回收（鸿蒙浏览器就是这样失去后台保活的）。
   *   · volume 不可写（iOS）→ 用全静音波形（全 128）：
   *       不依赖 volume，任何播放音量下都绝对无声，
   *       否则微幅波形会被 iOS 按 100% 播成持续的「滴滴」声。
   */
  isVolumeWritable() {
    try {
      // iOS/iPadOS 显式判死：即使某些版本让 volume「看起来能赋值」，
      // 实际播放也按 100% 处理，必须走绝对静音波形
      const ua = navigator.userAgent || '';
      const isIOS =
        /iPhone|iPad|iPod/i.test(ua) ||
        // iPadOS 13+ 桌面模式 UA 伪装成 Mac，靠触摸点数区分
        (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints || 0) > 1);
      if (isIOS) return false;

      const probe = new Audio();
      probe.volume = 0.5;
      return Math.abs(probe.volume - 0.5) < 0.01;
    } catch {
      return false;
    }
  }

  /**
   * 生成一段 1 秒、8kHz 单声道 8bit 的保活 WAV（data URL）
   * @param {number} amplitude 0 = 绝对静音（全 128）；1 = 微幅 ±1 正弦（约 -42dB）
   */
  buildSilentWavDataUrl(amplitude = 0) {
    const sampleRate = 8000;
    const seconds = 1;
    const dataLength = sampleRate * seconds;
    const buffer = new ArrayBuffer(44 + dataLength);
    const view = new DataView(buffer);
    const writeStr = (offset, str) => {
      for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
    };
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + dataLength, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true); // PCM 子块大小
    view.setUint16(20, 1, true); // 格式：PCM
    view.setUint16(22, 1, true); // 声道数
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate, true); // byteRate（8bit 单声道 = 采样率）
    view.setUint16(32, 1, true); // blockAlign
    view.setUint16(34, 8, true); // 位深
    writeStr(36, 'data');
    view.setUint32(40, dataLength, true);
    for (let i = 0; i < dataLength; i++) {
      if (amplitude > 0) {
        // 8bit 无符号：128 为静音基准，±1 的微弱正弦
        const sample = 128 + Math.round(Math.sin((i * 440 * 2 * Math.PI) / sampleRate));
        view.setUint8(44 + i, Math.max(0, Math.min(255, sample)));
      } else {
        // 8bit 无符号：128 就是绝对静音，全部填 128，任何音量下都没有声音
        view.setUint8(44 + i, 128);
      }
    }
    const bytes = new Uint8Array(buffer);
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return `data:audio/wav;base64,${btoa(binary)}`;
  }

  /**
   * 启动后台保活用的循环静音 <audio>
   * ------------------------------------------------------------
   * 为什么用 <audio> 而不是 WebAudio 振荡器：
   *   · iOS Safari 切后台会挂起 WebAudio，但会继续播放 <audio>；
   *   · Chromium（含鸿蒙浏览器 / 微信 X5）不会冻结正在播放音频的页面；
   *   · 必须由用户手势触发（所以 prepare() 里就会调用）。
   */
  setupSilentLoop() {
    if (this.silentAudio) {
      this.ensureSilentLoopPlaying();
      this.setupWeixinBridge();
      return;
    }
    try {
      /**
       * 按平台能力选波形与音量（两者必须配套）：
       *   volume 可写（鸿蒙 / 安卓 Chrome / 桌面）→ ±1 波形 + volume 0.05
       *     （全静音会被 Chromium 视作无有效音频而优化掉，切后台被回收）；
       *   volume 只读（iOS Safari）→ 全静音波形（不依赖 volume，绝对无声）。
       */
      const volumeWritable = this.isVolumeWritable();
      const amplitude = volumeWritable ? 1 : 0;
      // 每次新建都按当前平台能力生成，不跨次缓存，避免 amplitude 与平台判断不一致
      this.silentUrl = this.buildSilentWavDataUrl(amplitude);
      const audio = new Audio(this.silentUrl);
      audio.loop = true;
      audio.preload = 'auto';
      audio.volume = volumeWritable ? 0.05 : 0;
      audio.setAttribute('playsinline', '');
      audio.setAttribute('webkit-playsinline', '');
      audio.style.cssText =
        'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0.01;pointer-events:none;';
      document.body.appendChild(audio);
      this.silentAudio = audio;

      // 被系统/浏览器暂停时（切后台、来电打断）仍在通话中就自动重播
      audio.addEventListener('pause', () => {
        if (this.active || this.starting) {
          setTimeout(() => this.ensureSilentLoopPlaying(), 300);
        }
      });
      audio.addEventListener('error', () => {
        /* 单个浏览器不支持时忽略，不影响语音主流程 */
      });
    } catch {
      this.silentAudio = null;
      return;
    }
    this.ensureSilentLoopPlaying();
    this.setupWeixinBridge();
  }

  ensureSilentLoopPlaying() {
    const audio = this.silentAudio;
    if (!audio || !audio.paused) return;
    try {
      const p = audio.play();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch {
      /* 忽略：等待下一次手势/看门狗重试 */
    }
  }

  stopSilentLoop() {
    const audio = this.silentAudio;
    this.silentAudio = null;
    if (!audio) return;
    try {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      if (audio.parentNode) audio.parentNode.removeChild(audio);
    } catch {
      /* 忽略 */
    }
  }

  /**
   * 微信内置浏览器：等 WeixinJSBridge 就绪后再触发一次播放；
   * 微信 iOS/安卓的 X5 内核对媒体播放时机有额外限制。
   */
  setupWeixinBridge() {
    if (this.wxBridgeBound) return;
    this.wxBridgeBound = true;
    document.addEventListener(
      'WeixinJSBridgeReady',
      () => {
        if (this.active || this.starting || this.silentAudio) {
          this.ensureSilentLoopPlaying();
        }
      },
      false,
    );
    try {
      if (typeof window.WeixinJSBridge !== 'undefined') {
        this.ensureSilentLoopPlaying();
      }
    } catch {
      /* 忽略 */
    }
  }

  /**
   * 通话期间每次用户触碰页面都尝试恢复音频上下文
   * （iOS 从「被来电打断」恢复时，必须重新获得用户激活）
   */
  bindResumeOnGesture() {
    if (this.gestureResumeBound) return;
    this.gestureResumeBound = true;
    const onGesture = () => {
      if (this.active) this.tryResumeAudio();
    };
    document.addEventListener('pointerdown', onGesture, { passive: true });
    document.addEventListener('touchstart', onGesture, { passive: true });
    document.addEventListener('keydown', onGesture);
  }

  /**
   * 通话进行中的「自愈」：
   *   1. AudioContext 不是 running → resume；
   *   2. 静音循环被暂停 → 重播；
   *   3. 麦克风轨道被系统结束 → 重新采集。
   */
  tryResumeAudio() {
    if (!this.active && !this.starting) return;
    try {
      if (this.ctx && this.ctx.state !== 'running') {
        this.ctx.resume().catch(() => {});
      }
      this.ensureSilentLoopPlaying();
      this.ensureCaptureAlive();
    } catch {
      /* 忽略 */
    }
  }

  /** 看门狗：每 1.5 秒检查一次保活状态（后台时会被浏览器降频，属正常） */
  startWatchdog() {
    this.stopWatchdog();
    this.watchdogTimer = setInterval(() => {
      if (!this.active) return;
      this.ensureSilentLoopPlaying();
      if (this.ctx && this.ctx.state !== 'running') this.ctx.resume().catch(() => {});
      // 采集链路自愈：前台后台都检查（后台被系统掐麦/节点停摆时自动重启）
      this.ensureCaptureAlive();
      if (document.visibilityState === 'hidden') {
        this.ensureBackgroundCapture();
        return;
      }
      this.tryResumeAudio();
      if (!this.wakeLock) this.requestWakeLock();
    }, 1500);
  }

  stopWatchdog() {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  /**
   * 采集链路自愈
   * ------------------------------------------------------------
   * 检测三种失效并重启采集（复用同一个 AudioContext 与 selfConnId）：
   *   1. 麦克风轨道 ended / muted（系统切后台掐麦、来电打断）；
   *   2. captureActive 但 2.5 秒没有收到采集回调（节点被浏览器后台优化掉）；
   *   3. 没有任何 micStream。
   * 重启有退避（2s 起、每次翻倍、最长 30s），后台权限被拒时静默等待下一次重试；
   * 一旦收到非零采样就把退避重置回 2s。
   */
  ensureCaptureAlive() {
    if (!this.active || this.starting || this.restarting) return;
    const now = Date.now();
    const stream = this.micStream;
    const tracks = stream && stream.getAudioTracks ? stream.getAudioTracks() : [];

    const dead = !stream || tracks.length === 0 || tracks.some((t) => t.readyState !== 'live');
    const mutedTrack = tracks.some((t) => t.muted === true);
    const stalled =
      this.captureActive && this.lastCaptureAt > 0 && now - this.lastCaptureAt > 2500;

    if (!dead && !mutedTrack && !stalled) return;
    if (now - this.lastRestartAt < this.restartDelay) return;

    this.lastRestartAt = now;
    this.restartDelay = Math.min(30000, Math.max(2000, this.restartDelay * 2));
    this.restartCapture();
  }

  /**
   * 后台采集兜底
   * ------------------------------------------------------------
   * 1. 保活 MediaRecorder 掉了（被系统回收）→ 重新挂上；
   * 2. 采集回调仍在，但持续输出精确全零超过 5 秒——
   *    典型原因是 3A（回声消除/降噪/自动增益）在后台被浏览器停掉后
   *    输出全零（Android 14+ Chromium 已知问题，鸿蒙浏览器同样存在）。
   *    处理：关闭 3A 重启采集；每次后台最多尝试 2 次，避免反复重启耗电。
   */
  ensureBackgroundCapture() {
    if (!this.keepAliveRecorder && this.micStream) {
      this.startCaptureKeepAliveRecorder(this.micStream);
    }
    if (this.muted || !this.captureActive) return;
    const now = Date.now();
    // 回调停摆由 ensureCaptureAlive 处理，这里只处理「有回调但全零」
    if (!this.lastCaptureAt || now - this.lastCaptureAt > 2500) return;
    if (now - this.lastNonZeroAt < 5000) return;
    if (this.bgZeroRestarts >= 2) return;
    if (now - this.lastRestartAt < 5000) return;

    this.bgZeroRestarts++;
    this.forceNo3A = true;
    this.lastNonZeroAt = now;
    this.lastRestartAt = now;
    this.restartCapture();
  }

  /** 重启麦克风采集（保留 connId 与音频上下文） */
  async restartCapture() {
    if (!this.active || this.restarting) return;
    this.restarting = true;
    const token = this.startToken;
    try {
      this.captureActive = false;
      this.stopCapture();
      this.encoder = new AdpcmEncoder();
      this.pending = new Float32Array(0);
      await this.startCapture(token);
      this.lastCaptureAt = Date.now();
    } catch {
      /* 后台被系统禁止开麦等：忽略，由看门狗退避重试 */
    } finally {
      this.restarting = false;
    }
  }

  /** iOS 16.4+ Safari：声明为「播放与录音」音频会话，后台/锁屏更容易保活 */
  setupAudioSession() {
    try {
      if (navigator.audioSession) {
        // 只记录一次原始值：prepare 与 start 都会调用本方法，
        // 重复记录会把 'play-and-record' 当成原值，导致退出后无法恢复
        if (this.prevAudioSessionType === null) {
          this.prevAudioSessionType = navigator.audioSession.type;
        }
        navigator.audioSession.type = 'play-and-record';
      }
    } catch {
      /* 忽略 */
    }
  }

  restoreAudioSession() {
    try {
      if (navigator.audioSession && this.prevAudioSessionType) {
        navigator.audioSession.type = this.prevAudioSessionType;
      }
    } catch {
      /* 忽略 */
    }
    this.prevAudioSessionType = null;
  }

  setupMediaSession() {
    try {
      if (!('mediaSession' in navigator)) return;
      if (typeof MediaMetadata !== 'undefined') {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: '语音通话中',
          artist: '临时聊天室',
          album: '通话已接通',
        });
      }
      navigator.mediaSession.playbackState = 'playing';
      const set = (action, fn) => {
        try {
          navigator.mediaSession.setActionHandler(action, fn);
        } catch {
          /* 该动作不支持 */
        }
      };
      set('togglemicrophone', () => this.onToggleMuteRequest());
      set('hangup', () => this.onHangupRequest());
    } catch {
      /* 忽略 */
    }
  }

  teardownMediaSession() {
    try {
      if (!('mediaSession' in navigator)) return;
      navigator.mediaSession.playbackState = 'none';
      navigator.mediaSession.setActionHandler('togglemicrophone', null);
      navigator.mediaSession.setActionHandler('hangup', null);
      navigator.mediaSession.metadata = null;
    } catch {
      /* 忽略 */
    }
  }

  /**
   * 极低电平（约 -90dB）的 WebAudio 持续振荡器
   * 与静音 <audio> 并用：Chromium 系浏览器下双保险；
   * 音量低于任何设备底噪，不会被人耳听到。
   */
  setupKeepAlive() {
    if (!this.ctx || this.keepAliveOsc) return;
    try {
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = 60;
      gain.gain.value = 0.00003;
      osc.connect(gain);
      gain.connect(this.ctx.destination);
      osc.start();
      this.keepAliveOsc = osc;
      this.keepAliveGain = gain;
    } catch {
      /* 忽略 */
    }
  }

  stopKeepAlive() {
    try {
      this.keepAliveOsc?.stop();
      this.keepAliveOsc?.disconnect();
      this.keepAliveGain?.disconnect();
    } catch {
      /* 忽略 */
    }
    this.keepAliveOsc = null;
    this.keepAliveGain = null;
  }
}
