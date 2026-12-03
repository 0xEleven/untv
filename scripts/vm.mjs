// SPDX-License-Identifier: MIT
// Native QEMU/KVM + VirGL VM manager for Google TV 13 (Android TV 13 x86_64 + libndk_translation).
import { EventEmitter } from "node:events";
import { spawn, execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, copyFileSync, unlinkSync, statSync, readdirSync, chmodSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, join, resolve } from "node:path";
import { cpus as osCpus, totalmem } from "node:os";

export class GoogleTvVm extends EventEmitter {
	constructor(opts = {}) {
		super();
		this.repoDir = opts.repoDir;
		this.runtimeDir = join(this.repoDir, "runtime");
		this.shareDir = join(this.runtimeDir, "share");
		this.isoPath = opts.isoPath || process.env.UNTV_ISO || this._detectIso();
		this.storagesDir = opts.storagesDir || process.env.UNTV_STORAGES || this._detectStoragesDir();
		this.kernelPath = join(this.runtimeDir, "kernel");
		this.initrdPath = join(this.runtimeDir, "initrd.img");
		this.dataPath = join(this.runtimeDir, "data.img");
		this.serialSock = join(this.runtimeDir, "serial.sock");
		this.qmpSock = join(this.runtimeDir, "qmp.sock");
		this.dbusSock = join(this.runtimeDir, "dbus.sock");
		this.mediaSock = join(this.runtimeDir, "media.sock");
		this.dmabufLibPath = join(this.runtimeDir, "libdmabuf_nv12.so");

		this.adbPort = Number(opts.adbPort ?? process.env.UNTV_ADB_PORT ?? 5555);

		this.hostMaxCpus = Math.max(2, osCpus().length);
		this.hostTotalMiB = Math.floor(totalmem() / (1024 * 1024));
		this.hasKvm = this._isAccessible("/dev/kvm");
		this.renderNode = this._detectRenderNode();

		this.config = {
			cpus: Math.min(4, this.hostMaxCpus),
			mem: Math.min(3072, Math.max(2048, Math.floor(this.hostTotalMiB / 4))),
			width: 1920,
			height: 1080,
			net: true,
			gpu: this.renderNode ? "virgl" : "sw",
		};

		this.state = "stopped"; // stopped | starting | booting | ready | stopping | error
		this.stage = "Stopped";
		this.bootProgress = 0;
		this.startedAt = 0;
		this.bootSeconds = null;
		this.guestInfo = {
			abis: "",
			nativeBridge: "",
			gles: "",
			dataUsage: "",
			ip: "",
			adbPort: this.adbPort,
		};

		this.proc = null;
		this.dbusProc = null;
		this.bridgeProc = null;
		this._serial = null;
		this._serialBuf = "";
		this._shellReady = false;
		this._shellInitDone = false;
		this._cmdQueue = Promise.resolve();
		this._pendingCmd = null;
		this._probeTimer = null;
		this._stopping = false;
		this._logs = [];
	}

	_isAccessible(p) {
		try {
			accessSync(p, constants.R_OK | constants.W_OK);
			return true;
		} catch {
			return false;
		}
	}

	_detectIso() {
		const dirs = [join(this.repoDir, "iso"), this.repoDir, dirname(this.repoDir)];
		for (const d of dirs) {
			if (!existsSync(d)) continue;
			try {
				const isos = readdirSync(d).filter((f) => /\.iso$/i.test(f));
				const preferred = isos.find((f) => /google\s*tv|android\s*tv|gtv/i.test(f)) || isos[0];
				if (preferred) return join(d, preferred);
			} catch {}
		}
		return join(this.repoDir, "iso", "GoogleTV.iso");
	}

	_detectStoragesDir() {
		for (const d of [join(this.repoDir, "Storages"), join(dirname(this.repoDir), "Storages")]) {
			if (existsSync(d)) return d;
		}
		return join(this.repoDir, "Storages");
	}

	_detectRenderNode() {
		if (process.env.UNTV_RENDER_NODE && this._isAccessible(process.env.UNTV_RENDER_NODE)) {
			return process.env.UNTV_RENDER_NODE;
		}
		try {
			const nodes = readdirSync("/dev/dri")
				.filter((f) => /^renderD\d+$/.test(f))
				.sort()
				.map((f) => join("/dev/dri", f));
			for (const p of nodes) {
				if (this._isAccessible(p)) return p;
			}
		} catch {}
		return null;
	}

