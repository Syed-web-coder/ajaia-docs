"""Turns a document into a Word file, so people can take their work with them."""
import io
import re

import docx
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.opc.constants import RELATIONSHIP_TYPE
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Pt, RGBColor

ALIGN = {"center": WD_ALIGN_PARAGRAPH.CENTER, "right": WD_ALIGN_PARAGRAPH.RIGHT,
         "justify": WD_ALIGN_PARAGRAPH.JUSTIFY}
MARKS = {"checked": "\u2611 ", "unchecked": "\u2610 "}
NOT_ALLOWED_IN_XML = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]")


def split_lines(content: dict):
    """Yield (pieces, block formatting) for every line. The reverse of importer.add_line."""
    pieces = []
    for piece in content["ops"]:
        formatting = piece.get("attributes", {})
        parts = NOT_ALLOWED_IN_XML.sub("", piece["insert"]).split("\n")
        for part in parts[:-1]:
            if part:
                pieces.append((part, formatting))
            yield pieces, formatting
            pieces = []
        if parts[-1]:
            pieces.append((parts[-1], formatting))
    if pieces:
        yield pieces, {}


def add_words(paragraph, words: str, formatting: dict) -> None:
    run = paragraph.add_run(words)
    run.bold = formatting.get("bold")
    run.italic = formatting.get("italic")
    run.underline = formatting.get("underline")
    run.font.strike = formatting.get("strike")
    if "font" in formatting:
        run.font.name = formatting["font"]
    if "size" in formatting:
        run.font.size = Pt(int(formatting["size"].removesuffix("pt")))
    if "color" in formatting:
        run.font.color.rgb = RGBColor.from_string(formatting["color"][1:].upper())
    if "background" in formatting:
        shading = OxmlElement("w:shd")
        shading.set(qn("w:val"), "clear")
        shading.set(qn("w:fill"), formatting["background"][1:].upper())
        run._r.get_or_add_rPr().append(shading)
    if "link" in formatting:
        link = OxmlElement("w:hyperlink")
        link.set(qn("r:id"), paragraph.part.relate_to(
            formatting["link"], RELATIONSHIP_TYPE.HYPERLINK, is_external=True))
        run._r.addprevious(link)
        link.append(run._r)  # the words move inside the link
        run.underline = True
        if "color" not in formatting:
            run.font.color.rgb = RGBColor(0x05, 0x63, 0xC1)


def new_number_list(document) -> int:
    """Word continues counting from the last numbered list, unless told to start again."""
    style = document.styles["List Number"].element
    first = style.pPr.numPr.numId.val
    numbering = document.part.numbering_part.element
    fresh = numbering.add_num(numbering.num_having_numId(first).abstractNumId.val)
    fresh.add_lvlOverride(ilvl=0).add_startOverride(1)
    return fresh.numId


def to_word(content: dict) -> bytes:
    document = docx.Document()
    document.styles["Normal"].font.name = "Arial"
    document.styles["Normal"].font.size = Pt(11)
    number_list = None  # the numbered list we are in, if any
    for pieces, block in split_lines(content):
        kind = block.get("list")
        if "header" in block:
            paragraph = document.add_heading(level=block["header"])
        elif kind in ("bullet", "ordered"):
            paragraph = document.add_paragraph(style="List Bullet" if kind == "bullet" else "List Number")
        else:
            paragraph = document.add_paragraph(MARKS.get(kind, ""))
        if kind == "ordered":
            number_list = number_list or new_number_list(document)
            paragraph._p.get_or_add_pPr().get_or_add_numPr().get_or_add_numId().val = number_list
        else:
            number_list = None
        if "align" in block:
            paragraph.alignment = ALIGN[block["align"]]
        if "indent" in block:
            paragraph.paragraph_format.left_indent = Cm(1.27 * (block["indent"] + (1 if kind else 0)))
        for words, formatting in pieces:
            add_words(paragraph, words, formatting)
    file = io.BytesIO()
    document.save(file)
    return file.getvalue()
