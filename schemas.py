"""The shape of the data the browser is allowed to send."""
from typing import Annotated, Literal, Optional

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

MAX_CHARACTERS = 500_000

# Spaces at the ends are removed first, so a title of only spaces is rejected.
Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]


Colour = Annotated[str, StringConstraints(pattern=r"^#[0-9a-fA-F]{6}$")]
# Only web, email and phone links. This blocks "javascript:" links, which could run code.
Link = Annotated[str, StringConstraints(pattern=r"^(https?://|mailto:|tel:)\S+$|^about:blank$", max_length=2000)]


class Attributes(BaseModel):
    """The only formatting we support. Anything else is rejected."""
    model_config = ConfigDict(extra="forbid")
    bold: Optional[bool] = None
    italic: Optional[bool] = None
    underline: Optional[bool] = None
    strike: Optional[bool] = None
    header: Optional[Literal[1, 2, 3]] = None
    list: Optional[Literal["ordered", "bullet", "checked", "unchecked"]] = None
    indent: Optional[Literal[1, 2, 3, 4, 5, 6, 7, 8]] = None
    align: Optional[Literal["center", "right", "justify"]] = None  # left is the default
    font: Optional[Literal["Georgia", "Times New Roman", "Verdana", "Courier New"]] = None  # or Arial
    size: Optional[Literal["8pt", "9pt", "10pt", "12pt", "14pt", "18pt", "24pt", "30pt", "36pt"]] = None  # or 11
    color: Optional[Colour] = None
    background: Optional[Colour] = None
    link: Optional[Link] = None


class Piece(BaseModel):
    """One piece of text with its formatting."""
    model_config = ConfigDict(extra="forbid")
    insert: str
    attributes: Optional[Attributes] = None


class Content(BaseModel):
    ops: list[Piece]

    @model_validator(mode="after")
    def check_size(self):
        if sum(len(piece.insert) for piece in self.ops) > MAX_CHARACTERS:
            raise ValueError("Document is too long")
        return self


class LoginRequest(BaseModel):
    email: str = Field(max_length=200)
    password: str = Field(max_length=200)


class TitleRequest(BaseModel):
    title: Title


class CreateRequest(BaseModel):
    title: Title = "Untitled document"
    template: Optional[str] = None  # the name of a template, or nothing for a blank page
    content: Optional[Content] = None  # the text to start with, when saving a copy


class SaveRequest(BaseModel):
    content: Content
    base_version: int  # the version the user had open when they started editing
    tab: str = Field(default="", max_length=50)  # which browser tab is saving
    keep_previous: bool = False  # always add a new history entry (used when replacing text)


class ShareRequest(BaseModel):
    user_id: int
    role: Literal["viewer", "editor"] = "editor"
