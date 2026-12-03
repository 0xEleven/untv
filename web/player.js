// SPDX-License-Identifier: MIT
// Hardware-accelerated 1080p 60 FPS WebCodecs H.264 player + Web Audio + D-Bus input client for UnTV.

const PKT_VIDEO_CONFIG = 0x01; // u16 w, u16 h, u16 fps, u8 hw, u8 codec_len, utf8 codec
const PKT_VIDEO_FRAME  = 0x02; // u8 flags (bit0=keyframe), u32 ts_ms, annex-B H.264 AU
const PKT_AUDIO_CONFIG = 0x03; // u32 freq, u8 channels, u8 bits
const PKT_AUDIO_PCM    = 0x04; // raw S16LE interleaved PCM

const CMD_KEY_EVENT     = 0x10; // u8 down, u32 qkeycode
const CMD_MOUSE_MOVE    = 0x11; // u16 x, u16 y
const CMD_MOUSE_BUTTON  = 0x12; // u8 down, u8 button (0=left,1=mid,2=right,3=wu,4=wd)
const CMD_SET_FPS       = 0x13; // u8 target_fps (30 or 60)
const CMD_VIEWER_ACTIVE = 0x15; // u8 active (0=tab hidden/paused, 1=visible)

// Browser KeyboardEvent.code -> QEMU QNum/XT scancode (0xe0 extended keys use 0x80 | code)
const QKEY_MAP = {
	Escape: 0x01,
	Digit1: 0x02, Digit2: 0x03, Digit3: 0x04, Digit4: 0x05,
	Digit5: 0x06, Digit6: 0x07, Digit7: 0x08, Digit8: 0x09, Digit9: 0x0a, Digit0: 0x0b,
	Minus: 0x0c, Equal: 0x0d, Backspace: 0x0e, Tab: 0x0f,
	KeyQ: 0x10, KeyW: 0x11, KeyE: 0x12, KeyR: 0x13, KeyT: 0x14, KeyY: 0x15, KeyU: 0x16, KeyI: 0x17, KeyO: 0x18, KeyP: 0x19,
	BracketLeft: 0x1a, BracketRight: 0x1b, Enter: 0x1c, ControlLeft: 0x1d,
	KeyA: 0x1e, KeyS: 0x1f, KeyD: 0x20, KeyF: 0x21, KeyG: 0x22, KeyH: 0x23, KeyJ: 0x24, KeyK: 0x25, KeyL: 0x26,
	Semicolon: 0x27, Quote: 0x28, Backquote: 0x29, ShiftLeft: 0x2a, Backslash: 0x2b,
	KeyZ: 0x2c, KeyX: 0x2d, KeyC: 0x2e, KeyV: 0x2f, KeyB: 0x30, KeyN: 0x31, KeyM: 0x32,
	Comma: 0x33, Period: 0x34, Slash: 0x35, ShiftRight: 0x36, AltLeft: 0x38, Space: 0x39, CapsLock: 0x3a,
	F1: 0x3b, F2: 0x3c, F3: 0x3d, F4: 0x3e, F5: 0x3f, F6: 0x40, F7: 0x41, F8: 0x42, F9: 0x43, F10: 0x44, F11: 0x57, F12: 0x58,
	NumpadEnter: 0x9c, ControlRight: 0x9d, AltRight: 0xb8,
	Home: 0xc7, ArrowUp: 0xc8, PageUp: 0xc9, ArrowLeft: 0xcb, ArrowRight: 0xcd, End: 0xcf, ArrowDown: 0xd0, PageDown: 0xd1,
	Insert: 0xd2, Delete: 0xd3, MetaLeft: 0xdb, MetaRight: 0xdc,
	AudioVolumeMute: 0xa0, AudioVolumeDown: 0xae, AudioVolumeUp: 0xb0, MediaPlayPause: 0xa2,
};

