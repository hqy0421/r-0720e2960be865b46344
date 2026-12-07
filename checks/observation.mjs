import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

/* End-to-end check for the observation-track segment feature.
 *
 * One observation recording carries two marks bound to the two word-identical
 * handoffs ("我听见了。" -> clock-heard / rope-heard). The scenario verifies:
 *  - each review point plays only its own [start,end] band;
 *  - dragging/seeking outside the band snaps back to a boundary and the
 *    playback guard stops exactly at the end;
 *  - an invalid edit is rejected by UI and API and the last valid mark plays;
 *  - the two associations are edited independently without button buildup;
 *  - switching to the actor's own recording pauses the observation source
 *    (single-focus audio bus) and leaves exactly one source playing;
 *  - none of the annotation work changes the take's handoff progress.
 */

async function until(predicate, description) {
  for (let attempt = 0; attempt < 160; attempt++) {
    if (await predicate()) return;
    await delay(70);
  }
  throw new Error('Timed out: ' + description);
}

function wavBuffer(seconds, rate = 8000, frequency = 440) {
  const frames = Math.floor(seconds * rate);
  const data = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i++) {
    data.writeInt16LE(Math.round(2600 * Math.sin(2 * Math.PI * frequency * i / rate)), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

async function connect(child) {
  let info = '';
  let failure;
  child.stderr.on('data', chunk => { info += chunk; });
  child.once('error', error => { failure = error; });
  await until(() => {
    if (failure) throw failure;
    return info.includes('DevTools listening on ws://127.0.0.1:');
  }, 'local browser started');
  const port = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(info)[1];
  const tabs = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  const socket = new WebSocket(tabs.find(item => item.type === 'page').webSocketDebuggerUrl);
  await once(socket, 'open');
  let sequence = 0;
  const pending = new Map();
  const consoleEvents = [];
  socket.addEventListener('message', event => {
    const result = JSON.parse(event.data);
    if (result.method === 'Runtime.consoleAPICalled') {
      const text = (result.params.args || [])
        .map(a => a.value ?? a.description ?? a.type).join(' ');
      consoleEvents.push(result.params.type + ': ' + text);
    } else if (result.method === 'Runtime.exceptionThrown') {
      consoleEvents.push('exception: ' +
        (result.params.exceptionDetails.exception?.description ?? result.params.exceptionDetails.text));
    } else if (result.method === 'Log.entryAdded') {
      consoleEvents.push('log[' + result.params.entry.level + ']: ' + result.params.entry.text);
    }
    if (pending.has(result.id)) pending.get(result.id)(result);
  });
  async function send(method, params = {}) {
    const id = ++sequence;
    let timer;
    const reply = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Browser request timed out: ' + method)), 8_000);
      pending.set(id, resolve);
      socket.send(JSON.stringify({ id, method, params }));
    }).finally(() => {
      clearTimeout(timer);
      pending.delete(id);
    });
    if (reply.error) throw new Error(reply.error.message);
    return reply.result;
  }
  return {
    close: () => socket.close(), send, consoleEvents,
    async evaluate(action) {
      const outcome = await send('Runtime.evaluate', {
        expression: '(' + action.toString() + ')()', returnByValue: true, awaitPromise: true,
      });
      if (outcome.exceptionDetails) {
        throw new Error(outcome.exceptionDetails.exception?.description ?? outcome.exceptionDetails.text);
      }
      return outcome.result.value;
    },
    async expr(expression) {
      const outcome = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (outcome.exceptionDetails) {
        throw new Error(outcome.exceptionDetails.exception?.description ?? outcome.exceptionDetails.text);
      }
      return outcome.result.value;
    },
  };
}

/* Self-contained page helper; serialized into the browser, so it may only
 * reference its own locals and window globals. */
