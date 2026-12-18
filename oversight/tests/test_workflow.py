"""Cases, lexicons and alerts through the API."""
from __future__ import annotations

from backend.repositories.alert import AlertRepository


def _new_alert(db, **kwargs) -> str:
    alert = AlertRepository(db).create(alert_type="llm_flag", severity="red", job_type="Surveillance", **kwargs)
    db.commit()
    return str(alert.id)


def test_case_create_annotate_and_read(client):
    created = client.post("/cases", json={"title": "Desk 4 review", "description": "Opened by a test"})
    assert created.status_code == 201
    case_id = created.json()["id"]
    assert created.json()["status"] == "open"

    note = client.post(f"/cases/{case_id}/annotations", json={"body": "Listened to the call", "created_by": "tester"})
    assert note.status_code == 201

    detail = client.get(f"/cases/{case_id}").json()
    assert detail["title"] == "Desk 4 review"
    assert [a["body"] for a in detail["annotations"]] == ["Listened to the call"]
    assert [a["created_by"] for a in detail["annotations"]] == ["admin"]
    assert any(c["id"] == case_id for c in client.get("/cases").json())


def test_lexicon_create_update_and_list(client):
    created = client.post(
        "/lexicons",
        json={"name": "Off channel", "phrase": "call my mobile", "category": "Conduct", "severity": "high"},
    )
    assert created.status_code == 201, created.text
    lexicon_id = created.json()["id"]

    updated = client.patch(f"/lexicons/{lexicon_id}", json={"phrase": "call me on my mobile"})
    assert updated.status_code == 200
    assert updated.json()["phrase"] == "call me on my mobile"

    assert any(item["id"] == lexicon_id for item in client.get("/lexicons").json())


def test_alert_acknowledge_and_reopen(client, db):
    alert_id = _new_alert(db, filename="call-1.wav", source_type="test", source_id="ack-1")

    done = client.post(f"/alerts/{alert_id}/acknowledge", json={"acknowledged_by": "tester", "notes": "Reviewed"})
    assert done.status_code == 200
    assert done.json()["acknowledged"] is True
    # The name the browser sent is ignored: the signed-in user acknowledged it.
    assert done.json()["acknowledged_by"] == "admin"

    listed = client.get("/alerts", params={"acknowledged": True}).json()
    assert any(a["id"] == alert_id for a in listed)

    reopened = client.post(f"/alerts/{alert_id}/unacknowledge")
    assert reopened.json()["acknowledged"] is False


def test_alert_on_a_legal_hold_case_cannot_be_deleted(client, db):
    alert_id = _new_alert(db, filename="call-2.wav", source_type="test", source_id="hold-1")

    assigned = client.post(f"/alerts/{alert_id}/assign-case", json={"mode": "new", "title": "Held case"})
    assert assigned.status_code == 200
    case_id = assigned.json()["case_id"]

    held = client.patch(f"/cases/{case_id}", json={"legal_hold": True})
    assert held.status_code == 200
    assert held.json()["legal_hold"] is True

    assert client.delete(f"/alerts/{alert_id}").status_code == 423
    purge = client.post("/alerts/purge-by-source", json={"source_type": "test", "source_id": "hold-1"})
    assert purge.status_code == 423


def test_unknown_alert_is_not_found(client):
    res = client.post("/alerts/00000000-0000-0000-0000-000000000000/acknowledge", json={})
    assert res.status_code == 404
