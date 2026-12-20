/**
 * 麦克风采集 AudioWorklet
 * ------------------------------------------------------------
 * 在音频线程里按 20ms 攒够一批采样后发给主线程，
 * 主线程负责重采样、ADPCM 编码、经 WebSocket 发送。
 *
 * 为什么要攒 20ms 再发：
 *   process() 每次只给 128 个采样（约 2.7~8ms），
 *   逐块 postMessage 次数太多；攒到 20ms 一帧后消息量降为 50 次/秒。
 */
class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    // 按当前采样率算出 20ms 对应的样本数（默认 48k → 960）
    this.frameSize = Math.max(128, Math.round(sampleRate * 0.02));
    this.buf = new Float32Array(this.frameSize);
    this.len = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const ch0 = input[0];
    if (!ch0) return true;

    for (let i = 0; i < ch0.length; i++) {
      this.buf[this.len++] = ch0[i];
      if (this.len >= this.frameSize) {
        const out = this.buf;
        this.port.postMessage(out, [out.buffer]);
        this.buf = new Float32Array(this.frameSize);
        this.len = 0;
      }
    }
    return true;
  }
}

registerProcessor('pcm-capture', PcmCaptureProcessor);
