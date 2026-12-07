"""SQLite transaction boundary for rehearsal state and actor recordings."""

from contextlib import contextmanager
import json
from pathlib import Path
import sqlite3

from practiceturn.replay import find_event
from practiceturn.session import Conflict


class Store:
    def __init__(self, path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.connection(write=True) as db:
            db.execute("CREATE TABLE IF NOT EXISTS rooms (id TEXT PRIMARY KEY, body TEXT NOT NULL)")
            db.execute("""CREATE TABLE IF NOT EXISTS recordings (
                       room_id TEXT, event_id TEXT, kind TEXT, body BLOB,
                       PRIMARY KEY (room_id, event_id))""")
            db.execute("""CREATE TABLE IF NOT EXISTS observation (
                       room_id TEXT PRIMARY KEY, mime TEXT, body BLOB,
                       marks TEXT NOT NULL DEFAULT '[]')""")

    @contextmanager
    def connection(self, write=False):
        db = sqlite3.connect(self.path)
        try:
            with db:
                if write:
                    db.execute("BEGIN IMMEDIATE")
                yield db
        finally:
            db.close()

    def fetch(self, db, room_id):
        row = db.execute("SELECT body FROM rooms WHERE id = ?", (room_id,)).fetchone()
        if not row:
            raise KeyError(room_id)
        return json.loads(row[0])

    def add(self, room):
        with self.connection(write=True) as db:
            db.execute("INSERT INTO rooms VALUES (?, ?)", (room["id"], json.dumps(room)))

    def get(self, room_id):
        with self.connection() as db:
            return self.fetch(db, room_id)

    def change(self, room_id, revision, operation):
        with self.connection(write=True) as db:
            room = self.fetch(db, room_id)
            if type(revision) is not int or revision != room["revision"]:
                raise Conflict("排练已发生变化，请刷新当前状态。")
            result = operation(room)
            room["revision"] += 1
            db.execute("UPDATE rooms SET body = ? WHERE id = ?", (json.dumps(room), room_id))
        return room, result

    def save_audio(self, room_id, event_id, mime, data):
        with self.connection(write=True) as db:
            event = find_event(self.fetch(db, room_id), event_id)
            if event["kind"] != "actor":
                raise ValueError("只能为演员确认的台词保存录音。")
            db.execute("INSERT OR REPLACE INTO recordings VALUES (?, ?, ?, ?)",
                       (room_id, event_id, mime, data))

    def audio(self, room_id, event_id):
        with self.connection() as db:
            row = db.execute("SELECT kind, body FROM recordings WHERE room_id = ? AND event_id = ?",
                             (room_id, event_id)).fetchone()
            if not row:
                raise KeyError(event_id)
            return row

    def review_data(self, room_id):
        with self.connection() as db:
            db.execute("BEGIN")
            room = self.fetch(db, room_id)
            keys = db.execute("SELECT event_id FROM recordings WHERE room_id = ?", (room_id,))
            return room, {row[0] for row in keys}

    def observation_get(self, room_id):
        """Observation track plus its independently saved segment marks."""
        with self.connection() as db:
            row = db.execute(
                "SELECT mime, body, marks FROM observation WHERE room_id = ?", (room_id,)
            ).fetchone()
        if row is None:
            return {"mime": None, "body": None, "marks": []}
        return {"mime": row[0], "body": row[1], "marks": json.loads(row[2] or "[]")}

    def observation_save_audio(self, room_id, mime, data):
        with self.connection(write=True) as db:
            db.execute(
                "INSERT INTO observation (room_id, mime, body, marks) VALUES (?, ?, ?, '[]') "
                "ON CONFLICT(room_id) DO UPDATE SET mime = excluded.mime, body = excluded.body",
                (room_id, mime, data),
            )

    def observation_audio(self, room_id):
        doc = self.observation_get(room_id)
        if not doc["body"]:
            raise KeyError("observation-audio")
        return doc["mime"] or "audio/wav", doc["body"]

    def observation_upsert_mark(self, room_id, mark):
        with self.connection(write=True) as db:
            row = db.execute("SELECT marks FROM observation WHERE room_id = ?", (room_id,)).fetchone()
            marks = json.loads(row[0]) if row is not None else []
            for index, existing in enumerate(marks):
                if existing.get("id") == mark["id"]:
                    marks[index] = mark
                    break
            else:
                marks.append(mark)
            document = json.dumps(marks, ensure_ascii=False)
            db.execute(
                "INSERT INTO observation (room_id, mime, body, marks) VALUES (?, NULL, NULL, ?) "
                "ON CONFLICT(room_id) DO UPDATE SET marks = excluded.marks",
                (room_id, document),
            )
        return mark

    def observation_delete_mark(self, room_id, mark_id):
        with self.connection(write=True) as db:
            row = db.execute("SELECT marks FROM observation WHERE room_id = ?", (room_id,)).fetchone()
            if row is None:
                return False
            marks = [mark for mark in json.loads(row[0] or "[]") if mark.get("id") != mark_id]
            db.execute("UPDATE observation SET marks = ? WHERE room_id = ?",
                       (json.dumps(marks, ensure_ascii=False), room_id))
            return len(marks) != len(json.loads(row[0] or "[]"))
