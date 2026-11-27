export const XGL_MAGIC = Buffer.from([0x58, 0x47, 0x4c, 0x31]); // 'XGL1'
export const XGL_HEADER_SIZE = 10;
export const XGL_TRAILER_SIZE = 2;
export const XGL_MAX_PAYLOAD_SIZE = 262144; // 256 KB

export enum FrameType {
  AUDIO_PCM = 0x01,
  VIDEO_JPEG = 0x02,
  TELEMETRY = 0x03,
  LOG = 0x04,
  SNAPSHOT = 0x05,

  CMD_LED = 0x10,
  CMD_CAMERA = 0x11,
  CMD_SNAPSHOT = 0x12,
  CMD_MIC_GAIN = 0x13,
  CMD_PING = 0x14,
}

export enum LedMode {
  OFF = 0,
  WAIT_HOST = 1,
  LISTENING = 2,
  SPEAKING = 3,
  ERROR = 4,
}

export interface XglFrame {
  type: FrameType;
  flags: number;
  payload: Buffer;
}

export interface CameraSettingsCommand {
  fps: number;
  quality: number;
  sizeIndex: number; // 0=QVGA, 1=VGA, 2=SVGA, 3=HD
  hmirror?: boolean;
  vflip?: boolean;
}

export interface ParserStats {
  framesParsed: number;
  crcErrors: number;
  resyncBytes: number;
  oversizeErrors: number;
}

export function crc16Ccitt(data: Uint8Array, init = 0xffff): number {
  let crc = init & 0xffff;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i] << 8;
    for (let bit = 0; bit < 8; bit++) {
      if (crc & 0x8000) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc;
}

export function encodeFrame(type: FrameType, flags: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  if (payload.length > XGL_MAX_PAYLOAD_SIZE) {
    throw new Error(`Payload too large: ${payload.length} > ${XGL_MAX_PAYLOAD_SIZE}`);
  }
  const out = Buffer.allocUnsafe(XGL_HEADER_SIZE + payload.length + XGL_TRAILER_SIZE);
  XGL_MAGIC.copy(out, 0);
  out[4] = type & 0xff;
  out[5] = flags & 0xff;
  out.writeUInt32LE(payload.length, 6);
  if (payload.length > 0) {
    payload.copy(out, XGL_HEADER_SIZE);
  }
  const crc = crc16Ccitt(out.subarray(4, XGL_HEADER_SIZE + payload.length));
  out.writeUInt16LE(crc, XGL_HEADER_SIZE + payload.length);
  return out;
}

export function encodeLedCommand(mode: LedMode): Buffer {
  return encodeFrame(FrameType.CMD_LED, 0, Buffer.from([mode & 0xff]));
}

export function encodeCameraCommand(opts: CameraSettingsCommand): Buffer {
  const fps = Math.max(1, Math.min(10, Math.round(opts.fps)));
  const quality = Math.max(8, Math.min(40, Math.round(opts.quality)));
  const sizeIndex = Math.max(0, Math.min(3, Math.round(opts.sizeIndex)));
  const flags = (opts.hmirror ? 0x01 : 0) | (opts.vflip ? 0x02 : 0);
  return encodeFrame(FrameType.CMD_CAMERA, 0, Buffer.from([fps, quality, sizeIndex, flags]));
}

export function encodeMicGainCommand(gain: number): Buffer {
  const clamped = Math.max(0.2, Math.min(10.0, gain));
  return encodeFrame(FrameType.CMD_MIC_GAIN, 0, Buffer.from([Math.round(clamped * 10)]));
}

export function encodeSnapshotCommand(): Buffer {
  return encodeFrame(FrameType.CMD_SNAPSHOT, 0);
}

export function encodePingCommand(): Buffer {
  return encodeFrame(FrameType.CMD_PING, 0);
}

export class XglFrameParser {
  private buf: Buffer = Buffer.alloc(0);
  private listeners: Array<(frame: XglFrame) => void> = [];
  public readonly stats: ParserStats = {
    framesParsed: 0,
    crcErrors: 0,
    resyncBytes: 0,
    oversizeErrors: 0,
  };

  onFrame(cb: (frame: XglFrame) => void): () => void {
    this.listeners.push(cb);
    return () => {
      this.listeners = this.listeners.filter((fn) => fn !== cb);
    };
  }

  reset(): void {
    this.buf = Buffer.alloc(0);
  }

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.buf = this.buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buf, chunk]);
    this.drain();
  }

  private drain(): void {
    while (this.buf.length >= XGL_HEADER_SIZE) {
      const magicIdx = this.buf.indexOf(XGL_MAGIC);
      if (magicIdx === -1) {
        // Keep last 3 bytes in case magic spans across chunk boundary
        const keep = Math.min(3, this.buf.length);
        this.stats.resyncBytes += this.buf.length - keep;
        this.buf = this.buf.subarray(this.buf.length - keep);
        return;
      }
      if (magicIdx > 0) {
        this.stats.resyncBytes += magicIdx;
        this.buf = this.buf.subarray(magicIdx);
      }
      if (this.buf.length < XGL_HEADER_SIZE) return;

      const type = this.buf[4] as FrameType;
      const flags = this.buf[5];
      const payloadLen = this.buf.readUInt32LE(6);

      if (payloadLen > XGL_MAX_PAYLOAD_SIZE) {
        this.stats.oversizeErrors++;
        this.buf = this.buf.subarray(4);
        continue;
      }

      const totalLen = XGL_HEADER_SIZE + payloadLen + XGL_TRAILER_SIZE;
      if (this.buf.length < totalLen) {
        return; // wait for more bytes
      }

      const expectedCrc = this.buf.readUInt16LE(XGL_HEADER_SIZE + payloadLen);
      const actualCrc = crc16Ccitt(this.buf.subarray(4, XGL_HEADER_SIZE + payloadLen));

      if (expectedCrc !== actualCrc) {
        this.stats.crcErrors++;
        // Advance past the false magic to avoid infinite loop
        this.buf = this.buf.subarray(4);
        continue;
      }

      const payload = Buffer.from(this.buf.subarray(XGL_HEADER_SIZE, XGL_HEADER_SIZE + payloadLen));
      this.buf = this.buf.subarray(totalLen);
      this.stats.framesParsed++;

      const frame: XglFrame = { type, flags, payload };
      for (const listener of this.listeners) {
        listener(frame);
      }
    }
  }
}
