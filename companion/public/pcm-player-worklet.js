// 24 kHz 16-bit PCM -> native AudioContext sampleRate streaming ring-buffer player
// Supports instant flush on barge-in / interruption and clean underrun handling.
class PcmPlayerWorklet extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.inputSampleRate = options?.processorOptions?.inputSampleRate ?? 24000;
    this.capacity = 24000 * 12; // 12 seconds ring buffer
    this.ring = new Float32Array(this.capacity);
    this.readPos = 0;
    this.writePos = 0;
    this.available = 0;
    this.resamplePhase = 0;
    this.ratio = this.inputSampleRate / sampleRate;
    this.lastSample = 0;

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === 'clear') {
        this.readPos = 0;
        this.writePos = 0;
        this.available = 0;
        this.resamplePhase = 0;
        this.lastSample = 0;
        return;
      }
      if (msg.type === 'pcm' && msg.samples instanceof Float32Array) {
        this.enqueue(msg.samples);
      }
    };
  }

  enqueue(samples) {
    const n = samples.length;
    for (let i = 0; i < n; i++) {
      if (this.available >= this.capacity) {
        this.readPos = (this.readPos + 1) % this.capacity;
        this.available--;
      }
      this.ring[this.writePos] = samples[i];
      this.writePos = (this.writePos + 1) % this.capacity;
      this.available++;
    }
  }

  popSample() {
    if (this.available <= 0) return 0;
    const s = this.ring[this.readPos];
    this.readPos = (this.readPos + 1) % this.capacity;
    this.available--;
    return s;
  }

  process(_inputs, outputs) {
    const out = outputs[0]?.[0];
    if (!out) return true;

    if (this.available < 2) {
      out.fill(0);
      this.resamplePhase = 0;
      this.lastSample = 0;
      return true;
    }

    for (let i = 0; i < out.length; i++) {
      while (this.resamplePhase >= 1.0 && this.available > 0) {
        this.lastSample = this.popSample();
        this.resamplePhase -= 1.0;
      }
      if (this.available === 0) {
        // Prevent mid-block underrun from accumulating runaway resamplePhase or holding flat DC
        out.fill(0, i);
        this.resamplePhase = 0;
        this.lastSample = 0;
        break;
      }
      const nextSample = this.ring[this.readPos];
      out[i] = this.lastSample + (nextSample - this.lastSample) * this.resamplePhase;
      this.resamplePhase += this.ratio;
    }

    return true;
  }
}

registerProcessor('pcm-player-worklet', PcmPlayerWorklet);
