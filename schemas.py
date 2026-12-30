"""The shape of the data the browser is allowed to send."""
from typing import Annotated, Literal, Optional

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

MAX_CHARACTERS = 500_000

# Spaces at the ends are removed first, so a title of only spaces is rejected.
Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]


class Attributes(BaseModel):
    """The only formatting we support. Anything else is rejected."""
    model_config = ConfigDict(extra="forbid")
    bold: Optional[bool] = None
    italic: Optional[bool] = None
    underline: Optional[bool] = None
    strike: Optional[bool] = None
    header: Optional[Literal[1, 2, 3]] = None
    list: Optional[Literal["ordered", "bullet"]] = None
    align: Optional[Literal["center", "right", "justify"]] = None  # left is the default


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


class SaveRequest(BaseModel):
    content: Content
    base_version: int  # the version the user had open when they started editing
    keep_previous: bool = False  # always add a new history entry (used when replacing text)


class ShareRequest(BaseModel):
    user_id: int
