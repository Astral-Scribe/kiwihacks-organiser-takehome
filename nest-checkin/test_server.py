import os, tempfile, threading, unittest
d = tempfile.mkdtemp()
os.environ.update(DB_PATH=os.path.join(d, "t.db"), EVENT_DATE="2026-12-05")
import server as s
s.init_db()
_c = s.db(); BASELINE = s.all_attendees(_c)["stats"]; _c.close()  # snapshot before any test mutates data

def get(i):
    c = s.db(); r = s.one(c, i); c.close(); return r

class T(unittest.TestCase):
    def test_import_counts(self):
        self.assertEqual(BASELINE, {"registered": 60, "checked_in": 11})
    def test_duplicate_names_flagged_and_independent(self):
        self.assertTrue(get(1)["duplicate_name"] and get(7)["duplicate_name"])
        self.assertEqual(s.set_state(1, "checkin", False, "Sam")[0], 200)
        self.assertTrue(get(1)["checked_in"]); self.assertFalse(get(7)["checked_in"])
    def test_double_checkin_is_409_not_corrupting(self):
        s.set_state(3, "checkin", False, "A")
        code, body = s.set_state(3, "checkin", False, "B")
        self.assertEqual(code, 409); self.assertIn("A", body["error"])
    def test_stale_screen(self):
        s.set_state(8, "checkin", False, "A")
        self.assertEqual(s.set_state(8, "checkout", False, "B")[0], 409)  # B thought 8 was out
    def test_requires_staff_name(self):
        self.assertEqual(s.set_state(9, "checkin", False, "  ")[0], 400)
    def test_unknown_attendee(self):
        self.assertEqual(s.set_state(9999, "checkin", False, "A")[0], 404)
    def test_checked_in_without_consent_flagged(self):
        self.assertIn("checked_in_no_consent", get(38)["issues"])
        s.set_state(5, "checkin", False, "A")
        self.assertIn("checked_in_no_consent", get(5)["issues"])
        s.set_state(5, "consent", None, "A")
        self.assertNotIn("checked_in_no_consent", get(5)["issues"])
    def test_future_dob_treated_as_needs_consent(self):
        p = get(16); self.assertIn("future_dob", p["issues"]); self.assertTrue(p["needs_consent"]); self.assertIsNone(p["age"])
    def test_missing_last_name(self):
        self.assertIn("missing_name", get(41)["issues"])
    def test_age_boundary(self):
        s.EVENT_DATE = s.date(2027, 1, 22); self.assertEqual(s.age_on("2009-01-22")[0], 18)
        s.EVENT_DATE = s.date(2027, 1, 21); self.assertEqual(s.age_on("2009-01-22")[0], 17)
    def test_concurrent_checkins_only_one_wins(self):
        res = []
        ts = [threading.Thread(target=lambda n=n: res.append(s.set_state(12, "checkin", False, n)[0])) for n in "abcdef"]
        [t.start() for t in ts]; [t.join() for t in ts]
        self.assertEqual(sorted(res), [200] + [409] * 5)
unittest.main()
