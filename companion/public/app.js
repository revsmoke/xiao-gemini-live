// Client controller for XIAO ESP32S3 Sense × Gemini Live HUD
const WS_BIN_VIDEO = 0x01;
const WS_BIN_GEMINI_AUDIO = 0x02;
const WS_BIN_MIC_AUDIO = 0x03;

const els = {
  boardDot: document.getElementById('board-dot'),
  summary: document.getElementById('connection-summary'),
  modelSelect: document.getElementById('model-select'),
  voiceSelect: document.getElementById('voice-select'),
  sessionBtn: document.getElementById('session-btn'),
  pillBoard: document.getElementById('pill-board'),
  pillGemini: document.getElementById('pill-gemini'),
  pillSensor: document.getElementById('pill-sensor'),
  pillFps: document.getElementById('pill-fps'),
  cameraImg: document.getElementById('camera-img'),
  cameraPlaceholder: document.getElementById('camera-placeholder'),
  waveformCanvas: document.getElementById('waveform-canvas'),
  muteBtn: document.getElementById('mute-btn'),
  videoBtn: document.getElementById('video-btn'),
  echoBtn: document.getElementById('echo-btn'),
  snapshotBtn: document.getElementById('snapshot-btn'),
  mPsram: document.getElementById('m-psram'),
  mPsramBar: document.getElementById('m-psram-bar'),
  mMic: document.getElementById('m-mic'),
  mMicBar: document.getElementById('m-mic-bar'),
  mMcu: document.getElementById('m-mcu'),
  mHeap: document.getElementById('m-heap'),
  mFrames: document.getElementById('m-frames'),
  mErrors: document.getElementById('m-errors'),
  snapshotsSection: document.getElementById('snapshots-section'),
  snapshotsList: document.getElementById('snapshots-list'),
  transcriptFeed: document.getElementById('transcript-feed'),
  transcriptEmpty: document.getElementById('transcript-empty'),
  clearTranscriptBtn: document.getElementById('clear-transcript-btn'),
  textForm: document.getElementById('text-form'),
  textInput: document.getElementById('text-input'),
  activityLog: document.getElementById('activity-log'),
  settingsPopover: document.getElementById('settings-popover'),
  settingsTrigger: document.getElementById('settings-trigger'),
  settingsClose: document.getElementById('settings-close'),
  gainSlider: document.getElementById('gain-slider'),
  gainVal: document.getElementById('gain-val'),
  bargeSlider: document.getElementById('barge-slider'),
  bargeVal: document.getElementById('barge-val'),
  fpsSlider: document.getElementById('fps-slider'),
  fpsVal: document.getElementById('fps-val'),
  qualitySlider: document.getElementById('quality-slider'),
  qualityVal: document.getElementById('quality-val'),
  sizeSelect: document.getElementById('size-select'),
  hmirrorCheck: document.getElementById('hmirror-check'),
  vflipCheck: document.getElementById('vflip-check'),
  applyHwBtn: document.getElementById('apply-hw-btn'),
  snapshotDialog: document.getElementById('snapshot-dialog'),
  snapshotDialogTitle: document.getElementById('snapshot-dialog-title'),
  snapshotDialogImg: document.getElementById('snapshot-dialog-img'),
};

// Return focus to trigger button when popover closes via internal Close button
els.settingsClose.addEventListener('click', () => {
  requestAnimationFrame(() => els.settingsTrigger.focus());
});

// Fallback for browsers without Invoker Commands API (feature-detect on HTMLButtonElement.prototype)
if (!('commandForElement' in HTMLButtonElement.prototype)) {
  document.querySelectorAll('button[commandfor][command]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = document.getElementById(btn.getAttribute('commandfor'));
      const cmd = btn.getAttribute('command');
      if (!target) return;
      if (cmd === 'toggle-popover' && typeof target.togglePopover === 'function') target.togglePopover();
      if (cmd === 'hide-popover' && typeof target.hidePopover === 'function') target.hidePopover();
      if (cmd === 'close' && typeof target.close === 'function') target.close();
    });
  });
}

let ws = null;
let appState = {
  boardConnected: false,
  geminiState: 'disconnected',
  micMuted: false,
  videoEnabled: true,
  echoGuard: { mode: 'speakers', bargeInRms: 3400 },
};

