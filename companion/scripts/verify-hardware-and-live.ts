import { XiaoSerialBridge } from '../src/serial-bridge.js';
import { GeminiLiveBridge } from '../src/gemini-live.js';
import { LedMode } from '../src/protocol.js';

async function main() {
  const serial = new XiaoSerialBridge();
  let audioCount = 0;
  let videoCount = 0;
  let validJpeg = 0;
  let lastTelemetry: unknown = null;
  let firstJpeg: Buffer | null = null;

  serial.on('audio', () => audioCount++);
  serial.on('video', (buf: Buffer) => {
    videoCount++;
    if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[buf.length - 2] === 0xff && buf[buf.length - 1] === 0xd9) {
      validJpeg++;
      if (!firstJpeg) firstJpeg = buf;
    }
  });
  serial.on('telemetry', (t) => {
    lastTelemetry = t;
  });
  serial.on('boardLog', (l) => console.log('BOARD_LOG:', l));

  await serial.start();
  await new Promise((r) => setTimeout(r, 3500));

  console.log('=== XIAO HARDWARE STREAM CHECK ===');
  console.log('connected:', serial.connected, 'port:', serial.portPath);
  console.log('audioFrames:', audioCount, 'videoFrames:', videoCount, 'validJpeg:', validJpeg, 'firstJpegBytes:', firstJpeg?.length);
  console.log('parserStats:', serial.parserStats);
  console.log('telemetry:', JSON.stringify(lastTelemetry));

  try {
    const snap = await serial.requestSnapshot(4000);
    console.log('highResSnapshotBytes:', snap.length, 'validJpeg:', snap[0] === 0xff && snap[1] === 0xd8);
  } catch (e) {
    console.log('snapshotErr:', (e as Error).message);
  }

  console.log('=== GEMINI 3.8 LIVE HANDSHAKE CHECK ===');
  const gemini = new GeminiLiveBridge({
    model: 'gemini-3.8-live',
    voice: 'Aoede',
    onSetLed: (m) => serial.setLedMode(m),
  });

  let rxAudioBytes = 0;
  let rxTranscript = '';
  let turnDone = false;

  gemini.on('open', (info) => console.log('GEMINI_OPEN:', info));
  gemini.on('error', (err) => console.error('GEMINI_ERR:', err.message));
  gemini.on('close', (ev) => console.log('GEMINI_CLOSE:', ev));
  gemini.on('audioOutput', (pcm: Buffer) => {
    rxAudioBytes += pcm.length;
  });
  gemini.on('transcript', (t) => {
    if (t.role === 'assistant') rxTranscript += t.text;
  });
  gemini.on('turnComplete', () => {
    turnDone = true;
  });

  await gemini.connect();
  serial.setLedMode(LedMode.LISTENING);
  if (firstJpeg) {
    gemini.sendVideoJpeg(firstJpeg, Date.now());
  }
  gemini.sendText('Say hello in one short sentence and briefly describe what you see in the camera image.');

  const start = Date.now();
  while (!turnDone && Date.now() - start < 15000) {
    await new Promise((r) => setTimeout(r, 200));
  }
  console.log('rxAudioBytes24k:', rxAudioBytes, 'turnDone:', turnDone);
  console.log('rxTranscript:', rxTranscript);

  serial.setLedMode(LedMode.WAIT_HOST);
  await gemini.disconnect();
  await serial.stop();
  process.exit(0);
}

main().catch((err) => {
  console.error('VERIFY_FATAL:', err);
  process.exit(1);
});
