"""The web server: login, documents and sharing."""
import os
import secrets
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import quote

from fastapi import (Depends, FastAPI, HTTPException, Request, UploadFile, WebSocket,
                     WebSocketDisconnect)
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from sqlalchemy import delete, or_, select, text, update
from sqlalchemy.orm import Session
from starlette.middleware.sessions import SessionMiddleware

import live
from db import (DEMO_PASSWORD, DEMO_USERS, Document, Password, Share, User, Version, engine,
                setup_database)
from exporter import to_word
from importer import MAX_FILE_BYTES, ImportProblem, import_file
from passwords import check_password, hash_password
from schemas import CreateRequest, LoginRequest, SaveRequest, ShareRequest, TitleRequest
from tasks import open_tasks

STATIC = Path(__file__).parent / "static"
# Templates are Markdown files, read by the same code as an uploaded file.
# The number at the start of the file name sets the order.
TEMPLATES = {path.stem.split(" ", 1)[1]: import_file(path.name, path.read_bytes())[1]
             for path in sorted((Path(__file__).parent / "templates").glob("*.md"))}
PREVIEW_CHARACTERS = 600
UNUSED_HASH = hash_password(secrets.token_hex(16))  # checked when an email does not exist
EMPTY_CONTENT = {"ops": [{"insert": "\n"}]}
HISTORY_GAP = timedelta(minutes=10)  # one person's saves within this time share one history entry
HISTORY_GAP_OTHER_PERSON = timedelta(minutes=1)


@asynccontextmanager
async def lifespan(app: FastAPI):
    setup_database()  # runs once when the server starts
    yield


app = FastAPI(title="Ajaia Docs", lifespan=lifespan)
# Remembers who is logged in, using a signed cookie the browser can't fake.
# Render sets RENDER, and there the cookie is only ever sent over https.
app.add_middleware(SessionMiddleware, secret_key=os.getenv("SECRET_KEY") or secrets.token_hex(32),
                   https_only=bool(os.getenv("RENDER")))
app.mount("/static", StaticFiles(directory=STATIC), name="static")


# ---------- Helpers ----------

def get_session():
    """Open a database session for one request, and close it afterwards."""
    with Session(engine) as session:
        yield session


def current_user(request: Request, session: Session = Depends(get_session)) -> User:
    """Find the logged-in user, or stop the request with a 401."""
    user = session.get(User, request.session.get("user_id") or 0)
    if user is None:
        raise HTTPException(401, "Please log in")
    return user


def find_document(document_id: int, user: User, session: Session) -> Document:
    """Return the document if this user may open it.

    Someone without access gets the same 404 as a missing document,
    so they can't find out which documents exist.
    """
    document = session.get(Document, document_id)
    if document is not None:
        if document.owner_id == user.id or session.get(Share, (document_id, user.id)):
            return document
    raise HTTPException(404, "Document not found")


def find_owned_document(document_id: int, user: User, session: Session) -> Document:
    """Same as above, but only the owner gets through."""
    document = find_document(document_id, user, session)
    if document.owner_id != user.id:
        raise HTTPException(403, "Only the owner can do this")
    return document


def can_edit(document: Document, user: User, session: Session) -> bool:
    if document.owner_id == user.id:
        return True
    share = session.get(Share, (document.id, user.id))
    return share is not None and share.role == "editor"


def user_json(user: User) -> dict:
    return {"id": user.id, "name": user.name, "email": user.email}


def as_utc(moment: datetime) -> datetime:
    """SQLite forgets the time zone. We always store UTC, so add it back."""
    return moment if moment.tzinfo else moment.replace(tzinfo=timezone.utc)