	log(msg) {
		const elapsed = this.startedAt ? ((Date.now() - this.startedAt) / 1000).toFixed(1) : "0.0";
		const line = `[vm ${elapsed}s] ${msg}`;
		this._logs.push(line);
		if (this._logs.length > 400) this._logs.shift();
		this.emit("log", line);
	}

	getLogs() {
		return this._logs.slice();
	}

	listStoragePresets() {
		if (!existsSync(this.storagesDir)) return [];
		return readdirSync(this.storagesDir)
			.filter((f) => /^DATA-\d+GB-EXT4\.zip$/i.test(f))
			.sort()
			.map((f) => {
				const m = /DATA-(\d+)GB/i.exec(f);
				return { file: f, label: `${Number(m[1])} GB`, gb: Number(m[1]) };
			});
	}

	getStatus() {
		let dataDisk = null;
		try {
			const st = statSync(this.dataPath);
			dataDisk = {
				virtualGB: Math.round(st.size / (1024 ** 3)),
				allocatedMB: Math.round((st.blocks * 512) / (1024 ** 2)),
			};
		} catch {}
		return {
			state: this.state,
			stage: this.stage,
			progress: this.bootProgress,
			startedAt: this.startedAt,
			bootSeconds: this.bootSeconds,
			config: { ...this.config },
			host: {
				kvm: this.hasKvm,
				renderNode: this.renderNode,
				maxCpus: this.hostMaxCpus,
				totalMiB: this.hostTotalMiB,
			},
			guest: { ...this.guestInfo },
			dataDisk,
			storagePresets: this.listStoragePresets(),
		};
	}

	_setState(state, stage, progress) {
		this.state = state;
		if (stage !== undefined) this.stage = stage;
		if (progress !== undefined) this.bootProgress = progress;
		this.emit("status", this.getStatus());
	}

	_checkHostDependencies() {
		const missing = [];
		const checkBin = (bin, pkg) => {
			try {
				execFileSync("which", [bin], { stdio: "pipe" });
			} catch {
				missing.push(`${bin} (${pkg})`);
			}
		};
		checkBin("qemu-system-x86_64", "qemu-system-x86");
		checkBin("dbus-daemon", "dbus");
		checkBin("ffmpeg", "ffmpeg");
		checkBin("python3", "python3");
		checkBin("7z", "p7zip-full");
		try {
			execFileSync("python3", ["-c", "import gi; gi.require_version('Gio', '2.0'); from gi.repository import Gio"], { stdio: "pipe" });
		} catch {
			missing.push("python3-gi (python3-gi gir1.2-glib-2.0)");
		}
		if (missing.length) {
			throw new Error(
				`Missing host dependencies: ${missing.join(", ")}. ` +
				`Install on Debian/Ubuntu: sudo apt install qemu-system-x86 qemu-system-modules-opengl dbus ffmpeg python3-gi gir1.2-glib-2.0 gcc p7zip-full unzip e2fsprogs`
			);
		}
	}

	ensureRuntimeFiles() {
		this._checkHostDependencies();
		mkdirSync(this.runtimeDir, { recursive: true });
		mkdirSync(this.shareDir, { recursive: true });

		if (!existsSync(this.isoPath)) {
			throw new Error(`Google TV ISO not found at: ${this.isoPath} (place your .iso in ./iso/ or set UNTV_ISO=/path/to/file.iso)`);
		}

		if (!existsSync(this.kernelPath) || !existsSync(this.initrdPath)) {
			this.log(`Extracting kernel & initrd.img from ${this.isoPath}`);
			execFileSync("7z", ["e", `-o${this.runtimeDir}`, "-y", this.isoPath, "kernel", "initrd.img"], {
				stdio: "pipe",
			});
		}

		if (!existsSync(this.dataPath)) {
			this.initializeDataDisk("DATA-16GB-EXT4.zip");
		}

		// Always sync the guest APK installer script into the 9p share
		const srcInstaller = join(this.repoDir, "scripts", "install-apk.sh");
		const dstInstaller = join(this.shareDir, "install-apk.sh");
		copyFileSync(srcInstaller, dstInstaller);
		chmodSync(dstInstaller, 0o755);

		// Ensure GPU DMA-BUF -> NV12 helper shared library is compiled
		const srcDmabuf = join(this.repoDir, "scripts", "dmabuf_nv12.c");
		if (existsSync(srcDmabuf)) {
			const needsBuild = !existsSync(this.dmabufLibPath)
				|| statSync(srcDmabuf).mtimeMs > statSync(this.dmabufLibPath).mtimeMs;
			if (needsBuild) {
				this.log("Compiling GPU DMA-BUF -> NV12 converter (libdmabuf_nv12.so)…");
				execFileSync("gcc", ["-O3", "-shared", "-fPIC", srcDmabuf, "-o", this.dmabufLibPath, "-ldl"], {
					stdio: "pipe",
				});
			}
		}
	}

