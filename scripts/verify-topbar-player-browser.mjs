/**
 * Real-browser checks for the top-bar Listen player sharing the bar with the
 * Focus timer.
 *
 * Omar's report (Dec 13, 2026): the player "overlaps the Focus timer in the top
 * bar when the timer is running ... the player's title and subtitle spill into
 * the Focus 1 of 4 label and the countdown". So the contract these checks hold
 * the bar to is:
 *
 *  1. The player is ONE line: no second line of sentence text under the title.
 *  2. With the timer running, the player and the timer both sit fully on screen
 *     and never overlap, at desktop width and at 390px.
 *  3. The title truncates with an ellipsis instead of pushing into the timer.
 *  4. Nothing spills out of the bar itself.
 *
 * Runs against the REAL app in Chrome with a fake speech engine (headless Chrome
 * has no voices). Requires the dev server: `npx vite --port 5199`, then
 * `npm run verify:topbarplayer`.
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
const until = async (fn, timeout = 10000, step = 100) => {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const value = await fn().catch(() => null);
    if (value) return value;
    await sleep(step);
  }
  return null;
};

const NOTE = `# 1. Fundamentals of vibration

Vibration is the motion of a body about a reference position, described by displacement, velocity and acceleration.

- **Mass**: stores kinetic energy
- **Spring**: stores potential energy
- **Damper**: removes energy

The number of degrees of freedom is the number of independent coordinates needed to describe the motion.

The natural frequency depends only on stiffness and mass, never on the amplitude of the motion.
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
await context.addInitScript(() => {
  const state = { spoken: [], speaking: false };
  window.__speech = state;
  let timer = 0;
  const engine = {
    get speaking() { return state.speaking; },
    get pending() { return false; },
    get paused() { return false; },
    addEventListener: () => {},
    removeEventListener: () => {},
    getVoices: () => [{ name: 'Google US English', lang: 'en-US', voiceURI: 'x', localService: false, default: true }],
    // Never ends on its own: the session stays playing for the whole check.
    speak(utt) { state.spoken.push(utt.text); state.speaking = true; window.clearTimeout(timer); },
    cancel() { state.speaking = false; window.clearTimeout(timer); },
    pause() {},
    resume() {},
  };
  window.SpeechSynthesisUtterance = class {
    constructor(text) { this.text = text; this.rate = 1; this.pitch = 1; this.voice = null; this.lang = 'en-US'; }
  };
  Object.defineProperty(window, 'speechSynthesis', { value: engine, configurable: true });
});

const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));

await page.goto(BASE, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('header', { timeout: 20000 });

const ids = await page.evaluate(async (note) => {
  const repo = await import('/src/features/library/libraryRepo.ts');
  const subjectId = await repo.saveSubject({ name: 'Vibration', color: '#6366f1' });
  const topicId = await repo.saveTopic({ subjectId, title: '1-Fundamentals of vibration', notes: note });
  const store = await import('/src/stores/useSplitCommandStore.ts');
  store.requestSplitCommand({ action: 'open', pane: 'left', viewType: 'notes', topicId });
  return { topicId };
}, NOTE);

const listen = page.locator('[data-testid="notes-listen"] button', { hasText: 'Listen' }).first();
await until(async () => (await listen.count()) > 0, 15000);
await listen.click();
await until(async () => (await page.evaluate(() => window.__speech.spoken.length)) > 0, 8000);

// Close the split so the only transport left is the top-bar player.
await page.getByRole('button', { name: 'Close split view' }).first().click();
await sleep(400);

// Start the Focus timer, which is what made the two collide.
const timerStarted = await page.evaluate(async () => {
  const store = await import('/src/stores/usePomodoroStore.ts');
  store.usePomodoroStore.getState().startTimer();
  return store.usePomodoroStore.getState().cycleActive;
});
check('the Focus timer is running', timerStarted === true);

const player = page.locator('[data-testid="listen-player"]');
const clock = page.locator('[data-testid="topbar-clock"]');

/** The numbers the layout questions are actually about. */
const measure = () => page.evaluate(() => {
  const p = document.querySelector('[data-testid="listen-player"]');
  const t = document.querySelector('[data-testid="focus-timer-widget"]');
  const h = document.querySelector('header');
  const c = document.querySelector('[data-testid="topbar-clock"]');
  const title = document.querySelector('[data-testid="listen-player-title"]');
  const r = (el) => (el ? el.getBoundingClientRect() : null);
  const pb = r(p);
  const tb = r(t);
  const hb = r(h);
  return {
    player: pb && { left: pb.left, right: pb.right, width: pb.width, height: pb.height },
    timer: tb && { left: tb.left, right: tb.right, width: tb.width, height: tb.height },
    header: hb && { width: hb.width, scrollWidth: h.scrollWidth, clientWidth: h.clientWidth },
    title: title && {
      width: title.getBoundingClientRect().width,
      scrollWidth: title.scrollWidth,
      clientWidth: title.clientWidth,
      overflow: getComputedStyle(title).textOverflow,
    },
    sentenceLine: !!document.querySelector('[data-testid="listen-player-sentence"]'),
    clock: c && c.getBoundingClientRect().width > 0
      ? { visible: true, text: c.textContent.trim(), left: c.getBoundingClientRect().left, right: c.getBoundingClientRect().right }
      : { visible: false, text: '', left: null, right: null },
    // How much of the title is actually readable, counted rather than guessed:
    // the longest prefix that fits the box without overflowing.
    titleChars: (() => {
      if (!title) return 0;
      const full = title.textContent || '';
      const fits = (n) => {
        const probe = document.createElement('span');
        probe.style.cssText = 'position:absolute;visibility:hidden;white-space:nowrap;';
        const cs = getComputedStyle(title);
        probe.style.font = cs.font;
        probe.style.letterSpacing = cs.letterSpacing;
        probe.textContent = full.slice(0, n);
        document.body.appendChild(probe);
        const w = probe.getBoundingClientRect().width;
        probe.remove();
        return w <= title.clientWidth;
      };
      let best = 0;
      for (let n = 1; n <= full.length; n += 1) {
        if (fits(n)) best = n; else break;
      }
      return best;
    })(),
    viewport: window.innerWidth,
  };
});

