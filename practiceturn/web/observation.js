/* Observation recording with two independently editable segment associations.
 *
 * A single observation track holds two marks, each bound to one review event
 * (the two same-worded handoffs). Playback is hard-bounded to the active mark:
 * the transport clamps every seek and stops at the segment end, so dragging
 * outside the interval can never reach the other segment. The shared audio bus
 * makes playback exclusive: starting the actor's own recording pauses this
 * transport and every other source.
 */

import { trackAudio } from "./audio-bus.js";

export const MAX_OBSERVATION_BYTES = 25_000_000;

export function formatClock(seconds) {
  let value = Number(seconds);
  if (!Number.isFinite(value) || value < 0) value = 0;
  const tenths = Math.round(value * 10) / 10;
  const minutes = Math.floor(tenths / 60);
  const secs = tenths - minutes * 60;
  return String(minutes).padStart(2, "0") + ":" + secs.toFixed(1).padStart(4, "0");
}

export function segmentBoundsSeconds(mark) {
  return [mark.start_ms / 1000, mark.end_ms / 1000];
}

/** Clamp any requested playhead position into the mark's interval. */
export function clampToSegment(time, mark) {
  const [start, end] = segmentBoundsSeconds(mark);
  if (!Number.isFinite(time)) return start;
  return Math.min(end, Math.max(start, time));
}

async function requestJson(url, options = {}) {
  const response = await fetch(url, options);
  const contentType = response.headers.get("content-type") || "";
  const payload = contentType.includes("application/json") ? await response.json() : await response.text();
  if (!response.ok) {
    const error = new Error((payload && payload.error) || "请求失败 " + response.status);
    error.status = response.status;
    throw error;
  }
  return payload;
}

function guessMime(name) {
  const extension = String(name || "").split(".").pop().toLowerCase();
  return ({
    wav: "audio/wav", xwav: "audio/wav", wave: "audio/wav",
    webm: "audio/webm", ogg: "audio/ogg", oga: "audio/ogg",
    mp4: "audio/mp4", m4a: "audio/x-m4a", aac: "audio/aac",
    mp3: "audio/mpeg", flac: "audio/flac",
  })[extension] || "";
}

function waitForMetadata(audio, timeoutMs = 5000) {
  return new Promise(resolve => {
    if (audio.readyState >= 1 && Number.isFinite(audio.duration) && audio.duration > 0) {
      resolve();
      return;
    }
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      audio.removeEventListener("loadedmetadata", finish);
      audio.removeEventListener("error", finish);
      setTimeout(resolve, 400);
    };
    audio.addEventListener("loadedmetadata", finish);
    audio.addEventListener("error", finish);
    setTimeout(finish, timeoutMs);
  });
}

/**
 * Plays one bounded interval of one audio element. All boundary enforcement is
 * here so it can be unit-tested with a fake audio element.
 */
export class SegmentTransport {
  constructor(audio, { guardIntervalMs = 20 } = {}) {
    this.audio = trackAudio(audio);
    this.guardIntervalMs = guardIntervalMs;
    this.mark = null;
    this.src = null;
    this.duration = 0;
    this.timer = null;
    this.token = 0;
    this.onTick = null;
    this.onState = null;
    this._onSeeking = () => this.guardSeek();
    this._onTimeUpdate = () => this.guard();
    this._onPlay = () => this.onState?.(true, this.mark);
    this._onPause = () => {
      this.stopGuard();
      this.onState?.(false, this.mark);
    };
    audio.addEventListener("seeking", this._onSeeking);
    audio.addEventListener("timeupdate", this._onTimeUpdate);
    audio.addEventListener("play", this._onPlay);
    audio.addEventListener("pause", this._onPause);
  }

  async loadSource(src) {
    if (this.src === src && this.audio.getAttribute("src") === src) {
      await waitForMetadata(this.audio);
      this.duration = Number.isFinite(this.audio.duration) ? this.audio.duration : 0;
      return;
    }
    this.src = src;
    this.audio.removeAttribute("src");
    this.audio.src = src;
    await waitForMetadata(this.audio);
    this.duration = Number.isFinite(this.audio.duration) ? this.audio.duration : 0;
  }

