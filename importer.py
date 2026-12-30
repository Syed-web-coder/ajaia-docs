"""Turns an uploaded .txt, .md or .docx file into Quill content.

Every reader returns (ops, notes). `ops` is the text with its formatting.
`notes` tells the user what we could not bring across.
"""
import io
import zipfile
from pathlib import PurePath

import docx
from docx.oxml.ns import qn
from docx.table import Table
from docx.text.hyperlink import Hyperlink
from markdown_it import MarkdownIt

from schemas import Content

MAX_FILE_BYTES = 5 * 1024 * 1024
MAX_UNZIPPED_BYTES = 50 * 1024 * 1024  # a small .docx can unpack into something huge
IMAGES_SKIPPED = "Images were skipped."
TABLES_SKIPPED = "Tables were skipped."


class ImportProblem(Exception):
    """Something is wrong with the file. The message is shown to the user."""


def add_line(ops: list, pieces: list, block: dict | None = None) -> None:
    """Add one line. `pieces` is a list of (words, formatting).

    In Quill, headings and lists are stored on the line break at the end of the line.
    """
    line_end = {"insert": "\n", "attributes": block} if block else {"insert": "\n"}
    for words, formatting in pieces:
        for number, part in enumerate(words.split("\n")):
            if number > 0:  # there was a line break inside the text
                ops.append(dict(line_end))
            if part:
                ops.append({"insert": part, "attributes": formatting} if formatting else {"insert": part})
    ops.append(dict(line_end))


# ---------- .txt ----------

def decode(data: bytes) -> str:
    encoding = "utf-16" if data[:2] in (b"\xff\xfe", b"\xfe\xff") else "utf-8-sig"
    try:
        words = data.decode(encoding)
    except UnicodeDecodeError:
        raise ImportProblem("This file isn't readable text. Save it as UTF-8 and try again.")
    return words.replace("\r\n", "\n").replace("\r", "\n").replace("\x00", "")


def read_txt(data: bytes):
    ops = []
    add_line(ops, [(decode(data).rstrip("\n"), {})])
    return ops, []


# ---------- .md ----------

def markdown_pieces(token, notes: list) -> list:
    """Turn one line of Markdown into (words, formatting) pieces."""
    pieces, formatting = [], {}
    for part in token.children:
        if part.type == "strong_open":
            formatting = {**formatting, "bold": True}
        elif part.type == "em_open":
            formatting = {**formatting, "italic": True}
        elif part.type in ("strong_close", "em_close"):
            name = "bold" if part.type == "strong_close" else "italic"
            formatting = {key: value for key, value in formatting.items() if key != name}
        elif part.type in ("text", "code_inline"):
            pieces.append((part.content, formatting))
        elif part.type == "softbreak":
            pieces.append((" ", formatting))
        elif part.type == "hardbreak":
            pieces.append(("\n", formatting))
        elif part.type == "image" and IMAGES_SKIPPED not in notes:
            notes.append(IMAGES_SKIPPED)
    return pieces


def read_md(data: bytes):
    ops, notes = [], []
    lists = []      # the lists we are inside, innermost last
    heading = None
    for token in MarkdownIt("commonmark", {"html": False}).parse(decode(data)):
        if token.type == "heading_open":
            heading = min(int(token.tag[1]), 3)  # h4 to h6 become h3
        elif token.type == "heading_close":
            heading = None
        elif token.type in ("bullet_list_open", "ordered_list_open"):
            lists.append("bullet" if token.type.startswith("bullet") else "ordered")
        elif token.type in ("bullet_list_close", "ordered_list_close"):
            lists.pop()
        elif token.type == "inline":
            pieces = markdown_pieces(token, notes)
            block = {"header": heading} if heading else {"list": lists[-1]} if lists else None
            # "- [ ] task" and "- [x] task" are checklist items.
            if lists and pieces and pieces[0][0][:4].lower() in ("[ ] ", "[x] "):
                words, formatting = pieces[0]
                block = {"list": "unchecked" if words[1] == " " else "checked"}
                pieces[0] = (words[4:], formatting)
            if pieces:
                add_line(ops, pieces, block)
        elif token.type in ("fence", "code_block"):
            add_line(ops, [(token.content.rstrip("\n"), {})])
    return ops, notes


# ---------- .docx ----------

