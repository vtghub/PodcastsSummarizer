from types import SimpleNamespace
from unittest.mock import patch

import feedparser
import pytest

from worker.providers.source.rss_source import RSSSourceProvider

SOURCE = SimpleNamespace(id="s1", name="Show", url="https://example.test/feed")


def _fetch(**result):
    feed = feedparser.FeedParserDict({"entries": [], "bozo": False, **result})
    provider = RSSSourceProvider()
    with patch("feedparser.parse", return_value=feed):
        return provider, provider.fetch_latest_episodes(SOURCE)


def test_missing_feed_raises():
    with pytest.raises(RuntimeError, match="HTTP 404"):
        _fetch(status=404)


def test_unreachable_feed_raises():
    with pytest.raises(RuntimeError, match="no such host"):
        _fetch(bozo=True, bozo_exception=OSError("no such host"))


@pytest.mark.parametrize("status", [429, 503])
def test_rate_limit_is_left_to_pipeline_backoff(status):
    provider, episodes = _fetch(status=status)
    assert episodes == []
    assert provider._last_feed_status == status


def test_quiet_feed_is_not_an_error():
    assert _fetch(status=200)[1] == []
