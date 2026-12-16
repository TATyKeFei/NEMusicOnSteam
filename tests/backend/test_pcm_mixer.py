import array
import math
import os
import shutil
import subprocess
import tempfile
import threading
import time
import unittest
import wave
from unittest.mock import patch

from mpv_helper import MpvProcess, MpvService
from download_files import recorded_download
from pcm_mixer import BLOCK_FRAMES, BUFFER_BLOCKS, FRAME_BYTES, SAMPLE_RATE, Decoder, PcmMixer, blend, energy, floats


def make_audio(path, seconds, frequency=440, silence=0, quiet_after=None):
    samples = array.array("h")
    for frame in range(int(seconds * SAMPLE_RATE)):
        audible = frame >= silence * SAMPLE_RATE and (quiet_after is None or frame < quiet_after * SAMPLE_RATE)
        sample = int(6000 * math.sin(math.tau * frequency * frame / SAMPLE_RATE)) if audible else 0
        samples.extend((sample, sample))
    with wave.open(path, "wb") as handle:
        handle.setnchannels(2)
        handle.setsampwidth(2)
        handle.setframerate(SAMPLE_RATE)
        handle.writeframes(samples.tobytes())


def wait_until(predicate, timeout=5):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.01)
    raise AssertionError("audio operation timed out")


class BlendTests(unittest.TestCase):
    def test_stereo_uses_the_same_gain_and_equal_power(self):
        current = array.array("f", [0.4, -0.4] * 4).tobytes()
        following = array.array("f", [0.2, -0.2] * 4).tobytes()
        samples = floats(blend(current, following, 0.5, 0))
        self.assertAlmostEqual(samples[0], 0.6 / math.sqrt(2), places=6)
        for frame in range(4):
            self.assertEqual(samples[frame * 2], -samples[frame * 2 + 1])

    def test_peak_protection_is_finite_and_below_full_scale(self):
        data = array.array("f", [1, -1] * 16).tobytes()
        result = floats(blend(data, data, 0.5, 0))
        self.assertTrue(all(math.isfinite(sample) and abs(sample) <= 1 for sample in result))
        self.assertGreater(result[0], 0.95)


@unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg is required")
class MixerTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix="nemusic-mixer-test-")
        self.addCleanup(self.directory.cleanup)
        self.first = os.path.join(self.directory.name, "first.wav")
        self.second = os.path.join(self.directory.name, "second.wav")
        make_audio(self.first, 5)
        make_audio(self.second, 8, 660, silence=0.2)
        self.environment = MpvProcess.clean_environment()

    def mixer(self, transition_mode="auto", seconds=3.6, duration=5):
        mixer = PcmMixer(self.directory.name, {"url": self.first, "title": "first", "trackId": "1", "duration": duration,
                                             "transitionMode": transition_mode, "crossfadeSeconds": seconds},
                         "standard", self.environment, lambda: 0)
        self.addCleanup(mixer.close)
        return mixer

    def test_replaygain_is_applied_before_pcm_tags_are_lost(self):
        tagged = os.path.join(self.directory.name, "tagged.flac")
        subprocess.run([shutil.which("ffmpeg"), "-v", "error", "-i", self.first,
                        "-metadata", "REPLAYGAIN_TRACK_GAIN=-6 dB", "-metadata", "REPLAYGAIN_TRACK_PEAK=1", tagged],
                       check=True, env=self.environment, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        levels = []
        for loudness in ("off", "replaygain"):
            decoder = Decoder({"url": tagged, "loudness": loudness}, self.environment)
            try:
                wait_until(lambda: decoder.buffered >= BLOCK_FRAMES or decoder.eof)
                self.assertEqual(decoder.error, "")
                levels.append(energy(decoder.take()))
            finally:
                decoder.close()
        self.assertAlmostEqual(levels[1] / levels[0], 10 ** (-6 / 20), delta=0.02)

    def test_transition_modes_use_energy_or_the_fixed_tail_window(self):
        make_audio(self.first, 5, quiet_after=0.5)
        for mode in ("auto", "crossfade"):
            with self.subTest(mode=mode):
                mixer = self.mixer(mode)
                mixer.prepare({"url": self.second, "trackId": "2", "duration": 8, "fromTrackId": "1", "revision": 1})
                wait_until(lambda: mixer.current.eof and mixer.following.buffered > 4 * SAMPLE_RATE)
                started = None
                for _ in range(110):
                    data = mixer.render()
                    self.assertTrue(data)
                    mixer.rendered += len(data) // FRAME_BYTES
                    if started is None and mixer.fade_progress is not None:
                        started = mixer.rendered / SAMPLE_RATE
                    if len(mixer.events) > 1:
                        break
                self.assertIsNotNone(started)
                # 自动衔接可在低音量尾段提前接入，渐变过渡等待最后 3.6 秒。
                self.assertAlmostEqual(started, 0.7 if mode == "auto" else 1.4, delta=0.06)
                self.assertEqual(len(mixer.events), 2)
                boundary = mixer.events[1][0] / SAMPLE_RATE
                self.assertAlmostEqual(boundary, 4.25 if mode == "auto" else 5, delta=0.1)
                self.assertEqual(mixer.view(boundary)["payload"]["transitionMode"], mode)
                mixer.close()

    def test_crossfade_short_next_track_preserves_the_outgoing_tail(self):
        make_audio(self.second, 1.2, 660)
        mixer = self.mixer("crossfade")
        mixer.prepare({"url": self.second, "trackId": "2", "duration": 1.2, "fromTrackId": "1", "revision": 1})
        wait_until(lambda: mixer.current.eof and mixer.following.eof)
        for _ in range(110):
            data = mixer.render()
            self.assertTrue(data)
            mixer.rendered += len(data) // FRAME_BYTES
            if len(mixer.events) > 1:
                break
        self.assertEqual(len(mixer.events), 2)
        boundary = mixer.events[1][0] / SAMPLE_RATE
        self.assertAlmostEqual(boundary, 5, delta=0.1)
        self.assertAlmostEqual(mixer.view(boundary)["position"], 0.6, delta=0.1)

    def test_no_transition_keeps_both_full_tracks_without_overlap_or_intro_skipping(self):
        mixer = self.mixer("none")
        mixer.prepare({"url": self.second, "trackId": "2", "duration": 8, "fromTrackId": "1", "revision": 1})
        wait_until(lambda: mixer.current.eof and mixer.following.buffered > 4 * SAMPLE_RATE)
        audio = bytearray()
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            data = mixer.render()
            if data is None:
                time.sleep(0.001)
                continue
            if not data:
                break
            audio.extend(data)
            mixer.rendered += len(data) // FRAME_BYTES
        else:
            self.fail("mixer did not finish")
        boundary = mixer.events[1][0]
        self.assertEqual(boundary, 5 * SAMPLE_RATE)
        self.assertEqual(len(audio) // FRAME_BYTES, 13 * SAMPLE_RATE)
        self.assertEqual(mixer.view(5)["position"], 0)
        self.assertEqual(energy(audio[boundary * FRAME_BYTES:(boundary + BLOCK_FRAMES) * FRAME_BYTES]), 0)

    def test_interrupted_audio_drains_without_handing_off_to_the_preload(self):
        for failure in ("short", "error"):
            with self.subTest(failure=failure):
                mixer = self.mixer("none", duration=45 if failure == "short" else 5)
                mixer.prepare({"url": self.second, "trackId": "2", "duration": 8, "fromTrackId": "1", "revision": 1})
                wait_until(lambda: mixer.current.eof and mixer.following.buffered)
                if failure == "error":
                    mixer.current.error = "ffmpeg 音频管道中断"
                for _ in range(100):
                    mixer.rendered += len(mixer.render()) // FRAME_BYTES
                self.assertEqual(mixer.rendered, 5 * SAMPLE_RATE)
                self.assertEqual(len(mixer.render()), 0)
                view = mixer.view(5)
                self.assertEqual(view["payload"]["trackId"], "1")
                self.assertEqual(view["payload"]["duration"], 45 if failure == "short" else 5)
                self.assertEqual(view["handoffId"], "")
                self.assertTrue(view["playbackError"])
                mixer.close()

    def test_end_check_accounts_for_seek_offset_and_small_duration_differences(self):
        decoder = Decoder({"url": self.first, "position": 4, "duration": 7, "transitionMode": "none"}, self.environment)
        self.addCleanup(decoder.close)
        wait_until(lambda: decoder.eof)
        self.assertEqual(decoder.error, "")
        self.assertEqual(decoder.buffered, SAMPLE_RATE)

    def test_alternate_recording_can_be_shorter_than_the_catalog_version(self):
        decoder = Decoder({"url": self.first, "duration": 45, "transitionMode": "none", "source": "unblock"}, self.environment)
        self.addCleanup(decoder.close)
        wait_until(lambda: decoder.eof)
        self.assertEqual(decoder.error, "")

    def test_crossfade_duration_accepts_one_and_twelve_seconds(self):
        make_audio(self.first, 14)
        make_audio(self.second, 28, 660)
        for seconds in (1, 12):
            with self.subTest(seconds=seconds):
                mixer = self.mixer("crossfade", seconds=seconds, duration=14)
                mixer.prepare({"url": self.second, "trackId": "2", "duration": 28, "fromTrackId": "1", "revision": 1})
                wait_until(lambda: mixer.current.buffered >= 6 * SAMPLE_RATE and mixer.following.buffered >= 6 * SAMPLE_RATE)
                started = None
                deadline = time.monotonic() + 10
                while len(mixer.events) < 2 and time.monotonic() < deadline:
                    data = mixer.render()
                    if data is None:
                        time.sleep(0.001)
                        continue
                    self.assertTrue(data)
                    mixer.rendered += len(data) // FRAME_BYTES
                    if started is None and mixer.fade_progress is not None:
                        started = mixer.rendered / SAMPLE_RATE
                self.assertIsNotNone(started)
                self.assertAlmostEqual(started, 14 - seconds, delta=0.1)
                self.assertEqual(len(mixer.events), 2)
                self.assertAlmostEqual(mixer.events[1][0] / SAMPLE_RATE, 14, delta=0.1)
                self.assertEqual(mixer.view(14)["payload"]["crossfadeSeconds"], seconds)
                mixer.close()

    def test_decoder_is_bounded_and_closes_children(self):
        decoder = Decoder({"url": self.second}, self.environment)
        self.addCleanup(decoder.close)
        wait_until(lambda: decoder.buffered >= BUFFER_BLOCKS * BLOCK_FRAMES or decoder.eof)
        self.assertLessEqual(decoder.buffered, BUFFER_BLOCKS * BLOCK_FRAMES)
        decoder.close()
        self.assertFalse(decoder.thread.is_alive())
        self.assertIsNotNone(decoder.process.poll())

    def test_handoff_preserves_the_single_timeline_and_skips_only_silence(self):
        mixer = self.mixer()
        self.assertTrue(mixer.prepare({"url": self.second, "title": "second", "trackId": "2", "duration": 8,
                                       "fromTrackId": "1", "revision": 1}))
        wait_until(lambda: mixer.following.buffered > 4 * SAMPLE_RATE)
        wait_until(lambda: mixer.current.eof)
        audio = bytearray()
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            data = mixer.render()
            if data is None:
                time.sleep(0.001)
                continue
            if not data:
                break
            audio.extend(data)
            mixer.rendered += len(data) // FRAME_BYTES
        else:
            self.fail("mixer did not finish")
        self.assertEqual(len(mixer.events), 2)
        boundary = mixer.events[1][0] / SAMPLE_RATE
        self.assertAlmostEqual(boundary, 5, delta=0.15)
        before = mixer.view(boundary - 0.01)
        after = mixer.view(boundary + 0.01)
        self.assertEqual(before["payload"]["trackId"], "1")
        self.assertEqual(after["payload"]["trackId"], "2")
        self.assertGreater(after["position"], 3.5)
        self.assertEqual(after["handoffFrom"], "1")
        self.assertTrue(after["handoffId"])
        self.assertTrue(all(abs(sample) <= 1 for sample in floats(audio)))
        for frame in range(0, len(audio) // FRAME_BYTES, BLOCK_FRAMES):
            self.assertGreater(energy(audio[frame * FRAME_BYTES:(frame + BLOCK_FRAMES) * FRAME_BYTES]), 0.01)

    def test_cancel_rejects_stale_preparation_and_removes_fifo(self):
        mixer = self.mixer()
        payload = {"url": self.second, "trackId": "2", "fromTrackId": "1", "revision": 2}
        self.assertTrue(mixer.prepare(payload))
        decoder = mixer.following
        self.assertTrue(mixer.prepare({"fromTrackId": "1", "revision": 3}))
        self.assertIsNone(mixer.following)
        self.assertIsNotNone(decoder.process.poll())
        self.assertFalse(mixer.prepare(payload))
        self.assertFalse(mixer.prepare({**payload, "fromTrackId": "old", "revision": 4}))
        mixer.close()
        self.assertFalse(os.path.exists(mixer.fifo))

    def test_failed_next_decode_keeps_current_audio(self):
        mixer = self.mixer()
        mixer.prepare({"url": self.second + ".missing", "trackId": "2", "fromTrackId": "1", "revision": 1})
        wait_until(lambda: mixer.following.eof and mixer.current.buffered)
        self.assertGreater(energy(mixer.render()), 0.01)
        self.assertIsNone(mixer.following)
        self.assertIn("ffmpeg", mixer.error)
        self.assertEqual(mixer.view(0)["playbackError"], "")

    def test_underrun_holds_gain_and_rate_change_preserves_fade_progress(self):
        mixer = self.mixer()
        mixer.prepare({"url": self.second, "trackId": "2", "duration": 8, "fromTrackId": "1", "revision": 1})
        wait_until(lambda: mixer.following.buffered > 4 * SAMPLE_RATE and mixer.current.eof)
        while mixer.fade_progress is None:
            data = mixer.render()
            mixer.rendered += len(data) // FRAME_BYTES
        progress = mixer.fade_progress
        following = mixer.following
        with patch.object(following, "take", return_value=None):
            data = mixer.render()
            mixer.rendered += len(data) // FRAME_BYTES
        self.assertEqual(mixer.fade_progress, progress)
        self.assertGreater(energy(data), 0.01)
        mixer.rate = 2
        data = mixer.render()
        expected_step = len(data) / FRAME_BYTES / (mixer.fade_seconds * SAMPLE_RATE * 2)
        self.assertAlmostEqual(mixer.fade_progress, progress + expected_step)

    def test_intro_scan_preserves_first_audible_frame_and_has_a_limit(self):
        make_audio(self.second, 4, silence=3)
        decoder = Decoder({"url": self.second}, self.environment)
        self.addCleanup(decoder.close)
        wait_until(lambda: decoder.eof)
        self.assertTrue(decoder.skip_intro())
        self.assertEqual(decoder.consumed, 2 * SAMPLE_RATE)
        self.assertEqual(energy(decoder.take()), 0)


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("mpv"), "mpv and ffmpeg are required")
class PcmOutputTests(unittest.TestCase):
    def test_real_mpv_plays_a_recorded_local_file_and_keeps_seek_and_pause(self):
        with tempfile.TemporaryDirectory(prefix="nemusic-local-output-") as directory:
            path = os.path.join(directory, "downloaded.wav")
            make_audio(path, 4)
            recorded_download(directory, "123:320", path)
            original = subprocess.Popen
            def launch(arguments, **kwargs):
                if arguments[0].endswith("mpv"):
                    arguments = [*arguments, "--no-config", "--ao=null"]
                return original(arguments, **kwargs)
            with patch("mpv_helper.subprocess.Popen", side_effect=launch), patch.object(MpvService, "start_http"):
                service = MpvService(directory, "token")
            try:
                self.assertTrue(service.local_track({"directory": directory, "songId": 123, "quality": 320})["available"])
                service.load({"url": "local:123", "localTrack": {"directory": directory, "songId": 123, "quality": 320},
                              "trackId": "123", "title": "downloaded", "autoplay": False, "position": 1, "volume": 0.25})
                wait_until(lambda: service.mpv.property("path") == path)
                self.assertEqual(service.snapshot()["playbackStatus"], "Paused")
                self.assertAlmostEqual(service.snapshot()["position"], 1, delta=0.1)
                self.assertEqual(service.snapshot()["volume"], 0.25)
                service.command({"action": "play"})
                wait_until(lambda: service.snapshot()["position"] > 1.1)
                service.command({"action": "pause"})
                self.assertEqual(service.snapshot()["playbackStatus"], "Paused")
            finally:
                service.close()

    def test_real_mpv_accepts_all_loudness_filters_without_audio_output(self):
        with tempfile.TemporaryDirectory(prefix="nemusic-loudness-") as directory:
            original = subprocess.Popen
            def launch(arguments, **kwargs):
                if arguments[0].endswith("mpv"):
                    arguments = [*arguments, "--no-config", "--ao=null"]
                return original(arguments, **kwargs)
            with patch("mpv_helper.subprocess.Popen", side_effect=launch), patch.object(MpvService, "start_http"):
                service = MpvService(directory, "token")
            try:
                for mode in ("dynamic", "replaygain", "off"):
                    service.configure({"loudness": mode, "audioDevice": "auto"})
                    self.assertTrue(service.alive())
                    self.assertEqual(service.mpv.property("replaygain"), "track" if mode == "replaygain" else False)
            finally:
                service.close()

    def test_real_mpv_uses_one_stream_and_keeps_pause_and_seek(self):
        self.check_output("auto")

    def test_real_crossfade_keeps_one_stream_and_preserves_the_mode_after_seek(self):
        self.check_output("crossfade")

    def test_real_no_transition_preloads_and_preserves_the_mode_after_seek(self):
        self.check_output("none")

    def check_output(self, transition_mode):
        with tempfile.TemporaryDirectory(prefix="nemusic-pcm-output-") as directory:
            first = os.path.join(directory, "first.wav")
            second = os.path.join(directory, "second.wav")
            make_audio(first, 4)
            make_audio(second, 6, 660)
            original_popen = subprocess.Popen

            def launch(arguments, **kwargs):
                if arguments[0].endswith("mpv"):
                    arguments = [*arguments, "--no-config", "--ao=null"]
                return original_popen(arguments, **kwargs)

            with patch("mpv_helper.subprocess.Popen", side_effect=launch), patch.object(MpvService, "start_http"):
                service = MpvService(directory, "token")
            try:
                with patch.object(service, "validate", side_effect=lambda payload: payload["url"]):
                    service.load({"url": first, "title": "first", "trackId": "1", "duration": 4,
                                  "autoplay": True, "crossfade": "off" if transition_mode == "none" else "standard",
                                  "transitionMode": transition_mode, "crossfadeSeconds": 2, "preloadNext": transition_mode == "none"})
                    mixer = service.mixer
                    service.prepare({"url": second, "title": "second", "trackId": "2", "duration": 6,
                                     "fromTrackId": "1", "revision": 1, "crossfade": "standard", "streamId": mixer.identifier})
                    process = service.mpv.process.pid
                    wait_until(lambda: service.snapshot()["trackId"] == "2", timeout=9)
                    state = service.snapshot()
                    if transition_mode == "none":
                        self.assertLess(state["position"], 0.5)
                    else:
                        self.assertGreater(state["position"], 1.8)
                    self.assertEqual(service.mpv.process.pid, process)
                    self.assertEqual(service.mpv.property("path"), mixer.fifo)
                    service.command({"action": "pause"})
                    position = service.snapshot()["position"]
                    time.sleep(0.15)
                    self.assertAlmostEqual(service.snapshot()["position"], position, delta=0.08)
                    service.command({"action": "setposition", "value": 1_000_000})
                    wait_until(lambda: abs(service.snapshot()["position"] - 1) < 0.1)
                    self.assertAlmostEqual(service.snapshot()["position"], 1, delta=0.1)
                    self.assertFalse(os.path.exists(mixer.fifo))
                    self.assertEqual(service.mixer.transition_mode, transition_mode)
                    self.assertEqual(service.mixer.crossfade_seconds, 2)
                    self.assertEqual(service.snapshot()["playbackStatus"], "Paused")
                    self.assertFalse(service.prepare({"fromTrackId": "2", "revision": 9,
                                                      "streamId": mixer.identifier})["accepted"])
                    service.command({"action": "loop", "value": "Track"})
                    self.assertIsNone(service.mixer)
                    self.assertEqual(service.mpv.property("loop-file"), "inf")
            finally:
                service.close()
            self.assertFalse(any(thread.name in ("nemusic-pcm", "nemusic-decode") for thread in threading.enumerate()))
