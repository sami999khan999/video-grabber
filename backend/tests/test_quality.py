"""The quality someone picks is the one yt-dlp takes, chosen by yt-dlp itself from a saved answer."""
import json
from pathlib import Path

import yt_dlp
from django.test import SimpleTestCase

from apps.downloader.jobs import PRESETS, format_selector

FIXTURES = Path(__file__).resolve().parents[2] / "desktop" / "engine" / "tests" / "fixtures"


def chosen(format_id, keep=lambda f: True):
    info = json.loads((FIXTURES / "youtube-video.json").read_text("utf-8"))
    info.update(id=info.get("id") or "x", extractor="youtube", extractor_key="Youtube")
    # Saved answers leave the addresses out; nothing is fetched here.
    info["formats"] = [{"url": "https://example.com/v", **f} for f in info["formats"] if keep(f)]
    with yt_dlp.YoutubeDL({"format": format_selector(format_id), "quiet": True, "no_warnings": True, "simulate": True}) as ydl:
        got = ydl.process_video_result(info, download=False)
    parts = got.get("requested_formats") or [got]
    has = lambda f, kind: (f.get(kind) or "none") != "none"
    return next((f for f in parts if has(f, "vcodec")), None), next((f for f in parts if has(f, "acodec")), None)


class QualityTests(SimpleTestCase):
    def test_best_is_the_tallest_with_sound(self):
        video, audio = chosen("best")
        self.assertEqual(video["height"], 2160)
        self.assertEqual(audio["ext"], "m4a")
        self.assertEqual(format_selector(""), PRESETS["best"])

    def test_a_height_is_that_height_in_h264_when_there_is_one(self):
        for height in (1080, 720, 480, 360):
            video, audio = chosen(f"h{height}")
            self.assertEqual(video["height"], height)
            self.assertTrue(video["vcodec"].startswith("avc1"), video["vcodec"])
            self.assertIsNotNone(audio)
        self.assertEqual(chosen("h2160")[0]["height"], 2160)

    def test_a_height_that_is_gone_becomes_the_next_lower_one(self):
        video, _ = chosen("h1080", keep=lambda f: f.get("height") != 1080)
        self.assertEqual(video["height"], 720)

    def test_a_playlists_cap_is_never_passed(self):
        self.assertEqual(chosen("720p")[0]["height"], 720)
        self.assertEqual(chosen("900p")[0]["height"], 720)

    def test_audio_has_no_picture(self):
        for format_id, codec in {"audio": "mp4a", "audio-opus": "opus"}.items():
            video, audio = chosen(format_id)
            self.assertIsNone(video)
            self.assertTrue(audio["acodec"].startswith(codec), audio["acodec"])

    def test_yt_dlps_own_words_pass_through(self):
        self.assertEqual(format_selector("bv*[ext=webm]+ba"), "bv*[ext=webm]+ba")
