/**
 * Cloudflare Worker serving shared artifacts from KV, deployed once per share target with wrangler
 * (see wrangler.example.toml).
 *
 * KV layout: `<shareId>` holds the hash of the latest version, `<shareId>/<hash>` holds a version's
 * HTML. Pinned versions stay readable until their own expiry, after newer uploads. The optional
 * `not-found` key holds the HTML served with every 404.
 */

/** The subset of the Workers KV binding this worker uses. */
export interface KVNamespace {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list(options: { prefix: string; cursor?: string }): Promise<{
    keys: { name: string }[];
    list_complete: boolean;
    cursor?: string;
  }>;
}

export interface Env {
  ARTIFACTS: KVNamespace;
  SHARE_TOKEN?: string;
  /** Where `/` redirects; without it, `/` is a 404. */
  ROOT_REDIRECT?: string;
}

/** KV key of an optional custom not-found page; a share id is 32 hex characters, so never this. */
export const NOT_FOUND_KEY = 'not-found';

export const HASH_LENGTH = 16;
export const MIN_TTL_SECONDS = 60;
/** KV's value size limit. */
export const MAX_PAGE_BYTES = 25 * 1024 * 1024;

const SHARE_ID_PATTERN = '[0-9a-f]{32}';
const ROUTE = new RegExp(`^/(${SHARE_ID_PATTERN})(?:/([0-9a-f]{${HASH_LENGTH}}))?(/?)$`);

const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'x-robots-tag': 'noindex, nofollow',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
};

const NOT_FOUND_PAGE =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Not found</title></head>' +
  '<body><p>This shared page does not exist or has expired.</p></body></html>\n';

/** Truncated lowercase-hex SHA-256, used as the version id of an uploaded page. */
export async function contentHash(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');

  return hex.slice(0, HASH_LENGTH);
}

/** Compares SHA-256 digests of both values so the comparison time does not depend on the token. */
async function isAuthorized(request: Request, token: string | undefined): Promise<boolean> {
  if (!token) return false;

  const encoder = new TextEncoder();
  const [given, expected] = await Promise.all(
    [request.headers.get('authorization') ?? '', `Bearer ${token}`].map(async (value) =>
      new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value))),
    ),
  );

  let difference = 0;
  for (let index = 0; index < expected.length; index++) difference |= given[index] ^ expected[index];

  return difference === 0;
}

function page(request: Request, status: number, html: string, cacheControl: string): Response {
  const body = request.method === 'HEAD' ? null : html;

  return new Response(body, { status, headers: { ...PAGE_HEADERS, 'cache-control': cacheControl } });
}

async function notFound(request: Request, env: Env): Promise<Response> {
  const html = (await env.ARTIFACTS.get(NOT_FOUND_KEY)) ?? NOT_FOUND_PAGE;

  return page(request, 404, html, 'no-store');
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

async function upload(request: Request, env: Env, shareId: string, hash: string): Promise<Response> {
  const ttl = new URL(request.url).searchParams.get('ttl') ?? '';
  const ttlSeconds = ttl === 'never' ? undefined : Number(ttl);
  const isValidTtl = ttl === 'never' || (/^\d+$/.test(ttl) && ttlSeconds! >= MIN_TTL_SECONDS);
  if (!isValidTtl) return json(400, { error: `ttl must be "never" or an integer >= ${MIN_TTL_SECONDS} seconds` });

  if (Number(request.headers.get('content-length') ?? 0) > MAX_PAGE_BYTES) return json(413, { error: 'Too large' });

  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > MAX_PAGE_BYTES) return json(413, { error: 'Too large' });
  if ((await contentHash(bytes)) !== hash) return json(400, { error: 'Hash mismatch' });

  let html: string;
  try {
    html = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return json(400, { error: 'Body must be UTF-8' });
  }

  // Rewriting both keys refreshes the expiry of the whole share, including on an unchanged page.
  const options = ttlSeconds === undefined ? {} : { expirationTtl: ttlSeconds };
  await env.ARTIFACTS.put(`${shareId}/${hash}`, html, options);
  await env.ARTIFACTS.put(shareId, hash, options);

  const origin = new URL(request.url).origin;
  const expiresAt = ttlSeconds === undefined ? null : new Date(Date.now() + ttlSeconds * 1000).toISOString();

  return json(200, { url: `${origin}/${shareId}/`, versionUrl: `${origin}/${shareId}/${hash}/`, expiresAt });
}

async function unshare(env: Env, shareId: string): Promise<Response> {
  let cursor: string | undefined;
  do {
    const listing = await env.ARTIFACTS.list({ prefix: `${shareId}/`, cursor });
    await Promise.all(listing.keys.map((key) => env.ARTIFACTS.delete(key.name)));
    cursor = listing.list_complete ? undefined : listing.cursor;
  } while (cursor);

  await env.ARTIFACTS.delete(shareId);

  return new Response(null, { status: 204 });
}

export async function handleRequest(request: Request, env: Env): Promise<Response> {
  const { pathname } = new URL(request.url);
  const isRead = request.method === 'GET' || request.method === 'HEAD';

  if (pathname === '/robots.txt' && isRead) {
    const body = request.method === 'HEAD' ? null : 'User-agent: *\nDisallow: /\n';
    return new Response(body, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
  }

  if (pathname === '/' && isRead && env.ROOT_REDIRECT) return Response.redirect(env.ROOT_REDIRECT, 302);

  const [, shareId, hash, slash] = ROUTE.exec(pathname) ?? [];
  if (!shareId) return notFound(request, env);

  if (request.method === 'PUT' || request.method === 'DELETE') {
    const isWriteRoute = request.method === 'PUT' ? hash !== undefined && !slash : hash === undefined && !slash;
    if (!isWriteRoute) return notFound(request, env);
    if (!(await isAuthorized(request, env.SHARE_TOKEN))) return json(401, { error: 'Unauthorized' });

    return request.method === 'PUT' ? upload(request, env, shareId, hash) : unshare(env, shareId);
  }

  if (!isRead) return notFound(request, env);
  if (!slash) return Response.redirect(new URL(`${pathname}/`, request.url).toString(), 308);

  const version = hash ?? (await env.ARTIFACTS.get(shareId));
  const html = version ? await env.ARTIFACTS.get(`${shareId}/${version}`) : null;
  if (html === null) return notFound(request, env);

  const cacheControl = hash ? 'public, max-age=31536000, immutable' : 'no-store';

  return page(request, 200, html, cacheControl);
}

export default { fetch: handleRequest };
