// SPDX-License-Identifier: MIT
// UnTV browser controller: bridges hardware WebCodecs H.264 display + audio,
// live VM events, keyboard/mouse/remote controls, drag-and-drop all-arch APK
// installer, and sideloaded app launcher.
import { GoogleTvPlayer } from "./player.js";

const $ = (id) => document.getElementById(id);
const screenBox = $("screen-box");
const canvas = $("screen");
const bootCover = $("boot");
const bootStage = $("boot-stage");
const bootBar = $("boot-bar");
const bootTime = $("boot-time");
const errorCover = $("error");
const errorTitle = $("error-title");
const errorText = $("error-text");
const led = $("led");
const chinMeta = $("chin-meta");
const btnQuality = $("btn-quality");
const btnAudio = $("btn-audio");
const btnFullscreen = $("btn-fullscreen");
const btnApkPick = $("apk-pick");
const inputApkFile = $("apk-file");
const dropOverlay = $("drop");
const apkStatus = $("apk-status");
const logEl = $("log");
const appsDrawer = $("apps-drawer");
const appsList = $("apps-list");
const storageSelect = $("storage-preset");

let vmStatus = null;
let rfbConnected = false;
let rfbRetryTimer = 0;
let bootTickTimer = 0;
let bootClockStart = Date.now();
let toastTimer = 0;
let audioUnlockedOnce = false;

function appendLog(line) {
	logEl.append(line + "\n");
	if (logEl.textContent.length > 60_000) {
		logEl.textContent = logEl.textContent.slice(-40_000);
	}
	logEl.scrollTop = logEl.scrollHeight;
}

function showToast(msg, sticky = false) {
	apkStatus.textContent = msg;
	apkStatus.classList.add("on");
	clearTimeout(toastTimer);
	if (!sticky) toastTimer = setTimeout(() => apkStatus.classList.remove("on"), 6500);
	appendLog(`[ui] ${msg}`);
}

function wsUrl(path) {
	const proto = location.protocol === "https:" ? "wss:" : "ws:";
	return `${proto}//${location.host}${path}`;
}

async function api(path, body = undefined) {
	const opts = body !== undefined
		? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
		: { method: "GET" };
	const res = await fetch(path, opts);
	const data = await res.json().catch(() => ({}));
	if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
	return data;
}

// --- Hardware WebCodecs H.264 Display + Audio + Input Client ---
let lastStats = null;
const player = new GoogleTvPlayer(canvas, {
	onConnect(w, h) {
		rfbConnected = true;
		clearTimeout(rfbRetryTimer);
		appendLog(`[stream] Media connected (${w}x${h})`);
		updateBootOverlay();
	},
	onDisconnect() {
		rfbConnected = false;
		scheduleRfbReconnect();
	},
	onResize(w, h) {
		updateChinMeta(w, h, lastStats);
	},
	onStats(stats) {
		lastStats = stats;
		if (stats.frames === 1) updateBootOverlay();
		if (vmStatus?.state === "ready") {
			updateChinMeta(stats.width, stats.height, stats);
		}
	},
	onAudioState(enabled, supported) {
		btnAudio.classList.toggle("active", enabled);
		btnAudio.textContent = enabled ? "Audio: On" : (supported ? "Audio: Muted" : "Audio: Off");
	},
	onLog(msg) {
		appendLog(`[stream] ${msg}`);
	},
});

function scheduleRfbReconnect() {
	clearTimeout(rfbRetryTimer);
	if (!vmStatus || vmStatus.state === "stopped" || vmStatus.state === "error") return;
	rfbRetryTimer = setTimeout(() => {
		if (!rfbConnected && vmStatus && vmStatus.state !== "stopped" && vmStatus.state !== "error") {
			player.connect(wsUrl("/ws/media"));
		}
	}, 900);
}