function installPageHelpers() {
  window.obs = {
    clickText(selector, text) {
      const btn = [...document.querySelectorAll(selector)]
        .find(item => item.textContent.includes(text));
      if (!btn) throw new Error('找不到按钮: ' + text);
      btn.click();
    },
    clickCandidate(lineId) {
      const btn = [...document.querySelectorAll('#matches button')]
        .find(item => item.textContent.includes(lineId));
      if (!btn) throw new Error('找不到候选: ' + lineId);
      btn.click();
    },
    setValue(selector, value) {
      const field = document.querySelector(selector);
      field.value = value;
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.dispatchEvent(new Event('change', { bubbles: true }));
    },
    reviewEvents() {
      return [...document.querySelectorAll('#review li[data-event-id]')]
        .map(li => ({ id: li.dataset.eventId, text: li.textContent }));
    },
    addMark(eventId, start, end) {
      const form = document.querySelector('#obs-add-form');
      form.querySelector('.obs-new-event').value = eventId;
      form.querySelector('.obs-new-start').value = String(start);
      form.querySelector('.obs-new-end').value = String(end);
      form.querySelector('.obs-add-btn').click();
    },
    card(markId) { return document.querySelector('.obs-mark[data-mark-id="' + markId + '"]'); },
    cardStatus(markId) {
      const node = this.card(markId)?.querySelector('.obs-status');
      return node ? { text: node.textContent, warn: node.dataset.warn } : null;
    },
    setCardInputs(markId, start, end) {
      const card = this.card(markId);
      card.querySelector('.obs-start').value = String(start);
      card.querySelector('.obs-end').value = String(end);
    },
    saveCard(markId) { this.card(markId).querySelector('.obs-save').click(); },
    clickCardPlay(markId) { this.card(markId).querySelector('.obs-play-mark').click(); },
    clickActorSwitch(markId) { this.card(markId).querySelector('.obs-actor-switch').click(); },
    clickRowPlay(eventId) {
      const btn = document.querySelector('#review li[data-event-id="' + eventId + '"] .obs-row-play');
      if (!btn) throw new Error('回听行没有观摩段按钮: ' + eventId);
      btn.click();
    },
    rowShortcutCounts() {
      return {
        play: document.querySelectorAll('#review .obs-row-play').length,
        edit: document.querySelectorAll('#review .obs-row-edit').length,
        link: document.querySelectorAll('#review .obs-row-link').length,
      };
    },
    seekDrag(value) {
      const seek = document.querySelector('#obs-seek');
      seek.value = String(value);
      seek.dispatchEvent(new Event('input', { bubbles: true }));
    },
    obsAudio() {
      const a = document.querySelector('.obs-audio');
      return { currentTime: a.currentTime, paused: a.paused, src: a.src };
    },
    actorAudio(eventId) {
      const a = document.querySelector('#review li[data-event-id="' + eventId + '"] audio');
      return a ? { currentTime: a.currentTime, paused: a.paused, src: a.src } : null;
    },
    audioInventory() {
      return [...document.querySelectorAll('audio')].map(a => ({
        kind: a.classList.contains('obs-audio') ? 'observation' : 'review',
        paused: a.paused,
      }));
    },
  };
}

const directory = await mkdtemp(join(tmpdir(), 'practiceturn-observation-'));
const observationWav = join(directory, 'observation.wav');
await writeFile(observationWav, wavBuffer(12, 8000, 392));
const actorWav = wavBuffer(2, 8000, 660);
const command = process.platform === 'win32' ? 'py' : 'python';
const argumentsBefore = process.platform === 'win32' ? ['-3.12'] : [];
const server = spawn(command, [...argumentsBefore, '-B', '-u', '-m', 'practiceturn.server', '--port', '0',
  '--db', join(directory, 'rehearsals.sqlite')], { stdio: ['ignore', 'pipe', 'pipe'] });
let stdout = '', serverLog = '';
server.stdout.on('data', chunk => { stdout += chunk; });
server.stderr.on('data', chunk => { serverLog += chunk; });
const serverClosed = new Promise(resolve => server.once('close', resolve));
let browser, closed, page;

