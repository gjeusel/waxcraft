/**
 * Cloudflare Worker serving shared artifacts from KV, deployed once per share target with wrangler
 * (see wrangler.example.toml).
 *
 * KV layout: `<shareId>` holds the hash of the latest version, with the share's owner in its
 * metadata when an enrolled token created it; `<shareId>/<hash>` holds a version's HTML. Pinned
 * versions stay readable until their own expiry, after newer uploads. The optional `not-found` key
 * holds the HTML served with every 404. `enrolled:<sha256 of token>` holds an enrolled token's
 * username and expiry.
 *
 * With `GITLAB_GROUP` set, `POST /_enroll` trades a GitLab token of a member of that group for an
 * enrolled token, valid 30 days, that may upload new shares and update or delete its own.
 */

/** The subset of the Workers KV binding this worker uses. */
export interface KVNamespace {
  get(key: string): Promise<string | null>;
  getWithMetadata<Metadata>(key: string): Promise<{ value: string | null; metadata: Metadata | null }>;
  put(key: string, value: string, options?: { expirationTtl?: number; metadata?: unknown }): Promise<void>;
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
  /** Group path or numeric id whose members may enroll; without it, `/_enroll` is a 404. */
  GITLAB_GROUP?: string;
  /** Defaults to `https://gitlab.com`. */
  GITLAB_URL?: string;
  /** Minimum group access level to enroll; defaults to 30 (Developer). */
  GITLAB_MIN_ACCESS_LEVEL?: string;
}

/** Who a request's bearer token belongs to: `username` is null for `SHARE_TOKEN`. */
export interface Caller {
  username: string | null;
  expiresAt: string | null;
}

interface PointerMetadata {
  owner?: string;
}

/** KV key of an optional custom not-found page; a share id is 32 hex characters, so never this. */
export const NOT_FOUND_KEY = 'not-found';

export const HASH_LENGTH = 16;
export const MIN_TTL_SECONDS = 60;
/** KV's value size limit. */
export const MAX_PAGE_BYTES = 25 * 1024 * 1024;

/** Prefix of enrolled token keys: no share id, version key or share listing prefix starts so. */
export const ENROLLED_KEY_PREFIX = 'enrolled:';
export const ENROLLED_TOKEN_TTL_SECONDS = 30 * 86_400;

const DEFAULT_GITLAB_URL = 'https://gitlab.com';
const DEFAULT_GITLAB_MIN_ACCESS_LEVEL = 30;
const GITLAB_USER_AGENT = 'pi-artifact-share';
const ENROLLED_TOKEN = /^Bearer ([0-9a-f]{64})$/;

const SHARE_ID_PATTERN = '[0-9a-f]{32}';
const ROUTE = new RegExp(`^/(${SHARE_ID_PATTERN})(?:/([0-9a-f]{${HASH_LENGTH}}))?(/?)$`);

const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'x-robots-tag': 'noindex, nofollow',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
};

