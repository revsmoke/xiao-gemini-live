import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { EchoGuard, type EchoGuardMode } from './echo-guard.js';
import {
  AVAILABLE_LIVE_MODELS,
  AVAILABLE_VOICES,
  DEFAULT_LIVE_MODEL,
  GeminiLiveBridge,
} from './gemini-live.js';
import { LedMode } from './protocol.js';
import { XiaoSerialBridge, type BoardTelemetry } from './serial-bridge.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const SNAPSHOT_DIR = path.resolve(__dirname, '..', 'snapshots');

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
};

const WS_BIN_VIDEO = 0x01;
const WS_BIN_GEMINI_AUDIO = 0x02;
const WS_BIN_MIC_AUDIO = 0x03;
const MAX_WS_BUFFERED_BYTES = 512 * 1024;

export interface CompanionServerOptions {
  port?: number;
  serialPortPath?: string;
  apiKey?: string;
}

function isSafePathInside(baseDir: string, candidatePath: string): boolean {
  const resolvedBase = path.resolve(baseDir);
  const resolvedCandidate = path.resolve(candidatePath);
  return resolvedCandidate.startsWith(resolvedBase + path.sep);
}

export class CompanionServer {
  private httpServer: http.Server;
  private wss: WebSocketServer;
  public readonly serial: XiaoSerialBridge;
  public readonly echoGuard: EchoGuard;
  private gemini: GeminiLiveBridge | null = null;

  private micMuted = false;
  private videoEnabled = true;
  private activeModel = DEFAULT_LIVE_MODEL;
  private activeVoice = 'Aoede';
  private geminiState: 'disconnected' | 'connecting' | 'connected' | 'speaking' = 'disconnected';
  private speakingResetTimer: NodeJS.Timeout | null = null;
  private lastAudioMetricsSentMs = 0;

  constructor(private readonly options: CompanionServerOptions = {}) {
    fs.mkdirSync(SNAPSHOT_DIR, { recursive: true });

    this.echoGuard = new EchoGuard({ mode: 'speakers', bargeInRms: 3400, hangoverMs: 380 });
    this.serial = new XiaoSerialBridge({ portPath: options.serialPortPath });

    this.httpServer = http.createServer((req, res) => this.handleHttp(req, res));
    this.wss = new WebSocketServer({ server: this.httpServer });
    this.wss.on('error', (err) => {
      console.error('[WS Server Error]', err.message);
    });

    this.wireSerialEvents();
    this.wireWebSocketEvents();
  }

