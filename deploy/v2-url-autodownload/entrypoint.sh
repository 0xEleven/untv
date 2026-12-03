#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Entrypoint for UnTV Version 2 (URL Auto-Download).
# Downloads UNTV_ISO_URL once into /app/runtime/GoogleTV.iso (resumable + atomic rename)
# if no ISO is already present, then hands off cleanly to Node.js with exec (preserves SIGTERM).
set -euo pipefail

ISO_TARGET="${UNTV_ISO:-/app/runtime/GoogleTV.iso}"

# If an ISO was mounted into /app/iso/, prefer it directly
if [ ! -f "$ISO_TARGET" ] && [ -d /app/iso ]; then
	FOUND="$(find /app/iso -maxdepth 1 -type f -iname '*.iso' | head -n 1 || true)"
	if [ -n "$FOUND" ]; then
		ISO_TARGET="$FOUND"
	fi
fi

# Otherwise download once from UNTV_ISO_URL into persistent /app/runtime
if [ ! -f "$ISO_TARGET" ]; then
	if [ -z "${UNTV_ISO_URL:-}" ]; then
		echo "[untv-v2] ERROR: No ISO found at $ISO_TARGET and UNTV_ISO_URL is not set." >&2
		echo "[untv-v2] Set UNTV_ISO_URL=https://your-host/GoogleTV13.iso in .env and restart." >&2
		exit 1
	fi

	mkdir -p "$(dirname "$ISO_TARGET")"
	PART="${ISO_TARGET}.part"
	echo "[untv-v2] Downloading Google TV 13 ISO from ${UNTV_ISO_URL} ..."
	curl -fL --retry 5 --retry-delay 3 --continue-at - --progress-bar \
		-o "$PART" "$UNTV_ISO_URL"

	if [ -n "${UNTV_ISO_SHA256:-}" ]; then
		echo "[untv-v2] Verifying SHA-256 checksum..."
		ACTUAL="$(sha256sum "$PART" | awk '{print $1}')"
		if [ "${ACTUAL,,}" != "${UNTV_ISO_SHA256,,}" ]; then
			echo "[untv-v2] ERROR: SHA-256 mismatch! Expected ${UNTV_ISO_SHA256}, got ${ACTUAL}" >&2
			rm -f "$PART"
			exit 1
		fi
		echo "[untv-v2] Checksum verified OK."
	fi

	mv -f "$PART" "$ISO_TARGET"
	echo "[untv-v2] ISO saved to ${ISO_TARGET} ($(du -h "$ISO_TARGET" | awk '{print $1}'))"
fi

export UNTV_ISO="$ISO_TARGET"
exec node /app/scripts/server.mjs