function updateChinMeta(w = player.width, h = player.height, stats = lastStats) {
	if (!vmStatus) return;
	const parts = [
		vmStatus.host?.kvm ? "KVM" : "TCG",
		vmStatus.config?.gpu === "virgl" ? "VirGL + VA-API" : "Software",
		`${w}×${h}`,
	];
	if (stats && stats.fps > 0) {
		parts.push(`${stats.fps} FPS`);
		if (stats.mbps > 0) parts.push(`${stats.mbps} Mbps`);
	}
	if (vmStatus.guest?.ip) parts.push(vmStatus.guest.ip.split("/")[0]);
	chinMeta.textContent = parts.join(" · ");
}

function updateBootOverlay() {
	if (!vmStatus) return;
	const st = vmStatus.state;
	led.className = "led " + (st === "ready" ? "ready" : st === "error" ? "error" : st === "stopped" ? "" : "booting");

	if (st === "error" || st === "stopped") {
		bootCover.hidden = true;
		errorCover.hidden = false;
		errorTitle.textContent = st === "error" ? "Google TV stopped unexpectedly" : "Google TV is powered off";
		errorText.textContent = vmStatus.stage || "Click below to boot Google TV 13.";
		btnApkPick.disabled = true;
		return;
	}

	errorCover.hidden = true;
	if (st === "ready" && rfbConnected) {
		btnApkPick.disabled = false;
		bootBar.style.width = "100%";
		bootStage.textContent = vmStatus.bootSeconds ? `Ready in ${vmStatus.bootSeconds}s` : "Google TV is ready";
		if (!bootCover.hidden && !bootCover.classList.contains("fading")) {
			bootCover.classList.add("fading");
			setTimeout(() => {
				if (vmStatus?.state === "ready") bootCover.hidden = true;
			}, 550);
			screenBox.focus({ preventScroll: true });
		}
	} else {
		btnApkPick.disabled = true;
		bootCover.hidden = false;
		bootCover.classList.remove("fading");
		bootStage.textContent = vmStatus.stage || "Booting Google TV 13…";
		bootBar.style.width = `${Math.max(4, Math.min(98, vmStatus.progress || 8))}%`;
		if (!rfbConnected && (st === "booting" || st === "ready")) {
			scheduleRfbReconnect();
		}
	}
}

function applyStatus(status) {
	const prevState = vmStatus?.state;
	vmStatus = status;
	if (status.startedAt) bootClockStart = status.startedAt;

	// Sync config split chips
	setChipGroup("chip-cpu", "cpus", String(status.config.cpus));
	setChipGroup("chip-mem", "mem", String(status.config.mem));
	setChipGroup("chip-res", "res", `${status.config.width}x${status.config.height}`);
	setChipGroup("chip-net", "net", status.config.net ? "1" : "0");

	// Telemetry chips
	const gpuName = status.guest?.gles
		? (status.guest.gles.includes("Intel") ? "VirGL (Intel)" : status.guest.gles.includes("virgl") ? "VirGL" : "Software")
		: (status.config.gpu === "virgl" ? "VirGL" : "Software");
	$("chip-gpu").innerHTML = `GPU <b>${gpuName}</b>`;
	$("chip-gpu").classList.toggle("on", status.config.gpu === "virgl");

	const storeText = status.guest?.dataUsage
		? status.guest.dataUsage
		: status.dataDisk ? `${status.dataDisk.virtualGB} GB ext4 (${status.dataDisk.allocatedMB} MB used)` : "ext4";
	$("chip-store").innerHTML = `Storage <b>${storeText}</b>`;

	if (status.guest?.abis) {
		const hasArm = status.guest.abis.includes("arm64") || status.guest.abis.includes("armeabi");
		$("chip-abi").innerHTML = hasArm
			? "ABIs <b>x86_64 · ARM64 · ARM32</b>"
			: `ABIs <b>${status.guest.abis}</b>`;
	}
	$("chip-adb").innerHTML = `ADB <b>127.0.0.1:${status.guest?.adbPort || 5555}</b>`;
	$("chip-adb").classList.toggle("on", status.state === "ready" && status.config.net);

	// Populate storage presets dropdown once
	if (status.storagePresets?.length && storageSelect.options.length === 0) {
		for (const p of status.storagePresets) {
			const opt = document.createElement("option");
			opt.value = p.file;
			opt.textContent = `${p.label} ext4 (${p.file})`;
			if (p.gb === 16) opt.selected = true;
			storageSelect.append(opt);
		}
	}

	updateChinMeta();
	updateBootOverlay();

	if ((prevState === "stopped" || prevState === "stopping" || prevState === "starting") && status.state === "booting") {
		player.connect(wsUrl("/ws/media"));
	}
	if (status.state === "ready" && prevState !== "ready") {
		if (appsDrawer.open) refreshApps();
	}
}

