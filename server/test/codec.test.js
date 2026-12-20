import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AdpcmEncoder,
  AdpcmDecoder,
  Resampler,
  VOICE_FRAME_SAMPLES,
} from '../../web/js/codec.js';

function sine(freq, rate, n, phase = 0) {
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = 0.5 * Math.sin(((i + phase) * 2 * Math.PI * freq) / rate);
  }
  return out;
}

test('ADPCM 编码解码往返：正弦波质量可用（SNR > 15dB）', () => {
  const src = sine(440, 16000, VOICE_FRAME_SAMPLES * 50);
  const enc = new AdpcmEncoder();
  const dec = new AdpcmDecoder();
  const out = new Float32Array(src.length);
  let offset = 0;
  for (let i = 0; i < src.length; i += VOICE_FRAME_SAMPLES) {
    const frame = src.subarray(i, i + VOICE_FRAME_SAMPLES);
    const bytes = enc.encodeFrame(frame);
    assert.equal(bytes.length, VOICE_FRAME_SAMPLES / 2);
    const decoded = dec.decodeFrame(bytes);
    out.set(decoded, offset);
    offset += decoded.length;
  }
  assert.equal(offset, src.length);

  // 跳过开头收敛段
  let sig = 0;
  let noise = 0;
  for (let i = 800; i < src.length; i++) {
    sig += src[i] * src[i];
    const d = src[i] - out[i];
    noise += d * d;
  }
  const snr = 10 * Math.log10(sig / noise);
  assert.ok(snr > 15, `SNR 太低: ${snr.toFixed(2)}dB`);
});

test('ADPCM 静音帧编码后接近静音', () => {
  const enc = new AdpcmEncoder();
  const dec = new AdpcmDecoder();
  const silent = new Float32Array(VOICE_FRAME_SAMPLES);
  const bytes = enc.encodeFrame(silent);
  const out = dec.decodeFrame(bytes);
  let max = 0;
  for (const v of out) max = Math.max(max, Math.abs(v));
  assert.ok(max < 0.001, `静音解码出现噪声: ${max}`);
});

test('重采样器连续两帧后长度稳定在 16000Hz 对应长度', () => {
  const r = new Resampler(48000, 16000);
  const inFrame = new Float32Array(960); // 20ms @ 48k
  const out1 = r.push(inFrame);
  assert.equal(out1.length, 320);
  const out2 = r.push(inFrame);
  assert.equal(out2.length, 320);
});

test('重采样器非整数倍率（44100→16000）长期不漂移', () => {
  const r = new Resampler(44100, 16000);
  let total = 0;
  for (let i = 0; i < 20; i++) {
    total += r.push(new Float32Array(882)).length; // 20ms @ 44.1k
  }
  // 20 * 20ms = 400ms → 6400 样本，允许 ±2
  assert.ok(Math.abs(total - 6400) <= 2, `输出样本数漂移: ${total}`);
});
