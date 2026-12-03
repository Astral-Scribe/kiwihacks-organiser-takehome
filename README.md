# Nest check-in

A small check-in / check-out tool for hackathon staff, built as an MVP of a feature for the Nest event platform. Staff search for an attendee, tap once to check them in or out, and always see how many people are in, how many registered, and who needs investigating (for example, under-18s who are checked in without a completed parental consent form).

**Screen recording:** [`docs/demo.mp4`](docs/demo.mp4)

![Demo preview](docs/demo-preview.gif)

## Screenshots

| | |
|---|---|
| ![Main list](docs/screenshots/01-main-list.png) **Main view.** Live "checked in of registered" counter and progress bar, search, filter tabs, and warning banners. | ![Same-name search](docs/screenshots/02-search-same-name.png) **Search.** Two attendees named Liam Chen are shown separately with date of birth, consent status and a "same name" badge. |
| ![Same-name confirm](docs/screenshots/03-same-name-confirm.png) **Same-name check-in.** Staff are asked to confirm the right person by date of birth before checking in. | ![Missing consent](docs/screenshots/04-missing-consent.png) **Missing consent.** Staff can record the form as received, or check in anyway (which stays flagged). |
| ![Issues tab](docs/screenshots/05-issues-tab.png) **Issues tab.** Everyone to investigate in one place: no consent form, impossible date of birth, incomplete name. | ![Conflict](docs/screenshots/06-conflict-two-staff.png) **Two desks, one person.** The second desk is told who got there first instead of silently overwriting. |
| ![Offline](docs/screenshots/07-offline.png) **Connection lost.** Clear banner, actions paused, last known data kept, and nothing is changed behind staff's back. | ![Activity log](docs/screenshots/08-activity-log.png) **Activity log.** Every check-in, check-out and consent change: who, what, when. |
| ![Mobile](docs/screenshots/09-mobile.png) **Phone layout.** Staff can use it on a phone or tablet at the door. | |

## Run it
Download the repository, go to the nest-checkin folder, and follow the below

Needs only **Python 3.8+**. There is nothing to install: no packages, no database server.

```
python3 server.py                          # open http://localhost:25568 
EVENT_DATE=2026-12-05 python3 server.py    # judge ages on the event day (default: today)
PORT=9000 HOST=0.0.0.0 python3 server.py   # let other devices on the same wifi connect
python3 test_server.py                     # 12 server tests
```

The first run loads `checkin-demo-attendees.csv` into a SQLite file (`checkin.db`). Delete that file to reset.

Or there is a live demo, link in the form I submitted
## How it works

A small Python server (standard library only) keeps every attendee and a log of every change in SQLite, and serves a single static web page that staff open in any browser. The page loads the full attendee list, filters and searches it instantly in the browser, and refreshes it every four seconds (and whenever the tab regains focus) so several staff members see each other's changes. The server is the single source of validation, so every check-in, check-out or consent change is sent along with the state the staff member's screen believes the person is in, and the server compares that with its own knowledge inside a lock before writing the change and its log entry in one transaction. Ages are calculated on the event date, and an unknown or impossible date of birth is treated as "consent required" so nobody is ever assumed to be an adult by mistake.

### Design decisions

- **Warn, don't hard-block, on missing consent.** Staff can record the form as received (one tap, logged) or choose a clearly red "check in anyway". The person then stays flagged until it is resolved. A hard block would strand a real attendee at the door; silent acceptance would defeat the point.
- **Server-side checks, not just UI checks.** The browser disables buttons, but the real protection against double submits and conflicts is in the server, so it holds even with two laptops or a flaky connection.
- **Standard library and SQLite.** One command to run on a staff laptop at a venue, nothing to install, and the data survives a restart.
- **Polling, not websockets.** Simple and reliable on poor venue wifi; four seconds is fast enough for a check-in desk.
- **Actions are by id, never by name**, because names are not unique.
- **AI assistance:** built with help from Claude (debugging and making my readme better mainly).

## Edge cases and errors considered

