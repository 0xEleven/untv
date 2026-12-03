#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# Zero-copy QEMU D-Bus Display + Audio + Input -> Hardware VA-API H.264 bridge for UnTV.
# Delivers 1080p 60 FPS hardware-encoded H.264 Annex-B Access Units + raw PCM audio
# over a local Unix socket to scripts/server.mjs for browser WebCodecs playback.

import argparse
import ctypes
import os
import signal
import socket
import struct
import subprocess
import sys
import threading
import time

import gi
gi.require_version("Gio", "2.0")
from gi.repository import Gio, GLib

# Binary protocol packet types (framed on Unix socket with 4-byte u32be length prefix)
PKT_VIDEO_CONFIG = 0x01  # u16 w, u16 h, u16 fps, u8 hw, u8 codec_len, utf8 codec
PKT_VIDEO_FRAME  = 0x02  # u8 flags (bit0=keyframe), u32 ts_ms, annex-B AU bytes
PKT_AUDIO_CONFIG = 0x03  # u32 freq, u8 channels, u8 bits
PKT_AUDIO_PCM    = 0x04  # raw S16LE PCM bytes

# Upstream input commands from server.mjs
CMD_KEY_EVENT    = 0x10  # u8 down, u32 qkeycode
CMD_MOUSE_MOVE   = 0x11  # u16 x, u16 y
CMD_MOUSE_BUTTON = 0x12  # u8 down, u8 button (0=left,1=mid,2=right,3=wu,4=wd)
CMD_SET_FPS      = 0x13  # u8 target_fps (30 or 60)
CMD_CLIENT_COUNT = 0x14  # u8 active_viewer_count (0 = pause encoding to save CPU/GPU)

LISTENER_XML = """
<node>
  <interface name="org.qemu.Display1.Listener">
    <method name="Scanout">
      <arg name="width" type="u" direction="in"/>
      <arg name="height" type="u" direction="in"/>
      <arg name="stride" type="u" direction="in"/>
      <arg name="pixman_format" type="u" direction="in"/>
      <arg name="data" type="ay" direction="in"/>
    </method>
    <method name="Update">
      <arg name="x" type="i" direction="in"/>
      <arg name="y" type="i" direction="in"/>
      <arg name="width" type="i" direction="in"/>
      <arg name="height" type="i" direction="in"/>
      <arg name="stride" type="u" direction="in"/>
      <arg name="pixman_format" type="u" direction="in"/>
      <arg name="data" type="ay" direction="in"/>
    </method>
    <method name="ScanoutDMABUF">
      <arg name="dmabuf" type="h" direction="in"/>
      <arg name="width" type="u" direction="in"/>
      <arg name="height" type="u" direction="in"/>
      <arg name="stride" type="u" direction="in"/>
      <arg name="fourcc" type="u" direction="in"/>
      <arg name="modifier" type="t" direction="in"/>
      <arg name="y0_top" type="b" direction="in"/>
    </method>
    <method name="UpdateDMABUF">
      <arg name="x" type="i" direction="in"/>
      <arg name="y" type="i" direction="in"/>
      <arg name="width" type="i" direction="in"/>
      <arg name="height" type="i" direction="in"/>
    </method>
    <method name="Disable"/>
    <method name="MouseSet">
      <arg name="x" type="i" direction="in"/>
      <arg name="y" type="i" direction="in"/>
      <arg name="on" type="i" direction="in"/>
    </method>
    <method name="CursorDefine">
      <arg name="width" type="i" direction="in"/>
      <arg name="height" type="i" direction="in"/>
      <arg name="hot_x" type="i" direction="in"/>
      <arg name="hot_y" type="i" direction="in"/>
      <arg name="data" type="ay" direction="in"/>
    </method>
  </interface>
</node>
"""

