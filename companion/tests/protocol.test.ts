import { describe, it, expect } from 'vitest';
import {
  FrameType,
  LedMode,
  XglFrameParser,
  crc16Ccitt,
  encodeCameraCommand,
  encodeFrame,
  encodeLedCommand,
  encodeMicGainCommand,
  encodeSnapshotCommand,
  type XglFrame,
} from '../src/protocol.js';

describe('XGL1 Binary Protocol', () => {
  it('computes standard CRC16-CCITT (0x1021, init 0xFFFF) matching firmware', () => {
    const check = Buffer.from('123456789', 'ascii');
    expect(crc16Ccitt(check)).toBe(0x29b1);
  });

  it('round-trips audio, video, and telemetry frames cleanly', () => {
    const parser = new XglFrameParser();
    const received: XglFrame[] = [];
    parser.onFrame((f) => received.push(f));

    const audioPayload = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
    const telemetryPayload = Buffer.from('{"board":"XIAO_ESP32S3_SENSE"}', 'utf8');

    parser.push(encodeFrame(FrameType.AUDIO_PCM, 0, audioPayload));
    parser.push(encodeFrame(FrameType.TELEMETRY, 0, telemetryPayload));

    expect(received).toHaveLength(2);
    expect(received[0].type).toBe(FrameType.AUDIO_PCM);
    expect(received[0].payload.equals(audioPayload)).toBe(true);
    expect(received[1].type).toBe(FrameType.TELEMETRY);
    expect(received[1].payload.toString('utf8')).toBe('{"board":"XIAO_ESP32S3_SENSE"}');
    expect(parser.stats.crcErrors).toBe(0);
  });

  it('handles 1-byte streaming chunks and garbage prefix resynchronization', () => {
    const parser = new XglFrameParser();
    const received: XglFrame[] = [];
    parser.onFrame((f) => received.push(f));

    const noise = Buffer.from('ESP-ROM:esp32s3 boot noise XGL0 garbage\r\n');
    const valid = encodeFrame(FrameType.LOG, 0, Buffer.from('hello xiao'));
    const combined = Buffer.concat([noise, valid]);

    for (let i = 0; i < combined.length; i++) {
      parser.push(combined.subarray(i, i + 1));
    }

    expect(received).toHaveLength(1);
    expect(received[0].type).toBe(FrameType.LOG);
    expect(received[0].payload.toString('utf8')).toBe('hello xiao');
  });

  it('rejects corrupted CRC frames and recovers for the next valid frame', () => {
    const parser = new XglFrameParser();
    const received: XglFrame[] = [];
    parser.onFrame((f) => received.push(f));

    const bad = Buffer.from(encodeFrame(FrameType.AUDIO_PCM, 0, Buffer.from([10, 20, 30, 40])));
    bad[11] ^= 0xff; // corrupt payload byte
    const good = encodeFrame(FrameType.VIDEO_JPEG, 0, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

    parser.push(Buffer.concat([bad, good]));

    expect(parser.stats.crcErrors).toBe(1);
    expect(received).toHaveLength(1);
    expect(received[0].type).toBe(FrameType.VIDEO_JPEG);
  });

  it('encodes host-to-board command packets cleanly', () => {
    const parser = new XglFrameParser();
    const received: XglFrame[] = [];
    parser.onFrame((f) => received.push(f));

    parser.push(encodeLedCommand(LedMode.SPEAKING));
    parser.push(encodeCameraCommand({ fps: 3, quality: 12, sizeIndex: 1, hmirror: true, vflip: false }));
    parser.push(encodeMicGainCommand(3.0));
    parser.push(encodeSnapshotCommand());

    expect(received.map((f) => f.type)).toEqual([
      FrameType.CMD_LED,
      FrameType.CMD_CAMERA,
      FrameType.CMD_MIC_GAIN,
      FrameType.CMD_SNAPSHOT,
    ]);
    expect(received[0].payload[0]).toBe(LedMode.SPEAKING);
    expect(Array.from(received[1].payload)).toEqual([3, 12, 1, 1]);
    expect(received[2].payload[0]).toBe(30);
    expect(received[3].payload.length).toBe(0);
  });
});
