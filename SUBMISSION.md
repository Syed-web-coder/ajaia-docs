# Ajaia Docs: submission

**Syed Mubasheer Uddin** (syedmubasheer100@gmail.com)

| | |
|---|---|
| Live app | https://ajaia-docs-sve6.onrender.com |
| Video | VIDEO_LINK_HERE |
| Google Drive folder | DRIVE_LINK_HERE |

The free server sleeps when idle, so the first visit can take up to a minute.

## Test accounts

`alice@example.com`, `bob@example.com` and `carol@example.com`. The password for all three is `ajaia-docs-2026`. Clicking a name on the login page fills in the form.

**To test sharing:** sign in as Alice, share a document with Bob, then sign in as Bob in an incognito window. Open it in both and type at the same time.

## What is included

- `ajaia-docs.zip`: the source code, with sample files to upload
- `README.md`: how to run, test and deploy it
- `ARCHITECTURE.md`: decisions, trade-offs and limits
- `AI_WORKFLOW.md`: how I used AI, what I changed and how I checked it
- `SUBMISSION.md`: this file
- `video-link.txt`: the walkthrough video

## What is working

- Create, rename, edit, autosave, reopen and delete documents
- Bold, italic, underline, headings, lists, checklists, fonts, sizes, colours, links and alignment
- Upload `.txt`, `.md` and `.docx` as new documents, and download as Word, text or PDF
- Sharing with an Owner, Editors and Viewers, and separate "My documents" and "Shared with me" lists
- Two or more people typing in the same document, with cursors and who is here
- Version history with restore
- Open tasks: unticked checklist items from all your documents, on the home page
- Login with hashed passwords, and access checked on the server
- 36 automated tests

## What is incomplete

- Images and tables in Word files are skipped, with a message.
- No sign-up or password reset. There are three test accounts.
- Deleting is permanent.
- Live editing works with one server only.

## What I would build next with another 2-4 hours

1. A bin, so deleted documents can be brought back
2. Assigning an open task to a person, with a due date
3. Sign-up with email verification
