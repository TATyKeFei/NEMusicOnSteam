import sys

def make_handler(service, BaseHTTPRequestHandler, CLIENT_GONE_ERRORS, json, time, GLib):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def reply(self, code, payload):
            body = b"" if code == 204 else json.dumps(payload).encode("utf-8")
            try:
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Access-Control-Allow-Origin", "*")
                self.send_header("Access-Control-Allow-Headers", "X-NEMusic-Token, Content-Type")
                self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
                self.send_header("Access-Control-Allow-Private-Network", "true")
                self.send_header("Access-Control-Max-Age", "600")
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(body)
            except CLIENT_GONE_ERRORS:
                # /commands 的长轮询经常在调用方已经离开后才返回（页面刷新、
                # HMR、fetch 被中断）。让连接安静地关掉，而不是抛出一堆回溯。
                self.close_connection = True

        def do_OPTIONS(self):
            self.reply(204, {})

        def authorized(self):
            if self.headers.get("X-NEMusic-Token") != service.token:
                self.reply(403, {"error": "forbidden"})
                return False
            return True

        def read_payload(self):
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if length < 0 or length > 65536:
                    raise ValueError("invalid length")
                payload = json.loads(self.rfile.read(length))
                if not isinstance(payload, dict):
                    raise ValueError("invalid payload")
                return payload
            except (ValueError, json.JSONDecodeError):
                return None

        def do_GET(self):
            if not self.authorized():
                return
            if self.path in ("/recognition", "/recognition/engine"):
                with service.lock:
                    service.last_seen = time.monotonic()
                try:
                    payload = {"source": service.recognition.engine()} if self.path.endswith("/engine") else service.recognition.snapshot()
                    self.reply(200, payload)
                except Exception as error:
                    self.reply(502, {"error": "识曲引擎加载失败：" + str(error)})
                return
            if self.path in ("/commands", "/commands?wait=1"):
                with service.command_ready:
                    service.last_seen = time.monotonic()
                    if self.path == "/commands?wait=1":
                        service.command_ready.wait_for(lambda: bool(service.commands), timeout=10)
                    commands, service.commands = service.commands, []
                self.reply(200, commands)
                return
            if self.path == "/download":
                with service.lock:
                    service.last_seen = time.monotonic()
                self.reply(200, service.download_snapshot())
                return
            self.reply(404, {})

        def do_POST(self):
            if not self.authorized():
                return
            if self.path in ("/recognition/start", "/recognition/match", "/recognition/cancel"):
                payload = self.read_payload()
                if payload is None:
                    self.reply(400, {"error": "无效请求"})
                    return
                with service.lock:
                    service.last_seen = time.monotonic()
                try:
                    if self.path.endswith("/start"):
                        self.reply(202, {"id": service.recognition.start(payload.get("source"))})
                    elif not isinstance(payload.get("id"), str) or not payload["id"]:
                        self.reply(400, {"error": "缺少识曲任务编号"})
                    elif self.path.endswith("/match"):
                        service.recognition.submit(payload["id"], payload.get("fingerprint"))
                        self.reply(202, {})
                    else:
                        service.recognition.cancel(payload["id"])
                        self.reply(200, {})
                except ValueError as error:
                    self.reply(400, {"error": str(error)})
                return
            if self.path == "/shutdown":
                self.reply(200, {})
                GLib.idle_add(service.loop.quit)
                return
            if self.path == "/download/cancel":
                payload = self.read_payload()
                if payload is None or not isinstance(payload.get("id"), str):
                    self.reply(400, {"error": "缺少下载任务编号"})
                    return
                self.reply(200, {"cancelled": service.cancel_download(payload["id"])})
                return
            if self.path == "/download":
                payload = self.read_payload()
                if payload is None:
                    self.reply(400, {})
                    return
                try:
                    job = service.start_download(payload.get("url"), payload.get("filename"), payload.get("directory"), payload.get("type"), payload)
                except ValueError as error:
                    self.reply(400, {"error": str(error)})
                    return
                if job is None:
                    self.reply(409, {"error": "已有下载任务在进行"})
                    return
                self.reply(202, {"started": True, "skipped": bool(job.get("skipped")), "path": job.get("path", "")})
                return
            if self.path != "/state":
                self.reply(404, {})
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if length < 0 or length > 65536:
                    raise ValueError("invalid length")
                state = json.loads(self.rfile.read(length))
                if not isinstance(state, dict):
                    raise ValueError("invalid state")
            except (ValueError, json.JSONDecodeError):
                self.reply(400, {})
                return
            with service.lock:
                previous = service.state
                incoming = state
                state = dict(previous)
                state.update(incoming)
                # 通知渠道由前端选择；"steam"/"none" 时不能再叠加这里发的桌面通知。
                if incoming.get("notify") in ("system", "steam", "none"):
                    service.notify_mode = incoming["notify"]
                if incoming.get("volume") is None:
                    state["volume"] = previous.get("volume")
                now = time.monotonic()
                state["position"], seeked = service.track_position(previous, state, now)
                service.state = state
                service.last_seen = now
                if seeked:
                    GLib.idle_add(service.emit_seeked, int(state["position"] * 1000000))
                if state.get("active") and state.get("playbackStatus") == "Playing" and state.get("title"):
                    track = (state.get("trackId"), state.get("title"), state.get("artist"))
                    if track != service.last_notified_track:
                        service.last_notified_track = track
                        if service.notify_mode == "system":
                            GLib.idle_add(service.notify_track, str(state["title"]), str(state.get("artist") or "未知歌手"), str(state.get("artUrl") or ""))
            changed = []
            if any(previous.get(key) != state.get(key) for key in ("active", "playbackStatus")):
                changed.append("PlaybackStatus")
            if any(previous.get(key) != state.get(key) for key in ("active", "title", "artist", "album", "artUrl", "trackId", "duration", "lyrics")):
                changed.append("Metadata")
            if previous.get("active") != state.get("active"):
                changed.extend(("CanPlay", "CanPause", "CanControl"))
            if any(previous.get(key) != state.get(key) for key in ("active", "canGoNext")):
                changed.append("CanGoNext")
            if any(previous.get(key) != state.get(key) for key in ("active", "canGoPrevious")):
                changed.append("CanGoPrevious")
            if any(previous.get(key) != state.get(key) for key in ("active", "canSeek")):
                changed.append("CanSeek")
            if previous.get("volume") != state.get("volume"):
                changed.append("Volume")
            for property_name, state_key in (("LoopStatus", "loopStatus"), ("Shuffle", "shuffle"), ("Rate", "rate")):
                if previous.get(state_key) != state.get(state_key):
                    changed.append(property_name)
            if state.get("active"):
                changed.append("Position")
            if changed:
                GLib.idle_add(service.emit_changed, changed)
            self.reply(200, {})

    return Handler
