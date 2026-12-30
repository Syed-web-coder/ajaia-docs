"""Tests run on a temporary SQLite file, never on the real database."""
import io
import os
import sys
import tempfile
from pathlib import Path

os.environ["DATABASE_URL"] = f"sqlite:///{tempfile.mkdtemp()}/test.db"
sys.path.insert(0, str(Path(__file__).parent.parent))

import docx
import pytest
from docx.enum.style import WD_STYLE_TYPE
from fastapi import WebSocketDisconnect
from fastapi.testclient import TestClient

from db import DEMO_PASSWORD
from main import app

ALICE, BOB, CAROL = 1, 2, 3
EMAILS = {ALICE: "alice@example.com", BOB: "bob@example.com", CAROL: "carol@example.com"}


def text(words, **formatting):
    """Make Quill content for one line of text."""
    piece = {"insert": words}
    if formatting:
        piece["attributes"] = formatting
    return {"ops": [piece, {"insert": "\n"}]}


@pytest.fixture
def login():
    """login(ALICE) gives a browser that is logged in as Alice."""
    with TestClient(app):  # starts the app, which creates the tables and users
        def _login(user_id):
            browser = TestClient(app)
            details = {"email": EMAILS[user_id], "password": DEMO_PASSWORD}
            assert browser.post("/api/login", json=details).status_code == 200
            return browser
        yield _login


@pytest.fixture
def alice(login):
    return login(ALICE)


@pytest.fixture
def bob(login):
    return login(BOB)


@pytest.fixture
def url(alice):
    """The address of a new document owned by Alice."""
    created = alice.post("/api/documents", json={"title": "Plan"})
    assert created.status_code == 201
    return f"/api/documents/{created.json()['id']}"


def test_must_log_in(login):
    assert TestClient(app).get("/api/documents").status_code == 401
    assert TestClient(app).get("/api/users").status_code == 401


def test_wrong_login_is_refused_with_the_same_message(login):
    browser = TestClient(app)
    wrong_password = browser.post("/api/login", json={"email": EMAILS[ALICE], "password": "nope"})
    unknown_email = browser.post("/api/login", json={"email": "x@example.com", "password": DEMO_PASSWORD})
    assert wrong_password.status_code == unknown_email.status_code == 401
    assert wrong_password.json() == unknown_email.json()
    assert browser.get("/api/me").status_code == 401


def test_sign_out(alice):
    assert alice.post("/api/logout").status_code == 204
    assert alice.get("/api/documents").status_code == 401


def test_formatting_survives_save_and_reopen(alice, url):
    content = {"ops": [{"insert": "Bold", "attributes": {"bold": True}},
                       {"insert": "\n", "attributes": {"header": 1}},
                       {"insert": "Item"}, {"insert": "\n", "attributes": {"list": "bullet"}}]}
    assert alice.put(url, json={"content": content, "base_version": 1}).status_code == 200
    assert alice.get(url).json()["content"] == content


def test_unsupported_content_is_rejected(alice, url):
    for content in ("just text", text("x", color="red"), text("x", link="javascript:alert(1)"), {"ops": [{"insert": {"image": "x"}}]}):
        assert alice.put(url, json={"content": content, "base_version": 1}).status_code == 422


def test_rich_formatting_is_kept(alice, url):
    content = text("x", color="#e60000", background="#ffff00", font="Georgia", size="18pt",
                   link="https://example.com/a?b=1")
    assert alice.put(url, json={"content": content, "base_version": 1}).status_code == 200
    assert alice.get(url).json()["content"] == content


def test_rename_and_empty_title(alice, url):
    assert alice.patch(url, json={"title": "  New name "}).json()["title"] == "New name"
    assert alice.patch(url, json={"title": "   "}).status_code == 422


def test_document_is_private_until_shared(alice, bob, url):
    assert bob.get(url).status_code == 404
    assert bob.put(url, json={"content": text("hi"), "base_version": 1}).status_code == 404
    alice.post(f"{url}/shares", json={"user_id": BOB})
    assert bob.get(url).status_code == 200


def test_shared_user_can_edit_but_not_rename_or_share(alice, bob, url):
    alice.post(f"{url}/shares", json={"user_id": BOB})
    assert bob.put(url, json={"content": text("From Bob"), "base_version": 1}).status_code == 200
    assert alice.get(url).json()["content"] == text("From Bob")
    assert bob.patch(url, json={"title": "Mine now"}).status_code == 403
    assert bob.post(f"{url}/shares", json={"user_id": CAROL}).status_code == 403