  startGuard() {
    this.stopGuard();
    this.timer = setInterval(() => this.guard(), this.guardIntervalMs);
    if (this.timer.unref) this.timer.unref();
  }

  stopGuard() {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** High-frequency boundary check while playing. */
  guard() {
    const audio = this.audio;
    const mark = this.mark;
    if (!mark || audio.paused) return;
    const [start, end] = segmentBoundsSeconds(mark);
    const time = audio.currentTime;
    if (time >= end - 0.002) {
      try { audio.currentTime = end; } catch { /* noop */ }
      audio.pause();
      this.onTick?.(end, mark);
      return;
    }
    if (time < start - 0.002) {
      try { audio.currentTime = start; } catch { /* noop */ }
    }
    this.onTick?.(audio.currentTime, mark);
  }

  /** Clamp seeks from the native element or any external scrubber. */
  guardSeek() {
    const mark = this.mark;
    if (!mark) return;
    const requested = this.audio.currentTime;
    const clamped = clampToSegment(requested, mark);
    if (Math.abs(clamped - requested) > 1e-4) {
      try { this.audio.currentTime = clamped; } catch { /* noop */ }
    }
    this.onTick?.(clamped, mark);
  }

  /** Drag from the custom full-track range: outside the band snaps to a bound. */
  seekRequested(seconds) {
    if (!this.mark) return;
    const clamped = clampToSegment(seconds, this.mark);
    try { this.audio.currentTime = clamped; } catch { /* noop */ }
    this.onTick?.(clamped, this.mark);
  }

  async playMark(mark, src) {
    const token = ++this.token;
    this.mark = mark;
    await this.loadSource(src);
    if (token !== this.token) return; // a newer selection superseded this one
    const [start] = segmentBoundsSeconds(mark);
    try { this.audio.currentTime = start; } catch { /* noop */ }
    const result = this.audio.play();
    if (result && typeof result.then === "function") {
      await result.catch(() => { /* autoplay/device restrictions: UI stays usable */ });
    }
    if (token !== this.token) return;
    this.startGuard();
    this.onTick?.(start, mark);
    this.onState?.(true, mark);
  }

  toggle() {
    if (!this.mark) return;
    const audio = this.audio;
    if (audio.paused) {
      const [start, end] = segmentBoundsSeconds(this.mark);
      if (audio.currentTime >= end - 0.002 || audio.currentTime < start - 0.002) {
        try { audio.currentTime = start; } catch { /* noop */ }
      }
      const result = audio.play();
      if (result && typeof result.catch === "function") result.catch(() => {});
      this.startGuard();
    } else {
      audio.pause();
    }
  }

  pause() {
    this.audio.pause();
  }

  destroy() {
    this.stopGuard();
    this.audio.removeEventListener("seeking", this._onSeeking);
    this.audio.removeEventListener("timeupdate", this._onTimeUpdate);
    this.audio.removeEventListener("play", this._onPlay);
    this.audio.removeEventListener("pause", this._onPause);
  }
}

function el(tag, className = "", text = null) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== null) node.textContent = text;
  return node;
}

function setStatus(node, message, warn = false) {
  if (!node) return;
  node.textContent = message;
  node.dataset.warn = String(warn);
}

export class ObservationController {
  constructor(pathFor) {
    this.pathFor = pathFor;
    this.root = null;
    this.roomId = null;
    this.data = { audio: null, marks: [] };
    this.entries = [];
    this.duplicateIds = new Set();
    this.activeMarkId = null;
    this.audioVersion = 0;
    this.transport = null;
    this.recorder = null;
    this.recorderChunks = [];
    this.recorderStream = null;
    this.refs = {};
  }

  url(suffix = "") {
    return this.pathFor() + "/observation" + suffix;
  }

  audioUrl() {
    return this.url("/audio?v=" + this.audioVersion);
  }

