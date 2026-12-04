import { randomBytes } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { copyFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { marked } from 'marked';

export const SOURCE_EXTENSIONS = ['.html', '.htm', '.md'] as const;

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,80}$/;

/** Share configuration, beside the artifact directories: see "Sharing artifacts" in the README. */
export const CONFIG_FILE = 'config.json';
/** Holds `<target>/token` and friends; matches the id pattern, so it is excluded from artifact ids. */
export const TARGETS_DIR = 'targets';
/** Target of a share recorded before targets existed, when no configured target serves its url. */
const LEGACY_TARGET = 'default';

/** Public copy of the artifact on a target, uploaded by a push; local republishes do not update it. */
export interface ArtifactShare {
  /** Name of the target in the share configuration. */
  target: string;
  /** Random id reused by every push of the artifact to the target, so the public link stays stable. */
  id: string;
  url: string;
  /** Version id of the shared page, see `contentHash` in worker/worker.ts. */
  hash: string;
  /** ISO date, or null when the share never expires. */
  expiresAt: string | null;
  sharedAt: string;
}

export interface ArtifactMeta {
  id: string;
  title: string;
  /** File the artifact was last published from. */
  source: string;
  cwd: string;
  sessionId?: string;
  createdAt: string;
  updatedAt: string;
  version: number;
  /** One per target, sorted by target name. */
  shares: ArtifactShare[];
}

export interface PublishRequest {
  sourcePath: string;
  title?: string;
  id?: string;
  cwd: string;
  sessionId?: string;
  now?: Date;
}

export interface PublishResult {
  meta: ArtifactMeta;
  created: boolean;
  pagePath: string;
}

export function defaultStoreDir(): string {
  return join(homedir(), '.pi', 'agent', 'artifacts');
}

export function isArtifactId(id: string): boolean {
  return ID_PATTERN.test(id) && id !== TARGETS_DIR;
}

export function artifactDir(storeDir: string, id: string): string {
  if (!isArtifactId(id)) throw new Error(`Invalid artifact id: ${id}`);

  return join(storeDir, id);
}

export function pagePath(storeDir: string, id: string): string {
  return join(artifactDir(storeDir, id), 'index.html');
}

/** Stored copy of the last published source, used when the original file is gone. */
export function storedSourcePath(storeDir: string, meta: Pick<ArtifactMeta, 'id' | 'source'>): string {
  const extension = extname(meta.source).toLowerCase() === '.md' ? '.md' : '.html';

  return join(artifactDir(storeDir, meta.id), `source${extension}`);
}

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

export function slugify(text: string): string {
  const slug = text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '');

  return slug || 'artifact';
}

export function inferTitle(source: string, extension: string, sourcePath: string): string {
  const match =
    extension === '.md' ? /^#\s+(.+?)\s*#*\s*$/m.exec(source) : /<title[^>]*>([\s\S]*?)<\/title>/i.exec(source);
  const title = match?.[1]?.replace(/\s+/g, ' ').trim();

  return title || basename(sourcePath, extname(sourcePath));
}

const MARKDOWN_STYLE = `
  :root { color-scheme: light dark; --fg: #1f2328; --muted: #59636e; --bg: #ffffff; --line: #d1d9e0; --code: #f6f8fa; }
  @media (prefers-color-scheme: dark) {
    :root { --fg: #e6edf3; --muted: #9198a1; --bg: #0d1117; --line: #3d444d; --code: #151b23; }
  }
  body { margin: 0; background: var(--bg); color: var(--fg);
    font: 16px/1.6 ui-sans-serif, -apple-system, "Segoe UI", Helvetica, Arial, sans-serif; }
  main { max-width: 860px; margin: 0 auto; padding: 48px 24px 96px; }
  h1, h2, h3 { line-height: 1.25; margin: 1.6em 0 0.6em; }
  h1 { font-size: 2em; margin-top: 0; } h2 { padding-bottom: 0.3em; border-bottom: 1px solid var(--line); }
  a { color: #0969da; } @media (prefers-color-scheme: dark) { a { color: #4493f8; } }
  code, pre { font: 0.9em/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; }
  :not(pre) > code { background: var(--code); padding: 0.15em 0.35em; border-radius: 6px; }
  pre { background: var(--code); padding: 16px; border-radius: 8px; overflow-x: auto; }
  pre code.hljs { background: transparent; padding: 0; }
  blockquote { margin: 0; padding: 0 1em; color: var(--muted); border-left: 4px solid var(--line); }
  table { border-collapse: collapse; display: block; overflow-x: auto; }
  th, td { border: 1px solid var(--line); padding: 6px 13px; }
  img { max-width: 100%; } hr { border: 0; border-top: 1px solid var(--line); }
`;

