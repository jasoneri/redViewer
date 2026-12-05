"""SQLite persistence for backend-owned CGS jobs."""

from __future__ import annotations

import json
import sqlite3
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from platformdirs import user_config_path


_SCHEMA_VERSION = 1
_TERMINAL_STATUSES = {'completed', 'failed', 'cancelled', 'needs_user'}


def default_cgs_job_store() -> CgsJobStore:
    db_path = user_config_path('redViewer', ensure_exists=False).parent / 'cgs_jobs.sqlite3'
    return CgsJobStore(db_path)


class CgsJobStore:
    def __init__(self, db_path: Path) -> None:
        self.db_path = db_path
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._create_table()

    @contextmanager
    def _get_conn(self):
        conn = sqlite3.connect(self.db_path)
        try:
            conn.execute('PRAGMA journal_mode=WAL')
            conn.execute('PRAGMA busy_timeout=5000')
            yield conn
            conn.commit()
        finally:
            conn.close()

    def _create_table(self) -> None:
        with self._get_conn() as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS cgs_jobs (
                    task_id TEXT PRIMARY KEY,
                    status TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    payload_json TEXT NOT NULL,
                    snapshot_json TEXT NOT NULL,
                    events_json TEXT NOT NULL,
                    schema_version INTEGER NOT NULL
                )
                """
            )
            conn.execute('CREATE INDEX IF NOT EXISTS idx_cgs_jobs_updated_at ON cgs_jobs(updated_at)')
            conn.execute('CREATE INDEX IF NOT EXISTS idx_cgs_jobs_status ON cgs_jobs(status)')

    def save_task(self, snapshot: dict[str, Any], events: list[dict[str, Any]]) -> None:
        task_id = str(snapshot['task_id'])
        payload = snapshot.get('payload') if isinstance(snapshot.get('payload'), dict) else {}
        with self._get_conn() as conn:
            conn.execute(
                """
                INSERT INTO cgs_jobs (
                    task_id,
                    status,
                    created_at,
                    updated_at,
                    payload_json,
                    snapshot_json,
                    events_json,
                    schema_version
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(task_id) DO UPDATE SET
                    status = excluded.status,
                    updated_at = excluded.updated_at,
                    payload_json = excluded.payload_json,
                    snapshot_json = excluded.snapshot_json,
                    events_json = excluded.events_json,
                    schema_version = excluded.schema_version
                """,
                (
                    task_id,
                    str(snapshot['status']),
                    str(snapshot['created_at']),
                    str(snapshot['updated_at']),
                    json.dumps(payload, ensure_ascii=False, sort_keys=True),
                    json.dumps(snapshot, ensure_ascii=False, sort_keys=True),
                    json.dumps(events, ensure_ascii=False, sort_keys=True),
                    _SCHEMA_VERSION,
                ),
            )

    def load_tasks(self) -> list[tuple[dict[str, Any], list[dict[str, Any]]]]:
        with self._get_conn() as conn:
            rows = conn.execute(
                """
                SELECT snapshot_json, events_json
                FROM cgs_jobs
                ORDER BY created_at ASC
                """
            ).fetchall()
        return [
            (json.loads(str(snapshot_json)), json.loads(str(events_json)))
            for snapshot_json, events_json in rows
        ]

    def pending_task_ids(self) -> list[str]:
        with self._get_conn() as conn:
            placeholders = ','.join('?' for _ in _TERMINAL_STATUSES)
            rows = conn.execute(
                f"""
                SELECT task_id
                FROM cgs_jobs
                WHERE status NOT IN ({placeholders})
                ORDER BY created_at ASC
                """,
                tuple(sorted(_TERMINAL_STATUSES)),
            ).fetchall()
        return [str(row[0]) for row in rows]
