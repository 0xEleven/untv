# UnTV — Google TV 13 in your browser

Inspired by [Undroid](https://github.com/0xEleven/undroid), **UnTV** runs full **Google TV 13** inside a browser tab at **1080p 60 FPS** — powered by native **KVM CPU virtualization**, **VirGL hardware GPU acceleration (OpenGL ES 3.2)**, a zero-copy **DMA-BUF → Hardware H.264 → WebCodecs** media pipeline, **persistent ext4 storage**, **browser audio**, and **all-architecture APK sideloading** (`x86_64`, `x86`, `arm64-v8a`, `armeabi-v7a`, `armeabi` via `libndk_translation`).

---

## Features

- **1080p 60 FPS & 30 FPS Hardware Streaming**: Zero-copy QEMU D-Bus DMA-BUF → GPU NV12 shader (`scripts/dmabuf_nv12.c`) → auto-detected hardware H.264 encoder (**Intel/AMD VA-API**, **NVIDIA NVENC**, or **x264 ultrafast** fallback) → browser hardware **WebCodecs `VideoDecoder`**.
- **All-Codec Video Playback**: Verified smooth video rendering across H.264, HEVC/H.265, VP9 (YouTube TV), and VP8 with zero black screens or overlay tiling.
- **No Google Login Required**: Automatically skips the first-boot Google TV Setup Wizard straight to the Home Screen (you can still sign into Google Play or YouTube anytime if you want).
- **All-Architecture APK Sideloading**: Drag and drop any `.apk`, `.apkm`, `.xapk`, or `.apks` onto the TV screen (supports `x86_64`, `x86`, `arm64-v8a`, and `armeabi-v7a` with automatic Play Protect bypass and smart ABI split selection).
- **Persistent Storage**: Sparse ext4 `runtime/data.img` (auto-created 16 GB ext4 or initialized from `Storages/DATA-*GB-EXT4.zip`, resettable in the UI) with dynamic KVM memory ballooning (`virtio-balloon-pci`).
- **Low Idle Footprint**: Automatically pauses GPU capture and H.264 encoding (and drops silent audio packets) when no browser tab is open or the tab is minimized.
- **Native Browser Audio & Controls**: 44.1 kHz stereo PCM audio via Web Audio API, interactive Google TV D-Pad remote, full keyboard (`Arrows`, `Enter`, `Esc` = Back, `Alt+H` = Home), direct mouse/pointer, sideloaded app launcher, and ADB over TCP (`127.0.0.1:5555`).

---

## Quick Start (Native Linux x86_64)

### 1. System Prerequisites (Debian / Ubuntu)
Zero npm packages required (uses Node.js 22+ built-in APIs):

```sh
sudo apt install qemu-system-x86 qemu-system-modules-opengl libvirglrenderer1 \
  dbus ffmpeg python3 python3-gi gir1.2-glib-2.0 gcc p7zip-full unzip e2fsprogs
```

*(For Intel/AMD hardware H.264 encoding, ensure `intel-media-va-driver` or `mesa-va-drivers` is installed and your user has RW access to `/dev/kvm` and `/dev/dri/renderD*`.)*

### 2. Place Your ISO & Run
Place your Google TV 13 x86_64 `.iso` in `./iso/` (or parent directory, or set `UNTV_ISO=/path/to/GoogleTV.iso`), then:

```sh
npm start
```

Open **http://127.0.0.1:8789/** in Chrome, Edge, Brave, Safari 16.4+, or Firefox 130+.

---

## Quick Start (Docker — Linux x86_64 / WSL2)

```sh
mkdir -p iso
cp "/path/to/GoogleTV 13.iso" iso/
docker compose up --build
```

Open **http://127.0.0.1:8789/**.

- **CPU-only Linux server (no GPU)**: Remove the `- /dev/dri:/dev/dri` line from [docker-compose.yml](docker-compose.yml); UnTV will automatically fall back to SwiftShader + `libx264`.
- **LAN access**: Modern browsers require a Secure Context (`localhost` or `https://`) for `WebCodecs VideoDecoder`. Put UnTV behind an HTTPS reverse proxy (e.g. Caddy or Nginx) when accessing from another device on your network.

---

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `UNTV_ISO` | Auto-detected (`./iso/*.iso`, `../*.iso`) | Path to the Google TV 13 x86_64 ISO |
| `UNTV_STORAGES` | Auto-detected (`./Storages`, `../Storages`) | Optional folder with `DATA-*GB-EXT4.zip` templates |
| `UNTV_HOST` | `127.0.0.1` | HTTP & ADB bind host (`0.0.0.0` in Docker) |
| `UNTV_PORT` | `8789` | Web UI & WebSocket port |
| `UNTV_ADB_PORT` | `5555` | Host port forwarded to guest ADB (`:5555`) |
| `UNTV_RENDER_NODE` | Auto-detected (`/dev/dri/renderD*`) | Override DRM render node for VirGL & VA-API |
| `UNTV_SKIP_SETUP` | `1` | Set to `0` to keep the first-boot Google TV Setup Wizard |
| `UNTV_OPEN` | `0` | Set to `1` to auto-open your browser on startup |