const HIGHLIGHT_CDN = 'https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.11.1';

function documentShell(title: string, head: string, body: string): string {
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    head,
    '</head>',
    '<body>',
    body,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

/** Turn a source file into a standalone page: Markdown is rendered, HTML fragments get a document shell. */
export function renderPage(source: string, extension: string, title: string): string {
  if (extension === '.md') {
    const html = marked.parse(source, { async: false, gfm: true });
    const head = [
      `<style>${MARKDOWN_STYLE}</style>`,
      `<link rel="stylesheet" href="${HIGHLIGHT_CDN}/styles/github.min.css" media="(prefers-color-scheme: light)">`,
      `<link rel="stylesheet" href="${HIGHLIGHT_CDN}/styles/github-dark.min.css" media="(prefers-color-scheme: dark)">`,
      `<script src="${HIGHLIGHT_CDN}/highlight.min.js" defer onload="hljs.highlightAll()"></script>`,
    ].join('\n');

    return documentShell(title, head, `<main>\n${html}</main>`);
  }

  const isFullDocument = /<!doctype\s|<html[\s>]/i.test(source);

  return isFullDocument ? source : documentShell(title, '', source);
}

/** Stored as `PRAGMA user_version`, so a schema change can tell which databases to migrate. */
const SCHEMA_VERSION = 2;

// `expires_at` is null for a share that never expires.
const TABLES = `
  CREATE TABLE artifacts (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    source TEXT NOT NULL,
    cwd TEXT NOT NULL,
    session_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    version INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE shares (
    artifact_id TEXT NOT NULL,
    target TEXT NOT NULL,
    id TEXT NOT NULL,
    url TEXT NOT NULL,
    hash TEXT NOT NULL,
    expires_at TEXT,
    shared_at TEXT NOT NULL,
    PRIMARY KEY (artifact_id, target)
  ) STRICT;
`;

const SCHEMA = `${TABLES} PRAGMA user_version = ${SCHEMA_VERSION};`;

const COLUMNS = 'id, title, source, cwd, session_id, created_at, updated_at, version';

const IMPORT_META = `
  INSERT INTO artifacts (${COLUMNS})
  VALUES (:id, :title, :source, :cwd, :sessionId, :createdAt, :updatedAt, :version)
  ON CONFLICT (id) DO UPDATE SET (${COLUMNS}) = (
    excluded.id, excluded.title, excluded.source, excluded.cwd, excluded.session_id, excluded.created_at,
    excluded.updated_at, excluded.version)
  WHERE excluded.updated_at > artifacts.updated_at
`;

const UPSERT_SHARE = `
  INSERT INTO shares (artifact_id, target, id, url, hash, expires_at, shared_at)
  VALUES (:artifactId, :target, :id, :url, :hash, :expiresAt, :sharedAt)
  ON CONFLICT (artifact_id, target) DO UPDATE SET id = excluded.id, url = excluded.url,
    hash = excluded.hash, expires_at = excluded.expires_at, shared_at = excluded.shared_at
`;

type Row = Record<string, SQLOutputValue>;

function metaFromRow(row: Row, shareRows: Row[]): ArtifactMeta {
  const meta: ArtifactMeta = {
    id: row.id as string,
    title: row.title as string,
    source: row.source as string,
    cwd: row.cwd as string,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
    version: row.version as number,
    shares: shareRows.map((share) => ({
      target: share.target as string,
      id: share.id as string,
      url: share.url as string,
      hash: share.hash as string,
      expiresAt: share.expires_at as string | null,
      sharedAt: share.shared_at as string,
    })),
  };
  if (row.session_id !== null) meta.sessionId = row.session_id as string;

  return meta;
}

/**
 * Target of a share recorded without one: the configured target whose url prefixes the share's,
 * else `default`. The config is read leniently, so a broken one cannot block opening the store.
 */
function legacyShareTarget(storeDir: string, url: string): string {
  let targets: Record<string, { url?: unknown }> = {};
  try {
    targets = JSON.parse(readFileSync(join(storeDir, CONFIG_FILE), 'utf8')).targets ?? {};
  } catch {
    return LEGACY_TARGET;
  }

  const match = Object.entries(targets).find(([, target]) => {
    const base = typeof target?.url === 'string' ? target.url.replace(/\/+$/, '') : undefined;

    return base !== undefined && url.startsWith(`${base}/`);
  });

  return match?.[0] ?? LEGACY_TARGET;
}

/** A `meta.json` of the file-based store, whose single share had no target. */
type LegacyMeta = Omit<ArtifactMeta, 'shares'> & { share?: Omit<ArtifactShare, 'target'> };

/**
 * Move the version-1 share columns into the `shares` table. The version is checked again under the
 * write lock, so a session that waited on another's migration finds it done.
 */
function migrateSchema(db: DatabaseSync, storeDir: string): void {
  const isCurrent = () => (db.prepare('PRAGMA user_version').get()!.user_version as number) >= SCHEMA_VERSION;
  if (isCurrent()) return;

  db.exec('BEGIN IMMEDIATE');
  try {
    if (!isCurrent()) {
      const shared = db
        .prepare(
          `SELECT id AS artifactId, share_id AS id, share_url AS url, share_hash AS hash,
            share_expires_at AS expiresAt, shared_at AS sharedAt
          FROM artifacts WHERE share_id IS NOT NULL`,
        )
        .all();
      db.exec(`ALTER TABLE artifacts RENAME TO artifacts_v1; ${TABLES}
        INSERT INTO artifacts SELECT ${COLUMNS} FROM artifacts_v1;
        DROP TABLE artifacts_v1;`);

      const upsert = db.prepare(UPSERT_SHARE);
      for (const share of shared) upsert.run({ ...share, target: legacyShareTarget(storeDir, share.url as string) });

      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * Import the `meta.json` files of the previous file-based store, then delete them. A row newer than
 * its file is kept; a malformed file is skipped and left in place. Concurrent imports are harmless.
 */
function importMetaFiles(db: DatabaseSync, storeDir: string): void {
  const upsert = db.prepare(IMPORT_META);
  const upsertShare = db.prepare(UPSERT_SHARE);
  const forgetShares = db.prepare('DELETE FROM shares WHERE artifact_id = ?');

  for (const name of readdirSync(storeDir).filter(isArtifactId)) {
    const file = join(storeDir, name, 'meta.json');
    if (!existsSync(file)) continue;

    db.exec('BEGIN IMMEDIATE');
    try {
      const meta = JSON.parse(readFileSync(file, 'utf8')) as Partial<LegacyMeta> | null;
      if (meta?.id !== name) throw new Error(`Misplaced ${file}`);

      // A missing or mistyped field violates the STRICT tables' constraints, so the insert throws.
      const { changes } = upsert.run({
        id: meta.id,
        title: meta.title ?? null,
        source: meta.source ?? null,
        cwd: meta.cwd ?? null,
        sessionId: meta.sessionId ?? null,
        createdAt: meta.createdAt ?? null,
        updatedAt: meta.updatedAt ?? null,
        version: meta.version ?? null,
      });

      // The file replaced the row, so its share, or its lack of one, replaces the row's shares.
      if (changes > 0) {
        forgetShares.run(meta.id);
        if (meta.share) {
          upsertShare.run({
            artifactId: meta.id,
            target: legacyShareTarget(storeDir, meta.share.url),
            id: meta.share.id ?? null,
            url: meta.share.url ?? null,
            hash: meta.share.hash ?? null,
            expiresAt: meta.share.expiresAt ?? null,
            sharedAt: meta.share.sharedAt ?? null,
          });
        }
      }
      db.exec('COMMIT');
    } catch {
      db.exec('ROLLBACK');
      continue;
    }

    rmSync(file, { force: true });
  }
}

/**
 * Switching to WAL needs an exclusive lock that the busy timeout does not wait for, so two sessions
 * creating the database at once could fail: it is built aside, then linked into place atomically.
 */
function createDatabase(path: string): void {
  const temporary = `${path}.${randomBytes(4).toString('hex')}.tmp`;
  const db = new DatabaseSync(temporary);
  db.exec(`PRAGMA journal_mode = WAL; ${SCHEMA}`);
  db.close();

  try {
    linkSync(temporary, path);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  } finally {
    rmSync(temporary);
  }
}

/**
 * Metadata lives in `<storeDir>/artifacts.db`, shared by every Pi process. A connection per call
 * always reads the latest commit and holds nothing open between calls.
 */
function withDatabase<T>(storeDir: string, use: (db: DatabaseSync) => T): T {
  const path = join(storeDir, 'artifacts.db');
  if (!existsSync(path)) {
    mkdirSync(storeDir, { recursive: true });
    createDatabase(path);
  }

  const db = new DatabaseSync(path, { timeout: 5_000 });
  try {
    migrateSchema(db, storeDir);
    importMetaFiles(db, storeDir);

    return use(db);
  } finally {
    db.close();
  }
}

/** The artifact of the row with its shares, read on the same connection. */
function readMeta(db: DatabaseSync, row: Row): ArtifactMeta {
  const shares = db.prepare('SELECT * FROM shares WHERE artifact_id = ? ORDER BY target').all(row.id);

  return metaFromRow(row, shares);
}

export async function readArtifact(storeDir: string, id: string): Promise<ArtifactMeta | undefined> {
  return withDatabase(storeDir, (db) => {
    const row = db.prepare('SELECT * FROM artifacts WHERE id = ?').get(id);

    return row && readMeta(db, row);
  });
}

/** Artifacts in the store, most recently updated first. */
export async function listArtifacts(storeDir: string): Promise<ArtifactMeta[]> {
  return withDatabase(storeDir, (db) =>
    db
      .prepare('SELECT * FROM artifacts ORDER BY updated_at DESC, id')
      .all()
      .map((row) => readMeta(db, row)),
  );
}

/**
 * Record the artifact's share on a target, or forget it when `share` is undefined. Open tabs reload
 * only when `version` changes: this is silent.
 */
export async function writeArtifactShare(
  storeDir: string,
  id: string,
  target: string,
  share: Omit<ArtifactShare, 'target'> | undefined,
): Promise<ArtifactMeta> {
  return withDatabase(storeDir, (db) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare('SELECT * FROM artifacts WHERE id = ?').get(id);
      if (!row) throw new Error(`Unknown artifact id "${id}".`);

      if (share) {
        const { url, hash, expiresAt, sharedAt } = share;
        db.prepare(UPSERT_SHARE).run({ artifactId: id, target, id: share.id, url, hash, expiresAt, sharedAt });
      } else {
        db.prepare('DELETE FROM shares WHERE artifact_id = ? AND target = ?').run(id, target);
      }
      const meta = readMeta(db, row);
      db.exec('COMMIT');

      return meta;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  });
}

async function writeFileAtomic(path: string, content: string): Promise<void> {
  const temporary = `${path}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(temporary, content, 'utf8');
  await rename(temporary, path);
}

/**
 * Resolve which artifact a publish targets: an explicit id, else the artifact already published from
 * this file (or from its stored source copy), else a new one.
 */
async function findTarget(storeDir: string, sourcePath: string, id?: string): Promise<ArtifactMeta | undefined> {
  if (id !== undefined) {
    const meta = await readArtifact(storeDir, id);
    if (!meta) throw new Error(`Unknown artifact id "${id}". Run /artifacts to list existing artifacts.`);

    return meta;
  }

  const artifacts = await listArtifacts(storeDir);

  return artifacts.find((meta) => meta.source === sourcePath || storedSourcePath(storeDir, meta) === sourcePath);
}

export async function publishArtifact(storeDir: string, request: PublishRequest): Promise<PublishResult> {
  const sourcePath = resolve(request.cwd, request.sourcePath);
  const extension = extname(sourcePath).toLowerCase();
  if (!(SOURCE_EXTENSIONS as readonly string[]).includes(extension)) {
    throw new Error(`Unsupported artifact source "${basename(sourcePath)}": use ${SOURCE_EXTENSIONS.join(', ')}.`);
  }

  const source = await readFile(sourcePath, 'utf8');
  const existing = await findTarget(storeDir, sourcePath, request.id);
  const now = (request.now ?? new Date()).toISOString();
  const title = request.title?.trim() || existing?.title || inferTitle(source, extension, sourcePath);
  const id = existing?.id ?? `${slugify(title)}-${randomBytes(2).toString('hex')}`;

  const dir = artifactDir(storeDir, id);
  await mkdir(dir, { recursive: true });

  const sourceCopy = storedSourcePath(storeDir, { id, source: sourcePath });
  if (sourceCopy !== sourcePath) await copyFile(sourcePath, sourceCopy);

  // The page is written before the row: live reload treats a version change as "new page ready".
  await writeFileAtomic(pagePath(storeDir, id), renderPage(source, extension, title));

  // The statement bumps the version itself, so concurrent publishes from two sessions both count.
  const meta = withDatabase(storeDir, (db) => {
    const row = db
      .prepare(
        `INSERT INTO artifacts (id, title, source, cwd, session_id, created_at, updated_at, version)
        VALUES (:id, :title, :source, :cwd, :sessionId, :now, :now, 1)
        ON CONFLICT (id) DO UPDATE SET title = excluded.title, source = excluded.source, cwd = excluded.cwd,
          session_id = coalesce(excluded.session_id, session_id), updated_at = excluded.updated_at,
          version = version + 1
        RETURNING *`,
      )
      .get({ id, title, source: sourcePath, cwd: request.cwd, sessionId: request.sessionId ?? null, now })!;

    return readMeta(db, row);
  });

  return { meta, created: existing === undefined, pagePath: pagePath(storeDir, id) };
}
