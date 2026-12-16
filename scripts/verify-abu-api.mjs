/**
 * Verify the /api/abu route's guard rails against a deployed instance.
 *
 * Read-only by design: this script NEVER writes or deletes data.
 *
 *   ABU_API_URL=https://<deployment> ABU_API_KEY=<key> node scripts/verify-abu-api.mjs
 *
 * ABU_API_URL defaults to production. ABU_API_KEY is optional: without it
 * only the unauthenticated checks run. The key is read from the environment
 * and never printed.
 *
 * Checks:
 *  1. No key            -> 401 (503 means ABU_API_KEY is not set on the
 *                          deployment yet; that is reported, not hidden)
 *  2. Wrong key         -> 401
 *  3. With the real key -> 403 for a non-allowlisted table (aiProviders)
 *  4. With the real key -> 200 read-only list of an allowlisted table
 */
const base = (process.env.ABU_API_URL ?? 'https://productivity-dashboard-intonare.vercel.app')
  .replace(/\/+$/, '');
const key = (process.env.ABU_API_KEY ?? '').trim();

let failures = 0;
function check(label, ok, detail) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures += 1;
}

async function call(path, headers = {}) {
  const res = await fetch(`${base}${path}`, { headers });
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, body };
}

const noKey = await call('/api/abu?table=subjects');
check(
  'no key is rejected with 401',
  noKey.status === 401,
  noKey.status === 503
    ? 'got 503: ABU_API_KEY is not set on this deployment yet'
    : `got ${noKey.status}`,
);

const wrongKey = await call('/api/abu?table=subjects', {
  Authorization: 'Bearer definitely-not-the-key',
});
check('wrong key is rejected with 401', wrongKey.status === 401, `got ${wrongKey.status}`);

if (!key) {
  console.log('skip authenticated checks: ABU_API_KEY not in this shell environment');
} else {
  const auth = { Authorization: `Bearer ${key}` };

  const forbidden = await call('/api/abu?table=aiProviders', auth);
  check(
    'non-allowlisted table is rejected with 403',
    forbidden.status === 403,
    `got ${forbidden.status}`,
  );

  const list = await call('/api/abu?table=subjects', auth);
  check(
    'allowlisted read-only list succeeds',
    list.status === 200 && Array.isArray(list.body?.rows),
    list.status === 200
      ? `${list.body?.count ?? '?'} subject rows`
      : `got ${list.status} (${list.body?.error ?? 'no error code'})`,
  );
}

if (failures > 0) {
  console.error(`verify-abu-api: ${failures} check(s) failed against ${base}`);
  process.exit(1);
}
console.log(`verify-abu-api: all checks passed against ${base}`);
