# UnTV Deployment Versions

Three standalone Docker deployment versions — none of them alter your working native setup in the root directory (`npm start` continues to work unchanged).

| Version | Folder | Best For | Image Size |
|---|---|---|---|
| **v1 — Mounted ISO** | [v1-mounted/](v1-mounted/) | Local Linux machines / dev; fast rebuilds & easy ISO swapping | ~850 MB |
| **v2 — URL Auto-Download (+ HTTPS)** | [v2-url-autodownload/](v2-url-autodownload/) | Sharing / cloud servers; auto-fetches `UNTV_ISO_URL` once on first boot + optional Caddy HTTPS for any LAN/mobile/Mac/Windows browser | ~860 MB |
| **v3 — All-in-One Baked Image** | [v3-baked-image/](v3-baked-image/) | Completely offline / single-image portability (private registry or `docker save`); zero external ISO needed at runtime | ~3.0 GB |

---

## v1 — Mounted ISO
```sh
cd deploy/v1-mounted
cp .env.example .env      # edit UNTV_ISO_DIR to point to your .iso folder
docker compose up --build
```
Open **http://127.0.0.1:8789/**.

---

## v2 — URL Auto-Download (+ Optional HTTPS for Any Device)
```sh
cd deploy/v2-url-autodownload
cp .env.example .env      # set UNTV_ISO_URL=https://... (and optional UNTV_ISO_SHA256)
docker compose up --build
```
For **phones, Macs, Windows laptops, and iPads** over LAN or a domain (WebCodecs requires HTTPS outside `localhost`):
```sh
# Set UNTV_DOMAIN=tv.yourdomain.com (or your LAN IP) in .env
docker compose --profile https up --build
```

---

## v3 — All-in-One Baked Image
Build once from your local ISO (or from a URL):
```sh
cd deploy/v3-baked-image
./build.sh "/home/xi/Projects/GoogleTV 13 BRTDTV.iso"
# Or from a URL:
# UNTV_ISO_URL=https://example.com/GoogleTV-13.iso ./build.sh
```
Run anywhere on Linux x86_64 with zero external ISO files:
```sh
docker compose up
```
To export the baked image to another machine offline:
```sh
docker save untv-baked:latest | gzip > untv-baked.tar.gz
# On the target Linux machine:
docker load < untv-baked.tar.gz
```