function setChipGroup(id, attr, activeValue) {
	const el = $(id);
	if (!el) return;
	for (const btn of el.querySelectorAll(`button[data-${attr}]`)) {
		btn.setAttribute("aria-pressed", String(btn.dataset[attr] === activeValue));
	}
}

// Wire hardware config chips
function wireConfigChip(id, attr, buildPatch) {
	const el = $(id);
	if (!el) return;
	for (const btn of el.querySelectorAll(`button[data-${attr}]`)) {
		btn.addEventListener("click", async () => {
			if (btn.getAttribute("aria-pressed") === "true") return;
			const patch = buildPatch(btn.dataset[attr]);
			showToast("Applying hardware change & rebooting Google TV…");
			try {
				await api("/api/config", patch);
			} catch (e) {
				showToast(`Config failed: ${e.message}`);
			}
		});
	}
}
wireConfigChip("chip-cpu", "cpus", (v) => ({ cpus: Number(v) }));
wireConfigChip("chip-mem", "mem", (v) => ({ mem: Number(v) }));
wireConfigChip("chip-res", "res", (v) => {
	const [w, h] = v.split("x").map(Number);
	return { width: w, height: h };
});
wireConfigChip("chip-net", "net", (v) => ({ net: v === "1" }));

// --- Live Event WebSocket ---
function connectEvents() {
	const ws = new WebSocket(wsUrl("/ws/events"));
	ws.onmessage = (ev) => {
		const msg = JSON.parse(ev.data);
		if (msg.type === "init") {
			logEl.textContent = "";
			for (const line of msg.logs || []) appendLog(line);
			applyStatus(msg.status);
			if (msg.status.state === "booting" || msg.status.state === "ready") {
				player.connect(wsUrl("/ws/media"));
			}
		} else if (msg.type === "status") {
			applyStatus(msg.status);
		} else if (msg.type === "log") {
			appendLog(msg.line);
		}
	};
	ws.onclose = () => setTimeout(connectEvents, 1500);
}
connectEvents();

// Elapsed boot timer
bootTickTimer = setInterval(() => {
	if (!bootCover.hidden && bootClockStart) {
		const s = Math.max(0, Math.floor((Date.now() - bootClockStart) / 1000));
		bootTime.textContent = `${s}s`;
	}
}, 250);

// --- Target FPS (60 / 30), Audio & Fullscreen ---
const FPS_MODES = [
	[60, "H.264 · 60 FPS"],
	[30, "H.264 · 30 FPS"],
];
let fpsIdx = 0;
btnQuality.addEventListener("click", () => {
	fpsIdx = (fpsIdx + 1) % FPS_MODES.length;
	const [fps, label] = FPS_MODES[fpsIdx];
	btnQuality.textContent = label;
	player.setTargetFps(fps);
	showToast(`Hardware H.264 stream target: ${fps} FPS`);
});

btnAudio.addEventListener("click", () => {
	audioUnlockedOnce = true;
	player.setAudioEnabled(!player.audioEnabled);
});

btnFullscreen.addEventListener("click", () => {
	if (document.fullscreenElement) document.exitFullscreen();
	else screenBox.requestFullscreen?.();
});

// Pause GPU capture & browser decode automatically when tab is hidden/minimized
document.addEventListener("visibilitychange", () => {
	player.setViewerActive(!document.hidden);
});

// --- Mouse, Touch & Keyboard input on TV screen ---
let mouseButtons = 0;
function normPos(e) {
	const r = canvas.getBoundingClientRect();
	return [
		Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)),
		Math.max(0, Math.min(1, (e.clientY - r.top) / r.height)),
	];
}

