"""Director observation track: two bounded segments tied to duplicate handoffs.

The observation recording lives outside the rehearsal room document, so editing
segment associations never appends events or moves the take's response progress.
Every saved mark is validated as a real interval; an invalid edit is rejected
and the previously valid mark stays in place and keeps playing.
"""

import math
import re
from uuid import uuid4

from .replay import find_event


OBSERVATION_TYPES = {
    "audio/webm", "audio/ogg", "audio/mp4", "audio/wav", "audio/x-wav",
    "audio/mpeg", "audio/mp3", "audio/aac", "audio/flac", "audio/x-m4a",
}
MAX_OBSERVATION_AUDIO = 25_000_000
MAX_SEGMENT_MS = 6 * 60 * 60 * 1000
MARK_ID_PATTERN = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def segment_ms(data, *names):
    """Read a millisecond value accepting the canonical and short field names."""
    for name in names:
        if name in data:
            value = data[name]
            break
    else:
        raise ValueError("区间必须包含起点和终点（毫秒）。")
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError("观摩区间无效：时间必须是数字毫秒。")
    number = float(value)
    if not math.isfinite(number) or number < 0 or number > MAX_SEGMENT_MS:
        raise ValueError("观摩区间无效：时间超出允许范围（0 到 6 小时）。")
    return int(round(number))


def normalize_mark(data, room):
    if not isinstance(data, dict):
        raise ValueError("观摩标记需要是 JSON 对象。")
    event_id = data.get("event_id")
    if not isinstance(event_id, str) or not event_id.strip():
        raise ValueError("请选择该段挂接的回听交棒。")
    # Raises KeyError (-> 404) when the event does not belong to this room.
    event = find_event(room, event_id.strip())
    start_ms = segment_ms(data, "start_ms", "start")
    end_ms = segment_ms(data, "end_ms", "end")
    if start_ms >= end_ms:
        raise ValueError("观摩区间无效：终点必须晚于起点，上次有效标记仍可播放。")
    mark_id = data.get("id")
    if mark_id is None or mark_id == "":
        mark_id = uuid4().hex
    if not isinstance(mark_id, str) or not MARK_ID_PATTERN.fullmatch(mark_id):
        raise ValueError("标记编号只能含字母、数字、下划线或连字符。")
    return {"id": mark_id, "event_id": event["id"], "start_ms": start_ms, "end_ms": end_ms}


def observation_view(store, room_id):
    doc = store.observation_get(room_id)
    audio = None
    if doc["body"] is not None:
        audio = {"mime": doc["mime"] or "audio/wav", "size": len(doc["body"])}
    return {"audio": audio, "marks": list(doc["marks"])}


class ObservationAPI:
    """HTTP routes under /api/rooms/<room>/observation."""

    def __init__(self, store):
        self.store = store

    def dispatch(self, handler, method, path):
        parts = path.strip("/").split("/")
        if parts[:2] != ["api", "rooms"] or len(parts) < 4 or parts[3] != "observation":
            return False
        room_id = parts[2]
        tail = parts[4:]

        if method == "GET" and tail == []:
            handler.send_json(200, observation_view(self.store, room_id))
            return True

        if method == "GET" and tail == ["audio"]:
            mime, body = self.store.observation_audio(room_id)
            handler.send_media(body, mime)
            return True

        if method == "POST" and tail == ["audio"]:
            mime = handler.headers.get_content_type()
            if mime not in OBSERVATION_TYPES:
                raise ValueError("观摩录音格式需为 WAV、WebM、Ogg、MP4 或 MP3 等音频。")
            body = handler.read_body(MAX_OBSERVATION_AUDIO)
            self.store.observation_save_audio(room_id, mime, body)
            handler.send_json(200, {"audio": {"mime": mime, "size": len(body)}})
            return True

        if method == "POST" and tail == ["mark"]:
            data = handler.read_json()
            room = self.store.get(room_id)
            mark = normalize_mark(data, room)
            self.store.observation_upsert_mark(room_id, mark)
            handler.send_json(200, {"mark": mark, "observation": observation_view(self.store, room_id)})
            return True

        if method == "POST" and tail == ["marks"]:
            data = handler.read_json(64_000)
            raw_marks = data.get("marks") if isinstance(data, dict) else None
            if not isinstance(raw_marks, list) or not raw_marks:
                raise ValueError("需要至少一个观摩标记。")
            room = self.store.get(room_id)
            saved = [self.store.observation_upsert_mark(room_id, normalize_mark(item, room))
                     for item in raw_marks]
            handler.send_json(200, {"marks": saved, "observation": observation_view(self.store, room_id)})
            return True

        if method == "POST" and tail == ["mark", "delete"]:
            data = handler.read_json(16_384)
            mark_id = data.get("id")
            if not isinstance(mark_id, str) or not MARK_ID_PATTERN.fullmatch(mark_id):
                raise ValueError("缺少有效的标记编号。")
            self.store.observation_delete_mark(room_id, mark_id)
            handler.send_json(200, {"deleted": mark_id,
                                    "observation": observation_view(self.store, room_id)})
            return True

        raise KeyError(path)
