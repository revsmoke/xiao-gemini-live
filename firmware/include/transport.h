#pragma once

#include <stddef.h>
#include <stdint.h>

namespace xgl {

/**
 * Pluggable transport abstraction so v1 (USB-C CDC) and v2 (Mobile Wi-Fi WebSocket)
 * share identical audio, camera, telemetry, and command pipelines.
 */
class ITransport {
 public:
  virtual ~ITransport() = default;
  virtual bool begin() = 0;
  virtual bool isConnected() const = 0;
  virtual bool sendFrame(uint8_t type, uint8_t flags, const uint8_t* payload, uint32_t len) = 0;
  virtual int readByte() = 0;
  virtual uint32_t droppedFrames() const = 0;
};

} // namespace xgl
