"""Finds the unticked checklist items in a document."""


def open_tasks(content: dict) -> list[str]:
    """Return the text of every unticked item that isn't empty.

    Quill stores "this line is a checklist item" on the line break at the end of the line,
    so we collect the words of a line first and decide when its line break arrives.
    """
    tasks, line = [], ""
    for piece in content["ops"]:
        parts = piece["insert"].split("\n")
        for part in parts[:-1]:  # each of these ended with a line break
            line += part
            if piece.get("attributes", {}).get("list") == "unchecked" and line.strip():
                tasks.append(line.strip())
            line = ""
        line += parts[-1]
    return tasks
