"""Database connection and tables."""
import os

from dotenv import load_dotenv
from sqlalchemy import JSON, DateTime, ForeignKey, String, create_engine, func, select
from sqlalchemy.orm import DeclarativeBase, Mapped, Session, mapped_column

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
    """One row means: this user can open and edit this document."""
    __tablename__ = "shares"
    document_id: Mapped[int] = mapped_column(ForeignKey("documents.id"), primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id"), primary_key=True)


def setup_database() -> None:
    """Create missing tables, then add the test users the first time only."""
    Base.metadata.create_all(engine)
    with Session(engine) as session:
        if session.scalar(select(User).limit(1)):
            return
        alice = User(name="Alice", email="alice@example.com")
        bob = User(name="Bob", email="bob@example.com")
        carol = User(name="Carol", email="carol@example.com")
        session.add_all([alice, bob, carol])
        session.flush()  # gives alice an id
        session.add(Document(owner_id=alice.id, title="Welcome",
                             content={"ops": [{"insert": "Hello! Edit me. Changes save by themselves.\n"}]}))
        session.commit()