let audioCtx = null;
let audioInitPromise = null;
let pcmWorkletNode = null;
let currentImgUrl = null;
let activeBubbles = { user: null, assistant: null };
let latestMicSamples = new Int16Array(256);
let lastParserStats = null;

async function ensureAudioOutput() {
  if (audioCtx && pcmWorkletNode) {
    if (audioCtx.state === 'suspended') {
      await audioCtx.resume();
    }
    return;
  }
  if (!audioInitPromise) {
    audioInitPromise = (async () => {
      let ctx = null;
      try {
        ctx = new AudioContext();
        await ctx.audioWorklet.addModule('/pcm-player-worklet.js');
        const node = new AudioWorkletNode(ctx, 'pcm-player-worklet', {
          processorOptions: { inputSampleRate: 24000 },
        });
        node.connect(ctx.destination);
        audioCtx = ctx;
        pcmWorkletNode = node;
      } catch (err) {
        if (ctx) {
          ctx.close().catch(() => {});
        }
        audioCtx = null;
        pcmWorkletNode = null;
        throw err;
      } finally {
        audioInitPromise = null;
      }
    })();
  }
  await audioInitPromise;
  if (audioCtx && audioCtx.state === 'suspended') {
    await audioCtx.resume();
  }
}

function flushAudioOutput() {
  if (pcmWorkletNode) {
    pcmWorkletNode.port.postMessage({ type: 'clear' });
  }
}

function playPcm24k(uint8Bytes) {
  if (!pcmWorkletNode) return;
  const view = new DataView(uint8Bytes.buffer, uint8Bytes.byteOffset, uint8Bytes.byteLength);
  const sampleCount = Math.floor(uint8Bytes.byteLength / 2);
  const floats = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    floats[i] = view.getInt16(i * 2, true) / 32768;
  }
  pcmWorkletNode.port.postMessage({ type: 'pcm', samples: floats }, [floats.buffer]);
}

function drawWaveform(uint8Bytes) {
  const ctx = els.waveformCanvas.getContext('2d');
  if (!ctx) return;
  const view = new DataView(uint8Bytes.buffer, uint8Bytes.byteOffset, uint8Bytes.byteLength);
  const total = Math.floor(uint8Bytes.byteLength / 2);
  if (total < 2) return;
  const step = Math.max(1, Math.floor(total / 256));
  latestMicSamples = new Int16Array(Math.min(256, Math.floor(total / step)));
  for (let i = 0; i < latestMicSamples.length; i++) {
    latestMicSamples[i] = view.getInt16(i * step * 2, true);
  }

  const w = els.waveformCanvas.width;
  const h = els.waveformCanvas.height;
  ctx.clearRect(0, 0, w, h);
  ctx.lineWidth = 2;
  ctx.strokeStyle = appState.micMuted ? '#f87171' : '#4ea1ff';
  ctx.beginPath();
  for (let i = 0; i < latestMicSamples.length; i++) {
    const x = (i / (latestMicSamples.length - 1)) * w;
    const norm = latestMicSamples[i] / 32768;
    const y = h / 2 - norm * (h * 0.42);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.stroke();
}

function sendJson(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj));
  }
}

function appendLog(text, level = 'info') {
  const li = document.createElement('li');
  const time = new Date().toLocaleTimeString([], { hour12: false });
  li.textContent = `[${time}] ${text}`;
  li.className = level;
  els.activityLog.prepend(li);
  while (els.activityLog.children.length > 40) {
    els.activityLog.lastElementChild.remove();
  }
}

function appendTranscript(role, text) {
  if (!text) return;
  els.transcriptEmpty.hidden = true;

  // Coalesce consecutive streaming chunks for the same speaker
  const otherRole = role === 'user' ? 'assistant' : 'user';
  activeBubbles[otherRole] = null;

  if (!activeBubbles[role]) {
    const div = document.createElement('div');
    div.className = `bubble ${role}`;
    const label = document.createElement('span');
    label.className = 'bubble-role';
    label.textContent = role === 'user' ? 'You (XIAO Mic)' : 'Gemini Live';
    const body = document.createElement('span');
    body.className = 'bubble-text';
    body.textContent = text;
    div.append(label, body);
    els.transcriptFeed.append(div);
    activeBubbles[role] = body;
  } else {
    activeBubbles[role].textContent += text;
  }
  els.transcriptFeed.scrollTop = els.transcriptFeed.scrollHeight;
}

