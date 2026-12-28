import hashlib
import html
import json
import os
import shutil
import sys
import threading
import time
import warnings
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from http.client import HTTPException
from tempfile import TemporaryDirectory
from urllib.request import Request, urlopen
from audio_source import audio_headers
from audio_tags import cover_extension, tag_audio
from download_files import (
    DOWNLOAD_CHUNK, DOWNLOAD_TIMEOUT, MAX_DOWNLOAD_BYTES,
    audio_extension, download_directory, open_unique, sanitize_filename, validate_download_url, recorded_download,
)

from gi.repository import Gio, GLib
from recognition import RecognitionService
from mpris_http import make_handler as make_http_handler
from mpris_notifications import notify_track as notify_track_impl, load_notification_cover as load_notification_cover_impl, finish_notification_cover as finish_notification_cover_impl, send_notification as send_notification_impl, on_notification_sent as on_notification_sent_impl
from mpris_downloads import download_snapshot as download_snapshot_impl, start_download as start_download_impl, cancel_download as cancel_download_impl, run_download as run_download_impl

try:
    import gi
    gi.require_version("GdkPixbuf", "2.0")
    from gi.repository import GdkPixbuf
except (ImportError, ValueError):
    GdkPixbuf = None

warnings.filterwarnings("ignore", message="Gio.DBusConnection.register_object is deprecated")

OBJECT_PATH = "/org/mpris/MediaPlayer2"
BUS_NAME = "org.mpris.MediaPlayer2.NEMusicOnSteam"
POSITION_SEEK_THRESHOLD = 3.5
SEEK_REANCHOR_WINDOW = 3.0
CLIENT_GONE_ERRORS = (BrokenPipeError, ConnectionResetError)


class MprisHttpServer(ThreadingHTTPServer):
    def handle_error(self, request, client_address):
        error = sys.exc_info()[1]
        if isinstance(error, CLIENT_GONE_ERRORS):
            return
        super().handle_error(request, client_address)


INTROSPECTION = """<node>
  <interface name="org.mpris.MediaPlayer2">
    <method name="Raise"/>
    <method name="Quit"/>
    <property name="CanQuit" type="b" access="read"/>
    <property name="CanRaise" type="b" access="read"/>
    <property name="HasTrackList" type="b" access="read"/>
    <property name="Identity" type="s" access="read"/>
    <property name="SupportedUriSchemes" type="as" access="read"/>
    <property name="SupportedMimeTypes" type="as" access="read"/>
  </interface>
  <interface name="org.mpris.MediaPlayer2.Player">
    <method name="Next"/>
    <method name="Previous"/>
    <method name="Pause"/>
    <method name="PlayPause"/>
    <method name="Stop"/>
    <method name="Play"/>
    <method name="Seek"><arg name="Offset" type="x" direction="in"/></method>
    <method name="SetPosition">
      <arg name="TrackId" type="o" direction="in"/>
      <arg name="Position" type="x" direction="in"/>
    </method>
    <signal name="Seeked"><arg name="Position" type="x"/></signal>
    <property name="PlaybackStatus" type="s" access="read"/>
    <property name="Metadata" type="a{sv}" access="read"/>
    <property name="Position" type="x" access="read"/>
    <property name="CanGoNext" type="b" access="read"/>
    <property name="CanGoPrevious" type="b" access="read"/>
    <property name="CanPlay" type="b" access="read"/>
    <property name="CanPause" type="b" access="read"/>
    <property name="CanSeek" type="b" access="read"/>
    <property name="CanControl" type="b" access="read"/>
    <property name="Volume" type="d" access="readwrite"/>
    <property name="LoopStatus" type="s" access="readwrite"/>
    <property name="Shuffle" type="b" access="readwrite"/>
    <property name="Rate" type="d" access="readwrite"/>
  </interface>
</node>"""


