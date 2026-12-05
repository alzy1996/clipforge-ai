import shutil
import sqlite3

import pytest

from clipforge_engine import db
from clipforge_engine.errors import EngineError

TABLES = {"schema_version", "settings", "vods", "jobs", "stage_runs", "events", "segments", "clips",
          "words", "marks", "layouts", "exports", "labels", "models", "projects", "project_backups"}


LATEST = len(db.list_migrations())


def tables(conn):
    return {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def test_fresh_db_gets_full_schema(tmp_path):
    s = db.Store(tmp_path / "clipforge.db")
    assert s.version == LATEST
    assert TABLES <= tables(s._conn)
    assert s.one("PRAGMA journal_mode")["journal_mode"] == "wal"
    assert s.one("PRAGMA foreign_keys")["foreign_keys"] == 1
    s.close()


def test_migrate_is_idempotent(tmp_path):
    p = tmp_path / "clipforge.db"
    db.Store(p).close()
    s = db.Store(p)
    assert s.version == LATEST
    assert s.one("SELECT COUNT(*) AS n FROM schema_version")["n"] == 1
    s.close()


def test_foreign_keys_are_enforced(tmp_path):
    s = db.Store(tmp_path / "clipforge.db")
    with pytest.raises(sqlite3.IntegrityError):
        s.run("INSERT INTO jobs (id, vod_id, mode, formats_json, profile_id, profile_version, tier, "
              "engine_version, status, created_at) VALUES ('j_1','v_nope','both','[]','generic',1,'T1','0','queued','t')")
    s.close()


def test_upgrade_backs_up_first_and_applies_in_order(tmp_path):
    mig = tmp_path / "mig"
    mig.mkdir()
    shutil.copy(db.MIGRATIONS_DIR / "0001_init.sql", mig / "0001_init.sql")
    p = tmp_path / "clipforge.db"
    conn = db.connect(p)
    assert db.migrate(conn, p, mig) == 1
    conn.execute("INSERT INTO settings VALUES ('ui.lang', '\"ar\"', 't')")
    (mig / "0002_extra.sql").write_text("CREATE TABLE extra (x INTEGER);")
    assert db.migrate(conn, p, mig) == 2
    backup = tmp_path / "clipforge-backup-v1.db"
    assert backup.exists()
    b = sqlite3.connect(backup)
    assert b.execute("SELECT value_json FROM settings WHERE key='ui.lang'").fetchone()[0] == '"ar"'
    assert "extra" not in tables(b)
    b.close()
    assert "extra" in tables(conn)
    conn.close()


def test_failed_migration_rolls_back(tmp_path):
    mig = tmp_path / "mig"
    mig.mkdir()
    shutil.copy(db.MIGRATIONS_DIR / "0001_init.sql", mig / "0001_init.sql")
    p = tmp_path / "clipforge.db"
    conn = db.connect(p)
    db.migrate(conn, p, mig)
    (mig / "0002_bad.sql").write_text("CREATE TABLE half (x INTEGER);\nTHIS IS NOT SQL;")
    with pytest.raises(EngineError) as e:
        db.migrate(conn, p, mig)
    assert e.value.code == "DB_MIGRATION_FAILED"
    assert db.current_version(conn) == 1
    assert "half" not in tables(conn)
    conn.close()


def test_migration_numbers_must_have_no_gaps(tmp_path):
    (tmp_path / "0001_a.sql").write_text("")
    (tmp_path / "0003_c.sql").write_text("")
    with pytest.raises(EngineError):
        db.list_migrations(tmp_path)


def test_settings_roundtrip(tmp_path):
    s = db.Store(tmp_path / "clipforge.db")
    assert s.get_setting("caption.lang", "auto") == "auto"
    s.set_setting("caption.lang", "ar")
    s.set_setting("caption.lang", {"v": [1, 2]})
    assert s.get_setting("caption.lang") == {"v": [1, 2]}
    s.close()
