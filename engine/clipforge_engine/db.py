"""SQLite store (docs/02 §8): WAL, foreign keys ON, the engine is the only writer.

Migrations are numbered SQL files in migrations/, applied at start, each inside one
transaction. Before upgrading an existing DB it is backed up with
`VACUUM INTO 'clipforge-backup-v<N>.db'` (a consistent copy even in WAL mode).
"""

from __future__ import annotations

import json
import re
import sqlite3
import threading
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

from . import log
from .errors import EngineError
from .util import utc_now

MIGRATIONS_DIR = Path(__file__).resolve().parent / "migrations"
_MIG_RE = re.compile(r"^(\d{4})_[a-z0-9_]+\.sql$")
_log = log.get("db")


def list_migrations(mig_dir: Path = MIGRATIONS_DIR) -> list[tuple[int, Path]]:
    found = []
    for f in sorted(mig_dir.iterdir()):
        m = _MIG_RE.match(f.name)
        if m:
            found.append((int(m.group(1)), f))
    nums = [n for n, _ in found]
    if nums != list(range(1, len(nums) + 1)):
        raise EngineError("DB_MIGRATION_FAILED", detail=f"migration numbers must be 1..N without gaps, got {nums}")
    return found


def current_version(conn: sqlite3.Connection) -> int:
    row = conn.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_version'").fetchone()
    if not row:
        return 0
    v = conn.execute("SELECT MAX(version) FROM schema_version").fetchone()[0]
    return int(v or 0)


def migrate(conn: sqlite3.Connection, db_path: Path | None, mig_dir: Path = MIGRATIONS_DIR) -> int:
    """Apply pending migrations. Returns the schema version after migrating."""
    migrations = list_migrations(mig_dir)
    cur = current_version(conn)
    pending = [(n, f) for n, f in migrations if n > cur]
    if not pending:
        return cur
    if cur > 0 and db_path is not None:
        backup = db_path.with_name(f"clipforge-backup-v{cur}.db")
        if backup.exists():
            backup.unlink()
        conn.execute("VACUUM INTO ?", (str(backup),))
        _log.info("backed up DB v%d → %s", cur, backup.name)
    for n, f in pending:
        sql = f.read_text(encoding="utf-8")
        try:
            conn.executescript(
                "BEGIN IMMEDIATE;\n" + sql +
                f"\nDELETE FROM schema_version;\nINSERT INTO schema_version (version) VALUES ({n});\nCOMMIT;\n")
        except sqlite3.Error as e:
            if conn.in_transaction:
                conn.execute("ROLLBACK")
            raise EngineError("DB_MIGRATION_FAILED", {"version": n}, detail=f"{f.name}: {e}") from e
        _log.info("applied migration %s", f.name)
    return current_version(conn)


def connect(db_path: Path | str) -> sqlite3.Connection:
    conn = sqlite3.connect(str(db_path), isolation_level=None, check_same_thread=False, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    conn.execute("PRAGMA busy_timeout=10000")
    conn.execute("PRAGMA synchronous=NORMAL")
    return conn


class Store:
    """One connection shared by the engine's threads, serialised by a lock."""

    def __init__(self, db_path: Path | str) -> None:
        self.path = Path(db_path)
        self._conn = connect(self.path)
        self._lock = threading.RLock()
        self.version = migrate(self._conn, self.path if str(db_path) != ":memory:" else None)

    def close(self) -> None:
        with self._lock:
            self._conn.close()

    @contextmanager
    def tx(self) -> Iterator[sqlite3.Connection]:
        """A write transaction (BEGIN IMMEDIATE … COMMIT / ROLLBACK)."""
        with self._lock:
            self._conn.execute("BEGIN IMMEDIATE")
            try:
                yield self._conn
            except BaseException:
                self._conn.execute("ROLLBACK")
                raise
            else:
                self._conn.execute("COMMIT")

    def one(self, sql: str, params: tuple | dict = ()) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(sql, params).fetchone()
        return dict(row) if row else None

    def all(self, sql: str, params: tuple | dict = ()) -> list[dict[str, Any]]:
        with self._lock:
            return [dict(r) for r in self._conn.execute(sql, params).fetchall()]

    def run(self, sql: str, params: tuple | dict = ()) -> int:
        """Single write statement in its own transaction. Returns lastrowid."""
        with self.tx() as c:
            return c.execute(sql, params).lastrowid

    # --- settings ---------------------------------------------------------
    def get_setting(self, key: str, default: Any = None) -> Any:
        row = self.one("SELECT value_json FROM settings WHERE key=?", (key,))
        return json.loads(row["value_json"]) if row else default

    def set_setting(self, key: str, value: Any) -> None:
        self.run("INSERT INTO settings (key, value_json, updated_at) VALUES (?,?,?) "
                 "ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at",
                 (key, json.dumps(value, ensure_ascii=False), utc_now()))
