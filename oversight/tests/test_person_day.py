"""People view: finding a person in Capture and reading every interaction of their day."""
from __future__ import annotations

from urllib.parse import parse_qs, urlparse


def _row(i, media="voice", start="2026-12-19T09:00:00Z", **extra):
    return {
        "id": i, "media_type": media, "start_time": start, "end_time": start, "duration_ms": 60000,
        "counterparty": extra.pop("counterparty", f"Bank {i % 3}"), "message_count": extra.pop("messages", 0),
        "transcript": extra.pop("transcript", "hello"), **extra,
    }


def test_person_day_reads_every_page_oldest_first_with_a_summary(client, monkeypatch):
    from backend.services import capture_link

    asked = []
    pages = {
        0: {"recordings": [_row(3, start="2026-12-19T15:00:00Z"), _row(2, "chat", "2026-12-19T11:00:00Z", messages=7)], "hasMore": True, "nextOffset": 2},
        2: {"recordings": [_row(1, start="2026-12-19T08:30:00Z", counterparty="Bank 0")], "hasMore": False, "nextOffset": 3},
    }

    def fake_get(path):
        asked.append(path)
        return pages[int(parse_qs(urlparse(path).query)["offset"][0])]

    monkeypatch.setattr(capture_link, "capture_get", fake_get)
    res = client.get("/capture/person-day", params={"traderId": 11, "from": "2026-12-19T00:00:00Z", "to": "2026-12-19T23:59:59Z"})
    assert res.status_code == 200, res.text
    body = res.json()
    assert [r["id"] for r in body["interactions"]] == [1, 2, 3]
    assert len(asked) == 2 and all("traderId=11" in p for p in asked)
    s = body["summary"]
    assert (s["total"], s["calls"], s["chats"], s["messages"], s["talkMs"]) == (3, 2, 1, 7, 120000)
    assert s["first"] == "2026-12-19T08:30:00Z"
    assert s["counterparties"] == 1 and s["topCounterparties"][0] == {"name": "Bank 0", "count": 2}
    assert body["truncated"] is False


def test_person_day_needs_a_person(client):
    res = client.get("/capture/person-day", params={"from": "2026-12-19T00:00:00Z", "to": "2026-12-19T23:59:59Z"})
    assert res.status_code == 400


def test_person_day_matches_an_unmapped_name_as_text(client, monkeypatch):
    from backend.services import capture_link

    asked = []
    monkeypatch.setattr(capture_link, "capture_get", lambda p: asked.append(p) or {"recordings": [], "hasMore": False})
    res = client.get("/capture/person-day", params={"user": "+44 20 7946", "from": "a", "to": "b"})
    assert res.status_code == 200 and res.json()["summary"]["total"] == 0
    assert "user=%2B44%2020%207946" in asked[0] and "traderId" not in asked[0]


def test_people_search_waits_for_two_characters(client, monkeypatch):
    from backend.services import capture_link

    monkeypatch.setattr(capture_link, "capture_get", lambda p: {"people": [{"id": 1, "display_name": "Alex Morgan"}]})
    assert client.get("/capture/people", params={"q": "a"}).json() == {"people": []}
    assert client.get("/capture/people", params={"q": "al"}).json()["people"][0]["display_name"] == "Alex Morgan"
