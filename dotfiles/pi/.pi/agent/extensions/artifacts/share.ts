import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FAVICON_DATA_URI, injectFavicon } from './server.ts';
import {
  CONFIG_FILE,
  pagePath,
  readArtifact,
  TARGETS_DIR,
  writeArtifactShare,
  type ArtifactMeta,
  type ArtifactShare,
} from './store.ts';
import { contentHash, MIN_TTL_SECONDS } from './worker/worker.ts';

export const DEFAULT_SHARE_LIFETIME = '30d';
/** A word of this shape is a lifetime, so no target may be named like one. */
export const LIFETIME_SHAPE = /^(never|default|\d+[dhm])$/i;

const LIFETIME_UNITS: Record<string, number> = { d: 86_400, h: 3_600, m: 60 };
const LIFETIME_FORMS = '"<n>d", "<n>h", "<n>m" (at least 1m), or "never"';
const TARGET_NAME = /^[a-z0-9][a-z0-9-]*$/;
const SETUP_HINT = 'see "Sharing artifacts" in dotfiles/pi/README.md (waxcraft)';

export interface ShareTarget {
  url: string;
  lifetime?: string;
}

/** `<storeDir>/config.json`, which holds no secret: each target's token is in its own file. */
export interface ShareConfig {
  lifetime?: string;
  /** Git remote hostname to the name of the target used for the artifacts of its repositories. */
  hosts: Record<string, string>;
  targets: Record<string, ShareTarget>;
}

export interface ShareOptions {
  fetch?: typeof fetch;
  now?: Date;
}

export interface ShareResult {
  meta: ArtifactMeta;
  share: ArtifactShare;
  /** Link pinned to the uploaded version, unaffected by later pushes. */
  versionUrl: string;
}

/** Lifetime in seconds, or null for "never". */
export function parseLifetime(text: string): number | null {
  const lifetime = text.trim().toLowerCase();
  if (lifetime === 'never') return null;

  const match = /^(\d+)([dhm])$/.exec(lifetime);
  const seconds = match ? Number(match[1]) * LIFETIME_UNITS[match[2]] : 0;
  if (seconds < MIN_TTL_SECONDS) throw new Error(`Invalid share lifetime "${text}": use ${LIFETIME_FORMS}.`);

  return seconds;
}

/** Read and validate the share configuration; read at each use, so edits apply without a restart. */
export async function readShareConfig(storeDir: string): Promise<ShareConfig> {
  const path = join(storeDir, CONFIG_FILE);
  const invalid = (reason: string) => new Error(`Invalid share configuration ${path}: ${reason}; ${SETUP_HINT}.`);

  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    throw new Error(`No share configuration: ${path} does not exist; ${SETUP_HINT}.`);
  }

  let config: Record<string, unknown>;
  try {
    config = JSON.parse(text);
  } catch (error) {
    throw invalid(`not JSON (${(error as Error).message})`);
  }

  const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
  const checkLifetime = (value: unknown, key: string) => {
    if (value === undefined) return;
    if (typeof value !== 'string') throw invalid(`"${key}" must be a string`);
    try {
      parseLifetime(value);
    } catch (error) {
      throw invalid(`"${key}": ${(error as Error).message}`);
    }
  };

  if (!isObject(config)) throw invalid('expected an object');
  checkLifetime(config.lifetime, 'lifetime');

  const hosts = config.hosts ?? {};
  const hasStringHosts = isObject(hosts) && Object.values(hosts).every((name) => typeof name === 'string');
  if (!hasStringHosts) throw invalid('"hosts" must map hostnames to target names');

  const { targets } = config;
  if (!isObject(targets) || Object.keys(targets).length === 0) throw invalid('"targets" must name at least one target');

  for (const [name, target] of Object.entries(targets)) {
    const isValidName = TARGET_NAME.test(name) && !LIFETIME_SHAPE.test(name);
    if (!isValidName) throw invalid(`target name "${name}" must be lowercase letters, digits and hyphens, and not a lifetime`);
    if (!isObject(target) || typeof target.url !== 'string' || !URL.canParse(target.url)) {
      throw invalid(`target "${name}" needs a "url"`);
    }
    checkLifetime(target.lifetime, `targets.${name}.lifetime`);
  }

  return { ...config, hosts } as unknown as ShareConfig;
}

/** The configured target, with its upload token read from `targets/<name>/token`. */
async function targetAccess(storeDir: string, config: ShareConfig, name: string): Promise<{ baseUrl: string; token: string }> {
  const target = Object.hasOwn(config.targets, name) ? config.targets[name] : undefined;
  if (!target) {
    const known = Object.keys(config.targets).join(', ');
    throw new Error(
      `Unknown share target "${name}": ${join(storeDir, CONFIG_FILE)} configures ${known}; ${SETUP_HINT}.`,
    );
  }

  const tokenPath = join(storeDir, TARGETS_DIR, name, 'token');
  const token = await readFile(tokenPath, 'utf8').then(
    (text) => text.trim(),
    () => '',
  );
  if (!token) throw new Error(`No upload token for share target "${name}": ${tokenPath} is missing or empty; ${SETUP_HINT}.`);

  return { baseUrl: target.url.replace(/\/+$/, ''), token };
}

/** The lifetime used for "default": the target's, else the configuration's, else 30 days. */
export function defaultShareLifetime(config: ShareConfig, target: string): string {
  return config.targets[target]?.lifetime ?? config.lifetime ?? DEFAULT_SHARE_LIFETIME;
}

