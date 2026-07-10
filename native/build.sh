#!/bin/bash
set -e
cd "$(dirname "$0")"

if ! command -v swiftc &>/dev/null; then
    echo "Error: swiftc not found. Install Xcode Command Line Tools: xcode-select --install" >&2
    exit 1
fi

FRAMEWORKS="-framework ScreenCaptureKit -framework CoreMedia -framework Foundation"

# Apple Silicon only — Intel Mac support was dropped in v1.7.0
swiftc capture-audio.swift $FRAMEWORKS -target arm64-apple-macos13.0 -O -o capture-audio
chmod +x capture-audio

echo "Built native/capture-audio (arm64)"

# ── Now Playing (MediaRemote, loaded via dlopen — only needs Foundation) ──
swiftc now-playing.swift -framework Foundation -target arm64-apple-macos13.0 -O -o now-playing
chmod +x now-playing

echo "Built native/now-playing (arm64)"