AUDIO_OUT_XML = """
<node>
  <interface name="org.qemu.Display1.AudioOutListener">
    <method name="Init">
      <arg name="id" type="t" direction="in"/>
      <arg name="bits" type="y" direction="in"/>
      <arg name="is_signed" type="b" direction="in"/>
      <arg name="is_float" type="b" direction="in"/>
      <arg name="freq" type="u" direction="in"/>
      <arg name="nchannels" type="y" direction="in"/>
      <arg name="bytes_per_frame" type="u" direction="in"/>
      <arg name="bytes_per_second" type="u" direction="in"/>
      <arg name="be" type="b" direction="in"/>
    </method>
    <method name="Fini">
      <arg name="id" type="t" direction="in"/>
    </method>
    <method name="SetEnabled">
      <arg name="id" type="t" direction="in"/>
      <arg name="enabled" type="b" direction="in"/>
    </method>
    <method name="SetVolume">
      <arg name="id" type="t" direction="in"/>
      <arg name="mute" type="b" direction="in"/>
      <arg name="volume" type="ay" direction="in"/>
    </method>
    <method name="Write">
      <arg name="id" type="t" direction="in"/>
      <arg name="data" type="ay" direction="in"/>
    </method>
  </interface>
</node>
"""


def log(msg):
    sys.stderr.write(f"[media-bridge] {msg}\n")
    sys.stderr.flush()


def scan_nalu_types(au: bytes):
    """Return (has_idr, sps_bytes_or_none, pps_bytes_or_none) for an Annex-B Access Unit."""
    has_idr = False
    sps = None
    pps = None
    n = len(au)
    i = 0
    # Collect start code positions
    starts = []
    while i < n - 3:
        if au[i] == 0 and au[i + 1] == 0:
            if au[i + 2] == 1:
                starts.append((i, i + 3))
                i += 3
                continue
            elif au[i + 2] == 0 and i + 3 < n and au[i + 3] == 1:
                starts.append((i, i + 4))
                i += 4
                continue
        i += 1
    for idx, (sc_pos, data_pos) in enumerate(starts):
        if data_pos >= n:
            continue
        nal_type = au[data_pos] & 0x1F
        end_pos = starts[idx + 1][0] if idx + 1 < len(starts) else n
        if nal_type == 5:
            has_idr = True
        elif nal_type == 7:
            sps = au[sc_pos:end_pos]
        elif nal_type == 8:
            pps = au[sc_pos:end_pos]
    return has_idr, sps, pps


