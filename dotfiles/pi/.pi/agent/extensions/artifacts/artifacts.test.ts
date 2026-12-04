import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { promisify } from 'node:util';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { latestSessionArtifactId } from './index.ts';
import { injectFavicon, injectLiveReload, startArtifactServer } from './server.ts';
import {
  inferTitle,
  listArtifacts,
  publishArtifact,
  readArtifact,
  renderPage,
  slugify,
  storedSourcePath,
  writeArtifactShare,
  type ArtifactMeta,
  type ArtifactShare,
} from './store.ts';

async function tempDirs(): Promise<{ storeDir: string; workDir: string }> {
  const root = await mkdtemp(join(tmpdir(), 'pi-artifacts-test-'));

  return { storeDir: join(root, 'store'), workDir: root };
}

test('slugify keeps ascii words and falls back when empty', () => {
  assert.equal(slugify('Déploiement: échecs par service!'), 'deploiement-echecs-par-service');
  assert.equal(slugify('!!!'), 'artifact');
});

test('inferTitle reads <title>, then the first heading, then the filename', () => {
  assert.equal(inferTitle('<title> Q3\n Report </title>', '.html', '/tmp/x.html'), 'Q3 Report');
  assert.equal(inferTitle('intro\n# Deploy failures\n', '.md', '/tmp/x.md'), 'Deploy failures');
  assert.equal(inferTitle('<p>hi</p>', '.html', '/tmp/pr-review.html'), 'pr-review');
});

