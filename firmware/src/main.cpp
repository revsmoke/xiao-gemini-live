#include <Arduino.h>
#include <atomic>
#include <esp_heap_caps.h>
#include <esp_system.h>
#include <math.h>
#include <stdio.h>
#include <string.h>

#include "audio_pdm.h"
#include "board_pins.h"
#include "camera_stream.h"
#include "protocol.h"
#include "usb_cdc_transport.h"

using namespace xgl;

namespace {

UsbCdcTransport gTransport;
AudioPdm gAudio;
CameraStream gCamera;

std::atomic<uint8_t> gLedMode{LED_WAIT_HOST};
std::atomic<bool> gSnapshotRequested{false};
std::atomic<bool> gPingRequested{false};
std::atomic<uint32_t> gVideoFramesSent{0};
std::atomic<uint32_t> gAudioFramesSent{0};
std::atomic<float> gMeasuredFps{0.0f};

struct PendingCameraSettings {
  uint8_t fps = 2;
  uint8_t quality = 14;
  uint8_t sizeIndex = 1;
  uint8_t flags = 0;
  bool dirty = false;
};

SemaphoreHandle_t gCamSettingsMutex = nullptr;
PendingCameraSettings gPendingCam;

float safeFloat(float v, float fallback = 0.0f) {
  return isfinite(v) ? v : fallback;
}

void setLedRaw(bool on) {
#if USER_LED_ACTIVE_LOW
  digitalWrite(USER_LED_PIN, on ? LOW : HIGH);
#else
  digitalWrite(USER_LED_PIN, on ? HIGH : LOW);
#endif
}

void updateLedStateMachine() {
  uint32_t now = millis();
  switch (gLedMode.load(std::memory_order_relaxed)) {
    case LED_OFF:
      setLedRaw(false);
      break;
    case LED_LISTENING:
      setLedRaw(true);
      break;
    case LED_SPEAKING:
      setLedRaw(((now / 85) % 2) == 0);
      break;
    case LED_ERROR: {
      uint32_t slot = (now / 120) % 10;
      setLedRaw(slot == 0 || slot == 2 || slot == 4);
      break;
    }
    case LED_WAIT_HOST:
    default:
      setLedRaw((now % 1600) < 160);
      break;
  }
}

void sendLog(const char* msg) {
  gTransport.sendFrame(FRAME_LOG, 0, reinterpret_cast<const uint8_t*>(msg), strlen(msg));
}

void sendTelemetry() {
  char json[512];
  size_t psramTotal = ESP.getPsramSize();
  size_t psramFree = ESP.getFreePsram();
  size_t heapFree = ESP.getFreeHeap();
  float chipTempC = safeFloat(temperatureRead(), 0.0f);

  int n = snprintf(
      json,
      sizeof(json),
      "{\"board\":\"XIAO_ESP32S3_SENSE\","
      "\"cpuMhz\":%lu,"
      "\"psramTotal\":%u,"
      "\"psramFree\":%u,"
      "\"heapFree\":%u,"
      "\"tempC\":%.1f,"
      "\"cameraReady\":%s,"
      "\"cameraSensor\":\"%s\","
      "\"micReady\":%s,"
      "\"micRms\":%.1f,"
      "\"micDbfs\":%.1f,"
      "\"micGain\":%.2f,"
      "\"fps\":%.2f,"
      "\"targetFps\":%u,"
      "\"jpegQuality\":%u,"
      "\"ledMode\":%u,"
      "\"audioFrames\":%lu,"
      "\"videoFrames\":%lu,"
      "\"droppedFrames\":%lu,"
      "\"uptimeMs\":%lu}",
      static_cast<unsigned long>(ESP.getCpuFreqMHz()),
      static_cast<unsigned>(psramTotal),
      static_cast<unsigned>(psramFree),
      static_cast<unsigned>(heapFree),
      chipTempC,
      gCamera.isReady() ? "true" : "false",
      gCamera.sensorName(),
      gAudio.isReady() ? "true" : "false",
      safeFloat(gAudio.lastRms(), 0.0f),
      safeFloat(gAudio.lastDbfs(), -96.0f),
      safeFloat(gAudio.gain(), 2.5f),
      safeFloat(gMeasuredFps.load(std::memory_order_relaxed), 0.0f),
      gCamera.targetFps(),
      gCamera.jpegQuality(),
      gLedMode.load(std::memory_order_relaxed),
      static_cast<unsigned long>(gAudioFramesSent.load(std::memory_order_relaxed)),
      static_cast<unsigned long>(gVideoFramesSent.load(std::memory_order_relaxed)),
      static_cast<unsigned long>(gTransport.droppedFrames()),
      static_cast<unsigned long>(millis()));

  if (n > 0 && static_cast<size_t>(n) < sizeof(json)) {
    gTransport.sendFrame(
        FRAME_TELEMETRY,
        0,
        reinterpret_cast<const uint8_t*>(json),
        static_cast<uint32_t>(n));
  }
}

// Core 0: dedicated low-latency PDM microphone capture task
void audioTask(void* /*param*/) {
  int16_t pcmBuf[AudioPdm::CHUNK_SAMPLES];
  for (;;) {
    size_t samples = gAudio.readChunk(pcmBuf, AudioPdm::CHUNK_SAMPLES);
    if (samples > 0 && gTransport.isConnected()) {
      if (gTransport.sendFrame(
              FRAME_AUDIO_PCM,
              0,
              reinterpret_cast<const uint8_t*>(pcmBuf),
              static_cast<uint32_t>(samples * sizeof(int16_t)))) {
        gAudioFramesSent.fetch_add(1, std::memory_order_relaxed);
      }
    } else {
      vTaskDelay(pdMS_TO_TICKS(10));
    }
  }
}

// Core 1: dedicated camera streaming + settings + snapshot + telemetry task
// Owns ALL SCCB/I2C camera sensor register access so there is zero bus contention.
void cameraAndTelemetryTask(void* /*param*/) {
  uint32_t lastFrameMs = 0;
  uint32_t lastTelemetryMs = 0;
  uint32_t fpsWindowStart = millis();
  uint32_t fpsWindowFrames = 0;

  for (;;) {
    uint32_t now = millis();

    // Apply any queued camera settings safely on the camera-owning task
    if (gCamSettingsMutex && xSemaphoreTake(gCamSettingsMutex, 0) == pdTRUE) {
      if (gPendingCam.dirty) {
        PendingCameraSettings next = gPendingCam;
        gPendingCam.dirty = false;
        xSemaphoreGive(gCamSettingsMutex);
        gCamera.applySettings(next.fps, next.quality, next.sizeIndex, next.flags);
      } else {
        xSemaphoreGive(gCamSettingsMutex);
      }
    }

    if (gSnapshotRequested.exchange(false, std::memory_order_relaxed)) {
      if (gCamera.isReady()) {
        camera_fb_t* snap = gCamera.grabHighResSnapshot();
        if (snap) {
          gTransport.sendFrame(FRAME_SNAPSHOT, 1, snap->buf, snap->len);
          gCamera.releaseFrame(snap);
        } else {
          sendLog("snapshot_failed");
        }
      } else {
        sendLog("snapshot_failed_camera_not_ready");
      }
    }

    uint8_t fps = gCamera.targetFps();
    uint32_t intervalMs = 1000 / (fps > 0 ? fps : 1);
    if (gCamera.isReady() && gTransport.isConnected() && (now - lastFrameMs) >= intervalMs) {
      lastFrameMs = now;
      camera_fb_t* fb = gCamera.grabFrame();
      if (fb) {
        if (gTransport.sendFrame(FRAME_VIDEO_JPEG, 0, fb->buf, fb->len)) {
          gVideoFramesSent.fetch_add(1, std::memory_order_relaxed);
          fpsWindowFrames++;
        }
        gCamera.releaseFrame(fb);
      }
    }

    if ((now - fpsWindowStart) >= 2000) {
      gMeasuredFps.store(
          (fpsWindowFrames * 1000.0f) / static_cast<float>(now - fpsWindowStart),
          std::memory_order_relaxed);
      fpsWindowStart = now;
      fpsWindowFrames = 0;
    }

    if (gPingRequested.exchange(false, std::memory_order_relaxed) || (now - lastTelemetryMs) >= 1000) {
      lastTelemetryMs = now;
      sendTelemetry();
    }

    vTaskDelay(pdMS_TO_TICKS(10));
  }
}

class HostCommandParser {
 public:
  void reset() {
    state_ = WAIT_MAGIC;
    magicIdx_ = 0;
  }

