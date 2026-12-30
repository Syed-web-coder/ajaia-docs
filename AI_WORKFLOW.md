# AI workflow note

## Tools

I used **Claude** for planning, writing code, writing tests and checking the live app. It wrote almost all of the code. I decided what to build, tested it as a user, and asked for changes when something was wrong or confusing.

## Where AI sped me up

- The backend, the page and the tests, which I could not have typed in this time.
- Merging two people's text, which is hard to get right by hand.
- Testing. Claude ran two browsers typing at random places and checked that no letters were lost.
- Breaking Google Docs into functional and non-functional requirements, which helped me choose what to build and what to skip.

## What I changed or rejected

- **The first design.** It was too plain. I had the home page and editor redesigned to feel closer to Google Docs.
- **No clear way back.** Testing as Bob, I got stuck inside a document because the only way out was the logo. I asked for a clear button. The browser's Back button works now too.
- **The save warning.** I first chose to warn people when two saves clash. Later I decided that isn't real teamwork, so now both texts are merged.
- **Who is here.** The app showed Bob's initial when only Alice and Carol were in the document. It was listing everyone with access. Now it shows only people who are really there.
- **The logo.** It was the letter A, the same as Alice's initial, which was confusing.
- **The share box.** It was too bare to understand, so I had it rebuilt to show who has access and what they can do.
- **View-only access.** The AI suggested leaving it as a known gap. I disagreed, because it is a basic part of sharing, and had it built.

## What AI got wrong

- It said the Word import had a bug because my file showed bullets everywhere. The version history showed the bullets were added later, in the editor. The import was fine.
- While changing the history code it deleted another function by accident. The automated tests caught it straight away.
- It first showed circles for everyone with access, as described above. The code worked, but the meaning was wrong. Tests did not catch that. I did, by using the app.

## How I checked it

- **Automated tests:** 36 tests, including who can open, rename, share and delete.
- **By hand on the live site:** I created and edited documents, uploaded files, shared between accounts, and typed in the same document from two windows.
- **Two people typing at once:** tested with two browsers on Postgres, including the same spot and a lost connection. Both screens ended up the same with nothing missing.
- **Access rules on the live site:** renaming, sharing and deleting another person's document were all refused.

## What I learned

AI was fast at making things work. It was weaker at noticing what would confuse a person. The most useful thing I did was use the app as Alice, Bob and Carol and say what didn't make sense.
