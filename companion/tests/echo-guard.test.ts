import { describe, it, expect } from 'vitest';
import { EchoGuard, computePcm16Rms } from '../src/echo-guard.js';

function makeSinePcm(amplitude: number, samples = 640): Buffer {
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const val = Math.round(amplitude * Math.sin((2 * Math.PI * 440 * i) / 16000));
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, val)), i * 2);
  }
  return buf;
}

describe('EchoGuard', () => {
  it('computes accurate RMS on 16-bit signed LE PCM buffers', () => {
    const quiet = makeSinePcm(100);
    const loud = makeSinePcm(10000);
    expect(computePcm16Rms(quiet)).toBeGreaterThan(60);
    expect(computePcm16Rms(quiet)).toBeLessThan(80);
    expect(computePcm16Rms(loud)).toBeGreaterThan(6900);
    expect(computePcm16Rms(loud)).toBeLessThan(7200);
  });

  it('passes all audio untouched in headphones mode even while assistant speaks', () => {
    const guard = new EchoGuard({ mode: 'headphones', bargeInRms: 3500, hangoverMs: 300 });
    guard.markAssistantSpeaking(1000);

    const soft = makeSinePcm(500);
    const decision = guard.process(soft, 1050);
    expect(decision.shouldSend).toBe(true);
    expect(decision.bargeInTriggered).toBe(false);
    expect(decision.pcm.equals(soft)).toBe(true);
  });

  it('suppresses low-level speaker echo while assistant speaks in speakers mode', () => {
    const guard = new EchoGuard({ mode: 'speakers', bargeInRms: 3500, hangoverMs: 350 });
    guard.markAssistantSpeaking(1000);

    const echo = makeSinePcm(900);
    const duringSpeech = guard.process(echo, 1100);
    expect(duringSpeech.shouldSend).toBe(false);
    expect(duringSpeech.gated).toBe(true);

    // Still gated inside hangover window
    const inHangover = guard.process(echo, 1300);
    expect(inHangover.shouldSend).toBe(false);

    // Passes after hangover window expires
    const afterHangover = guard.process(echo, 1400);
    expect(afterHangover.shouldSend).toBe(true);
    expect(afterHangover.gated).toBe(false);
  });

  it('allows loud speech to break through immediately for barge-in in speakers mode', () => {
    const guard = new EchoGuard({ mode: 'speakers', bargeInRms: 3500, hangoverMs: 350 });
    guard.markAssistantSpeaking(1000);

    const loudUser = makeSinePcm(9000);
    const decision = guard.process(loudUser, 1050);
    expect(decision.shouldSend).toBe(true);
    expect(decision.bargeInTriggered).toBe(true);
  });
});