function addSnapshotThumbnail(snap) {
  els.snapshotsSection.hidden = false;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'snap-thumb';
  const img = document.createElement('img');
  img.src = snap.url;
  img.alt = snap.reason || 'Snapshot';
  const caption = document.createElement('span');
  caption.textContent = `${snap.reason || 'snap'} (${Math.round(snap.bytes / 1024)} KB)`;
  btn.append(img, caption);
  btn.addEventListener('click', () => {
    els.snapshotDialogTitle.textContent = `${snap.filename} — ${snap.reason}`;
    els.snapshotDialogImg.src = snap.url;
    els.snapshotDialog.showModal();
  });
  els.snapshotsList.prepend(btn);
}

function populateSelects(state) {
  if (els.modelSelect.options.length === 0 && Array.isArray(state.availableModels)) {
    for (const m of state.availableModels) {
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = m.label;
      els.modelSelect.append(opt);
    }
  }
  if (state.model) els.modelSelect.value = state.model;

  if (els.voiceSelect.options.length === 0 && Array.isArray(state.availableVoices)) {
    for (const v of state.availableVoices) {
      const opt = document.createElement('option');
      opt.value = v;
      opt.textContent = v;
      els.voiceSelect.append(opt);
    }
  }
  if (state.voice) els.voiceSelect.value = state.voice;
}

function renderState(state) {
  appState = { ...appState, ...state };
  populateSelects(state);

  const live = state.geminiState === 'connected' || state.geminiState === 'speaking';
  const connecting = state.geminiState === 'connecting';

  els.boardDot.className = 'brand-dot';
  if (state.geminiState === 'speaking') els.boardDot.classList.add('speaking');
  else if (state.boardConnected) els.boardDot.classList.add('online');

  els.pillBoard.textContent = state.boardConnected ? `USB-C: ${state.portPath?.split('/').pop() || 'Connected'}` : 'USB-C: Waiting';
  els.pillBoard.className = `pill ${state.boardConnected ? 'ok' : ''}`;

  const geminiLabel =
    state.geminiState === 'speaking'
      ? `Gemini: Speaking`
      : state.geminiState === 'connected'
        ? `Gemini: Listening`
        : connecting
          ? `Gemini: Connecting…`
          : `Gemini: Idle`;
  els.pillGemini.textContent = geminiLabel;
  els.pillGemini.className = `pill ${live ? 'live' : ''}`;

  els.summary.textContent = state.boardConnected
    ? live
      ? `Live on ${state.model} (${state.voice}) · Hands-free voice & vision active`
      : `XIAO ESP32S3 Sense ready on ${state.portPath} · Press Start Live Agent`
    : 'Plug in your XIAO ESP32S3 Sense over USB-C…';

  els.sessionBtn.textContent = live ? 'Stop Live Agent' : connecting ? 'Connecting…' : 'Start Live Agent';
  els.sessionBtn.disabled = connecting;
  els.sessionBtn.classList.toggle('active-danger', live);

  els.muteBtn.textContent = state.micMuted ? 'Mic Muted' : 'Mic Live';
  els.muteBtn.setAttribute('aria-pressed', String(state.micMuted));
  els.muteBtn.classList.toggle('is-muted', state.micMuted);
  els.muteBtn.classList.toggle('is-good', !state.micMuted && live);

  els.videoBtn.textContent = state.videoEnabled ? 'Vision On' : 'Vision Paused';
  els.videoBtn.setAttribute('aria-pressed', String(state.videoEnabled));

  const mode = state.echoGuard?.mode ?? 'speakers';
  els.echoBtn.textContent = mode === 'speakers' ? 'Audio: Speakers (Echo Guard)' : 'Audio: Headphones (Full Duplex)';

  if (typeof state.echoGuard?.bargeInRms === 'number') {
    els.bargeSlider.value = String(state.echoGuard.bargeInRms);
    els.bargeVal.textContent = String(state.echoGuard.bargeInRms);
  }

  if (state.geminiState === 'disconnected') {
    flushAudioOutput();
  }

  if (state.telemetry) {
    renderTelemetry(state.telemetry, lastParserStats);
  }
}

