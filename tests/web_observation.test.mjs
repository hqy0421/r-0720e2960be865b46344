import test from "node:test";
import assert from "node:assert/strict";

import { clampToSegment, formatClock, SegmentTransport } from "../practiceturn/web/observation.js";
import { trackAudio } from "../practiceturn/web/audio-bus.js";

const { EventTarget } = globalThis;

const mark = (startMs, endMs) => ({ id: "m1", event_id: "e1", start_ms: startMs, end_ms: endMs });

class FakeAudio extends EventTarget {
  constructor() {
    super();
    this.readyState = 1;
    this.duration = 20;
    this.currentTime = 0;
    this.paused = true;
    this.src = "";
    this.playCalls = 0;
    this.pauseCalls = 0;
    this.attributes = new Map();
  }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  removeAttribute(name) { this.attributes.delete(name); }
  play() {
    this.playCalls += 1;
    this.paused = false;
    this.dispatchEvent(new Event("play"));
    return Promise.resolve();
  }
  pause() {
    this.pauseCalls += 1;
    this.paused = true;
    this.dispatchEvent(new Event("pause"));
  }
  load() {}
}

test("formatClock formats tenths and minutes", () => {
  assert.equal(formatClock(0), "00:00.0");
  assert.equal(formatClock(65.4), "01:05.4");
  assert.equal(formatClock(12.05), "00:12.1");
  assert.equal(formatClock(Number.NaN), "00:00.0");
});

test("clampToSegment keeps every position inside the interval", () => {
  const m = mark(1000, 4000);
  assert.equal(clampToSegment(0, m), 1);
  assert.equal(clampToSegment(15, m), 4);
  assert.equal(clampToSegment(2.5, m), 2.5);
  assert.equal(clampToSegment(1, m), 1);
  assert.equal(clampToSegment(4, m), 4);
  assert.equal(clampToSegment(Number.NaN, m), 1);
});

test("transport seeks and drags outside snap to the bounds", async () => {
  const audio = new FakeAudio();
  const transport = new SegmentTransport(audio, { guardIntervalMs: 10_000 });
  const ticks = [];
  transport.onTick = time => ticks.push(time);

  await transport.playMark(mark(1000, 4000), "obs.wav");
  assert.equal(audio.currentTime, 1);
  assert.equal(audio.playCalls, 1);
  assert.equal(audio.paused, false);

  // Dragging the custom range into the other segment (15s) snaps to the end.
  transport.seekRequested(15);
  assert.ok(Math.abs(audio.currentTime - 4) < 1e-9);
  // Dragging before the start snaps to the start.
  transport.seekRequested(0);
  assert.ok(Math.abs(audio.currentTime - 1) < 1e-9);

  // A native-style seek outside the band is clamped by the seeking guard.
  audio.currentTime = 12;
  audio.dispatchEvent(new Event("seeking"));
  assert.ok(Math.abs(audio.currentTime - 4) < 1e-9);
  audio.currentTime = 0.2;
  audio.dispatchEvent(new Event("seeking"));
  assert.ok(Math.abs(audio.currentTime - 1) < 1e-9);

  // Playing past the end stops at the boundary instead of leaking onward.
  audio.currentTime = 4.05;
  transport.guard();
  assert.equal(audio.paused, true);
  assert.ok(Math.abs(audio.currentTime - 4) < 1e-9);

  transport.destroy();
});

test("transport guards an overrun on timeupdate while playing", () => {
  const audio = new FakeAudio();
  const transport = new SegmentTransport(audio, { guardIntervalMs: 10_000 });
  transport.mark = mark(2000, 3000);
  audio.paused = false;
  audio.currentTime = 3.2;
  transport.guard();
  assert.equal(audio.paused, true);
  assert.ok(Math.abs(audio.currentTime - 3) < 1e-9);
  transport.destroy();
});

test("audio bus pauses every other source when one starts", () => {
  const first = new FakeAudio();
  const second = new FakeAudio();
  trackAudio(first);
  trackAudio(second);
  first.play();
  assert.equal(second.pauseCalls, 1);
  assert.equal(first.paused, false);
  second.play();
  assert.equal(first.pauseCalls, 1);
  assert.equal(second.paused, false);
});
