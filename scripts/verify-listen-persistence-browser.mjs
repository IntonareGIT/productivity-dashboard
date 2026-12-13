/**
 * Real-browser checks for Listen surviving the view that started it.
 *
 * Omar's report (Dec 13, 2026): "the listen in split screen stops when I exit the
 * split screen, I want it to keep working maybe even keep the play/resume at the
 * top bar". So the contract these checks hold the app to is:
 *
 *  1. Reading started inside a split pane keeps going when the split closes.
 *  2. It keeps going when the reader moves to another tab.
 *  3. The top bar carries a player — play/pause, what is being read, stop — and
 *     it appears exactly while something is playing or paused.
 *  4. Pause and Resume from the top bar really drive the voice, and Stop ends
 *     the session and takes the player away.
 *
 * Runs against the REAL app in Chrome (not the harness), with a fake speech
 * engine injected before the app loads, because headless Chrome has no voices.
 * The components under test are untouched; only `window.speechSynthesis` is
 * replaced. Requires the dev server: `npx vite --port 5199`, then
 * `npm run verify:listenpersist`.
 */
import { chromium } from 'playwright';

const BASE = process.env.APP_URL ?? 'http://localhost:5199/';
const SHOT_DIR = process.env.SHOT_DIR ?? '/downloads';

let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { console.log(`PASS  ${name}${detail ? ' :: ' + detail : ''}`); pass += 1; }
  else { console.log(`FAIL  ${name}${detail ? ' :: ' + detail : ''}`); fail += 1; }
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Poll until `fn` returns a truthy value, or give up. */
const until = async (fn, timeout = 10000, step = 100) => {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const value = await fn().catch(() => null);
    if (value) return value;
    await sleep(step);
  }
  return null;
};

const NOTE = `# 1. Fundamentals of Vibration

Vibration is the motion of a body about a reference position. It is described by displacement, velocity and acceleration, and every one of them can be written as a function of time.

## 1.1 Elements of a vibrating system

- **Mass or inertia**: stores kinetic energy
- **Spring**: stores potential energy
- **Damper**: removes energy

The number of degrees of freedom is the number of independent coordinates needed to describe the motion. A single coordinate means a single degree of freedom.

## 1.2 Natural frequency

The natural frequency depends only on stiffness and mass, never on the amplitude of the motion. Halving the mass raises the natural frequency by a factor of one point four one.

## 1.3 Damped free vibration

The equation of motion is written with the damping ratio, and the damping ratio decides the shape of the response. A system under one is underdamped, over one is overdamped, and exactly one is critically damped.

## Self-check

What happens to the natural frequency when the spring stiffness is quadrupled? It doubles, because the natural frequency is proportional to the square root of stiffness.
`;

const launch = async () => {
  try {
    return await chromium.launch();
  } catch {
    return await chromium.launch({ executablePath: process.env.CHROME_PATH ?? '/usr/bin/google-chrome' });
  }
};

const browser = await launch();
const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));

/**
 * A speech engine with a clock we control.
 *
 * It records every utterance it is asked to say, so "reading carried on" is
 * measured rather than assumed, and it honours pause/resume/cancel the way the
 * real one does.
 */
await context.addInitScript(() => {
  const state = {
    spoken: [],
    speaking: false,
    paused: false,
    cancels: 0,
    pauses: 0,
    resumes: 0,
  };
  window.__speech = state;
  let timer = 0;
  let current = null;
  const finish = (utt) => {
    state.speaking = false;
    current = null;
    utt.onend?.(new Event('end'));
  };
  const engine = {
    get speaking() { return state.speaking; },
    get pending() { return false; },
    get paused() { return state.paused; },
    onvoiceschanged: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    getVoices: () => [
      { name: 'Google US English', lang: 'en-US', voiceURI: 'Google US English', localService: false, default: true },
      { name: 'Samantha', lang: 'en-US', voiceURI: 'Samantha', localService: true, default: false },
    ],
    speak(utt) {
      state.spoken.push(utt.text);
      state.speaking = true;
      state.paused = false;
      current = utt;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => finish(utt), 900);
    },
    cancel() {
      state.cancels += 1;
      state.speaking = false;
      state.paused = false;
      current = null;
      window.clearTimeout(timer);
    },
    pause() {
      state.pauses += 1;
      state.paused = true;
      window.clearTimeout(timer);
    },
    resume() {
      state.resumes += 1;
      state.paused = false;
      const utt = current;
      if (!utt) return;
      state.speaking = true;
      timer = window.setTimeout(() => finish(utt), 400);
    },
  };
  window.SpeechSynthesisUtterance = class {
    constructor(text) { this.text = text; this.rate = 1; this.pitch = 1; this.voice = null; this.lang = 'en-US'; }
  };
  Object.defineProperty(window, 'speechSynthesis', { value: engine, configurable: true });
});

