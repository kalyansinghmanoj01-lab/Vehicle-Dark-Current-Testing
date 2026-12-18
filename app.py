"""Local hardware bridge for Vehicle Dark Current Analysis.

Windows host: CANoe 19 SP4 COM + Vector XL Driver + Fluke 289 IR/USB serial.
All CAN listeners are opened in listen-only mode; this service never transmits CAN frames.
"""
from __future__ import annotations

import argparse
import base64
import csv
import datetime as dt
import hmac
import io
import json
import os
import queue
import re
import secrets
import socket
import sys
import threading
import time
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlparse

try:
    import can  # type: ignore
except Exception:  # optional until CANoe/Vector are attached
    can = None
try:
    import cantools  # type: ignore
except Exception:
    cantools = None
try:
    import serial  # type: ignore
    from serial.tools import list_ports  # type: ignore
except Exception:
    serial = None
    list_ports = None


APP_DIR = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parents[1]))
TOKEN = os.environ.get("VDA_BRIDGE_TOKEN") or secrets.token_urlsafe(24)
MAX_UPLOAD = 128 * 1024 * 1024
NM_PATTERN = re.compile(r"network.?management|(?:^|[_\W])(?:NM|CANNM|COMNM)(?:[_\W]|$)", re.I)
NM_SIGNAL_PATTERN = re.compile(r"network.?management|(?:^|[_\W])(?:NM|NMT|CANNM|COMNM)(?:[_\W]|$)|(?:^|[_\W])NM(?=[A-Za-z])", re.I)
VOLTAGE_PATTERN = re.compile(r"(vbat|vbatt|batt.*volt|volt.*batt|battery.*volt|volt.*battery|supply.*volt|volt.*supply|system.*volt|vehicle.*volt)", re.I)
CURRENT_PATTERN = re.compile(r"current|curr|ampere|amps?", re.I)


def _is_nm_message(message: Any) -> bool:
    return bool(NM_PATTERN.search(message.name or "") or
                any(NM_SIGNAL_PATTERN.search(signal.name or "") for signal in message.signals))


def _channel_defaults() -> list[dict[str, Any]]:
    names = ["E-CAN", "M-CAN", "P-CAN", "Chassis CAN", "ADAS CAN", "Body CAN", "Gateway CAN", "Battery CAN"]
    return [
        {"index": i, "name": f"CAN {i + 1}", "network_name": names[i], "physical": i,
         "bitrate": 500000, "data_bitrate": 2000000, "fd": True, "enabled": True, "dbc_name": "", "dbc_text": "", "voltage_signal": ""}
        for i in range(8)
    ]


def _new_live_channel() -> dict[str, Any]:
    return {"frames": deque(), "rx_total": 0, "last_rx": 0.0, "last_nm": {}, "active_controllers": [],
            "nm_state": "unknown", "load_pct": None, "frames_per_second": 0.0, "voltage_v": None,
            "current_signals": [], "errors": 0, "db": None, "dbc_error": "", "enabled": True}