  void checkTimeout(uint32_t nowMs) {
    if (state_ != WAIT_MAGIC && (nowMs - lastByteMs_) > 250) {
      reset();
    }
  }

  void feed(uint8_t byte, uint32_t nowMs) {
    lastByteMs_ = nowMs;
    switch (state_) {
      case WAIT_MAGIC:
        if (byte == MAGIC[magicIdx_]) {
          header_[magicIdx_++] = byte;
          if (magicIdx_ == 4) {
            headerIdx_ = 4;
            state_ = READ_HEADER;
          }
        } else {
          magicIdx_ = (byte == MAGIC[0]) ? 1 : 0;
          if (magicIdx_ == 1) header_[0] = byte;
        }
        break;

      case READ_HEADER:
        header_[headerIdx_++] = byte;
        if (headerIdx_ == HEADER_SIZE) {
          payloadLen_ = static_cast<uint32_t>(header_[6]) |
                        (static_cast<uint32_t>(header_[7]) << 8) |
                        (static_cast<uint32_t>(header_[8]) << 16) |
                        (static_cast<uint32_t>(header_[9]) << 24);
          if (payloadLen_ > sizeof(payload_)) {
            reset();
          } else {
            payloadIdx_ = 0;
            trailerIdx_ = 0;
            state_ = (payloadLen_ > 0) ? READ_PAYLOAD : READ_TRAILER;
          }
        }
        break;

      case READ_PAYLOAD:
        payload_[payloadIdx_++] = byte;
        if (payloadIdx_ == payloadLen_) {
          state_ = READ_TRAILER;
        }
        break;

      case READ_TRAILER:
        trailer_[trailerIdx_++] = byte;
        if (trailerIdx_ == TRAILER_SIZE) {
          uint16_t rxCrc = static_cast<uint16_t>(trailer_[0]) |
                           (static_cast<uint16_t>(trailer_[1]) << 8);
          uint16_t calcCrc = compute_frame_crc(header_, payload_, payloadLen_);
          if (rxCrc == calcCrc) {
            dispatch(header_[4], payload_, payloadLen_);
          }
          reset();
        }
        break;
    }
  }