for (const [label, width, height] of [['desktop', 1280, 800], ['phone', 390, 844]]) {
  await page.setViewportSize({ width, height });
  await sleep(500);
  const m = await measure();
  const gap = m.player && m.timer ? m.timer.left - m.player.right : null;

  check(`${label}: the player is visible`, Boolean(m.player));
  check(`${label}: the Focus timer is visible beside it`, Boolean(m.timer));
  // The clock keeps its own rule from before this change: shown from 1280 up,
  // hidden under that (it was always `hidden xl:inline`).
  check(`${label}: the clock follows its own rule (${width >= 1280 ? 'shown' : 'hidden below 1280'})`,
    m.clock.visible === (width >= 1280), m.clock.visible ? m.clock.text : 'hidden');
  check(`${label}: the two do not overlap`, gap !== null && gap >= 0,
    gap === null ? 'missing box' : `gap ${Math.round(gap)}px`);
  check(`${label}: the player sits inside the bar`, Boolean(m.player) && m.player.left >= 0 && m.player.right <= m.viewport,
    m.player ? `${Math.round(m.player.left)}..${Math.round(m.player.right)} of ${m.viewport}` : '');
  if (m.clock.visible) {
    const clockGap = m.player ? m.clock.left - m.player.right : null;
    check(`${label}: the player does not overlap the clock`, clockGap !== null && clockGap >= 0,
      clockGap === null ? 'missing box' : `gap ${Math.round(clockGap)}px`);
  }
  console.log(`      (${label}: ${m.titleChars} characters of the title fit at ${width}px)`);
  check(`${label}: the timer sits inside the bar`, Boolean(m.timer) && m.timer.right <= m.viewport,
    m.timer ? `right ${Math.round(m.timer.right)} of ${m.viewport}` : '');
  check(`${label}: nothing spills out of the bar`, m.header.scrollWidth <= m.header.clientWidth + 1,
    `scrollWidth ${m.header.scrollWidth} vs clientWidth ${m.header.clientWidth}`);
  check(`${label}: the player is a single line`, Boolean(m.player) && m.player.height <= 34,
    m.player ? `${Math.round(m.player.height)}px tall` : '');
  check(`${label}: no sentence line under the title`, m.sentenceLine === false);
  check(`${label}: the title truncates with an ellipsis`,
    Boolean(m.title) && m.title.overflow === 'ellipsis' && m.title.width <= (m.player.width - 20),
    m.title ? `title ${Math.round(m.title.width)}px in a ${Math.round(m.player.width)}px player` : '');

  await page.screenshot({ path: `${SHOT_DIR}/topbar-${label}.png` });
}

// The truncation has to be real at phone width: the text is wider than the box.
await page.setViewportSize({ width: 390, height: 844 });
await sleep(400);
const narrow = await measure();
check('phone: the title is actually cut, not just styled to cut',
  Boolean(narrow.title) && narrow.title.scrollWidth > narrow.title.clientWidth,
  narrow.title ? `${narrow.title.scrollWidth}px of text in ${narrow.title.clientWidth}px` : '');

check('no page errors', errors.length === 0, errors.join(' | '));

await context.close();
await browser.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
