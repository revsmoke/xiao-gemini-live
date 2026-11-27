#include "usb_cdc_transport.h"
#include "protocol.h"
#include <Arduino.h>

namespace xgl {

bool UsbCdcTransport::begin() {
  txMutex_ = xSemaphoreCreateMutex();
  Serial.setRxBufferSize(4096);
#if ARDUINO_USB_MODE == 1 && ARDUINO_USB_CDC_ON_BOOT == 1
  Serial.setTxBufferSize(16384);
#endif
  Serial.begin(115200);
#if ARDUINO_USB_MODE == 1 && ARDUINO_USB_CDC_ON_BOOT == 1
  Serial.setTxTimeoutMs(30);
#endif
  return txMutex_ != nullptr;
}

bool UsbCdcTransport::isConnected() const {
  return static_cast<bool>(Serial);
}

bool UsbCdcTransport::writeAll(const uint8_t* buf, size_t len, uint32_t deadlineMs) {
  size_t sent = 0;
  constexpr size_t CHUNK = 1024;
  while (sent < len) {
    if (!isConnected() || static_cast<int32_t>(millis() - deadlineMs) >= 0) {
      return false;
    }
    size_t toWrite = (len - sent) > CHUNK ? CHUNK : (len - sent);
    size_t written = Serial.write(buf + sent, toWrite);
    if (written == 0) {
      vTaskDelay(pdMS_TO_TICKS(2));
      continue;
    }
    sent += written;
  }
  return true;
}

bool UsbCdcTransport::sendFrame(uint8_t type, uint8_t flags, const uint8_t* payload, uint32_t len) {
  if (!txMutex_ || len > MAX_PAYLOAD_SIZE || (len > 0 && payload == nullptr)) {
    dropped_.fetch_add(1, std::memory_order_relaxed);
    return false;
  }
  if (!isConnected()) {
    return false;
  }
  if (xSemaphoreTake(txMutex_, pdMS_TO_TICKS(100)) != pdTRUE) {
    dropped_.fetch_add(1, std::memory_order_relaxed);
    return false;
  }

  uint8_t header[HEADER_SIZE];
  encode_header(header, type, flags, len);
  uint16_t crc = compute_frame_crc(header, payload, len);
  uint8_t trailer[TRAILER_SIZE] = {
      static_cast<uint8_t>(crc & 0xFF),
      static_cast<uint8_t>((crc >> 8) & 0xFF),
  };

  uint32_t deadlineMs = millis() + 250;
  bool ok = writeAll(header, HEADER_SIZE, deadlineMs);
  if (ok && payload && len > 0) {
    ok = writeAll(payload, len, deadlineMs);
  }
  if (ok) {
    ok = writeAll(trailer, TRAILER_SIZE, deadlineMs);
  }

  if (!ok) {
    dropped_.fetch_add(1, std::memory_order_relaxed);
  }
  xSemaphoreGive(txMutex_);
  return ok;
}

int UsbCdcTransport::readByte() {
  if (Serial.available() > 0) {
    return Serial.read();
  }
  return -1;
}

} // namespace xgl
