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



class ReferenceRevision(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.execute("PRAGMA foreign_keys=ON")
        self.refs = {"member_id": "ai_members", "project_id": "projects",
                     "conversation_id": "conversations", "job_id": "ai_jobs"}
        for parent in self.refs.values():
            self.db.execute(f"CREATE TABLE {parent} (id TEXT PRIMARY KEY)")
            self.db.execute(f"INSERT INTO {parent} VALUES ('p')")
        self.db.executescript(UP)
        self.up38 = (ROOT / "migrations/app/0038_board_case_reference_revision.sql").read_text()
        self.down38 = (ROOT / "migrations/rollback/0038_board_case_reference_revision.sql").read_text()
        self.db.executescript(self.up38)
        self.db.execute("""INSERT INTO board_cases(id,title,state,waiting_on,condition_kind,condition_text,
            created_at,updated_at,member_id,project_id,conversation_id,job_id) VALUES
            ('case','test','working','self','wait','reply','t','t','p','p','p','p')""")

    def test_all_four_parent_deletes_advance_only_the_retained_case(self):
        for rev, (column, parent) in enumerate(self.refs.items(), start=2):
            self.db.execute(f"DELETE FROM {parent} WHERE id='p'")
            self.assertEqual(self.db.execute(f"SELECT {column},revision FROM board_cases WHERE id='case'").fetchone(), (None, rev))

    def test_multiple_nulls_in_one_statement_version_once_and_null_to_null_does_not(self):
        self.db.execute("UPDATE board_cases SET member_id=NULL,project_id=NULL")
        self.db.execute("UPDATE board_cases SET member_id=NULL")
        self.assertEqual(self.db.execute("SELECT revision FROM board_cases").fetchone(), (2,))

    def test_reversal_preserves_populated_rows_and_reapply_restores_guarantee(self):
        self.db.execute("UPDATE board_cases SET project_id=NULL,revision=revision+1")
        self.db.executescript(self.down38)
        self.db.execute("DELETE FROM ai_members")
        self.assertEqual(self.db.execute("SELECT id,member_id,project_id,revision FROM board_cases").fetchone(),
                         ("case", None, None, 2))
        self.db.executescript(self.up38)
        self.db.execute("DELETE FROM ai_jobs")
        self.assertEqual(self.db.execute("SELECT id,revision FROM board_cases").fetchone(), ("case", 3))


if __name__ == "__main__":
    unittest.main()