  mount(root) {
    this.root = root;
    root.replaceChildren();
    root.append(el("h2", "", "观摩录音"));
    root.append(el("p", "obs-intro",
      "一条观摩录音可标两段，分别挂到词面相同的两次交棒（剧本里两次“我听见了”）。" +
      "从某次回听点播放只听它对应的区间；把进度拖到区间外会被拉回边界，听不到另一段。" +
      "区间改成无效值时，播放仍沿用上次保存有效的标记。"));

    const upload = el("div", "obs-upload");
    const fileInput = el("input", "obs-file");
    fileInput.type = "file";
    fileInput.id = "obs-audio-file";
    fileInput.accept = "audio/*,.wav,.webm,.ogg,.m4a,.mp3";
    fileInput.setAttribute("aria-label", "选择观摩录音文件");
    const recordBtn = el("button", "obs-record", "录制观摩录音");
    recordBtn.type = "button";
    recordBtn.id = "obs-record";
    const audioState = el("span", "obs-audio-state", "尚未上传观摩录音。");
    audioState.id = "obs-audio-state";
    upload.append(fileInput, recordBtn, audioState);
    root.append(upload);

    const player = el("div", "obs-player");
    player.id = "obs-player";
    player.hidden = true;
    const audio = el("audio", "obs-audio");
    audio.id = "obs-audio";
    audio.preload = "metadata";
    const playBtn = el("button", "obs-play", "播放所选区间");
    playBtn.type = "button";
    playBtn.id = "obs-play";
    const seek = el("input", "obs-seek");
    seek.type = "range";
    seek.id = "obs-seek";
    seek.min = "0";
    seek.max = "1";
    seek.step = "0.01";
    seek.value = "0";
    seek.setAttribute("aria-label", "观摩录音进度，播放时限制在所选区间内");
    const timeLabel = el("span", "obs-time", "00:00.0 / 00:00.0");
    timeLabel.id = "obs-time";
    const activeLabel = el("p", "obs-active", "在下方选择一处关联，或点回听行里的“听观摩段”。");
    activeLabel.id = "obs-active";
    player.append(audio, playBtn, seek, timeLabel, activeLabel);
    root.append(player);

    const marksHost = el("div", "obs-marks");
    marksHost.id = "obs-marks";
    root.append(marksHost);

    const form = el("form", "obs-add");
    form.id = "obs-add-form";
    form.append(el("h3", "", "添加观摩关联"));
    const eventLabel = el("label", "obs-field", "挂到哪次交棒（词面相同的两次都在列表里）");
    const newEvent = el("select", "obs-new-event");
    newEvent.id = "obs-new-event";
    eventLabel.append(newEvent);
    const interval = el("div", "obs-interval");
    const startLabel = el("label", "obs-field", "起点（秒）");
    const newStart = el("input", "obs-new-start");
    newStart.type = "number"; newStart.min = "0"; newStart.step = "0.1"; newStart.value = "0";
    startLabel.append(newStart);
    const endLabel = el("label", "obs-field", "终点（秒）");
    const newEnd = el("input", "obs-new-end");
    newEnd.type = "number"; newEnd.min = "0"; newEnd.step = "0.1"; newEnd.value = "2";
    endLabel.append(newEnd);
    interval.append(startLabel, endLabel);
    const addBtn = el("button", "obs-add-btn", "添加关联");
    addBtn.type = "submit";
    const addStatus = el("p", "obs-status", "");
    addStatus.id = "obs-add-status";
    form.append(eventLabel, interval, addBtn, addStatus);
    root.append(form);

    this.refs = { player, audio, playBtn, seek, timeLabel, activeLabel, marksHost,
      fileInput, recordBtn, audioState, form, newEvent, newStart, newEnd, addStatus };

    this.transport = new SegmentTransport(audio);
    this.transport.onTick = (time, mark) => {
      seek.value = String(time);
      const duration = this.transport.duration || this.fallbackDuration();
      timeLabel.textContent = formatClock(time) + " / " + formatClock(duration)
        + " · 区间 " + formatClock(mark.start_ms / 1000) + "–" + formatClock(mark.end_ms / 1000);
    };
    this.transport.onState = playing => {
      playBtn.textContent = playing ? "暂停区间" : "播放所选区间";
    };
    playBtn.addEventListener("click", () => this.transport.toggle());
    seek.addEventListener("input", () => this.transport.seekRequested(Number(seek.value)));
    fileInput.addEventListener("change", () => {
      const file = fileInput.files && fileInput.files[0];
      fileInput.value = "";
      if (file) this.uploadFile(file);
    });
    recordBtn.addEventListener("click", () => this.toggleRecording());
    form.addEventListener("submit", event => {
      event.preventDefault();
      this.submitNew();
    });
  }