export class GoogleTvPlayer {
	constructor(canvas, opts = {}) {
		this.canvas = canvas;
		this.ctx = canvas.getContext("2d", { alpha: false });
		this.onConnect = opts.onConnect || (() => {});
		this.onDisconnect = opts.onDisconnect || (() => {});
		this.onResize = opts.onResize || (() => {});
		this.onStats = opts.onStats || (() => {});
		this.onAudioState = opts.onAudioState || (() => {});
		this.onLog = opts.onLog || (() => {});

		this.ws = null;
		this.connected = false;
		this.width = canvas.width || 1920;
		this.height = canvas.height || 1080;
		this.targetFps = 60;
		this.hwEncode = true;
		this.codec = "";

		this.decoder = null;
		this._needKey = true;
		this._configuring = false;
		this._configKey = "";
		this._tsUs = 0;

		this.supportsAudio = true;
		this.audioEnabled = false;
		this.audioCtx = null;
		this.audioGain = null;
		this._audioNextTime = 0;
		this._audioSampleRate = 44100;
		this._audioChannels = 2;

		this.frames = 0;
		this.fps = 0;
		this.mbps = 0;
		this._fpsCount = 0;
		this._byteCount = 0;
		this._statLast = performance.now();
		this._mouseButtons = 0;
	}

	connect(wsUrl) {
		this.disconnect();
		if (typeof VideoDecoder === "undefined") {
			const hint = !window.isSecureContext
				? "WebCodecs requires localhost or HTTPS (open via http://127.0.0.1 or put behind HTTPS)."
				: "WebCodecs VideoDecoder is not supported in this browser (use Chrome/Edge/Brave/Safari 16.4+/Firefox 130+).";
			this.onLog(`ERROR: ${hint}`);
			return;
		}
		const ws = new WebSocket(wsUrl);
		ws.binaryType = "arraybuffer";
		this.ws = ws;

		ws.onopen = () => {
			this.connected = true;
			this._needKey = true;
			this.onLog("Connected to H.264 media stream");
			this.setTargetFps(this.targetFps);
			if (document.hidden) this.setViewerActive(false);
			this.onConnect(this.width, this.height);
		};
		ws.onmessage = (ev) => {
			if (ev.data instanceof ArrayBuffer) {
				this._onPacket(new Uint8Array(ev.data));
			}
		};
		ws.onerror = () => {};
		ws.onclose = () => {
			if (this.ws === ws) {
				this.ws = null;
				this.connected = false;
				this.onDisconnect();
			}
		};
	}

	disconnect() {
		if (this.ws) {
			const ws = this.ws;
			this.ws = null;
			try { ws.close(); } catch {}
		}
		this.connected = false;
		this._closeDecoder();
	}

	_closeDecoder() {
		if (this.decoder) {
			try {
				if (this.decoder.state !== "closed") this.decoder.close();
			} catch {}
			this.decoder = null;
		}
		this._configKey = "";
		this._needKey = true;
	}

	_send(bytes) {
		if (this.ws && this.ws.readyState === WebSocket.OPEN) {
			this.ws.send(bytes);
		}
	}

	setTargetFps(fps) {
		this.targetFps = fps <= 35 ? 30 : 60;
		this._send(Uint8Array.of(CMD_SET_FPS, this.targetFps));
	}

	setViewerActive(active) {
		if (!this.connected) return;
		if (!active) {
			this._needKey = true;
		}
		this._send(Uint8Array.of(CMD_VIEWER_ACTIVE, active ? 1 : 0));
	}

