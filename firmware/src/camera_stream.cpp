#include "camera_stream.h"
#include "board_pins.h"
#include <Arduino.h>

namespace xgl {

bool CameraStream::begin() {
  hasPsram_ = psramFound();

  camera_config_t cfg = {};
  cfg.ledc_channel = LEDC_CHANNEL_0;
  cfg.ledc_timer = LEDC_TIMER_0;
  cfg.pin_d0 = CAM_PIN_Y2;
  cfg.pin_d1 = CAM_PIN_Y3;
  cfg.pin_d2 = CAM_PIN_Y4;
  cfg.pin_d3 = CAM_PIN_Y5;
  cfg.pin_d4 = CAM_PIN_Y6;
  cfg.pin_d5 = CAM_PIN_Y7;
  cfg.pin_d6 = CAM_PIN_Y8;
  cfg.pin_d7 = CAM_PIN_Y9;
  cfg.pin_xclk = CAM_PIN_XCLK;
  cfg.pin_pclk = CAM_PIN_PCLK;
  cfg.pin_vsync = CAM_PIN_VSYNC;
  cfg.pin_href = CAM_PIN_HREF;
  cfg.pin_sccb_sda = CAM_PIN_SIOD;
  cfg.pin_sccb_scl = CAM_PIN_SIOC;
  cfg.pin_pwdn = CAM_PIN_PWDN;
  cfg.pin_reset = CAM_PIN_RESET;
  cfg.xclk_freq_hz = 20000000;
  cfg.pixel_format = PIXFORMAT_JPEG;

  if (hasPsram_) {
    // Pre-allocate PSRAM frame buffers sized for max supported resolution (HD/XGA)
    // so runtime resolution upgrades and high-res snapshots never overflow.
    cfg.frame_size = FRAMESIZE_HD;
    cfg.jpeg_quality = 12;
    cfg.fb_count = 2;
    cfg.fb_location = CAMERA_FB_IN_PSRAM;
    cfg.grab_mode = CAMERA_GRAB_LATEST;
    streamSize_ = FRAMESIZE_VGA;
  } else {
    cfg.frame_size = FRAMESIZE_QVGA;
    cfg.jpeg_quality = 16;
    cfg.fb_count = 1;
    cfg.fb_location = CAMERA_FB_IN_DRAM;
    cfg.grab_mode = CAMERA_GRAB_WHEN_EMPTY;
    streamSize_ = FRAMESIZE_QVGA;
  }

  esp_err_t err = esp_camera_init(&cfg);
  if (err != ESP_OK) {
    ready_ = false;
    sensorName_ = "init_failed";
    return false;
  }

  sensor_t* s = esp_camera_sensor_get();
  if (s) {
    if (s->id.PID == OV2640_PID) {
      sensorName_ = "OV2640";
    } else if (s->id.PID == OV3660_PID) {
      sensorName_ = "OV3660";
      defaultVflip_ = true;
      s->set_vflip(s, 1);
      s->set_brightness(s, 1);
      s->set_saturation(s, -1);
    } else if (s->id.PID == OV5640_PID) {
      sensorName_ = "OV5640";
    } else {
      sensorName_ = "OV_UNKNOWN";
    }
    if (hasPsram_) {
      s->set_framesize(s, streamSize_);
      s->set_quality(s, jpegQuality_.load(std::memory_order_relaxed));
    }
    s->set_whitebal(s, 1);
    s->set_awb_gain(s, 1);
    s->set_exposure_ctrl(s, 1);
    s->set_gain_ctrl(s, 1);
  }

  ready_ = true;
  return true;
}

camera_fb_t* CameraStream::grabFrame() {
  if (!ready_) return nullptr;
  return esp_camera_fb_get();
}

void CameraStream::releaseFrame(camera_fb_t* fb) {
  if (fb) {
    esp_camera_fb_return(fb);
  }
}

void CameraStream::applySettings(uint8_t fps, uint8_t quality, uint8_t sizeIndex, uint8_t flags) {
  if (fps >= 1 && fps <= 10) {
    targetFps_.store(fps, std::memory_order_relaxed);
  }
  if (!ready_) return;

  sensor_t* s = esp_camera_sensor_get();
  if (!s) return;

  if (quality >= 8 && quality <= 40) {
    jpegQuality_.store(quality, std::memory_order_relaxed);
    s->set_quality(s, quality);
  }

  framesize_t nextSize = streamSize_;
  if (hasPsram_) {
    switch (sizeIndex) {
      case 0: nextSize = FRAMESIZE_QVGA; break; // 320x240
      case 1: nextSize = FRAMESIZE_VGA; break;  // 640x480
      case 2: nextSize = FRAMESIZE_SVGA; break; // 800x600
      case 3: nextSize = FRAMESIZE_HD; break;   // 1280x720
      default: break;
    }
  } else {
    nextSize = FRAMESIZE_QVGA;
  }
  if (nextSize != streamSize_) {
    streamSize_ = nextSize;
    s->set_framesize(s, streamSize_);
  }

  s->set_hmirror(s, (flags & 0x01) ? 1 : 0);
  bool vflip = defaultVflip_ ^ ((flags & 0x02) != 0);
  s->set_vflip(s, vflip ? 1 : 0);
}

camera_fb_t* CameraStream::grabHighResSnapshot() {
  if (!ready_) return nullptr;
  sensor_t* s = esp_camera_sensor_get();
  if (!s) return esp_camera_fb_get();

  framesize_t prevSize = streamSize_;
  uint8_t prevQuality = jpegQuality_.load(std::memory_order_relaxed);

  if (hasPsram_) {
    s->set_framesize(s, FRAMESIZE_XGA); // 1024x768 crisp snapshot
    s->set_quality(s, 10);
    // Discard both double-buffered stale frames before capturing XGA
    for (int i = 0; i < 2; ++i) {
      camera_fb_t* warm = esp_camera_fb_get();
      if (warm) esp_camera_fb_return(warm);
      vTaskDelay(pdMS_TO_TICKS(50));
    }
  }

  camera_fb_t* snap = esp_camera_fb_get();

  if (hasPsram_) {
    s->set_framesize(s, prevSize);
    s->set_quality(s, prevQuality);
  }
  return snap;
}

} // namespace xgl
