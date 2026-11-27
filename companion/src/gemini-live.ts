import { EventEmitter } from 'node:events';
import { GoogleGenAI, Modality, Type, type LiveServerMessage, type Session } from '@google/genai';
import { LedMode } from './protocol.js';

export const DEFAULT_LIVE_MODEL = 'gemini-3.8-live';

export const AVAILABLE_LIVE_MODELS = [
  { id: 'gemini-3.8-live', label: 'Gemini 3.8 Live (Latest — Recommended)' },
  { id: 'gemini-3.8-live-extended-thinking', label: 'Gemini 3.8 Live Extended Thinking' },
  { id: 'gemini-3.1-flash-live-preview', label: 'Gemini 3.1 Flash Live Preview' },
  { id: 'gemini-2.5-flash-native-audio-latest', label: 'Gemini 2.5 Flash Native Audio' },
] as const;

export const AVAILABLE_VOICES = ['Aoede', 'Puck', 'Charon', 'Kore', 'Fenrir', 'Zephyr'] as const;

export const DEFAULT_SYSTEM_INSTRUCTION =
  'You are a sharp, warm, concise real-time vision and voice assistant running through a Seeed Studio XIAO ESP32S3 Sense camera and microphone. ' +
  'You continuously see live camera frames from the user and hear their voice. ' +
  'Speak naturally and concisely — keep answers crisp unless the user asks for deep detail. ' +
  'When describing what you see, be specific and practical. ' +
  'You can call capture_highres_snapshot to save a crisp photo when asked to save or capture what you see, or set_board_led to signal the user on the microcontroller LED.';

export interface SnapshotResult {
  savedPath: string;
  bytes: number;
  url?: string;
}

export interface GeminiLiveBridgeOptions {
  apiKey?: string;
  model?: string;
  voice?: string;
  systemInstruction?: string;
  videoFps?: number;
  enableGoogleSearch?: boolean;
  client?: Pick<GoogleGenAI, 'live'>;
  onCaptureSnapshot?: (reason: string) => Promise<SnapshotResult>;
  onSetLed?: (mode: LedMode) => void;
}

export class GeminiLiveBridge extends EventEmitter {
  private session: Session | null = null;
  private model: string;
  private voice: string;
  private systemInstruction: string;
  private videoIntervalMs: number;
  private lastVideoSentMs = -Infinity;
  private isConnecting = false;
  private connectGen = 0;
  private cancelledToolIds = new Set<string>();
  private enableGoogleSearch: boolean;

  constructor(private readonly options: GeminiLiveBridgeOptions = {}) {
    super();
    this.model = options.model ?? DEFAULT_LIVE_MODEL;
    this.voice = options.voice ?? 'Aoede';
    this.systemInstruction = options.systemInstruction ?? DEFAULT_SYSTEM_INSTRUCTION;
    const fps = Math.max(0.2, Math.min(2, options.videoFps ?? 1));
    this.videoIntervalMs = Math.round(1000 / fps);
    this.enableGoogleSearch = options.enableGoogleSearch ?? true;
  }

  get connected(): boolean {
    return this.session !== null;
  }

  get activeModel(): string {
    return this.model;
  }

  get activeVoice(): string {
    return this.voice;
  }

