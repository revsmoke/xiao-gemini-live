export type EchoGuardMode = 'headphones' | 'speakers';

export interface EchoGuardConfig {
  mode: EchoGuardMode;
  bargeInRms: number; // 16-bit PCM RMS threshold for speaker barge-in (e.g. 3400)
  hangoverMs: number; // Post-speech echo decay guard window in ms
}

export interface EchoGuardDecision {
  shouldSend: boolean;
  gated: boolean;
  bargeInTriggered: boolean;
  rms: number;
  dbfs: number;
  pcm: Buffer;
}

export function computePcm16Rms(pcm: Buffer): number {
  const sampleCount = Math.floor(pcm.length / 2);
  if (sampleCount === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i++) {
    const s = pcm.readInt16LE(i * 2);
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / sampleCount);
}

export function rmsToDbfs(rms: number): number {
  if (rms <= 1) return -96;
  return 20 * Math.log10(rms / 32768);
}

export class EchoGuard {
  private config: EchoGuardConfig;
  private assistantPlaybackEndMs: number | null = null;
  private bargeInGraceUntilMs: number | null = null;

  constructor(config?: Partial<EchoGuardConfig>) {
    this.config = {
      mode: config?.mode === 'headphones' ? 'headphones' : 'speakers',
      bargeInRms:
        typeof config?.bargeInRms === 'number' && Number.isFinite(config.bargeInRms) && config.bargeInRms > 0
          ? config.bargeInRms
          : 3400,
      hangoverMs:
        typeof config?.hangoverMs === 'number' && Number.isFinite(config.hangoverMs) && config.hangoverMs >= 0
          ? config.hangoverMs
          : 380,
    };
  }

  getConfig(): EchoGuardConfig {
    return { ...this.config };
  }

  updateConfig(partial: Partial<EchoGuardConfig>): void {
    if (partial.mode === 'headphones' || partial.mode === 'speakers') {
      this.config.mode = partial.mode;
    }
    if (typeof partial.bargeInRms === 'number' && Number.isFinite(partial.bargeInRms) && partial.bargeInRms > 0) {
      this.config.bargeInRms = partial.bargeInRms;
    }
    if (typeof partial.hangoverMs === 'number' && Number.isFinite(partial.hangoverMs) && partial.hangoverMs >= 0) {
      this.config.hangoverMs = partial.hangoverMs;
    }
  }

  markAssistantSpeaking(nowMs = Date.now(), chunkDurationMs = 0): void {
    if (this.bargeInGraceUntilMs !== null && nowMs < this.bargeInGraceUntilMs) {
      // Ignore in-flight assistant audio chunks right after user barged in
      return;
    }
    const base = this.assistantPlaybackEndMs !== null && this.assistantPlaybackEndMs > nowMs
      ? this.assistantPlaybackEndMs
      : nowMs;
    const duration = Number.isFinite(chunkDurationMs) && chunkDurationMs > 0 ? chunkDurationMs : 0;
    this.assistantPlaybackEndMs = Math.min(nowMs + 8000, base + duration);
  }

  clearAssistantSpeaking(): void {
    this.assistantPlaybackEndMs = null;
    this.bargeInGraceUntilMs = null;
  }

  isAssistantActive(nowMs = Date.now()): boolean {
    if (this.assistantPlaybackEndMs === null) return false;
    return nowMs <= this.assistantPlaybackEndMs + this.config.hangoverMs;
  }

  process(pcm: Buffer, nowMs = Date.now()): EchoGuardDecision {
    const rms = computePcm16Rms(pcm);
    const dbfs = rmsToDbfs(rms);

    if (this.config.mode === 'headphones') {
      return {
        shouldSend: true,
        gated: false,
        bargeInTriggered: false,
        rms,
        dbfs,
        pcm,
      };
    }

    const assistantActive = this.isAssistantActive(nowMs);
    if (!assistantActive) {
      return {
        shouldSend: true,
        gated: false,
        bargeInTriggered: false,
        rms,
        dbfs,
        pcm,
      };
    }

    if (rms >= this.config.bargeInRms) {
      this.assistantPlaybackEndMs = null;
      this.bargeInGraceUntilMs = nowMs + 600;
      return {
        shouldSend: true,
        gated: false,
        bargeInTriggered: true,
        rms,
        dbfs,
        pcm,
      };
    }

    return {
      shouldSend: false,
      gated: true,
      bargeInTriggered: false,
      rms,
      dbfs,
      pcm,
    };
  }
}