class CanoeWorker:
    """Keep all CANoe COM calls on one initialized COM apartment/thread."""
    def __init__(self) -> None:
        self.tasks: queue.Queue = queue.Queue()
        self.app = None
        self.version = ""
        self.connected = False
        self.running = False
        self.error = ""
        self.thread = threading.Thread(target=self._loop, daemon=True, name="CANoe-COM")
        self.thread.start()

    def _loop(self) -> None:
        try:
            import pythoncom  # type: ignore
            pythoncom.CoInitialize()
        except Exception:
            pythoncom = None
        try:
            while True:
                fn, event, result = self.tasks.get()
                try:
                    result["value"] = fn()
                except Exception as exc:  # return COM error to API caller
                    result["error"] = str(exc)
                finally:
                    event.set()
        finally:
            if pythoncom:
                pythoncom.CoUninitialize()

    def call(self, fn, timeout: float = 20.0):
        event, result = threading.Event(), {}
        self.tasks.put((fn, event, result))
        if not event.wait(timeout):
            raise TimeoutError("CANoe COM request timed out")
        if "error" in result:
            raise RuntimeError(result["error"])
        return result.get("value")

    def connect(self, config_path: str = "") -> dict[str, Any]:
        def work():
            if sys.platform != "win32":
                raise RuntimeError("CANoe COM is available on the Windows bridge host only")
            import win32com.client  # type: ignore
            try:
                app = win32com.client.GetActiveObject("CANoe.Application")
            except Exception:
                app = win32com.client.Dispatch("CANoe.Application")
            if config_path:
                app.Open(config_path)
            ver = app.Version
            major = getattr(ver, "major", getattr(ver, "Major", "?"))
            minor = getattr(ver, "minor", getattr(ver, "Minor", "?"))
            build = getattr(ver, "build", getattr(ver, "Build", "?"))
            version = f"{major}.{minor} build {build}"
            running = bool(app.Measurement.Running)
            self.app, self.version, self.connected, self.running, self.error = app, version, True, running, ""
            return {"connected": True, "version": version, "running": running}
        try:
            return self.call(work)
        except Exception as exc:
            self.error = str(exc)
            self.connected = False
            raise

    def start(self) -> dict[str, Any]:
        def work():
            if not self.app:
                raise RuntimeError("Connect to CANoe before starting a measurement")
            self.app.Measurement.Start()
            self.running = True
            return {"running": True}
        return self.call(work)

    def stop(self) -> dict[str, Any]:
        def work():
            if self.app and bool(self.app.Measurement.Running):
                self.app.Measurement.Stop()
            self.running = False
            return {"running": False}
        return self.call(work)

    def snapshot(self) -> dict[str, Any]:
        def work():
            if self.app:
                self.running = bool(self.app.Measurement.Running)
            return {"connected": self.connected, "version": self.version, "running": self.running, "error": self.error}
        try:
            return self.call(work, timeout=3)
        except Exception:
            return {"connected": self.connected, "version": self.version, "running": self.running, "error": self.error}


