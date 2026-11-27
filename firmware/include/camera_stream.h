#pragma once

#include "esp_camera.h"
#include <atomic>
#include <stdint.h>

namespace xgl {

class CameraStream {
 public:
  bool begin();
  camera_fb_t* grabFrame();
  void releaseFrame(camera_fb_t* fb);

  void applySettings(uint8_t fps, uint8_t quality, uint8_t sizeIndex, uint8_t flags);
  camera_fb_t* grabHighResSnapshot();

  bool isReady() const { return ready_; }
  uint8_t targetFps() const { return targetFps_.load(std::memory_order_relaxed); }
  uint8_t jpegQuality() const { return jpegQuality_.load(std::memory_order_relaxed); }
  const char* sensorName() const { return sensorName_; }

 private:
  bool ready_ = false;
  bool hasPsram_ = false;
  bool defaultVflip_ = false;
  std::atomic<uint8_t> targetFps_{2};
  std::atomic<uint8_t> jpegQuality_{14};
  framesize_t streamSize_ = FRAMESIZE_VGA;
  const char* sensorName_ = "none";
};

} // namespace xgl