  async syncRoom(room) {
    if (!room || room.id === this.roomId) return;
    this.roomId = room.id;
    this.data = { audio: null, marks: [] };
    this.entries = [];
    this.duplicateIds = new Set();
    this.activeMarkId = null;
    if (this.transport) {
      this.transport.pause();
      this.transport.mark = null;
      this.transport.src = null;
    }
    if (this.refs.playBtn) this.refs.playBtn.textContent = "播放所选区间";
    this.renderAll();
    await this.load();
  }

  async load() {
    try {
      this.data = await requestJson(this.url());
    } catch (error) {
      setStatus(this.refs.audioState, "观摩资料读取失败：" + error.message, true);
      return;
    }
    this.renderAll();
  }

  fallbackDuration() {
    const maxEnd = this.data.marks.reduce((max, mark) => Math.max(max, mark.end_ms / 1000), 0);
    return Math.max(this.transport?.duration || 0, maxEnd, 1);
  }

  renderAll() {
    const { audioState, player } = this.refs;
    if (this.data.audio) {
      audioState.textContent = "观摩录音已保存（" + this.data.audio.mime + "，"
        + Math.round(this.data.audio.size / 1024) + " KB）。可重新选择文件替换。";
      audioState.dataset.warn = "false";
      player.hidden = false;
      this.prepareAudio();
    } else {
      audioState.textContent = "尚未上传观摩录音；上传后即可按关联区间回听。";
      audioState.dataset.warn = "false";
      player.hidden = true;
    }
    this.renderMarks();
    this.fillAllEventSelects();
    this.updateBand();
  }

  async prepareAudio() {
    if (!this.transport || !this.data.audio) return;
    const url = this.audioUrl();
    if (this.transport.src !== url) {
      try {
        await this.transport.loadSource(url);
      } catch { /* metadata may be unavailable; guards still work */ }
      const duration = this.transport.duration || this.fallbackDuration();
      this.refs.seek.max = String(duration);
      this.refs.timeLabel.textContent = "00:00.0 / " + formatClock(duration);
      this.updateBand();
    }
  }

  eventLabelFor(entry) {
    return "第 " + entry.take + " 次 · " + (entry.at_ms / 1000).toFixed(1) + " 秒 · "
      + entry.role + " · " + entry.line_id + " · " + entry.text
      + (this.duplicateIds.has(entry.id) ? "（词面相同）" : "");
  }

  fillSelect(select, selectedId) {
    if (!select) return;
    const previous = selectedId ?? select.value;
    select.replaceChildren(...this.entries.map(entry =>
      new Option(this.eventLabelFor(entry), entry.id, false, entry.id === previous)));
    if ([...select.options].some(option => option.value === previous)) select.value = previous;
    select.disabled = this.entries.length === 0;
  }

  fillAllEventSelects() {
    this.fillSelect(this.refs.newEvent, null);
    this.refs.marksHost.querySelectorAll("select.obs-event").forEach(select => {
      const card = select.closest(".obs-mark");
      this.fillSelect(select, card?.dataset.markId && this.data.marks.find(m => m.id === card.dataset.markId)?.event_id);
    });
  }