	async _configureDecoder(w, h, codec, hw) {
		const key = `${w}x${h}:${codec}`;
		if (this._configKey === key && this.decoder && this.decoder.state === "configured") return;
		this._configKey = key;
		this._configuring = true;
		this.width = w;
		this.height = h;
		this.hwEncode = Boolean(hw);
		this.codec = codec;

		if (this.canvas.width !== w || this.canvas.height !== h) {
			this.canvas.width = w;
			this.canvas.height = h;
			this.onResize(w, h);
		}

		// Try exact SPS codec string first, then standard High/Main/Baseline L4.2 fallbacks
		const candidates = [codec, "avc1.64002a", "avc1.4d402a", "avc1.42e02a"];
		let chosen = codec;
		for (const c of candidates) {
			try {
				const sup = await VideoDecoder.isConfigSupported({
					codec: c,
					codedWidth: w,
					codedHeight: h,
					hardwareAcceleration: "prefer-hardware",
					optimizeForLatency: true,
				});
				if (sup?.supported) {
					chosen = c;
					break;
				}
			} catch {}
		}

		if (this.decoder && this.decoder.state !== "closed") {
			try { this.decoder.close(); } catch {}
		}
		this._needKey = true;
		this.decoder = new VideoDecoder({
			output: (frame) => {
				try {
					if (this.canvas.width !== frame.displayWidth || this.canvas.height !== frame.displayHeight) {
						this.canvas.width = frame.displayWidth;
						this.canvas.height = frame.displayHeight;
						this.width = frame.displayWidth;
						this.height = frame.displayHeight;
						this.onResize(this.width, this.height);
					}
					this.ctx.drawImage(frame, 0, 0);
					this.frames++;
					this._fpsCount++;
					const now = performance.now();
					if (now - this._statLast >= 1000) {
						const dt = (now - this._statLast) / 1000;
						this.fps = Math.round(this._fpsCount / dt);
						this.mbps = Number(((this._byteCount * 8) / dt / 1e6).toFixed(1));
						this._fpsCount = 0;
						this._byteCount = 0;
						this._statLast = now;
						this.onStats({
							frames: this.frames,
							fps: this.fps,
							mbps: this.mbps,
							width: this.width,
							height: this.height,
							hw: this.hwEncode,
							codec: chosen,
						});
					} else if (this.frames === 1) {
						this.onStats({
							frames: 1,
							fps: this.fps,
							mbps: this.mbps,
							width: this.width,
							height: this.height,
							hw: this.hwEncode,
							codec: chosen,
						});
					}
				} finally {
					frame.close();
				}
			},
			error: (err) => {
				this.onLog(`VideoDecoder error: ${err?.message || err}; resyncing on next keyframe`);
				this._configKey = "";
				this._needKey = true;
			},
		});

		this.decoder.configure({
			codec: chosen,
			codedWidth: w,
			codedHeight: h,
			hardwareAcceleration: "prefer-hardware",
			optimizeForLatency: true,
		});
		this._configuring = false;
		this.onLog(`WebCodecs configured: ${w}x${h} ${chosen} (${hw ? "VA-API HW" : "x264"} H.264)`);
	}

	_onPacket(pkt) {
		if (pkt.length < 2) return;
		const type = pkt[0];
		const dv = new DataView(pkt.buffer, pkt.byteOffset, pkt.byteLength);

		if (type === PKT_VIDEO_CONFIG && pkt.length >= 9) {
			const w = dv.getUint16(1, false);
			const h = dv.getUint16(3, false);
			const hw = pkt[7];
			const clen = pkt[8];
			const codec = new TextDecoder().decode(pkt.subarray(9, 9 + clen));
			this._configureDecoder(w, h, codec, hw);
			return;
		}

		if (type === PKT_VIDEO_FRAME && pkt.length > 6) {
			const flags = pkt[1];
			const isKey = (flags & 1) !== 0;
			const tsMs = dv.getUint32(2, false);
			const au = pkt.subarray(6);
			this._byteCount += au.byteLength;

			if (!this.decoder || this.decoder.state !== "configured" || this._configuring) return;
			if (this._needKey) {
				if (!isKey) return;
				this._needKey = false;
			}
			// Drop delta frames only if browser decoder queue falls behind (> 6 frames)
			if (!isKey && this.decoder.decodeQueueSize > 6) {
				this._needKey = true;
				return;
			}
			this._tsUs = Math.max(this._tsUs + 1000, tsMs * 1000);
			try {
				this.decoder.decode(new EncodedVideoChunk({
					type: isKey ? "key" : "delta",
					timestamp: this._tsUs,
					data: au,
				}));
			} catch (e) {
				this._needKey = true;
			}
			return;
		}

		if (type === PKT_AUDIO_CONFIG && pkt.length >= 7) {
			const freq = dv.getUint32(1, false);
			const ch = pkt[5];
			if (freq >= 8000 && freq <= 192000 && (ch === 1 || ch === 2)) {
				this._audioSampleRate = freq;
				this._audioChannels = ch;
				this.supportsAudio = true;
				this.onAudioState(this.audioEnabled, true);
			}
			return;
		}

		if (type === PKT_AUDIO_PCM) {
			this._playPcm(pkt.subarray(1));
		}
	}