  async start(): Promise<number> {
    const port = this.options.port ?? 3456;
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        this.httpServer.off('listening', onListen);
        reject(err);
      };
      const onListen = () => {
        this.httpServer.off('error', onError);
        resolve();
      };
      this.httpServer.once('error', onError);
      this.httpServer.once('listening', onListen);
      this.httpServer.listen(port, '127.0.0.1');
    });
    const addr = this.httpServer.address();
    const boundPort = typeof addr === 'object' && addr ? addr.port : port;
    await this.serial.start();
    return boundPort;
  }

  async stop(): Promise<void> {
    this.clearSpeakingTimer();
    if (this.gemini) {
      await this.gemini.disconnect();
      this.gemini = null;
    }
    await this.serial.stop();
    for (const client of this.wss.clients) {
      client.terminate();
    }
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    this.httpServer.closeAllConnections?.();
    await new Promise<void>((resolve) => this.httpServer.close(() => resolve()));
  }

  private clearSpeakingTimer(): void {
    if (this.speakingResetTimer) {
      clearTimeout(this.speakingResetTimer);
      this.speakingResetTimer = null;
    }
  }

  private streamFileSafely(filePath: string, contentType: string, res: http.ServerResponse, cacheControl: string): void {
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
    } catch {
      res.writeHead(404);
      res.end('Not found');
      return;
    }

    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': cacheControl,
    });
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(500);
      }
      res.end();
    });
    stream.pipe(res);
  }

  private handleHttp(req: http.IncomingMessage, res: http.ServerResponse): void {
    const urlPath = (req.url ?? '/').split('?')[0];

    if (urlPath === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          boardConnected: this.serial.connected,
          portPath: this.serial.portPath,
          geminiState: this.geminiState,
          model: this.activeModel,
          voice: this.activeVoice,
          hasApiKey: Boolean(this.options.apiKey ?? process.env.GEMINI_API_KEY),
          telemetry: this.serial.telemetry,
        })
      );
      return;
    }

    if (urlPath.startsWith('/snapshots/')) {
      const filename = path.basename(urlPath);
      if (filename === '.' || filename === '..') {
        res.writeHead(400);
        res.end('Invalid filename');
        return;
      }
      const filePath = path.resolve(SNAPSHOT_DIR, filename);
      if (!isSafePathInside(SNAPSHOT_DIR, filePath)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      this.streamFileSafely(filePath, 'image/jpeg', res, 'no-cache');
      return;
    }

    const relPath = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
    const fullPath = path.resolve(PUBLIC_DIR, relPath);
    if (!isSafePathInside(PUBLIC_DIR, fullPath)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    const ext = path.extname(fullPath).toLowerCase();
    this.streamFileSafely(fullPath, MIME_TYPES[ext] ?? 'application/octet-stream', res, 'no-store');
  }

  private broadcastJson(payload: Record<string, unknown>): void {
    const msg = JSON.stringify(payload);
    for (const client of this.wss.clients) {
      if (client.readyState === WebSocket.OPEN && client.bufferedAmount < MAX_WS_BUFFERED_BYTES) {
        client.send(msg);
      }
    }
  }

  private broadcastBinary(prefix: number, data: Buffer): void {
    if (this.wss.clients.size === 0) return;
    const packet = Buffer.allocUnsafe(data.length + 1);
    packet[0] = prefix;
    data.copy(packet, 1);
    for (const client of this.wss.clients) {
      if (client.readyState === WebSocket.OPEN && client.bufferedAmount < MAX_WS_BUFFERED_BYTES) {
        client.send(packet, { binary: true });
      }
    }
  }

  private buildStateSnapshot(): Record<string, unknown> {
    return {
      type: 'state',
      boardConnected: this.serial.connected,
      portPath: this.serial.portPath,
      geminiState: this.geminiState,
      model: this.activeModel,
      voice: this.activeVoice,
      micMuted: this.micMuted,
      videoEnabled: this.videoEnabled,
      echoGuard: this.echoGuard.getConfig(),
      hasApiKey: Boolean(this.options.apiKey ?? process.env.GEMINI_API_KEY),
      availableModels: AVAILABLE_LIVE_MODELS,
      availableVoices: AVAILABLE_VOICES,
      telemetry: this.serial.telemetry,
    };
  }

  private async saveSnapshot(reason: string): Promise<{ savedPath: string; bytes: number; url: string }> {
    const jpeg = await this.serial.requestSnapshot();
    const safeLabel = reason.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 32) || 'snap';
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `${stamp}_${safeLabel}.jpg`;
    const savedPath = path.join(SNAPSHOT_DIR, filename);
    fs.writeFileSync(savedPath, jpeg);
    const url = `/snapshots/${filename}`;
    this.broadcastJson({ type: 'snapshot', url, filename, reason, bytes: jpeg.length, ts: Date.now() });
    return { savedPath, bytes: jpeg.length, url };
  }

  private wireSerialEvents(): void {
    this.serial.on('error', (err: Error) => {
      this.broadcastJson({ type: 'log', level: 'error', text: `USB serial error: ${err.message}` });
    });

    this.serial.on('connected', (portPath: string) => {
      this.serial.setLedMode(this.gemini?.connected ? LedMode.LISTENING : LedMode.WAIT_HOST);
      this.broadcastJson(this.buildStateSnapshot());
      this.broadcastJson({ type: 'log', level: 'info', text: `XIAO ESP32S3 Sense connected on ${portPath}` });
    });

    this.serial.on('disconnected', () => {
      this.broadcastJson(this.buildStateSnapshot());
      this.broadcastJson({ type: 'log', level: 'warn', text: 'XIAO ESP32S3 Sense disconnected' });
    });

    this.serial.on('boardLog', (text: string) => {
      this.broadcastJson({ type: 'log', level: 'board', text: `[XIAO] ${text}` });
    });

    this.serial.on('telemetry', (telemetry: BoardTelemetry) => {
      this.broadcastJson({ type: 'telemetry', telemetry, parserStats: this.serial.parserStats });
    });

    this.serial.on('video', (jpeg: Buffer) => {
      this.broadcastBinary(WS_BIN_VIDEO, jpeg);
      if (this.videoEnabled && this.gemini?.connected) {
        this.gemini.sendVideoJpeg(jpeg);
      }
    });

    this.serial.on('audio', (pcm: Buffer) => {
      const now = Date.now();
      const decision = this.echoGuard.process(pcm, now);

      if (now - this.lastAudioMetricsSentMs >= 80) {
        this.lastAudioMetricsSentMs = now;
        this.broadcastJson({
          type: 'micLevel',
          rms: Math.round(decision.rms),
          dbfs: Number(decision.dbfs.toFixed(1)),
          gated: decision.gated || this.micMuted,
          bargeIn: decision.bargeInTriggered,
        });
        this.broadcastBinary(WS_BIN_MIC_AUDIO, pcm);
      }

      if (decision.bargeInTriggered) {
        this.broadcastJson({ type: 'bargeIn' });
      }

      if (!this.micMuted && decision.shouldSend && this.gemini?.connected) {
        this.gemini.sendAudioPcm(decision.pcm);
      }
    });
  }

  private async startGeminiSession(opts?: { model?: string; voice?: string }): Promise<void> {
    this.clearSpeakingTimer();
    this.echoGuard.clearAssistantSpeaking();

    if (this.gemini) {
      const prev = this.gemini;
      this.gemini = null;
      await prev.disconnect();
    }

    if (opts?.model) this.activeModel = opts.model;
    if (opts?.voice) this.activeVoice = opts.voice;

    this.geminiState = 'connecting';
    this.broadcastJson(this.buildStateSnapshot());

    const bridge = new GeminiLiveBridge({
      apiKey: this.options.apiKey,
      model: this.activeModel,
      voice: this.activeVoice,
      videoFps: 1,
      onCaptureSnapshot: (reason) => this.saveSnapshot(reason),
      onSetLed: (mode) => this.serial.setLedMode(mode),
    });

    this.gemini = bridge;

    bridge.on('open', () => {
      if (this.gemini !== bridge) return;
      this.geminiState = 'connected';
      this.serial.setLedMode(LedMode.LISTENING);
      this.broadcastJson(this.buildStateSnapshot());
      this.broadcastJson({
        type: 'log',
        level: 'info',
        text: `Gemini Live connected (${this.activeModel}, voice: ${this.activeVoice})`,
      });
    });

    bridge.on('audioOutput', (pcm24k: Buffer) => {
      if (this.gemini !== bridge) return;
      // 24 kHz 16-bit mono = 48 bytes per ms
      const chunkMs = pcm24k.length / 48;
      this.echoGuard.markAssistantSpeaking(Date.now(), chunkMs);
      if (this.geminiState !== 'speaking') {
        this.geminiState = 'speaking';
        this.serial.setLedMode(LedMode.SPEAKING);
        this.broadcastJson({ type: 'geminiState', state: 'speaking' });
      }
      this.clearSpeakingTimer();
      this.speakingResetTimer = setTimeout(() => {
        if (this.gemini === bridge && bridge.connected) {
          this.geminiState = 'connected';
          this.serial.setLedMode(LedMode.LISTENING);
          this.broadcastJson({ type: 'geminiState', state: 'connected' });
        }
      }, Math.max(450, Math.round(chunkMs + 300)));
      this.broadcastBinary(WS_BIN_GEMINI_AUDIO, pcm24k);
    });

    bridge.on('interrupted', () => {
      if (this.gemini !== bridge) return;
      this.clearSpeakingTimer();
      this.echoGuard.clearAssistantSpeaking();
      this.geminiState = 'connected';
      this.serial.setLedMode(LedMode.LISTENING);
      this.broadcastJson({ type: 'interrupted' });
      this.broadcastJson({ type: 'geminiState', state: 'connected' });
    });

    bridge.on('turnComplete', () => {
      if (this.gemini !== bridge) return;
      this.broadcastJson({ type: 'turnComplete' });
    });

    bridge.on('transcript', (t: { role: string; text: string }) => {
      if (this.gemini !== bridge) return;
      this.broadcastJson({ type: 'transcript', role: t.role, text: t.text, ts: Date.now() });
    });

    bridge.on('toolCall', (call: { name: string; args: unknown }) => {
      if (this.gemini !== bridge) return;
      this.broadcastJson({
        type: 'log',
        level: 'tool',
        text: `Tool invoked: ${call.name}(${JSON.stringify(call.args ?? {})})`,
      });
    });

    bridge.on('error', (err: Error) => {
      if (this.gemini !== bridge) return;
      this.serial.setLedMode(LedMode.ERROR);
      this.broadcastJson({ type: 'log', level: 'error', text: `Gemini Live error: ${err.message}` });
    });

    bridge.on('close', ({ reason }: { reason: string }) => {
      if (this.gemini !== bridge) return;
      this.gemini = null;
      this.clearSpeakingTimer();
      this.echoGuard.clearAssistantSpeaking();
      this.geminiState = 'disconnected';
      this.serial.setLedMode(this.serial.connected ? LedMode.WAIT_HOST : LedMode.OFF);
      this.broadcastJson(this.buildStateSnapshot());
      this.broadcastJson({ type: 'log', level: 'warn', text: `Gemini Live disconnected (${reason})` });
    });

    try {
      await bridge.connect();
    } catch (err) {
      if (this.gemini !== bridge) return;
      this.gemini = null;
      this.clearSpeakingTimer();
      this.geminiState = 'disconnected';
      this.serial.setLedMode(LedMode.ERROR);
      this.broadcastJson(this.buildStateSnapshot());
      this.broadcastJson({ type: 'log', level: 'error', text: `Connect failed: ${(err as Error).message}` });
    }
  }

  private wireWebSocketEvents(): void {
    this.wss.on('connection', (ws) => {
      ws.on('error', () => {
        // Prevent uncaught client WS errors from crashing process
      });

      ws.send(JSON.stringify(this.buildStateSnapshot()));
      if (this.serial.lastVideoFrame) {
        const packet = Buffer.allocUnsafe(this.serial.lastVideoFrame.length + 1);
        packet[0] = WS_BIN_VIDEO;
        this.serial.lastVideoFrame.copy(packet, 1);
        ws.send(packet, { binary: true });
      }

      ws.on('message', async (raw) => {
        try {
          const msg = JSON.parse(raw.toString('utf8')) as Record<string, any>;
          switch (msg.type) {
            case 'startSession':
              await this.startGeminiSession({ model: msg.model, voice: msg.voice });
              break;
            case 'stopSession':
              this.clearSpeakingTimer();
              this.echoGuard.clearAssistantSpeaking();
              if (this.gemini) {
                const prev = this.gemini;
                this.gemini = null;
                await prev.disconnect();
              }
              this.geminiState = 'disconnected';
              this.serial.setLedMode(this.serial.connected ? LedMode.WAIT_HOST : LedMode.OFF);
              this.broadcastJson(this.buildStateSnapshot());
              break;
            case 'setMute':
              this.micMuted = Boolean(msg.muted);
              this.broadcastJson(this.buildStateSnapshot());
              break;
            case 'setVideoEnabled':
              this.videoEnabled = Boolean(msg.enabled);
              this.broadcastJson(this.buildStateSnapshot());
              break;
            case 'setEchoGuard': {
              const patch: { mode?: EchoGuardMode; bargeInRms?: number } = {};
              if (msg.mode === 'speakers' || msg.mode === 'headphones') patch.mode = msg.mode;
              if (typeof msg.bargeInRms === 'number' && Number.isFinite(msg.bargeInRms)) {
                patch.bargeInRms = msg.bargeInRms;
              }
              this.echoGuard.updateConfig(patch);
              this.broadcastJson(this.buildStateSnapshot());
              break;
            }
            case 'setCamera': {
              const fps = Number(msg.fps);
              const quality = Number(msg.quality);
              const sizeIndex = Number(msg.sizeIndex);
              this.serial.setCamera({
                fps: Number.isFinite(fps) ? fps : 2,
                quality: Number.isFinite(quality) ? quality : 14,
                sizeIndex: Number.isFinite(sizeIndex) ? sizeIndex : 1,
                hmirror: Boolean(msg.hmirror),
                vflip: Boolean(msg.vflip),
              });
              break;
            }
            case 'setMicGain': {
              const gain = Number(msg.gain);
              if (Number.isFinite(gain)) {
                this.serial.setMicGain(gain);
              }
              break;
            }
            case 'captureSnapshot':
              await this.saveSnapshot(String(msg.reason ?? 'manual'));
              break;
            case 'sendText':
              if (this.gemini?.connected && typeof msg.text === 'string') {
                this.gemini.sendText(msg.text);
              }
              break;
            default:
              break;
          }
        } catch (err) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'log', level: 'error', text: (err as Error).message }));
          }
        }
      });
    });
  }
}
