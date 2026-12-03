# SPDX-License-Identifier: MIT
# Version 2: URL Auto-Download UnTV image.
# Downloads UNTV_ISO_URL once into the persistent /app/runtime volume on first boot,
# verifies optional UNTV_ISO_SHA256, and starts UnTV without touching core scripts.

FROM node:22-slim AS nodebin

FROM debian:trixie-slim

ENV DEBIAN_FRONTEND=noninteractive \
    UNTV_HOST=0.0.0.0 \
    UNTV_PORT=8789 \
    UNTV_ADB_PORT=5555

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
COPY deploy/v2-url-autodownload/entrypoint.sh /usr/local/bin/untv-entrypoint.sh

RUN mkdir -p /app/runtime /app/iso \
    && gcc -O3 -shared -fPIC /app/scripts/dmabuf_nv12.c -o /app/runtime/libdmabuf_nv12.so -ldl \
    && chmod +x /app/scripts/install-apk.sh /app/scripts/media-bridge.py /usr/local/bin/untv-entrypoint.sh

VOLUME ["/app/runtime"]
EXPOSE 8789 5555

STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/local/bin/untv-entrypoint.sh"]