### Data (several found in the supplied demo CSV)
- **Two people with the same name** (Liam Chen, ids 1 and 7, different dates of birth). Every action uses the id. Both rows show a "same name" badge and their date of birth, and check-in asks staff to confirm the right person.
- **Date of birth in the future** (id 16). Age becomes unknown, consent is treated as required, and the record is flagged "Date of birth is in the future". Unparseable dates are handled the same way ("Date of birth invalid").
- **Missing last name** (id 41). The record imports, is searchable and visible, and is flagged "Name incomplete" (a missing first name is treated the same way).
- **Already checked in without a consent form** (id 38). Shown in a red banner at the top of every screen and under the Issues tab from the first load.
- **Names with macrons, apostrophes, hyphens and multi-word surnames** (Tāne Rāwiri, Ciarán O'Brien, Grace Taylor-Smith, Lucas van der Berg). Search ignores accents and punctuation, so "tane", "obrien" and "taylor smith" all work.
- **Word order and partial words in search.** "chen liam" and "li ch" both find Liam Chen. A search with no match explains itself instead of showing a blank screen.
- **Age is judged on the event date, not today**, including the exact birthday boundary (tested). Adults (18+) do not need consent.
- **Malformed CSV rows** are skipped without aborting the import; a byte-order mark and `true`/`1`/`yes` variants are accepted; re-running never creates duplicates; a missing CSV starts an empty event instead of crashing.
- **Very long lists** render at most 200 rows with a "keep typing to narrow" hint, so the page stays fast.

### Human errors
- **Double tap or double submit.** The button disables while a request is in flight, and the server also refuses a repeat ("Already checked in by Sam").
- **Wrong person tapped.** A 5-second Undo on every check-in and check-out, plus a full activity log.
- **Two staff acting on the same person at once.** The server compares the state each screen believed with the real state. The late one is told who got there first and the row refreshes. A test fires six simultaneous check-ins and exactly one succeeds; the screen recording shows the conflict message.
- **Stale screens.** Refresh every four seconds and on tab focus; the refresh is skipped while an action is in flight so it cannot overwrite a pending change.
- **No staff name entered.** Actions are blocked until a name is entered, so every change is traceable. The name is remembered in the browser.
- **Consent form turns up at the desk.** "Consent form received" records it (logged) and checks the person in only if the save succeeded. Recording consent twice from two desks is refused cleanly.
- **Staff need to admit someone without consent.** Possible only through an explicit red "check in anyway" button; the person stays flagged.
- **Typos in search.** Matching is forgiving of accents, case, punctuation and word order.

### Technical errors
- **Server unreachable or network drops.** A banner appears, buttons are disabled, the last known list stays visible, a failed action says "nothing was changed", and the page recovers by itself when the connection returns.
- **Bad requests.** Malformed JSON, a bad Content-Length, an unknown attendee or an unknown route return a clear 400/404 and never crash the server; request bodies are capped at 10 KB; any unexpected error returns a JSON 500 rather than hanging the connection.
- **Database busy.** Returns a 503 "please retry" message instead of failing silently.
- **Concurrent writes.** A write lock plus SQLite WAL mode keep "check, then write" atomic, and the state change and its log row commit together.
- **Server restart.** All state lives in SQLite, so nothing is lost.
- **Invalid `EVENT_DATE`.** The server refuses to start with a clear message instead of guessing.
- **Names containing HTML.** Rendered as text, never as markup.
- **Path traversal.** Static files are served only from a filename whitelist (one optional `fonts/` or `img/` folder, no `..` or slashes, known file types); tested against `/static/../server.py` and similar.
- **Missing brand fonts or logo.** The page falls back to system fonts and hides the logo rather than showing broken images.

### Known limitations (deliberately out of scope for an MVP)
- No login: the staff name is self-declared. Run it on a private network, or put a passcode or SSO in front of it. It holds children's names and dates of birth, so it should not be on the open internet as it stands.
- People already checked in when the CSV was loaded have no recorded check-in time or staff member.
- Consent cannot be un-recorded, and attendees cannot be added or edited in the app.
- Search runs in the browser over the full list: fine for hundreds to a few thousand attendees, not tens of thousands.
- On a phone the two warning banners take up a lot of vertical space.
- The server logic has automated tests; the browser behaviour was checked with a scripted headless-browser run (not included), not an automated test in this repo.

## What I would improve with more time

1. **Authentication and roles.** Individual staff logins (or SSO with Nest) instead of a typed name, so the audit log is trustworthy and organisers can see who did what.
2. **Real-time updates** with server-sent events or websockets instead of polling, and fetching only what changed.
3. **Offline-first check-in.** A service worker that queues check-ins when venue wifi fails and syncs them safely when it returns, rather than pausing the desk.
4. **Connect to Nest directly** instead of a CSV: live registrations and consent status, with late registrations appearing without a re-import.
5. **Faster desk flow:** QR or barcode scanning from a boarding pass, and server-side search for very large events.
6. **A proper audit trail and exports:** a CSV report of attendance and a "who is on site right now" view for emergencies, with the ability to correct a consent record with a reason.
7. **Accessibility and mobile polish:** a compact banner on phones, a full keyboard and screen-reader audit, and larger touch targets for tablets.

## Project layout

```
server.py                     backend: SQLite, rules (age, consent, conflicts), web server
test_server.py                server tests (temporary database, never your real one)
checkin-demo-attendees.csv    demo data
static/index.html             the staff page
static/checkin.js             behaviour: search, check-in flow, polling, dialogs
static/checkinstyle.css       styling; all colours are variables in :root
static/fonts/, static/img/    drop brand fonts and logo.png here (optional)
docs/                         screenshots and screen recording
```