test('renderPage keeps full documents and wraps fragments and Markdown', () => {
  const full = '<!DOCTYPE html><html><body>x</body></html>';
  assert.equal(renderPage(full, '.html', 'T'), full);

  const fragment = renderPage('<p>x</p>', '.html', 'A & B');
  assert.match(fragment, /^<!doctype html>/);
  assert.match(fragment, /<title>A &#38; B<\/title>/);
  assert.match(fragment, /<body>\n<p>x<\/p>\n<\/body>/);

  assert.match(renderPage('# Hi\n\n| a |\n|---|\n| 1 |\n', '.md', 'Hi'), /<main>\n<h1>Hi<\/h1>[\s\S]*<table>/);
});

test('publishing the same file updates the same artifact', async () => {
  const { storeDir, workDir } = await tempDirs();
  const source = join(workDir, 'report.md');
  await writeFile(source, '# Report\n\nv1\n');

  const first = await publishArtifact(storeDir, { sourcePath: 'report.md', cwd: workDir });
  assert.equal(first.created, true);
  assert.equal(first.meta.title, 'Report');
  assert.equal(first.meta.version, 1);
  assert.match(first.meta.id, /^report-[0-9a-f]{4}$/);

  await writeFile(source, '# Renamed\n\nv2\n');
  const second = await publishArtifact(storeDir, { sourcePath: source, cwd: '/elsewhere' });
  assert.equal(second.created, false);
  assert.equal(second.meta.id, first.meta.id);
  assert.equal(second.meta.version, 2);
  assert.equal(second.meta.title, 'Report', 'keeps the existing title');
  assert.equal(second.meta.createdAt, first.meta.createdAt);
  assert.match(await readFile(second.pagePath, 'utf8'), /v2/);

  const copy = storedSourcePath(storeDir, second.meta);
  assert.equal(await readFile(copy, 'utf8'), '# Renamed\n\nv2\n');

  const fromCopy = await publishArtifact(storeDir, { sourcePath: copy, cwd: workDir, title: 'Final' });
  assert.equal(fromCopy.meta.id, first.meta.id, 'the stored source copy maps back to its artifact');
  assert.equal(fromCopy.meta.title, 'Final');

  assert.deepEqual(
    (await listArtifacts(storeDir)).map((meta) => meta.id),
    [first.meta.id],
  );
});

test('publishing rejects unknown ids and unsupported files', async () => {
  const { storeDir, workDir } = await tempDirs();
  await writeFile(join(workDir, 'page.html'), '<p>x</p>');
  await writeFile(join(workDir, 'data.json'), '{}');

  await assert.rejects(
    publishArtifact(storeDir, { sourcePath: 'page.html', id: 'nope-0000', cwd: workDir }),
    /Unknown/,
  );
  await assert.rejects(publishArtifact(storeDir, { sourcePath: 'data.json', cwd: workDir }), /Unsupported/);
});

test('listArtifacts sorts by last update', async () => {
  const { storeDir, workDir } = await tempDirs();
  await writeFile(join(workDir, 'a.html'), '<p>a</p>');
  await writeFile(join(workDir, 'b.html'), '<p>b</p>');

  const a = await publishArtifact(storeDir, { sourcePath: 'a.html', cwd: workDir, now: new Date('2026-01-01') });
  const b = await publishArtifact(storeDir, { sourcePath: 'b.html', cwd: workDir, now: new Date('2026-01-02') });
  await publishArtifact(storeDir, { sourcePath: 'a.html', cwd: workDir, now: new Date('2026-01-03') });

  assert.deepEqual(
    (await listArtifacts(storeDir)).map((meta) => meta.id),
    [a.meta.id, b.meta.id],
  );
});

test('injectLiveReload inserts before the last </body>, or appends', () => {
  assert.match(injectLiveReload('<body>x</body></html>', 1), /^<body>x<script>[\s\S]*<\/script>\n<\/body><\/html>$/);
  assert.match(injectLiveReload('<p>x</p>', 1), /^<p>x<\/p>\n<script>/);
});

test('injectFavicon adds the icon after <head> unless the page declares one', () => {
  assert.match(injectFavicon('<html><head lang="x"><title>t</title>'), /^<html><head lang="x">\n<link rel="icon"[^>]*><title>/);
  assert.match(injectFavicon('<p>x</p>'), /^<link rel="icon"[^>]*>\n<p>x<\/p>$/);

  const own = '<head><link rel="shortcut icon" href="x.ico"></head>';
  assert.equal(injectFavicon(own), own);
});

test('latestSessionArtifactId prefers the newest publish or attach on the branch', () => {
  const publish = (id: string, isError = false) =>
    ({
      type: 'message',
      message: { role: 'toolResult', toolName: 'publish_artifact', isError, details: { id } },
    }) as unknown as SessionEntry;
  const attach = (id: string) =>
    ({ type: 'custom_message', customType: 'artifact', details: { id } }) as unknown as SessionEntry;

  assert.equal(latestSessionArtifactId([publish('a'), attach('b')]), 'b');
  assert.equal(latestSessionArtifactId([attach('b'), publish('a'), publish('c', true)]), 'a');
  assert.equal(latestSessionArtifactId([]), undefined);
});

test('server serves pages with live reload and exposes the republished version', async (t) => {
  const { storeDir, workDir } = await tempDirs();
  const source = join(workDir, 'live.html');
  await writeFile(source, '<p>one</p>');
  const { meta } = await publishArtifact(storeDir, { sourcePath: source, cwd: workDir });

  const server = await startArtifactServer(storeDir, 0);
  t.after(() => server.close());
  assert.equal(server.owned, true);

  const page = await (await fetch(`${server.baseUrl}/${meta.id}/`)).text();
  assert.match(page, /<p>one<\/p>/);
  assert.match(page, /fetch\('version'/);
  assert.doesNotMatch(page, /EventSource/, 'no held-open stream per tab');

  const gallery = await (await fetch(`${server.baseUrl}/`)).text();
  assert.match(gallery, new RegExp(`href="/${meta.id}/"`));
  assert.match(page, /<link rel="icon" type="image\/svg\+xml" href="\/favicon.svg">/);

  const favicon = await fetch(`${server.baseUrl}/favicon.svg`);
  assert.equal(favicon.headers.get('content-type'), 'image/svg+xml');
  assert.match(await favicon.text(), /^<svg /);

  assert.equal((await fetch(`${server.baseUrl}/..%2Fetc/`)).status, 404);
  assert.equal((await fetch(`${server.baseUrl}/${meta.id}`, { redirect: 'manual' })).status, 308);

  const version = async () => (await fetch(`${server.baseUrl}/${meta.id}/version`)).text();
  assert.equal(await version(), '1');

  await writeFile(source, '<p>two</p>');
  await publishArtifact(storeDir, { sourcePath: source, cwd: workDir });
  assert.equal(await version(), '2');
  assert.match(await (await fetch(`${server.baseUrl}/${meta.id}/`)).text(), /=== '2'\)/);

  const shared = await startArtifactServer(storeDir, Number(new URL(server.baseUrl).port));
  assert.equal(shared.owned, false, 'reuses the server already bound to the port');
  assert.equal(shared.baseUrl, server.baseUrl);
});

const execFileAsync = promisify(execFile);

type LegacyShare = Omit<ArtifactShare, 'target'>;
type LegacyMeta = Omit<ArtifactMeta, 'shares'> & { share?: LegacyShare };

/** A `meta.json` as the file-based store wrote it. */
function legacyMeta(id: string, overrides: Partial<LegacyMeta> = {}): LegacyMeta {
  return {
    id,
    title: `Legacy ${id}`,
    source: `/tmp/${id}.html`,
    cwd: '/tmp',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    version: 3,
    ...overrides,
  };
}

async function writeLegacyMeta(storeDir: string, meta: unknown, id = (meta as LegacyMeta).id): Promise<string> {
  const file = join(storeDir, id, 'meta.json');
  await mkdir(join(storeDir, id), { recursive: true });
  await writeFile(file, JSON.stringify(meta));

  return file;
}

test('opening a store imports meta.json files once, keeps newer rows, and skips malformed files', async () => {
  const { storeDir } = await tempDirs();
  await mkdir(storeDir, { recursive: true });
  await writeFile(join(storeDir, 'config.json'), JSON.stringify({ targets: { perso: { url: 'https://share.example' } } }));
  const share: LegacyShare = {
    id: 'a'.repeat(32), url: 'https://share.example/a/', hash: '0'.repeat(16), expiresAt: null,
    sharedAt: '2026-01-02T00:00:00.000Z',
  };
  const plain = legacyMeta('plain-0001', { sessionId: 'session-1' });
  const shared = legacyMeta('shared-0002', { share });
  const files = [await writeLegacyMeta(storeDir, plain), await writeLegacyMeta(storeDir, shared)];
  const malformed = [
    await writeLegacyMeta(storeDir, '{ not json', 'broken-0003'),
    await writeLegacyMeta(storeDir, { ...legacyMeta('partial-0004'), title: undefined }),
    await writeLegacyMeta(storeDir, { ...legacyMeta('typed-0005'), version: 'third' }),
    await writeLegacyMeta(storeDir, legacyMeta('other-0006'), 'misplaced-0006'),
    await writeLegacyMeta(storeDir, legacyMeta('badshare-0007', { share: { ...share, hash: undefined! } })),
  ];

  assert.deepEqual(await listArtifacts(storeDir), [
    { ...plain, shares: [] },
    { ...legacyMeta('shared-0002'), shares: [{ target: 'perso', ...share }] },
  ]);
  for (const file of files) assert.equal(existsSync(file), false, 'imported files are removed');
  for (const file of malformed) assert.equal(existsSync(file), true, 'malformed files stay in place');

  const olderFile = legacyMeta('plain-0001', { title: 'Stale', updatedAt: '2026-01-01T12:00:00.000Z', share });
  const stale = await writeLegacyMeta(storeDir, olderFile);
  await writeLegacyMeta(storeDir, legacyMeta('shared-0002', { title: 'Newer', updatedAt: '2026-02-01T00:00:00.000Z' }));

  const reopened = await listArtifacts(storeDir);
  assert.equal(existsSync(stale), false, 'an older file is consumed without overwriting the row');
  assert.deepEqual(reopened.map((meta) => [meta.id, meta.title, meta.shares]), [
    ['shared-0002', 'Newer', []],
    ['plain-0001', `Legacy plain-0001`, []],
  ]);
  assert.deepEqual(await listArtifacts(storeDir), reopened, 'a second open changes nothing');
});

test('shares round-trip per target, telling "never expires" from "not shared"', async () => {
  const { storeDir, workDir } = await tempDirs();
  await writeFile(join(workDir, 'page.html'), '<p>x</p>');
  const { meta } = await publishArtifact(storeDir, { sourcePath: 'page.html', cwd: workDir });
  assert.deepEqual(meta.shares, []);
  assert.equal('sessionId' in meta, false);

  const never: ArtifactShare = {
    target: 'work', id: 'b'.repeat(32), url: 'https://share.example/b/', hash: '1'.repeat(16), expiresAt: null,
    sharedAt: '2026-03-01T00:00:00.000Z',
  };
  const perso: ArtifactShare = { ...never, target: 'perso', id: 'c'.repeat(32), expiresAt: '2026-05-01T00:00:00.000Z' };
  assert.deepEqual((await writeArtifactShare(storeDir, meta.id, 'work', never)).shares, [never]);
  assert.deepEqual((await writeArtifactShare(storeDir, meta.id, 'perso', perso)).shares, [perso, never]);

  const expiring = { ...never, expiresAt: '2026-04-01T00:00:00.000Z' };
  await writeArtifactShare(storeDir, meta.id, 'work', expiring);
  assert.deepEqual((await readArtifact(storeDir, meta.id))!.shares, [perso, expiring]);

  const republished = await publishArtifact(storeDir, { sourcePath: 'page.html', cwd: workDir });
  assert.equal(republished.meta.version, 2);
  assert.deepEqual(republished.meta.shares, [perso, expiring], 'a publish keeps the shares');

  const unshared = await writeArtifactShare(storeDir, meta.id, 'work', undefined);
  assert.deepEqual(unshared.shares, [perso]);
  assert.equal(unshared.version, 2, 'recording a share never bumps the version');
  await assert.rejects(writeArtifactShare(storeDir, 'nope-0000', 'work', never), /Unknown artifact id/);
});

/** The version-1 schema, with its share columns on the artifacts table. */
const V1_SCHEMA = `
  CREATE TABLE artifacts (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, source TEXT NOT NULL, cwd TEXT NOT NULL, session_id TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, version INTEGER NOT NULL,
    share_id TEXT, share_url TEXT, share_hash TEXT, share_expires_at TEXT, shared_at TEXT
  ) STRICT;
  PRAGMA user_version = 1;
`;

async function v1Store(): Promise<string> {
  const { storeDir } = await tempDirs();
  await mkdir(storeDir, { recursive: true });
  await writeFile(join(storeDir, 'config.json'), JSON.stringify({
    targets: { perso: { url: 'https://perso.example/' }, work: { url: 'https://share.example.com' } },
  }));

  const db = new DatabaseSync(join(storeDir, 'artifacts.db'));
  db.exec(`PRAGMA journal_mode = WAL; ${V1_SCHEMA}`);
  const insert = db.prepare(`INSERT INTO artifacts VALUES (?, ?, '/tmp/s.html', '/tmp', ?, '2026-01-01T00:00:00.000Z',
    ?, 4, ?, ?, ?, ?, ?)`);
  insert.run('plain-0001', 'Plain', 'session-1', '2026-01-03T00:00:00.000Z', null, null, null, null, null);
  insert.run('perso-0002', 'Perso', null, '2026-01-02T00:00:00.000Z', 'a'.repeat(32),
    `https://perso.example/${'a'.repeat(32)}/`, '0'.repeat(16), null, '2026-01-02T00:00:00.000Z');
  insert.run('legacy-0003', 'Legacy', null, '2026-01-01T00:00:00.000Z', 'b'.repeat(32),
    `https://old.example/${'b'.repeat(32)}/`, '1'.repeat(16), '2027-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
  db.close();

  return storeDir;
}

const MIGRATED = [
  ['plain-0001', 'Plain', 4, []],
  ['perso-0002', 'Perso', 4, [{
    target: 'perso', id: 'a'.repeat(32), url: `https://perso.example/${'a'.repeat(32)}/`, hash: '0'.repeat(16),
    expiresAt: null, sharedAt: '2026-01-02T00:00:00.000Z',
  }]],
  ['legacy-0003', 'Legacy', 4, [{
    target: 'default', id: 'b'.repeat(32), url: `https://old.example/${'b'.repeat(32)}/`, hash: '1'.repeat(16),
    expiresAt: '2027-01-01T00:00:00.000Z', sharedAt: '2026-01-01T00:00:00.000Z',
  }]],
];

test('a version-1 store migrates in place: shares keep their data and get a target by url', async () => {
  const storeDir = await v1Store();

  const migrated = await listArtifacts(storeDir);
  assert.deepEqual(migrated.map((meta) => [meta.id, meta.title, meta.version, meta.shares]), MIGRATED);
  assert.equal(migrated[0].sessionId, 'session-1');

  const db = new DatabaseSync(join(storeDir, 'artifacts.db'));
  assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 2);
  const columns = db.prepare('PRAGMA table_info(artifacts)').all().map((column) => column.name);
  assert.deepEqual(columns, ['id', 'title', 'source', 'cwd', 'session_id', 'created_at', 'updated_at', 'version']);
  db.close();

  assert.deepEqual(await listArtifacts(storeDir), migrated, 'a second open changes nothing');
});

test('two processes opening a version-1 store at once migrate it once', async () => {
  const storeDir = await v1Store();
  const store = new URL('./store.ts', import.meta.url).href;
  const script = `const { listArtifacts } = await import(${JSON.stringify(store)});
    const artifacts = await listArtifacts(${JSON.stringify(storeDir)});
    console.log(JSON.stringify(artifacts.map((meta) => [meta.id, meta.title, meta.version, meta.shares])));`;
  const open = () => execFileAsync(process.execPath, ['--input-type=module', '-e', script]);
  const results = await Promise.all([open(), open(), open()]);

  for (const result of results) {
    assert.equal(result.stderr, '');
    assert.deepEqual(JSON.parse(result.stdout), MIGRATED);
  }
});

test('the targets directory and config.json are never taken for artifacts', async () => {
  const { storeDir, workDir } = await tempDirs();
  await mkdir(join(storeDir, 'targets', 'work'), { recursive: true });
  await writeFile(join(storeDir, 'config.json'), '{}');
  await writeFile(join(storeDir, 'targets', 'meta.json'), JSON.stringify(legacyMeta('targets')));
  await writeFile(join(workDir, 'page.html'), '<p>x</p>');
  await publishArtifact(storeDir, { sourcePath: 'page.html', cwd: workDir });

  assert.equal((await listArtifacts(storeDir)).length, 1);
  assert.equal(existsSync(join(storeDir, 'targets', 'meta.json')), true, 'not imported');
  await assert.rejects(publishArtifact(storeDir, { sourcePath: 'page.html', cwd: workDir, id: 'targets' }), /Unknown/);

  const server = await startArtifactServer(storeDir, 0);
  after(() => server.close());
  for (const path of ['/targets/', '/targets/work/token', '/config.json', '/targets/version']) {
    assert.equal((await fetch(`${server.baseUrl}${path}`)).status, 404, path);
  }
});

test('publishes from concurrent processes are all counted and visible to each other', async () => {
  const { storeDir, workDir } = await tempDirs();
  await writeFile(join(workDir, 'page.html'), '<p>x</p>');
  const { meta } = await publishArtifact(storeDir, { sourcePath: 'page.html', cwd: workDir });
  const server = await startArtifactServer(storeDir, 0);
  after(() => server.close());

  const store = new URL('./store.ts', import.meta.url).href;
  const request = JSON.stringify({ sourcePath: 'page.html', id: meta.id, cwd: workDir });
  const script = `const { publishArtifact } = await import(${JSON.stringify(store)});
    for (let i = 0; i < 20; i++) await publishArtifact(${JSON.stringify(storeDir)}, ${request});`;
  const publish = () => execFileAsync(process.execPath, ['--input-type=module', '-e', script]);
  const results = await Promise.all([publish(), publish(), publish()]);

  assert.deepEqual(results.map((result) => result.stderr), ['', '', ''], 'no warning or error, sqlite included');
  assert.equal((await readArtifact(storeDir, meta.id))!.version, 61);
  const served = await (await fetch(`${server.baseUrl}/${meta.id}/version`)).text();
  assert.equal(served, '61', 'the server sees the publishes of other processes');
});