class MediaBridge:
    def __init__(self, args):
        self.args = args
        self.stop_ev = threading.Event()
        self.render_node = args.render_node or ""
        self.encoder_kind = self._probe_encoder(args.mode, self.render_node)
        log(f"Selected video encoder backend: {self.encoder_kind}")

        # Load GPU DMA-BUF -> NV12 shared library when available
        self.lib = None
        self.gpu_ctx = None
        if args.lib and os.path.exists(args.lib) and self.render_node:
            try:
                lib = ctypes.CDLL(args.lib)
                lib.dmabuf_init.argtypes = [ctypes.c_char_p]
                lib.dmabuf_init.restype = ctypes.c_void_p
                lib.dmabuf_set_scanout.argtypes = [
                    ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                    ctypes.c_int, ctypes.c_uint32, ctypes.c_uint64, ctypes.c_int,
                ]
                lib.dmabuf_set_scanout.restype = ctypes.c_int
                lib.dmabuf_read_nv12.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
                lib.dmabuf_read_nv12.restype = ctypes.c_int
                lib.dmabuf_destroy.argtypes = [ctypes.c_void_p]
                self.lib = lib
            except Exception as e:
                log(f"libdmabuf_nv12 load note: {e}")

        # Shared display state (protected by scanout_lock)
        self.scanout_lock = threading.Lock()
        self.scanout_kind = None  # "dmabuf" | "sw"
        self.width = 0
        self.height = 0
        self.dmabuf_pending = None  # (owned_fd, w, h, stride, fourcc, mod, y0_top)
        self.last_dmabuf_sig = None
        self.sw_fb = None
        self.sw_stride = 0
        self.dirty_ev = threading.Event()
        self.last_dirty_ts = 0.0
        self.target_fps = 60
        self.active_clients = 0  # Pauses GPU readback & encoding when 0 viewers are active

        # Active ffmpeg encoder state
        self.ff_proc = None
        self.ff_w = 0
        self.ff_h = 0
        self.ff_pix = None
        self.ff_reader_thread = None
        self.t0 = time.monotonic()

        # Downstream Unix socket client (server.mjs)
        self.client_lock = threading.Lock()
        self.client_sock = None
        self.last_video_config = None
        self.last_audio_config = None
        self.audio_streams = {}  # id -> (freq, channels, bits)

        # D-Bus objects
        self.bus = None
        self.display_p2p = None
        self.audio_p2p = None
        self.loop = GLib.MainLoop()

    @staticmethod
    def _probe_encoder(mode: str, render_node: str) -> str:
        """Auto-detect fastest working H.264 encoder: VA-API (Intel/AMD) -> NVENC (NVIDIA) -> libx264 (CPU)."""
        if mode != "sw":
            if render_node and os.path.exists(render_node):
                try:
                    r = subprocess.run([
                        "ffmpeg", "-hide_banner", "-loglevel", "error",
                        "-init_hw_device", f"vaapi=va:{render_node}",
                        "-f", "lavfi", "-i", "color=black:s=128x128:d=0.05",
                        "-vf", "format=nv12,hwupload",
                        "-c:v", "h264_vaapi", "-frames:v", "1", "-f", "null", "-",
                    ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
                    if r.returncode == 0:
                        return "vaapi"
                except Exception:
                    pass
            # Try NVIDIA NVENC (works on NVIDIA-only hosts without Intel/AMD VA-API)
            try:
                r = subprocess.run([
                    "ffmpeg", "-hide_banner", "-loglevel", "error",
                    "-f", "lavfi", "-i", "color=black:s=128x128:d=0.05",
                    "-c:v", "h264_nvenc", "-frames:v", "1", "-f", "null", "-",
                ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
                if r.returncode == 0:
                    return "nvenc"
            except Exception:
                pass
        return "x264"

    def send_packet(self, payload: bytes):
        hdr = struct.pack(">I", len(payload))
        with self.client_lock:
            sock = self.client_sock
            if not sock:
                return
            try:
                sock.sendall(hdr + payload)
            except OSError:
                try:
                    sock.close()
                except OSError:
                    pass
                self.client_sock = None

    def _start_socket_server(self):
        path = self.args.media_sock
        if os.path.exists(path):
            os.unlink(path)
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        srv.bind(path)
        srv.listen(4)
        srv.settimeout(0.5)
        log(f"Media Unix socket listening on {path}")

        def accept_loop():
            while not self.stop_ev.is_set():
                try:
                    conn, _ = srv.accept()
                except socket.timeout:
                    continue
                except OSError:
                    break
                log("server.mjs connected to media bridge")
                with self.client_lock:
                    if self.client_sock:
                        try:
                            self.client_sock.close()
                        except OSError:
                            pass
                    self.client_sock = conn
                if self.last_video_config:
                    self.send_packet(self.last_video_config)
                if self.last_audio_config:
                    self.send_packet(self.last_audio_config)
                threading.Thread(target=self._input_loop, args=(conn,), daemon=True).start()
            srv.close()

        threading.Thread(target=accept_loop, daemon=True).start()

    def _recv_exact(self, conn, n):
        buf = bytearray()
        while len(buf) < n and not self.stop_ev.is_set():
            try:
                chunk = conn.recv(n - len(buf))
            except OSError:
                return None
            if not chunk:
                return None
            buf.extend(chunk)
        return bytes(buf) if len(buf) == n else None

    def _input_loop(self, conn):
        while not self.stop_ev.is_set():
            hdr = self._recv_exact(conn, 4)
            if not hdr:
                break
            length = struct.unpack(">I", hdr)[0]
            if length == 0 or length > 65536:
                break
            payload = self._recv_exact(conn, length)
            if not payload:
                break
            self._handle_input(payload)
        with self.client_lock:
            if self.client_sock is conn:
                self.client_sock = None
        try:
            conn.close()
        except OSError:
            pass

    def _handle_input(self, payload: bytes):
        if not self.bus:
            return
        t = payload[0]
        try:
            if t == CMD_KEY_EVENT and len(payload) >= 6:
                down = payload[1]
                qkeycode = struct.unpack(">I", payload[2:6])[0]
                method = "Press" if down else "Release"
                self.bus.call(
                    "org.qemu", "/org/qemu/Display1/Console_0", "org.qemu.Display1.Keyboard",
                    method, GLib.Variant("(u)", (qkeycode,)), None,
                    Gio.DBusCallFlags.NO_AUTO_START, 1000, None, None, None,
                )
            elif t == CMD_MOUSE_MOVE and len(payload) >= 5:
                x, y = struct.unpack(">HH", payload[1:5])
                self.bus.call(
                    "org.qemu", "/org/qemu/Display1/Console_0", "org.qemu.Display1.Mouse",
                    "SetAbsPosition", GLib.Variant("(uu)", (x, y)), None,
                    Gio.DBusCallFlags.NO_AUTO_START, 1000, None, None, None,
                )
            elif t == CMD_MOUSE_BUTTON and len(payload) >= 3:
                down = payload[1]
                btn = payload[2]
                method = "Press" if down else "Release"
                self.bus.call(
                    "org.qemu", "/org/qemu/Display1/Console_0", "org.qemu.Display1.Mouse",
                    method, GLib.Variant("(u)", (btn,)), None,
                    Gio.DBusCallFlags.NO_AUTO_START, 1000, None, None, None,
                )
            elif t == CMD_SET_FPS and len(payload) >= 2:
                fps = 30 if payload[1] <= 35 else 60
                if fps != self.target_fps:
                    self.target_fps = fps
                    log(f"Target capture FPS set to {fps}")
            elif t == CMD_CLIENT_COUNT and len(payload) >= 2:
                prev = self.active_clients
                self.active_clients = payload[1]
                if prev == 0 and self.active_clients > 0:
                    # Wake capture immediately so new viewer gets a fresh frame right away
                    self.last_dirty_ts = time.monotonic()
                    self.dirty_ev.set()
        except Exception as e:
            log(f"input dispatch note: {e}")

    def _connect_qemu_dbus(self):
        addr = f"unix:path={self.args.dbus_sock}"
        for _ in range(120):
            if self.stop_ev.is_set():
                return False
            if os.path.exists(self.args.dbus_sock):
                try:
                    self.bus = Gio.DBusConnection.new_for_address_sync(
                        addr,
                        Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT
                        | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
                        None, None,
                    )
                    break
                except Exception:
                    pass
            time.sleep(0.05)
        if not self.bus:
            log("Timed out connecting to D-Bus daemon")
            return False

        for _ in range(120):
            if self.stop_ev.is_set():
                return False
            try:
                names = self.bus.call_sync(
                    "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus",
                    "ListNames", None, GLib.VariantType("(as)"), Gio.DBusCallFlags.NONE, 2000, None,
                )[0]
                if "org.qemu" in names:
                    break
            except Exception:
                pass
            time.sleep(0.05)

        # Start GLib loop before registering P2P listeners
        threading.Thread(target=self.loop.run, daemon=True).start()

        # 1. Register Display1.Listener
        disp_info = Gio.DBusNodeInfo.new_for_xml(LISTENER_XML)
        self.display_p2p = self._register_p2p(
            "/org/qemu/Display1/Console_0", "org.qemu.Display1.Console", "RegisterListener",
            "/org/qemu/Display1/Listener", disp_info.interfaces[0], self._on_display_call,
        )
        log("Registered QEMU Display1.Listener")

        # 2. Register AudioOutListener
        try:
            aud_info = Gio.DBusNodeInfo.new_for_xml(AUDIO_OUT_XML)
            self.audio_p2p = self._register_p2p(
                "/org/qemu/Display1/Audio", "org.qemu.Display1.Audio", "RegisterOutListener",
                "/org/qemu/Display1/AudioOutListener", aud_info.interfaces[0], self._on_audio_call,
            )
            log("Registered QEMU AudioOutListener")
        except Exception as e:
            log(f"AudioOutListener optional note: {e}")

        return True

    def _register_p2p(self, target_path, target_iface, reg_method, obj_path, iface_info, handler):
        s1, s2 = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
        fd_list = Gio.UnixFDList.new()
        fd_idx = fd_list.append(s2.fileno())
        s2.close()

        conn_holder = [None]
        err_holder = [None]

        def client_handshake():
            try:
                gsock = Gio.Socket.new_from_fd(s1.fileno())
                s1.detach()
                gconn = gsock.connection_factory_create_connection()
                c = Gio.DBusConnection.new_sync(
                    gconn, None,
                    Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT
                    | Gio.DBusConnectionFlags.DELAY_MESSAGE_PROCESSING,
                    None, None,
                )
                c.register_object(obj_path, iface_info, handler, None, None)
                c.start_message_processing()
                conn_holder[0] = c
            except Exception as e:
                err_holder[0] = e

        t = threading.Thread(target=client_handshake, daemon=True)
        t.start()
        time.sleep(0.02)
        self.bus.call_with_unix_fd_list_sync(
            "org.qemu", target_path, target_iface, reg_method,
            GLib.Variant("(h)", (fd_idx,)), None,
            Gio.DBusCallFlags.NONE, 5000, fd_list, None,
        )
        t.join(timeout=5)
        if err_holder[0]:
            raise err_holder[0]
        return conn_holder[0]

    def _on_display_call(self, conn, sender, obj_path, iface, method, params, inv):
        if method == "ScanoutDMABUF":
            fd_list = inv.get_message().get_unix_fd_list()
            idx, w, h, stride, fourcc, mod, y0_top = params.unpack()
            # GUnixFDList.get() ALREADY returns a freshly dup()'d owned fd — never call os.dup() again!
            owned_fd = fd_list.get(idx) if fd_list else -1
            with self.scanout_lock:
                if self.dmabuf_pending is not None and self.dmabuf_pending[0] >= 0:
                    try:
                        os.close(self.dmabuf_pending[0])
                    except OSError:
                        pass
                self.dmabuf_pending = (owned_fd, int(w), int(h), int(stride), int(fourcc), int(mod), 1 if y0_top else 0)
                self.scanout_kind = "dmabuf"
                self.width = int(w)
                self.height = int(h)
                self.last_dirty_ts = time.monotonic()
            self.dirty_ev.set()
        elif method == "UpdateDMABUF":
            self.last_dirty_ts = time.monotonic()
            self.dirty_ev.set()
        elif method == "Scanout":
            w, h, stride, _fmt = params.get_child_value(0).get_uint32(), params.get_child_value(1).get_uint32(), params.get_child_value(2).get_uint32(), params.get_child_value(3).get_uint32()
            data = params.get_child_value(4).get_data_as_bytes().get_data()
            with self.scanout_lock:
                self.scanout_kind = "sw"
                self.width = int(w)
                self.height = int(h)
                self.sw_stride = int(stride)
                self.sw_fb = bytearray(data)
                self.last_dirty_ts = time.monotonic()
            self.dirty_ev.set()
        elif method == "Update":
            x = params.get_child_value(0).get_int32()
            y = params.get_child_value(1).get_int32()
            w = params.get_child_value(2).get_int32()
            h = params.get_child_value(3).get_int32()
            stride = params.get_child_value(4).get_uint32()
            data = params.get_child_value(6).get_data_as_bytes().get_data()
            with self.scanout_lock:
                if self.scanout_kind == "sw" and self.sw_fb is not None:
                    fb = self.sw_fb
                    dst_s = self.sw_stride
                    row_bytes = w * 4
                    for r in range(h):
                        so = r * stride
                        do = (y + r) * dst_s + x * 4
                        if do + row_bytes <= len(fb) and so + row_bytes <= len(data):
                            fb[do:do + row_bytes] = data[so:so + row_bytes]
                    self.last_dirty_ts = time.monotonic()
            self.dirty_ev.set()
        inv.return_value(None)

    def _on_audio_call(self, conn, sender, obj_path, iface, method, params, inv):
        if method == "Init":
            sid, bits, is_signed, is_float, freq, nch, bpf, bps, be = params.unpack()
            self.audio_streams[sid] = (int(freq), int(nch), int(bits))
            pkt = struct.pack(">BIBBB", PKT_AUDIO_CONFIG, int(freq), int(nch), int(bits), 0)[:7]
            self.last_audio_config = pkt
            self.send_packet(pkt)
            log(f"Audio stream init: {freq}Hz {nch}ch {bits}bit (signed={is_signed}, float={is_float}, be={be})")
        elif method == "Fini":
            sid = params.unpack()[0]
            self.audio_streams.pop(sid, None)
        elif method == "Write":
            if self.active_clients > 0:
                data = params.get_child_value(1).get_data_as_bytes().get_data()
                # Skip all-zero silence buffers (saves ~175 KB/s & WebAudio churn when TV is quiet)
                if data and data.count(0) < len(data):
                    self.send_packet(bytes([PKT_AUDIO_PCM]) + data)
        inv.return_value(None)

    def _restart_encoder(self, w, h, pix_fmt):
        self._stop_encoder()
        # Even dimensions required for 4:2:0 H.264
        w = w & ~1
        h = h & ~1
        if w < 64 or h < 64:
            return
        self.ff_w = w
        self.ff_h = h
        self.ff_pix = pix_fmt

        if self.encoder_kind == "vaapi" and pix_fmt == "nv12":
            cmd = [
                "ffmpeg", "-hide_banner", "-loglevel", "error", "-threads", "2",
                "-init_hw_device", f"vaapi=va:{self.render_node}",
                "-f", "rawvideo", "-pix_fmt", "nv12", "-s", f"{w}x{h}", "-r", "60",
                "-i", "pipe:0",
                "-vf", "hwupload",
                "-c:v", "h264_vaapi",
                "-profile:v", "high",
                "-rc_mode", "CQP", "-qp", "24",
                "-bf", "0", "-g", "30",
                "-bsf:v", "h264_metadata=aud=insert,dump_extra=freq=keyframe",
                "-flush_packets", "1",
                "-f", "h264", "pipe:1",
            ]
            hw_flag = 1
            log(f"Starting hardware VA-API H.264 encoder ({w}x{h} @ 60fps, {self.render_node})")
        elif self.encoder_kind == "nvenc":
            cmd = [
                "ffmpeg", "-hide_banner", "-loglevel", "error", "-threads", "2",
                "-f", "rawvideo", "-pix_fmt", pix_fmt, "-s", f"{w}x{h}", "-r", "60",
                "-i", "pipe:0",
                "-c:v", "h264_nvenc", "-preset", "p1", "-tune", "ull",
                "-rc", "constqp", "-qp", "24",
                "-bf", "0", "-g", "30", "-aud", "1",
                "-bsf:v", "dump_extra=freq=keyframe",
                "-flush_packets", "1",
                "-f", "h264", "pipe:1",
            ]
            hw_flag = 1
            log(f"Starting hardware NVENC H.264 encoder ({w}x{h} @ 60fps)")
        else:
            cmd = [
                "ffmpeg", "-hide_banner", "-loglevel", "error", "-threads", "2",
                "-f", "rawvideo", "-pix_fmt", pix_fmt, "-s", f"{w}x{h}", "-r", "60",
                "-i", "pipe:0",
                "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency",
                "-pix_fmt", "yuv420p", "-crf", "24",
                "-bf", "0", "-g", "30",
                "-x264-params", "aud=1:repeat-headers=1",
                "-flush_packets", "1",
                "-f", "h264", "pipe:1",
            ]
            hw_flag = 0
            log(f"Starting software x264 ultrafast encoder ({w}x{h} @ 60fps, in={pix_fmt})")

        proc = subprocess.Popen(
            cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0,
        )
        self.ff_proc = proc
        self.ff_reader_thread = threading.Thread(
            target=self._h264_reader_loop, args=(proc, w, h, hw_flag), daemon=True,
        )
        self.ff_reader_thread.start()
        threading.Thread(target=self._ff_stderr_loop, args=(proc,), daemon=True).start()

    def _ff_stderr_loop(self, proc):
        for line in proc.stderr:
            s = line.decode("utf-8", "replace").strip()
            if s:
                log(f"ffmpeg: {s}")

    def _stop_encoder(self):
        proc = self.ff_proc
        self.ff_proc = None
        if proc:
            try:
                proc.stdin.close()
            except Exception:
                pass
            try:
                proc.terminate()
                proc.wait(timeout=1.5)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass

    def _h264_reader_loop(self, proc, w, h, hw_flag):
        AUD = b"\x00\x00\x00\x01\x09"
        buf = bytearray()
        cached_sps = None
        cached_pps = None
        sent_codec = None

        def emit_au(au: bytes):
            nonlocal cached_sps, cached_pps, sent_codec
            if len(au) < 6:
                return
            has_idr, sps, pps = scan_nalu_types(au)
            if sps:
                cached_sps = sps
                # Extract RFC 6381 codec string avc1.PPCCLL from SPS
                sc_len = 4 if sps.startswith(b"\x00\x00\x00\x01") else 3
                if len(sps) >= sc_len + 4:
                    codec = f"avc1.{sps[sc_len + 1]:02x}{sps[sc_len + 2]:02x}{sps[sc_len + 3]:02x}"
                    if codec != sent_codec:
                        sent_codec = codec
                        cb = codec.encode("ascii")
                        cfg = struct.pack(">BHHHBB", PKT_VIDEO_CONFIG, w, h, 60, hw_flag, len(cb)) + cb
                        self.last_video_config = cfg
                        self.send_packet(cfg)
                        log(f"H.264 stream active: {w}x{h} {codec} (hw={hw_flag})")
            if pps:
                cached_pps = pps
            if not sent_codec:
                return
            # Ensure every keyframe carries SPS+PPS for instant mid-stream WebCodecs join
            out_au = au
            if has_idr and (not sps or not pps) and cached_sps and cached_pps:
                out_au = cached_sps + cached_pps + au
            ts_ms = int((time.monotonic() - self.t0) * 1000) & 0xFFFFFFFF
            flags = 1 if has_idr else 0
            pkt = struct.pack(">BBI", PKT_VIDEO_FRAME, flags, ts_ms) + out_au
            self.send_packet(pkt)

        fd = proc.stdout.fileno()
        while not self.stop_ev.is_set():
            try:
                chunk = os.read(fd, 65536)
            except OSError:
                break
            if not chunk:
                break
            buf.extend(chunk)
            # Split complete Access Units delimited by AUD (00 00 00 01 09)
            first = buf.find(AUD)
            if first < 0:
                continue
            if first > 0:
                del buf[:first]
            while True:
                nxt = buf.find(AUD, 5)
                if nxt < 0:
                    break
                au = bytes(buf[:nxt])
                del buf[:nxt]
                emit_au(au)

    def _capture_loop(self):
        # Initialize EGL/GLES DMA-BUF context on THIS dedicated thread (EGL contexts are thread-local!)
        if self.lib and self.render_node:
            self.gpu_ctx = self.lib.dmabuf_init(self.render_node.encode("utf-8"))
            if self.gpu_ctx:
                log(f"GPU DMA-BUF -> NV12 converter initialized on {self.render_node}")
            else:
                log("WARNING: dmabuf_init failed")

        nv12_buf = None
        nv12_cap = 0
        last_frame_ts = 0.0
        flush_sent = True

        while not self.stop_ev.is_set():
            # When no browser tab is actively watching, wait lazily without burning GPU/encoder cycles
            if self.active_clients <= 0:
                self.dirty_ev.wait(timeout=0.25)
                self.dirty_ev.clear()
                # Still import & close any latest pending DMA-BUF fd so we never leak or hold stale fds
                with self.scanout_lock:
                    pending = self.dmabuf_pending
                    self.dmabuf_pending = None
                if pending is not None and self.gpu_ctx:
                    fd, pw, ph, stride, fourcc, mod, y0_top = pending
                    try:
                        self.lib.dmabuf_set_scanout(self.gpu_ctx, fd, pw, ph, stride, fourcc, mod, y0_top)
                    finally:
                        if fd >= 0:
                            try:
                                os.close(fd)
                            except OSError:
                                pass
                elif pending is not None and pending[0] >= 0:
                    try:
                        os.close(pending[0])
                    except OSError:
                        pass
                continue

            triggered = self.dirty_ev.wait(timeout=0.04)
            if self.stop_ev.is_set():
                break

            now = time.monotonic()
            if triggered:
                self.dirty_ev.clear()
                flush_sent = False
            else:
                # Idle flush: push 1 duplicate frame 40ms after last update so VA-API flushes its final frame
                if flush_sent or (now - self.last_dirty_ts) < 0.035 or self.ff_proc is None:
                    continue
                flush_sent = True

            # Pace to target FPS (60 or 30, with slight headroom so we never miss VSync)
            min_interval = 1.0 / (self.target_fps + 1.5)
            dt = now - last_frame_ts
            if dt < min_interval and triggered:
                time.sleep(min_interval - dt)
            last_frame_ts = time.monotonic()

            with self.scanout_lock:
                kind = self.scanout_kind
                w = self.width
                h = self.height
                pending = self.dmabuf_pending
                self.dmabuf_pending = None
                sw_fb = bytes(self.sw_fb) if (kind == "sw" and self.sw_fb is not None) else None
                sw_stride = self.sw_stride

            if kind == "dmabuf" and self.gpu_ctx:
                if pending is not None:
                    fd, pw, ph, stride, fourcc, mod, y0_top = pending
                    sig = (pw, ph, stride, fourcc, mod, y0_top)
                    if sig != self.last_dmabuf_sig:
                        self.last_dmabuf_sig = sig
                        fcc = fourcc.to_bytes(4, "little").decode("ascii", "replace")
                        log(f"ScanoutDMABUF {pw}x{ph} stride={stride} fourcc={fcc} mod=0x{mod:x} y0_top={y0_top}")
                    try:
                        rc = self.lib.dmabuf_set_scanout(self.gpu_ctx, fd, pw, ph, stride, fourcc, mod, y0_top)
                    finally:
                        # Close fd immediately after EGL imports it (EGL/Mesa holds its own GEM ref)
                        if fd >= 0:
                            try:
                                os.close(fd)
                            except OSError:
                                pass
                    if rc != 0:
                        log(f"dmabuf_set_scanout failed rc={rc}")
                        continue
                    ow, oh = pw & ~1, ph & ~1
                    if ow != self.ff_w or oh != self.ff_h or self.ff_pix != "nv12":
                        self._restart_encoder(ow, oh, "nv12")
                if not self.ff_proc:
                    ow, oh = w & ~1, h & ~1
                    if ow >= 64 and oh >= 64:
                        self._restart_encoder(ow, oh, "nv12")
                    else:
                        continue
                need = (self.ff_w * self.ff_h * 3) // 2
                if need != nv12_cap:
                    nv12_buf = (ctypes.c_ubyte * need)()
                    nv12_cap = need
                n = self.lib.dmabuf_read_nv12(self.gpu_ctx, nv12_buf)
                if n == need and self.ff_proc and self.ff_proc.stdin:
                    try:
                        self.ff_proc.stdin.write(memoryview(nv12_buf))
                    except (BrokenPipeError, OSError):
                        pass

            elif kind == "sw" and sw_fb is not None and w >= 64 and h >= 64:
                ow, oh = w & ~1, h & ~1
                if ow != self.ff_w or oh != self.ff_h or self.ff_pix != "bgr0":
                    self._restart_encoder(ow, oh, "bgr0")
                if self.ff_proc and self.ff_proc.stdin:
                    try:
                        if sw_stride == ow * 4 and len(sw_fb) >= ow * oh * 4:
                            self.ff_proc.stdin.write(memoryview(sw_fb)[:ow * oh * 4])
                        else:
                            out = bytearray(ow * oh * 4)
                            row_b = ow * 4
                            for r in range(oh):
                                out[r * row_b:(r + 1) * row_b] = sw_fb[r * sw_stride:r * sw_stride + row_b]
                            self.ff_proc.stdin.write(out)
                    except (BrokenPipeError, OSError):
                        pass

        self._stop_encoder()
        with self.scanout_lock:
            if self.dmabuf_pending is not None and self.dmabuf_pending[0] >= 0:
                try:
                    os.close(self.dmabuf_pending[0])
                except OSError:
                    pass
                self.dmabuf_pending = None
        if self.gpu_ctx and self.lib:
            self.lib.dmabuf_destroy(self.gpu_ctx)
            self.gpu_ctx = None

    def run(self):
        self._start_socket_server()
        if not self._connect_qemu_dbus():
            return 1
        cap = threading.Thread(target=self._capture_loop, daemon=True)
        cap.start()
        try:
            while not self.stop_ev.is_set():
                time.sleep(0.2)
        except KeyboardInterrupt:
            pass
        finally:
            self.stop_ev.set()
            self.dirty_ev.set()
            self.loop.quit()
            cap.join(timeout=3)
            if os.path.exists(self.args.media_sock):
                try:
                    os.unlink(self.args.media_sock)
                except OSError:
                    pass
        return 0


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--dbus-sock", required=True)
    p.add_argument("--media-sock", required=True)
    p.add_argument("--render-node", default="")
    p.add_argument("--lib", default="")
    p.add_argument("--mode", default="vaapi", choices=["vaapi", "sw"])
    args = p.parse_args()

    bridge = MediaBridge(args)
    def handle_sig(signum, frame):
        bridge.stop_ev.set()
        bridge.dirty_ev.set()
    signal.signal(signal.SIGTERM, handle_sig)
    signal.signal(signal.SIGINT, handle_sig)
    sys.exit(bridge.run())


if __name__ == "__main__":
    main()
