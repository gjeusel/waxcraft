import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  chooseTarget,
  defaultShareLifetime,
  parseLifetime,
  readShareConfig,
  remoteHost,
  shareArtifact,
  unshareArtifact,
  type ShareConfig,
} from './share.ts';
import { publishArtifact, readArtifact, type ArtifactMeta } from './store.ts';
import { contentHash, handleRequest, type Env, type KVNamespace } from './worker/worker.ts';

const TOKEN = 'secret-token';
const ORIGIN = 'https://share.example';
const SHARE_ID = 'a'.repeat(32);

/** In-memory KV recording the TTL of each write. */
function fakeKv(): KVNamespace & { values: Map<string, string>; ttls: Map<string, number | undefined> } {
  const values = new Map<string, string>();
  const ttls = new Map<string, number | undefined>();

  return {
    values,
    ttls,
    get: async (key) => values.get(key) ?? null,
    put: async (key, value, options) => {
      values.set(key, value);
      ttls.set(key, options?.expirationTtl);
    },
    delete: async (key) => {
      values.delete(key);
    },
    list: async ({ prefix }) => ({
      keys: [...values.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name })),
      list_complete: true,
    }),
  };
}

function worker(vars: Partial<Env> = {}) {
  const kv = fakeKv();
  const env: Env = { ARTIFACTS: kv, SHARE_TOKEN: TOKEN, ...vars };
  const call = (path: string, init: RequestInit = {}) => handleRequest(new Request(`${ORIGIN}${path}`, init), env);
  const put = async (html: string, ttl = '86400', token = TOKEN) => {
    const hash = await contentHash(new TextEncoder().encode(html));
    const response = await call(`/${SHARE_ID}/${hash}?ttl=${ttl}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${token}` },
      body: html,
    });

    return { hash, response };
  };

  return { kv, call, put };
}

test('parseLifetime accepts days, hours, minutes and never', () => {
  assert.equal(parseLifetime('30d'), 30 * 86_400);
  assert.equal(parseLifetime('12h'), 12 * 3_600);
  assert.equal(parseLifetime('1m'), 60);
  assert.equal(parseLifetime('never'), null);

  for (const invalid of ['0m', '30', '2w', '1.5d', '']) {
    assert.throws(() => parseLifetime(invalid), /"<n>d", "<n>h", "<n>m".*"never"/);
  }
});