/** A share whose expiry has passed is no longer readable, but its id is reused on the next push. */
export function isShareActive(share: ArtifactShare | undefined, now = new Date()): share is ArtifactShare {
  return share !== undefined && (share.expiresAt === null || Date.parse(share.expiresAt) > now.getTime());
}

export function formatExpiry(expiresAt: string | null): string {
  return expiresAt === null ? 'never expires' : `expires ${expiresAt.slice(0, 16).replace('T', ' ')} UTC`;
}

/** Hostname of a git remote URL: `git@host:path`, `ssh://git@host/path` or `https://host/path`. */
export function remoteHost(remote: string): string | undefined {
  const scpLike = /^[^/@:]+@([^/:]+):/.exec(remote.trim());
  if (scpLike) return scpLike[1].toLowerCase();

  try {
    return new URL(remote.trim()).hostname.toLowerCase() || undefined;
  } catch {
    return undefined;
  }
}

/** Asks the user to pick one of the targets; resolves undefined when they cancel. */
export type AskTarget = (targets: string[]) => Promise<string | undefined>;

/**
 * The target of a push: the one named, else the artifact's active share, else the target of its
 * repository's host, else the user's choice. `ask` is undefined without a UI.
 */
export async function chooseTarget(
  config: ShareConfig,
  meta: ArtifactMeta,
  originUrl: () => Promise<string | undefined>,
  ask: AskTarget | undefined,
  now = new Date(),
): Promise<string> {
  const configured = Object.keys(config.targets);
  if (configured.length === 1) return configured[0];

  const choose = async (targets: string[]) => {
    if (!ask) throw new Error(`Cannot ask for a share target without a UI: name one of ${targets.join(', ')}.`);

    const choice = await ask(targets);
    if (!choice) throw new Error('No share target chosen.');

    return choice;
  };

  const active = meta.shares.filter((share) => isShareActive(share, now)).map((share) => share.target);
  if (active.length === 1) return active[0];
  if (active.length > 1) return choose(active);

  const origin = await originUrl();
  const host = origin === undefined ? undefined : remoteHost(origin);
  const hostTarget = host !== undefined && Object.hasOwn(config.hosts, host) ? config.hosts[host] : undefined;
  if (hostTarget !== undefined && Object.hasOwn(config.targets, hostTarget)) return hostTarget;

  return choose(configured);
}

/** The page as pushed to the target: the stored render, with the target's favicon or pi's inlined. */
export async function sharedPage(storeDir: string, id: string, target: string): Promise<{ html: string; hash: string }> {
  const favicon = await readFile(join(storeDir, TARGETS_DIR, target, 'favicon.svg'), 'utf8').then(
    (svg) => `data:image/svg+xml,${encodeURIComponent(svg)}`,
    () => FAVICON_DATA_URI,
  );
  const html = injectFavicon(await readFile(pagePath(storeDir, id), 'utf8'), favicon);

  return { html, hash: await contentHash(new TextEncoder().encode(html)) };
}

async function failure(action: string, response: Response): Promise<Error> {
  const body = await response.text().catch(() => '');
  const reason = /"error":"([^"]*)"/.exec(body)?.[1] ?? response.statusText;

  return new Error(`${action} failed: HTTP ${response.status}${reason ? ` ${reason}` : ''}`);
}

/**
 * Upload the artifact's current page to the target and point its public link there. Pushing an
 * unchanged page still calls the worker: that is how the lifetime of an existing share changes.
 */
export async function shareArtifact(
  storeDir: string,
  id: string,
  target: string,
  lifetime: string,
  options: ShareOptions = {},
): Promise<ShareResult> {
  const config = await readShareConfig(storeDir);
  const { baseUrl, token } = await targetAccess(storeDir, config, target);
  const seconds = parseLifetime(lifetime === 'default' ? defaultShareLifetime(config, target) : lifetime);

  const current = await readArtifact(storeDir, id);
  if (!current) throw new Error(`Unknown artifact id "${id}".`);

  const shareId = current.shares.find((share) => share.target === target)?.id ?? randomBytes(16).toString('hex');
  const { html, hash } = await sharedPage(storeDir, id, target);
  const ttl = seconds === null ? 'never' : String(seconds);
  const response = await (options.fetch ?? fetch)(`${baseUrl}/${shareId}/${hash}?ttl=${ttl}`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'text/html; charset=utf-8' },
    body: html,
  });
  if (!response.ok) throw await failure('Push', response);

  const uploaded = (await response.json()) as { url: string; versionUrl: string; expiresAt: string | null };
  const share: ArtifactShare = {
    target,
    id: shareId,
    url: uploaded.url,
    hash,
    expiresAt: uploaded.expiresAt,
    sharedAt: (options.now ?? new Date()).toISOString(),
  };

  // Only the share row changes, so a publish that landed during the upload keeps its version.
  const meta = await writeArtifactShare(storeDir, id, target, share);

  return { meta, share, versionUrl: uploaded.versionUrl };
}

/** Delete every public version of the artifact on the target, then forget that share. */
export async function unshareArtifact(
  storeDir: string,
  id: string,
  target: string,
  options: ShareOptions = {},
): Promise<ArtifactMeta> {
  const current = await readArtifact(storeDir, id);
  const share = current?.shares.find((candidate) => candidate.target === target);
  if (!share) throw new Error(`Artifact "${id}" is not shared on "${target}".`);

  const { baseUrl, token } = await targetAccess(storeDir, await readShareConfig(storeDir), target);
  const response = await (options.fetch ?? fetch)(`${baseUrl}/${share.id}`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${token}` },
  });
  if (!response.ok) throw await failure('Stop sharing', response);

  return writeArtifactShare(storeDir, id, target, undefined);
}
