import { EventEmitter } from 'node:events';
import { SerialPort } from 'serialport';
import {
  FrameType,
  LedMode,
  XglFrameParser,
  encodeCameraCommand,
  encodeLedCommand,
  encodeMicGainCommand,
  encodePingCommand,
  encodeSnapshotCommand,
  type CameraSettingsCommand,
  type XglFrame,
} from './protocol.js';

export interface BoardTelemetry {
  board: string;
  cpuMhz: number;
  psramTotal: number;
  psramFree: number;
  heapFree: number;
  tempC: number;
  cameraReady: boolean;
  cameraSensor: string;
  micReady: boolean;
  micRms: number;
  micDbfs: number;
  micGain: number;
  fps: number;
  targetFps: number;
  jpegQuality: number;
  ledMode: number;
  audioFrames: number;
  videoFrames: number;
  droppedFrames: number;
  uptimeMs: number;
}

export interface SerialBridgeOptions {
  portPath?: string;
  baudRate?: number;
  reconnectIntervalMs?: number;
}

interface PendingSnapshot {
  resolve: (jpeg: Buffer) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

const ESPRESSIF_VID = '303a';

function normalizeMacPort(p: string): string {
  return p.replace(/^\/dev\/tty\./, '/dev/cu.');
}

export class XiaoSerialBridge extends EventEmitter {
  private port: SerialPort | null = null;
  private parser = new XglFrameParser();
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private isConnecting = false;
  private activePath: string | null = null;
  private latestTelemetry: BoardTelemetry | null = null;
  private latestJpeg: Buffer | null = null;
  private pendingSnapshots: PendingSnapshot[] = [];

  constructor(private readonly options: SerialBridgeOptions = {}) {
    super();
    this.parser.onFrame((frame) => this.handleFrame(frame));
  }

  get connected(): boolean {
    return this.port !== null && this.port.isOpen;
  }

  get portPath(): string | null {
    return this.activePath;
  }

  get telemetry(): BoardTelemetry | null {
    return this.latestTelemetry;
  }

  get lastVideoFrame(): Buffer | null {
    return this.latestJpeg;
  }

  get parserStats() {
    return { ...this.parser.stats };
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.tryConnect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.rejectPendingSnapshots('Serial bridge stopped');
    if (this.port && this.port.isOpen) {
      const closing = this.port;
      await new Promise<void>((resolve) => {
        closing.close(() => resolve());
      });
    }
    this.port = null;
    this.activePath = null;
  }

  private rejectPendingSnapshots(reason: string): void {
    const items = this.pendingSnapshots.splice(0);
    for (const item of items) {
      clearTimeout(item.timer);
      item.reject(new Error(reason));
    }
  }

