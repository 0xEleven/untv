# SPDX-License-Identifier: MIT
# Multi-stage Linux x86_64 container for UnTV (Google TV 13 in your browser).
# Supports KVM + Intel/AMD VirGL & VA-API hardware acceleration, NVIDIA NVENC,
# and automatic CPU software fallback (SwiftShader + x264) when no GPU is passed through.

FROM node:22-slim AS nodebin

FROM debian:trixie-slim

ENV DEBIAN_FRONTEND=noninteractive \
    UNTV_HOST=0.0.0.0 \
    UNTV_PORT=8789 \
    UNTV_ADB_PORT=5555

# Copy Node.js 22 runtime (UnTV has zero npm dependencies)
COPY --from=nodebin /usr/local/bin/node /usr/local/bin/node

# Install QEMU/KVM + D-Bus GL display + Intel/AMD Mesa & VA-API + FFmpeg + Python GI + build tool
RUN apt-get update && apt-get install -y --no-install-recommends \
      qemu-system-x86 \
      qemu-system-modules-opengl \
      libvirglrenderer1 \
      libegl-mesa0 \
      libgles2 \
      libgbm1 \
      libgl1-mesa-dri \
      mesa-va-drivers \
      intel-media-va-driver \
      va-driver-all \
      ffmpeg \
      dbus \
      python3 \
      python3-gi \
      gir1.2-glib-2.0 \
      gcc \
      libc6-dev \
      p7zip-full \
      unzip \
      e2fsprogs \
      util-linux \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
COPY scripts/ ./scripts/
COPY web/ ./web/

# Pre-compile the zero-header GPU DMA-BUF -> NV12 converter
RUN mkdir -p /app/runtime /app/iso \
    && gcc -O3 -shared -fPIC /app/scripts/dmabuf_nv12.c -o /app/runtime/libdmabuf_nv12.so -ldl \
    && chmod +x /app/scripts/install-apk.sh /app/scripts/media-bridge.py

VOLUME ["/app/runtime", "/app/iso"]
EXPOSE 8789 5555

STOPSIGNAL SIGTERM
CMD ["node", "scripts/server.mjs"]