	initializeDataDisk(zipName = "DATA-16GB-EXT4.zip") {
		const zipPath = join(this.storagesDir, zipName);
		let chosen = existsSync(zipPath) ? zipPath : null;
		if (!chosen) {
			const presets = this.listStoragePresets();
			if (presets.length) {
				zipName = presets[0].file;
				chosen = join(this.storagesDir, zipName);
			}
		}
		if (existsSync(this.dataPath)) unlinkSync(this.dataPath);
		if (chosen) {
			this.log(`Creating persistent /data image from ${zipName}…`);
			execFileSync("unzip", ["-o", chosen, "-d", this.runtimeDir], { stdio: "pipe" });
			try {
				execFileSync("fallocate", ["-d", this.dataPath], { stdio: "pipe" });
			} catch {}
			this.log(`Persistent /data disk ready (${zipName}, sparse ext4)`);
		} else {
			// Portable fallback when running on another machine without Storages/*.zip templates
			const gb = Number((/DATA-(\d+)GB/i.exec(zipName) || [])[1] || 16);
			this.log(`Creating fresh ${gb} GB sparse ext4 /data image…`);
			execFileSync("truncate", ["-s", `${gb}G`, this.dataPath], { stdio: "pipe" });
			execFileSync("mkfs.ext4", ["-q", "-F", "-L", "data", this.dataPath], { stdio: "pipe" });
			this.log(`Persistent /data disk ready (${gb} GB sparse ext4)`);
		}
	}