	async setAudioEnabled(enable) {
		this.audioEnabled = Boolean(enable);
		if (this.audioEnabled) {
			if (!this.audioCtx || this.audioCtx.sampleRate !== this._audioSampleRate) {
				if (this.audioCtx) {
					try { await this.audioCtx.close(); } catch {}
				}
				const AC = window.AudioContext || window.webkitAudioContext;
				this.audioCtx = new AC({ sampleRate: this._audioSampleRate });
				this.audioGain = this.audioCtx.createGain();
				this.audioGain.gain.value = 1.0;
				this.audioGain.connect(this.audioCtx.destination);
			}
			if (this.audioCtx.state === "suspended") {
				await this.audioCtx.resume();
			}
			this._audioNextTime = this.audioCtx.currentTime + 0.035;
		}
		this.onAudioState(this.audioEnabled, this.supportsAudio);
	}

	_playPcm(bytes) {
		if (!this.audioEnabled || !this.audioCtx || this.audioCtx.state !== "running") return;
		const ch = this._audioChannels;
		const frames = Math.floor(bytes.byteLength / (2 * ch));
		if (frames <= 0) return;

		const dv = new DataView(bytes.buffer, bytes.byteOffset, frames * 2 * ch);
		const buf = this.audioCtx.createBuffer(ch, frames, this._audioSampleRate);
		const c0 = buf.getChannelData(0);
		const c1 = ch > 1 ? buf.getChannelData(1) : null;
		for (let i = 0; i < frames; i++) {
			const off = i * 2 * ch;
			c0[i] = dv.getInt16(off, true) / 32768;
			if (c1) c1[i] = dv.getInt16(off + 2, true) / 32768;
		}
		const now = this.audioCtx.currentTime;
		if (this._audioNextTime < now + 0.01 || this._audioNextTime > now + 0.22) {
			this._audioNextTime = now + 0.03;
		}
		const src = this.audioCtx.createBufferSource();
		src.buffer = buf;
		src.connect(this.audioGain);
		src.onended = () => {
			try { src.disconnect(); } catch {}
		};
		src.start(this._audioNextTime);
		this._audioNextTime += buf.duration;
	}

	sendKey(code, _key, down) {
		if (!this.connected) return;
		const qcode = QKEY_MAP[code];
		if (!qcode) return;
		const b = new Uint8Array(6);
		const dv = new DataView(b.buffer);
		b[0] = CMD_KEY_EVENT;
		b[1] = down ? 1 : 0;
		dv.setUint32(2, qcode, false);
		this._send(b);
	}

	sendPointerMove(xNorm, yNorm) {
		if (!this.connected) return;
		const x = Math.max(0, Math.min(this.width - 1, Math.round(xNorm * (this.width - 1))));
		const y = Math.max(0, Math.min(this.height - 1, Math.round(yNorm * (this.height - 1))));
		const b = new Uint8Array(5);
		const dv = new DataView(b.buffer);
		b[0] = CMD_MOUSE_MOVE;
		dv.setUint16(1, x, false);
		dv.setUint16(3, y, false);
		this._send(b);
	}

	sendPointerButton(button, down) {
		if (!this.connected) return;
		// QEMU InputButton: 0=left, 1=middle, 2=right, 3=wheel-up, 4=wheel-down
		this._send(Uint8Array.of(CMD_MOUSE_BUTTON, down ? 1 : 0, button & 0xff));
	}
}
