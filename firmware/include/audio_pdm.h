#pragma once

#include <ESP_I2S.h>
#include <stddef.h>
#include <stdint.h>

namespace xgl {

class AudioPdm {
 public:
  static constexpr uint32_t SAMPLE_RATE = 16000;
  static constexpr size_t CHUNK_SAMPLES = 640; // 40 ms at 16 kHz (1280 bytes)

  bool begin();
  size_t readChunk(int16_t* outSamples, size_t maxSamples);

  void setGain(float gain);
  float gain() const { return gain_; }
  float lastRms() const { return lastRms_; }
  float lastDbfs() const { return lastDbfs_; }
  bool isReady() const { return ready_; }

 private:
  I2SClass i2s_;
  bool ready_ = false;
  volatile float gain_ = 2.5f;
  volatile float lastRms_ = 0.0f;
  volatile float lastDbfs_ = -96.0f;
  float dcPrevIn_ = 0.0f;
  float dcPrevOut_ = 0.0f;
};

} // namespace xgl