  renderMarks(flashId = null) {
    const host = this.refs.marksHost;
    host.replaceChildren();
    if (!this.data.marks.length) {
      host.append(el("p", "obs-empty", "还没有观摩关联。先上传录音，再在下面把两段分别挂到两次同文交棒。"));
      return;
    }
    this.data.marks.map((mark, index) => this.buildMarkCard(mark, index + 1)).forEach(card => host.append(card));
    if (flashId) {
      const card = host.querySelector('[data-mark-id="' + cssEscape(flashId) + '"]');
      card?.classList.add("obs-flash");
      setTimeout(() => card?.classList.remove("obs-flash"), 1600);
    }
  }

  buildMarkCard(mark, ordinal) {
    const card = el("div", "obs-mark");
    card.dataset.markId = mark.id;
    if (mark.id === this.activeMarkId) card.classList.add("obs-active-card");

    const head = el("div", "obs-mark-head");
    head.append(el("strong", "", "观摩关联 " + ordinal),
      el("span", "obs-range-label", formatClock(mark.start_ms / 1000) + " – " + formatClock(mark.end_ms / 1000)));
    card.append(head);

    const eventLabel = el("label", "obs-field", "对应交棒（两处可分别修改）");
    const eventSelect = el("select", "obs-event");
    eventLabel.append(eventSelect);
    card.append(eventLabel);

    const interval = el("div", "obs-interval");
    const startLabel = el("label", "obs-field", "起点（秒）");
    const startInput = el("input", "obs-start");
    startInput.type = "number"; startInput.min = "0"; startInput.step = "0.1";
    startInput.value = String(mark.start_ms / 1000);
    startLabel.append(startInput);
    const endLabel = el("label", "obs-field", "终点（秒）");
    const endInput = el("input", "obs-end");
    endInput.type = "number"; endInput.min = "0"; endInput.step = "0.1";
    endInput.value = String(mark.end_ms / 1000);
    endLabel.append(endInput);
    interval.append(startLabel, endLabel);
    card.append(interval);

    const actions = el("div", "obs-mark-actions");
    const playBtn = el("button", "obs-play-mark", "听对应区间");
    playBtn.type = "button";
    const saveBtn = el("button", "obs-save", "保存关联");
    saveBtn.type = "button";
    const deleteBtn = el("button", "obs-delete", "删除");
    deleteBtn.type = "button";
    actions.append(playBtn, saveBtn, deleteBtn);

    // The linked row player is resolved lazily at click time: cards are
    // built before review entries (and late actor-uploaded recordings) are
    // attached, so a build-time audio check would hide this action forever.
    const actorBtn = el("button", "obs-actor-switch", "改听该交棒的录音");
    actorBtn.type = "button";
    actorBtn.addEventListener("click", () => this.playLinkedEventAudio(mark.event_id));
    actions.append(actorBtn);
    card.append(actions);

    const status = el("p", "obs-status", "");
    card.append(status);

    playBtn.addEventListener("click", () => this.playMark(mark.id));
    saveBtn.addEventListener("click", () => this.saveCard(card, mark.id, status));
    deleteBtn.addEventListener("click", () => this.deleteMark(mark.id, status));
    this.fillSelect(eventSelect, mark.event_id);
    return card;
  }

