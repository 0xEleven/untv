// SPDX-License-Identifier: MIT
// UnTV Server: serves the Google TV browser UI, bridges QEMU VNC + Audio over
// WebSocket (/ws/vnc), streams VM status & logs (/ws/events), and handles
// drag-and-drop multi-arch APK installs + TV remote commands.
import { createServer } from "node:http";
import { createReadStream, createWriteStream, existsSync, statSync, unlinkSync } from "node:fs";
import { extname, join, normalize, resolve, sep } from "node:path";
import { createConnection } from "node:net";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { acceptWebSocket } from "./ws.mjs";
import { GoogleTvVm } from "./vm.mjs";

const repoDir = resolve(fileURLToPath(new URL("..", import.meta.url)));
const webDir = join(repoDir, "web");
const port = Number(process.argv[2] || process.env.UNTV_PORT || 8789);
const host = process.env.UNTV_HOST || "127.0.0.1";

const MIME = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".ico": "image/x-icon",
	".txt": "text/plain; charset=utf-8",
};

const vm = new GoogleTvVm({ repoDir });
const eventClients = new Set();
const mediaClients = new Set();

// Upstream media-bridge.py connection + latest GOP cache for instant zero-latency browser join
let mediaUpstream = null;
let mediaRetryTimer = null;
let lastVideoConfig = null;
let lastAudioConfig = null;
let lastGop = [];      // [IDR packet, P1, P2, ...]
let lastGopBytes = 0;

function sendToUpstream(payload) {
	if (!mediaUpstream || mediaUpstream.destroyed) return;
	const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
	const hdr = Buffer.allocUnsafe(4);
	hdr.writeUInt32BE(buf.length, 0);
	mediaUpstream.write(hdr);
	mediaUpstream.write(buf);
}

function syncActiveViewers() {
	let active = 0;
	for (const ws of mediaClients) {
		if (!ws.closed && !ws._paused) active++;
	}
	sendToUpstream(Buffer.from([0x14, Math.min(255, active)]));
}

function handleBridgePacket(pkt) {
	if (pkt.length < 2) return;
	const type = pkt[0];
	if (type === 0x01) {
		// VIDEO_CONFIG (resolution / codec change -> reset GOP cache)
		lastVideoConfig = pkt;
		lastGop = [];
		lastGopBytes = 0;
	} else if (type === 0x02 && pkt.length > 6) {
		const isKey = (pkt[1] & 1) !== 0;
		if (isKey) {
			lastGop = [pkt];
			lastGopBytes = pkt.length;
		} else if (lastGop.length > 0 && lastGop.length < 45 && lastGopBytes < 6 * 1024 * 1024) {
			lastGop.push(pkt);
			lastGopBytes += pkt.length;
		}
	} else if (type === 0x03) {
		lastAudioConfig = pkt;
	}

	const isDeltaVideo = type === 0x02 && (pkt[1] & 1) === 0;
	for (const ws of mediaClients) {
		if (ws.closed || ws._paused) continue;
		// Never let a stalled tab build unbounded latency or memory
		if (isDeltaVideo && ws.socket.writableLength > 2 * 1024 * 1024) continue;
		ws.send(pkt, true);
	}
}

function connectMediaUpstream() {
	clearTimeout(mediaRetryTimer);
	if (mediaUpstream) {
		try { mediaUpstream.destroy(); } catch {}
		mediaUpstream = null;
	}
	if (!existsSync(vm.mediaSock)) {
		if (vm.state === "booting" || vm.state === "ready" || vm.state === "starting") {
			mediaRetryTimer = setTimeout(connectMediaUpstream, 400);
		}
		return;
	}
	const sock = createConnection(vm.mediaSock);
	mediaUpstream = sock;
	let rxBuf = Buffer.alloc(0);

	sock.on("connect", () => syncActiveViewers());
	sock.on("data", (chunk) => {
		rxBuf = rxBuf.length ? Buffer.concat([rxBuf, chunk]) : chunk;
		while (rxBuf.length >= 4) {
			const len = rxBuf.readUInt32BE(0);
			if (len === 0 || len > 32 * 1024 * 1024) {
				sock.destroy();
				return;
			}
			if (rxBuf.length < 4 + len) break;
			const pkt = Buffer.from(rxBuf.subarray(4, 4 + len));
			rxBuf = (4 + len >= rxBuf.length) ? Buffer.alloc(0) : rxBuf.subarray(4 + len);
			handleBridgePacket(pkt);
		}
	});
	sock.on("error", () => {});
	sock.on("close", () => {
		if (mediaUpstream === sock) mediaUpstream = null;
		if (vm.state === "booting" || vm.state === "ready") {
			mediaRetryTimer = setTimeout(connectMediaUpstream, 500);
		}
	});
}