def test_owned_and_shared_are_marked_differently(alice, bob, url):
    alice.post(f"{url}/shares", json={"user_id": BOB})
    document_id = alice.get(url).json()["id"]
    for browser, is_owner in ((alice, True), (bob, False)):
        found = [d for d in browser.get("/api/documents").json() if d["id"] == document_id]
        assert found[0]["is_owner"] is is_owner
        assert found[0]["owner_name"] == "Alice"
        assert found[0]["shared_with"] == ["Bob"]


def test_removing_a_share_removes_access(alice, bob, url):
    alice.post(f"{url}/shares", json={"user_id": BOB})
    assert alice.delete(f"{url}/shares/{BOB}").status_code == 204
    assert bob.get(url).status_code == 404


def test_save_from_an_old_version_is_refused_until_merged(alice, bob, url):
    alice.post(f"{url}/shares", json={"user_id": BOB})
    # Both have version 1 open. Bob saves first.
    assert bob.put(url, json={"content": text("Bob"), "base_version": 1}).status_code == 200
    warned = alice.put(url, json={"content": text("Alice"), "base_version": 1})
    assert warned.status_code == 409
    assert alice.get(url).json()["content"] == text("Bob")  # nothing was overwritten
    # The browser merges the texts, then saves again from the latest version.
    latest = warned.json()["detail"]["current_version"]
    assert alice.put(url, json={"content": text("Alice"), "base_version": latest}).status_code == 200
    assert bob.get(url).json()["content"] == text("Alice")


def upload(browser, name, data):
    return browser.post("/api/documents/import", files={"file": (name, data)})


def test_upload_markdown_keeps_formatting(alice):
    created = upload(alice, "Notes.md", b"# Big\n\nSome **bold** and *italic*\n\n- one\n\n1. first\n")
    assert created.status_code == 201
    assert created.json()["title"] == "Notes"
    assert created.json()["content"]["ops"] == [
        {"insert": "Big"}, {"insert": "\n", "attributes": {"header": 1}},
        {"insert": "Some "}, {"insert": "bold", "attributes": {"bold": True}}, {"insert": " and "},
        {"insert": "italic", "attributes": {"italic": True}}, {"insert": "\n"},
        {"insert": "one"}, {"insert": "\n", "attributes": {"list": "bullet"}},
        {"insert": "first"}, {"insert": "\n", "attributes": {"list": "ordered"}},
    ]


def test_upload_word_keeps_formatting_and_reports_tables(alice):
    word = docx.Document()
    word.add_heading("Report", level=2)
    word.add_paragraph("").add_run("Important").underline = True
    word.add_paragraph("Step", style="List Number")
    word.add_table(rows=1, cols=1)
    file = io.BytesIO()
    word.save(file)
    created = upload(alice, "report.DOCX", file.getvalue()).json()
    assert created["notes"] == ["Tables were skipped."]
    assert created["content"]["ops"] == [
        {"insert": "Report"}, {"insert": "\n", "attributes": {"header": 2}},
        {"insert": "Important", "attributes": {"underline": True}}, {"insert": "\n"},
        {"insert": "Step"}, {"insert": "\n", "attributes": {"list": "ordered"}},
    ]


def test_uploaded_text_file_can_be_edited(alice):
    created = upload(alice, "a.txt", "Caf\u00e9\r\nline 2".encode()).json()
    assert "".join(op["insert"] for op in created["content"]["ops"]) == "Caf\u00e9\nline 2\n"
    address = f"/api/documents/{created['id']}"
    assert alice.put(address, json={"content": text("Edited"), "base_version": 1}).status_code == 200


@pytest.mark.parametrize("name, data", [
    ("photo.png", b"abc"),              # wrong type
    ("empty.txt", b""),                 # empty
    ("spaces.txt", b"  \n "),           # no text
    ("fake.docx", b"not a word file"),  # damaged
    ("binary.txt", b"\x80\x81\xfe"),   # not text
    ("big.txt", b"a" * (5 * 1024 * 1024 + 1)),
])
def test_bad_uploads_get_a_clear_error(alice, name, data):
    response = upload(alice, name, data)
    assert response.status_code == 400
    assert isinstance(response.json()["detail"], str)


