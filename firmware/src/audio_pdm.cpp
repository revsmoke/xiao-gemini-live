#include "audio_pdm.h"
#include "board_pins.h"
#include <math.h>

namespace xgl {

bool AudioPdm::begin() {
  i2s_.setPinsPdmRx(PDM_MIC_CLK_PIN, PDM_MIC_DATA_PIN);
  bool ok = i2s_.begin(
      I2S_MODE_PDM_RX,
      SAMPLE_RATE,
      I2S_DATA_BIT_WIDTH_16BIT,
      I2S_SLOT_MODE_MONO,
      I2S_STD_SLOT_LEFT);
  ready_ = ok;
  return ok;
}

void AudioPdm::setGain(float gain) {
  if (gain < 0.2f) gain = 0.2f;
  if (gain > 10.0f) gain = 10.0f;
  gain_ = gain;
}

size_t AudioPdm::readChunk(int16_t* outSamples, size_t maxSamples) {
  if (!ready_ || !outSamples || maxSamples == 0) {
    return 0;
  }
  size_t bytesToRead = maxSamples * sizeof(int16_t);
  size_t bytesRead = i2s_.readBytes(reinterpret_cast<char*>(outSamples), bytesToRead);
  if (bytesRead < sizeof(int16_t)) {
    return 0;
  }

  size_t count = bytesRead / sizeof(int16_t);
  float g = gain_;
  double sumSq = 0.0;

  // 1-pole DC blocker + configurable digital gain + saturation clamp
  for (size_t i = 0; i < count; ++i) {
    float x = static_cast<float>(outSamples[i]);
    float y = x - dcPrevIn_ + 0.995f * dcPrevOut_;
    dcPrevIn_ = x;
    dcPrevOut_ = y;

    float scaled = y * g;
    if (scaled > 32767.0f) scaled = 32767.0f;
    if (scaled < -32768.0f) scaled = -32768.0f;

    int16_t s = static_cast<int16_t>(scaled);
    outSamples[i] = s;
    sumSq += static_cast<double>(s) * static_cast<double>(s);
  }

  float rms = static_cast<float>(sqrt(sumSq / static_cast<double>(count)));
  lastRms_ = rms;
  lastDbfs_ = (rms > 1.0f) ? (20.0f * log10f(rms / 32768.0f)) : -96.0f;
  return count;
}

} // namespace xgl