function renderTelemetry(t, parserStats) {
  if (parserStats) lastParserStats = parserStats;
  const usedPsram = Math.max(0, (t.psramTotal ?? 0) - (t.psramFree ?? 0));
  const pct = t.psramTotal > 0 ? Math.round((usedPsram / t.psramTotal) * 100) : 0;
  els.mPsram.textContent = `${(usedPsram / 1048576).toFixed(2)} / ${((t.psramTotal ?? 0) / 1048576).toFixed(1)} MB`;
  els.mPsramBar.value = pct;

  const tempStr = Number.isFinite(t.tempC) ? `${t.tempC.toFixed(1)}°C` : '—';
  els.mMcu.textContent = `${t.cpuMhz ?? 240} MHz · ${tempStr}`;
  els.mHeap.textContent = `Heap free: ${Math.round((t.heapFree ?? 0) / 1024)} KB · LED #${t.ledMode ?? 0}`;

  els.pillSensor.textContent = `Camera: ${t.cameraSensor || 'none'}`;
  els.pillSensor.className = `pill ${t.cameraReady ? 'ok' : ''}`;
  els.pillFps.textContent = `${Number(t.fps ?? 0).toFixed(1)} FPS`;

  els.mFrames.textContent = `A:${t.audioFrames ?? 0} · V:${t.videoFrames ?? 0}`;
  const crcErr = lastParserStats?.crcErrors ?? 0;
  els.mErrors.textContent = `CRC err: ${crcErr} · Drops: ${t.droppedFrames ?? 0}`;
}