 private:
  enum State { WAIT_MAGIC, READ_HEADER, READ_PAYLOAD, READ_TRAILER };
  State state_ = WAIT_MAGIC;
  uint8_t header_[HEADER_SIZE] = {};
  uint8_t payload_[64] = {};
  uint8_t trailer_[TRAILER_SIZE] = {};
  size_t magicIdx_ = 0;
  size_t headerIdx_ = 0;
  uint32_t payloadLen_ = 0;
  uint32_t payloadIdx_ = 0;
  size_t trailerIdx_ = 0;
  uint32_t lastByteMs_ = 0;

  void dispatch(uint8_t type, const uint8_t* data, uint32_t len) {
    switch (type) {
      case CMD_LED:
        if (len >= 1) {
          gLedMode.store(data[0], std::memory_order_relaxed);
        }
        break;
      case CMD_CAMERA:
        if (len >= 4 && gCamSettingsMutex && xSemaphoreTake(gCamSettingsMutex, pdMS_TO_TICKS(20)) == pdTRUE) {
          gPendingCam.fps = data[0];
          gPendingCam.quality = data[1];
          gPendingCam.sizeIndex = data[2];
          gPendingCam.flags = data[3];
          gPendingCam.dirty = true;
          xSemaphoreGive(gCamSettingsMutex);
        }
        break;
      case CMD_SNAPSHOT:
        gSnapshotRequested.store(true, std::memory_order_relaxed);
        break;
      case CMD_MIC_GAIN:
        if (len >= 1) {
          gAudio.setGain(static_cast<float>(data[0]) / 10.0f);
        }
        break;
      case CMD_PING:
        gPingRequested.store(true, std::memory_order_relaxed);
        break;
      default:
        break;
    }
  }
};

HostCommandParser gCmdParser;
bool gWasConnected = false;

} // namespace

void setup() {
  pinMode(USER_LED_PIN, OUTPUT);
  setLedRaw(true);

  gCamSettingsMutex = xSemaphoreCreateMutex();
  gTransport.begin();
  delay(250);

  bool camOk = gCamera.begin();
  bool micOk = gAudio.begin();

  gLedMode.store((!camOk || !micOk) ? LED_ERROR : LED_WAIT_HOST, std::memory_order_relaxed);

  xTaskCreatePinnedToCore(audioTask, "xgl_audio", 8192, nullptr, 3, nullptr, 0);
  xTaskCreatePinnedToCore(cameraAndTelemetryTask, "xgl_cam", 8192, nullptr, 2, nullptr, 1);

  sendLog(camOk && micOk ? "XIAO ESP32S3 Sense ready (camera + PDM mic online)"
                         : "XIAO boot warning: check Sense expansion board seating");
}

void loop() {
  uint32_t now = millis();
  bool connected = gTransport.isConnected();
  if (gWasConnected && !connected) {
    gCmdParser.reset();
    if (gLedMode.load(std::memory_order_relaxed) != LED_ERROR) {
      gLedMode.store(LED_WAIT_HOST, std::memory_order_relaxed);
    }
  }
  gWasConnected = connected;

  int b;
  while ((b = gTransport.readByte()) >= 0) {
    gCmdParser.feed(static_cast<uint8_t>(b), now);
  }
  gCmdParser.checkTimeout(now);
  updateLedStateMachine();
  delay(5);
}
