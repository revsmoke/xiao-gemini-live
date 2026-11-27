# XIAO ESP32S3 Sense × Gemini Live Agent

Turn a **Seeed Studio XIAO ESP32S3 Sense** (240 MHz dual-core ESP32-S3, 8 MB OPI PSRAM, OV3660/OV2640 camera, onboard PDM microphone, user LED) into a real-time **voice + vision Live Agent** powered by **`gemini-3.8-live`** (with selectable fallback models).

---

## Architecture

- **v1 (Active Now — USB-C Tethered):**
  - **Firmware (`firmware/`):** Dual-core FreeRTOS C++ firmware built with PlatformIO (`ESP_I2S` PDM RX on Core 0 at 16 kHz / 16-bit PCM with DC-blocker + configurable digital gain; `esp_camera` in 8 MB OPI PSRAM on Core 1 streaming VGA JPEG + on-demand 1024×768 XGA snapshots; `GPIO 21` onboard LED state machine; `XGL1` CRC16-CCITT binary framing over high-speed native USB-CDC).
  - **Mac Companion (`companion/`):** TypeScript server using the official `@google/genai` SDK (`v1beta` Live API) bridging XIAO mic + camera to **`gemini-3.8-live`**, with **Smart Speaker Echo Guard** (or full-duplex Headphones mode), Google Search grounding, live tools (`capture_highres_snapshot`, `set_board_led`), and a live Web HUD (`http://127.0.0.1:3456`) with a 24 kHz PCM `AudioWorklet` speaker player and instant barge-in queue flush.
- **v2 (Mobile-Ready Roadmap):**
  - Firmware isolates all framing behind `xgl::ITransport` (`firmware/include/transport.h`). Swapping `UsbCdcTransport` for a Wi-Fi WebSocket transport + attaching an external I2S speaker amp (e.g. MAX98357A) enables untethered mobile operation without rewriting audio, camera, or protocol code.

---

## Quick Start

### 1. Start the Companion Server
Copy `.env.example` to `.env` and load it with `set -a && source .env && set +a` (or run `export GEMINI_API_KEY=...` directly in your shell), and plug your XIAO ESP32S3 Sense in via USB-C:

```bash
cd companion
npm install
npm run dev
```

Open **http://127.0.0.1:3456** in your browser and click **Start Live Agent**.

### 2. Controls & Shortcuts
- **Start / Stop Live Agent** — Connects to `gemini-3.8-live` and unlocks 24 kHz voice playback on your laptop speakers/headphones.
- **`Space`** — Toggle microphone mute.
- **`S`** — Capture a 1024×768 high-resolution snapshot (also triggerable by voice: *"save a photo of this"*).
- **Audio: Speakers (Echo Guard) / Headphones (Full Duplex)** — Prevents Gemini from hearing itself on open speakers while still letting you interrupt loudly; switch to **Headphones** for zero-gate full-duplex barge-in.
- **Hardware & Audio** popover — Tune PDM mic gain (`0.5×–6.0×`), speaker barge-in threshold, camera FPS (`1–5`), JPEG quality, resolution (`QVGA`–`HD`), and mirror/flip live on the ESP32-S3.

---

## Rebuilding / Reflashing Firmware

```bash
cd firmware
pio run -t upload
```

## Running Tests & Verification

```bash
cd companion
npm test                                          # Unit & HTTP hardening tests (Vitest)
npm run build                                     # Strict TypeScript typecheck
npx tsx scripts/verify-hardware-and-live.ts       # Live XIAO USB + Gemini 3.8 Live smoke test
bash scripts/browser-e2e.sh                       # playwright-cli browser HUD E2E test
```
