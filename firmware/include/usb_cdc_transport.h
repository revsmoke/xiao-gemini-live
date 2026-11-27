#pragma once

#include "transport.h"
#include <atomic>
#include <freertos/FreeRTOS.h>
#include <freertos/semphr.h>

namespace xgl {

class UsbCdcTransport : public ITransport {
 public:
  bool begin() override;
  bool isConnected() const override;
  bool sendFrame(uint8_t type, uint8_t flags, const uint8_t* payload, uint32_t len) override;
  int readByte() override;
  uint32_t droppedFrames() const override { return dropped_.load(std::memory_order_relaxed); }

 private:
  bool writeAll(const uint8_t* buf, size_t len, uint32_t deadlineMs);
  SemaphoreHandle_t txMutex_ = nullptr;
  std::atomic<uint32_t> dropped_{0};
};

} // namespace xgl
