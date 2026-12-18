/**
 * /api/abu — guarded server-side access to Omar's synced dashboard data.
 *
 * Why this exists: Dexie Cloud sign-in is email OTP and the access token
 * lives in the browser's IndexedDB, so an external assistant (Abu) cannot
 * keep a signed-in session between runs. This route is the one narrow door:
 * it holds no data itself, it proxies to Dexie Cloud's REST API acting on
 * Omar's behalf via a scoped service account.
 *
 * Security model, in order:
 *  1. Every request must carry `Authorization: Bearer <ABU_API_KEY>`.
 *     The key lives only in Vercel env vars (here) and Abu's secure vault.
 *     Comparison is constant-time; a missing env var fails CLOSED.
 *  2. `ABU_API_ENABLED=false` is a kill switch that disables the route
 *     without a deploy. Unsetting ABU_API_KEY does the same.
 *  3. The Dexie client secret never leaves this function. It belongs to a
 *     service account scoped ACCESS_DB + IMPERSONATE only (no GLOBAL_*,
 *     MANAGE_DB or DELETE_DB), and is used solely to mint a 1-hour token
 *     whose claims name Omar, then call Dexie's /my/<table> endpoints.
 *  4. Only an allowlist of tables is reachable. AI provider rows, chat
 *     history, app settings and UI state are NOT, by design.
 *  5. Deletes need an explicit `x-abu-confirm-delete: true` header.
 *  6. Audit logs record table/op/id only — never bodies, never secrets.
 *
 * Operations (all require the bearer key):
 *   GET    /api/abu?table=assessments[&subjectId=...]  list, equality filters
 *   GET    /api/abu?table=assessments&id=<id>          one row
 *   POST   /api/abu?table=todos        { ...row } or [ { ...row }, ... ]
 *          Upsert with server-side merge: Dexie REST POST replaces the whole
 *          object, so each row is GET-merged first and a partial edit can
 *          never wipe fields it did not mention. Rows must carry their `id`.
 *   DELETE /api/abu?table=todos&id=<id>   + x-abu-confirm-delete: true
 *   GET    /api/abu?file=<resourceId>     short-lived presigned R2 URL for
 *          one Library file row (5 min). The row is looked up through Dexie
 *          first; only keys inside Omar's own prefix are signed, so Abu can
 *          download a PDF directly instead of hunting a Drive copy. The
 *          signed URL is returned only to the key holder, never logged.
 *   POST   /api/abu?upload=1  { fileName, contentType, fileSize }
 *          Short-lived presigned R2 PUT URL (5 min) for a server-generated
 *          key under Omar's own prefix, so Abu can store the actual PDF in
 *          the Library instead of a Drive link. PDF and image types only,
 *          max 50 MB, and the signed Content-Length binds the byte count.
 *          The caller then PUTs the bytes to R2 directly and upserts the
 *          resource row with the returned key.
 *
 * Env vars (names only; values live in Vercel, never in git):
 *   ABU_API_KEY, DEXIE_CLIENT_ID, DEXIE_CLIENT_SECRET,
 *   DEXIE_USER_ID, DEXIE_USER_EMAIL,
 *   optional ABU_API_ENABLED, DEXIE_DB_URL (defaults to the app database).
 *
 * Rollback: delete this file, or unset ABU_API_KEY (fails closed instantly),
 * and revoke the Dexie service account. No schema or data migration involved.
 */
import { randomUUID, timingSafeEqual } from 'crypto';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  DEXIE_CLOUD_URL,
  json,
  readBearer,
  type ApiRequest,
  type ApiResponse,
} from './_dexie.js';

/** Tables Abu may reach. Everything else is 403, including aiProviders,
 *  chatSessions, chatMessages, appSettings and uiState. */
const ALLOWED_TABLES = new Set([
  'subjects',
  'topics',
  'resources',
  'resourceGroups',
  'assessments',
  'calendarEvents',
  'weeklySchedules',
  'shiftOverrides',
  'todos',
  'instinctUpdates',
  'quickCaptures',
  'notes',
]);

type Row = Record<string, unknown>;

function fail(res: ApiResponse, status: number, error: string, message: string): void {
  json(res, status, { error, message });
}

