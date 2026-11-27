#pragma once

#include <stddef.h>
#include <stdint.h>

namespace xgl {

static constexpr uint8_t MAGIC[4] = {'X', 'G', 'L', '1'};
static constexpr size_t HEADER_SIZE = 10;
static constexpr size_t TRAILER_SIZE = 2;
static constexpr uint32_t MAX_PAYLOAD_SIZE = 262144; // 256 KB

// Board -> Host frame types
enum FrameType : uint8_t {
  FRAME_AUDIO_PCM    = 0x01, // 16 kHz, 16-bit signed LE mono PCM
  FRAME_VIDEO_JPEG   = 0x02, // Continuous camera JPEG frame
  FRAME_TELEMETRY    = 0x03, // UTF-8 JSON hardware/stream metrics
  FRAME_LOG          = 0x04, // UTF-8 log message
  FRAME_SNAPSHOT     = 0x05, // High-res on-demand JPEG snapshot

  // Host -> Board command frame types
  CMD_LED            = 0x10, // payload[0]: LedMode
  CMD_CAMERA         = 0x11, // payload: [fps, quality, framesize_idx, flags]
  CMD_SNAPSHOT       = 0x12, // empty payload -> triggers high-res snapshot
  CMD_MIC_GAIN       = 0x13, // payload[0]: gain * 10 (e.g. 25 = 2.5x)
  CMD_PING           = 0x14, // empty payload -> board responds with telemetry
};

enum LedMode : uint8_t {
  LED_OFF        = 0,
  LED_WAIT_HOST  = 1, // slow breathe/blink
  LED_LISTENING  = 2, // solid on
  LED_SPEAKING   = 3, // fast active pulse
  LED_ERROR      = 4, // triple blink
};

inline uint16_t crc16_ccitt(const uint8_t* data, size_t len, uint16_t init = 0xFFFF) {
  uint16_t crc = init;
  for (size_t i = 0; i < len; ++i) {
    crc ^= static_cast<uint16_t>(data[i]) << 8;
    for (int bit = 0; bit < 8; ++bit) {
      if (crc & 0x8000) {
        crc = static_cast<uint16_t>((crc << 1) ^ 0x1021);
      } else {
        crc = static_cast<uint16_t>(crc << 1);
      }
    }
  }
  return crc;
}

inline void encode_header(uint8_t out[HEADER_SIZE], uint8_t type, uint8_t flags, uint32_t payloadLen) {
  out[0] = MAGIC[0];
  out[1] = MAGIC[1];
  out[2] = MAGIC[2];
  out[3] = MAGIC[3];
  out[4] = type;
  out[5] = flags;
  out[6] = static_cast<uint8_t>(payloadLen & 0xFF);
  out[7] = static_cast<uint8_t>((payloadLen >> 8) & 0xFF);
  out[8] = static_cast<uint8_t>((payloadLen >> 16) & 0xFF);
  out[9] = static_cast<uint8_t>((payloadLen >> 24) & 0xFF);
}

inline uint16_t compute_frame_crc(const uint8_t header[HEADER_SIZE], const uint8_t* payload, uint32_t payloadLen) {
  uint16_t crc = crc16_ccitt(header + 4, HEADER_SIZE - 4, 0xFFFF);
  if (payload && payloadLen > 0) {
    crc = crc16_ccitt(payload, payloadLen, crc);
  }
  return crc;
}

} // namespace xgl