try {
  await until(() => stdout.includes('PracticeTurn:'), 'Python startup');
  const origin = stdout.trim().split(' ').at(-1);
  browser = spawn(process.env.CHROMIUM_BIN ?? 'chromium', [
    '--headless', '--disable-gpu', '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1', '--window-size=1280,1400',
    '--autoplay-policy=no-user-gesture-required',
    '--user-data-dir=' + join(directory, 'profile'), 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  closed = new Promise(resolve => browser.once('close', resolve));
  page = await connect(browser);
  const evaluate = page.evaluate;
  await page.send('Page.enable');
  await page.send('DOM.enable');
  await page.send('Runtime.enable');
  await page.send('Log.enable');
  await page.send('Page.navigate', { url: origin });
  await until(() => evaluate(() => !!document.querySelector('#role option')), 'rehearsal role choices');

  await evaluate(installPageHelpers);
  await evaluate(() => {
    document.querySelector('#role').value = '灯塔员';
    document.querySelector('#setup button').click();
  });
  await until(() => evaluate(() => !document.querySelector('#desk').hidden), 'working rehearsal starts');
  // The app's guarded action wrapper keeps a module-level busy flag until the
  // whole handler (including the cue play promise) settles; wait for its
  // completion status so the next click is never swallowed by re-entrancy.
  await until(() => evaluate(() => document.querySelector('#status').textContent.includes('现在排练')),
    'setup handler finished');

  // Drive the take in the script's dependency order so the event sequence is
  // exactly lamp-in, clock-start, rope-down, clock-heard, rope-heard.
  await evaluate(() => window.obs.setValue('#reading', '灯还亮吗'));
  await evaluate(() => document.querySelector('#suggest').click());
  await until(() => evaluate(() => !!document.querySelector('#matches button')), 'lamp suggestion');
  await evaluate(() => document.querySelector('#matches button').click());
  await until(() => evaluate(() => document.querySelector('#review').textContent.includes('lamp-in')), 'lamp event saved');
  await until(() => evaluate(() => document.querySelector('#status').textContent.includes('已确认 lamp-in')),
    'lamp confirm handler finished');

  await evaluate(() => window.obs.clickText('#partners button', '报时员 · 还有两分钟'));
  await until(() => evaluate(() => document.querySelector('#review').textContent.includes('clock-start')), 'clock-start event');
  await until(() => evaluate(() => document.querySelector('#status').textContent.includes('已接对手句 clock-start')),
    'clock-start partner handler finished');

  await evaluate(() => window.obs.clickText('#partners button', '船工 · 绳子已经放下了'));
  await until(() => evaluate(() => document.querySelector('#review').textContent.includes('rope-down')), 'rope-down event');
  await until(() => evaluate(() => document.querySelector('#status').textContent.includes('已接对手句 rope-down')),
    'rope-down partner handler finished');

  await evaluate(() => window.obs.setValue('#reading', '我听见了'));
  await evaluate(() => document.querySelector('#suggest').click());
  await until(() => evaluate(() =>
    [...document.querySelectorAll('#matches button')].some(b => b.textContent.includes('clock-heard'))),
    'clock-heard candidate');
  await evaluate(() => window.obs.clickCandidate('clock-heard'));
  await until(() => evaluate(() => document.querySelector('#review').textContent.includes('clock-heard')), 'clock-heard confirmed');
  await until(() => evaluate(() => document.querySelector('#status').textContent.includes('已确认 clock-heard')),
    'clock-heard confirm handler finished');

  await evaluate(() => window.obs.setValue('#reading', '我听见了'));
  await evaluate(() => document.querySelector('#suggest').click());
  await until(() => evaluate(() =>
    [...document.querySelectorAll('#matches button')].some(b => b.textContent.includes('rope-heard'))),
    'rope-heard candidate');
  await evaluate(() => window.obs.clickCandidate('rope-heard'));
  await until(() => evaluate(() => {
    const events = window.obs.reviewEvents();
    return events.some(e => e.text.includes('clock-heard')) && events.some(e => e.text.includes('rope-heard'));
  }), 'both same-word handoffs in review');
  await until(() => evaluate(() => document.querySelector('#status').textContent.includes('已确认 rope-heard')),
    'rope-heard confirm handler finished');

  const events = await evaluate(() => window.obs.reviewEvents());
  const clockEvent = events.find(e => e.text.includes(' · clock-heard · ')).id;
  const ropeEvent = events.find(e => e.text.includes(' · rope-heard · ')).id;
  const eventOrder = events.map(e => e.id);
  const roomId = await evaluate(() => location.hash.slice(1));
  assert.match(roomId, /^[a-f0-9]{32}$/);
  const roomBefore = await (await fetch(origin + '/api/rooms/' + roomId)).json();
  const revisionBefore = roomBefore.revision;
  assert.deepEqual(roomBefore.completed,
    ['lamp-in', 'clock-start', 'rope-down', 'clock-heard', 'rope-heard']);

  // Upload the one observation track through the real file input. CDP sets the
  // files; dispatch change ourselves only if the browser has not consumed it.
  const documentNode = await page.send('DOM.getDocument', { depth: -1 });
  const fileNode = await page.send('DOM.querySelector', {
    nodeId: documentNode.root.nodeId, selector: '#obs-audio-file',
  });
  await page.send('DOM.setFileInputFiles', { nodeId: fileNode.nodeId, files: [observationWav] });
  await evaluate(() => {
    const input = document.querySelector('#obs-audio-file');
    if (input.files && input.files.length) {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }
  });
  await until(() => evaluate(() => document.querySelector('#obs-audio-state').textContent.includes('已保存')),
    'observation track uploaded');
  await until(() => evaluate(() =>
    !document.querySelector('#obs-player').hidden && Number(document.querySelector('#obs-seek').max) >= 11.5),
    'observation metadata duration 12s');

  // Two associations, each attached to one of the identical handoffs.
  await page.expr(`window.__ids = ${JSON.stringify({ clockEvent, ropeEvent })};`);
  await evaluate(() => window.obs.addMark(window.__ids.clockEvent, 1, 4));
  await until(() => evaluate(() => document.querySelectorAll('.obs-mark').length === 1), 'clock mark card');
  const clockMarkId = await evaluate(() => document.querySelector('.obs-mark').dataset.markId);
  await evaluate(() => window.obs.addMark(window.__ids.ropeEvent, 6, 9));
  await until(() => evaluate(() => document.querySelectorAll('.obs-mark').length === 2), 'rope mark card');
  const ropeMarkId = await evaluate(() =>
    [...document.querySelectorAll('.obs-mark')].at(-1).dataset.markId);
  await page.expr(`window.__ids = ${JSON.stringify({ clockEvent, ropeEvent, clockMarkId, ropeMarkId })};`);

  let observation = await (await fetch(origin + '/api/rooms/' + roomId + '/observation')).json();
  const marksByEvent = Object.fromEntries(observation.marks.map(m => [m.event_id, m]));
  assert.equal(marksByEvent[clockEvent].start_ms, 1000);
  assert.equal(marksByEvent[clockEvent].end_ms, 4000);
  assert.equal(marksByEvent[ropeEvent].start_ms, 6000);
  assert.equal(marksByEvent[ropeEvent].end_ms, 9000);
  assert.ok(observation.audio && observation.audio.size > 100000);

  // Review rows expose exactly one set of shortcuts per associated handoff.
  await until(() => evaluate(() =>
    !!document.querySelector('#review li[data-event-id="' + window.__ids.clockEvent + '"] .obs-row-play')),
    'clock review row play shortcut');
  await until(() => evaluate(() =>
    !!document.querySelector('#review li[data-event-id="' + window.__ids.ropeEvent + '"] .obs-row-play')),
    'rope review row play shortcut');

  // Play the clock segment from its card: starts exactly at its start boundary.
  await evaluate(() => window.obs.clickCardPlay(window.__ids.clockMarkId));
  await until(() => evaluate(() => {
    const a = window.obs.obsAudio();
    return a.src.includes('/observation/audio') && Math.abs(a.currentTime - 1) < 0.2;
  }), 'clock segment starts at 1s');
  assert.match(await evaluate(() => document.querySelector('#obs-active').textContent), /clock-heard/);

  // Dragging the scrubber into the OTHER segment region snaps to this band's end.
  await evaluate(() => window.obs.seekDrag(11.5));
  await until(() => evaluate(() => Math.abs(window.obs.obsAudio().currentTime - 4) < 0.05),
    'drag beyond segment end clamps to 4s');
  assert.ok(Math.abs(Number(await evaluate(() => document.querySelector('#obs-seek').value)) - 4) < 0.05);
  // Dragging before the band snaps to its start.
  await evaluate(() => window.obs.seekDrag(0));
  await until(() => evaluate(() => Math.abs(window.obs.obsAudio().currentTime - 1) < 0.05),
    'drag before segment start clamps to 1s');
  // A native seek outside the band is clamped by the seeking guard.
  await page.expr(`(() => { const a = document.querySelector('.obs-audio'); a.currentTime = 4.4; a.dispatchEvent(new Event('seeking')); })()`);
  await until(() => evaluate(() => Math.abs(window.obs.obsAudio().currentTime - 4) < 0.05),
    'native seeking outside band is clamped');

  // The high-frequency playback guard stops at the end boundary (deterministic
  // timeupdate kick; the 20ms interval runs the same guard in real playback).
  await evaluate(() => window.obs.clickCardPlay(window.__ids.clockMarkId));
  await until(() => evaluate(() => Math.abs(window.obs.obsAudio().currentTime - 1) < 0.2),
    'clock segment restarts at 1s for end-guard check');
  await page.expr(`(() => { const a = document.querySelector('.obs-audio'); a.currentTime = 4.05; a.dispatchEvent(new Event('timeupdate')); })()`);
  await until(() => evaluate(() => {
    const a = window.obs.obsAudio();
    return a.paused === true && Math.abs(a.currentTime - 4) < 0.05;
  }), 'playback guard pauses exactly at segment end');

  // An invalid edit is rejected by the UI; the API and playback keep the last
  // valid marker.
  await evaluate(() => window.obs.setCardInputs(window.__ids.clockMarkId, 5, 4));
  await evaluate(() => window.obs.saveCard(window.__ids.clockMarkId));
  await until(() => evaluate(() => {
    const status = window.obs.cardStatus(window.__ids.clockMarkId);
    return status && status.warn === 'true' && status.text.includes('无效');
  }), 'invalid interval shows warning');
  observation = await (await fetch(origin + '/api/rooms/' + roomId + '/observation')).json();
  const clockAfterInvalid = observation.marks.find(m => m.id === clockMarkId);
  assert.deepEqual([clockAfterInvalid.start_ms, clockAfterInvalid.end_ms], [1000, 4000]);
  await evaluate(() => window.obs.clickCardPlay(window.__ids.clockMarkId));
  await until(() => evaluate(() => Math.abs(window.obs.obsAudio().currentTime - 1) < 0.2),
    'last valid clock marker still plays after invalid edit');

  // A valid edit updates only the clock association...
  await evaluate(() => window.obs.setCardInputs(window.__ids.clockMarkId, 1.5, 3.5));
  await evaluate(() => window.obs.saveCard(window.__ids.clockMarkId));
  await until(() => evaluate(() => window.obs.cardStatus(window.__ids.clockMarkId)?.text.includes('已保存')),
    'clock valid edit saved');
  // ...and the rope association is modified independently.
  await evaluate(() => window.obs.setCardInputs(window.__ids.ropeMarkId, 6.5, 8.5));
  await evaluate(() => window.obs.saveCard(window.__ids.ropeMarkId));
  await until(() => evaluate(() => window.obs.cardStatus(window.__ids.ropeMarkId)?.text.includes('已保存')),
    'rope valid edit saved');

  observation = await (await fetch(origin + '/api/rooms/' + roomId + '/observation')).json();
  const finalMarks = Object.fromEntries(observation.marks.map(m => [m.id, m]));
  assert.deepEqual([finalMarks[clockMarkId].start_ms, finalMarks[clockMarkId].end_ms], [1500, 3500]);
  assert.deepEqual([finalMarks[ropeMarkId].start_ms, finalMarks[ropeMarkId].end_ms], [6500, 8500]);

  // Repeated re-attachment after saves must not stack shortcut buttons.
  const counts = await evaluate(() => window.obs.rowShortcutCounts());
  assert.deepEqual(counts, { play: 2, edit: 2, link: 0 });

  // Observation annotation work alone left the take progress untouched.
  const roomAfterObs = await (await fetch(origin + '/api/rooms/' + roomId)).json();
  assert.equal(roomAfterObs.revision, revisionBefore, 'observation edits do not bump room revision');
  assert.deepEqual(roomAfterObs.completed, roomBefore.completed);

  // Give the rope handoff the actor's own recording (the rehearsal's own audio
  // endpoint), then reload so the review row renders its player.
  const uploadActor = await fetch(origin + '/api/rooms/' + roomId + '/audio/' + ropeEvent, {
    method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: actorWav,
  });
  assert.equal(uploadActor.status, 200);
  const roomAfterActor = await (await fetch(origin + '/api/rooms/' + roomId)).json();

  // The page already sits at origin#<roomId> (the setup handler set the hash),
  // so navigating to the identical URL does not reload the document. Force a
  // real reload; the hash is preserved and the app restores the room itself.
  await page.send('Page.reload', { ignoreCache: true });
  await delay(900);
  await until(() => evaluate(() => document.querySelectorAll('#review li[data-event-id]').length >= 5),
    'review restored after reload');
  await until(() => evaluate(() => document.querySelectorAll('.obs-mark').length === 2),
    'observation marks restored after reload');
  await evaluate(installPageHelpers);
  await page.expr(`window.__ids = ${JSON.stringify({ clockEvent, ropeEvent, clockMarkId, ropeMarkId })};`);
  await until(() => evaluate(() =>
    !!window.obs.actorAudio(window.__ids.ropeEvent)
    && window.obs.actorAudio(window.__ids.ropeEvent).src.includes('/audio/')),
    'actor recording player rendered');
  // The card's lazy switch action exists even though the card was built before
  // the review entries were attached on this fresh page.
  await until(() => evaluate(() =>
    !!window.obs.card(window.__ids.ropeMarkId)?.querySelector('.obs-actor-switch')),
    'card offers switching to the actor recording');

  // Start the rope segment FROM THE REVIEW ROW shortcut (the director's entry
  // point at the回听点), at the edited 6.5s boundary.
  await evaluate(() => window.obs.clickRowPlay(window.__ids.ropeEvent));
  await until(() => evaluate(() => Math.abs(window.obs.obsAudio().currentTime - 6.5) < 0.2),
    'rope segment starts at its (edited) 6.5s boundary');
  assert.equal(await evaluate(() => window.obs.obsAudio().paused), false, 'observation segment is playing');

  // Switch via the card's "改听该交棒的录音" action: the bus must stop the
  // observation source and leave only the actor recording playing.
  await evaluate(() => window.obs.clickActorSwitch(window.__ids.ropeMarkId));
  await until(() => evaluate(() => window.obs.obsAudio().paused === true),
    'observation segment is paused when actor recording starts');
  const actor = await evaluate(() => window.obs.actorAudio(window.__ids.ropeEvent));
  assert.equal(actor.paused, false, 'actor recording is playing');
  assert.ok(actor.src.includes('/audio/' + ropeEvent), 'the new source is the rope handoff recording');
  const inventory = await evaluate(() => window.obs.audioInventory());
  const playing = inventory.filter(a => !a.paused);
  assert.equal(playing.length, 1, 'exactly one audio element is playing');
  assert.equal(playing[0].kind, 'review', 'the sole playing source is the actor recording');

  // The whole workflow never touched this take's handoff progress.
  const roomAfter = await (await fetch(origin + '/api/rooms/' + roomId)).json();
  assert.equal(roomAfter.revision, roomAfterActor.revision, 'playback/annotation do not change revision');
  assert.deepEqual(roomAfter.completed, roomBefore.completed);
  const reviewAfter = await (await fetch(origin + '/api/rooms/' + roomId + '/review')).json();
  assert.deepEqual(reviewAfter[0].entries.map(e => e.id), eventOrder, 'event order/ids unchanged');
  assert.equal(roomAfter.status, 'active');

  console.log('PracticeTurn observation segments PASS: bounded playback, drag/seek clamp, end guard, last-valid fallback, independent links, no button buildup, exclusive actor switch, progress untouched');
} catch (error) {
  if (page) {
    console.error('--- browser console ---\n' + (page.consoleEvents.join('\n') || '(none)'));
    console.error('--- obs audio diagnostics ---');
    const diagExpression = [
      '(() => {',
      "  const a = document.querySelector('.obs-audio');",
      "  if (!a) return 'no obs audio element';",
      '  const ranges = a.seekable && a.seekable.length ? [a.seekable.start(0), a.seekable.end(0)] : [];',
      '  return JSON.stringify({ currentTime: a.currentTime, paused: a.paused, muted: a.muted,',
      '    readyState: a.readyState, networkState: a.networkState, error: a.error && a.error.code,',
      '    duration: a.duration, src: a.src, seekable: ranges,',
      "    active: document.querySelector('#obs-active')?.textContent,",
      "    cardStatus: document.querySelector('.obs-mark .obs-status')?.textContent });",
      '})()',
    ].join('\n');
    console.error(await page.expr(diagExpression).catch(diagnosticError => String(diagnosticError)));
    console.error('--- page text ---\n' + await page.evaluate(() => document.body.innerText).catch(() => ''));
  }
  if (serverLog) console.error('--- server log tail ---\n' + serverLog.split('\n').slice(-25).join('\n'));
  throw error;
} finally {
  page?.close();
  if (browser) { browser.kill(); await closed; }
  server.kill();
  await serverClosed;
  await rm(directory, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 });
}
