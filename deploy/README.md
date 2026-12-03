# UnTV Deployment Versions

Three standalone Docker setups. None of them modify the native setup in the root directory (`npm start` keeps working as-is).

| Version | Folder | Good for | Image size |
|---|---|---|---|
| v1: Mounted ISO | [v1-mounted/](v1-mounted/) | Local Linux machines, fast rebuilds, swapping ISOs | ~850 MB |
| v2: URL auto-download (+ HTTPS) | [v2-url-autodownload/](v2-url-autodownload/) | Remote servers; downloads `UNTV_ISO_URL` once on first boot, optional Caddy HTTPS for LAN/mobile/Mac/Windows | ~860 MB |
| v3: Baked image | [v3-baked-image/](v3-baked-image/) | Offline or single-image distribution via a private registry or `docker save` | ~3.0 GB |

## v1: Mounted ISO

```sh
cd deploy/v1-mounted
cp .env.example .env      # set UNTV_ISO_DIR to your .iso folder
docker compose up --build
```

Open `http://127.0.0.1:8789/`.

## v2: URL auto-download (+ optional HTTPS)

```sh
cd deploy/v2-url-autodownload
cp .env.example .env      # set UNTV_ISO_URL=https://... (and optional UNTV_ISO_SHA256)
docker compose up --build
```

For phones, Macs, Windows laptops, and iPads over LAN or a domain (WebCodecs requires HTTPS outside `localhost`):

```sh
# Set UNTV_DOMAIN=tv.yourdomain.com (or your LAN IP) in .env
docker compose --profile https up --build
```

## v3: Baked image

Build once from a local ISO or a URL:

```sh
cd deploy/v3-baked-image
./build.sh "/path/to/GoogleTV-13.iso"
# Or from a URL:
# UNTV_ISO_URL=https://example.com/GoogleTV-13.iso ./build.sh
```

Run on Linux x86_64 without needing an external ISO:

```sh
docker compose up
```

Export to another machine offline:

```sh
docker save untv-baked:latest | gzip > untv-baked.tar.gz
# On the target Linux machine:
docker load < untv-baked.tar.gz
```
