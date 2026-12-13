/**
 * Real-browser checks for the collapsible "From Instinct" card.
 *
 * What Omar asked for (Dec 13, 2026): the card on the dashboard home should
 * collapse to its header with a clear toggle, and remember that across reloads
 * the way the rest of the dashboard remembers view state. Nothing may be lost:
 * the feed and the update composer must work exactly as they did.
 *
 * Runs against the REAL app in Chrome. Requires the dev server:
 * `npx vite --port 5199`, then `npm run verify:instinctcard`.
 */
import { chromium } from 'playwright';

const BASE = process.env.APP_URL ?? 'http://localhost:5199/';
const SHOT_DIR = process.env.SHOT_DIR ?? '/downloads';
const KEY = 'dash.fromInstinctCollapsed';

let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { console.log(`PASS  ${name}${detail ? ' :: ' + detail : ''}`); pass += 1; }
  else { console.log(`FAIL  ${name}${detail ? ' :: ' + detail : ''}`); fail += 1; }
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, timeout = 8000, step = 100) => {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const value = await fn().catch(() => null);
    if (value) return value;
    await sleep(step);
  }
  return null;
};

const launch = async () => {
  try {
    return await chromium.launch();
  } catch {
    return await chromium.launch({ executablePath: process.env.CHROME_PATH ?? '/usr/bin/google-chrome' });
  }
};

const browser = await launch();
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));

await page.goto(BASE, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('header', { timeout: 20000 });

/** One known update, so the body has something to lose. */
const seeded = await page.evaluate(async () => {
  const { db } = await import('/src/db/db.ts');
  await db.instinctUpdates.clear();
  await db.instinctUpdates.add({
    id: 'verify-instinct-1',
    createdAt: new Date().toISOString(),
    kind: 'update',
    title: 'Collapse check',
    body: 'This line must still be here after folding the card and reloading.',
  });
  await db.instinctUpdates.add({
    id: 'verify-instinct-2',
    createdAt: new Date(Date.now() - 86400000).toISOString(),
    kind: 'daily',
    title: 'Older summary',
    body: 'An older entry, so the card has real height to fold away.',
  });
  return true;
});
check('an update exists to show', seeded === true);

await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForSelector('header');

const card = page.locator('div.card-enter:has(h3:text-is("From Instinct"))').first();
await card.waitFor({ state: 'visible', timeout: 15000 });
const bodyLine = card.getByText('This line must still be here after folding the card and reloading.');
const collapseBtn = page.getByRole('button', { name: 'Collapse From Instinct' });
const expandBtn = page.getByRole('button', { name: 'Expand From Instinct' });

// 1. Starts expanded, with its content. (The feed comes from a live query, so
// give it a moment rather than measuring an empty card.)
const bodyShown = await until(async () => await bodyLine.isVisible(), 8000);
check('the card starts expanded', Boolean(bodyShown));
check('the toggle offers to collapse it', await collapseBtn.isVisible());
check('nothing is remembered yet', (await page.evaluate((k) => localStorage.getItem(k), KEY)) === null);
const expandedBox = await card.boundingBox();
await page.screenshot({ path: `${SHOT_DIR}/instinct-1-expanded.png` });

// 2. Collapse to the header.
await collapseBtn.click();
await sleep(300);
const collapsedBox = await card.boundingBox();
check('the body is hidden once collapsed', !(await bodyLine.isVisible().catch(() => false)));
check('the card shrinks to its header', collapsedBox.height < expandedBox.height - 40,
  `${Math.round(expandedBox.height)}px -> ${Math.round(collapsedBox.height)}px`);
check('the header stays, with its title and actions',
  (await card.getByRole('heading', { name: 'From Instinct' }).isVisible())
  && (await card.getByText('Daily summary and updates').isVisible()));
check('the toggle now offers to expand', await expandBtn.isVisible());
check('the state is remembered', (await page.evaluate((k) => localStorage.getItem(k), KEY)) === '1');
await page.screenshot({ path: `${SHOT_DIR}/instinct-2-collapsed.png` });

// 3. Survives a reload.
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForSelector('header');
const cardAfter = page.locator('div.card-enter:has(h3:text-is("From Instinct"))').first();
await cardAfter.waitFor({ state: 'visible', timeout: 15000 });
check('it is still collapsed after a reload',
  (await page.getByRole('button', { name: 'Expand From Instinct' }).isVisible())
  && !(await cardAfter.getByText('This line must still be here').isVisible().catch(() => false)));

// 4. Expanding brings the content back, unchanged.
await page.getByRole('button', { name: 'Expand From Instinct' }).click();
await sleep(300);
check('expanding brings the feed back',
  await cardAfter.getByText('This line must still be here after folding the card and reloading.').isVisible());
check('the expansion is remembered too',
  (await page.evaluate((k) => localStorage.getItem(k), KEY)) === '0');

// 5. The composer still works, and it unfolds the card when it is folded.
await page.getByRole('button', { name: 'Add update' }).click();
const bodyField = page.getByPlaceholder('What should Omar know?');
check('the composer opens', await bodyField.isVisible());
await bodyField.fill('Composer still works after the card grew a toggle.');
await page.getByRole('button', { name: 'Post', exact: true }).click();
const posted = await until(async () => await page.getByText('Composer still works after the card grew a toggle.').isVisible(), 6000);
check('a posted update appears in the feed', Boolean(posted));

await page.getByRole('button', { name: 'Collapse From Instinct' }).click();
await sleep(200);
await page.getByRole('button', { name: 'Add update' }).click();
await sleep(200);
check('Add update on a folded card unfolds it and opens the composer',
  (await page.getByPlaceholder('What should Omar know?').isVisible())
  && (await page.getByRole('button', { name: 'Collapse From Instinct' }).isVisible()));

// 6. The card is still a plain card on a phone.
await page.setViewportSize({ width: 390, height: 844 });
await sleep(400);
const phoneBox = await cardAfter.boundingBox();
check('the collapsed/expanded card fits a phone width', Boolean(phoneBox) && phoneBox.width <= 390,
  phoneBox ? `w ${Math.round(phoneBox.width)}` : 'not visible');

check('no page errors', errors.length === 0, errors.join(' | '));

await context.close();
await browser.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