def history(browser, url):
    """The text of every saved version, newest first."""
    versions = browser.get(f"{url}/versions").json()
    return [browser.get(f"{url}/versions/{v['id']}").json()["content"]["ops"][0]["insert"] for v in versions]


def test_history_groups_autosaves_and_keeps_the_original(alice, url):
    for number, words in enumerate(["H", "He", "Hello"], start=1):
        alice.put(url, json={"content": text(words), "base_version": number})
    assert history(alice, url) == ["Hello", "\n"]


def test_restoring_keeps_the_replaced_text_in_history(alice, url):
    alice.put(url, json={"content": text("New"), "base_version": 1})
    alice.put(url, json={"content": text("Old"), "base_version": 2, "keep_previous": True})
    assert history(alice, url) == ["Old", "New", "\n"]


def test_two_people_typing_together_do_not_flood_the_history(alice, bob, url):
    alice.post(f"{url}/shares", json={"user_id": BOB})
    for version, browser in enumerate([alice, bob, alice, bob], start=1):
        browser.put(url, json={"content": text(f"save {version}"), "base_version": version})
    assert history(alice, url) == ["save 4", "\n"]


def test_backup_check_returns_only_new_text(alice, bob, url):
    assert bob.get(f"{url}/live?version=1").status_code == 404  # not shared yet
    assert alice.get(f"{url}/live?version=1").json()["content"] is None
    alice.put(url, json={"content": text("Hi"), "base_version": 1})
    assert alice.get(f"{url}/live?version=1").json()["content"] == text("Hi")


def wait_for(socket, kind):
    """Read messages until one of this type arrives."""
    while (message := socket.receive_json())["type"] != kind:
        pass
    return message


def test_socket_pushes_people_text_and_cursors(alice, bob, url):
    alice.post(f"{url}/shares", json={"user_id": BOB})
    with alice.websocket_connect(f"{url}/socket?tab=a") as at_alice:
        wait_for(at_alice, "people")
        with bob.websocket_connect(f"{url}/socket?tab=b") as at_bob:
            assert [p["name"] for p in wait_for(at_alice, "people")["people"]] == ["Alice", "Bob"]
            bob.put(url, json={"content": text("Hi"), "base_version": 1, "tab": "b"})
            assert wait_for(at_alice, "saved")["content"] == text("Hi")
            at_bob.send_json({"index": 2, "length": 0})
            assert wait_for(at_alice, "cursor")["name"] == "Bob"
        assert [p["name"] for p in wait_for(at_alice, "people")["people"]] == ["Alice"]


def test_socket_needs_access_and_closes_when_it_is_removed(alice, bob, url):
    with pytest.raises(WebSocketDisconnect):
        with bob.websocket_connect(f"{url}/socket?tab=b"):
            pass
    alice.post(f"{url}/shares", json={"user_id": BOB})
    with bob.websocket_connect(f"{url}/socket?tab=b") as at_bob:
        wait_for(at_bob, "people")
        alice.delete(f"{url}/shares/{BOB}")
        with pytest.raises(WebSocketDisconnect):
            wait_for(at_bob, "saved")


def test_history_is_private(alice, bob, url):
    alice.put(url, json={"content": text("Secret"), "base_version": 1})
    version_id = alice.get(f"{url}/versions").json()[0]["id"]
    assert bob.get(f"{url}/versions").status_code == 404
    assert bob.get(f"{url}/versions/{version_id}").status_code == 404
    # Bob can't reach it through one of his own documents either.
    own = bob.post("/api/documents", json={"title": "Bob's"}).json()["id"]
    assert bob.get(f"/api/documents/{own}/versions/{version_id}").status_code == 404


def test_only_the_owner_can_delete(alice, bob, url):
    alice.post(f"{url}/shares", json={"user_id": BOB})
    alice.put(url, json={"content": text("x"), "base_version": 1})
    assert bob.delete(url).status_code == 403
    assert alice.delete(url).status_code == 204
    assert alice.get(url).status_code == 404


def test_new_document_from_template(alice):
    names = [template["name"] for template in alice.get("/api/templates").json()]
    assert names == ["Meeting notes", "Project proposal", "Report", "Letter"]
    created = alice.post("/api/documents", json={"title": "Weekly", "template": "Meeting notes"}).json()
    assert created["content"]["ops"][:2] == [
        {"insert": "Meeting notes"}, {"insert": "\n", "attributes": {"header": 1}}]
    assert alice.post("/api/documents", json={"template": "Nope"}).status_code == 404


