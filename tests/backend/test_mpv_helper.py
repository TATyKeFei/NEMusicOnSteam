import json
import os
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch

from mpv_helper import MpvProcess, MpvService, STANDARD_PATH
from audio_source import audio_headers


class MpvHostEnvironmentTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = self.temporary.name
        os.makedirs(os.path.join(self.root, "usr/bin"))
        os.makedirs(os.path.join(self.root, "usr/lib/girepository-1.0"))
        patcher = patch("mpv_helper.HOST_ROOT", self.root)
        patcher.start()
        self.addCleanup(patcher.stop)

    def executable(self, name):
        path = os.path.join(self.root, "usr/bin", name)
        with open(path, "w", encoding="utf-8") as handle:
            handle.write("#!/bin/sh\n")
        os.chmod(path, 0o755)
        return path

    def test_finds_mpv_from_the_host_mount(self):
        expected = self.executable("mpv")
        self.assertEqual(MpvProcess.find_executable(), expected)

    def test_child_environment_prefers_host_tools_and_libraries(self):
        expected_path = self.executable("ffmpeg")
        environment = MpvProcess.clean_environment()
        self.assertEqual(environment["PATH"], os.path.dirname(expected_path) + ":" + STANDARD_PATH)
        self.assertEqual(environment["LD_LIBRARY_PATH"], os.path.join(self.root, "usr/lib"))
        self.assertEqual(environment["GI_TYPELIB_PATH"], os.path.join(self.root, "usr/lib/girepository-1.0"))

class MpvShutdownTests(unittest.TestCase):
    def process(self):
        process = MpvProcess.__new__(MpvProcess)
        process.process = Mock()
        process.process.poll.return_value = None
        process.command = Mock()
        process.socket_path = "/unused/mpv.sock"
        process.log_handle = Mock()
        return process

    def test_process_is_closed_through_ipc_before_signalling(self):
        process = self.process()
        process.close()
        process.command.assert_called_once_with("quit")
        process.process.wait.assert_called_once_with(timeout=1)
        process.process.terminate.assert_not_called()
        process.log_handle.close.assert_called_once()

    def test_unreachable_process_falls_back_to_termination(self):
        process = self.process()
        process.command.side_effect = ConnectionRefusedError()
        process.close()
        process.process.terminate.assert_called_once()


class MpvIpcTests(unittest.TestCase):
    def process(self):
        process = MpvProcess.__new__(MpvProcess)
        process.socket_path = "/unused/mpv.sock"
        process.lock = threading.Lock()
        process.request_id = 0
        process.connection = None
        process.receive_buffer = b""
        process.clock_lock = threading.Lock()
        process.clock_state = {}
        process.clock_stop = threading.Event()
        process.clock_thread = None
        return process

    def test_reuses_the_connection_and_routes_responses_by_request_id(self):
        process = self.process()
        connection = Mock()
        def respond(payload):
            request = json.loads(payload)
            event = {"event": "property-change", "name": "path", "data": "song"}
            response = {"request_id": request["request_id"], "error": "success", "data": request["command"][-1]}
            connection.recv.return_value = (json.dumps(event) + "\n" + json.dumps(response) + "\n").encode()
        connection.sendall.side_effect = respond
        with patch("mpv_helper.socket.socket", return_value=connection) as socket_factory:
            self.assertEqual(process.command("get_property", "path"), "path")
            self.assertEqual(process.command("get_property", "time-pos"), "time-pos")
        self.assertEqual(socket_factory.call_count, 1)
        connection.connect.assert_called_once()

    def test_lost_response_drops_the_connection_without_replaying_a_command(self):
        process = self.process()
        broken, replacement = Mock(), Mock()
        broken.recv.return_value = b""
        replacement.recv.return_value = b'{"request_id":2,"error":"success","data":true}\n'
        with patch("mpv_helper.socket.socket", side_effect=[broken, replacement]):
            with self.assertRaises(RuntimeError):
                process.command("cycle", "pause")
            self.assertIsNone(process.connection)
            self.assertTrue(process.command("get_property", "pause"))
        broken.sendall.assert_called_once()
        broken.close.assert_called_once()

    def test_observer_updates_clock_without_polling_or_opening_more_connections(self):
        process = self.process()
        raw = (b'{"event":"property-change","name":"path","data":"fifo"}\n'
               b'{"event":"property-change","name":"time-pos","data":12.5}\n')
        connection = Mock()
        def receive(_size):
            process.clock_stop.set()
            return raw
        connection.recv.side_effect = receive
        connection.__enter__ = Mock(return_value=connection)
        connection.__exit__ = Mock(return_value=False)
        with patch("mpv_helper.socket.socket", return_value=connection) as factory:
            process.watch_clock()
        self.assertEqual(factory.call_count, 1)
        messages = [json.loads(call.args[0]) for call in connection.sendall.call_args_list]
        self.assertEqual([item["command"] for item in messages], [
            ["observe_property", 1, "path"], ["observe_property", 2, "time-pos"],
        ])

    def test_mixer_clock_reads_cached_position_without_requesting_properties(self):
        process = self.process()
        process.clock_state = {"path": "fifo", "time-pos": 12.5}
        process.clock_thread = Mock()
        with patch.object(process, "command") as command, patch("mpv_helper.socket.socket") as factory:
            for _ in range(200):
                self.assertEqual(process.playback_clock("fifo"), 12.5)
            self.assertEqual(process.playback_clock("old-fifo"), 0)
        command.assert_not_called()
        factory.assert_not_called()


