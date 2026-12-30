"""Open connections (WebSockets) to the browsers that have a document open.

The server uses them to push new text, cursors and "who is here" straight away.
They are kept in memory, which is fine for one server. With several servers,
messages would have to travel between them, for example through Redis.
"""
import asyncio

from anyio import from_thread
from fastapi import WebSocket

# {document id: {connection: (user name, tab id)}}. Only changed from the event loop.
rooms: dict[int, dict[WebSocket, tuple[str, str]]] = {}
sending: set[asyncio.Task] = set()  # keeps running tasks alive until they finish


async def broadcast(document_id: int, message: dict, skip_tab: str = "") -> None:
    """Send a message to everyone in the document, except one browser tab."""
    for socket, (_, tab) in list(rooms.get(document_id, {}).items()):
        if tab != skip_tab:
            try:
                await asyncio.wait_for(socket.send_json(message), timeout=5)
            except Exception:  # that browser has just gone away; its own loop will clean up
                pass


async def announce_people(document_id: int) -> None:
    people = [{"name": name, "tab": tab} for name, tab in rooms.get(document_id, {}).values()]
    await broadcast(document_id, {"type": "people", "people": people})


async def join(document_id: int, socket: WebSocket, name: str, tab: str) -> None:
    rooms.setdefault(document_id, {})[socket] = (name, tab)
    await announce_people(document_id)


async def leave(document_id: int, socket: WebSocket) -> None:
    room = rooms.get(document_id, {})
    room.pop(socket, None)
    if room:
        await announce_people(document_id)
    else:
        rooms.pop(document_id, None)


async def disconnect(document_id: int, name: str | None) -> None:
    """Close the connections of one user, or of everyone, after access is taken away."""
    for socket, (person, _) in list(rooms.get(document_id, {}).items()):
        if name is None or person == name:
            rooms[document_id].pop(socket, None)  # stop sending to it at once
            try:
                await socket.close(code=1008)
            except Exception:  # already closed
                pass
    await announce_people(document_id)


def run_soon(function, *arguments) -> None:
    """Start one of the functions above from a normal (threaded) endpoint, without waiting."""
    def start():
        task = asyncio.get_running_loop().create_task(function(*arguments))
        sending.add(task)
        task.add_done_callback(sending.discard)
    from_thread.run_sync(start)