def word_list_type(paragraph, document) -> str | None:
    """Is this Word paragraph in a bulleted list, a numbered list, or neither?"""
    style = paragraph.style.name if paragraph.style is not None else ""
    if style.startswith("List Bullet"):
        return "bullet"
    if style.startswith("List Number"):
        return "ordered"
    # Lists made with Word's toolbar buttons point to a separate numbering table.
    properties = paragraph._p.pPr
    numbering = properties.numPr if properties is not None else None
    if numbering is None or numbering.numId is None or numbering.numId.val == 0:
        return None
    level = numbering.ilvl.val if numbering.ilvl is not None else 0
    try:
        table = document.part.numbering_part.element
        abstract_id = table.num_having_numId(numbering.numId.val).abstractNumId.val
        place = f'w:abstractNum[@w:abstractNumId="{abstract_id}"]/w:lvl[@w:ilvl="{level}"]'
        kind = table.xpath(f"{place}/w:numFmt/@w:val")
        mark = table.xpath(f"{place}/w:lvlText/@w:val")
    except (KeyError, NotImplementedError):  # the numbering table is missing or incomplete
        return None
    # Word also uses "lists" with no visible mark, for spacing. Those are normal text.
    if not kind or kind[0] == "none" or (mark and not mark[0].strip()):
        return None
    return "bullet" if kind[0] == "bullet" else "ordered"


def word_heading(paragraph) -> int | None:
    """Heading level 1 to 3, or None for normal text."""
    style = paragraph.style
    if style is not None and style.name == "Title":
        return 1
    while style is not None:  # a custom style can be based on a heading
        if style.name.startswith("Heading ") and style.name[8:].isdigit():
            return min(int(style.name[8:]), 3)
        style = style.base_style
    # Some files mark headings with an outline level: 0 is heading 1, and 9 is normal text.
    level = paragraph._p.xpath("w:pPr/w:outlineLvl/@w:val")
    if not level and paragraph.style is not None:
        level = paragraph.style.element.xpath("w:pPr/w:outlineLvl/@w:val")
    return min(int(level[0]) + 1, 3) if level and int(level[0]) < 9 else None


def word_pieces(paragraph) -> list:
    pieces = []
    for item in paragraph.iter_inner_content():
        for run in (item.runs if isinstance(item, Hyperlink) else [item]):
            formatting = {}
            if run.bold:
                formatting["bold"] = True
            if run.italic:
                formatting["italic"] = True
            if run.underline:
                formatting["underline"] = True
            pieces.append((run.text, formatting))
    return pieces


def read_docx(data: bytes):
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as package:
            if sum(entry.file_size for entry in package.infolist()) > MAX_UNZIPPED_BYTES:
                raise ImportProblem("This Word file is too large to open.")
        document = docx.Document(io.BytesIO(data))
        items = list(document.iter_inner_content())
    except ImportProblem:
        raise
    except Exception:  # a damaged file can fail in many different ways
        raise ImportProblem("This Word file is damaged or isn't a real .docx file.")

    ops, notes = [], []
    body = document.element.body
    if any(True for _ in body.iter(qn("w:drawing"), qn("w:pict"))):
        notes.append(IMAGES_SKIPPED)
    for item in items:
        if isinstance(item, Table):
            if TABLES_SKIPPED not in notes:
                notes.append(TABLES_SKIPPED)
            continue
        block = None
        if level := word_heading(item):
            block = {"header": level}
        elif list_type := word_list_type(item, document):
            block = {"list": list_type}
        add_line(ops, word_pieces(item), block)
    return ops, notes


# ---------- The one function main.py uses ----------

READERS = {".txt": read_txt, ".md": read_md, ".docx": read_docx}


def import_file(filename: str, data: bytes) -> tuple[str, dict, list]:
    """Return (title, content, notes), or raise ImportProblem."""
    path = PurePath(filename)
    reader = READERS.get(path.suffix.lower())
    if reader is None:
        raise ImportProblem("Only .txt, .md and .docx files can be uploaded.")
    if not data:
        raise ImportProblem("This file is empty.")
    if len(data) > MAX_FILE_BYTES:
        raise ImportProblem("This file is too big. The limit is 5 MB.")
    ops, notes = reader(data)
    if not any(op["insert"].strip() for op in ops):
        raise ImportProblem("No text was found in this file.")
    try:
        content = Content(ops=ops)  # the same checks as a normal save
    except ValueError:
        raise ImportProblem("This document is too long. The limit is 500,000 characters.")
    title = path.stem.strip()[:200] or "Untitled document"
    return title, content.model_dump(exclude_none=True), notes