test('worker stores versions, moves latest, and keeps pinned versions', async () => {
  const { kv, call, put } = worker();

  const first = await put('<p>one</p>');
  assert.equal(first.response.status, 200);
  const body = (await first.response.json()) as { url: string; versionUrl: string; expiresAt: string };
  assert.equal(body.url, `${ORIGIN}/${SHARE_ID}/`);
  assert.equal(body.versionUrl, `${ORIGIN}/${SHARE_ID}/${first.hash}/`);
  assert.ok(Date.parse(body.expiresAt) > Date.now());
  assert.equal(kv.ttls.get(SHARE_ID), 86_400);

  const latest = await call(`/${SHARE_ID}/`);
  assert.equal(await latest.text(), '<p>one</p>');
  assert.equal(latest.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(latest.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.equal(latest.headers.get('cache-control'), 'no-store');

  const head = await call(`/${SHARE_ID}/`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');

  const redirect = await call(`/${SHARE_ID}`);
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.get('location'), `${ORIGIN}/${SHARE_ID}/`);

  const second = await put('<p>two</p>', 'never');
  assert.equal(((await second.response.json()) as { expiresAt: unknown }).expiresAt, null);
  assert.equal(kv.ttls.get(SHARE_ID), undefined, '"never" passes no TTL');
  assert.equal(await (await call(`/${SHARE_ID}/`)).text(), '<p>two</p>');

  const pinned = await call(`/${SHARE_ID}/${first.hash}/`);
  assert.equal(await pinned.text(), '<p>one</p>', 'older versions stay readable');
  assert.match(pinned.headers.get('cache-control')!, /immutable/);
});

test('worker rejects bad tokens, hash mismatches, invalid ttls and unknown routes', async () => {
  const { kv, call, put } = worker();

  assert.equal((await put('<p>x</p>', '86400', 'wrong')).response.status, 401);
  assert.equal((await put('<p>x</p>', '59')).response.status, 400);

  const mismatch = await call(`/${SHARE_ID}/${'0'.repeat(16)}?ttl=60`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${TOKEN}` },
    body: '<p>x</p>',
  });
  assert.equal(mismatch.status, 400);
  assert.equal(kv.values.size, 0);

  for (const path of ['/', `/${SHARE_ID}/`, `/${SHARE_ID.toUpperCase()}/`, '/abc/', `/${SHARE_ID}/x/y/`]) {
    const response = await call(path);
    assert.equal(response.status, 404, path);
    assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
  }

  assert.match(await (await call('/robots.txt')).text(), /Disallow: \//);
});

test('worker DELETE removes the pointer and every version', async () => {
  const { kv, call, put } = worker();
  await put('<p>one</p>');
  await put('<p>two</p>');
  assert.equal(kv.values.size, 3);

  assert.equal((await call(`/${SHARE_ID}`, { method: 'DELETE' })).status, 401);
  const deleted = await call(`/${SHARE_ID}`, { method: 'DELETE', headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(deleted.status, 204);
  assert.equal(kv.values.size, 0);
  assert.equal((await call(`/${SHARE_ID}/`)).status, 404);
});

test('worker redirects / when ROOT_REDIRECT is set, and serves the KV not-found page', async () => {
  const plain = worker();
  assert.equal((await plain.call('/')).status, 404);
  assert.match(await (await plain.call('/')).text(), /does not exist or has expired/);

  const { kv, call } = worker({ ROOT_REDIRECT: 'https://example.com/' });
  for (const method of ['GET', 'HEAD']) {
    const root = await call('/', { method });
    assert.equal(root.status, 302, method);
    assert.equal(root.headers.get('location'), 'https://example.com/');
  }
  assert.equal((await call('/', { method: 'POST' })).status, 404);

  kv.values.set('not-found', '<h1>Custom</h1>');
  for (const path of [`/${SHARE_ID}/`, `/${SHARE_ID}/${'0'.repeat(16)}/`, '/abc/']) {
    const response = await call(path);
    assert.equal(response.status, 404, path);
    assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(await response.text(), '<h1>Custom</h1>', path);
  }
  assert.equal(await (await call(`/${SHARE_ID}/`, { method: 'HEAD' })).text(), '');
});

const PERSO = 'https://perso.example';
const WORK = 'https://share.example.com';

/** A store with a published page, a `config.json`, and a token per target. */
async function shareStore(config: unknown = {
  lifetime: '3d',
  hosts: { 'gitlab.com': 'work' },
  targets: { perso: { url: `${PERSO}/` }, work: { url: WORK, lifetime: '90d' } },
}, tokens: Record<string, string> = { perso: `${TOKEN}-perso\n`, work: `${TOKEN}-work` }) {
  const root = await mkdtemp(join(tmpdir(), 'pi-artifacts-share-test-'));
  const storeDir = join(root, 'store');
  await mkdir(storeDir, { recursive: true });
  await writeFile(join(storeDir, 'config.json'), JSON.stringify(config));
  for (const [name, token] of Object.entries(tokens)) {
    await mkdir(join(storeDir, 'targets', name), { recursive: true });
    await writeFile(join(storeDir, 'targets', name, 'token'), token);
  }
  await writeFile(join(root, 'page.html'), '<html><head><title>Page</title></head><body>v1</body></html>');
  const { meta } = await publishArtifact(storeDir, { sourcePath: 'page.html', cwd: root });

  // One real worker per target, each with its own KV and token.
  const kvs = { perso: fakeKv(), work: fakeKv() };
  const workerFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const name = String(input).startsWith(PERSO) ? 'perso' : 'work';
    return handleRequest(new Request(input, init), { ARTIFACTS: kvs[name], SHARE_TOKEN: `${TOKEN}-${name}` });
  }) as typeof fetch;

  return { root, storeDir, id: meta.id, kvs, options: { fetch: workerFetch } };
}

test('readShareConfig rejects a missing or invalid configuration, naming the file and the README', async () => {
  const { storeDir } = await shareStore();
  const configFile = join(storeDir, 'config.json');
  const hint = /see "Sharing artifacts" in dotfiles\/pi\/README\.md/;
  const invalid = async (config: unknown, reason: RegExp) => {
    await writeFile(configFile, typeof config === 'string' ? config : JSON.stringify(config));
    await assert.rejects(readShareConfig(storeDir), (error: Error) => {
      assert.match(error.message, new RegExp(`Invalid share configuration ${configFile.replace(/[.]/g, '\\.')}`));
      assert.match(error.message, reason);
      assert.match(error.message, hint);
      return true;
    });
  };

  await invalid('{ nope', /not JSON/);
  await invalid({ lifetime: '30d' }, /"targets" must name at least one target/);
  await invalid({ targets: {} }, /"targets" must name at least one target/);
  await invalid({ targets: { '7d': { url: WORK } } }, /target name "7d" must be/);
  await invalid({ targets: { never: { url: WORK } } }, /target name "never" must be/);
  await invalid({ targets: { Work: { url: WORK } } }, /target name "Work" must be/);
  await invalid({ targets: { work: {} } }, /target "work" needs a "url"/);
  await invalid({ targets: { work: { url: WORK, lifetime: '2w' } } }, /"targets\.work\.lifetime": Invalid share lifetime/);
  await invalid({ lifetime: 30, targets: { work: { url: WORK } } }, /"lifetime" must be a string/);
  await invalid({ hosts: { 'gitlab.com': 1 }, targets: { work: { url: WORK } } }, /"hosts"/);

  await rm(configFile);
  await assert.rejects(readShareConfig(storeDir), (error: Error) => {
    assert.match(error.message, new RegExp(`No share configuration: ${configFile.replace(/[.]/g, '\\.')} does not exist`));
    assert.match(error.message, hint);
    return true;
  });
});

test('the default lifetime is the target\'s, else the configuration\'s, else 30 days', () => {
  const config: ShareConfig = {
    lifetime: '3d', hosts: {}, targets: { perso: { url: PERSO }, work: { url: WORK, lifetime: '90d' } },
  };
  assert.equal(defaultShareLifetime(config, 'work'), '90d');
  assert.equal(defaultShareLifetime(config, 'perso'), '3d');
  assert.equal(defaultShareLifetime({ ...config, lifetime: undefined }, 'perso'), '30d');
});

test('pushing fails clearly on an unknown target, a missing token, or no configuration', async () => {
  const { storeDir, id, options } = await shareStore(undefined, { perso: '\n' });

  await assert.rejects(
    shareArtifact(storeDir, id, 'nope', 'default', options),
    /Unknown share target "nope": .*config\.json configures perso, work; see "Sharing artifacts"/,
  );
  await assert.rejects(
    shareArtifact(storeDir, id, 'perso', 'default', options),
    /No upload token for share target "perso": .*targets\/perso\/token is missing or empty/,
  );
  await assert.rejects(shareArtifact(storeDir, id, 'work', 'default', options), /targets\/work\/token is missing/);

  await rm(join(storeDir, 'config.json'));
  await assert.rejects(shareArtifact(storeDir, id, 'work', 'default', options), /No share configuration/);
  assert.deepEqual((await readArtifact(storeDir, id))!.shares, []);
});

test('an artifact shared on two targets keeps an independent share on each', async () => {
  const { root, storeDir, id, kvs, options } = await shareStore();
  const favicon = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="1"/></svg>';
  await writeFile(join(storeDir, 'targets', 'work', 'favicon.svg'), favicon);

  const perso = await shareArtifact(storeDir, id, 'perso', 'default', options);
  const work = await shareArtifact(storeDir, id, 'work', 'default', options);
  assert.match(perso.share.id, /^[0-9a-f]{32}$/);
  assert.notEqual(perso.share.id, work.share.id);
  assert.equal(perso.share.url, `${PERSO}/${perso.share.id}/`);
  assert.equal(work.share.url, `${WORK}/${work.share.id}/`);
  assert.equal(kvs.perso.ttls.get(perso.share.id), 3 * 86_400, 'the configuration lifetime');
  assert.equal(kvs.work.ttls.get(work.share.id), 90 * 86_400, 'the target lifetime wins');
  assert.equal(kvs.perso.values.has(work.share.id), false);
  assert.notEqual(perso.share.hash, work.share.hash, 'the favicon is part of the hashed content');
  assert.equal((await readArtifact(storeDir, id))!.version, 1, 'recording a share does not bump the version');

  const personal = kvs.perso.values.get(`${perso.share.id}/${perso.share.hash}`)!;
  const company = kvs.work.values.get(`${work.share.id}/${work.share.hash}`)!;
  assert.match(personal, /<head>\n<link rel="icon" type="image\/svg\+xml" href="data:image\/svg\+xml,%3Csvg/);
  assert.ok(company.includes(`href="data:image/svg+xml,${encodeURIComponent(favicon)}"`), 'the target favicon');
  assert.doesNotMatch(personal, /fetch\('version'/, 'no live-reload script');

  await writeFile(join(root, 'page.html'), '<html><head><title>Page</title></head><body>v2</body></html>');
  const republished = await publishArtifact(storeDir, { sourcePath: 'page.html', cwd: root });
  assert.deepEqual(republished.meta.shares, [perso.share, work.share], 'a local republish keeps the shares');
  assert.equal(kvs.work.values.get(work.share.id), work.share.hash, 'a local republish does not upload');

  const again = await shareArtifact(storeDir, id, 'work', 'never', options);
  assert.equal(again.share.id, work.share.id, 'the share id is stable per target');
  assert.equal(again.share.expiresAt, null);
  assert.equal(again.versionUrl, `${WORK}/${work.share.id}/${again.share.hash}/`);
  assert.deepEqual(again.meta.shares.map((share) => [share.target, share.expiresAt]), [
    ['perso', perso.share.expiresAt],
    ['work', null],
  ]);

  const unshared = await unshareArtifact(storeDir, id, 'work', options);
  assert.deepEqual(unshared.shares, [perso.share]);
  assert.equal(kvs.work.values.size, 0);
  assert.equal(kvs.perso.values.size, 2);
  await assert.rejects(unshareArtifact(storeDir, id, 'work', options), /is not shared on "work"/);

  // A share whose target left the configuration stays listed, but cannot be pushed or unshared.
  await writeFile(join(storeDir, 'config.json'), JSON.stringify({ targets: { work: { url: WORK } } }));
  assert.deepEqual((await readArtifact(storeDir, id))!.shares, [perso.share]);
  await assert.rejects(unshareArtifact(storeDir, id, 'perso', options), /Unknown share target "perso"/);
  await assert.rejects(shareArtifact(storeDir, id, 'perso', '1d', options), /Unknown share target "perso"/);
});

test('remoteHost reads the three git remote URL forms', () => {
  assert.equal(remoteHost('git@gitlab.com:group/project.git'), 'gitlab.com');
  assert.equal(remoteHost('ssh://git@GitLab.com:2222/group/project.git'), 'gitlab.com');
  assert.equal(remoteHost('https://github.com/user/project.git\n'), 'github.com');
  assert.equal(remoteHost('/local/mirror.git'), undefined);
});

test('chooseTarget: active share, then the repository host, then the user, failing without a UI', async () => {
  const now = new Date('2026-06-01T00:00:00.000Z');
  const config: ShareConfig = {
    hosts: { 'gitlab.com': 'work', 'github.com': 'perso', 'example.org': 'gone' },
    targets: { perso: { url: PERSO }, work: { url: WORK } },
  };
  const share = (target: string, expiresAt: string | null) => ({
    target, id: 'a'.repeat(32), url: `${WORK}/a/`, hash: '0'.repeat(16), expiresAt, sharedAt: now.toISOString(),
  });
  const meta = (shares: ReturnType<typeof share>[] = []) => ({ shares }) as unknown as ArtifactMeta;
  const origin = (url?: string) => async () => url;
  const asked: string[][] = [];
  const ask = async (targets: string[]) => {
    asked.push(targets);
    return targets.at(-1);
  };

  const single = { ...config, targets: { work: { url: WORK } } };
  assert.equal(await chooseTarget(single, meta(), origin(), undefined, now), 'work', 'a single target needs no choice');

  assert.equal(await chooseTarget(config, meta([share('perso', null)]), origin('git@gitlab.com:g/p'), ask, now), 'perso');
  const expired = [share('perso', '2026-05-01T00:00:00.000Z')];
  assert.equal(await chooseTarget(config, meta(expired), origin('git@gitlab.com:g/p'), ask, now), 'work');
  assert.deepEqual(asked, []);

  const both = meta([share('perso', null), share('work', '2026-07-01T00:00:00.000Z')]);
  assert.equal(await chooseTarget(config, both, origin('git@gitlab.com:g/p'), ask, now), 'work');
  assert.deepEqual(asked, [['perso', 'work']], 'several active shares ask');

  assert.equal(await chooseTarget(config, meta(), origin('ssh://git@gitlab.com/g/p'), ask, now), 'work');
  assert.equal(await chooseTarget(config, meta(), origin('https://github.com/u/p.git'), ask, now), 'perso');
  assert.equal(asked.length, 1);

  for (const remote of [undefined, 'https://bitbucket.org/u/p', 'git@example.org:u/p']) {
    assert.equal(await chooseTarget(config, meta(), origin(remote), ask, now), 'work');
  }
  assert.equal(asked.length, 4, 'no repository, an unlisted host, or a missing target ask');

  await assert.rejects(
    chooseTarget(config, meta(), origin(), undefined, now),
    /Cannot ask for a share target without a UI: name one of perso, work\./,
  );
  await assert.rejects(chooseTarget(config, meta(), origin(), async () => undefined, now), /No share target chosen/);
});
