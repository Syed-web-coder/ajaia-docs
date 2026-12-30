"""The web server: login, documents and sharing."""
import os
import secrets
from contextlib import asynccontextmanager
from datetime import timezone
from pathlib import Path

from fastapi import Depends, FastAPI, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from sqlalchemy import delete, or_, select, text, update
from sqlalchemy.orm import Session
from starlette.middleware.sessions import SessionMiddleware

from db import Document, Share, User, engine, setup_database
from importer import MAX_FILE_BYTES, ImportProblem, import_file
from schemas import LoginRequest, SaveRequest, ShareRequest, TitleRequest

STATIC = Path(__file__).parent / "static"
EMPTY_CONTENT = {"ops": [{"insert": "\n"}]}


@asynccontextmanager
async def lifespan(app: FastAPI):
    setup_database()  # runs once when the server starts
    yield


app = FastAPI(title="Ajaia Docs", lifespan=lifespan)
# Remembers who is logged in, using a signed cookie the browser can't fake.
app.add_middleware(SessionMiddleware, secret_key=os.getenv("SECRET_KEY") or secrets.token_hex(32))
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


def user_json(user: User) -> dict:
    return {"id": user.id, "name": user.name, "email": user.email}


def summary_json(document: Document, user: User, session: Session) -> dict:
    """What the document list needs."""
    updated = document.updated_at
    if updated.tzinfo is None:  # SQLite forgets the time zone, and we always store UTC
        updated = updated.replace(tzinfo=timezone.utc)
    return {
        "id": document.id,
        "title": document.title,
        "is_owner": document.owner_id == user.id,
        "owner_name": session.get(User, document.owner_id).name,
        "updated_at": updated.isoformat(),
        "preview": "".join(piece["insert"] for piece in document.content["ops"])[:300],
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


# ---------- Login (test users, no passwords) ----------

@app.get("/api/users")
def list_users(session: Session = Depends(get_session)):
    return [user_json(user) for user in session.scalars(select(User).order_by(User.id))]


@app.post("/api/login")
def login(body: LoginRequest, request: Request, session: Session = Depends(get_session)):
    user = session.get(User, body.user_id)
    if user is None:
        raise HTTPException(404, "User not found")
    request.session["user_id"] = user.id
    return user_json(user)


@app.post("/api/logout", status_code=204)
def logout(request: Request):
    request.session.clear()


@app.get("/api/me")
def me(user: User = Depends(current_user)):
    return user_json(user)


# ---------- Documents ----------

@app.get("/api/documents")
def list_documents(user: User = Depends(current_user), session: Session = Depends(get_session)):
    shared_ids = select(Share.document_id).where(Share.user_id == user.id)
    documents = session.scalars(
        select(Document)
        .where(or_(Document.owner_id == user.id, Document.id.in_(shared_ids)))
        .order_by(Document.updated_at.desc(), Document.id.desc())
    )
    return [summary_json(document, user, session) for document in documents]


@app.post("/api/documents", status_code=201)
def create_document(body: TitleRequest, user: User = Depends(current_user),
                    session: Session = Depends(get_session)):
    document = Document(owner_id=user.id, title=body.title, content=EMPTY_CONTENT)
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
    # Save only if nobody else has saved since this user opened the document.
    # The check and the save are one database step, so two saves can't both slip through.
    result = session.execute(
        update(Document)
        .where(Document.id == document_id, Document.version == body.base_version)
        .values(content=body.content.model_dump(exclude_none=True), version=Document.version + 1)
    )
    session.commit()
    session.refresh(document)
    if result.rowcount == 0:
        raise HTTPException(409, {
            "message": "Someone else saved this document after you opened it",
            "current_version": document.version,
        })
    return full_json(document, user, session)


# ---------- Sharing (owner only) ----------

@app.get("/api/documents/{document_id}/shares")
def list_shares(document_id: int, user: User = Depends(current_user),
                session: Session = Depends(get_session)):
    find_owned_document(document_id, user, session)
    people = session.scalars(
        select(User).join(Share, Share.user_id == User.id)
        .where(Share.document_id == document_id).order_by(User.name)
    )
    return [user_json(person) for person in people]


@app.post("/api/documents/{document_id}/shares", status_code=201)
def add_share(document_id: int, body: ShareRequest, user: User = Depends(current_user),
              session: Session = Depends(get_session)):
    find_owned_document(document_id, user, session)
    person = session.get(User, body.user_id)
    if person is None:
        raise HTTPException(404, "User not found")
    if person.id == user.id:
        raise HTTPException(400, "You already own this document")
    session.merge(Share(document_id=document_id, user_id=person.id))  # sharing twice is harmless
    session.commit()
    return user_json(person)


@app.delete("/api/documents/{document_id}/shares/{user_id}", status_code=204)
def remove_share(document_id: int, user_id: int, user: User = Depends(current_user),
                 session: Session = Depends(get_session)):
    find_owned_document(document_id, user, session)
    session.execute(delete(Share).where(Share.document_id == document_id, Share.user_id == user_id))
    session.commit()