  private async resolvePortPath(): Promise<string | null> {
    if (this.options.portPath) {
      return normalizeMacPort(this.options.portPath);
    }
    const ports = await SerialPort.list();
    // Strict priority: Espressif VID 0x303A -> Espressif manufacturer -> usbmodem
    const byVid = ports.find((p) => p.vendorId?.replace(/^0x/i, '').toLowerCase() === ESPRESSIF_VID);
    if (byVid) return normalizeMacPort(byVid.path);

    const byMfg = ports.find((p) => p.manufacturer?.toLowerCase().includes('espressif'));
    if (byMfg) return normalizeMacPort(byMfg.path);

    const byModem = ports.find((p) => p.path.includes('usbmodem'));
    return byModem ? normalizeMacPort(byModem.path) : null;
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = this.options.reconnectIntervalMs ?? 2000;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.tryConnect();
    }, delay);
  }

  private async tryConnect(): Promise<void> {
    if (this.stopped || this.connected || this.isConnecting) return;
    this.isConnecting = true;
    try {
      const target = await this.resolvePortPath();
      if (this.stopped) return;
      if (!target) {
        this.emit('status', { connected: false, message: 'Waiting for XIAO ESP32S3 Sense on USB-C...' });
        this.scheduleReconnect();
        return;
      }

      this.parser.reset();
      const port = new SerialPort({
        path: target,
        baudRate: this.options.baudRate ?? 115200,
        autoOpen: false,
      });

      await new Promise<void>((resolve, reject) => {
        port.open((err) => (err ? reject(err) : resolve()));
      });

      if (this.stopped) {
        await new Promise<void>((resolve) => port.close(() => resolve()));
        return;
      }

      this.port = port;
      this.activePath = target;
      this.emit('connected', target);
      this.emit('status', { connected: true, portPath: target, message: `Connected to ${target}` });

      port.on('data', (chunk: Buffer) => {
        this.parser.push(chunk);
      });

      port.on('error', (err) => {
        if (this.listenerCount('error') > 0) {
          this.emit('error', err);
        }
      });

      port.on('close', () => {
        const prev = this.activePath;
        if (this.port === port) {
          this.port = null;
          this.activePath = null;
        }
        this.rejectPendingSnapshots('XIAO USB connection closed');
        this.emit('disconnected', prev);
        this.emit('status', { connected: false, message: 'XIAO disconnected; reconnecting...' });
        this.scheduleReconnect();
      });

      this.sendRaw(encodePingCommand());
    } catch (err) {
      this.emit('status', {
        connected: false,
        message: `USB open failed: ${(err as Error).message}`,
      });
      this.scheduleReconnect();
    } finally {
      this.isConnecting = false;
    }
  }

  private sendRaw(buf: Buffer): boolean {
    if (!this.port || !this.port.isOpen) return false;
    this.port.write(buf, (err) => {
      if (err && this.listenerCount('error') > 0) {
        this.emit('error', err);
      }
    });
    return true;
  }

  setLedMode(mode: LedMode): boolean {
    return this.sendRaw(encodeLedCommand(mode));
  }

  setCamera(opts: CameraSettingsCommand): boolean {
    return this.sendRaw(encodeCameraCommand(opts));
  }

  setMicGain(gain: number): boolean {
    return this.sendRaw(encodeMicGainCommand(gain));
  }

  requestSnapshot(timeoutMs = 4000): Promise<Buffer> {
    if (!this.connected) {
      if (this.latestJpeg) return Promise.resolve(this.latestJpeg);
      return Promise.reject(new Error('XIAO board not connected'));
    }
    return new Promise<Buffer>((resolve, reject) => {
      const entry: PendingSnapshot = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.pendingSnapshots = this.pendingSnapshots.filter((item) => item !== entry);
          if (this.latestJpeg) {
            resolve(this.latestJpeg);
          } else {
            reject(new Error('Snapshot timeout'));
          }
        }, timeoutMs),
      };

      this.pendingSnapshots.push(entry);
      this.sendRaw(encodeSnapshotCommand());
    });
  }

  private handleFrame(frame: XglFrame): void {
    switch (frame.type) {
      case FrameType.AUDIO_PCM:
        this.emit('audio', frame.payload);
        break;
      case FrameType.VIDEO_JPEG:
        this.latestJpeg = frame.payload;
        this.emit('video', frame.payload);
        break;
      case FrameType.SNAPSHOT:
        this.emit('snapshot', frame.payload);
        if (this.pendingSnapshots.length > 0) {
          const items = this.pendingSnapshots.splice(0);
          for (const item of items) {
            clearTimeout(item.timer);
            item.resolve(frame.payload);
          }
        }
        break;
      case FrameType.TELEMETRY:
        try {
          const parsed = JSON.parse(frame.payload.toString('utf8')) as BoardTelemetry;
          this.latestTelemetry = parsed;
          this.emit('telemetry', parsed);
        } catch {
          // ignore malformed telemetry JSON
        }
        break;
      case FrameType.LOG:
        this.emit('boardLog', frame.payload.toString('utf8'));
        break;
      default:
        break;
    }
  }
}