  private createClient(): Pick<GoogleGenAI, 'live'> {
    if (this.options.client) return this.options.client;
    const apiKey = this.options.apiKey ?? process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error('GEMINI_API_KEY environment variable is not set');
    }
    return new GoogleGenAI({
      apiKey,
      httpOptions: { apiVersion: 'v1beta' },
    });
  }

  async connect(override?: { model?: string; voice?: string; systemInstruction?: string }): Promise<void> {
    if (this.session || this.isConnecting) return;
    if (override?.model) this.model = override.model;
    if (override?.voice) this.voice = override.voice;
    if (override?.systemInstruction) this.systemInstruction = override.systemInstruction;

    const myGen = ++this.connectGen;
    this.isConnecting = true;
    this.cancelledToolIds.clear();

    try {
      const client = this.createClient();
      const tools: any[] = [
        {
          functionDeclarations: [
            {
              name: 'capture_highres_snapshot',
              description:
                'Capture and save a high-resolution 1024x768 JPEG snapshot from the XIAO ESP32S3 Sense camera to disk.',
              parameters: {
                type: Type.OBJECT,
                properties: {
                  reason: {
                    type: Type.STRING,
                    description: 'Short description or label for why the snapshot was saved.',
                  },
                },
                required: ['reason'],
              },
            },
            {
              name: 'set_board_led',
              description: 'Set the onboard status LED mode on the XIAO ESP32S3 Sense.',
              parameters: {
                type: Type.OBJECT,
                properties: {
                  mode: {
                    type: Type.STRING,
                    enum: ['off', 'listening', 'speaking', 'blink', 'error'],
                    description: 'LED indicator pattern to display.',
                  },
                },
                required: ['mode'],
              },
            },
          ],
        },
      ];

      if (this.enableGoogleSearch) {
        tools.unshift({ googleSearch: {} });
      }

      let openedDuringConnect = false;
      const session = await client.live.connect({
        model: this.model,
        config: {
          responseModalities: [Modality.AUDIO],
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: {
                voiceName: this.voice,
              },
            },
          },
          systemInstruction: this.systemInstruction,
          tools,
        },
        callbacks: {
          onopen: () => {
            if (myGen !== this.connectGen) return;
            openedDuringConnect = true;
            if (this.session) {
              this.emit('open', { model: this.model, voice: this.voice });
            }
          },
          onmessage: (message: LiveServerMessage) => {
            if (myGen !== this.connectGen) return;
            return this.handleServerMessage(message).catch((err) => {
              this.emit('error', err instanceof Error ? err : new Error(String(err)));
            });
          },
          onerror: (err: any) => {
            if (myGen !== this.connectGen) return;
            const msg = err?.message || err?.error?.message || String(err);
            this.emit('error', new Error(msg));
          },
          onclose: (event: any) => {
            if (myGen !== this.connectGen) return;
            const reason = event?.reason || `code=${event?.code ?? 'unknown'}`;
            this.session = null;
            this.emit('close', { code: event?.code, reason });
          },
        },
      });

      if (myGen !== this.connectGen) {
        try {
          session.close();
        } catch {
          // ignore
        }
        return;
      }

      this.session = session;
      if (openedDuringConnect) {
        this.emit('open', { model: this.model, voice: this.voice });
      }
    } finally {
      this.isConnecting = false;
    }
  }

  async disconnect(): Promise<void> {
    this.connectGen++;
    if (!this.session) return;
    const s = this.session;
    this.session = null;
    try {
      s.close();
    } catch {
      // ignore close race
    }
  }

  sendAudioPcm(pcm16k: Buffer): boolean {
    if (!this.session || pcm16k.length === 0) return false;
    try {
      this.session.sendRealtimeInput({
        audio: {
          mimeType: 'audio/pcm;rate=16000',
          data: pcm16k.toString('base64'),
        },
      });
      return true;
    } catch {
      return false;
    }
  }

  sendVideoJpeg(jpeg: Buffer, nowMs = Date.now()): boolean {
    if (!this.session || jpeg.length === 0) return false;
    if (nowMs - this.lastVideoSentMs < this.videoIntervalMs) {
      return false;
    }
    this.lastVideoSentMs = nowMs;
    try {
      this.session.sendRealtimeInput({
        video: {
          mimeType: 'image/jpeg',
          data: jpeg.toString('base64'),
        },
      });
      return true;
    } catch {
      return false;
    }
  }

  sendText(text: string): boolean {
    if (!this.session || !text.trim()) return false;
    try {
      this.session.sendRealtimeInput({ text: text.trim() });
      this.emit('transcript', { role: 'user', text: text.trim() });
      return true;
    } catch {
      return false;
    }
  }

  private async handleServerMessage(message: LiveServerMessage): Promise<void> {
    if (message.toolCallCancellation?.ids) {
      for (const id of message.toolCallCancellation.ids) {
        this.cancelledToolIds.add(id);
      }
    }

    const content = message.serverContent;
    if (content) {
      if (content.interrupted) {
        this.emit('interrupted');
      }

      if (content.inputTranscription?.text) {
        this.emit('transcript', { role: 'user', text: content.inputTranscription.text });
      }

      if (content.outputTranscription?.text) {
        this.emit('transcript', { role: 'assistant', text: content.outputTranscription.text });
      }

      const parts = content.modelTurn?.parts ?? [];
      for (const part of parts) {
        if (part.inlineData?.data) {
          const mime = part.inlineData.mimeType ?? 'audio/pcm;rate=24000';
          if (mime.startsWith('audio/pcm')) {
            const pcm = Buffer.from(part.inlineData.data, 'base64');
            this.emit('audioOutput', pcm);
          }
        }
        if (part.text && !part.thought) {
          this.emit('modelText', part.text);
        }
      }

      if (content.turnComplete) {
        this.emit('turnComplete');
      }
    }

    if (message.toolCall?.functionCalls && message.toolCall.functionCalls.length > 0) {
      const responses = [];
      for (const call of message.toolCall.functionCalls) {
        if (call.id && this.cancelledToolIds.has(call.id)) continue;
        this.emit('toolCall', { id: call.id, name: call.name, args: call.args });
        const result = await this.executeTool(call.name ?? '', (call.args as Record<string, unknown>) ?? {});
        if (call.id && this.cancelledToolIds.has(call.id)) continue;
        responses.push({
          id: call.id,
          name: call.name,
          response: result,
        });
      }
      if (this.session && responses.length > 0) {
        try {
          this.session.sendToolResponse({ functionResponses: responses });
        } catch (err) {
          this.emit('error', err instanceof Error ? err : new Error(String(err)));
        }
      }
    }
  }

  private async executeTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    try {
      if (name === 'capture_highres_snapshot') {
        const reason = String(args.reason ?? 'user_request');
        if (!this.options.onCaptureSnapshot) {
          return { ok: false, error: 'Snapshot handler unavailable' };
        }
        const res = await this.options.onCaptureSnapshot(reason);
        return { ok: true, ...res };
      }

      if (name === 'set_board_led') {
        const modeStr = String(args.mode ?? 'listening').toLowerCase();
        const map: Record<string, LedMode> = {
          off: LedMode.OFF,
          blink: LedMode.WAIT_HOST,
          listening: LedMode.LISTENING,
          speaking: LedMode.SPEAKING,
          error: LedMode.ERROR,
        };
        const ledMode = map[modeStr] ?? LedMode.LISTENING;
        this.options.onSetLed?.(ledMode);
        return { ok: true, mode: modeStr };
      }

      return { ok: false, error: `Unknown tool: ${name}` };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }
}