/** Constant-time bearer check. Fails closed when no key is configured. */
function keyMatches(provided: string | null): boolean {
  const expected = (process.env.ABU_API_KEY ?? '').trim();
  if (!expected || !provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  // timingSafeEqual throws on length mismatch; compare against itself so the
  // timing does not reveal the expected length either.
  if (a.length !== b.length) {
    timingSafeEqual(b, b);
    return false;
  }
  return timingSafeEqual(a, b);
}

function isEnabled(): boolean {
  const flag = (process.env.ABU_API_ENABLED ?? '').trim().toLowerCase();
  return flag !== 'false' && flag !== '0' && flag !== 'off';
}

interface DexieConfig {
  dbUrl: string;
  clientId: string;
  clientSecret: string;
  userId: string;
  userEmail: string;
}

function dexieConfig(): DexieConfig | null {
  const clientId = (process.env.DEXIE_CLIENT_ID ?? '').trim();
  const clientSecret = (process.env.DEXIE_CLIENT_SECRET ?? '').trim();
  const userId = (process.env.DEXIE_USER_ID ?? '').trim();
  const userEmail = (process.env.DEXIE_USER_EMAIL ?? '').trim();
  if (!clientId || !clientSecret || !userId || !userEmail) return null;
  const dbUrl = (process.env.DEXIE_DB_URL ?? '').trim().replace(/\/+$/, '') || DEXIE_CLOUD_URL;
  return { dbUrl, clientId, clientSecret, userId, userEmail };
}

/** In-memory token cache; survives warm invocations, never persisted. */
let cachedToken: { token: string; expiresAtMs: number } | null = null;

/**
 * Mint (or reuse) a Dexie Cloud token on Omar's behalf via the documented
 * client_credentials flow. The service account needs IMPERSONATE to supply
 * claims and ACCESS_DB to use /my/<table>; the token itself only asks for
 * ACCESS_DB. Returns null on any failure — callers answer 502, and no
 * upstream error detail (which could echo credentials) reaches the client.
 */
async function dexieToken(cfg: DexieConfig): Promise<string | null> {
  if (cachedToken && cachedToken.expiresAtMs - Date.now() > 60_000) {
    return cachedToken.token;
  }
  try {
    const res = await fetch(`${cfg.dbUrl}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'client_credentials',
        scopes: ['ACCESS_DB'],
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        claims: { sub: cfg.userId, email: cfg.userEmail },
      }),
    });
    if (res.status !== 200) return null;
    const body = (await res.json()) as {
      accessToken?: unknown;
      accessTokenExpiration?: unknown;
    };
    if (typeof body.accessToken !== 'string' || !body.accessToken) return null;
    // Expiration is documented as a number; tolerate seconds or milliseconds.
    let expiresAtMs = Date.now() + 55 * 60_000;
    if (typeof body.accessTokenExpiration === 'number' && body.accessTokenExpiration > 0) {
      expiresAtMs =
        body.accessTokenExpiration < 1e12
          ? body.accessTokenExpiration * 1000
          : body.accessTokenExpiration;
    }
    cachedToken = { token: body.accessToken, expiresAtMs };
    return cachedToken.token;
  } catch {
    return null;
  }
}

async function dexieFetch(
  cfg: DexieConfig,
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; data: unknown }> {
  const res = await fetch(`${cfg.dbUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let data: unknown = null;
  const text = await res.text().catch(() => '');
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  return { status: res.status, data };
}

/** Resource rows can carry file bytes; Abu only ever sees metadata. */
function stripBlobs(table: string, data: unknown): unknown {
  if (table !== 'resources') return data;
  const strip = (row: unknown): unknown => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
    const copy: Row = { ...(row as Row) };
    delete copy.blob;
    return copy;
  };
  return Array.isArray(data) ? data.map(strip) : strip(data);
}

function audit(op: string, table: string, id: string | null, status: number): void {
  // Table/op/id only. Never bodies, never the key, never the Dexie token.
  console.info(JSON.stringify({ abu_api: true, op, table, id, status }));
}

function parseBody(req: ApiRequest): unknown {
  let body: unknown = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      return null;
    }
  }
  return body ?? null;
}


const MAX_FILE_BYTES = 50 * 1024 * 1024;

/** Presigned R2 GET for one Library resource row, or null if unconfigured.
 *  Reuses the same R2 env vars as /api/download-url (PDF preview). */
async function signResourceFile(
  cfg: DexieConfig,
  row: Row,
): Promise<{ url: string; expiresIn: number } | null> {
  const { R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET } = process.env;
  if (!R2_ACCOUNT_ID || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY || !R2_BUCKET) return null;
  const rawKey = typeof row.r2Key === 'string' ? row.r2Key.trim().replace(/^\/+/, '') : '';
  // Only Omar's own prefix, same rule as /api/download-url. The Dexie user id
  // and email are the same value here; accept either as the prefix.
  const prefixes = [cfg.userId, cfg.userEmail].filter(Boolean);
  if (!rawKey || rawKey.includes('..') || !prefixes.some((p) => rawKey.startsWith(`${p}/`))) {
    return null;
  }
  const client = new S3Client({
    region: 'auto',
    endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY },
  });
  const fileName = typeof row.fileName === 'string' && row.fileName ? row.fileName : 'download';
  const url = await getSignedUrl(
    client,
    new GetObjectCommand({
      Bucket: R2_BUCKET,
      Key: rawKey,
      ResponseContentDisposition: `attachment; filename="${fileName.replace(/"/g, '')}"`,
      ...(typeof row.mimeType === 'string' && row.mimeType
        ? { ResponseContentType: row.mimeType }
        : {}),
    }),
    { expiresIn: 300 },
  );
  return { url, expiresIn: 300 };
}

