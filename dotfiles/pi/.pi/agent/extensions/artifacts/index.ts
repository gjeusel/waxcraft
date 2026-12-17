import { access } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  copyToClipboard,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionEntry,
} from '@earendil-works/pi-coding-agent';
import { Box, Text, type AutocompleteItem } from '@earendil-works/pi-tui';
import { Type } from 'typebox';
import { isArtifactServer, startArtifactServer, type ArtifactServerHandle } from './server.ts';
import {
  chooseTarget,
  defaultShareLifetime,
  formatExpiry,
  isShareActive,
  LIFETIME_SHAPE,
  readShareConfig,
  shareArtifact,
  sharedPage,
  unshareArtifact,
  type ShareResult,
} from './share.ts';
import {
  defaultStoreDir,
  listArtifacts,
  publishArtifact,
  readArtifact,
  SOURCE_EXTENSIONS,
  storedSourcePath,
  type ArtifactMeta,
  type ArtifactShare,
} from './store.ts';

const TOOL_NAME = 'publish_artifact';
const ATTACH_MESSAGE_TYPE = 'artifact';
const PUBLISH_ENTRY_TYPE = 'artifact-publish';
const COMMAND_ENTRY_TYPE = 'artifacts-command';
const EXTENSION_DIR = dirname(fileURLToPath(import.meta.url));
const SCRATCH_DIR = join(tmpdir(), 'pi-artifacts');

const parametersSchema = Type.Object(
  {
    path: Type.String({ description: `Source file to publish (${SOURCE_EXTENSIONS.join(', ')}), UTF-8.` }),
    title: Type.Optional(
      Type.String({ description: 'Page title; defaults to the existing title, then <title> or the first # heading.' }),
    ),
    artifact_id: Type.Optional(
      Type.String({
        description:
          'Existing artifact to update. Omit to update the artifact previously published from the same file, or to create one.',
      }),
    ),
    share: Type.Optional(
      Type.String({
        description:
          'Also upload the page to a public unlisted URL that anyone with the link can read. Set only when the user asks to share or publish publicly: a lifetime ("30d", "3d", "12h", "never") or "default".',
      }),
    ),
    share_target: Type.Optional(
      Type.String({
        description:
          'Share target (configured share host) to push to, with share. Set only when the user names a target; otherwise it is chosen from the existing share or the project.',
      }),
    ),
  },
  { additionalProperties: false },
);

interface PublishDetails {
  id: string;
  title: string;
  url: string;
  version: number;
  created: boolean;
  warning?: string;
  share?: { target: string; url: string; versionUrl: string; expiresAt: string | null };
}

const SHARE_LIFETIMES = ['1d', '7d', '30d', '90d', 'never'];
/** Words read as prose in `/artifacts push on work for 7d`, and ignored. */
const PUSH_FILLERS = ['on', 'for'];
const SUBCOMMANDS = ['list', 'push'];
const USAGE = 'Usage: /artifacts [list [here] | push [artifact_id] [target] [lifetime]]';

/** Output of `/artifacts list` and `push`, kept in the transcript but out of the model's context. */
interface CommandEntry {
  text: string;
  error?: boolean;
}

/** Most recent artifact published or attached on the current branch. */
export function latestSessionArtifactId(entries: SessionEntry[]): string | undefined {
  for (const entry of [...entries].reverse()) {
    if (entry.type === 'message' && entry.message.role === 'toolResult') {
      const { toolName, isError, details } = entry.message;
      const id = (details as Partial<PublishDetails> | undefined)?.id;
      if (toolName === TOOL_NAME && !isError && typeof id === 'string') return id;
    }

    if (entry.type === 'custom' && entry.customType === PUBLISH_ENTRY_TYPE) {
      const id = (entry.data as { id?: unknown } | undefined)?.id;
      if (typeof id === 'string') return id;
    }

    if (entry.type === 'custom_message' && entry.customType === ATTACH_MESSAGE_TYPE) {
      const id = (entry.details as { id?: unknown } | undefined)?.id;
      if (typeof id === 'string') return id;
    }
  }

  return undefined;
}

