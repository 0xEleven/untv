#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Builds the self-contained UnTV Version 3 image (untv-baked:latest) from either
# a local Google TV 13 .iso path OR an UNTV_ISO_URL environment variable.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
STAGE_DIR="$SCRIPT_DIR/.staged-iso"
IMAGE_TAG="${UNTV_IMAGE_TAG:-untv-baked:latest}"

cleanup() {
	rm -rf "$STAGE_DIR"
}
trap cleanup EXIT

rm -rf "$STAGE_DIR"
mkdir -p "$STAGE_DIR"

if [ -n "${1:-}" ]; then
	ISO_SRC="$1"
	if [ ! -f "$ISO_SRC" ]; then
		echo "ERROR: ISO file not found: $ISO_SRC" >&2
		exit 1
	fi
	echo "[untv-v3] Staging local ISO for Docker build: $ISO_SRC"
	# Hardlink as .iso.bin (bypasses root .dockerignore *.iso without extra disk space), fallback to copy
	ln "$ISO_SRC" "$STAGE_DIR/GoogleTV.iso.bin" 2>/dev/null || cp "$ISO_SRC" "$STAGE_DIR/GoogleTV.iso.bin"
	docker build \
		-f "$SCRIPT_DIR/Dockerfile" \
		-t "$IMAGE_TAG" \
		"$REPO_DIR"
elif [ -n "${UNTV_ISO_URL:-}" ]; then
	echo "[untv-v3] Building baked image from URL: $UNTV_ISO_URL"
	docker build \
		-f "$SCRIPT_DIR/Dockerfile" \
		--build-arg "ISO_URL=$UNTV_ISO_URL" \
		-t "$IMAGE_TAG" \
		"$REPO_DIR"
else
	echo "Usage:" >&2
	echo "  ./build.sh \"/path/to/GoogleTV 13 BRTDTV.iso\"" >&2
	echo "  UNTV_ISO_URL=https://example.com/GoogleTV-13.iso ./build.sh" >&2
	exit 1
fi

echo "[untv-v3] Built self-contained image: $IMAGE_TAG"
echo "[untv-v3] Run with: docker compose up"
