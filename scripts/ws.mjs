// SPDX-License-Identifier: MIT
// Zero-dependency RFC 6455 WebSocket server for Node.js HTTP upgrade sockets.
// Optimized with corked zero-copy frame writes (no Buffer.concat per frame)
// and proper backpressure signaling.
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export class WebSocketConn extends EventEmitter {
	constructor(socket, head = Buffer.alloc(0)) {
		super();
		this.socket = socket;
		this.closed = false;
		this._buf = Buffer.alloc(0);
		this._fragOpcode = 0;
		this._fragChunks = [];

		socket.setNoDelay(true);
		socket.on("data", (chunk) => this._onData(chunk));
		socket.on("drain", () => this.emit("drain"));
		socket.on("error", (err) => {
			if (!this.closed) {
				this.closed = true;
				this._buf = Buffer.alloc(0);
				this._fragChunks = [];
				this.emit("error", err);
				this.emit("close", 1006);
			}
		});
		socket.on("close", () => {
			if (!this.closed) {
				this.closed = true;
				this._buf = Buffer.alloc(0);
				this._fragChunks = [];
				this.emit("close", 1006);
			}
		});
		if (head && head.length > 0) this._onData(head);
	}

	get bufferedAmount() {
		return this.socket.writableLength || 0;
	}

	send(data, isBinary = Buffer.isBuffer(data) || data instanceof Uint8Array) {
		if (this.closed || this.socket.destroyed) return false;
		const payload = typeof data === "string"
			? Buffer.from(data, "utf8")
			: Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
		const opcode = isBinary ? 0x02 : 0x01;
		return this._writeFrame(opcode, payload);
	}

	ping(payload = Buffer.alloc(0)) {
		if (this.closed || this.socket.destroyed) return false;
		return this._writeFrame(0x09, payload);
	}

	close(code = 1000, reason = "") {
		if (this.closed) return;
		this.closed = true;
		const reasonBuf = Buffer.from(reason, "utf8");
		const payload = Buffer.alloc(2 + reasonBuf.length);
		payload.writeUInt16BE(code, 0);
		reasonBuf.copy(payload, 2);
		try {
			this._writeFrame(0x08, payload);
			this.socket.end();
		} catch {}
		this.emit("close", code);
	}

	_writeFrame(opcode, payload) {
		const len = payload.length;
		let header;
		if (len < 126) {
			header = Buffer.allocUnsafe(2);
			header[0] = 0x80 | (opcode & 0x0f);
			header[1] = len;
		} else if (len < 65536) {
			header = Buffer.allocUnsafe(4);
			header[0] = 0x80 | (opcode & 0x0f);
			header[1] = 126;
			header.writeUInt16BE(len, 2);
		} else {
			header = Buffer.allocUnsafe(10);
			header[0] = 0x80 | (opcode & 0x0f);
			header[1] = 127;
			header.writeBigUInt64BE(BigInt(len), 2);
		}
		if (len === 0) return this.socket.write(header);
		this.socket.cork();
		this.socket.write(header);
		const ok = this.socket.write(payload);
		this.socket.uncork();
		return ok;
	}

	_onData(chunk) {
		this._buf = this._buf.length === 0 ? chunk : Buffer.concat([this._buf, chunk]);
		while (this._buf.length >= 2) {
			const b0 = this._buf[0];
			const b1 = this._buf[1];
			const fin = (b0 & 0x80) !== 0;
			const opcode = b0 & 0x0f;
			const masked = (b1 & 0x80) !== 0;
			let payloadLen = b1 & 0x7f;
			let offset = 2;

			if (payloadLen === 126) {
				if (this._buf.length < 4) return;
				payloadLen = this._buf.readUInt16BE(2);
				offset = 4;
			} else if (payloadLen === 127) {
				if (this._buf.length < 10) return;
				const big = this._buf.readBigUInt64BE(2);
				if (big > 64n * 1024n * 1024n) {
					this.close(1009, "Message too large");
					return;
				}
				payloadLen = Number(big);
				offset = 10;
			}

			const maskLen = masked ? 4 : 0;
			if (this._buf.length < offset + maskLen + payloadLen) return;

			let payload = this._buf.subarray(offset + maskLen, offset + maskLen + payloadLen);
			if (masked) {
				const mask = this._buf.subarray(offset, offset + 4);
				const unmasked = Buffer.allocUnsafe(payloadLen);
				for (let i = 0; i < payloadLen; i++) {
					unmasked[i] = payload[i] ^ mask[i & 3];
				}
				payload = unmasked;
			} else {
				payload = Buffer.from(payload);
			}

			const nextOff = offset + maskLen + payloadLen;
			this._buf = nextOff >= this._buf.length ? Buffer.alloc(0) : this._buf.subarray(nextOff);

			if (opcode === 0x08) {
				const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
				this.close(code);
				return;
			}
			if (opcode === 0x09) {
				this._writeFrame(0x0a, payload);
				continue;
			}
			if (opcode === 0x0a) {
				continue;
			}
			if (opcode === 0x00) {
				this._fragChunks.push(payload);
				if (fin) {
					const full = Buffer.concat(this._fragChunks);
					const op = this._fragOpcode;
					this._fragChunks = [];
					this._fragOpcode = 0;
					this.emit("message", op === 0x01 ? full.toString("utf8") : full, op === 0x02);
				}
			} else if (opcode === 0x01 || opcode === 0x02) {
				if (fin) {
					this.emit("message", opcode === 0x01 ? payload.toString("utf8") : payload, opcode === 0x02);
				} else {
					this._fragOpcode = opcode;
					this._fragChunks = [payload];
				}
			}
		}
	}
}

export function acceptWebSocket(req, socket, head) {
	const key = req.headers["sec-websocket-key"];
	if (!key || (req.headers.upgrade || "").toLowerCase() !== "websocket") {
		socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
		socket.destroy();
		return null;
	}
	const accept = createHash("sha1").update(key.trim() + WS_GUID).digest("base64");
	const protoHeader = req.headers["sec-websocket-protocol"];
	const protocols = protoHeader ? protoHeader.split(",").map((s) => s.trim()).filter(Boolean) : [];
	let resp =
		"HTTP/1.1 101 Switching Protocols\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		`Sec-WebSocket-Accept: ${accept}\r\n`;
	if (protocols.includes("binary")) {
		resp += "Sec-WebSocket-Protocol: binary\r\n";
	}
	resp += "\r\n";
	socket.write(resp);
	return new WebSocketConn(socket, head);
}