function formatAge(iso: string, now: Date): string {
  const minutes = Math.round((now.getTime() - Date.parse(iso)) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 60 * 24) return `${Math.round(minutes / 60)}h ago`;

  return `${Math.round(minutes / (60 * 24))}d ago`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Truncate to `width` characters, keeping the start, or the end for paths, then pad. */
function cell(text: string, width: number, keep: 'start' | 'end'): string {
  const chars = [...text];
  const isTooLong = chars.length > width;
  const kept = keep === 'start' ? [...chars.slice(0, width - 1), '…'] : ['…', ...chars.slice(1 - width)];
  const fitted = isTooLong ? kept : chars;

  return fitted.join('') + ' '.repeat(width - fitted.length);
}

/**
 * One aligned row per artifact, in the given order, followed by its public link and expiry while
 * it is shared, flagged when the local page changed since the last push.
 */
export async function formatArtifactList(
  storeDir: string,
  artifacts: ArtifactMeta[],
  now = new Date(),
): Promise<string> {
  const home = homedir();
  // Session ids are UUIDv7: 13 characters hold the creation time, enough for `pi --session`.
  const rows = artifacts.map((meta) => {
    const isUnderHome = meta.cwd === home || meta.cwd.startsWith(`${home}/`);

    return [
      meta.title,
      meta.id,
      `v${meta.version}`,
      formatAge(meta.updatedAt, now),
      isUnderHome ? `~${meta.cwd.slice(home.length)}` : meta.cwd,
      meta.sessionId?.slice(0, 13) ?? '',
    ];
  });
  const header = ['title', 'id', 'ver', 'updated', 'cwd', 'session'];
  const maxWidths = [28, Infinity, Infinity, Infinity, 24, Infinity];
  const widths = header.map((name, column) =>
    Math.min(maxWidths[column], Math.max(name.length, ...rows.map((row) => [...row[column]].length))),
  );
  const line = (row: string[]) =>
    row
      .map((value, column) => cell(value, widths[column], column === 4 ? 'end' : 'start'))
      .join('  ')
      .trimEnd();

  const lines = [line(header)];
  for (const [index, meta] of artifacts.entries()) {
    lines.push(line(rows[index]));

    for (const share of meta.shares.filter((candidate) => isShareActive(candidate, now))) {
      const hash = await sharedPage(storeDir, meta.id, share.target).then(
        (page) => page.hash,
        () => undefined,
      );
      const changed = hash === share.hash ? '' : ', changed since push';
      lines.push(`  ↳ ${share.target} ${share.url} (${formatExpiry(share.expiresAt)}${changed})`);
    }
  }

  return lines.join('\n');
}

export function formatPushed({ meta, share, versionUrl }: ShareResult): string {
  return [
    `Pushed "${meta.title}" (${meta.id}, v${meta.version}) to ${share.target}, ${formatExpiry(share.expiresAt)}:`,
    `  ${share.url}`,
    `  this version: ${versionUrl}`,
  ].join('\n');
}

/**
 * Arguments of `/artifacts push [artifact_id] [target] [lifetime]`, in any order, told apart by
 * shape: a configured target name, a lifetime, else the id. Without an id, the session's latest
 * artifact is pushed; without a target, `chooseTarget` picks one.
 */
export function pushArguments(
  args: string[],
  targets: string[],
  entries: SessionEntry[],
): { id: string; target?: string; lifetime: string } {
  const words = args.filter((arg) => !PUSH_FILLERS.includes(arg));
  const lifetimes = words.filter((word) => LIFETIME_SHAPE.test(word));
  const named = words.filter((word) => targets.includes(word));
  const ids = words.filter((word) => !LIFETIME_SHAPE.test(word) && !targets.includes(word));
  if (lifetimes.length > 1 || named.length > 1 || ids.length > 1) throw new Error(USAGE);

  const id = ids[0] ?? latestSessionArtifactId(entries);
  if (!id) throw new Error('No artifact in this session yet: name one, as in /artifacts push <artifact_id>.');

  return { id, target: named[0], lifetime: lifetimes[0] ?? 'default' };
}

export default function (pi: ExtensionAPI) {
  const storeDir = defaultStoreDir();
  let server: ArtifactServerHandle | undefined;
  let serverReady: Promise<string> | undefined;
  let shuttingDown = false;

  async function baseUrl(): Promise<string> {
    if (shuttingDown) throw new Error('Artifact server is shutting down.');

    // Commands and shortcuts can overlap with tools, even with sequential tool execution.
    serverReady ??= (async () => {
      const reusable = server && (server.owned || (await isArtifactServer(server.baseUrl, storeDir)));
      if (!server || !reusable) server = await startArtifactServer(storeDir);
      if (shuttingDown) throw new Error('Artifact server is shutting down.');

      return server.baseUrl;
    })().finally(() => {
      serverReady = undefined;
    });

    return serverReady;
  }

  async function artifactUrl(id: string): Promise<string> {
    return `${await baseUrl()}/${id}/`;
  }

  /** `background` opens without focusing the browser (`open -g`), for opens the user did not ask for. */
  async function openInBrowser(url: string, { background = false } = {}): Promise<void> {
    const result = await pi.exec('open', background ? ['-g', url] : [url]);
    if (result.code !== 0) throw new Error(`open ${url} failed: ${result.stderr.trim() || `exit ${result.code}`}`);
  }

  /** The file to edit when updating an artifact: its original source, or the stored copy once that is gone. */
  async function editableSource(meta: ArtifactMeta): Promise<string> {
    try {
      await access(meta.source);
      return meta.source;
    } catch {
      return storedSourcePath(storeDir, meta);
    }
  }

  async function reopenLatest(ctx: ExtensionContext): Promise<void> {
    const sessionId = latestSessionArtifactId(ctx.sessionManager.getBranch());
    const id = sessionId ?? (await listArtifacts(storeDir))[0]?.id;
    if (!id) {
      ctx.ui.notify('No artifact to reopen yet.', 'info');
      return;
    }

    await openInBrowser(await artifactUrl(id));
  }

  function show(text: string, error = false): void {
    pi.appendEntry<CommandEntry>(COMMAND_ENTRY_TYPE, { text, error });
  }

  /** Names of the configured targets; none while the configuration is missing or invalid. */
  async function configuredTargets(): Promise<string[]> {
    return readShareConfig(storeDir).then(
      (config) => Object.keys(config.targets),
      () => [],
    );
  }

  /** The `origin` remote of the git repository holding `cwd`, if any. */
  async function originUrl(cwd: string): Promise<string | undefined> {
    try {
      const result = await pi.exec('git', ['remote', 'get-url', 'origin'], { cwd, timeout: 5_000 });

      return result.code === 0 ? result.stdout.trim() : undefined;
    } catch {
      return undefined;
    }
  }

  /** The share target of a push: the one named, else `chooseTarget` from the artifact's own cwd. */
  async function pushTarget(meta: ArtifactMeta, named: string | undefined, ctx: ExtensionContext): Promise<string> {
    if (named !== undefined) return named;

    const ask = ctx.hasUI ? (targets: string[]) => ctx.ui.select('Share target', targets) : undefined;

    return chooseTarget(await readShareConfig(storeDir), meta, () => originUrl(meta.cwd), ask);
  }

  /** The active share to act on, asking which one when there are several. */
  async function pickShare(meta: ArtifactMeta, ctx: ExtensionContext): Promise<ArtifactShare | undefined> {
    const active = meta.shares.filter((share) => isShareActive(share));
    if (active.length <= 1) return active[0];

    const target = await ctx.ui.select('Share target', active.map((share) => share.target));

    return active.find((share) => share.target === target);
  }

  /**
   * Push the artifact and show its public link, which is also copied: `/artifacts push` and the
   * picker. The lifetime is asked once the target is known, as its default depends on it.
   */
  async function push(
    id: string,
    named: string | undefined,
    lifetime: string | ((target: string) => Promise<string | undefined>),
    ctx: ExtensionContext,
  ): Promise<void> {
    let shared: ShareResult;
    try {
      const meta = await readArtifact(storeDir, id);
      if (!meta) throw new Error(`Unknown artifact id "${id}".`);

      const target = await pushTarget(meta, named, ctx);
      const chosen = typeof lifetime === 'string' ? lifetime : await lifetime(target);
      if (!chosen) return;

      shared = await shareArtifact(storeDir, id, target, chosen);
    } catch (error) {
      show(`Could not push "${id}": ${errorMessage(error)}`, true);
      return;
    }

    let copied = 'Public link copied.';
    try {
      await copyToClipboard(shared.share.url);
    } catch (error) {
      copied = `Could not copy the public link: ${errorMessage(error)}`;
    }

    show(`${formatPushed(shared)}\n${copied}`);
  }

  async function list(here: boolean, ctx: ExtensionContext): Promise<void> {
    const all = await listArtifacts(storeDir);
    const artifacts = here ? all.filter((meta) => meta.cwd === ctx.cwd) : all;
    if (artifacts.length === 0) {
      show(here ? `No artifacts published from ${ctx.cwd}.` : `No artifacts in ${storeDir}.`);
      return;
    }

    const scope = here ? ` published from ${ctx.cwd}` : '';
    show(`${artifacts.length} artifacts${scope}, most recent first:\n${await formatArtifactList(storeDir, artifacts)}`);
  }

  async function pick(ctx: ExtensionContext): Promise<void> {
    const artifacts = await listArtifacts(storeDir);
    if (artifacts.length === 0) {
      ctx.ui.notify(`No artifacts in ${storeDir}.`, 'info');
      return;
    }

    const now = new Date();
    const labels = await Promise.all(
      artifacts.map(async (meta) => {
        let shared = '';
        for (const share of meta.shares.filter((candidate) => isShareActive(candidate, now))) {
          const { hash } = await sharedPage(storeDir, meta.id, share.target);
          shared += hash === share.hash ? ` · ${share.target}` : ` · ${share.target} (changed since)`;
        }

        return `${meta.title} · v${meta.version} · ${formatAge(meta.updatedAt, now)}${shared} · ${meta.id}`;
      }),
    );
    const choice = await ctx.ui.select('Artifacts', labels);
    const meta = artifacts[labels.indexOf(choice ?? '')];
    if (!meta) return;

    const isShared = meta.shares.some((share) => isShareActive(share, now));
    const actions = ['Open in browser', 'Copy link', 'Attach to session', 'Push to public link'];
    if (isShared) actions.push('Copy public link', 'Stop sharing');
    const action = await ctx.ui.select(meta.title, actions);
    if (!action) return;

    if (action === 'Push to public link') {
      await push(meta.id, undefined, async (target) => {
        const defaultLifetime = defaultShareLifetime(await readShareConfig(storeDir), target);
        const lifetimes = [...new Set([defaultLifetime, ...SHARE_LIFETIMES])];

        return ctx.ui.select('Public link lifetime', lifetimes);
      }, ctx);
      return;
    }

    if (action === 'Copy public link' || action === 'Stop sharing') {
      const share = await pickShare(meta, ctx);
      if (!share) return;

      if (action === 'Copy public link') {
        await copyToClipboard(share.url);
        ctx.ui.notify(`Copied ${share.url} (${formatExpiry(share.expiresAt)})`, 'info');
        return;
      }

      await unshareArtifact(storeDir, meta.id, share.target);
      ctx.ui.notify(`Stopped sharing "${meta.title}" on ${share.target}`, 'info');
      return;
    }

    const url = await artifactUrl(meta.id);

    if (action === 'Open in browser') {
      await openInBrowser(url);
    } else if (action === 'Copy link') {
      await copyToClipboard(url);
      ctx.ui.notify(`Copied ${url}`, 'info');
    } else if (action === 'Attach to session') {
      // Re-read so a concurrent publish from another session is reflected.
      const current = (await readArtifact(storeDir, meta.id)) ?? meta;
      const source = await editableSource(current);
      pi.sendMessage({
        customType: ATTACH_MESSAGE_TYPE,
        content: `Attached artifact "${current.title}" (artifact_id: ${current.id}, v${current.version}) at ${url}. Its source is ${source}: to update it, edit that file and call ${TOOL_NAME} with artifact_id "${current.id}".`,
        display: true,
        details: { id: current.id },
      });
    }
  }

  pi.on('resources_discover', () => ({
    skillPaths: [join(EXTENSION_DIR, 'artifact-design', 'SKILL.md')],
    promptPaths: [join(EXTENSION_DIR, 'artifact-showcase.md')],
  }));

  pi.on('session_start', () => {
    shuttingDown = false;
  });

  pi.on('session_shutdown', async () => {
    shuttingDown = true;
    try {
      await serverReady;
    } catch {
      // The caller awaiting startup receives the error; shutdown still owns cleanup.
    } finally {
      server?.close();
      server = undefined;
    }
  });

  pi.registerTool({
    name: TOOL_NAME,
    label: 'publish artifact',
    description:
      'Publish a self-contained HTML or Markdown file as a local artifact page at a stable localhost URL. Republishing the same file or artifact_id updates the page in place; open tabs live-reload.',
    promptSnippet: 'Publish an HTML/Markdown page as a live local artifact',
    promptGuidelines: [
      `${TOOL_NAME}: Use when output is easier to see than read as terminal text (annotated diffs, charts, dashboards, side-by-side options, timelines, interactive controls) or when the user asks for an artifact or page. Read the artifact-design skill before building the page.`,
      `${TOOL_NAME}: A request for an artifact, a page or a report goes through the artifact-design skill, even when it contains charts or a small graph. Use the archify skill only when the page is mainly one diagram or the user names it.`,
      `${TOOL_NAME}: Unless the user names a location, write the source under ${SCRATCH_DIR}/ (outside the project), then publish it. To revise, edit that same file and publish again: the URL stays the same.`,
      `${TOOL_NAME}: To update an artifact from another session, pass its artifact_id (from /artifacts or an attached artifact message) and edit the source file it names.`,
      `${TOOL_NAME}: Set share only when the user asks to share the page publicly; republishing never updates the public link by itself. Set share_target only when the user names a target.`,
    ],
    parameters: parametersSchema,
    executionMode: 'sequential',

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const { meta, created, pagePath } = await publishArtifact(storeDir, {
        sourcePath: params.path,
        title: params.title,
        id: params.artifact_id,
        cwd: ctx.cwd,
        sessionId: ctx.sessionManager.getSessionId(),
      });
      // Nested calls (e.g. codemode) have no standalone tool-result entry in the session.
      pi.appendEntry(PUBLISH_ENTRY_TYPE, { id: meta.id });
      const url = await artifactUrl(meta.id);

      let warning: string | undefined;
      const shouldOpen = created && ctx.hasUI && process.env.PI_ARTIFACT_AUTO_OPEN !== '0';
      if (shouldOpen) {
        try {
          await openInBrowser(url, { background: true });
        } catch (error) {
          warning = `Could not open browser: ${error instanceof Error ? error.message : String(error)}`;
          ctx.ui.notify(warning, 'warning');
        }
      }

      // The local page is already published: a failed push only adds a warning.
      let shared: ShareResult | undefined;
      if (params.share !== undefined) {
        try {
          const target = await pushTarget(meta, params.share_target, ctx);
          shared = await shareArtifact(storeDir, meta.id, target, params.share);
        } catch (error) {
          const shareWarning = `Could not share publicly: ${error instanceof Error ? error.message : String(error)}`;
          warning = warning ? `${warning}\n${shareWarning}` : shareWarning;
        }
      }

      const action = created ? 'Published' : `Updated (v${meta.version})`;
      const share = shared && {
        target: shared.share.target,
        url: shared.share.url,
        versionUrl: shared.versionUrl,
        expiresAt: shared.share.expiresAt,
      };
      const details: PublishDetails = {
        id: meta.id,
        title: meta.title,
        url,
        version: meta.version,
        created,
        warning,
        share,
      };
      const shareText = share
        ? `\nPublic link on ${share.target} (anyone with it can read): ${share.url}\nThis version: ${share.versionUrl} (${formatExpiry(share.expiresAt)})`
        : '';

      return {
        content: [
          {
            type: 'text' as const,
            text: `${action} artifact "${meta.title}" (artifact_id: ${meta.id}) at ${url}\nRendered page: ${pagePath}${shareText}${warning ? `\nWarning: ${warning}` : ''}`,
          },
        ],
        details,
      };
    },

    renderCall(args, theme, _context) {
      const path = typeof args?.path === 'string' ? ` ${args.path}` : '';
      return new Text(`${theme.fg('toolTitle', theme.bold('publish artifact'))}${theme.fg('muted', path)}`, 0, 0);
    },

    renderResult(result, _options, theme, context) {
      const details = result.details as PublishDetails | undefined;
      if (context.isError || !details?.url) {
        const text = result.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
        return new Text(theme.fg(context.isError ? 'error' : 'toolOutput', text), 0, 0);
      }

      const version = details.created ? 'new' : `v${details.version}`;
      const summary = `${theme.fg('success', '✓')} ${details.title} ${theme.fg('dim', version)} ${theme.fg('accent', details.url)}`;
      const share = details.share
        ? `\n${theme.fg('muted', `public on ${details.share.target}`)} ${theme.fg('accent', details.share.url)} ${theme.fg('dim', formatExpiry(details.share.expiresAt))}`
        : '';
      const warning = details.warning ? `\n${theme.fg('warning', details.warning)}` : '';

      return new Text(`${summary}${share}${warning}`, 0, 0);
    },
  });

  pi.registerEntryRenderer<CommandEntry>(COMMAND_ENTRY_TYPE, (entry, _options, theme) => {
    const { text = '', error = false } = entry.data ?? {};
    const box = new Box(1, 1, (line) => theme.bg('customMessageBg', line));
    box.addChild(new Text(theme.fg(error ? 'error' : 'customMessageText', text), 0, 0));

    return box;
  });

  pi.registerCommand('artifacts', {
    description:
      'Pick an artifact to open, copy, attach, or push; or: list [here], push [artifact_id] [target] [lifetime]',
    getArgumentCompletions: async (prefix) => {
      const words = prefix.trimStart().split(/\s+/);
      const [subcommand, ...args] = words;
      const typed = words.at(-1)!;
      const isPush = subcommand === 'push' || subcommand === 'publish';
      let candidates: string[] = [];

      if (args.length === 0) candidates = SUBCOMMANDS;
      else if (subcommand === 'list' && args.length === 1) candidates = ['here'];
      else if (isPush) {
        // Offer each kind of argument until one is given; a missing config just offers no target.
        const targets = await configuredTargets();
        const given = args.slice(0, -1);
        const hasLifetime = given.some((word) => LIFETIME_SHAPE.test(word));
        const hasTarget = given.some((word) => targets.includes(word));
        const hasId = given.some((word) => !LIFETIME_SHAPE.test(word) && !targets.includes(word) && !PUSH_FILLERS.includes(word));
        const ids = hasId ? [] : (await listArtifacts(storeDir)).map((meta) => meta.id);
        candidates = [...ids, ...(hasTarget ? [] : targets), ...(hasLifetime ? [] : SHARE_LIFETIMES)];
      }

      // The value replaces the whole argument text; a completed subcommand is followed by a space.
      const before = prefix.slice(0, prefix.length - typed.length);
      const after = args.length === 0 ? ' ' : '';
      const items: AutocompleteItem[] = candidates
        .filter((candidate) => candidate.startsWith(typed))
        .map((candidate) => ({ value: `${before}${candidate}${after}`, label: candidate }));

      return items.length > 0 ? items : null;
    },
    handler: async (args, ctx) => {
      const [subcommand, ...rest] = args.trim().split(/\s+/).filter(Boolean);

      if (subcommand === undefined) {
        await pick(ctx);
        return;
      }

      const isList = subcommand === 'list' && (rest.length === 0 || (rest.length === 1 && rest[0] === 'here'));
      if (isList) {
        await list(rest[0] === 'here', ctx);
        return;
      }

      if (subcommand === 'push' || subcommand === 'publish') {
        let parsed: ReturnType<typeof pushArguments>;
        try {
          parsed = pushArguments(rest, await configuredTargets(), ctx.sessionManager.getBranch());
        } catch (error) {
          show(errorMessage(error), true);
          return;
        }

        await push(parsed.id, parsed.target, parsed.lifetime, ctx);
        return;
      }

      ctx.ui.notify(USAGE, 'warning');
    },
  });

  pi.registerShortcut('ctrl+]', {
    description: "Reopen the session's latest artifact",
    handler: async (ctx) => {
      await reopenLatest(ctx);
    },
  });
}
