"""Offline migration/reversal proof on a disposable SQLite connection."""
from pathlib import Path
import sqlite3
import unittest

ROOT = Path(__file__).resolve().parents[3]
UP = (ROOT / "migrations/app/0037_board_cases.sql").read_text()
DOWN = (ROOT / "migrations/rollback/0037_board_cases.sql").read_text()


class CaseMigration(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.execute("PRAGMA foreign_keys=ON")
        for table in ("projects", "ai_members", "conversations", "ai_jobs"):
            self.db.execute(f"CREATE TABLE {table} (id TEXT PRIMARY KEY)")
        self.db.execute("CREATE TABLE operations (command_type TEXT)")
        self.db.executescript(UP)

    def rollback(self):
        self.db.executescript("BEGIN;\n" + DOWN + "\nCOMMIT;")

    def test_empty_reversible(self):
        self.rollback()
        self.db.executescript(UP)
        self.assertEqual(self.db.execute("SELECT count(*) FROM board_cases").fetchone(), (0,))

    def test_populated_not_silently_dropped(self):
        values = ("key", "test", "working", "external", "wait", "reply", "t", "t")
        self.db.execute("INSERT INTO board_cases(id,title,state,waiting_on,condition_kind,condition_text,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)", values)
        self.db.commit()
        with self.assertRaises(sqlite3.IntegrityError):
            self.rollback()
        self.db.rollback()
        self.assertEqual(self.db.execute("SELECT id,revision FROM board_cases").fetchall(), [("key", 1)])

    def test_receipts_block_rollback(self):
        self.db.execute("INSERT INTO operations VALUES('board_case_create')")
        self.db.commit()
        with self.assertRaises(sqlite3.IntegrityError):
            self.rollback()
        self.db.rollback()
        self.assertEqual(self.db.execute("SELECT count(*) FROM operations").fetchone(), (1,))


if __name__ == "__main__":
    unittest.main()