/** Default not-found page: neutral and self-contained, since it is served on any target's domain. */
const NOT_FOUND_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Page not found</title>
<style>
  :root { color-scheme: light dark; --bg: #fafafa; --fg: #18181b; --muted: #71717a; --line: #e4e4e7; --dot: #d4d4d8; }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #0c0c0e; --fg: #f4f4f5; --muted: #a1a1aa; --line: #27272a; --dot: #3f3f46; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 32px; background: var(--bg);
    color: var(--fg); font: 17px/1.5 ui-sans-serif, -apple-system, "Segoe UI", Helvetica, Arial, sans-serif;
    -webkit-font-smoothing: antialiased; }
  body::before { content: ""; position: fixed; inset: 0; background: radial-gradient(var(--dot) 1px, transparent 1px)
    0 0 / 24px 24px; -webkit-mask-image: radial-gradient(ellipse 55% 55% at 50% 45%, #000, transparent 75%);
    mask-image: radial-gradient(ellipse 55% 55% at 50% 45%, #000, transparent 75%); }
  main { position: relative; max-width: 560px; text-align: center; }
  .code { display: inline-block; margin: 0 0 28px; padding: 6px 14px; border: 1px solid var(--line);
    border-radius: 999px; background: var(--bg); color: var(--muted);
    font: 12px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.06em; text-transform: uppercase; }
  h1 { margin: 0 0 16px; font-size: clamp(28px, 5vw, 40px); line-height: 1.12; letter-spacing: -0.03em;
    font-weight: 600; text-wrap: balance; }
  p { margin: 0; color: var(--muted); text-wrap: balance; }
</style>
</head>
<body>
<main>
  <p class="code">404 · Not found</p>
  <h1>This shared page does not exist or has expired.</h1>
  <p>Ask the person who sent you this link for a new one.</p>
</main>
</body>
</html>
`;

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function sha256(bytes: Uint8Array): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}

/** Truncated lowercase-hex SHA-256, used as the version id of an uploaded page. */
export async function contentHash(bytes: Uint8Array): Promise<string> {
  return (await sha256(bytes)).slice(0, HASH_LENGTH);
}

/** KV key of an enrolled token: its hash, so a KV leak reveals no usable token. */
export async function enrolledKey(token: string): Promise<string> {
  return `${ENROLLED_KEY_PREFIX}${await sha256(new TextEncoder().encode(token))}`;
}

/** Compares SHA-256 digests of both values so the comparison time does not depend on the token. */
async function isShareToken(request: Request, token: string | undefined): Promise<boolean> {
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

async function authenticate(request: Request, env: Env): Promise<Caller | null> {
  if (await isShareToken(request, env.SHARE_TOKEN)) return { username: null, expiresAt: null };

  const [, token] = ENROLLED_TOKEN.exec(request.headers.get('authorization') ?? '') ?? [];
  if (!token) return null;

  const record = await env.ARTIFACTS.get(await enrolledKey(token));

  return record === null ? null : (JSON.parse(record) as Caller);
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

/**
 * Check the caller's GitLab token against the group, then issue an enrolled token. The GitLab token
 * is only forwarded to GitLab, never stored; an invalid one costs a single GitLab call.
 */
async function enroll(request: Request, env: Env, gitlabFetch: typeof fetch): Promise<Response> {
  const authorization = request.headers.get('authorization') ?? '';
  if (!/^Bearer \S+$/.test(authorization)) return json(401, { error: 'Missing GitLab token' });

  const api = `${(env.GITLAB_URL ?? DEFAULT_GITLAB_URL).replace(/\/+$/, '')}/api/v4`;
  const minAccessLevel = Number(env.GITLAB_MIN_ACCESS_LEVEL ?? DEFAULT_GITLAB_MIN_ACCESS_LEVEL);
  const get = async (path: string) => {
    const response = await gitlabFetch(`${api}${path}`, {
      headers: { authorization, accept: 'application/json', 'user-agent': GITLAB_USER_AGENT },
    });

    return { status: response.status, body: response.ok ? ((await response.json()) as Record<string, unknown>) : null };
  };
  const rejected = json(401, { error: 'GitLab rejected the token' });
  const ineligible = json(403, { error: `Not an eligible member of GitLab group ${env.GITLAB_GROUP}` });
  const unexpected = (status: number) => json(502, { error: `Unexpected GitLab response: HTTP ${status}` });

  try {
    const user = await get('/user');
    if (user.status === 401 || user.status === 403) return rejected;
    if (!user.body || typeof user.body.id !== 'number' || typeof user.body.username !== 'string') {
      return unexpected(user.status);
    }

    const isActiveHuman = user.body.state === 'active' && user.body.bot !== true;
    if (!isActiveHuman) return ineligible;

    const member = await get(`/groups/${encodeURIComponent(env.GITLAB_GROUP!)}/members/all/${user.body.id}`);
    if (member.status === 401 || member.status === 403) return rejected;
    if (member.status === 404) return ineligible;
    if (!member.body) return unexpected(member.status);

    const accessLevel = member.body.access_level;
    const isEligibleMember = member.body.state === 'active' && typeof accessLevel === 'number' && accessLevel >= minAccessLevel;
    if (!isEligibleMember) return ineligible;

    const token = hex(crypto.getRandomValues(new Uint8Array(32)));
    const caller: Caller = {
      username: user.body.username,
      expiresAt: new Date(Date.now() + ENROLLED_TOKEN_TTL_SECONDS * 1000).toISOString(),
    };
    await env.ARTIFACTS.put(await enrolledKey(token), JSON.stringify(caller), {
      expirationTtl: ENROLLED_TOKEN_TTL_SECONDS,
    });

    return json(200, { token, ...caller });
  } catch {
    return json(502, { error: 'GitLab is unreachable or answered unexpectedly' });
  }
}

async function upload(
  request: Request,
  env: Env,
  shareId: string,
  hash: string,
  owner: string | null,
): Promise<Response> {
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
  await env.ARTIFACTS.put(shareId, hash, owner === null ? options : { ...options, metadata: { owner } });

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

/** `gitlabFetch` serves the GitLab calls of `/_enroll`; the runtime calls `fetch` below instead. */
export async function handleRequest(request: Request, env: Env, gitlabFetch: typeof fetch = fetch): Promise<Response> {
  const { pathname } = new URL(request.url);
  const isRead = request.method === 'GET' || request.method === 'HEAD';

  if (pathname === '/robots.txt' && isRead) {
    const body = request.method === 'HEAD' ? null : 'User-agent: *\nDisallow: /\n';
    return new Response(body, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
  }

  if (pathname === '/' && isRead && env.ROOT_REDIRECT) return Response.redirect(env.ROOT_REDIRECT, 302);

  if (pathname === '/_enroll' && request.method === 'POST' && env.GITLAB_GROUP) {
    return enroll(request, env, gitlabFetch);
  }

  if (pathname === '/_whoami' && request.method === 'GET') {
    const caller = await authenticate(request, env);

    return caller ? json(200, caller) : json(401, { error: 'Unauthorized' });
  }

  const [, shareId, hash, slash] = ROUTE.exec(pathname) ?? [];
  if (!shareId) return notFound(request, env);

  if (request.method === 'PUT' || request.method === 'DELETE') {
    const isWriteRoute = request.method === 'PUT' ? hash !== undefined && !slash : hash === undefined && !slash;
    if (!isWriteRoute) return notFound(request, env);

    const caller = await authenticate(request, env);
    if (!caller) return json(401, { error: 'Unauthorized' });

    // A new share belongs to its enrolled creator; `SHARE_TOKEN` keeps an existing share's owner.
    const pointer = await env.ARTIFACTS.getWithMetadata<PointerMetadata>(shareId);
    const owner = pointer.value === null ? caller.username : (pointer.metadata?.owner ?? null);
    const isAllowed = caller.username === null || owner === caller.username;
    if (!isAllowed) return json(403, { error: 'Not the owner' });

    return request.method === 'PUT' ? upload(request, env, shareId, hash, owner) : unshare(env, shareId);
  }

  if (!isRead) return notFound(request, env);
  if (!slash) return Response.redirect(new URL(`${pathname}/`, request.url).toString(), 308);

  const version = hash ?? (await env.ARTIFACTS.get(shareId));
  const html = version ? await env.ARTIFACTS.get(`${shareId}/${version}`) : null;
  if (html === null) return notFound(request, env);

  const cacheControl = hash ? 'public, max-age=31536000, immutable' : 'no-store';

  return page(request, 200, html, cacheControl);
}

// Not `handleRequest` itself: the runtime passes its execution context as the third argument.
export default { fetch: (request: Request, env: Env) => handleRequest(request, env) };