	async start(partialConfig = {}) {
		if (this.proc) {
			await this.stop();
		}
		this._stopping = false;
		this._shellReady = false;
		this._shellInitDone = false;
		this._serialBuf = "";
		this._pendingCmd = null;
		this._cmdQueue = Promise.resolve();
		this.bootSeconds = null;

		// Apply config updates safely
		if (partialConfig.cpus) this.config.cpus = Math.max(1, Math.min(this.hostMaxCpus, Number(partialConfig.cpus)));
		if (partialConfig.mem) this.config.mem = Math.max(1536, Math.min(8192, Number(partialConfig.mem)));
		if (partialConfig.width && partialConfig.height) {
			this.config.width = Number(partialConfig.width);
			this.config.height = Number(partialConfig.height);
		}
		if (partialConfig.net !== undefined) this.config.net = Boolean(partialConfig.net);
		if (partialConfig.gpu) this.config.gpu = partialConfig.gpu === "virgl" && this.renderNode ? "virgl" : "sw";

		this.startedAt = Date.now();
		this._setState("starting", "Preparing runtime files…", 5);
		this.ensureRuntimeFiles();

		for (const sock of [this.serialSock, this.qmpSock, this.dbusSock, this.mediaSock]) {
			if (existsSync(sock)) {
				try { unlinkSync(sock); } catch {}
			}
		}

		// Launch private session dbus-daemon for zero-copy QEMU Display + Audio + Input
		this.dbusProc = spawn("dbus-daemon", [
			"--session",
			`--address=unix:path=${this.dbusSock}`,
			"--nofork",
			"--nopidfile",
		], { stdio: ["ignore", "ignore", "pipe"] });
		await this._waitForFile(this.dbusSock, 5000);

		const { cpus, mem, width, height, net, gpu } = this.config;
		const useVirgl = gpu === "virgl" && Boolean(this.renderNode);
		const append = [
			"root=/dev/ram0",
			"console=ttyS0",
			"quiet",
			"androidboot.enable_console=1",
			"DATA=vda",
			"SRC=",
			`video=${width}x${height}`,
			// Disable planar YUV420 (YV12 / VIRGL_FORMAT_YV12=163) on OMX video decoders so Stagefright
			// outputs VirGL-native RGB565 (RG16) buffers instead of YV12 (fixes black/flickering video in all apps)
			"OMX_NO_YUV420=1",
			...(useVirgl
				? [
					// Mesa GBM Allocator 4.0 + DRM minigbm HWC2 for zero-error hardware VirGL video composition
					"GRALLOC=minigbm_gbm_mesa",
					"GRALLOC4_MINIGBM=1",
					"HWC=drm_minigbm",
				]
				: [
					// Pure software SwiftShader fallback when VirGL is disabled
					"HWACCEL=0",
				]),
		].join(" ");

		const args = [
			...(this.hasKvm ? ["-enable-kvm", "-cpu", "host,migratable=off"] : ["-cpu", "max"]),
			"-smp", String(cpus),
			"-m", String(mem),
			"-machine", "q35",
			"-kernel", this.kernelPath,
			"-initrd", this.initrdPath,
			"-append", append,
			// Fast hardware entropy + dynamic memory ballooning (returns freed guest RAM back to host OS)
			"-device", "virtio-rng-pci",
			"-device", "virtio-balloon-pci,free-page-reporting=on",
			// /dev/vda: persistent ext4 /data disk
			"-drive", `file=${this.dataPath},format=raw,if=virtio,cache=writeback,discard=unmap`,
			// /dev/vdb: read-only Google TV 13 ISO (virtio-blk avoids removable CD-ROM notification)
			"-drive", `file=${this.isoPath},readonly=on,format=raw,if=virtio`,
			// Host-to-guest zero-copy 9p folder for instant APK installs
			"-virtfs", `local,path=${this.shareDir},mount_tag=hostshare,security_model=none`,
			// Zero-copy D-Bus Display + VirGL DMA-BUF (1080p 60fps straight to hardware VA-API H.264;
			// omit blob=on to avoid Intel X/Y-tile modifier mismatch on SurfaceFlinger Client composition)
			...(useVirgl
				? [
					"-device", `virtio-vga-gl,xres=${width},yres=${height}`,
					"-display", `dbus,addr=unix:path=${this.dbusSock},gl=on,rendernode=${this.renderNode},audiodev=snd0`,
				]
				: [
					"-device", `virtio-vga,xres=${width},yres=${height}`,
					"-display", `dbus,addr=unix:path=${this.dbusSock},gl=off,audiodev=snd0`,
				]),
			// Audio over D-Bus (44.1kHz stereo S16LE PCM -> Web Audio API)
			"-audiodev", "dbus,id=snd0",
			"-device", "ich9-intel-hda",
			"-device", "hda-duplex,audiodev=snd0",
			// Input devices (keyboard + absolute pointer tablet via D-Bus)
			"-device", "virtio-keyboard-pci",
			"-device", "virtio-tablet-pci",
			// Networking + ADB port forward (binds UNTV_HOST so Docker port mapping also reaches ADB)
			...(net
				? ["-nic", `user,model=virtio-net-pci,hostfwd=tcp:${process.env.UNTV_HOST || "127.0.0.1"}:${this.adbPort}-:5555`]
				: ["-nic", "none"]),
			// Serial root console + QMP monitor
			"-serial", `unix:${this.serialSock},server=on,wait=off`,
			"-qmp", `unix:${this.qmpSock},server=on,wait=off`,
		];

		this.log(`Launching QEMU (${this.hasKvm ? "KVM" : "TCG"}, ${cpus} vCPUs, ${mem} MiB, ${width}x${height} 60Hz, GPU=${useVirgl ? "VirGL+VAAPI" : "SW+x264"}, net=${net ? "on" : "off"})`);
		this._setState("booting", "Starting Linux kernel…", 12);

		const proc = spawn("qemu-system-x86_64", args, {
			stdio: ["ignore", "pipe", "pipe"],
		});
		this.proc = proc;

		proc.stderr.on("data", (d) => {
			for (const line of d.toString("utf8").split("\n")) {
				const t = line.trim();
				if (t) this.log(`qemu: ${t}`);
			}
		});

		// Launch zero-copy D-Bus -> VA-API H.264 + Audio + Input media bridge
		const bridgeScript = join(this.repoDir, "scripts", "media-bridge.py");
		this.bridgeProc = spawn("python3", [
			bridgeScript,
			"--dbus-sock", this.dbusSock,
			"--media-sock", this.mediaSock,
			"--render-node", this.renderNode || "",
			"--lib", this.dmabufLibPath,
			"--mode", useVirgl ? "vaapi" : "sw",
		], { stdio: ["ignore", "ignore", "pipe"] });
		this.bridgeProc.stderr.on("data", (d) => {
			for (const line of d.toString("utf8").split("\n")) {
				const t = line.trim();
				if (t) this.log(t);
			}
		});

		proc.on("exit", (code, sig) => {
			this._clearTimers();
			this._killAuxProcs();
			if (this._serial) {
				try { this._serial.destroy(); } catch {}
				this._serial = null;
			}
			if (this._pendingCmd) {
				this._pendingCmd.reject(new Error("VM exited"));
				this._pendingCmd = null;
			}
			this.proc = null;
			if (!this._stopping) {
				this.log(`QEMU exited unexpectedly (code=${code}, sig=${sig})`);
				this._setState("error", `VM stopped unexpectedly (exit ${code ?? sig})`, 0);
			} else {
				this.log("QEMU stopped cleanly");
				this._setState("stopped", "Stopped", 0);
			}
		});

		await this._waitForSocket(this.serialSock, 8000);
		await this._waitForFile(this.mediaSock, 8000);
		this.emit("media-ready", this.mediaSock);
		this._connectSerial();
		this._startBootProbe();
	}