def record_history(document: Document, content: dict, user: User, keep_previous: bool,
                   session: Session) -> None:
    """Remember this save. Call it before the document itself is changed.

    Autosave runs every few seconds, so saves close together share one entry.
    The original text always keeps its own entry.
    """
    now = datetime.now(timezone.utc)
    newest = session.scalars(
        select(Version).where(Version.document_id == document.id).order_by(Version.id.desc()).limit(2)
    ).all()
    if not newest:  # first save: keep the original text too
        session.add(Version(document_id=document.id, saved_by=document.owner_id,
                            saved_at=as_utc(document.updated_at), content=document.content))
        session.flush()  # so the original gets the lower id
    # When two people type together their saves alternate, so a change of person
    # starts a new entry only after a minute, not on every save.
    same_person = newest and newest[0].saved_by == user.id
    gap = HISTORY_GAP if same_person else HISTORY_GAP_OTHER_PERSON
    can_update = (len(newest) == 2 and not keep_previous and now - as_utc(newest[0].saved_at) < gap)
    if can_update:
        newest[0].content = content
        newest[0].saved_by = user.id
    else:
        session.add(Version(document_id=document.id, saved_by=user.id, saved_at=now, content=content))


def preview(content: dict) -> list:
    """The first part of a document with its formatting, for the small picture on its card."""
    pieces, left = [], PREVIEW_CHARACTERS
    for piece in content["ops"]:
        if left <= 0:
            break
        pieces.append({**piece, "insert": piece["insert"][:left]})
        left -= len(piece["insert"])
    return pieces


def people_with_access(document_id: int, session: Session) -> list[User]:
    """Everyone the document is shared with, not counting the owner."""
    return session.scalars(
        select(User).join(Share, Share.user_id == User.id)
        .where(Share.document_id == document_id).order_by(User.name)
    ).all()


def summary_json(document: Document, user: User, session: Session) -> dict:
    """What the document list needs."""
    return {
        "id": document.id,
        "title": document.title,
        "is_owner": document.owner_id == user.id,
        "can_edit": can_edit(document, user, session),
        "owner_name": session.get(User, document.owner_id).name,
        "shared_with": [person.name for person in people_with_access(document.id, session)],
        "updated_at": as_utc(document.updated_at).isoformat(),
        "preview": preview(document.content),
    }


def full_json(document: Document, user: User, session: Session) -> dict:
    """What the editor needs."""
    return {**summary_json(document, user, session),
            "content": document.content, "version": document.version}


# ---------- Page and health check ----------

@app.get("/")
def home():
    return FileResponse(STATIC / "index.html")


@app.get("/health")
def health(session: Session = Depends(get_session)):
    session.execute(text("SELECT 1"))  # fails if the database can't be reached
    return {"status": "ok", "database": engine.dialect.name}


# ---------- Login ----------

@app.get("/api/demo-accounts")
def demo_accounts():
    """The test logins shown on the login page."""
    return {"accounts": [{"name": name, "email": email} for name, email in DEMO_USERS],
            "password": DEMO_PASSWORD}


@app.get("/api/users")
def list_users(user: User = Depends(current_user), session: Session = Depends(get_session)):
    """Everyone a document can be shared with."""
    return [user_json(user) for user in session.scalars(select(User).order_by(User.id))]


@app.post("/api/login")
def login(body: LoginRequest, request: Request, session: Session = Depends(get_session)):
    user = session.scalar(select(User).where(User.email == body.email.strip().lower()))
    stored = session.get(Password, user.id) if user else None
    # Always do the slow check, and always give the same message,
    # so nobody can find out which emails have an account.
    correct = check_password(body.password, stored.password_hash if stored else UNUSED_HASH)
    if stored is None or not correct:
        raise HTTPException(401, "Wrong email or password")
    request.session.clear()
    request.session["user_id"] = user.id
    return user_json(user)


@app.post("/api/logout", status_code=204)
def logout(request: Request):
    request.session.clear()


@app.get("/api/me")
def me(user: User = Depends(current_user)):
    return user_json(user)


# ---------- Documents ----------

def visible_documents(user: User, session: Session):
    """Everything this user owns or was given access to, newest first."""
    shared_ids = select(Share.document_id).where(Share.user_id == user.id)
    return session.scalars(
        select(Document)
        .where(or_(Document.owner_id == user.id, Document.id.in_(shared_ids)))
        .order_by(Document.updated_at.desc(), Document.id.desc())
    )


@app.get("/api/documents")
def list_documents(user: User = Depends(current_user), session: Session = Depends(get_session)):
    return [summary_json(document, user, session) for document in visible_documents(user, session)]