class Runtime:
    def __init__(self) -> None:
        self.lock = threading.RLock()
        self.config: dict[str, Any] = {"vector_app_name": "VDA_DarkCurrent", "timeout_ms": 5000, "channels": _channel_defaults()}
        self.live = [_new_live_channel() for _ in range(8)]
        self.canoe = CanoeWorker()
        self.vector_buses: dict[int, Any] = {}
        self.vector_threads: list[threading.Thread] = []
        self.vector_connected = False
        self.vector_error = ""
        self.fluke = None
        self.fluke_port = ""
        self.fluke_thread: threading.Thread | None = None
        self.fluke_connected = False
        self.fluke_error = ""
        self.current_ma: float | None = None
        self.host_name = socket.gethostname()
        self._load_dbc(self.config["channels"])

    def configure(self, incoming: dict[str, Any]) -> None:
        with self.lock:
            if incoming.get("vector_app_name"):
                self.config["vector_app_name"] = str(incoming["vector_app_name"])
            self.config["timeout_ms"] = max(500, min(120000, int(incoming.get("timeout_ms", self.config["timeout_ms"]))))
            channels = incoming.get("channels")
            if isinstance(channels, list):
                old = {int(c.get("index", i)): c for i, c in enumerate(self.config["channels"])}
                normalized = []
                for i, c in enumerate(channels[:8]):
                    index = int(c.get("index", i))
                    prev = old.get(index, _channel_defaults()[index])
                    merged = {**prev, **c, "index": index}
                    normalized.append(merged)
                while len(normalized) < 8:
                    normalized.append(_channel_defaults()[len(normalized)])
                self.config["channels"] = normalized
                for c in normalized:
                    self.live[int(c["index"])]["enabled"] = bool(c.get("enabled", True))
                self._load_dbc(normalized)

    def _load_dbc(self, channels: list[dict[str, Any]]) -> None:
        for c in channels:
            index = int(c.get("index", 0))
            if not 0 <= index < 8:
                continue
            text = c.get("dbc_text", "")
            if not text or cantools is None:
                self.live[index]["db"] = None
                self.live[index]["dbc_error"] = "DBC not loaded" if not text else "cantools is not installed"
                self.live[index]["nm_state"] = "unknown"
                continue
            try:
                self.live[index]["db"] = cantools.database.load_string(text, database_format="dbc")
                self.live[index]["dbc_error"] = ""
                has_nm = any(_is_nm_message(m) for m in self.live[index]["db"].messages)
                self.live[index]["nm_state"] = "sleep" if has_nm else "unknown"
            except Exception as exc:
                self.live[index]["db"] = None
                self.live[index]["dbc_error"] = str(exc)
                self.live[index]["nm_state"] = "unknown"

    def discover_vector(self) -> list[dict[str, Any]]:
        if sys.platform != "win32" or can is None:
            return []
        try:
            from can.interfaces.vector import get_channel_configs  # type: ignore
            configs = get_channel_configs()
            return [{"name": x.name, "serial": x.serial_number, "article": x.article_number,
                     "hw_type": int(x.hw_type), "hw_index": x.hw_index, "hw_channel": x.hw_channel,
                     "channel_index": x.channel_index, "bus_capabilities": int(x.channel_bus_capabilities)} for x in configs]
        except Exception as exc:
            self.vector_error = str(exc)
            return []

    def connect_vector(self, channels: list[dict[str, Any]] | None = None, app_name: str = "VDA_DarkCurrent") -> dict[str, Any]:
        if sys.platform != "win32":
            raise RuntimeError("Vector XL live CAN reception runs on the Windows PC with CANoe and Vector drivers")
        if can is None:
            raise RuntimeError("python-can is missing; install the desktop requirements on the Windows host")
        self.disconnect_vector()
        config_channels = channels or self.config["channels"]
        physical = self.discover_vector()
        enabled = [c for c in config_channels if c.get("enabled", True)]
        if len(physical) < len(enabled):
            raise RuntimeError(f"Vector XL reports {len(physical)} channels; {len(enabled)} enabled CAN channels are assigned. Check both VN1630/VN1640 units and their transceivers.")
        try:
            from can.interfaces.vector import VectorBus  # type: ignore
            for c in enabled:
                app_channel = int(c.get("index", 0))
                physical_index = int(c.get("physical", app_channel))
                if physical_index >= len(physical):
                    raise RuntimeError(f"{c.get('name', app_channel)} maps to Vector channel {physical_index + 1}, but only {len(physical)} channels were found")
                hw = physical[physical_index]
                # Create an XL application-channel mapping for this dashboard listener.
                VectorBus.set_application_config(app_name, app_channel, hw["hw_type"], hw["hw_index"], hw["hw_channel"])
            # Set this before starting the readers so their receive loops do not exit
            # during the small startup window before all eight buses are opened.
            self.vector_connected = True
            for c in enabled:
                idx = int(c.get("index", 0))
                bus = can.Bus(interface="vector", channel=idx, app_name=app_name, listen_only=True,
                              receive_own_messages=False, fd=bool(c.get("fd", True)),
                              bitrate=int(c.get("bitrate", 500000)),
                              data_bitrate=int(c.get("data_bitrate", 2000000)))
                self.vector_buses[idx] = bus
                thread = threading.Thread(target=self._receive_loop, args=(idx, bus), daemon=True, name=f"Vector-CAN-{idx + 1}")
                thread.start()
                self.vector_threads.append(thread)
            self.vector_error = ""
            return {"connected": True, "channels": len(enabled), "physical_channels": len(physical), "app_name": app_name}
        except Exception as exc:
            self.disconnect_vector()
            self.vector_error = str(exc)
            raise

    def _receive_loop(self, index: int, bus: Any) -> None:
        while self.vector_connected and index in self.vector_buses:
            try:
                msg = bus.recv(timeout=0.25)
                if msg is not None:
                    self._process_frame(index, msg.arbitration_id, bytes(msg.data), float(msg.timestamp),
                                        bool(msg.is_extended_id), bool(getattr(msg, "is_fd", False)))
            except Exception as exc:
                with self.lock:
                    self.live[index]["errors"] += 1
                    self.vector_error = str(exc)
                time.sleep(0.2)

    def _process_frame(self, index: int, arbitration_id: int, data: bytes, timestamp: float,
                       extended: bool = False, is_fd: bool = False) -> None:
        now = time.time()
        with self.lock:
            channel = self.live[index]
            channel["frames"].append((now, arbitration_id, len(data), extended, is_fd))
            while channel["frames"] and now - channel["frames"][0][0] > 5.0:
                channel["frames"].popleft()
            channel["rx_total"] += 1
            channel["last_rx"] = now
            cfg = self.config["channels"][index]
            db = channel.get("db")
            if db is not None:
                try:
                    definition = db.get_message_by_frame_id(arbitration_id)
                    if definition and _is_nm_message(definition):
                        channel["last_nm"][definition.senders[0] if definition.senders else definition.name] = {"time": now, "message": definition.name, "id": arbitration_id}
                    if definition:
                        decoded = db.decode_message(arbitration_id, data, decode_choices=False, scaling=True)
                        for signal in definition.signals:
                            value = decoded.get(signal.name)
                            if value is None:
                                continue
                            selected_voltage = str(cfg.get("voltage_signal", "")).strip()
                            if (selected_voltage and signal.name.lower() == selected_voltage.lower()) or VOLTAGE_PATTERN.search(signal.name):
                                v = float(value)
                                unit = (signal.unit or "").lower()
                                if unit in {"mv", "millivolt", "millivolts"} or "mv" in signal.name.lower():
                                    v /= 1000.0
                                channel["voltage_v"] = v
                            if CURRENT_PATTERN.search(signal.name):
                                channel["current_signals"] = [{"name": signal.name, "value": float(value), "unit": signal.unit or ""}]
                except Exception:
                    pass
            elapsed = max(0.1, min(5.0, now - channel["frames"][0][0])) if channel["frames"] else 1.0
            channel["frames_per_second"] = len(channel["frames"]) / elapsed
            bits = sum((67 if ext else 47) + dlc * 8 + int(((67 if ext else 47) + dlc * 8) / 5) for _, _, dlc, ext, _ in channel["frames"])
            bitrate = max(10000, int(cfg.get("bitrate", 500000)))
            # Approximate frame-time utilization from the passive RX window. The UI marks this as estimated.
            channel["load_pct"] = min(100.0, bits / bitrate / elapsed * 100.0)
            timeout = int(self.config.get("timeout_ms", 5000)) / 1000.0
            channel["active_controllers"] = [{"name": name, "message": record["message"], "id": record["id"],
                                              "age": f"{now - record['time']:.1f} s"}
                                             for name, record in channel["last_nm"].items() if now - record["time"] <= timeout]
            if not db or not any(_is_nm_message(m) for m in db.messages):
                channel["nm_state"] = "unknown"
            else:
                channel["nm_state"] = "awake" if channel["active_controllers"] else "sleep"

    def disconnect_vector(self) -> None:
        self.vector_connected = False
        buses, self.vector_buses = list(self.vector_buses.values()), {}
        for bus in buses:
            try: bus.shutdown()
            except Exception: pass
        self.vector_threads = []

    def connect_fluke(self, port: str) -> dict[str, Any]:
        if serial is None:
            raise RuntimeError("pyserial is not installed; install the desktop requirements")
        self.disconnect_fluke()
        if not port:
            raise RuntimeError("Select the Fluke 289 IR-USB COM port")
        try:
            self.fluke = serial.Serial(port=port, baudrate=115200, bytesize=8, parity="N", stopbits=1, timeout=0.6, xonxoff=False, rtscts=False, dsrdtr=False)
            self.fluke.reset_input_buffer()
            self.fluke.write(b"ID\r")
            ack = self.fluke.read_until(b"\r").decode("ascii", "ignore").strip()
            identity = self.fluke.read_until(b"\r").decode("ascii", "ignore").strip()
            if not identity.upper().startswith("FLUKE"):
                raise RuntimeError(f"Fluke ID query returned {ack!r} {identity!r}; check the IR-USB cable and meter mode")
            self.fluke_port, self.fluke_connected, self.fluke_error = port, True, ""
            self.fluke_thread = threading.Thread(target=self._fluke_loop, daemon=True, name="Fluke-289")
            self.fluke_thread.start()
            return {"connected": True, "port": port, "identity": identity}
        except Exception as exc:
            self.fluke_error = str(exc)
            self.disconnect_fluke()
            raise

    def _fluke_loop(self) -> None:
        while self.fluke_connected and self.fluke:
            try:
                with self.lock:
                    meter = self.fluke
                meter.write(b"QM\r")
                ack = meter.read_until(b"\r").decode("ascii", "ignore").strip()
                reading = meter.read_until(b"\r").decode("ascii", "ignore").strip()
                fields = [x.strip() for x in reading.split(",")]
                if ack == "0" and len(fields) >= 4:
                    value, unit, status = float(fields[0]), fields[1].upper(), fields[2].upper()
                    if status == "NORMAL" and unit in {"ADC", "AAC", "A", "AAC_PLUS_DC"}:
                        self.current_ma = value * 1000.0
                        self.fluke_error = ""
                    elif status != "NORMAL":
                        self.current_ma = None
                        self.fluke_error = f"Fluke measurement state: {status}"
                    else:
                        self.current_ma = None
                        self.fluke_error = f"Fluke primary display is {unit}; set it to a current range to read mA"
                else:
                    self.current_ma = None
                    self.fluke_error = f"Fluke QM response: {ack} {reading}"
            except Exception as exc:
                self.current_ma = None
                self.fluke_error = str(exc)
                self.fluke_connected = False
            time.sleep(0.5)

    def disconnect_fluke(self) -> None:
        self.fluke_connected = False
        if self.fluke:
            try: self.fluke.close()
            except Exception: pass
        self.fluke = None
        self.current_ma = None

    def state_snapshot(self) -> dict[str, Any]:
        canoe = self.canoe.snapshot()
        now = time.time()
        with self.lock:
            channels = []
            online = 0
            for c in self.config["channels"]:
                i = int(c["index"]); live = self.live[i]
                if c.get("enabled") and now - live["last_rx"] <= 2.0:
                    online += 1
                timeout = int(self.config.get("timeout_ms", 5000)) / 1000.0
                recent_nm = [{"name": name, "message": record["message"], "id": record["id"],
                              "age": f"{now - record['time']:.1f} s"}
                             for name, record in live["last_nm"].items() if now - record["time"] <= timeout]
                has_nm_map = bool(live["db"] and any(_is_nm_message(m) for m in live["db"].messages))
                nm_state = ("awake" if recent_nm else "sleep") if has_nm_map and live["rx_total"] else "unknown"
                channels.append({"index": i, "name": c.get("name"), "network_name": c.get("network_name"),
                                 "load_pct": live["load_pct"], "load_is_estimate": True,
                                 "frames_per_second": live["frames_per_second"], "rx_total": live["rx_total"],
                                 "nm_state": nm_state, "active_controllers": recent_nm,
                                 "voltage_v": live["voltage_v"], "current_signals": live["current_signals"],
                                 "dbc_name": c.get("dbc_name"), "dbc_error": live["dbc_error"],
                                 "enabled": bool(c.get("enabled")), "last_rx_age_s": None if not live["last_rx"] else round(now-live["last_rx"], 2)})
            return {"host_name": self.host_name, "canoe": canoe,
                    "vector": {"connected": self.vector_connected, "error": self.vector_error, "physical_channels": len(self.discover_vector()) if sys.platform == "win32" else 0},
                    "fluke": {"connected": self.fluke_connected, "port": self.fluke_port, "error": self.fluke_error},
                    "current_ma": self.current_ma, "channels": channels, "online_channels": online,
                    "timeout_ms": self.config.get("timeout_ms", 5000)}

    def ports(self) -> list[dict[str, Any]]:
        if list_ports is None:
            return []
        try:
            return [{"device": p.device, "description": p.description, "vid": p.vid, "pid": p.pid} for p in list_ports.comports()]
        except Exception:
            return []

    def connect_all(self, body: dict[str, Any]) -> dict[str, Any]:
        if body.get("channels"):
            update = {**self.config, "channels": [{**self.config["channels"][i], **c, "index": i} for i, c in enumerate(body["channels"][:8])], "vector_app_name": body.get("vector_app_name", self.config["vector_app_name"])}
            self.configure(update)
        canoe_result, vector_result, fluke_result = {}, {}, {}
        try: canoe_result = self.canoe.connect(str(body.get("canoe_config", "")))
        except Exception as exc: canoe_result = {"connected": False, "error": str(exc)}
        try: vector_result = self.connect_vector(self.config["channels"], self.config["vector_app_name"])
        except Exception as exc: vector_result = {"connected": False, "error": str(exc)}
        if body.get("fluke_port"):
            try: fluke_result = self.connect_fluke(str(body["fluke_port"]))
            except Exception as exc: fluke_result = {"connected": False, "error": str(exc)}
        return {"canoe_connected": canoe_result.get("connected", False), "canoe_version": canoe_result.get("version", ""),
                "vector_connected": vector_result.get("connected", False), "vector_channels": vector_result.get("channels", 0),
                "fluke_connected": fluke_result.get("connected", False), "errors": [x.get("error") for x in (canoe_result, vector_result, fluke_result) if x.get("error")]}

    def parse_log(self, filename: str, raw: bytes, channel_specs: list[dict[str, Any]]) -> list[dict[str, Any]]:
        if len(raw) > MAX_UPLOAD:
            raise ValueError("Log exceeds the 128 MB analysis limit")
        if cantools is None or can is None:
            raise RuntimeError("Missing offline decoder dependencies: install cantools and python-can in the bridge environment to decode CANoe logs")
        specs = {int(c.get("index", i)): c for i, c in enumerate(channel_specs)}
        databases = {}
        for idx, c in specs.items():
            if c.get("dbc_text"):
                databases[idx] = cantools.database.load_string(c["dbc_text"], database_format="dbc")
        ext = Path(filename).suffix.lower()
        frames: list[dict[str, Any]] = []
        if ext == ".csv":
            text = raw.decode("utf-8-sig", "replace")
            reader = csv.DictReader(io.StringIO(text))
            for row in reader:
                channel = self._map_log_channel(row.get("bus") or row.get("channel") or row.get("network") or "", specs)
                can_id = self._parse_can_id(row.get("can_id") or row.get("id") or row.get("arbitration_id") or "")
                timestamp = self._parse_timestamp(row.get("timestamp") or row.get("time") or "")
                frames.append(self._decoded_log_frame(channel, can_id, timestamp, row.get("data", ""), databases,
                                                       row.get("controller") or row.get("sender") or "", row.get("message") or "",
                                                       str(specs.get(channel, {}).get("voltage_signal", ""))))
        else:
            if can is None:
                raise RuntimeError("python-can is required to read ASC/BLF/MF4 logs; install the bridge requirements first")
            stream = io.BytesIO(raw)
            if ext == ".blf": reader = can.BLFReader(stream)
            elif ext == ".asc": reader = can.ASCReader(stream)
            elif ext == ".mf4":
                reader = getattr(can, "MF4Reader", None)
                if reader is None: raise RuntimeError("MF4 support requires an installed python-can/asammdf version")
                reader = reader(stream)
            else: raise ValueError(f"Unsupported log type: {ext}")
            for msg in reader:
                raw_channel = getattr(msg, "channel", "")
                # python-can's BLFReader exposes the Vector channel as a zero-based index.
                # Preserve that index so BLF CAN 1/2/3 map to dashboard channels 1/2/3.
                if ext == ".blf" and isinstance(raw_channel, int) and 0 <= raw_channel < 8:
                    channel = raw_channel
                else:
                    channel = self._map_log_channel(raw_channel, specs)
                frames.append(self._decoded_log_frame(channel, int(msg.arbitration_id), float(msg.timestamp), bytes(msg.data).hex(), databases, "", "",
                                                       str(specs.get(channel, {}).get("voltage_signal", ""))))
        return frames

    @staticmethod
    def _parse_can_id(value: Any) -> int:
        s = str(value).strip()
        try: return int(s, 16) if s.lower().startswith("0x") else int(s, 10)
        except Exception: return 0

    @staticmethod
    def _parse_timestamp(value: Any) -> float:
        s = str(value).strip()
        if not s: return time.time()
        try: return float(s) if re.fullmatch(r"\d+(\.\d+)?", s) else dt.datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()
        except Exception: return time.time()

    @staticmethod
    def _map_log_channel(value: Any, specs: dict[int, dict[str, Any]]) -> int:
        s = str(value).strip()
        match = re.search(r"(?:CAN|Channel|CH)[ _-]?(\d+)", s, re.I)
        if match:
            one_based = int(match.group(1)) - 1
            return one_based if one_based in specs else max(0, one_based)
        try:
            n = int(s)
            if n == 0: return 0
            if 1 <= n <= 8: return n - 1
        except Exception: pass
        for index, c in specs.items():
            if str(c.get("network_name", "")).lower() == s.lower(): return index
        enabled = [i for i, c in specs.items() if c.get("enabled", True)]
        return enabled[0] if len(enabled) == 1 else 0

    def _decoded_log_frame(self, channel: int, can_id: int, timestamp: float, data_hex: str,
                           databases: dict[int, Any], sender: str = "", message_name: str = "",
                           voltage_signal: str = "") -> dict[str, Any]:
        channel = max(0, min(7, int(channel)))
        db = databases.get(channel); decoded = {}; nm = False
        definition = None
        if db:
            try:
                definition = db.get_message_by_frame_id(can_id)
                if definition:
                    message_name = message_name or definition.name
                    sender = sender or (definition.senders[0] if definition.senders else "")
                    nm = _is_nm_message(definition)
                    payload = bytes.fromhex(re.sub(r"[^0-9a-fA-F]", "", data_hex)) if data_hex else bytes(definition.length)
                    decoded = db.decode_message(can_id, payload, decode_choices=False, scaling=True)
            except Exception:
                pass
        voltage = next((float(v) for k,v in decoded.items() if (voltage_signal and k.lower() == voltage_signal.lower()) or VOLTAGE_PATTERN.search(k)), None)
        currents = []
        if definition:
            signal_units = {signal.name: signal.unit or "" for signal in definition.signals}
            if voltage is not None:
                voltage_key = next((k for k in decoded if (voltage_signal and k.lower() == voltage_signal.lower()) or VOLTAGE_PATTERN.search(k)), "")
                if voltage_key and signal_units.get(voltage_key, "").lower() in {"mv", "millivolt", "millivolts"}:
                    voltage /= 1000.0
            currents = [{"name": k, "value": float(v), "unit": signal_units.get(k, "")} for k,v in decoded.items() if CURRENT_PATTERN.search(k)]
        return {"channel": channel, "id": can_id, "time": timestamp, "timeMs": timestamp * 1000,
                "sender": sender, "messageName": message_name, "messageNm": nm, "voltage": voltage,
                "currentSignals": currents}


