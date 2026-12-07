/* Single-focus audio coordination.
 *
 * Every audible element (review recordings, generated cue players and the
 * bounded observation transport) registers here. Starting one source pauses
 * every other registered element, so switching from an observation segment to
 * the actor's own recording can never leave the old track audible.
 */

const players = new Set();

export function trackAudio(element) {
  if (!element || players.has(element)) return element;
  players.add(element);
  element.addEventListener("play", () => {
    for (const other of players) {
      if (other !== element) {
        try { other.pause(); } catch { /* element already gone */ }
      }
    }
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      window.speechSynthesis.cancel();
    }
  });
  return element;
}

export function untrackAudio(element) {
  players.delete(element);
}

export function stopAllAudio() {
  for (const element of players) {
    try { element.pause(); } catch { /* noop */ }
  }
  if (typeof window !== "undefined" && "speechSynthesis" in window) {
    window.speechSynthesis.cancel();
  }
}
