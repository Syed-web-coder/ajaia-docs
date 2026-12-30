# Ajaia Docs

A lightweight collaborative document editor inspired by Google Docs. People can write, share a document, and type in it together.

**Live app:** https://ajaia-docs-sve6.onrender.com

The free server sleeps when nobody uses it, so the first visit can take up to a minute.

## Test accounts

Click a name on the login page to fill in the form. The password for all three is `ajaia-docs-2026`.

| Name | Email |
|---|---|
| Alice | alice@example.com |
| Bob | bob@example.com |
| Carol | carol@example.com |

The accounts are public, so please don't put private information in the live app.

## Try it in 3 minutes

1. Sign in as **Alice**. Open a template and change some text. It saves by itself.
2. Click **Share**, add **Bob** as an Editor or a Viewer, then click **Done**.
3. In an incognito window, sign in as **Bob**. The document is under **Shared with me**.
4. Open it in both windows. If Bob is an Editor, type in both at the same time.
5. Add a checklist (**Insert > Checklist**), then go back. The open items are listed on the home page.
6. Click the clock icon to see older versions and restore one.
7. Choose **Upload a file** and pick a file from the `samples` folder.

## Supported files

- **Upload:** `.txt`, `.md` and `.docx`, up to 5 MB. Images and tables are skipped, and the app says so.
- **Download:** Word (`.docx`), text (`.txt`), or PDF through the print window.

## Run it on your computer

You need Python 3.12. No database or account is needed, because it uses a local SQLite file by default.

```bash
python -m venv .venv
source .venv/bin/activate        # Windows (Git Bash): source .venv/Scripts/activate
pip install -r requirements.txt
uvicorn main:app --reload
```

Open http://localhost:8000. The page loads the Quill editor from a CDN, so you need an internet connection.

### Settings (optional)

Copy `.env.example` to `.env` to change these.

| Name | What it does |
|---|---|
| `DATABASE_URL` | A Postgres address. Empty means a local SQLite file. |
| `SECRET_KEY` | Signs the login cookie. Empty means everyone is signed out on restart. |

## Run the tests

```bash
python -m pytest
```

There are 36 tests. They cover login, who can open and change what, saving, merging, version history, upload, Word download, open tasks and live updates. They use a temporary database.

## Deploy

The live app runs on Render, with a Neon Postgres database.

- Build command: `pip install -r requirements.txt`
- Start command: `uvicorn main:app --host 0.0.0.0 --port $PORT`
- Set `DATABASE_URL` and `SECRET_KEY`.

## Files

| File | What is in it |
|---|---|
| `main.py` | The web server: login, documents, sharing, history |
| `live.py` | Open connections for typing together |
| `db.py` | Database tables and test accounts |
| `schemas.py` | Checks on everything the browser sends |
| `importer.py`, `exporter.py` | Reading and writing files |
| `tasks.py` | Finds open checklist items |
| `passwords.py` | Password hashing |
| `static/` | The page: HTML, CSS and JavaScript |
| `templates/` | Starting documents, written in Markdown |
| `tests/` | Automated tests |
