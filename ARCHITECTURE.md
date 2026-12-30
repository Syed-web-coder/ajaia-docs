# Architecture note

## The shape of it

One FastAPI server does everything: it sends the page, answers the API and keeps live connections open. The page is plain HTML, CSS and JavaScript with the Quill editor. Data is in Postgres on Neon.

I chose one service because it is quick to deploy, easy to run and easy to review. There is no build step.

## What I prioritized

1. **Never losing someone's work.** Autosave, version history, and merging when two people type.
2. **Clear sharing.** One owner, Viewers who can read, Editors who can change the text, and a visible difference between "My documents" and "Shared with me".
3. **An editor that feels familiar.** I compared Google Docs with this app and copied the parts people use every day.

## Key decisions

**Documents are stored as Quill's own format (JSON), not HTML.** The server only accepts formatting on a fixed list. Unknown formatting and unsafe links such as `javascript:` are refused.

**Every document has a version number.** A save says which version it started from. If someone else saved in between, the server refuses it, so nothing is overwritten by accident.

**The browser merges.** It remembers the last text both people had. When a newer text arrives, it works out what they changed and what I changed, and fits both together. If both type in the same place, both texts are kept.

**WebSockets make it quick.** While two people are in a document, text is sent a few times a second and the server pushes it to the other person. A check every 5 seconds is the backup if the connection drops.

**History groups saves.** Autosave would create hundreds of versions, so saves close together share one entry. The original text always keeps its own.

**Open tasks are read from the documents, not stored separately.** They can't be out of date. With thousands of documents this would be slow, and I would then store them in their own table.

**Access is checked on the server for every request.** Someone without access gets "not found", so they can't learn which documents exist. Hiding the toolbar from a Viewer is only for clarity. The server is what refuses their changes. Changing a role or removing a person takes effect straight away, even if they have the document open.

## Left out on purpose

| Left out | Why |
|---|---|
| Sign-up and password reset | They need email sending, and three test accounts are quicker for a review |
| Comments and suggestions | A large feature that needs its own design |
| Images and tables | They need file storage and a more complex editor |

## Known limits

- **One server only.** Who is in a document is kept in memory. More servers would need something like Redis between them.
- **Merging happens between saves, not for every key press.** It is simpler than what Google Docs does, and works well for a few people.
- **Deleting is permanent.** There is no bin.
- **No limit on login attempts.** Real accounts would need one.
