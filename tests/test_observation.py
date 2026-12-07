import io
import json
import math
import struct
import wave
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import test_practice


def wav_bytes(seconds=1, rate=8000, frequency=440):
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as audio:
        audio.setnchannels(1)
        audio.setsampwidth(2)
        audio.setframerate(rate)
        frames = b"".join(
            struct.pack("<h", int(2600 * math.sin(2 * math.pi * frequency * index / rate)))
            for index in range(rate * seconds)
        )
        audio.writeframes(frames)
    return buffer.getvalue()


class ObservationTests(test_practice.HttpTests):
    def duplicate_handoffs(self):
        """Drive the desk to the two word-identical '我听见了' handoffs."""
        self.action("confirm", line_id="lamp-in", reading="灯还亮吗")
        self.action("partner", line_id="clock-start")
        self.action("partner", line_id="rope-down")
        matches = self.action("suggest", reading="我听见了")
        self.assertEqual({item["line_id"] for item in matches}, {"clock-heard", "rope-heard"})
        clock = self.action("confirm", line_id="clock-heard", reading="我听见了")
        rope = self.action("confirm", line_id="rope-heard", reading="我听见了")
        return clock, rope

    def obs(self, suffix, payload=None, raw=None, mime="application/json"):
        path = self.path + "/observation" + suffix
        if raw is not None:
            return self.call(path, raw, mime)
        return self.call(path, payload)

    def save_mark(self, event, start, end, mark_id=None):
        payload = {"event_id": event["id"], "start_ms": start, "end_ms": end}
        if mark_id is not None:
            payload["id"] = mark_id
        status, body = self.obs("/mark", payload)
        self.assertEqual(status, 200, body)
        return body["mark"]

    def test_two_segments_bind_to_duplicate_handoffs_and_edit_independently(self):
        clock, rope = self.duplicate_handoffs()
        revision_after_flow = self.room["revision"]

        status, view = self.obs("")
        self.assertEqual(status, 200)
        self.assertEqual(view, {"audio": None, "marks": []})

        track = wav_bytes(seconds=3)
        self.assertEqual(self.obs("/audio", raw=track, mime="audio/wav")[0], 200)
        status, audio = self.obs("/audio")
        self.assertEqual(status, 200)
        self.assertEqual(audio, track)

        clock_mark = self.save_mark(clock, 1000, 4000)
        rope_mark = self.save_mark(rope, 6000, 9000)
        self.assertNotEqual(clock_mark["id"], rope_mark["id"])

        status, view = self.obs("")
        by_event = {mark["event_id"]: mark for mark in view["marks"]}
        self.assertEqual(set(by_event), {clock["id"], rope["id"]})
        self.assertEqual((by_event[clock["id"]]["start_ms"], by_event[clock["id"]]["end_ms"]),
                         (1000, 4000))
        self.assertEqual((by_event[rope["id"]]["start_ms"], by_event[rope["id"]]["end_ms"]),
                         (6000, 9000))
        self.assertEqual(view["audio"], {"mime": "audio/wav", "size": len(track)})

        # Editing the clock association leaves the rope association untouched.
        updated_clock = self.save_mark(clock, 1200, 3800, mark_id=clock_mark["id"])
        status, view = self.obs("")
        by_id = {mark["id"]: mark for mark in view["marks"]}
        self.assertEqual((by_id[updated_clock["id"]]["start_ms"], by_id[updated_clock["id"]]["end_ms"]),
                         (1200, 3800))
        self.assertEqual((by_id[rope_mark["id"]]["start_ms"], by_id[rope_mark["id"]]["end_ms"]),
                         (6000, 9000))

        # Editing the rope association likewise leaves the clock one alone.
        self.save_mark(rope, 6500, 8800, mark_id=rope_mark["id"])
        status, view = self.obs("")
        by_id = {mark["id"]: mark for mark in view["marks"]}
        self.assertEqual(by_id[clock_mark["id"]]["end_ms"], 3800)
        self.assertEqual((by_id[rope_mark["id"]]["start_ms"], by_id[rope_mark["id"]]["end_ms"]),
                         (6500, 8800))

        # The review feed annotates each event with its own mark.
        status, review = self.call(self.path + "/review")
        annotations = {entry["id"]: entry["observation_mark"]
                       for take in review for entry in take["entries"]}
        self.assertEqual(annotations[clock["id"]]["id"], clock_mark["id"])
        self.assertEqual(annotations[rope["id"]]["id"], rope_mark["id"])

        # All observation edits left the take's handoff progress and revision alone.
        status, room_view = self.call(self.path)
        self.assertEqual(status, 200)
        self.assertEqual(room_view["revision"], revision_after_flow)
        self.assertEqual(room_view["completed"],
                         ["lamp-in", "clock-start", "rope-down", "clock-heard", "rope-heard"])
        self.assertEqual(room_view["status"], "active")
        self.assertEqual([line["id"] for line in room_view["available"]], ["cross"])

    def test_invalid_interval_keeps_the_last_valid_mark(self):
        clock, _ = self.duplicate_handoffs()
        self.obs("/audio", raw=wav_bytes(seconds=2), mime="audio/wav")
        valid = self.save_mark(clock, 1000, 4000)

        invalid_payloads = [
            {"id": valid["id"], "event_id": clock["id"], "start_ms": 4000, "end_ms": 1000},
            {"id": valid["id"], "event_id": clock["id"], "start_ms": 1000, "end_ms": 1000},
            {"id": valid["id"], "event_id": clock["id"], "start_ms": "x", "end_ms": 2000},
            {"id": valid["id"], "event_id": clock["id"], "start_ms": -1, "end_ms": 2000},
            {"id": valid["id"], "event_id": clock["id"], "start_ms": 0, "end_ms": 9**9},
        ]
        for payload in invalid_payloads:
            status, body = self.obs("/mark", payload)
            self.assertEqual(status, 400, payload)
            self.assertIn("无效", body["error"])
            status, view = self.obs("")
            self.assertEqual(len(view["marks"]), 1)
            self.assertEqual(view["marks"][0], valid)  # last valid marker untouched

        # An unknown handoff event is a missing resource, not a silent rewrite.
        status, body = self.obs("/mark", {"event_id": "deadbeef" * 4,
                                          "start_ms": 0, "end_ms": 1000})
        self.assertEqual(status, 404, body)
        self.assertEqual(self.obs("")[1]["marks"], [valid])

        # A later valid edit becomes the new last valid marker.
        newer = self.save_mark(clock, 2000, 5000, mark_id=valid["id"])
        self.assertEqual((newer["start_ms"], newer["end_ms"]), (2000, 5000))
        self.assertEqual(self.obs("")[1]["marks"][0]["id"], valid["id"])

    def test_observation_edits_never_change_recorded_event_order(self):
        clock, rope = self.duplicate_handoffs()
        self.obs("/audio", raw=wav_bytes(), mime="audio/wav")
        before = self.call(self.path + "/review")[1]
        before_events = [(entry["id"], entry["line_id"], entry["at_ms"])
                         for take in before for entry in take["entries"]]
        revision_before = self.room["revision"]

        first = self.save_mark(clock, 0, 500)
        second = self.save_mark(rope, 500, 1000)
        status, deleted = self.obs("/mark/delete", {"id": first["id"]})
        self.assertEqual(status, 200, deleted)
        # Bulk upsert of the remaining association is an independent edit too.
        status, bulk = self.obs("/marks", {"marks": [
            {"id": second["id"], "event_id": rope["id"], "start_ms": 120, "end_ms": 800},
        ]})
        self.assertEqual(status, 200, bulk)

        after = self.call(self.path + "/review")[1]
        after_events = [(entry["id"], entry["line_id"], entry["at_ms"])
                        for take in after for entry in take["entries"]]
        self.assertEqual(after_events, before_events)
        self.assertEqual(self.call(self.path)[1]["revision"], revision_before)
        view = self.obs("")[1]
        self.assertEqual([mark["id"] for mark in view["marks"]], [second["id"]])
        self.assertEqual(view["marks"][0]["end_ms"], 800)

        # Persisted in the same SQLite file and readable through a fresh store.
        from practiceturn.store import Store
        reopened = Store(self.db)
        persisted = reopened.observation_get(self.room["id"])
        self.assertEqual(persisted["marks"], view["marks"])
        self.assertEqual(persisted["mime"], "audio/wav")

    def test_observation_audio_can_be_replaced(self):
        track_one = wav_bytes(seconds=1, frequency=330)
        track_two = wav_bytes(seconds=2, frequency=660)
        self.assertEqual(self.obs("/audio", raw=track_one, mime="audio/wav")[0], 200)
        self.assertEqual(self.obs("/audio")[1], track_one)
        self.assertEqual(self.obs("/audio", raw=track_two, mime="audio/wav")[0], 200)
        self.assertEqual(self.obs("/audio")[1], track_two)

    def test_missing_observation_audio_is_404(self):
        status, body = self.obs("/audio")
        self.assertEqual(status, 404, body)

    def range_request(self, path, range_header=None):
        headers = {"Range": range_header} if range_header else {}
        request = Request(self.base + path, headers=headers)
        try:
            response = urlopen(request, timeout=5)
        except HTTPError as error:
            response = error
        with response:
            return response.status, response.headers, response.read()

    def test_audio_routes_support_byte_ranges_for_seeking(self):
        self.duplicate_handoffs()
        track = wav_bytes(seconds=4)
        self.assertEqual(self.obs("/audio", raw=track, mime="audio/wav")[0], 200)
        audio_path = self.path + "/observation/audio"

        # A plain GET returns the whole body and advertises range support.
        status, headers, body = self.range_request(audio_path)
        self.assertEqual(status, 200)
        self.assertEqual(body, track)
        self.assertEqual(headers.get("Accept-Ranges"), "bytes")

        # A bounded range returns exactly the requested slice.
        status, headers, body = self.range_request(audio_path, "bytes=100-199")
        self.assertEqual(status, 206)
        self.assertEqual(body, track[100:200])
        self.assertEqual(headers.get("Content-Range"),
                         "bytes 100-199/" + str(len(track)))
        self.assertEqual(headers.get("Content-Length"), "100")

        # An open-ended range runs to the end.
        status, headers, body = self.range_request(audio_path, "bytes=1000-")
        self.assertEqual(status, 206)
        self.assertEqual(body, track[1000:])
        self.assertEqual(headers.get("Content-Range"),
                         "bytes 1000-" + str(len(track) - 1) + "/" + str(len(track)))

        # A suffix range selects the final N bytes.
        status, headers, body = self.range_request(audio_path, "bytes=-16")
        self.assertEqual(status, 206)
        self.assertEqual(body, track[-16:])
        self.assertEqual(headers.get("Content-Range"),
                         "bytes " + str(len(track) - 16) + "-" + str(len(track) - 1)
                         + "/" + str(len(track)))

        # An unsatisfiable range is a 416 carrying the total size.
        status, headers, _ = self.range_request(audio_path, "bytes=" + str(len(track)) + "-")
        self.assertEqual(status, 416)
        self.assertEqual(headers.get("Content-Range"), "bytes */" + str(len(track)))

        # The shared media sender also backs the deterministic partner cue.
        review = self.call(self.path + "/review")[1]
        entries = [entry for take in review for entry in take["entries"]]
        cue_event = next(entry for entry in entries if entry["line_id"] == "clock-start")
        status, headers, body = self.range_request(self.path + "/audio/" + cue_event["id"],
                                                   "bytes=0-99")
        self.assertEqual(status, 206)
        self.assertEqual(len(body), 100)
        self.assertTrue(headers.get("Content-Range", "").startswith("bytes 0-99/"))


if __name__ == "__main__":
    unittest.main()
