"""Database connection and tables."""
import os

from dotenv import load_dotenv
from sqlalchemy import JSON, DateTime, ForeignKey, String, create_engine, func, inspect, select, text
from sqlalchemy.orm import DeclarativeBase, Mapped, Session, mapped_column

from passwords import hash_password

load_dotenv()  # read the .env file, if there is one


def database_url() -> str:
    """Use Postgres when DATABASE_URL is set, otherwise a local SQLite file."""
    url = os.getenv("DATABASE_URL", "").strip() or "sqlite:///local.db"
    # Neon gives "postgresql://...". SQLAlchemy also needs the driver name.
    if url.startswith("postgresql://"):
        url = url.replace("postgresql://", "postgresql+psycopg://", 1)
    return url


# pool_pre_ping checks a connection still works before using it (Neon sleeps when idle).
engine = create_engine(database_url(), pool_pre_ping=True)


class Base(DeclarativeBase):
    pass


class User(Base):
    __tablename__ = "users"
    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(100))
    email: Mapped[str] = mapped_column(String(200), unique=True)


class Document(Base):
    __tablename__ = "documents"
    id: Mapped[int] = mapped_column(primary_key=True)
    owner_id: Mapped[int] = mapped_column(ForeignKey("users.id"))
    title: Mapped[str] = mapped_column(String(200))
    content: Mapped[dict] = mapped_column(JSON)  # Quill's own format: text plus formatting
    version: Mapped[int] = mapped_column(default=1)  # goes up by 1 on every save
    updated_at: Mapped[object] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )


class Share(Base):
    """One row means: this user can open this document. The role says if they can also edit it."""
    __tablename__ = "shares"
    document_id: Mapped[int] = mapped_column(ForeignKey("documents.id"), primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id"), primary_key=True)
    role: Mapped[str] = mapped_column(String(10), default="editor", server_default="editor")


class Version(Base):
    """A copy of the document at one moment, so older text can be brought back."""
    __tablename__ = "versions"
    id: Mapped[int] = mapped_column(primary_key=True)
    document_id: Mapped[int] = mapped_column(ForeignKey("documents.id"), index=True)
    saved_by: Mapped[int] = mapped_column(ForeignKey("users.id"))
    saved_at: Mapped[object] = mapped_column(DateTime(timezone=True))
    content: Mapped[dict] = mapped_column(JSON)


class Password(Base):
    """Kept apart from users, so a password hash is never sent out with a user by mistake."""
    __tablename__ = "passwords"
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id"), primary_key=True)
    password_hash: Mapped[str] = mapped_column(String(200))


# Test accounts for reviewers. The login page shows them, so they protect nothing private.
DEMO_USERS = [("Alice", "alice@example.com"), ("Bob", "bob@example.com"), ("Carol", "carol@example.com")]
DEMO_PASSWORD = "ajaia-docs-2026"


def setup_database() -> None:
    """Create missing tables, then add the test users and passwords if they are not there yet."""
    Base.metadata.create_all(engine)
    # create_all never changes a table that already exists, so add the newer column ourselves.
    if "role" not in [column["name"] for column in inspect(engine).get_columns("shares")]:
        with engine.begin() as connection:
            connection.execute(text("ALTER TABLE shares ADD COLUMN role VARCHAR(10) NOT NULL DEFAULT 'editor'"))
    with Session(engine) as session:
        if session.scalar(select(User).limit(1)) is None:
            users = [User(name=name, email=email) for name, email in DEMO_USERS]
            session.add_all(users)
            session.flush()  # gives the users their ids
            session.add(Document(owner_id=users[0].id, title="Welcome",
                                 content={"ops": [{"insert": "Hello! Edit me. Changes save by themselves.\n"}]}))
        no_password = select(User).where(User.id.not_in(select(Password.user_id)))
        for user in session.scalars(no_password).all():
            session.add(Password(user_id=user.id, password_hash=hash_password(DEMO_PASSWORD)))
        session.commit()