function connectWs() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}`);
  ws.binaryType = 'arraybuffer';

  ws.addEventListener('open', () => {
    appendLog('Connected to local Mac companion server', 'info');
  });

  ws.addEventListener('close', () => {
    flushAudioOutput();
    renderState({ ...appState, boardConnected: false, geminiState: 'disconnected' });
    els.summary.textContent = 'Companion server disconnected — retrying…';
    setTimeout(connectWs, 1500);
  });

  ws.addEventListener('message', (event) => {
    if (event.data instanceof ArrayBuffer) {
      const bytes = new Uint8Array(event.data);
      if (bytes.length < 2) return;
      const prefix = bytes[0];
      const payload = bytes.subarray(1);

      if (prefix === WS_BIN_VIDEO) {
        const blob = new Blob([payload], { type: 'image/jpeg' });
        const nextUrl = URL.createObjectURL(blob);
        els.cameraImg.src = nextUrl;
        els.cameraImg.hidden = false;
        els.cameraPlaceholder.hidden = true;
        if (currentImgUrl) URL.revokeObjectURL(currentImgUrl);
        currentImgUrl = nextUrl;
      } else if (prefix === WS_BIN_GEMINI_AUDIO) {
        playPcm24k(payload);
      } else if (prefix === WS_BIN_MIC_AUDIO) {
        drawWaveform(payload);
      }
      return;
    }

    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    switch (msg.type) {
      case 'state':
        renderState(msg);
        break;
      case 'telemetry':
        renderTelemetry(msg.telemetry, msg.parserStats);
        break;
      case 'micLevel': {
        const dbfs = Number.isFinite(msg.dbfs) ? msg.dbfs : -96;
        els.mMic.textContent = `${dbfs.toFixed(1)} dBFS${msg.gated ? ' (gated)' : ''}`;
        const pct = Math.max(0, Math.min(100, Math.round(((dbfs + 70) / 70) * 100)));
        els.mMicBar.value = pct;
        break;
      }
      case 'geminiState':
        renderState({ ...appState, geminiState: msg.state });
        break;
      case 'transcript':
        appendTranscript(msg.role, msg.text);
        break;
      case 'turnComplete':
        activeBubbles.assistant = null;
        break;
      case 'interrupted':
      case 'bargeIn':
        flushAudioOutput();
        activeBubbles.assistant = null;
        appendLog(msg.type === 'bargeIn' ? 'Barge-in detected — flushed speaker queue' : 'Model interrupted by user', 'info');
        break;
      case 'snapshot':
        addSnapshotThumbnail(msg);
        appendLog(`Saved snapshot ${msg.filename} (${Math.round(msg.bytes / 1024)} KB)`, 'tool');
        break;
      case 'log':
        appendLog(msg.text, msg.level);
        break;
      default:
        break;
    }
  });
}

// UI Event Wiring
els.sessionBtn.addEventListener('click', async () => {
  const isLive = appState.geminiState === 'connected' || appState.geminiState === 'speaking';
  if (isLive) {
    flushAudioOutput();
    sendJson({ type: 'stopSession' });
    return;
  }
  try {
    await ensureAudioOutput();
  } catch (err) {
    appendLog(`Audio playback init failed: ${err?.message || err}`, 'error');
  }
  sendJson({
    type: 'startSession',
    model: els.modelSelect.value,
    voice: els.voiceSelect.value,
  });
});

els.muteBtn.addEventListener('click', () => {
  sendJson({ type: 'setMute', muted: !appState.micMuted });
});

els.videoBtn.addEventListener('click', () => {
  sendJson({ type: 'setVideoEnabled', enabled: !appState.videoEnabled });
});

els.echoBtn.addEventListener('click', () => {
  const nextMode = appState.echoGuard?.mode === 'speakers' ? 'headphones' : 'speakers';
  sendJson({ type: 'setEchoGuard', mode: nextMode });
});

els.snapshotBtn.addEventListener('click', () => {
  sendJson({ type: 'captureSnapshot', reason: 'manual' });
});

els.clearTranscriptBtn.addEventListener('click', () => {
  els.transcriptFeed.replaceChildren(els.transcriptEmpty);
  els.transcriptEmpty.hidden = false;
  activeBubbles = { user: null, assistant: null };
});

els.textForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = els.textInput.value.trim();
  if (!text) return;
  const isLive = appState.geminiState === 'connected' || appState.geminiState === 'speaking';
  if (!isLive) {
    appendLog('Start Live Agent first before sending text messages.', 'warn');
    return;
  }
  try {
    await ensureAudioOutput();
  } catch (err) {
    appendLog(`Audio playback init failed: ${err?.message || err}`, 'error');
  }
  sendJson({ type: 'sendText', text });
  els.textInput.value = '';
});

els.gainSlider.addEventListener('input', () => {
  els.gainVal.textContent = `${Number(els.gainSlider.value).toFixed(1)}×`;
});
els.gainSlider.addEventListener('change', () => {
  sendJson({ type: 'setMicGain', gain: Number(els.gainSlider.value) });
});

els.bargeSlider.addEventListener('input', () => {
  els.bargeVal.textContent = els.bargeSlider.value;
});
els.bargeSlider.addEventListener('change', () => {
  sendJson({ type: 'setEchoGuard', bargeInRms: Number(els.bargeSlider.value) });
});

els.fpsSlider.addEventListener('input', () => {
  els.fpsVal.textContent = els.fpsSlider.value;
});

els.qualitySlider.addEventListener('input', () => {
  els.qualityVal.textContent = els.qualitySlider.value;
});

els.applyHwBtn.addEventListener('click', () => {
  sendJson({
    type: 'setCamera',
    fps: Number(els.fpsSlider.value),
    quality: Number(els.qualitySlider.value),
    sizeIndex: Number(els.sizeSelect.value),
    hmirror: els.hmirrorCheck.checked,
    vflip: els.vflipCheck.checked,
  });
  appendLog('Sent camera settings to XIAO ESP32S3 Sense', 'info');
});

// Keyboard shortcuts when not focused on interactive elements or inside open overlays
window.addEventListener('keydown', (e) => {
  if (e.repeat) return;
  if (els.snapshotDialog.open || els.settingsPopover.matches(':popover-open')) return;
  if (e.target instanceof Element && e.target.closest('button, a, summary, input, textarea, select, [contenteditable]')) {
    return;
  }
  if (e.code === 'Space') {
    e.preventDefault();
    els.muteBtn.click();
  } else if (e.key.toLowerCase() === 's' && !e.metaKey && !e.ctrlKey && !e.altKey) {
    els.snapshotBtn.click();
  }
});

connectWs();
