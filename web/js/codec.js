/**
 * ============================================================
 * 轻量语音编解码（IMA ADPCM）+ 重采样
 * ------------------------------------------------------------
 * 为什么自己写 ADPCM：
 *   · 服务器只中转字节，不做转码，客户端编码后体积必须小；
 *   · 16kHz 单声道 PCM 是 32KB/s，8 人满员对 2C 小水管压力大；
 *   · IMA ADPCM 4bit 压缩后约 8KB/s，语音质量接近 16kHz PCM，
 *     编解码只有几十行，任何浏览器都能跑，无需 WASM/第三方库。
 *
 * 帧格式：
 *   固定 20ms 一帧，16kHz → 320 个采样 → 160 字节。
 *   每个字节低 4 位先、高 4 位后（与解码端严格对应）。
 *
 * 注意：编码器与解码器的预测器状态必须跨帧连续，
 *      所以不能丢帧（WebSocket 是 TCP，天然有序可靠）。
 * ============================================================
 */

const INDEX_TABLE = [-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8];

const STEP_TABLE = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66,
  73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408,
  449, 494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066,
  2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630,
  9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794,
  32767,
];

export const VOICE_SAMPLE_RATE = 16000;
export const VOICE_FRAME_SAMPLES = 320; // 20ms @ 16kHz
export const VOICE_FRAME_BYTES = VOICE_FRAME_SAMPLES / 2; // 160

export class AdpcmEncoder {
  constructor() {
    this.index = 0;
    this.pred = 0;
  }

  /** @param {Float32Array} input 长度必须为偶数 */
  encodeFrame(input) {
    const len = input.length & ~1;
    const out = new Uint8Array(len >> 1);
    let index = this.index;
    let pred = this.pred;
    let nib = 0;

    for (let i = 0; i < len; i++) {
      let s = Math.round(input[i] * 32767);
      if (s > 32767) s = 32767;
      else if (s < -32768) s = -32768;

      const step = STEP_TABLE[index];
      let diff = s - pred;
      let code = 0;
      if (diff < 0) {
        code = 8;
        diff = -diff;
      }
      let vpdiff = step >> 3;
      if (diff >= step) {
        code |= 4;
        diff -= step;
        vpdiff += step;
      }
      const step2 = step >> 1;
      if (diff >= step2) {
        code |= 2;
        diff -= step2;
        vpdiff += step2;
      }
      const step3 = step >> 2;
      if (diff >= step3) {
        code |= 1;
        vpdiff += step3;
      }
      if (code & 8) pred -= vpdiff;
      else pred += vpdiff;
      if (pred > 32767) pred = 32767;
      else if (pred < -32768) pred = -32768;

      index += INDEX_TABLE[code & 7];
      if (index < 0) index = 0;
      else if (index > 88) index = 88;

      if ((i & 1) === 0) {
        nib = code;
      } else {
        out[i >> 1] = nib | (code << 4);
      }
    }

    this.index = index;
    this.pred = pred;
    return out;
  }
}

export class AdpcmDecoder {
  constructor() {
    this.index = 0;
    this.pred = 0;
  }

  /** @param {Uint8Array} bytes */
  decodeFrame(bytes) {
    const out = new Float32Array(bytes.length * 2);
    let index = this.index;
    let pred = this.pred;

    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i];
      for (let half = 0; half < 2; half++) {
        const code = half === 0 ? b & 0x0f : (b >> 4) & 0x0f;
        const step = STEP_TABLE[index];
        let vpdiff = step >> 3;
        if (code & 4) vpdiff += step;
        if (code & 2) vpdiff += step >> 1;
        if (code & 1) vpdiff += step >> 2;
        if (code & 8) pred -= vpdiff;
        else pred += vpdiff;
        if (pred > 32767) pred = 32767;
        else if (pred < -32768) pred = -32768;

        index += INDEX_TABLE[code & 7];
        if (index < 0) index = 0;
        else if (index > 88) index = 88;

        out[i * 2 + half] = pred / 32768;
      }
    }

    this.index = index;
    this.pred = pred;
    return out;
  }
}

/**
 * 线性插值重采样器
 * ------------------------------------------------------------
 * AudioContext 在部分浏览器无法强制 16kHz（比如老 iOS Safari），
 * 这时用默认采样率采集，再在本地重采样到 16kHz 再编码。
 * 用相位累积保证跨帧连续，不会每帧丢一个采样。
 */
export class Resampler {
  constructor(srcRate, dstRate = VOICE_SAMPLE_RATE) {
    this.step = srcRate / dstRate;
    this.buf = new Float32Array(0);
    this.pos = 0;
  }

  push(input) {
    if (Math.abs(this.step - 1) < 1e-9) {
      return input;
    }
    const merged = new Float32Array(this.buf.length + input.length);
    merged.set(this.buf);
    merged.set(input, this.buf.length);

    const out = [];
    let pos = this.pos;
    while (pos + 1 < merged.length) {
      const i = Math.floor(pos);
      const f = pos - i;
      out.push(merged[i] * (1 - f) + merged[i + 1] * f);
      pos += this.step;
    }
    const consumed = Math.floor(pos);
    this.buf = merged.slice(consumed);
    this.pos = pos - consumed;
    return Float32Array.from(out);
  }
}