@app.get("/api/tasks")
def list_tasks(user: User = Depends(current_user), session: Session = Depends(get_session)):
    """Unticked checklist items from every document this user can open.

    They are read from the documents each time, so they can never be out of date.
    """
    return [{"text": task, "document_id": document.id, "document_title": document.title}
            for document in visible_documents(user, session)
            for task in open_tasks(document.content)]


@app.get("/api/templates")
def list_templates():
    return [{"name": name, "preview": preview(content)} for name, content in TEMPLATES.items()]


@app.post("/api/documents", status_code=201)
def create_document(body: CreateRequest, user: User = Depends(current_user),
                    session: Session = Depends(get_session)):
    if body.template is not None and body.template not in TEMPLATES:
        raise HTTPException(404, "Template not found")
    if body.content is not None:
        content = body.content.model_dump(exclude_none=True)
    else:
        content = TEMPLATES[body.template] if body.template else EMPTY_CONTENT
    document = Document(owner_id=user.id, title=body.title, content=content)
    session.add(document)
    session.commit()
    return full_json(document, user, session)


@app.post("/api/documents/import", status_code=201)
def upload_document(file: UploadFile, user: User = Depends(current_user),
                    session: Session = Depends(get_session)):
    """Turn an uploaded file into a new document owned by this user."""
    data = file.file.read(MAX_FILE_BYTES + 1)  # one extra byte is enough to know it's too big
    try:
        title, content, notes = import_file(file.filename or "", data)
    except ImportProblem as problem:
        raise HTTPException(400, str(problem))
    document = Document(owner_id=user.id, title=title, content=content)
    session.add(document)
    session.commit()
    return {**full_json(document, user, session), "notes": notes}


@app.get("/api/documents/{document_id}")
def open_document(document_id: int, user: User = Depends(current_user),
                  session: Session = Depends(get_session)):
    return full_json(find_document(document_id, user, session), user, session)


@app.get("/api/documents/{document_id}/word")
def download_word(document_id: int, user: User = Depends(current_user),
                  session: Session = Depends(get_session)):
    document = find_document(document_id, user, session)
    return Response(
        to_word(document.content),
        media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        headers={"Content-Disposition": f"attachment; filename*=UTF-8''{quote(document.title, safe='')}.docx"})


@app.get("/api/documents/{document_id}/live")
def live_updates(document_id: int, version: int, user: User = Depends(current_user),
                 session: Session = Depends(get_session)):
    """A backup for the WebSocket below: the browser asks every few seconds if it missed anything."""
    document = find_document(document_id, user, session)
    changed = document.version > version
    return {"title": document.title, "version": document.version,
            "can_edit": can_edit(document, user, session),
            "content": document.content if changed else None}


def person_if_allowed(document_id: int, user_id: int) -> dict | None:
    """The user's name and email if they may open this document, otherwise None."""
    with Session(engine) as session:
        user = session.get(User, user_id)
        try:
            find_document(document_id, user, session) if user else None
        except HTTPException:
            return None
        return {"name": user.name, "email": user.email} if user else None


@app.websocket("/api/documents/{document_id}/socket")
async def document_socket(socket: WebSocket, document_id: int, tab: str = ""):
    """A connection that stays open while someone has the document open."""
    person = await run_in_threadpool(person_if_allowed, document_id, socket.session.get("user_id") or 0)
    if person is None or not tab or len(tab) > 50:
        await socket.close(code=1008)
        return
    await socket.accept()
    await live.join(document_id, socket, {**person, "tab": tab})
    try:
        while True:  # the only thing a browser sends is where its cursor is
            message = await socket.receive_json()
            place = (message.get("index"), message.get("length")) if isinstance(message, dict) else ()
            if len(place) == 2 and all(type(number) is int and number >= 0 for number in place):
                await live.broadcast(document_id, {"type": "cursor", "name": person["name"], "tab": tab,
                                                   "index": place[0], "length": place[1]}, tab)
    except (WebSocketDisconnect, ValueError, RuntimeError):  # closed, or sent something that isn't JSON
        pass
    finally:
        await live.leave(document_id, socket)


@app.patch("/api/documents/{document_id}")
def rename_document(document_id: int, body: TitleRequest, user: User = Depends(current_user),
                    session: Session = Depends(get_session)):
    document = find_owned_document(document_id, user, session)
    document.title = body.title
    session.commit()
    return summary_json(document, user, session)


