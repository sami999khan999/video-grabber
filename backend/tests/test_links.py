"""What a pasted link becomes: a video, a playlist, a feed, or an error in plain words."""
import json
from pathlib import Path
from unittest import mock

from django.test import SimpleTestCase

from apps.downloader import services, ytdlp
from apps.downloader.jobs import clean_error

# Saved yt-dlp answers and what the server makes of them. The desktop engine is tested against
# the same files (desktop/engine/tests/fixtures.rs), so the two can't drift apart.
FIXTURES = Path(__file__).resolve().parents[2] / "desktop" / "engine" / "tests" / "fixtures"
EXPECTED = json.loads((FIXTURES / "expected.json").read_text("utf-8"))
VIDEO = "https://www.youtube.com/watch?v=dQw4w9WgXcQ"


def saved(name):
    return json.loads((FIXTURES / f"{name}.json").read_text("utf-8"))


class LinkTests(SimpleTestCase):
    def test_a_mix_opens_as_the_video_it_starts_from(self):
        for prefix in ("RD", "RDMM", "RDAMVM"):
            self.assertEqual(ytdlp.mix_video_url(f"https://www.youtube.com/watch?list={prefix}dQw4w9WgXcQ"), VIDEO)
        for other in (
            "https://www.youtube.com/watch?v=abc&list=RDdQw4w9WgXcQ",
            "https://www.youtube.com/playlist?list=PL123",
            "https://example.com/?list=RDdQw4w9WgXcQ",
            "https://notyoutube.com/?list=RDdQw4w9WgXcQ",
        ):
            self.assertIsNone(ytdlp.mix_video_url(other), other)

    def test_a_video_inside_a_playlist_brings_the_list(self):
        self.assertEqual(ytdlp.playing_playlist("https://www.youtube.com/watch?v=abc123&list=PL1"), "abc123")
        self.assertIsNone(ytdlp.playing_playlist("https://www.youtube.com/watch?v=abc123&list="))
        self.assertIsNone(ytdlp.playing_playlist("https://www.youtube.com/playlist?list=PL1"))
        self.assertIsNone(ytdlp.playing_playlist("https://example.com/watch?v=abc123&list=PL1"))

    def test_only_youtubes_own_pages_are_feeds(self):
        self.assertTrue(services._is_youtube_feed("https://www.youtube.com/"))
        self.assertTrue(services._is_youtube_feed("https://m.youtube.com/feed/history"))
        self.assertFalse(services._is_youtube_feed(VIDEO))
        self.assertFalse(services._is_youtube_feed("https://example.com/feed/history"))

    def test_only_harmless_headers_are_passed_on(self):
        sent = {"referer": "https://a/", "Cookie": "x", "User-Agent": "UA", "origin": "bad\r\nX-Evil: 1"}
        self.assertEqual(ytdlp.clean_headers(sent), {"Referer": "https://a/", "User-Agent": "UA"})
        self.assertEqual(ytdlp.clean_headers("x"), {})

    def test_errors_are_in_plain_words(self):
        for raw, shown in {
            "ERROR: [youtube] abc: Sign in to confirm you’re not a bot": "YouTube is blocking this server",
            "ERROR: Unsupported URL: https://x": "No video found at this link",
            "ERROR: 'abc' is not a valid URL": "That doesn't look like a link",
            "ERROR: This video is DRM protected": "This video is DRM-protected",
            "ERROR: unable to download video data: HTTP Error 403: Forbidden": "The site refused the request (403)",
            "HTTPSConnectionPool(host='a.example', port=443): timed out": "Couldn't connect to the site (a.example)",
            "ERROR: [generic] abc123: Unable to download webpage (caused by <HTTPError 500>)": "Unable to download webpage",
        }.items():
            self.assertTrue(clean_error(Exception(raw)).startswith(shown), raw)


class InfoTests(SimpleTestCase):
    def setUp(self):
        services._info_cache.clear()

    def test_saved_answers_give_the_expected_page(self):
        self.assertGreaterEqual(len(EXPECTED), 5)
        for name, case in EXPECTED.items():
            with self.subTest(name), mock.patch.object(services, "extract", return_value=saved(name)):
                self.assertEqual(services.extract_video_info(case["url"], start=case["start"]), case["expected"])

    def test_the_same_link_is_looked_up_once_but_never_with_a_login(self):
        with mock.patch.object(services, "extract", side_effect=lambda *a, **k: saved("youtube-video")) as extract:
            services.extract_video_info(VIDEO)
            services.extract_video_info(VIDEO)
            self.assertEqual(extract.call_count, 1)
            services.extract_video_info(VIDEO, cookie_text="mine")
            services.extract_video_info(VIDEO, cookie_text="mine")
            self.assertEqual(extract.call_count, 3)

    def test_an_empty_private_feed_says_what_to_do(self):
        with mock.patch.object(services, "extract", return_value={"_type": "playlist", "entries": []}):
            with self.assertRaisesMessage(ValueError, "only to a signed-in user"):
                services.extract_video_info("https://www.youtube.com/feed/history")

    def test_the_address_answers_with_the_page_or_the_error(self):
        case = EXPECTED["youtube-video"]
        ask = lambda body: self.client.post("/api/info/", body, content_type="application/json")
        with mock.patch.object(services, "extract", return_value=saved("youtube-video")):
            answer = ask({"url": case["url"]})
        self.assertEqual((answer.status_code, answer.json()), (200, case["expected"]))
        self.assertEqual(ask({}).status_code, 400)
        with mock.patch.object(services, "extract", side_effect=Exception("ERROR: Unsupported URL: https://x")):
            answer = ask({"url": "https://x"})
        self.assertEqual(answer.status_code, 400)
        self.assertIn("No video found", answer.json()["error"])


class LoginTests(SimpleTestCase):
    """A login is only used when the site won't answer without one."""

    def tries(self, *answers, login="/stored.txt"):
        used = []

        class FakeYoutubeDL:
            def __init__(self, options):
                used.append(options.get("cookiefile"))

            def __enter__(self):
                return self

            def __exit__(self, *_):
                return False

            def extract_info(self, url, download):
                answer = answers[len(used) - 1]
                if isinstance(answer, Exception):
                    raise answer
                return answer

        with mock.patch.object(ytdlp.yt_dlp, "YoutubeDL", FakeYoutubeDL), mock.patch.object(ytdlp, "cookiefile", return_value=login):
            try:
                return used, ytdlp.extract(VIDEO)
            except Exception as error:
                return used, error

    def test_a_public_video_is_asked_for_without_it(self):
        self.assertEqual(self.tries({"id": "a"}), ([None], {"id": "a"}))

    def test_it_is_used_when_the_site_asks_for_it(self):
        self.assertEqual(self.tries(Exception("Private video"), {"id": "a"}), ([None, "/stored.txt"], {"id": "a"}))
        self.assertEqual(self.tries({"_type": "playlist", "entries": []}, {"id": "a"})[0], [None, "/stored.txt"])

    def test_other_failures_and_no_login_stop_at_once(self):
        self.assertEqual(self.tries(Exception("HTTP Error 404"))[0], [None])
        self.assertEqual(self.tries(Exception("Private video"), login=None)[0], [None])