class MpvPlaybackTests(unittest.TestCase):
    def test_local_playback_resolves_manifest_and_resets_http_headers(self):
        with patch("mpv_helper.find_downloaded_song", return_value="/music/song.flac"):
            self.service.load({"url": "local:123", "title": "歌曲", "localTrack": {"directory": "/music", "songId": 123, "quality": 999}})
        self.service.mpv.command.assert_any_call("loadfile", "/music/song.flac", "replace")
        self.service.mpv.command.assert_any_call("set_property", "http-header-fields", [])

    def test_missing_local_file_is_not_forwarded_to_mpv(self):
        with patch("mpv_helper.find_downloaded_song", return_value=None), self.assertRaises(ValueError):
            self.service.load({"url": "file:///etc/passwd", "title": "歌曲", "localTrack": {"songId": 123}})
        self.service.mpv.command.assert_not_called()

    def setUp(self):
        self.properties = {"path": "https://audio.example/song.mp3", "volume": 0}
        self.service = MpvService.__new__(MpvService)
        self.service.lock = threading.Lock()
        self.service.operations = threading.RLock()
        self.service.closed = threading.Event()
        self.service.rate = 1.0
        self.service.mixer = None
        self.service.track = {"title": "歌曲", "trackId": "1"}
        self.service.mpv = Mock()
        self.service.mpv.property.side_effect = lambda name, fallback=None: self.properties.get(name, fallback)

    def test_zero_volume_is_preserved(self):
        self.assertEqual(self.service.snapshot()["volume"], 0.0)

    def test_pcm_eof_waits_for_current_fifo_and_audio_output_to_finish(self):
        self.service.mixer = Mock(fifo="new-pcm", identifier="new", finished=True)
        self.service.mixer.view.return_value = {
            "payload": {"trackId": "1", "duration": 100}, "position": 99.7, "handoffId": "",
            "handoffFrom": "", "queuedTrackId": "", "error": "", "playbackError": "",
        }
        self.properties.update({"path": "old-pcm", "pause": True, "eof-reached": True})
        self.assertNotEqual(self.service.snapshot()["playbackStatus"], "Stopped")
        self.properties.update({"path": "new-pcm", "pause": False})
        self.assertEqual(self.service.snapshot()["playbackStatus"], "Playing")
        self.properties["pause"] = True
        self.assertEqual(self.service.snapshot()["playbackStatus"], "Stopped")
        self.assertEqual(self.service.snapshot()["playbackError"], "")
        self.service.mixer.finished = False
        self.assertTrue(self.service.snapshot()["playbackError"])

    def test_nonzero_volume_is_normalized(self):
        self.properties["volume"] = 25
        self.assertEqual(self.service.snapshot()["volume"], 0.25)

    def test_missing_volume_uses_default(self):
        del self.properties["volume"]
        self.assertEqual(self.service.snapshot()["volume"], 1.0)

    def test_none_volume_uses_default(self):
        self.properties["volume"] = None
        self.assertEqual(self.service.snapshot()["volume"], 1.0)

    def test_load_resets_source_headers_between_tracks(self):
        self.service.load({"url": "https://cn-example.bilivideo.com/audio.m4a", "title": "歌曲"})
        self.service.mpv.command.assert_any_call("set_property", "http-header-fields", ["User-Agent: okhttp/3.4.1", "Referer: https://www.bilibili.com/"])
        self.service.mpv.command.reset_mock()
        self.service.load({"url": "https://music.126.net/song.mp3", "title": "歌曲"})
        self.service.mpv.command.assert_any_call("set_property", "http-header-fields", ["User-Agent: NEMusicOnSteam", "Referer: https://music.163.com/"])

    def test_source_headers_require_a_real_domain_boundary(self):
        for url in ("https://bilivideo.com.evil.example/song.m4a", "https://notbilivideo.com/song.m4a"):
            self.assertEqual(audio_headers(url)["Referer"], "https://music.163.com/")

    def test_load_preserves_paused_playback_position_volume_and_rate(self):
        self.service.rate = 1.5
        self.service.load({"url": "https://audio.example/song.mp3", "title": "歌曲", "trackId": "2",
                           "position": 42, "autoplay": False, "volume": 0.25})
        commands = self.service.mpv.command.call_args_list
        self.assertEqual(commands[0].args, ("set_property", "volume", 25.0))
        self.service.mpv.command.assert_any_call("set_property", "speed", 1.5)
        self.service.mpv.command.assert_any_call("loadfile", "https://audio.example/song.mp3", "replace")
        self.service.mpv.set_position.assert_called_once_with(42)
        self.assertEqual(commands[-1].args, ("set_property", "pause", True))
        self.assertEqual(self.service.track["trackId"], "2")

    def test_transport_commands_control_the_current_player(self):
        cases = [
            ({"action": "pause"}, ("set_property", "pause", True)),
            ({"action": "play"}, ("set_property", "pause", False)),
            ({"action": "playpause"}, ("set_property", "pause", True)),
            ({"action": "volume", "value": 0.25}, ("set_property", "volume", 25.0)),
            ({"action": "rate", "value": 1.5}, ("set_property", "speed", 1.5)),
            ({"action": "seek", "value": -2_000_000}, ("seek", -2.0, "relative", "exact")),
            ({"action": "setposition", "value": 30_000_000}, ("set_property", "time-pos", 30.0)),
            ({"action": "loop", "value": "Track"}, ("set_property", "loop-file", "inf")),
            ({"action": "stop"}, ("stop",)),
        ]
        for payload, expected in cases:
            with self.subTest(action=payload["action"]):
                self.service.mpv.command.reset_mock()
                self.assertTrue(self.service.command(payload))
                self.service.mpv.command.assert_called_once_with(*expected)

    def test_stale_cancellation_cannot_restart_a_newer_fade(self):
        self.service.mixer = Mock(identifier="stream", revision=5, lock=threading.RLock())
        with patch.object(self.service, "seek_mixer") as seek:
            result = self.service.prepare({"streamId": "stream", "fromTrackId": "1", "revision": 4})
        self.assertFalse(result["accepted"])
        seek.assert_not_called()
        self.service.mixer.prepare.assert_not_called()


