#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC_DIR="$ROOT_DIR/tool-server"
OUT_DIR="$ROOT_DIR/bin"
mkdir -p "$OUT_DIR"

GO_IMAGE="${GO_BUILD_IMAGE:-golang:1.22-alpine}"
ARCHS="${TOOL_SERVER_ARCHS:-amd64 arm64}"

echo "Building Go tool-server static binaries using Docker ($GO_IMAGE)..."
for ARCH in $ARCHS; do
  echo " -> linux/$ARCH"
  docker run --rm \
    -v "$SRC_DIR:/src:ro" \
    -v "$OUT_DIR:/out" \
    -w /src \
    -e CGO_ENABLED=0 \
    -e GOOS=linux \
    -e GOARCH="$ARCH" \
    "$GO_IMAGE" \
    go build -trimpath -ldflags="-s -w" -o "/out/tool-server-linux-$ARCH" .
done

ls -lh "$OUT_DIR"/tool-server-linux-*
