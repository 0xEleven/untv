<p align="center">
  <img src="assets/logo.svg" alt="UnTV" width="240" />
</p>

<p align="center">
  Run Google TV 13 in your browser at 1080p 60 FPS on Linux.
</p>

UnTV is a self-hosted Google TV 13 environment built on QEMU/KVM and VirGL, inspired by [Undroid](https://github.com/PycKamil/undroid) ([undroid.dev](https://undroid.dev)).

Instead of VNC, it pulls frames straight from QEMU over D-Bus DMA-BUF, converts them to NV12 on the GPU, encodes H.264 with VA-API (falling back to NVENC or x264), and decodes in the browser with WebCodecs. Audio streams over the Web Audio API.

## What's included

- 1080p streaming at 60 FPS or 30 FPS (switchable from the toolbar)
- Hardware GPU acceleration via VirGL (OpenGL ES 3.2), with H.264, HEVC, VP9, and VP8 video playback
- Skips the Google TV first-boot setup wizard automatically so you land on the home screen without signing in (you can still sign into Google Play or YouTube later)
- Drag-and-drop APK sideloading for `.apk`, `.apkm`, `.xapk`, and `.apks` across `x86_64`, `x86`, `arm64-v8a`, and `armeabi-v7a`
- Persistent ext4 storage (`runtime/data.img`, created automatically as a 16 GB sparse image or seeded from `Storages/DATA-*GB-EXT4.zip`)
- Pauses video capture and encoding when no browser tab is viewing
- On-screen remote, keyboard navigation (`Arrows`, `Enter`, `Esc` for Back, `Alt+H` for Home), mouse input, and ADB over TCP on `127.0.0.1:5555`

## Running locally (Linux x86_64)

You need Node.js 22+ (no `npm install` required, everything uses built-in APIs) and a Linux machine with `/dev/kvm` access.

On Debian/Ubuntu:

```sh
sudo apt install qemu-system-x86 qemu-system-modules-opengl libvirglrenderer1 \
  dbus ffmpeg python3 python3-gi gir1.2-glib-2.0 gcc p7zip-full unzip e2fsprogs
```

For Intel/AMD hardware encoding, install `intel-media-va-driver` or `mesa-va-drivers` and make sure your user can read and write `/dev/kvm` and `/dev/dri/renderD*`.

Put your Google TV 13 x86_64 `.iso` in `./iso/` (or point `UNTV_ISO` to it) and start the server:

```sh
npm start
```

Open `http://127.0.0.1:8789/` in Chrome, Edge, Brave, Safari 16.4+, or Firefox 130+.

## Running with Docker

```sh
mkdir -p iso
cp "/path/to/GoogleTV-13.iso" iso/
docker compose up --build
```

Open `http://127.0.0.1:8789/`.

A few notes for Docker setups:
- If the host has no GPU, remove `- /dev/dri:/dev/dri` from [docker-compose.yml](docker-compose.yml). UnTV falls back to SwiftShader and `libx264`.
- Browsers only expose WebCodecs on `localhost` or `https://`. If you access UnTV from another device on your LAN or over the internet, put it behind HTTPS.
- See [deploy/](deploy/) for three standalone Docker setups: mounted ISO (`v1-mounted`), auto-download from a URL with optional Caddy HTTPS (`v2-url-autodownload`), and a self-contained baked image (`v3-baked-image`).

## Configuration

| Variable | Default | Notes |
|---|---|---|
| `UNTV_ISO` | `./iso/*.iso` or `../*.iso` | Path to the Google TV 13 x86_64 ISO |
| `UNTV_STORAGES` | `./Storages` or `../Storages` | Optional folder with `DATA-*GB-EXT4.zip` images |
| `UNTV_HOST` | `127.0.0.1` | Bind address for HTTP and ADB (`0.0.0.0` in Docker) |
| `UNTV_PORT` | `8789` | Web UI and WebSocket port |
| `UNTV_ADB_PORT` | `5555` | Host port forwarded to guest ADB |
| `UNTV_RENDER_NODE` | Auto-detected (`/dev/dri/renderD*`) | DRM render node for VirGL and VA-API |
| `UNTV_SKIP_SETUP` | `1` | Set to `0` to keep the first-boot Google TV setup wizard |
| `UNTV_OPEN` | `0` | Set to `1` to open the browser automatically on startup |