await page.goto(BASE, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('header', { timeout: 20000 });

/** Seed one subject with one long note, through the app's own repository. */
const seeded = await page.evaluate(async (note) => {
  const repo = await import('/src/features/library/libraryRepo.ts');
  const subjectId = await repo.saveSubject({ name: 'Vibration', color: '#6366f1' });
  const topicId = await repo.saveTopic({ subjectId, title: '1-Fundamentals', notes: note });
  return { subjectId, topicId };
}, NOTE);
check('a note to read exists', Boolean(seeded?.topicId));

/** Open the note in a split pane, the way the app's own split tool does. */
const opened = await page.evaluate(async (topicId) => {
  const store = await import('/src/stores/useSplitCommandStore.ts');
  store.requestSplitCommand({ action: 'open', pane: 'left', viewType: 'notes', topicId });
  return true;
}, seeded.topicId);
check('the split pane was asked for', opened === true);

const paneListen = page.locator('[data-testid="notes-listen"] button', { hasText: 'Listen' }).first();
const paneReady = await until(async () => (await paneListen.count()) > 0, 15000);
check('the note is open in the split pane with its Listen control', Boolean(paneReady));

await paneListen.click();

// 1. Reading started inside the pane.
const started = await until(async () => (await page.evaluate(() => window.__speech.spoken.length)) > 0, 8000);
check('Listen starts reading inside the split pane', Boolean(started),
  `${await page.evaluate(() => window.__speech.spoken.length)} sentences`);

const spokenInPane = await page.evaluate(() => window.__speech.spoken.length);
await until(async () => (await page.evaluate(() => window.__speech.spoken.length)) > spokenInPane + 1, 8000);
check('more than one sentence is read while the pane is open',
  (await page.evaluate(() => window.__speech.spoken.length)) > spokenInPane + 1);

// 2. Close the split. THIS is the reported bug.
await page.getByRole('button', { name: 'Close split view' }).first().click();
await sleep(600);
const paneGone = (await page.locator('[data-testid="notes-listen"]').count()) === 0;
check('the split pane (and its Listen control) is gone', paneGone);

const player = page.locator('[data-testid="listen-player"]');
const playerShown = await until(async () => (await player.count()) > 0, 6000);
check('the top bar shows the player once the pane closes', Boolean(playerShown));

const beforeClose = await page.evaluate(() => window.__speech.spoken.length);
const keptGoing = await until(async () => (await page.evaluate(() => window.__speech.spoken.length)) > beforeClose + 2, 10000);
const afterClose = await page.evaluate(() => window.__speech.spoken.length);
check('reading continues after the split screen closes', Boolean(keptGoing), `${beforeClose} -> ${afterClose} sentences`);

const title = (await page.locator('[data-testid="listen-player-title"]').innerText()).trim();
check('the player says what is being read', title.includes('1-Fundamentals'), title);
const sentence = (await page.locator('[data-testid="listen-player-sentence"]').innerText()).trim();
check('the player shows the sentence being read', sentence.length > 10, sentence.slice(0, 60));

await page.screenshot({ path: `${SHOT_DIR}/listen-1-after-split-closed.png` });

// 3. Moving to another tab keeps it going.
await page.getByRole('button', { name: 'Calendar' }).first().click();
await sleep(400);
const onCalendar = await page.evaluate(() => window.__speech.spoken.length);
const tabKeptGoing = await until(async () => (await page.evaluate(() => window.__speech.spoken.length)) > onCalendar + 1, 8000);
check('reading continues on another tab', Boolean(tabKeptGoing), `${onCalendar} -> ${await page.evaluate(() => window.__speech.spoken.length)}`);
check('the player is still in the top bar on another tab', (await player.count()) > 0);
await page.screenshot({ path: `${SHOT_DIR}/listen-2-other-tab.png` });

// 4. Pause and resume from the top bar.
await page.getByRole('button', { name: 'Pause reading' }).click();
const pausedAt = await page.evaluate(() => window.__speech.spoken.length);
await sleep(2200);
const stillPaused = await page.evaluate(() => window.__speech.spoken.length);
check('Pause in the top bar stops the voice', stillPaused === pausedAt, `${pausedAt} -> ${stillPaused}`);
check('the player offers Resume while paused',
  await page.getByRole('button', { name: 'Resume reading' }).isVisible());
await page.screenshot({ path: `${SHOT_DIR}/listen-3-paused-from-top-bar.png` });

await page.getByRole('button', { name: 'Resume reading' }).click();
const resumed = await until(async () => (await page.evaluate(() => window.__speech.spoken.length)) > stillPaused, 6000);
check('Resume in the top bar starts the voice again', Boolean(resumed),
  `${stillPaused} -> ${await page.evaluate(() => window.__speech.spoken.length)}`);

// 5. Stop ends the session and takes the player away.
await page.getByRole('button', { name: 'Stop reading' }).click();
const gone = await until(async () => (await page.locator('[data-testid="listen-player"]').count()) === 0, 5000);
check('Stop clears the player from the top bar', Boolean(gone));
const quiet = await page.evaluate(() => window.__speech.spoken.length);
await sleep(1500);
check('nothing is read after Stop', (await page.evaluate(() => window.__speech.spoken.length)) === quiet);
await page.screenshot({ path: `${SHOT_DIR}/listen-4-stopped.png` });

// 6. On a phone the player has to fit beside the bar's own tools.
await page.evaluate(async (topicId) => {
  const store = await import('/src/stores/useSplitCommandStore.ts');
  store.requestSplitCommand({ action: 'open', pane: 'left', viewType: 'notes', topicId });
}, seeded.topicId);
const phoneListen = page.locator('[data-testid="notes-listen"] button', { hasText: 'Listen' }).first();
await until(async () => (await phoneListen.count()) > 0, 15000);
await phoneListen.click();
await page.getByRole('button', { name: 'Close split view' }).first().click();
await sleep(500);
await page.setViewportSize({ width: 390, height: 844 });
await sleep(500);
const phoneBox = await player.boundingBox();
check('the player is on screen at phone width', Boolean(phoneBox) && phoneBox.width > 60 && phoneBox.x + phoneBox.width <= 390,
  phoneBox ? `x ${Math.round(phoneBox.x)} w ${Math.round(phoneBox.width)}` : 'not visible');
const phonePlaying = await until(async () => (await page.evaluate(() => window.__speech.spoken.length)) > quiet + 1, 8000);
check('reading continues at phone width', Boolean(phonePlaying));
await page.screenshot({ path: `${SHOT_DIR}/listen-5-phone.png` });

// 7. The Library's own Listen control feeds the same player, and reading
//    survives leaving the Library too.
await page.setViewportSize({ width: 1280, height: 800 });
await page.getByRole('button', { name: 'Library' }).first().click();
await until(async () => (await page.getByRole('button', { name: /Vibration/ }).count()) > 0, 10000);
await page.getByRole('button', { name: /Vibration/ }).first().click();
await sleep(800);
// The subject opens on its default topic; the note with words in it is a tab.
const topicTab = page.getByRole('tab', { name: /1-Fundamentals/ }).first();
if (await topicTab.count()) await topicTab.click();
await sleep(800);
const libraryListen = page.locator('[data-testid="notes-listen"] button', { hasText: 'Listen' }).first();
if (!(await libraryListen.count())) {
  const show = page.getByRole('button', { name: 'Show notes' }).first();
  if (await show.count()) await show.click();
}
const libraryReady = await until(async () => (await libraryListen.count()) > 0, 8000);
check('the Library note has its own Listen control', Boolean(libraryReady));
if (libraryReady) {
  await libraryListen.click();
  const before = await page.evaluate(() => window.__speech.spoken.length);
  await page.getByRole('button', { name: 'Dashboard' }).first().click();
  const kept = await until(async () => (await page.evaluate(() => window.__speech.spoken.length)) > before + 1, 8000);
  check('reading continues after leaving the Library', Boolean(kept),
    `${before} -> ${await page.evaluate(() => window.__speech.spoken.length)}`);
  check('the player follows the Library note into the top bar', (await player.count()) > 0);
  await page.screenshot({ path: `${SHOT_DIR}/listen-6-from-library.png` });
}

check('no page errors', errors.length === 0, errors.join(' | '));

await context.close();
await browser.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
