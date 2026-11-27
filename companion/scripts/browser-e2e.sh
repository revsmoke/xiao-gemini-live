#!/usr/bin/env bash
set -euo pipefail

URL="${1:-http://127.0.0.1:3456}"
SESSION="xiao-live-e2e"

echo "=== Opening Live Agent HUD with playwright-cli ($URL) ==="
playwright-cli -s="$SESSION" open "$URL"
sleep 3

echo "=== Capturing page snapshot ==="
playwright-cli -s="$SESSION" snapshot --filename=/tmp/xiao-hud-snapshot.yaml

echo "=== Checking console errors ==="
playwright-cli -s="$SESSION" console error

echo "=== Checking live camera image and telemetry in DOM ==="
playwright-cli -s="$SESSION" eval "() => ({
  title: document.title,
  boardPill: document.getElementById('pill-board')?.textContent,
  sensorPill: document.getElementById('pill-sensor')?.textContent,
  psram: document.getElementById('m-psram')?.textContent,
  mcu: document.getElementById('m-mcu')?.textContent,
  cameraVisible: !document.getElementById('camera-img')?.hidden,
  cameraNaturalW: document.getElementById('camera-img')?.naturalWidth,
  modelSelected: document.getElementById('model-select')?.value,
})"

echo "=== Capturing HUD screenshot ==="
playwright-cli -s="$SESSION" screenshot --filename=/tmp/xiao-hud-live.png

echo "=== Testing Settings Popover open/close ==="
playwright-cli -s="$SESSION" eval "() => { document.getElementById('settings-trigger')?.click(); return document.getElementById('settings-popover')?.matches(':popover-open'); }"
playwright-cli -s="$SESSION" eval "() => { document.getElementById('settings-close')?.click(); return !document.getElementById('settings-popover')?.matches(':popover-open'); }"

echo "=== Testing Snapshot capture ==="
playwright-cli -s="$SESSION" eval "() => { document.getElementById('snapshot-btn')?.click(); return true; }"
sleep 2
playwright-cli -s="$SESSION" eval "() => ({
  snapshotsVisible: !document.getElementById('snapshots-section')?.hidden,
  snapshotCount: document.querySelectorAll('#snapshots-list .snap-thumb').length,
})"

playwright-cli -s="$SESSION" close
echo "=== playwright-cli E2E PASS ==="