class MpvAnalyzeTests(unittest.TestCase):
    def setUp(self):
        with patch("mpv_helper.MpvProcess"), patch.object(MpvService, "start_http"):
            self.service = MpvService("/tmp/mpv-analyze-test", "token")

    @patch("mpv_helper.track_features")
    @patch("mpv_helper.sample_track")
    def test_analyze_uses_the_cache_and_skips_invalid_items(self, sample, features):
        features.return_value = {"bpm": 120.0, "energy": 0.3, "key": "8B", "keyConfidence": 0.5}
        sample.return_value = object()
        result = self.service.analyze({"tracks": [
            {"trackId": "1", "url": "https://audio.example/1.mp3"},
            {"trackId": "1", "url": "https://audio.example/1.mp3?fresh=1"},
            {"trackId": "2", "url": "not-a-url"},
            {"trackId": "", "url": "https://audio.example/3.mp3"},
            "junk",
        ]})
        # 同曲换 URL 也命中缓存；无效条目直接跳过。
        self.assertEqual(result["tracks"], [{"trackId": "1", "bpm": 120.0, "energy": 0.3,
                                             "key": "8B", "keyConfidence": 0.5}])
        self.assertEqual(sample.call_count, 1)
        self.assertEqual(features.call_count, 1)
        self.assertEqual(sample.call_args[0][2], 18)

    @patch("mpv_helper.track_features")
    @patch("mpv_helper.sample_track")
    def test_analyze_does_not_cache_failed_decodes(self, sample, features):
        sample.return_value = None
        features.return_value = None
        result = self.service.analyze({"tracks": [{"trackId": "9", "url": "https://audio.example/9.mp3"}]})
        self.assertEqual(result, {"tracks": []})
        features.assert_called_once_with(None)
        self.assertEqual(self.service.features, {})

    def test_analyze_rejects_empty_and_oversized_batches(self):
        with self.assertRaises(ValueError):
            self.service.analyze({"tracks": []})
        with self.assertRaises(ValueError):
            self.service.analyze({"tracks": [{"trackId": str(index), "url": "https://audio.example/x.mp3"}
                                             for index in range(9)]})