canvas.addEventListener("pointerdown", (e) => {
	screenBox.focus({ preventScroll: true });
	// Auto-enable audio on first click inside TV if user hasn't explicitly toggled yet
	if (!audioUnlockedOnce && player.supportsAudio && !player.audioEnabled) {
		audioUnlockedOnce = true;
		player.setAudioEnabled(true);
	}
	canvas.setPointerCapture(e.pointerId);
	const [x, y] = normPos(e);
	player.sendPointerMove(x, y);
	const qbtn = e.button === 1 ? 1 : e.button === 2 ? 2 : 0;
	mouseButtons |= (1 << qbtn);
	player.sendPointerButton(qbtn, true);
	e.preventDefault();
});

let lastMoveSent = 0;
canvas.addEventListener("pointermove", (e) => {
	const now = performance.now();
	const minGap = mouseButtons ? 10 : 20;
	if (now - lastMoveSent < minGap) return;
	lastMoveSent = now;
	const [x, y] = normPos(e);
	player.sendPointerMove(x, y);
});

const onPointerUp = (e) => {
	const qbtn = e.button === 1 ? 1 : e.button === 2 ? 2 : 0;
	mouseButtons &= ~(1 << qbtn);
	const [x, y] = normPos(e);
	player.sendPointerMove(x, y);
	player.sendPointerButton(qbtn, false);
};
canvas.addEventListener("pointerup", onPointerUp);
canvas.addEventListener("pointercancel", onPointerUp);
canvas.addEventListener("contextmenu", (e) => e.preventDefault());

canvas.addEventListener("wheel", (e) => {
	const [x, y] = normPos(e);
	player.sendPointerMove(x, y);
	const btn = e.deltaY < 0 ? 3 : 4;
	player.sendPointerButton(btn, true);
	player.sendPointerButton(btn, false);
	e.preventDefault();
}, { passive: false });

// Keyboard events (only when focused on screenBox or document body, not inside inputs/selects)
function isTypingInUi(target) {
	return target && (target.tagName === "INPUT" || target.tagName === "SELECT" || target.tagName === "TEXTAREA");
}

for (const [type, down] of [["keydown", true], ["keyup", false]]) {
	addEventListener(type, (e) => {
		if (isTypingInUi(e.target)) return;
		// Alt+H -> Android TV Home button
		if (down && e.altKey && e.code === "KeyH") {
			e.preventDefault();
			api("/api/keyevent", { key: "KEYCODE_HOME" }).catch(() => {});
			return;
		}
		// Keep browser DevTools / reload shortcuts usable
		if ((e.ctrlKey || e.metaKey) && (e.code === "KeyR" || e.code === "KeyI" || e.code === "KeyL")) return;
		if (e.code === "F12" || e.code === "F5") return;
		if (!rfbConnected) return;
		player.sendKey(e.code, e.key, down);
		e.preventDefault();
	});
}

// --- On-screen Google TV Remote ---
for (const btn of document.querySelectorAll("[data-key]")) {
	btn.addEventListener("click", () => {
		const key = btn.dataset.key;
		api("/api/keyevent", { key }).catch((e) => showToast(`Remote error: ${e.message}`));
		screenBox.focus({ preventScroll: true });
	});
}

// --- Power / Sync / Reset ---
$("btn-retry").addEventListener("click", () => api("/api/power", { action: "start" }).catch((e) => showToast(e.message)));
$("btn-restart").addEventListener("click", () => {
	showToast("Flushing /data and restarting Google TV…");
	api("/api/power", { action: "restart" }).catch((e) => showToast(e.message));
});
$("btn-sync").addEventListener("click", async () => {
	try {
		await api("/api/power", { action: "sync" });
		showToast("Persistent /data synced to disk");
	} catch (e) {
		showToast(`Sync failed: ${e.message}`);
	}
});
$("btn-reset-storage").addEventListener("click", async () => {
	const preset = storageSelect.value || "DATA-16GB-EXT4.zip";
	if (!confirm(`Wipe current /data and initialize fresh storage from ${preset}?`)) return;
	showToast(`Resetting /data from ${preset}…`, true);
	try {
		await api("/api/reset-storage", { preset });
		showToast(`Initialized fresh ${preset}; booting Google TV…`);
	} catch (e) {
		showToast(`Reset failed: ${e.message}`);
	}
});

