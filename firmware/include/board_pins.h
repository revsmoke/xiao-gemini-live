#pragma once

// Verified Seeed Studio XIAO ESP32S3 Sense pin mapping
// Camera (OV2640 / OV3660 / OV5640 on Sense expansion board)
#define CAM_PIN_PWDN    -1
#define CAM_PIN_RESET   -1
#define CAM_PIN_XCLK    10
#define CAM_PIN_SIOD    40
#define CAM_PIN_SIOC    39

#define CAM_PIN_Y9      48
#define CAM_PIN_Y8      11
#define CAM_PIN_Y7      12
#define CAM_PIN_Y6      14
#define CAM_PIN_Y5      16
#define CAM_PIN_Y4      18
#define CAM_PIN_Y3      17
#define CAM_PIN_Y2      15

#define CAM_PIN_VSYNC   38
#define CAM_PIN_HREF    47
#define CAM_PIN_PCLK    13

// Onboard PDM Microphone (MSM261D3526H1CPM on Sense expansion board)
#define PDM_MIC_CLK_PIN  42
#define PDM_MIC_DATA_PIN 41

// Onboard User LED (active LOW on XIAO ESP32S3)
#define USER_LED_PIN     21
#define USER_LED_ACTIVE_LOW 1