if __name__ == "__main__":
    unittest.main()

class MpvAudioConfigurationTests(unittest.TestCase):
    setUp = MpvPlaybackTests.setUp
    def test_switching_loudness_removes_the_previous_filter(self):
        self.service.configure({"loudness": "dynamic"})
        self.service.mpv.command.assert_any_call("set_property", "af", "lavfi=[loudnorm=I=-16:TP=-1.5:LRA=11]")
        self.service.configure({"loudness": "replaygain"})
        self.service.mpv.command.assert_any_call("set_property", "replaygain", "track")
        self.assertIn(("set_property", "af", ""), [call.args for call in self.service.mpv.command.call_args_list])
        self.service.configure({"loudness": "off"})
        self.service.mpv.command.assert_any_call("set_property", "replaygain", "no")

    def test_device_disconnection_falls_back_and_reconnection_restores_selection(self):
        device = {"name": "pipewire/headphones", "description": "耳机"}
        self.properties["audio-device-list"] = [device]
        self.service.configure({"audioDevice": device["name"]})
        self.service.mpv.command.assert_any_call("set_property", "audio-device", device["name"])
        self.properties["audio-device-list"] = []
        self.service.device_checked_at = 0
        self.assertIn("已断开", self.service.audio_state()["audioDeviceStatus"])
        self.service.mpv.command.assert_any_call("set_property", "audio-device", "auto")
        self.properties["audio-device-list"] = [device]
        self.service.device_checked_at = 0
        self.assertEqual(self.service.audio_state()["audioDeviceStatus"], "")
        self.assertEqual(self.service.mpv.command.call_args.args, ("set_property", "audio-device", device["name"]))

    def test_rejects_invalid_configuration_before_changing_mpv(self):
        for payload in ({"loudness": "loud"}, {"audioDevice": "bad\nname"}, {"audioDevice": "x" * 513}):
            with self.assertRaises(ValueError):
                self.service.configure(payload)
        self.service.mpv.command.assert_not_called()

    def test_device_disappearing_during_selection_still_falls_back(self):
        self.properties["audio-device-list"] = [{"name": "pipewire/headphones"}]
        def command(_name, key, value):
            if key == "audio-device" and value != "auto":
                raise RuntimeError("device unavailable")
        self.service.mpv.command.side_effect = command
        self.service.configure({"audioDevice": "pipewire/headphones"})
        self.assertEqual(self.service.selected_audio_device, "auto")
        self.assertIn("已回退", self.service.audio_state()["audioDeviceStatus"])