def test_open_tasks_come_from_every_document_the_user_can_open(alice, bob, url):
    checklist = {"ops": [
        {"insert": "Not a task\n"},
        {"insert": "Call "}, {"insert": "Sara", "attributes": {"bold": True}},
        {"insert": "\n", "attributes": {"list": "unchecked"}},
        {"insert": "Done already"}, {"insert": "\n", "attributes": {"list": "checked"}},
        {"insert": "\n", "attributes": {"list": "unchecked"}},  # empty item
    ]}
    alice.put(url, json={"content": checklist, "base_version": 1})
    document_id = alice.get(url).json()["id"]

    def tasks(browser):
        return [t["text"] for t in browser.get("/api/tasks").json() if t["document_id"] == document_id]

    assert tasks(alice) == ["Call Sara"]
    assert tasks(bob) == []  # not shared yet
    alice.post(f"{url}/shares", json={"user_id": BOB})
    assert tasks(bob) == ["Call Sara"]


def test_upload_markdown_checklist(alice):
    created = upload(alice, "todo.md", b"- [ ] open\n- [x] done\n").json()
    assert [op["attributes"]["list"] for op in created["content"]["ops"] if "attributes" in op] == [
        "unchecked", "checked"]


def test_upload_word_ignores_invisible_lists_and_finds_custom_headings(alice):
    word = docx.Document()
    custom = word.styles.add_style("My heading", WD_STYLE_TYPE.PARAGRAPH)
    custom.base_style = word.styles["Heading 2"]
    word.add_paragraph("Part A", style="My heading")
    broken = word.add_paragraph("Not a list")  # points to a list that doesn't exist
    broken._p.get_or_add_pPr().get_or_add_numPr().get_or_add_numId().val = 999
    file = io.BytesIO()
    word.save(file)
    assert upload(alice, "a.docx", file.getvalue()).json()["content"]["ops"] == [
        {"insert": "Part A"}, {"insert": "\n", "attributes": {"header": 2}},
        {"insert": "Not a list"}, {"insert": "\n"},
    ]


def test_save_as_a_copy(alice, bob, url):
    alice.post(f"{url}/shares", json={"user_id": BOB})
    copy = bob.post("/api/documents", json={"title": "Copy", "content": text("Mine", bold=True)}).json()
    assert copy["is_owner"] is True and copy["shared_with"] == []
    assert copy["content"] == text("Mine", bold=True)


def test_word_download_can_be_uploaded_again(alice, bob, url):
    ops = [
        {"insert": "Plan"}, {"insert": "\n", "attributes": {"header": 1}},
        {"insert": "Some "}, {"insert": "bold", "attributes": {"bold": True}}, {"insert": "\n"},
        {"insert": "one"}, {"insert": "\n", "attributes": {"list": "ordered"}},
        {"insert": "dot"}, {"insert": "\n", "attributes": {"list": "bullet"}},
    ]
    alice.put(url, json={"content": {"ops": ops}, "base_version": 1})
    assert bob.get(f"{url}/word").status_code == 404
    file = alice.get(f"{url}/word")
    assert "Plan.docx" in file.headers["content-disposition"]
    assert upload(alice, "Plan.docx", file.content).json()["content"]["ops"] == ops


def test_viewer_can_read_but_not_change(alice, bob, url):
    alice.post(f"{url}/shares", json={"user_id": BOB, "role": "viewer"})
    opened = bob.get(url).json()
    assert opened["can_edit"] is False
    assert bob.put(url, json={"content": text("x"), "base_version": 1}).status_code == 403
    assert bob.post(f"{url}/shares", json={"user_id": CAROL}).status_code == 403
    assert alice.get(url).json()["version"] == 1  # nothing changed
    # The owner can change the role later.
    alice.post(f"{url}/shares", json={"user_id": BOB, "role": "editor"})
    assert alice.get(f"{url}/shares").json()[0]["role"] == "editor"
    assert bob.put(url, json={"content": text("x"), "base_version": 1}).status_code == 200
    assert alice.post(f"{url}/shares", json={"user_id": BOB, "role": "boss"}).status_code == 422
