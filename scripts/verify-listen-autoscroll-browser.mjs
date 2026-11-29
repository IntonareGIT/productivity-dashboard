/**
 * Real-browser checks for Listen's scroll-following.
 *
 * Omar's report (Nov 29, 2026): "it autoscrolls everytime the narrator reaches a
 * new sentence ... if I scrolled down to view a pic or read another part, it
 * scrolls back up again." So the contract these checks hold the control to is:
 *
 *  1. While he leaves the note alone, the sentence being read is kept in view.
 *  2. The moment he scrolls the note himself, Listen stops moving it, and keeps
 *     reading without dragging the view back.
 *  3. Follow hands the view back to the voice.
 *  4. Only the note's own box moves. The page around it never does.
 *
 * Runs against the LIVE component in Chromium with a fake speech engine
 * (`?fake=1`), because headless Chromium has no voices. Requires the dev
 * server: `npx vite --port 5199`, then `npm run verify:listenscroll`.
 */
import { chromium } from 'playwright';

const BASE = process.env.LISTEN_URL ?? 'http://localhost:5199/listen-test.html?fake=1&ms=220';

let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { console.log(`PASS  ${name}${detail ? ' :: ' + detail : ''}`); pass += 1; }
  else { console.log(`FAIL  ${name}${detail ? ' :: ' + detail : ''}`); fail += 1; }
};

/** Playwright's own Chromium when it is installed, otherwise the system Chrome. */
const launch = async () => {
  try {
    return await chromium.launch();
  } catch {
    return await chromium.launch({ executablePath: process.env.CHROME_PATH ?? '/usr/bin/google-chrome' });
  }
};
const browser = await launch();
const page = await browser.newPage({ viewport: { width: 900, height: 780 } });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Poll until `fn` returns a truthy value, or give up. */
const until = async (fn, timeout = 8000, step = 60) => {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const value = await fn();
    if (value) return value;
    await sleep(step);
  }
  return null;
};

await page.goto(BASE);
await page.waitForSelector('[data-testid="note-box"]');

const box = page.locator('[data-testid="note-box"]').first();
const counter = page.locator('span.tabular-nums').first();
const scrollTop = () => box.evaluate((el) => el.scrollTop);
const spoken = async () => Number((await counter.textContent()).split('/')[0].trim());

/** Wait until the box has stopped moving (a smooth scroll has landed). */
const settled = async () => {
  let last = -1;
  await until(async () => {
    const now = await scrollTop();
    const quiet = now === last;
    last = now;
    return quiet;
  }, 4000, 200);
  return scrollTop();
};

// Count how often the box moves at all, so "it no longer scrolls at the start
// of every sentence" is measured rather than asserted.
await page.evaluate(() => {
  const el = document.querySelector('[data-testid="note-box"]');
  window.__bursts = 0;
  let last = -1e9;
  el.addEventListener('scroll', () => {
    const now = performance.now();
    if (now - last > 250) window.__bursts += 1;
    last = now;
  });
});

await page.getByRole('button', { name: 'Listen', exact: true }).first().click();

// 1. Following, by default.
const followed = await until(async () => (await scrollTop()) > 20, 8000);
const total = Number((await counter.textContent()).split('/')[1].trim());
check('the note is long enough to scroll', total >= 12, `${total} sentences`);
check('the sentence being read is kept in view', Boolean(followed), `scrollTop ${await scrollTop()}`);
check('the page itself never scrolls', (await page.evaluate(() => window.scrollY)) === 0);

// 2. The reader scrolls away. Listen must stay put from then on.
await settled();
const before = await spoken();
await box.hover();
// Hovering can scroll the page to reach the box, so the baseline is taken after
// it: what must not change is the page position from here on.
const pageBaseline = await page.evaluate(() => window.scrollY);
await page.mouse.wheel(0, -600);
const userPos = await settled();
const afterScroll = await spoken();
check('the reader can scroll the note away', userPos < 20, `scrollTop ${userPos}`);
check('reading carried on after the scroll', afterScroll >= before, `${before} -> ${afterScroll}`);

const followButton = page.getByRole('button', { name: 'Follow' });
check('the Follow button appears once the reader takes the scroll', await followButton.isVisible());

// Three more sentences must not move the view.
const target = afterScroll + 3;
const advanced = await until(async () => (await spoken()) >= target, 10000);
const stayed = await scrollTop();
check('later sentences do not drag the view back', advanced !== null && stayed < 20, `scrollTop ${stayed} at sentence ${await spoken()}`);
check('the page around the note still has not scrolled',
  (await page.evaluate(() => window.scrollY)) === pageBaseline,
  `${await page.evaluate(() => window.scrollY)} vs ${pageBaseline}`);

const bursts = await page.evaluate(() => window.__bursts);
const spokenSoFar = await spoken();
console.log(`      (the box moved ${bursts} times over ${spokenSoFar} sentences)`);
check('it does not scroll at the start of every sentence', bursts < spokenSoFar,
  `${bursts} moves / ${spokenSoFar} sentences`);

// 3. Follow hands the view back to the voice.
await followButton.click();
const back = await until(async () => (await scrollTop()) > 20, 6000);
check('Follow brings the current sentence back into view', Boolean(back), `scrollTop ${await scrollTop()}`);
check('Follow disappears once it is following again', !(await followButton.isVisible().catch(() => false)));

// 4. Nothing leaked into the page around the note. (Measured before the Follow
// press: Playwright scrolls a button into view before clicking it.)
check('no page errors', errors.length === 0, errors.join(' | '));

await browser.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