	async _waitForFile(path, timeoutMs) {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (existsSync(path)) return;
			await new Promise((r) => setTimeout(r, 80));
		}
		throw new Error(`Timed out waiting for ${path}`);
	}

	_killAuxProcs() {
		for (const p of [this.bridgeProc, this.dbusProc]) {
			if (p && p.exitCode === null) {
				try { p.kill("SIGTERM"); } catch {}
				setTimeout(() => {
					if (p.exitCode === null) try { p.kill("SIGKILL"); } catch {}
				}, 800).unref();
			}
		}
		this.bridgeProc = null;
		this.dbusProc = null;
	}

	async _waitForSocket(path, timeoutMs) {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (!this.proc) throw new Error("QEMU exited during startup");
			if (existsSync(path)) return;
			await new Promise((r) => setTimeout(r, 120));
		}
		throw new Error(`Timed out waiting for QEMU socket ${path}`);
	}

	_connectSerial() {
		const sock = createConnection(this.serialSock);
		this._serial = sock;
		sock.on("data", (chunk) => this._onSerialData(chunk.toString("utf8")));
		sock.on("error", (err) => {
			if (!this._stopping) this.log(`serial: ${err.message}`);
		});
		// Wake console periodically until Android's root console prompt appears
		const nudge = setInterval(() => {
			if (!this.proc || this._shellReady || this._stopping) {
				clearInterval(nudge);
				return;
			}
			try { sock.write("\n"); } catch {}
		}, 1200);
	}

	_onSerialData(text) {
		this._serialBuf += text;
		if (this._serialBuf.length > 256 * 1024) {
			this._serialBuf = this._serialBuf.slice(-128 * 1024);
		}

		if (!this._shellReady && /(?:console|x86_64|bliss|gtv).*[:/#]\s*$/m.test(this._serialBuf)) {
			this._shellReady = true;
			this.log("Android console shell ready");
			if (this.state === "booting") {
				this._setState("booting", "Starting Android system services…", 35);
			}
			this._initGuestShell();
		}

		if (this._pendingCmd) {
			const { startMarker, endPrefix, resolve, timer } = this._pendingCmd;
			const endIdx = this._serialBuf.indexOf(endPrefix);
			if (endIdx !== -1) {
				const nlAfter = this._serialBuf.indexOf("\n", endIdx);
				if (nlAfter !== -1) {
					const endLine = this._serialBuf.slice(endIdx, nlAfter).trim();
					const rcMatch = /:(\d+)__$/.exec(endLine);
					const exitCode = rcMatch ? Number(rcMatch[1]) : 0;
					const startIdx = this._serialBuf.indexOf(startMarker);
					let body = "";
					if (startIdx !== -1) {
						const afterStart = this._serialBuf.indexOf("\n", startIdx);
						if (afterStart !== -1 && afterStart < endIdx) {
							body = this._serialBuf.slice(afterStart + 1, endIdx);
						}
					}
					this._serialBuf = this._serialBuf.slice(nlAfter + 1);
					clearTimeout(timer);
					const done = this._pendingCmd;
					this._pendingCmd = null;
					done.resolve({ stdout: body.replace(/\r/g, ""), exitCode });
				}
			}
		}
	}

	async _initGuestShell() {
		if (this._shellInitDone) return;
		this._shellInitDone = true;
		try {
			// 1. Silence echo & kernel printk on ttyS0
			// 2. Remove any stale media_codecs override from previous builds so OMX.ffmpeg.* + OMX_NO_YUV420=1 stays active
			// 3. Disable HWC HW overlays immediately (prevents HWC DEVICE->CLIENT transition X/Y-tile corruption behind Toasts/Gboard)
			// 4. Mount zero-copy 9p hostshare
			await this.execGuest(
				"stty -echo 2>/dev/null; dmesg -n 1 2>/dev/null; " +
				"rm -f /data/local/tmp/media_codecs_clean.xml 2>/dev/null || true; " +
				"service call SurfaceFlinger 1008 i32 1 >/dev/null 2>&1 || true; " +
				"mkdir -p /data/local/tmp/hostshare; " +
				"mountpoint -q /data/local/tmp/hostshare || (" +
				"modprobe 9pnet_virtio 2>/dev/null; " +
				"mount -t 9p -o trans=virtio,version=9p2000.L hostshare /data/local/tmp/hostshare 2>/dev/null" +
				"); ls /data/local/tmp/hostshare/install-apk.sh",
				10_000,
			);
			this.log("9p hostshare mounted (OMX RGB565 video pipeline active)");
		} catch (e) {
			this.log(`guest init note: ${e.message}`);
		}
	}

	execGuest(cmd, timeoutMs = 15_000) {
		const run = () => new Promise((resolve, reject) => {
			if (!this._serial || this._serial.destroyed || !this.proc) {
				return reject(new Error("Guest console not connected"));
			}
			const id = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
			const startMarker = `__UNTV_B_${id}__`;
			const endPrefix = `__UNTV_E_${id}:`;
			const timer = setTimeout(() => {
				if (this._pendingCmd && this._pendingCmd.startMarker === startMarker) {
					this._pendingCmd = null;
					reject(new Error(`Guest command timed out after ${timeoutMs}ms`));
				}
			}, timeoutMs);
			this._pendingCmd = { startMarker, endPrefix, resolve, reject, timer };
			this._serialBuf = "";
			// Split marker with empty quotes so tty echo never matches the output marker
			const line = `echo __UNTV""_B_${id}__; ${cmd}; echo __UNTV""_E_${id}:$?__\n`;
			this._serial.write(line);
		});
		const p = this._cmdQueue.then(run, run);
		this._cmdQueue = p.catch(() => {});
		return p;
	}

	_clearTimers() {
		if (this._probeTimer) {
			clearTimeout(this._probeTimer);
			this._probeTimer = null;
		}
	}

	_startBootProbe() {
		this._clearTimers();
		let sfOverlaysDisabled = false;
		const tick = async () => {
			if (!this.proc || this._stopping) return;
			if (!this._shellReady) {
				this._probeTimer = setTimeout(tick, 800);
				return;
			}
			try {
				const r = await this.execGuest(
					"echo BOOT=$(getprop sys.boot_completed); " +
					"echo SF=$(getprop init.svc.surfaceflinger); " +
					"echo ZYG=$(getprop init.svc.zygote); " +
					"echo ADB=$(getprop init.svc.adbd)",
					6000,
				);
				const kv = {};
				for (const line of r.stdout.split("\n")) {
					const m = /^([A-Z]+)=(.*)$/.exec(line.trim());
					if (m) kv[m[1]] = m[2].trim();
				}
				if (kv.SF === "running" && !sfOverlaysDisabled) {
					// Lock SurfaceFlinger to GPU Client Composition BEFORE any app buffer is promoted to HWC scanout
					await this.execGuest("service call SurfaceFlinger 1008 i32 1 >/dev/null 2>&1 || true", 5000);
					sfOverlaysDisabled = true;
				}
				if (kv.BOOT === "1") {
					this.bootSeconds = Number(((Date.now() - this.startedAt) / 1000).toFixed(1));
					this.log(`Google TV 13 ready in ${this.bootSeconds}s`);
					await this._collectGuestInfo();
					this._setState("ready", "Google TV is ready", 100);
					return;
				}
				if (kv.SF === "running" && kv.ZYG === "running") {
					this._setState("booting", "Starting Google TV launcher…", Math.min(90, Math.max(this.bootProgress, 72)));
				} else if (kv.SF === "running" || kv.ZYG === "running") {
					this._setState("booting", "Starting graphics & Android framework…", Math.min(68, Math.max(this.bootProgress, 52)));
				}
			} catch {}
			if (this.proc && !this._stopping && this.state !== "ready") {
				this._probeTimer = setTimeout(tick, 1200);
			}
		};
		this._probeTimer = setTimeout(tick, 1000);
	}

	async _collectGuestInfo() {
		try {
			// Post-boot optimization & fixes:
			// - Ensure ADB over TCP, 9p hostshare, and SurfaceFlinger GPU composition (1008) are active
			// - Auto-skip first-boot Google TV Setup Wizard (no Google sign-in required; Play Store sign-in still works anytime)
			// - Disable Play Protect ADB/sideload verifier (fixes INSTALL_FAILED_VERIFICATION_FAILURE)
			// - Tune UI animations for snappy bare-metal feel
			const skipSetup = process.env.UNTV_SKIP_SETUP === "0" ? "" : (
				"if [ \"$(settings get secure user_setup_complete 2>/dev/null)\" != \"1\" ]; then " +
				"  settings put global device_provisioned 1 2>/dev/null || true; " +
				"  settings put secure user_setup_complete 1 2>/dev/null || true; " +
				"  settings put secure tv_user_setup_complete 1 2>/dev/null || true; " +
				"  settings put secure tv_user_setup_complete_v2 1 2>/dev/null || true; " +
				"  pm disable-user --user 0 com.google.android.tungsten.setupwraith >/dev/null 2>&1 || " +
				"    pm disable com.google.android.tungsten.setupwraith >/dev/null 2>&1 || true; " +
				"  pm disable-user --user 0 com.google.android.setupwizard >/dev/null 2>&1 || true; " +
				"  am force-stop com.google.android.tungsten.setupwraith >/dev/null 2>&1 || true; " +
				"  am start -a android.intent.action.MAIN -c android.intent.category.HOME >/dev/null 2>&1 || true; " +
				"  echo SETUP_SKIPPED=1; " +
				"fi; "
			);
			const r = await this.execGuest(
				"setprop service.adb.tcp.port 5555; start adbd 2>/dev/null; " +
				"service call SurfaceFlinger 1008 i32 1 >/dev/null 2>&1 || true; " +
				"mountpoint -q /data/local/tmp/hostshare || (modprobe 9pnet_virtio 2>/dev/null; mount -t 9p -o trans=virtio,version=9p2000.L hostshare /data/local/tmp/hostshare 2>/dev/null); " +
				skipSetup +
				"settings put global verifier_verify_adb_installs 0 2>/dev/null || true; " +
				"settings put global package_verifier_enable 0 2>/dev/null || true; " +
				"settings put secure package_verifier_user_consent -1 2>/dev/null || true; " +
				"settings put global install_non_market_apps 1 2>/dev/null || true; " +
				"settings put global window_animation_scale 0.5 2>/dev/null || true; " +
				"settings put global transition_animation_scale 0.5 2>/dev/null || true; " +
				"echo ABIS=$(getprop ro.product.cpu.abilist); " +
				"echo BRIDGE=$(getprop ro.dalvik.vm.native.bridge); " +
				"echo GLES=$(dumpsys SurfaceFlinger 2>/dev/null | grep -m1 'GLES:' | sed 's/.*GLES: *//'); " +
				"echo DECODER=$(dumpsys media.player 2>/dev/null | grep -A1 \"Media type 'video/avc'\" | grep Decoder | head -n1 | sed 's/.*Decoder *//'); " +
				"echo DATA=$(df -h /data 2>/dev/null | tail -n 1 | awk '{print $3 \" / \" $2 \" (\" $5 \")\"}'); " +
				"echo IP=$(ip -4 addr show eth0 2>/dev/null | awk '/inet / {print $2; exit}')",
				15_000,
			);
			for (const line of r.stdout.split("\n")) {
				const idx = line.indexOf("=");
				if (idx < 0) continue;
				const k = line.slice(0, idx).trim();
				const v = line.slice(idx + 1).trim();
				if (k === "ABIS") this.guestInfo.abis = v;
				else if (k === "BRIDGE") this.guestInfo.nativeBridge = v;
				else if (k === "GLES") this.guestInfo.gles = v;
				else if (k === "DECODER") this.guestInfo.videoDecoder = v;
				else if (k === "DATA") this.guestInfo.dataUsage = v;
				else if (k === "IP") this.guestInfo.ip = v;
				else if (k === "SETUP_SKIPPED" && v === "1") this.log("Bypassed Google TV Setup Wizard (no Google sign-in required)");
			}
			this.log(`Guest ABIs: ${this.guestInfo.abis} (bridge: ${this.guestInfo.nativeBridge || "none"})`);
			if (this.guestInfo.gles) this.log(`GPU renderer: ${this.guestInfo.gles}`);
			if (this.guestInfo.videoDecoder) this.log(`Video decoder (H.264): ${this.guestInfo.videoDecoder}`);
		} catch (e) {
			this.log(`info probe error: ${e.message}`);
		}
	}

	async sendKeyEvent(key) {
		if (!/^[A-Z0-9_]+$/.test(String(key))) {
			throw new Error("Invalid key event");
		}
		await this.execGuest(`input keyevent ${key}`, 5000);
	}

	async installPackage(shareFilename) {
		if (!/^[A-Za-z0-9._-]+$/.test(shareFilename)) {
			throw new Error("Invalid package filename");
		}
		this.log(`Installing ${shareFilename} inside Google TV…`);
		// Ensure 9p hostshare is mounted
		await this.execGuest(
			"mountpoint -q /data/local/tmp/hostshare || (mkdir -p /data/local/tmp/hostshare && modprobe 9pnet_virtio 2>/dev/null && mount -t 9p -o trans=virtio,version=9p2000.L hostshare /data/local/tmp/hostshare)",
			8000,
		);
		const res = await this.execGuest(`sh /data/local/tmp/hostshare/install-apk.sh '${shareFilename}'`, 180_000);
		const out = res.stdout.trim();
		this.log(`Install ${shareFilename}: exit=${res.exitCode} ${out.split("\n").pop() || ""}`);
		// Refresh /data usage
		this._collectGuestInfo().then(() => this.emit("status", this.getStatus())).catch(() => {});
		return { ok: res.exitCode === 0, output: out };
	}

	async listUserApps() {
		if (this.state !== "ready") return [];
		const r = await this.execGuest("pm list packages -3 | sed 's/^package://' | sort", 10_000);
		return r.stdout
			.split("\n")
			.map((s) => s.trim())
			.filter((s) => /^[a-zA-Z0-9_]+(\.[a-zA-Z0-9_]+)+$/.test(s));
	}

	async launchApp(pkg) {
		if (!/^[a-zA-Z0-9_]+(\.[a-zA-Z0-9_]+)+$/.test(pkg)) {
			throw new Error("Invalid package name");
		}
		// Try TV leanback launcher first, then standard Android launcher
		await this.execGuest(
			`monkey -p '${pkg}' -c android.intent.category.LEANBACK_LAUNCHER 1 >/dev/null 2>&1 || ` +
			`monkey -p '${pkg}' -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1`,
			8000,
		);
		this.log(`Launched ${pkg}`);
	}

	async syncDisk() {
		if (this._shellReady) {
			try {
				await this.execGuest("sync", 4000);
				this.log("Synced persistent /data disk");
			} catch {}
		}
	}

	async _qmpCommand(execute, args) {
		return new Promise((resolve, reject) => {
			if (!existsSync(this.qmpSock)) return reject(new Error("QMP socket missing"));
			const s = createConnection(this.qmpSock);
			let step = 0;
			let buf = "";
			const timer = setTimeout(() => { s.destroy(); reject(new Error("QMP timeout")); }, 3000);
			s.on("data", (d) => {
				buf += d.toString("utf8");
				if (!buf.includes("\n")) return;
				const lines = buf.split("\n");
				buf = lines.pop();
				for (const line of lines) {
					if (!line.trim()) continue;
					if (step === 0) {
						step = 1;
						s.write(JSON.stringify({ execute: "qmp_capabilities" }) + "\n");
					} else if (step === 1) {
						step = 2;
						const payload = args ? { execute, arguments: args } : { execute };
						s.write(JSON.stringify(payload) + "\n");
					} else {
						clearTimeout(timer);
						s.destroy();
						resolve(line);
						return;
					}
				}
			});
			s.on("error", (e) => { clearTimeout(timer); reject(e); });
		});
	}

	async stop() {
		if (!this.proc) {
			this._setState("stopped", "Stopped", 0);
			return;
		}
		this._stopping = true;
		this._clearTimers();
		this._setState("stopping", "Flushing /data and shutting down…", 0);
		await this.syncDisk();

		const proc = this.proc;
		const exited = new Promise((resolve) => {
			if (!proc || proc.exitCode !== null) return resolve();
			proc.once("exit", resolve);
		});

		try {
			await this._qmpCommand("quit");
		} catch {
			try { proc.kill("SIGTERM"); } catch {}
		}

		await Promise.race([exited, new Promise((r) => setTimeout(r, 4000))]);
		if (this.proc && this.proc.exitCode === null) {
			try { this.proc.kill("SIGKILL"); } catch {}
			await Promise.race([exited, new Promise((r) => setTimeout(r, 1500))]);
		}
		this._killAuxProcs();
		this.proc = null;
		this._setState("stopped", "Stopped", 0);
	}

	async restart(partialConfig = {}) {
		await this.stop();
		await this.start(partialConfig);
	}

	async resetStorage(zipName = "DATA-16GB-EXT4.zip") {
		await this.stop();
		this.initializeDataDisk(zipName);
		await this.start();
	}
}