vm.on("media-ready", () => {
	lastVideoConfig = null;
	lastAudioConfig = null;
	lastGop = [];
	lastGopBytes = 0;
	connectMediaUpstream();
});

function broadcast(payload) {
	const msg = JSON.stringify(payload);
	for (const ws of eventClients) {
		if (!ws.closed) ws.send(msg, false);
	}
}

vm.on("status", (status) => broadcast({ type: "status", status }));
vm.on("log", (line) => {
	console.log(line);
	broadcast({ type: "log", line });
});

function inside(root, urlPath) {
	let rel = decodeURIComponent(urlPath.split("?")[0]);
	if (rel.endsWith("/")) rel += "index.html";
	rel = rel.replace(/^\/+/, "");
	const file = normalize(join(root, rel));
	if (file !== root && !file.startsWith(root + sep)) return null;
	return file;
}

function sendJson(res, status, obj) {
	const body = JSON.stringify(obj);
	res.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Content-Length": Buffer.byteLength(body),
		"Cache-Control": "no-store",
	});
	res.end(body);
}

async function readJsonBody(req, maxBytes = 64 * 1024) {
	const chunks = [];
	let size = 0;
	for await (const chunk of req) {
		size += chunk.length;
		if (size > maxBytes) throw new Error("Request body too large");
		chunks.push(chunk);
	}
	if (size === 0) return {};
	return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function handleApi(req, res, url) {
	const path = url.pathname;
	try {
		if (req.method === "GET" && path === "/api/status") {
			return sendJson(res, 200, vm.getStatus());
		}
		if (req.method === "GET" && path === "/api/apps") {
			const apps = await vm.listUserApps();
			return sendJson(res, 200, { apps });
		}
		if (req.method === "POST" && path === "/api/config") {
			const body = await readJsonBody(req);
			// Restart VM with updated hardware config asynchronously so response returns promptly
			vm.restart(body).catch((e) => vm.log(`restart error: ${e.message}`));
			return sendJson(res, 200, { ok: true, status: vm.getStatus() });
		}
		if (req.method === "POST" && path === "/api/power") {
			const body = await readJsonBody(req);
			if (body.action === "restart") {
				vm.restart().catch((e) => vm.log(`restart error: ${e.message}`));
			} else if (body.action === "stop") {
				vm.stop().catch((e) => vm.log(`stop error: ${e.message}`));
			} else if (body.action === "start") {
				vm.start().catch((e) => vm.log(`start error: ${e.message}`));
			} else if (body.action === "sync") {
				await vm.syncDisk();
			} else {
				return sendJson(res, 400, { ok: false, error: "Unknown power action" });
			}
			return sendJson(res, 200, { ok: true, status: vm.getStatus() });
		}
		if (req.method === "POST" && path === "/api/reset-storage") {
			const body = await readJsonBody(req);
			const preset = String(body.preset || "DATA-16GB-EXT4.zip");
			if (!/^DATA-\d+GB-EXT4\.zip$/i.test(preset)) {
				return sendJson(res, 400, { ok: false, error: "Invalid storage preset" });
			}
			vm.resetStorage(preset).catch((e) => vm.log(`reset storage error: ${e.message}`));
			return sendJson(res, 200, { ok: true });
		}
		if (req.method === "POST" && path === "/api/keyevent") {
			const body = await readJsonBody(req);
			await vm.sendKeyEvent(body.key);
			return sendJson(res, 200, { ok: true });
		}
		if (req.method === "POST" && path === "/api/launch") {
			const body = await readJsonBody(req);
			await vm.launchApp(body.pkg);
			return sendJson(res, 200, { ok: true });
		}
		if (req.method === "POST" && path === "/api/install-apk") {
			const rawName = decodeURIComponent(req.headers["x-filename"] || "app.apk");
			const extMatch = /\.(apk|apkm|xapk|apks)$/i.exec(rawName);
			if (!extMatch) {
				return sendJson(res, 400, { ok: false, error: "Unsupported file type. Use .apk, .apkm, .xapk or .apks" });
			}
			if (vm.state !== "ready") {
				return sendJson(res, 409, { ok: false, error: "Google TV is still booting" });
			}
			const ext = extMatch[1].toLowerCase();
			const shareName = `pkg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.${ext}`;
			const dst = join(vm.shareDir, shareName);

			await new Promise((resolveStream, rejectStream) => {
				const out = createWriteStream(dst);
				req.pipe(out);
				out.on("finish", resolveStream);
				out.on("error", rejectStream);
				req.on("error", rejectStream);
			});

			try {
				const result = await vm.installPackage(shareName);
				return sendJson(res, result.ok ? 200 : 422, result);
			} finally {
				if (existsSync(dst)) {
					try { unlinkSync(dst); } catch {}
				}
			}
		}
		return sendJson(res, 404, { ok: false, error: "Not found" });
	} catch (err) {
		return sendJson(res, 500, { ok: false, error: err?.message || String(err) });
	}
}

const server = createServer((req, res) => {
	const url = new URL(req.url || "/", `http://${host}:${port}`);
	if (url.pathname.startsWith("/api/")) {
		handleApi(req, res, url);
		return;
	}
	if (req.method !== "GET" && req.method !== "HEAD") {
		res.writeHead(405);
		res.end();
		return;
	}
	const file = inside(webDir, url.pathname === "/" ? "/index.html" : url.pathname);
	if (!file || !existsSync(file)) {
		res.writeHead(404);
		res.end("not found");
		return;
	}
	const st = statSync(file);
	if (st.isDirectory()) {
		res.writeHead(404);
		res.end("not found");
		return;
	}
	const ext = extname(file);
	res.writeHead(200, {
		"Content-Type": MIME[ext] || "application/octet-stream",
		"Content-Length": st.size,
		"Cache-Control": "no-cache",
	});
	if (req.method === "HEAD") {
		res.end();
		return;
	}
	createReadStream(file).pipe(res);
});

server.on("upgrade", (req, socket, head) => {
	const url = new URL(req.url || "/", `http://${host}:${port}`);
	if (url.pathname === "/ws/events") {
		const ws = acceptWebSocket(req, socket, head);
		if (!ws) return;
		eventClients.add(ws);
		ws.send(JSON.stringify({ type: "init", status: vm.getStatus(), logs: vm.getLogs() }), false);
		ws.on("close", () => eventClients.delete(ws));
		return;
	}
	if (url.pathname === "/ws/media") {
		const ws = acceptWebSocket(req, socket, head);
		if (!ws) return;
		ws._paused = false;
		mediaClients.add(ws);
		syncActiveViewers();
		// Replay latest config + GOP immediately so browser paints first frame in <15ms
		if (lastVideoConfig) ws.send(lastVideoConfig, true);
		if (lastAudioConfig) ws.send(lastAudioConfig, true);
		for (const pkt of lastGop) {
			if (!ws.closed) ws.send(pkt, true);
		}
		ws.on("message", (data) => {
			const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
			if (buf.length >= 2 && buf[0] === 0x15) {
				// Browser visibility pause/resume (0=hidden/paused, 1=visible/active)
				const active = buf[1] !== 0;
				ws._paused = !active;
				syncActiveViewers();
				if (active && !ws.closed) {
					if (lastVideoConfig) ws.send(lastVideoConfig, true);
					for (const pkt of lastGop) {
						if (!ws.closed) ws.send(pkt, true);
					}
				}
				return;
			}
			sendToUpstream(buf);
		});
		ws.on("close", () => {
			mediaClients.delete(ws);
			syncActiveViewers();
		});
		return;
	}
	socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
	socket.destroy();
});

let shuttingDown = false;
async function shutdown() {
	if (shuttingDown) return;
	shuttingDown = true;
	console.log("\nShutting down UnTV cleanly (flushing persistent /data)…");
	for (const ws of eventClients) ws.close(1001, "Server shutting down");
	for (const ws of mediaClients) ws.close(1001, "Server shutting down");
	if (mediaUpstream) try { mediaUpstream.destroy(); } catch {}
	await vm.stop();
	server.close(() => process.exit(0));
	setTimeout(() => process.exit(0), 2000).unref();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

server.listen(port, host, async () => {
	const url = `http://${host}:${port}/`;
	console.log(`UnTV (Google TV 13 in your browser): ${url}`);
	console.log(`ADB over TCP forwarded to: 127.0.0.1:${vm.adbPort}`);
	try {
		await vm.start();
	} catch (e) {
		console.error("Failed to start Google TV VM:", e.message);
	}
	if (process.env.UNTV_OPEN === "1") {
		const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
		spawn(opener, [url], { stdio: "ignore", detached: true }).unref();
	}
});