@app.put("/api/documents/{document_id}")
def save_document(document_id: int, body: SaveRequest, user: User = Depends(current_user),
                  session: Session = Depends(get_session)):
    document = find_document(document_id, user, session)
    if not can_edit(document, user, session):
        raise HTTPException(403, "You can view this document but not change it")
    content = body.content.model_dump(exclude_none=True)
    if document.version == body.base_version:
        record_history(document, content, user, body.keep_previous, session)
    # Save only if nobody else has saved since this user opened the document.
    # The check and the save are one database step, so two saves can't both slip through.
    result = session.execute(
        update(Document)
        .where(Document.id == document_id, Document.version == body.base_version)
        .values(content=content, version=Document.version + 1)
    )
    saved = result.rowcount == 1
    if saved:
        session.commit()
    else:
        session.rollback()  # also drops the history entry
    session.refresh(document)
    if not saved:
        raise HTTPException(409, {
            "message": "Someone else saved this document after you opened it",
            "current_version": document.version,
        })
    live.run_soon(live.broadcast, document_id, {
        "type": "saved", "tab": body.tab,
        "version": document.version, "content": document.content}, body.tab)
    return full_json(document, user, session)


@app.delete("/api/documents/{document_id}", status_code=204)
def delete_document(document_id: int, user: User = Depends(current_user),
                    session: Session = Depends(get_session)):
    find_owned_document(document_id, user, session)
    session.execute(delete(Version).where(Version.document_id == document_id))
    session.execute(delete(Share).where(Share.document_id == document_id))
    session.execute(delete(Document).where(Document.id == document_id))
    session.commit()
    live.run_soon(live.disconnect, document_id, None)


# ---------- Version history ----------

@app.get("/api/documents/{document_id}/versions")
def list_versions(document_id: int, user: User = Depends(current_user),
                  session: Session = Depends(get_session)):
    find_document(document_id, user, session)
    rows = session.execute(
        select(Version.id, Version.saved_at, User.name).join(User, User.id == Version.saved_by)
        .where(Version.document_id == document_id).order_by(Version.id.desc())
    )
    return [{"id": row.id, "saved_at": as_utc(row.saved_at).isoformat(), "saved_by": row.name}
            for row in rows]


@app.get("/api/documents/{document_id}/versions/{version_id}")
def open_version(document_id: int, version_id: int, user: User = Depends(current_user),
                 session: Session = Depends(get_session)):
    find_document(document_id, user, session)
    version = session.get(Version, version_id)
    if version is None or version.document_id != document_id:
        raise HTTPException(404, "Version not found")
    return {"id": version.id, "content": version.content}


# ---------- Sharing (owner only) ----------

@app.get("/api/documents/{document_id}/shares")
def list_shares(document_id: int, user: User = Depends(current_user),
                session: Session = Depends(get_session)):
    find_owned_document(document_id, user, session)
    return [{**user_json(person), "role": session.get(Share, (document_id, person.id)).role}
            for person in people_with_access(document_id, session)]


@app.post("/api/documents/{document_id}/shares", status_code=201)
def add_share(document_id: int, body: ShareRequest, user: User = Depends(current_user),
              session: Session = Depends(get_session)):
    find_owned_document(document_id, user, session)
    person = session.get(User, body.user_id)
    if person is None:
        raise HTTPException(404, "User not found")
    if person.id == user.id:
        raise HTTPException(400, "You already own this document")
    # Sharing again with the same person only changes their role.
    session.merge(Share(document_id=document_id, user_id=person.id, role=body.role))
    session.commit()
    # Their browser reconnects by itself and then finds out about the new role.
    live.run_soon(live.disconnect, document_id, person.email)
    return {**user_json(person), "role": body.role}


@app.delete("/api/documents/{document_id}/shares/{user_id}", status_code=204)
def remove_share(document_id: int, user_id: int, user: User = Depends(current_user),
                 session: Session = Depends(get_session)):
    find_owned_document(document_id, user, session)
    session.execute(delete(Share).where(Share.document_id == document_id, Share.user_id == user_id))
    session.commit()
    if person := session.get(User, user_id):
        live.run_soon(live.disconnect, document_id, person.email)