class MprisService:
    def __init__(self, runtime_dir, token):
        self.runtime_dir = runtime_dir
        self.token = token
        self.lock = threading.Lock()
        self.command_ready = threading.Condition(self.lock)
        self.state = {}
        self.position_anchor = None
        self.reanchor_position_until = 0.0
        self.commands = []
        self.download = None
        self.recognition = RecognitionService()
        self.notify_mode = "system"
        self.last_seen = time.monotonic()
        self.notification_serial = 0
        self.last_notified_track = None
        self.cover_files = {}
        self.cover_directory = TemporaryDirectory(prefix="covers-", dir=runtime_dir)
        self.loop = GLib.MainLoop()
        self.connection = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        self.node = Gio.DBusNodeInfo.new_for_xml(INTROSPECTION)
        for interface in self.node.interfaces:
            self.connection.register_object(OBJECT_PATH, interface, self.on_method, self.on_property, self.on_set_property)
        self.owner = Gio.bus_own_name_on_connection(self.connection, BUS_NAME, Gio.BusNameOwnerFlags.NONE, None, None)
        self.server = MprisHttpServer(("127.0.0.1", 0), self.make_handler())
        self.server.daemon_threads = True

    def make_handler(self):
        return make_http_handler(self, BaseHTTPRequestHandler, CLIENT_GONE_ERRORS, json, time, GLib)

    def notify_track(self, title, artist, art_url=""):
        return notify_track_impl(self, title, artist, art_url, cover_extension, GLib)

    def load_notification_cover(self, serial, title, artist, art_url):
        return load_notification_cover_impl(self, serial, title, artist, art_url, cover_extension, GLib, urlopen)

    def finish_notification_cover(self, serial, title, artist, art_url, data):
        return finish_notification_cover_impl(self, serial, title, artist, art_url, data, cover_extension, GLib)

    def send_notification(self, title, artist, icon="audio-x-generic"):
        return send_notification_impl(self, title, artist, icon, GLib, GdkPixbuf, Gio)

    def on_notification_sent(self, connection, result, _user_data):
        return on_notification_sent_impl(self, connection, result, _user_data, GLib)

    def queue(self, command):
        with self.command_ready:
            self.commands.append(command)
            self.command_ready.notify()

    def allow_position_reanchor(self):
        with self.lock:
            self.reanchor_position_until = time.monotonic() + SEEK_REANCHOR_WINDOW

    def interpolated_position(self, now, duration=None):
        anchor = self.position_anchor
        position = 0.0 if anchor is None else max(0.0, anchor[1] + max(0.0, now - anchor[2]) * anchor[3])
        if isinstance(duration, (int, float)) and duration > 0:
            position = min(position, float(duration))
        return max(0.0, position)

    def track_position(self, previous, state, now):
        # 页面上报的 Position 是粗粒度的，但每次推送都是一次 PropertiesChanged，
        # 会让 plasma-lyrics 这类客户端把插值重新锚定到拿到的数值上。原样发布粗
        # 粒度采样，就会在两次上报之间把客户端往回拖，表现为歌词倒退到上一句。
        # 因此除非页面确实超前、播放停止、发生了 seek 或刚下发 seek 命令，否则
        # 一律从单调递增的锚点继续推进。
        track = state.get("trackId")
        playing = bool(state.get("active")) and state.get("playbackStatus") == "Playing"
        incoming = max(0.0, float(state.get("position") or 0))
        rate = state.get("rate")
        rate = float(rate) if isinstance(rate, (int, float)) and 0.1 <= float(rate) <= 4 else 1.0
        anchor = self.position_anchor
        duration = state.get("duration")
        same_track = anchor is not None and anchor[0] == track
        expected = self.interpolated_position(now, duration) if same_track else incoming
        drifted = same_track and abs(incoming - expected) > POSITION_SEEK_THRESHOLD
        commanded = same_track and playing and now < self.reanchor_position_until and incoming != anchor[1]
        if not same_track or drifted or not playing or incoming >= expected or commanded:
            self.position_anchor = (track, incoming, now, rate if playing else 0.0)
            self.reanchor_position_until = 0.0
        seeked = drifted and bool(state.get("active")) and bool(previous.get("active"))
        return self.interpolated_position(now, duration), seeked

    def on_method(self, _connection, _sender, _path, interface, method, parameters, invocation):
        if interface == "org.mpris.MediaPlayer2":
            if method == "Raise":
                self.queue({"action": "open"})
        elif method in ("Next", "Previous", "Pause", "PlayPause", "Stop", "Play"):
            self.queue({"action": method.lower()})
        elif method == "Seek":
            self.allow_position_reanchor()
            self.queue({"action": "seek", "value": parameters.unpack()[0]})
        elif method == "SetPosition":
            track_id, position = parameters.unpack()
            with self.lock:
                current = self.metadata(self.state).get("mpris:trackid")
            if current is not None and current.unpack() == track_id:
                self.allow_position_reanchor()
                self.queue({"action": "setposition", "value": position})
        invocation.return_value(None)

    def on_set_property(self, _connection, _sender, _path, interface, name, value):
        if interface != "org.mpris.MediaPlayer2.Player" or name != "Volume":
            if interface != "org.mpris.MediaPlayer2.Player" or name not in ("LoopStatus", "Shuffle", "Rate"):
                return False
        if name == "Volume":
            self.queue({"action": "volume", "value": max(0.0, min(1.0, float(value.unpack())))})
        elif name == "LoopStatus":
            status = str(value.unpack())
            if status not in ("None", "Track", "Playlist"):
                return False
            self.queue({"action": "loop", "value": status})
        elif name == "Shuffle":
            self.queue({"action": "shuffle", "value": bool(value.unpack())})
        else:
            rate = float(value.unpack())
            if rate <= 0 or rate > 4:
                return False
            self.queue({"action": "rate", "value": rate})
        return True

    def metadata(self, state):
        title = str(state.get("title") or "")
        artist = str(state.get("artist") or "")
        album = str(state.get("album") or "")
        art = str(state.get("artUrl") or "")
        if not title:
            return {}
        key = str(state.get("trackId") or title + artist)
        track_id = OBJECT_PATH + "/Track/" + hashlib.sha1(key.encode()).hexdigest()
        result = {
            "mpris:trackid": GLib.Variant("o", track_id),
            "xesam:title": GLib.Variant("s", title),
            "xesam:artist": GLib.Variant("as", [artist] if artist else []),
        }
        if album:
            result["xesam:album"] = GLib.Variant("s", album)
        lyrics = str(state.get("lyrics") or "").strip()
        if lyrics:
            result["xesam:asText"] = GLib.Variant("s", lyrics)
        if art.startswith(("https://", "http://")):
            result["mpris:artUrl"] = GLib.Variant("s", art)
        duration = state.get("duration")
        if isinstance(duration, (int, float)) and duration > 0:
            result["mpris:length"] = GLib.Variant("x", int(duration * 1000000))
        return result

    def on_property(self, _connection, _sender, _path, interface, name):
        with self.lock:
            state = dict(self.state)
        if interface == "org.mpris.MediaPlayer2":
            root = {
                "CanQuit": GLib.Variant("b", False),
                "CanRaise": GLib.Variant("b", True),
                "HasTrackList": GLib.Variant("b", False),
                "Identity": GLib.Variant("s", "网易云音乐 (Steam)"),
                "SupportedUriSchemes": GLib.Variant("as", []),
                "SupportedMimeTypes": GLib.Variant("as", []),
            }
            return root.get(name)
        active = bool(state.get("active"))
        player = {
            "PlaybackStatus": GLib.Variant("s", state.get("playbackStatus") if active else "Stopped"),
            "Metadata": GLib.Variant("a{sv}", self.metadata(state) if active else {}),
            "Position": GLib.Variant("x", int(self.interpolated_position(time.monotonic(), state.get("duration")) * 1000000)),
            "CanGoNext": GLib.Variant("b", active and bool(state.get("canGoNext"))),
            "CanGoPrevious": GLib.Variant("b", active and bool(state.get("canGoPrevious"))),
            "CanPlay": GLib.Variant("b", active),
            "CanPause": GLib.Variant("b", active),
            "CanSeek": GLib.Variant("b", active and bool(state.get("canSeek"))),
            "CanControl": GLib.Variant("b", active),
            "Volume": GLib.Variant("d", max(0.0, min(1.0, float(state.get("volume") if state.get("volume") is not None else 1.0)))),
            "LoopStatus": GLib.Variant("s", state.get("loopStatus") or "None"),
            "Shuffle": GLib.Variant("b", bool(state.get("shuffle"))),
            "Rate": GLib.Variant("d", max(0.1, min(4.0, float(state.get("rate") or 1.0)))),
        }
        return player.get(name)

    def emit_changed(self, names):
        changed = {name: self.on_property(None, None, None, "org.mpris.MediaPlayer2.Player", name) for name in names}
        self.connection.emit_signal(None, OBJECT_PATH, "org.freedesktop.DBus.Properties", "PropertiesChanged", GLib.Variant("(sa{sv}as)", ("org.mpris.MediaPlayer2.Player", changed, [])))
        return False

    def emit_seeked(self, position):
        self.connection.emit_signal(None, OBJECT_PATH, "org.mpris.MediaPlayer2.Player", "Seeked", GLib.Variant("(x)", (position,)))
        return False

    def download_snapshot(self):
        return download_snapshot_impl(self)

    def start_download(self, url, filename, directory, declared, meta=None):
        return start_download_impl(self, url, filename, directory, declared, meta, validate_download_url, download_directory, recorded_download)

    def cancel_download(self, identifier):
        return cancel_download_impl(self, identifier)

    def run_download(self, job, url, destination, filename, declared, meta=None):
        return run_download_impl(
            self, job, url, destination, filename, declared, meta, audio_headers, GLib, urlopen,
            DOWNLOAD_TIMEOUT, DOWNLOAD_CHUNK, MAX_DOWNLOAD_BYTES, audio_extension,
            open_unique, sanitize_filename, tag_audio, recorded_download,
        )

    def check_idle(self):
        self.recognition.expire()
        with self.lock:
            downloading = self.download is not None and self.download.get("active")
            # 前端每 500ms 轮询一次，15s 的阈值意味着 Steam 客户端任何一次卡顿
            # 都会干掉辅助进程并重新启动 python3；这里留出足够的余量。
            expired = time.monotonic() - self.last_seen > 60
        if downloading or self.recognition.active():
            return True
        if expired:
            self.loop.quit()
            return False
        return True

    def run(self):
        thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        thread.start()
        with open(os.path.join(self.runtime_dir, "port"), "w", encoding="ascii") as port_file:
            port_file.write(str(self.server.server_port))
        GLib.timeout_add_seconds(2, self.check_idle)
        try:
            self.loop.run()
        finally:
            self.recognition.cancel()
            self.server.shutdown()
            Gio.bus_unown_name(self.owner)
            self.cover_directory.cleanup()
            # 没有别的东西会删除这个运行目录，所以过去每次插件重载、每次 Steam
            # 启动都会遗留一个。端口文件还在，正是插件判断辅助进程仍存活的依据。
            if os.path.basename(os.path.normpath(self.runtime_dir)).startswith("nemusic-mpris-"):
                shutil.rmtree(self.runtime_dir, ignore_errors=True)


if __name__ == "__main__":
    with open(os.path.join(sys.argv[1], "token"), encoding="ascii") as token_file:
        MprisService(sys.argv[1], token_file.read()).run()