// --- Installed / Sideloaded Apps Launcher ---
async function refreshApps() {
	appsList.innerHTML = `<span style="color:var(--faint); font-size:12px;">Loading apps…</span>`;
	try {
		const { apps } = await api("/api/apps");
		if (!apps.length) {
			appsList.innerHTML = `<span style="color:var(--faint); font-size:12px;">No sideloaded apps installed yet. Drop an APK on the screen to install one!</span>`;
			return;
		}
		appsList.innerHTML = "";
		for (const pkg of apps) {
			const row = document.createElement("div");
			row.className = "app-row";
			const label = document.createElement("span");
			label.textContent = pkg;
			label.title = pkg;
			const launch = document.createElement("button");
			launch.type = "button";
			launch.className = "mini-btn";
			launch.textContent = "Launch";
			launch.addEventListener("click", async () => {
				try {
					await api("/api/launch", { pkg });
					showToast(`Launched ${pkg}`);
					screenBox.focus({ preventScroll: true });
				} catch (e) {
					showToast(`Launch failed: ${e.message}`);
				}
			});
			row.append(label, launch);
			appsList.append(row);
		}
	} catch (e) {
		appsList.innerHTML = `<span style="color:var(--danger); font-size:12px;">${e.message}</span>`;
	}
}
appsDrawer.addEventListener("toggle", () => { if (appsDrawer.open) refreshApps(); });
$("btn-refresh-apps").addEventListener("click", refreshApps);

// --- Drag & Drop + File Picker Multi-Arch APK Installer ---
let installQueue = Promise.resolve();
function enqueueFiles(files) {
	for (const f of files) {
		installQueue = installQueue.then(() => installFile(f));
	}
}

async function installFile(file) {
	if (!/\.(apk|apkm|xapk|apks)$/i.test(file.name)) {
		showToast(`${file.name}: unsupported format (use .apk, .apkm, .xapk, .apks)`);
		return;
	}
	const mb = (file.size / 1048576).toFixed(1);
	showToast(`Uploading & installing ${file.name} (${mb} MB)…`, true);
	try {
		const res = await fetch("/api/install-apk", {
			method: "POST",
			headers: {
				"Content-Type": "application/octet-stream",
				"X-Filename": encodeURIComponent(file.name),
			},
			body: file,
		});
		const data = await res.json().catch(() => ({}));
		if (res.ok && data.ok) {
			showToast(`Installed ${file.name}!`);
			if (appsDrawer.open) refreshApps();
		} else {
			showToast(`${file.name}: ${data.output || data.error || `HTTP ${res.status}`}`);
		}
	} catch (e) {
		showToast(`${file.name}: ${e.message}`);
	}
}

btnApkPick.addEventListener("click", () => inputApkFile.click());
inputApkFile.addEventListener("change", () => {
	enqueueFiles(inputApkFile.files);
	inputApkFile.value = "";
});

const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
let dragDepth = 0;
addEventListener("dragenter", (e) => {
	if (!hasFiles(e)) return;
	e.preventDefault();
	dragDepth++;
	dropOverlay.classList.add("on");
});
addEventListener("dragover", (e) => {
	if (!hasFiles(e)) return;
	e.preventDefault();
	e.dataTransfer.dropEffect = "copy";
});
addEventListener("dragleave", (e) => {
	if (!hasFiles(e)) return;
	if (--dragDepth <= 0) { dragDepth = 0; dropOverlay.classList.remove("on"); }
});
addEventListener("drop", (e) => {
	if (!hasFiles(e)) return;
	e.preventDefault();
	dragDepth = 0;
	dropOverlay.classList.remove("on");
	enqueueFiles(e.dataTransfer.files);
});
