# SPDX-License-Identifier: MIT
# Version 3: All-in-One Self-Contained Baked Image.
# Bakes the Google TV 13 ISO + pre-extracted kernel/initrd directly into the image
# so a single `docker run` works offline anywhere on Linux x86_64 with zero external ISO files.
#
# Build using ./build.sh (from a local ISO file OR a remote ISO_URL).

FROM node:22-slim AS nodebin

FROM debian:trixie-slim

ARG ISO_URL=""
ARG LOCAL_ISO_NAME="GoogleTV.iso"

ENV DEBIAN_FRONTEND=noninteractive \
    UNTV_HOST=0.0.0.0 \
    UNTV_PORT=8789 \
    UNTV_ADB_PORT=5555 \
    UNTV_ISO=/app/iso/GoogleTV.iso

COPY --from=nodebin /usr/local/bin/node /usr/local/bin/node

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
      curl \
      ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
COPY scripts/ ./scripts/
COPY web/ ./web/

# Stage local ISO if provided in build context (staged as .bin by build.sh to avoid root .dockerignore *.iso), or fetch ISO_URL
COPY deploy/v3-baked-image/.staged-iso/ /app/iso/
RUN set -eu; \
    mkdir -p /app/runtime /app/iso; \
    if [ -n "$ISO_URL" ]; then \
      echo "Baking Google TV ISO from $ISO_URL ..."; \
      curl -fL --retry 3 -o /app/iso/GoogleTV.iso "$ISO_URL"; \
    elif [ -f /app/iso/GoogleTV.iso.bin ]; then \
      mv /app/iso/GoogleTV.iso.bin /app/iso/GoogleTV.iso; \
    fi; \
    test -f /app/iso/GoogleTV.iso || (echo "ERROR: GoogleTV.iso missing — build via deploy/v3-baked-image/build.sh" >&2; exit 1); \
    7z e -o/app/runtime -y /app/iso/GoogleTV.iso kernel initrd.img >/dev/null; \
    gcc -O3 -shared -fPIC /app/scripts/dmabuf_nv12.c -o /app/runtime/libdmabuf_nv12.so -ldl; \
    chmod +x /app/scripts/install-apk.sh /app/scripts/media-bridge.py

VOLUME ["/app/runtime"]
EXPOSE 8789 5555

STOPSIGNAL SIGTERM
CMD ["node", "scripts/server.mjs"]
