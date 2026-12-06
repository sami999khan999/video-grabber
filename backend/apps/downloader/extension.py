"""
The browser extension: whether it has been in touch, and the website's signed link to get it.

Any request from an extension page (chrome-extension://…, moz-extension://…) counts as "seen", as
does its hello at browser start. The time is kept in DATA_DIR/extension.json, so the page stops
offering the extension once it's in.

The website hands the extension out only through a short-lived signed link; the server asks for
one (POST <site>/api/extension/link) and the page opens it.
"""

import json
import logging
import os
import re
import threading
import time
import urllib.error
import urllib.request

from .ytdlp import DATA_DIR

logger = logging.getLogger(__name__)

# The website (VG_SITE overrides it, e.g. http://localhost:8787 while working on the site)
SITE = (os.environ.get("VG_SITE") or "https://video-grabber.prodigycorp.workers.dev").rstrip("/")
SEEN_FILE = os.path.join(DATA_DIR, "extension.json")
# Write the time down at most this often (seconds); requests come in all the time
REFRESH = 3600
EXTENSION_ORIGIN = re.compile(r"^(chrome-extension://[a-p]{32}|moz-extension://[0-9a-f-]{36})$")
OFFLINE = "Couldn't reach the Video Grabber website. Check the internet connection and try again."

_lock = threading.Lock()
_seen = None  # unix seconds, read from the file on first use


def _load():
    global _seen
    if _seen is None:
        try:
            with open(SEEN_FILE, encoding="utf-8") as f:
                _seen = int(json.load(f).get("seen_at") or 0)
        except (OSError, ValueError, TypeError, AttributeError):
            _seen = 0
    return _seen


def seen_at():
    """When an extension was last in touch, or None."""
    with _lock:
        return _load() or None


def note():
    """An extension is in touch."""
    global _seen
    now = int(time.time())
    with _lock:
        if now - _load() < REFRESH:
            return
        _seen = now
        try:
            os.makedirs(DATA_DIR, exist_ok=True)
            with open(SEEN_FILE, "w", encoding="utf-8") as f:
                json.dump({"seen_at": now}, f)
        except OSError as e:
            logger.warning("Couldn't note the extension: %s", e)


def link():
    """A signed link to the extension's download page, from the website. Raises ValueError."""
    body = json.dumps({"from": "docker"}).encode()
    request = urllib.request.Request(
        f"{SITE}/api/extension/link",
        data=body,
        method="POST",
        headers={"content-type": "application/json", "user-agent": "video-grabber-docker"},
    )
    try:
        with urllib.request.urlopen(request, timeout=15) as res:
            data = json.load(res)
    except urllib.error.HTTPError as e:
        try:
            message = json.load(e).get("error")
        except (ValueError, AttributeError):
            message = None
        logger.warning("Extension link: the website answered %s", e.code)
        raise ValueError(message or OFFLINE) from e
    except (OSError, ValueError) as e:
        logger.warning("Extension link: %s", e)
        raise ValueError(OFFLINE) from e
    url = data.get("url") if isinstance(data, dict) else None
    # Only ever the website's own page
    if not isinstance(url, str) or not url.startswith(f"{SITE}/"):
        raise ValueError(OFFLINE)
    return url


class ExtensionSeenMiddleware:
    """Notes every request that comes from the extension."""

    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        if EXTENSION_ORIGIN.match(request.headers.get("Origin", "")):
            note()
        return self.get_response(request)
