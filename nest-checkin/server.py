#!/usr/bin/env python3
"""Nest hackathon check-in MVP. Stdlib only: Python 3.8+, SQLite, no installs.

Run:  python3 server.py            (http://localhost:25568)
Env:  PORT, HOST (default 0.0.0.0 so staff on the same wifi can connect),
      EVENT_DATE=YYYY-MM-DD (age is judged on this date; default today),
      DB_PATH, CSV_PATH
"""
import csv, json, os, re, sqlite3, sys, threading
from datetime import date, datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

#Config
HERE = os.path.dirname(os.path.abspath(__file__))
DB_PATH = os.environ.get("DB_PATH", os.path.join(HERE, "checkin.db"))
CSV_PATH = os.environ.get("CSV_PATH", os.path.join(HERE, "checkin-demo-attendees.csv"))
PORT = int(os.environ.get("PORT", "25568"))
HOST = os.environ.get("HOST", "0.0.0.0")
try:
    EVENT_DATE = date.fromisoformat(os.environ.get("EVENT_DATE", "")) if os.environ.get("EVENT_DATE") else date.today()
except ValueError:
    sys.exit("EVENT_DATE must be YYYY-MM-DD")

write_lock = threading.Lock()  # SQLite is single-writer anyway; this keeps check-then-write atomic


#Database
def db():
    c = sqlite3.connect(DB_PATH, timeout=10)
    c.row_factory = sqlite3.Row
    c.execute("PRAGMA journal_mode=WAL")
    return c


def now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def init_db():
    c = db()
    c.executescript("""
    CREATE TABLE IF NOT EXISTS attendees(
      id INTEGER PRIMARY KEY, first_name TEXT NOT NULL, last_name TEXT NOT NULL,
      date_of_birth TEXT NOT NULL, checked_in INTEGER NOT NULL DEFAULT 0,
      consent_signed INTEGER NOT NULL DEFAULT 0,
      last_changed_at TEXT, last_changed_by TEXT);
    CREATE TABLE IF NOT EXISTS log(
      id INTEGER PRIMARY KEY AUTOINCREMENT, attendee_id INTEGER NOT NULL,
      action TEXT NOT NULL, staff TEXT NOT NULL, at TEXT NOT NULL, note TEXT);
    """)
    if c.execute("SELECT COUNT(*) FROM attendees").fetchone()[0] == 0 and os.path.exists(CSV_PATH):
        rows, bad = [], 0
        with open(CSV_PATH, encoding="utf-8-sig", newline="") as f:
            for r in csv.DictReader(f):
                try:
                    rows.append((int(r["id"]), (r["first_name"] or "").strip(), (r["last_name"] or "").strip(),
                                 (r["date_of_birth"] or "").strip(),
                                 1 if r["checked_in"].strip().lower() in ("true", "1", "yes") else 0,
                                 1 if r["consent_signed"].strip().lower() in ("true", "1", "yes") else 0))
                except (KeyError, ValueError, AttributeError):
                    bad += 1  # a malformed row must not stop the import of the rest
        c.executemany("INSERT OR IGNORE INTO attendees(id,first_name,last_name,date_of_birth,checked_in,consent_signed) VALUES(?,?,?,?,?,?)", rows)
        c.commit()
        print(f"Imported {len(rows)} attendees from CSV ({bad} unreadable rows skipped).")
    c.close()


#Attendee logic
def age_on(dob_str):
    """Returns (age or None, problem or None). Bad/future DOBs return None so we never silently treat them as adults."""
    try:
        dob = date.fromisoformat(dob_str)
    except ValueError:
        return None, "invalid_dob"
    if dob > EVENT_DATE:
        return None, "future_dob"
    if dob.year < 1900:
        return None, "invalid_dob"
    return EVENT_DATE.year - dob.year - ((EVENT_DATE.month, EVENT_DATE.day) < (dob.month, dob.day)), None


def present(r, dupes):
    age, dob_problem = age_on(r["date_of_birth"])
    # Unknown age => assume consent IS required (safe default).
    needs_consent = age is None or age < 18
    key = (r["first_name"].strip().casefold(), r["last_name"].strip().casefold())
    issues = []
    if r["checked_in"] and needs_consent and not r["consent_signed"]:
        issues.append("checked_in_no_consent")
    if dob_problem:
        issues.append(dob_problem)
    if not r["first_name"] or not r["last_name"]:
        issues.append("missing_name")
    return {
        "id": r["id"], "first_name": r["first_name"], "last_name": r["last_name"],
        "date_of_birth": r["date_of_birth"], "age": age, "needs_consent": needs_consent,
        "consent_signed": bool(r["consent_signed"]), "checked_in": bool(r["checked_in"]),
        "duplicate_name": dupes.get(key, 0) > 1,
        "last_changed_at": r["last_changed_at"], "last_changed_by": r["last_changed_by"],
        "issues": issues,
    }


def all_attendees(c):
    rows = c.execute("SELECT * FROM attendees ORDER BY last_name COLLATE NOCASE, first_name COLLATE NOCASE").fetchall()
    dupes = {}
    for r in rows:
        k = (r["first_name"].strip().casefold(), r["last_name"].strip().casefold())
        dupes[k] = dupes.get(k, 0) + 1
    people = [present(r, dupes) for r in rows]
    return {
        "attendees": people,
        "stats": {"registered": len(people), "checked_in": sum(p["checked_in"] for p in people)},
        "event_date": EVENT_DATE.isoformat(), "server_time": now(),
    }


