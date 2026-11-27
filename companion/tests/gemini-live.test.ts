import { describe, it, expect, vi } from 'vitest';
import { GeminiLiveBridge, DEFAULT_LIVE_MODEL } from '../src/gemini-live.js';

describe('GeminiLiveBridge', () => {
  it('defaults to gemini-3.8-live and streams 16kHz PCM + throttled 1 FPS JPEG', async () => {
    let capturedCallbacks: any = null;
    let capturedParams: any = null;
    const sendRealtimeInput = vi.fn();
    const sendToolResponse = vi.fn();
    const close = vi.fn();

    const fakeClient = {
      live: {
        connect: vi.fn(async (params: any) => {
          capturedParams = params;
          capturedCallbacks = params.callbacks;
          return { sendRealtimeInput, sendToolResponse, close };
        }),
      },
    };

    const bridge = new GeminiLiveBridge({
      client: fakeClient as any,
      videoFps: 1,
      onCaptureSnapshot: vi.fn(async () => ({ savedPath: '/tmp/snap.jpg', bytes: 1234 })),
      onSetLed: vi.fn(),
    });

    expect(DEFAULT_LIVE_MODEL).toBe('gemini-3.8-live');

    const outputs: Buffer[] = [];
    const transcripts: Array<{ role: string; text: string }> = [];
    let interruptedCount = 0;

    bridge.on('audioOutput', (pcm: Buffer) => outputs.push(pcm));
    bridge.on('transcript', (t) => transcripts.push(t));
    bridge.on('interrupted', () => interruptedCount++);

    await bridge.connect();
    expect(capturedParams.model).toBe('gemini-3.8-live');
    expect(capturedParams.config.inputAudioTranscription).toEqual({});
    expect(capturedParams.config.outputAudioTranscription).toEqual({});

    // Stream PCM audio
    const pcm = Buffer.from([1, 2, 3, 4]);
    bridge.sendAudioPcm(pcm);
    expect(sendRealtimeInput).toHaveBeenCalledWith({
      audio: {
        mimeType: 'audio/pcm;rate=16000',
        data: pcm.toString('base64'),
      },
    });

    // Stream video frames — 2nd frame within 1000ms should be throttled
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    expect(bridge.sendVideoJpeg(jpeg, 1000)).toBe(true);
    expect(bridge.sendVideoJpeg(jpeg, 1400)).toBe(false);
    expect(bridge.sendVideoJpeg(jpeg, 2050)).toBe(true);
    expect(sendRealtimeInput).toHaveBeenCalledWith({
      video: {
        mimeType: 'image/jpeg',
        data: jpeg.toString('base64'),
      },
    });

    // Simulate incoming Gemini audio, transcript, interruption, and tool call
    const modelAudio = Buffer.from([9, 8, 7, 6]);
    capturedCallbacks.onmessage({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: modelAudio.toString('base64') } }],
        },
        inputTranscription: { text: 'What is this?' },
        outputTranscription: { text: 'That is a circuit board.' },
        interrupted: true,
      },
    });

    expect(outputs).toHaveLength(1);
    expect(outputs[0].equals(modelAudio)).toBe(true);
    expect(transcripts).toEqual([
      { role: 'user', text: 'What is this?' },
      { role: 'assistant', text: 'That is a circuit board.' },
    ]);
    expect(interruptedCount).toBe(1);

    // Simulate live tool call
    await capturedCallbacks.onmessage({
      toolCall: {
        functionCalls: [
          { id: 'call-1', name: 'capture_highres_snapshot', args: { reason: 'inspect label' } },
        ],
      },
    });

    expect(sendToolResponse).toHaveBeenCalledWith({
      functionResponses: [
        {
          id: 'call-1',
          name: 'capture_highres_snapshot',
          response: { ok: true, savedPath: '/tmp/snap.jpg', bytes: 1234 },
        },
      ],
    });

    await bridge.disconnect();
    expect(close).toHaveBeenCalled();
  });
});