const UPLOAD_TYPES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

/** Presigned R2 PUT for a new Library file, or null if unconfigured.
 *  The key is generated here, never taken from the caller, and always sits
 *  under Omar's own prefix so /api/download-url and the file download above
 *  accept it. Content-Length and Content-Type are part of the signature. */
async function signUpload(
  cfg: DexieConfig,
  fileName: string,
  contentType: string,
  fileSize: number,
): Promise<{ url: string; key: string; expiresIn: number } | null> {
  const { R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET } = process.env;
  if (!R2_ACCOUNT_ID || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY || !R2_BUCKET) return null;
  const safeName = fileName
    .replace(/[\\/]+/g, '-')
    .replace(/[^\w.\- ]+/g, '')
    .trim()
    .slice(0, 120) || 'file';
  const key = `${cfg.userId}/abu-uploads/${randomUUID()}-${safeName}`;
  const client = new S3Client({
    region: 'auto',
    endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY },
  });
  const url = await getSignedUrl(
    client,
    new PutObjectCommand({
      Bucket: R2_BUCKET,
      Key: key,
      ContentType: contentType,
      ContentLength: fileSize,
    }),
    { expiresIn: 300 },
  );
  return { url, key, expiresIn: 300 };
}

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (!isEnabled()) {
    fail(res, 503, 'disabled', 'The Abu API route is disabled.');
    return;
  }
  if (!(process.env.ABU_API_KEY ?? '').trim()) {
    fail(res, 503, 'not_configured', 'The Abu API route is not configured.');
    return;
  }
  if (!keyMatches(readBearer(req))) {
    fail(res, 401, 'unauthorized', 'A valid Abu API key is required.');
    return;
  }

  const url = new URL(req.url ?? '/', 'http://localhost');
  const fileId = url.searchParams.get('file');
  const isUpload = url.searchParams.get('upload') === '1';
  const table = fileId || isUpload ? 'resources' : (url.searchParams.get('table') ?? '');
  const id = url.searchParams.get('id');
  if (!table) {
    fail(res, 400, 'bad_request', 'A "table", "file" or "upload" query parameter is required.');
    return;
  }
  if (!ALLOWED_TABLES.has(table)) {
    audit(req.method ?? '?', table, id, 403);
    fail(res, 403, 'forbidden_table', `Table "${table}" is not available through this route.`);
    return;
  }

  const cfg = dexieConfig();
  if (!cfg) {
    fail(res, 503, 'not_configured', 'Dexie service access is not configured.');
    return;
  }

  if (isUpload) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return fail(res, 405, 'method_not_allowed', 'Upload presign needs POST.');
    }
    const parsed = parseBody(req);
    const body = (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : {}) as Row;
    const fileName = typeof body.fileName === 'string' ? body.fileName.trim() : '';
    const contentType = typeof body.contentType === 'string' ? body.contentType.trim().toLowerCase() : '';
    const fileSize = typeof body.fileSize === 'number' ? body.fileSize : Number(body.fileSize);
    if (!fileName || fileName.length > 255) {
      return fail(res, 400, 'bad_request', 'A "fileName" is required.');
    }
    if (!UPLOAD_TYPES.has(contentType)) {
      return fail(res, 400, 'bad_request', 'Only PDF and image uploads are allowed.');
    }
    if (!Number.isInteger(fileSize) || fileSize <= 0) {
      return fail(res, 400, 'bad_request', 'A positive integer "fileSize" is required.');
    }
    if (fileSize > MAX_FILE_BYTES) {
      audit('upload', 'resources', null, 413);
      return fail(res, 413, 'too_large', 'File exceeds the 50 MB Abu upload limit.');
    }
    const signed = await signUpload(cfg, fileName, contentType, fileSize).catch(() => null);
    if (!signed) {
      audit('upload', 'resources', null, 503);
      return fail(res, 503, 'not_configured', 'R2 storage is not configured.');
    }
    audit('upload', 'resources', null, 200);
    return json(res, 200, {
      ok: true,
      url: signed.url,
      key: signed.key,
      fileName,
      mimeType: contentType,
      fileSize,
      expiresIn: signed.expiresIn,
    });
  }

  const token = await dexieToken(cfg);
  if (!token) {
    audit(req.method ?? '?', table, id, 502);
    fail(res, 502, 'dexie_unavailable', 'Could not obtain a Dexie Cloud token.');
    return;
  }

  const tablePath = `/my/${encodeURIComponent(table)}`;
  try {
    if (req.method === 'GET') {
      if (fileId) {
        const { status, data } = await dexieFetch(
          cfg, token, 'GET', `/my/resources/${encodeURIComponent(fileId)}`,
        );
        if (status === 404) { audit('file', 'resources', fileId, 404); return fail(res, 404, 'not_found', 'No such resource.'); }
        if (status !== 200 || !data || typeof data !== 'object') {
          audit('file', 'resources', fileId, 502);
          return fail(res, 502, 'dexie_error', 'Dexie Cloud read failed.');
        }
        const row = data as Row;
        const size = typeof row.fileSize === 'number' ? row.fileSize : Number(row.fileSize);
        if (Number.isFinite(size) && size > MAX_FILE_BYTES) {
          audit('file', 'resources', fileId, 413);
          return fail(res, 413, 'too_large', 'File exceeds the 50 MB Abu download limit.');
        }
        if (typeof row.r2Key !== 'string' || !row.r2Key) {
          audit('file', 'resources', fileId, 404);
          return fail(res, 404, 'no_file', 'That resource has no stored file.');
        }
        const signed = await signResourceFile(cfg, row).catch(() => null);
        if (!signed) {
          audit('file', 'resources', fileId, 503);
          return fail(res, 503, 'not_configured', 'R2 storage is not configured or the file is outside your prefix.');
        }
        audit('file', 'resources', fileId, 200);
        return json(res, 200, {
          ok: true,
          id: fileId,
          title: row.title ?? null,
          fileName: row.fileName ?? null,
          mimeType: row.mimeType ?? null,
          fileSize: Number.isFinite(size) ? size : null,
          url: signed.url,
          expiresIn: signed.expiresIn,
        });
      }
      if (id) {
        const { status, data } = await dexieFetch(
          cfg, token, 'GET', `${tablePath}/${encodeURIComponent(id)}`,
        );
        audit('get', table, id, status);
        if (status === 404) return fail(res, 404, 'not_found', 'No such row.');
        if (status !== 200) return fail(res, 502, 'dexie_error', 'Dexie Cloud read failed.');
        return json(res, 200, { table, row: stripBlobs(table, data) });
      }
      // Remaining query params are equality filters, forwarded as-is after a
      // shape check so nothing exotic reaches Dexie.
      const filters = new URLSearchParams();
      for (const [key, value] of url.searchParams) {
        if (key === 'table' || key === 'id') continue;
        if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(key)) {
          return fail(res, 400, 'bad_request', `Invalid filter name "${key}".`);
        }
        filters.set(key, value);
      }
      const qs = filters.toString();
      const { status, data } = await dexieFetch(
        cfg, token, 'GET', qs ? `${tablePath}?${qs}` : tablePath,
      );
      audit('list', table, null, status);
      if (status !== 200) return fail(res, 502, 'dexie_error', 'Dexie Cloud read failed.');
      const rows = Array.isArray(data) ? data : [];
      return json(res, 200, { table, count: rows.length, rows: stripBlobs(table, rows) });
    }

    if (req.method === 'POST') {
      const parsed = parseBody(req);
      const incoming: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
      if (
        incoming.length === 0 ||
        incoming.some(
          (row) =>
            !row ||
            typeof row !== 'object' ||
            Array.isArray(row) ||
            typeof (row as Row).id !== 'string' ||
            !(row as Row).id,
        )
      ) {
        return fail(
          res, 400, 'bad_request',
          'POST needs a row object (or array of them), each with a string "id".',
        );
      }
      // GET-merge first: Dexie POST replaces the whole object, so start from
      // the stored row and overlay only what the caller sent. realmId/owner
      // always come from the stored row when there is one.
      // Rows created through this route must carry the fields the UI assumes
      // exist. Missing topic status/notes and todo createdAt blanked whole
      // pages (2026-12-18), so fill defaults here instead of trusting callers.
      const withDefaults = (row: Row): Row => {
        const now = new Date().toISOString();
        const out: Row = { ...row };
        if (typeof out.createdAt !== 'string') out.createdAt = now;
        if (table === 'topics') {
          if (typeof out.status !== 'string') out.status = 'not_started';
          if (typeof out.notes !== 'string') out.notes = '';
        }
        if (table === 'resources' && !Array.isArray(out.tags)) out.tags = [];
        if (table === 'todos' && typeof out.done !== 'boolean') out.done = false;
        return out;
      };
      const merged: Row[] = [];
      for (const raw of incoming as Row[]) {
        const rowId = raw.id as string;
        const existing = await dexieFetch(
          cfg, token, 'GET', `${tablePath}/${encodeURIComponent(rowId)}`,
        );
        if (existing.status === 200 && existing.data && typeof existing.data === 'object') {
          const stored = existing.data as Row;
          merged.push(withDefaults({
            ...stored,
            ...raw,
            id: rowId,
            ...(stored.realmId !== undefined ? { realmId: stored.realmId } : {}),
            ...(stored.owner !== undefined ? { owner: stored.owner } : {}),
          }));
        } else if (existing.status === 404) {
          merged.push(withDefaults({ ...raw, id: rowId }));
        } else {
          audit('upsert', table, rowId, 502);
          return fail(res, 502, 'dexie_error', 'Dexie Cloud read-before-write failed.');
        }
      }
      const { status } = await dexieFetch(cfg, token, 'POST', tablePath, merged);
      audit('upsert', table, merged.map((r) => r.id).join(','), status);
      if (status < 200 || status >= 300) {
        return fail(res, 502, 'dexie_error', 'Dexie Cloud write failed.');
      }
      return json(res, 200, {
        ok: true,
        table,
        ids: merged.map((r) => r.id),
        rows: stripBlobs(table, merged),
      });
    }

    if (req.method === 'DELETE') {
      if (!id) return fail(res, 400, 'bad_request', 'An "id" query parameter is required.');
      const confirm = req.headers?.['x-abu-confirm-delete'];
      const confirmValue = Array.isArray(confirm) ? confirm[0] : confirm;
      if (confirmValue !== 'true') {
        audit('delete', table, id, 400);
        return fail(
          res, 400, 'confirm_required',
          'DELETE needs the x-abu-confirm-delete: true header.',
        );
      }
      const { status } = await dexieFetch(
        cfg, token, 'DELETE', `${tablePath}/${encodeURIComponent(id)}`,
      );
      audit('delete', table, id, status);
      if (status === 404) return fail(res, 404, 'not_found', 'No such row.');
      if (status < 200 || status >= 300) {
        return fail(res, 502, 'dexie_error', 'Dexie Cloud delete failed.');
      }
      return json(res, 200, { ok: true, table, id });
    }

    res.setHeader('Allow', 'GET, POST, DELETE');
    return fail(res, 405, 'method_not_allowed', 'Use GET, POST or DELETE.');
  } catch {
    audit(req.method ?? '?', table, id, 502);
    return fail(res, 502, 'dexie_error', 'Dexie Cloud request failed.');
  }
}