RUNTIME = Runtime()


class Handler(BaseHTTPRequestHandler):
    server_version = "VDA-Bridge/2.0"
    def log_message(self, fmt, *args):
        print(f"[{self.log_date_time_string()}] {self.address_string()} {fmt % args}")

    def _cors(self) -> None:
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Max-Age", "600")
        if self.headers.get("Access-Control-Request-Private-Network", "").lower() == "true":
            self.send_header("Access-Control-Allow-Private-Network", "true")

    def _json(self, data: dict[str, Any], status: int = 200) -> None:
        body = json.dumps(data, ensure_ascii=False, default=str).encode("utf-8")
        self.send_response(status); self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body))); self._cors(); self.end_headers(); self.wfile.write(body)

    def _authorized(self) -> bool:
        supplied = self.headers.get("Authorization", "")
        token = supplied[7:] if supplied.lower().startswith("bearer ") else ""
        return bool(token) and hmac.compare_digest(token, TOKEN)

    def _body(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length", "0"))
        if length > MAX_UPLOAD * 2:
            raise ValueError("Request body exceeds the upload limit")
        raw = self.rfile.read(length) if length else b"{}"
        return json.loads(raw.decode("utf-8"))

    def do_OPTIONS(self):
        self.send_response(204); self._cors(); self.end_headers()

    def do_GET(self):
        path = urlparse(self.path).path
        if path == "/api/health":
            physical = len(RUNTIME.discover_vector()) if sys.platform == "win32" else 0
            self._json({"ok": True, "host_name": RUNTIME.host_name, "platform": sys.platform,
                        "canoe_version": RUNTIME.canoe.version if RUNTIME.canoe.connected else "",
                        "vector_channels": physical, "fluke_connected": RUNTIME.fluke_connected})
            return
        if path == "/api/local-token":
            if self.client_address[0] not in {"127.0.0.1", "::1"}:
                self._json({"error": "Local pairing is only available on the Windows host. Copy the bridge token from its console."}, 403); return
            self._json({"token": TOKEN}); return
        if path == "/" or path in {"/index.html", "/v2.js", "/v2.css", "/pptx.js"}:
            filename = "index.html" if path == "/" else path.lstrip("/")
            target = APP_DIR / filename
            if not target.is_file(): self._json({"error": "Application asset not found"}, 404); return
            body = target.read_bytes(); mime = "text/html; charset=utf-8" if filename.endswith(".html") else "text/javascript; charset=utf-8" if filename.endswith(".js") else "text/css; charset=utf-8"
            self.send_response(200); self.send_header("Content-Type", mime); self.send_header("Content-Length", str(len(body))); self._cors(); self.end_headers(); self.wfile.write(body); return
        if not self._authorized(): self._json({"error": "Missing or invalid bridge token"}, 401); return
        if path == "/api/state": self._json(RUNTIME.state_snapshot()); return
        if path == "/api/ports": self._json({"ports": RUNTIME.ports()}); return
        if path == "/api/vector/channels": self._json({"channels": RUNTIME.discover_vector()}); return
        self._json({"error": "Not found"}, 404)

    def do_POST(self):
        path = urlparse(self.path).path
        if not self._authorized(): self._json({"error": "Missing or invalid bridge token"}, 401); return
        try:
            body = self._body()
            if path == "/api/config":
                RUNTIME.configure(body); self._json({"ok": True}); return
            if path == "/api/connect":
                self._json(RUNTIME.connect_all(body)); return
            if path == "/api/disconnect":
                RUNTIME.disconnect_vector(); RUNTIME.disconnect_fluke(); self._json({"ok": True}); return
            if path == "/api/start": self._json(RUNTIME.canoe.start()); return
            if path == "/api/stop": self._json(RUNTIME.canoe.stop()); return
            if path == "/api/analyze-log":
                encoded = body.get("data_b64", "")
                if len(encoded) > MAX_UPLOAD * 2: raise ValueError("Log exceeds the analysis size limit")
                raw = base64.b64decode(encoded, validate=False)
                frames = RUNTIME.parse_log(str(body.get("filename", "trace.asc")), raw, body.get("channels", RUNTIME.config["channels"]))
                self._json({"filename": body.get("filename", ""), "frames": frames, "count": len(frames)}); return
            self._json({"error": "Not found"}, 404)
        except Exception as exc:
            self._json({"error": str(exc)}, 400)


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def start_server(host: str | None = None, port: int | None = None) -> Server:
    bind_host = host or os.environ.get("VDA_BIND_HOST", "0.0.0.0")
    bind_port = int(port or os.environ.get("VDA_PORT", "8765"))
    server = Server((bind_host, bind_port), Handler)
    print(f"Vehicle Dark Current Analysis bridge: http://{bind_host}:{bind_port}")
    print(f"Windows pairing token: {TOKEN}")
    if sys.platform != "win32":
        print("CANoe COM and Vector XL live receive require the Windows PC host; offline analysis is available here.")
    thread = threading.Thread(target=server.serve_forever, daemon=True, name="VDA-HTTP")
    thread.start()
    return server


def main() -> None:
    parser = argparse.ArgumentParser(description="Vehicle Dark Current Analysis local bridge")
    parser.add_argument("--host", default=None, help="Bind address (default 0.0.0.0 for trusted LAN pairing)")
    parser.add_argument("--port", type=int, default=None)
    args = parser.parse_args()
    server = start_server(args.host, args.port)
    try:
        while True: time.sleep(3600)
    except KeyboardInterrupt:
        RUNTIME.disconnect_vector(); RUNTIME.disconnect_fluke(); server.shutdown()


if __name__ == "__main__":
    main()