#Actions
def set_state(attendee_id, action, expected_checked_in, staff):
    """action: checkin | checkout | consent. expected_checked_in guards against two staff acting on stale screens."""
    staff = (staff or "").strip()[:60]
    if not staff:
        return 400, {"error": "Enter your name (top right) so changes can be traced."}
    with write_lock:
        c = db()
        try:
            r = c.execute("SELECT * FROM attendees WHERE id=?", (attendee_id,)).fetchone()
            if not r:
                return 404, {"error": "Attendee not found."}
            if action in ("checkin", "checkout"):
                want = 1 if action == "checkin" else 0
                if r["checked_in"] == want:
                    # Idempotent: double-tap / retry / another staff member got there first. Not an error to the user,
                    # but flagged so the UI can say so instead of pretending it did the work.
                    return 409, {"error": f"Already checked {'in' if want else 'out'}"
                                 + (f" by {r['last_changed_by']}" if r["last_changed_by"] else "") + ".",
                                 "attendee": one(c, attendee_id)}
                if expected_checked_in is not None and bool(expected_checked_in) != bool(r["checked_in"]):
                    return 409, {"error": "This record changed on another device. Review and try again.",
                                 "attendee": one(c, attendee_id)}
                c.execute("UPDATE attendees SET checked_in=?, last_changed_at=?, last_changed_by=? WHERE id=?",
                          (want, now(), staff, attendee_id))
                c.execute("INSERT INTO log(attendee_id,action,staff,at) VALUES(?,?,?,?)", (attendee_id, action, staff, now()))
            elif action == "consent":
                if r["consent_signed"]:
                    return 409, {"error": "Consent is already recorded.", "attendee": one(c, attendee_id)}
                c.execute("UPDATE attendees SET consent_signed=1 WHERE id=?", (attendee_id,))
                c.execute("INSERT INTO log(attendee_id,action,staff,at,note) VALUES(?,?,?,?,?)",
                          (attendee_id, "consent_recorded", staff, now(), "Marked received by staff"))
            else:
                return 400, {"error": "Unknown action."}
            c.commit()
            return 200, {"attendee": one(c, attendee_id)}
        finally:
            c.close()


def one(c, attendee_id):
    data = all_attendees(c)
    return next(p for p in data["attendees"] if p["id"] == attendee_id)


def recent_log(c, limit=50):
    rows = c.execute("""SELECT l.id,l.action,l.staff,l.at,l.note,a.first_name,a.last_name,a.id AS attendee_id
                        FROM log l JOIN attendees a ON a.id=l.attendee_id ORDER BY l.id DESC LIMIT ?""", (limit,)).fetchall()
    return [dict(r) for r in rows]


#Web server
class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send(self, code, obj=None, ctype="application/json", raw=None, cache=False):
        body = raw if raw is not None else json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype + ("; charset=utf-8" if any(k in ctype for k in ("text", "json", "javascript")) else ""))
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "public, max-age=3600" if cache else "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = urlparse(self.path).path
        try:
            if path in ("/", "/index.html"):
                with open(os.path.join(HERE, "static", "index.html"), "rb") as f:
                    return self.send(200, ctype="text/html", raw=f.read())
            m = re.fullmatch(r"/static/((?:fonts/|img/)?[A-Za-z0-9_.-]+)", path)
            if m:  # whitelist: one optional subfolder, safe filename characters only (no "..", no slashes)
                types = {".css": "text/css", ".js": "application/javascript",
                         ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf", ".otf": "font/otf",
                         ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".svg": "image/svg+xml"}
                fp = os.path.join(HERE, "static", *m.group(1).split("/"))
                ext = os.path.splitext(fp)[1].lower()
                if ext in types and os.path.isfile(fp):
                    with open(fp, "rb") as f:
                        return self.send(200, ctype=types[ext], raw=f.read(), cache=ext not in (".css", ".js"))
                return self.send(404, {"error": "Not found"})
            c = db()
            try:
                if path == "/api/attendees":
                    return self.send(200, all_attendees(c))
                if path == "/api/log":
                    return self.send(200, {"log": recent_log(c)})
            finally:
                c.close()
            self.send(404, {"error": "Not found"})
        except Exception as e:  # never leak a stack trace or hang the connection
            self.send(500, {"error": "Server error. Please retry.", "detail": str(e)})

    def do_POST(self):
        m = re.fullmatch(r"/api/attendees/(\d+)/(checkin|checkout|consent)", urlparse(self.path).path)
        if not m:
            return self.send(404, {"error": "Not found"})
        try:
            n = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(min(n, 10_000)) or b"{}")
            if not isinstance(body, dict):
                raise ValueError
        except (ValueError, json.JSONDecodeError):
            return self.send(400, {"error": "Bad request."})
        try:
            code, obj = set_state(int(m.group(1)), m.group(2), body.get("expected_checked_in"), body.get("staff"))
            self.send(code, obj)
        except sqlite3.OperationalError:
            self.send(503, {"error": "Database busy. Please retry."})
        except Exception as e:
            self.send(500, {"error": "Server error. Please retry.", "detail": str(e)})


if __name__ == "__main__":
    init_db()
    print(f"Nest check-in running on http://localhost:{PORT}  (event date for age checks: {EVENT_DATE})")
    ThreadingHTTPServer((HOST, PORT), H).serve_forever()