  readIntervalInputs(card) {
    const startSec = Number(card.querySelector(".obs-start").value);
    const endSec = Number(card.querySelector(".obs-end").value);
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec)) {
      return { error: "请输入数字秒数。" };
    }
    if (startSec < 0 || endSec <= startSec) {
      return { error: "区间无效：需要 0 ≤ 起点 < 终点。仍可播放上次保存有效的标记。" };
    }
    const duration = this.transport?.duration || 0;
    if (duration > 0 && endSec > duration + 0.05) {
      return { error: "区间无效：终点超出录音时长（" + formatClock(duration) + "）。仍可播放上次有效标记。" };
    }
    return { startMs: Math.round(startSec * 1000), endMs: Math.round(endSec * 1000) };
  }

  async saveCard(card, markId, status) {
    const parsed = this.readIntervalInputs(card);
    if (parsed.error) {
      setStatus(status, parsed.error, true);
      return;
    }
    const eventId = card.querySelector(".obs-event").value;
    if (!eventId) {
      setStatus(status, "请选择这处关联挂接的交棒。", true);
      return;
    }
    setStatus(status, "保存中…");
    try {
      const result = await requestJson(this.url("/mark"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: markId, event_id: eventId,
          start_ms: parsed.startMs, end_ms: parsed.endMs }),
      });
      this.data = result.observation;
      if (this.activeMarkId === markId) {
        this.transport.mark = this.data.marks.find(mark => mark.id === markId) || null;
      }
      this.renderMarks(markId);
      this.fillAllEventSelects();
      this.attachRowButtons();
      this.updateBand();
      const newCard = this.refs.marksHost.querySelector('[data-mark-id="' + cssEscape(markId) + '"] .obs-status');
      setStatus(newCard, "已保存；从该交棒回听只使用这个区间。");
      this.renderActive();
    } catch (error) {
      setStatus(status, "未保存：" + error.message + " 上次有效标记不变，仍可播放。", true);
    }
  }

  async deleteMark(markId, status) {
    try {
      const result = await requestJson(this.url("/mark/delete"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: markId }),
      });
      this.data = result.observation;
      if (this.activeMarkId === markId) {
        this.activeMarkId = null;
        this.transport.mark = null;
        this.transport.pause();
        this.renderActive();
      }
      this.renderMarks();
      this.fillAllEventSelects();
      this.attachRowButtons();
      setStatus(this.refs.addStatus, "已删除这处关联。");
    } catch (error) {
      setStatus(status, "删除失败：" + error.message, true);
    }
  }

  async submitNew() {
    const status = this.refs.addStatus;
    const eventId = this.refs.newEvent.value;
    const startSec = Number(this.refs.newStart.value);
    const endSec = Number(this.refs.newEnd.value);
    if (!eventId) {
      setStatus(status, "请先在回听区产生交棒记录，再选择挂接位置。", true);
      return;
    }
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || endSec <= startSec) {
      setStatus(status, "区间无效：需要 0 ≤ 起点 < 终点；已有的有效标记不受影响。", true);
      return;
    }
    const duration = this.transport?.duration || 0;
    if (duration > 0 && endSec > duration + 0.05) {
      setStatus(status, "区间无效：终点超出录音时长 " + formatClock(duration) + "。", true);
      return;
    }
    setStatus(status, "添加中…");
    try {
      const result = await requestJson(this.url("/mark"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ event_id: eventId,
          start_ms: Math.round(startSec * 1000), end_ms: Math.round(endSec * 1000) }),
      });
      this.data = result.observation;
      this.refs.newStart.value = "0";
      this.refs.newEnd.value = "2";
      this.renderMarks(result.mark.id);
      this.fillAllEventSelects();
      this.attachRowButtons();
      this.updateBand();
      setStatus(status, "已添加关联。两处关联各自独立保存，修改其一不影响另一处，也不改变接话进度。");
    } catch (error) {
      setStatus(status, "添加失败：" + error.message, true);
    }
  }

  async uploadFile(file) {
    const mime = file.type || guessMime(file.name);
    if (!mime.startsWith("audio/")) {
      setStatus(this.refs.audioState, "请选择音频文件（WAV、WebM、Ogg、MP4、MP3 等）。", true);
      return;
    }
    if (file.size > MAX_OBSERVATION_BYTES) {
      setStatus(this.refs.audioState, "观摩录音超过 25 MB 上限。", true);
      return;
    }
    setStatus(this.refs.audioState, "正在上传观摩录音…");
    try {
      const result = await requestJson(this.url("/audio"), {
        method: "POST",
        headers: { "Content-Type": mime },
        body: file,
      });
      this.audioVersion += 1;
      this.data.audio = result.audio;
      if (this.transport) {
        this.transport.mark = this.activeMarkId
          ? this.data.marks.find(mark => mark.id === this.activeMarkId) || null : null;
      }
      this.renderAll();
      setStatus(this.refs.audioState, "观摩录音已保存（" + mime + "，"
        + Math.round(result.audio.size / 1024) + " KB）。");
    } catch (error) {
      setStatus(this.refs.audioState, "上传失败：" + error.message, true);
    }
  }

  async toggleRecording() {
    if (this.recorder) {
      if (this.recorder.state === "recording") this.recorder.stop();
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
      setStatus(this.refs.audioState, "当前浏览器无法录制，可改用文件选择上传观摩录音。", true);
      return;
    }
    try {
      this.recorderStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(this.recorderStream);
      this.recorderChunks = [];
      recorder.addEventListener("dataavailable", event => {
        if (event.data.size) this.recorderChunks.push(event.data);
      });
      recorder.addEventListener("stop", () => {
        this.recorderStream?.getTracks().forEach(track => track.stop());
        this.recorder = null;
        this.refs.recordBtn.textContent = "录制观摩录音";
        const mime = recorder.mimeType || "audio/webm";
        const blob = new Blob(this.recorderChunks, { type: mime.split(";")[0] });
        if (blob.size > 0) this.uploadFile(new File([blob], "observation." + (mime.includes("wav") ? "wav" : "webm"), { type: blob.type }));
        else setStatus(this.refs.audioState, "没有录到声音，请重试或上传文件。", true);
      });
      recorder.start();
      this.recorder = recorder;
      this.refs.recordBtn.textContent = "结束录制";
      setStatus(this.refs.audioState, "正在录制观摩录音，再点一次“结束录制”保存。");
    } catch (error) {
      this.recorderStream?.getTracks().forEach(track => track.stop());
      setStatus(this.refs.audioState, "无法使用麦克风：" + error.message, true);
    }
  }

  async playMark(markId) {
    const mark = this.data.marks.find(item => item.id === markId);
    if (!mark) return;
    if (!this.data.audio) {
      this.flashCardStatus(markId, "请先上传这条观摩录音。", true);
      return;
    }
    this.activeMarkId = markId;
    this.renderActive();
    await this.prepareAudio();
    try {
      await this.transport.playMark(mark, this.audioUrl());
    } catch (error) {
      this.flashCardStatus(markId, "播放失败：" + error.message, true);
    }
  }

  flashCardStatus(markId, message, warn) {
    const card = this.refs.marksHost.querySelector('[data-mark-id="' + cssEscape(markId) + '"]');
    setStatus(card?.querySelector(".obs-status"), message, warn);
  }

  playLinkedEventAudio(eventId) {
    // The review row owns the actor's own recording element; the audio bus
    // pauses the observation transport when that element starts playing.
    const rowAudio = document.querySelector(
      '#review li[data-event-id="' + cssEscape(eventId) + '"] audio');
    if (!rowAudio) {
      this.flashGlobal("这处交棒还没有可播放的演员录音。", true);
      return;
    }
    this.activeMarkId = null;
    this.transport.mark = null;
    this.renderActive();
    const result = rowAudio.play();
    if (result && typeof result.catch === "function") {
      result.catch(error => this.flashGlobal("演员录音播放失败：" + error.message, true));
    }
    this.flashGlobal("已改听该交棒的演员自己的录音；观摩区间已停止。");
  }

  flashGlobal(message, warn = false) {
    setStatus(this.refs.activeLabel, message, warn);
  }

  renderActive() {
    const mark = this.data.marks.find(item => item.id === this.activeMarkId);
    this.refs.marksHost.querySelectorAll(".obs-mark").forEach(card => {
      card.classList.toggle("obs-active-card", card.dataset.markId === this.activeMarkId);
    });
    if (!mark) {
      this.refs.activeLabel.textContent = "在下方选择一处关联，或点回听行里的“听观摩段”。";
      this.updateBand();
      return;
    }
    const entry = this.entries.find(item => item.id === mark.event_id);
    const where = entry ? this.eventLabelFor(entry) : mark.event_id;
    this.refs.activeLabel.textContent = "正在回听：" + where + " → 只放 "
      + formatClock(mark.start_ms / 1000) + "–" + formatClock(mark.end_ms / 1000) + "。";
    this.refs.playBtn.textContent = this.transport?.audio.paused ? "播放区间" : "暂停区间";
    this.updateBand();
  }

  updateBand() {
    const seek = this.refs?.seek;
    if (!seek) return;
    const mark = this.data.marks.find(item => item.id === this.activeMarkId);
    const duration = this.transport?.duration || this.fallbackDuration();
    if (!mark || duration <= 0) {
      seek.style.removeProperty("--obs-track");
      return;
    }
    const startPct = Math.max(0, Math.min(100, (mark.start_ms / 1000) / duration * 100));
    const endPct = Math.max(0, Math.min(100, (mark.end_ms / 1000) / duration * 100));
    seek.style.setProperty("--obs-track",
      "linear-gradient(to right, #26383b 0%, #26383b " + startPct
      + "%, var(--accent) " + startPct + "%, var(--accent) " + endPct
      + "%, #26383b " + endPct + "%, #26383b 100%)");
  }

  focusNew(eventId) {
    this.root.scrollIntoView({ behavior: "smooth", block: "center" });
    if (eventId && [...this.refs.newEvent.options].some(o => o.value === eventId)) {
      this.refs.newEvent.value = eventId;
    }
    this.refs.newStart.focus();
    this.refs.form.classList.add("obs-flash-form");
    setTimeout(() => this.refs.form.classList.remove("obs-flash-form"), 1600);
  }

  focusMark(markId) {
    const card = this.refs.marksHost.querySelector('[data-mark-id="' + cssEscape(markId) + '"]');
    if (!card) return;
    card.scrollIntoView({ behavior: "smooth", block: "center" });
    card.classList.add("obs-flash");
    setTimeout(() => card.classList.remove("obs-flash"), 1600);
    card.querySelector(".obs-start")?.focus();
  }

  /** Called by app.js after every review render; injects per-entry shortcuts. */
  attachToReview(takes) {
    this.entries = (takes || []).flatMap(take =>
      take.entries.map(entry => ({ ...entry, take: take.number })));
    const counts = new Map();
    for (const entry of this.entries) counts.set(entry.text, (counts.get(entry.text) || 0) + 1);
    this.duplicateIds = new Set(
      this.entries.filter(entry => counts.get(entry.text) >= 2).map(entry => entry.id));
    this.fillAllEventSelects();
    this.attachRowButtons();
    this.renderActive();
  }

  attachRowButtons() {
    const review = document.getElementById("review");
    if (!review) return;
    review.querySelectorAll("li[data-event-id]").forEach(row => {
      // Re-attachment happens after every mark add/edit/delete; drop the
      // previously injected shortcuts first so rows never accumulate stale
      // buttons or outdated interval labels.
      row.querySelectorAll(".obs-row-play,.obs-row-edit,.obs-row-link")
        .forEach(button => button.remove());
      const eventId = row.dataset.eventId;
      const mark = this.data.marks.find(item => item.event_id === eventId);
      if (mark) {
        const play = el("button", "obs-row-play");
        play.type = "button";
        play.textContent = "听观摩段 " + formatClock(mark.start_ms / 1000)
          + "–" + formatClock(mark.end_ms / 1000);
        play.addEventListener("click", () => this.playMark(mark.id));
        row.append(play);
        const edit = el("button", "obs-row-edit", "编辑观摩关联");
        edit.type = "button";
        edit.addEventListener("click", () => this.focusMark(mark.id));
        row.append(edit);
      } else if (this.duplicateIds.has(eventId)) {
        const link = el("button", "obs-row-link", "标观摩区间");
        link.type = "button";
        link.addEventListener("click", () => this.focusNew(eventId));
        row.append(link);
      }
    });
  }
}

function cssEscape(value) {
  return String(value).replace(/[^a-zA-Z0-9_-]/g, ch => "\\" + ch);
}
