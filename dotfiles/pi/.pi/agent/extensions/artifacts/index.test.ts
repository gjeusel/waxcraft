import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type ExtensionToolContext,
  type Theme,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { getNativeClipboard } from '@earendil-works/pi-tui';
import artifactsExtension, { latestSessionArtifactId, pushArguments } from './index.ts';
import { listArtifacts, publishArtifact, readArtifact } from './store.ts';
import { handleRequest, type KVNamespace } from './worker/worker.ts';

async function harness(t: TestContext) {
  const workDir = await mkdtemp(join(tmpdir(), 'pi-artifacts-extension-test-'));
  const storeDir = join(workDir, '.pi', 'agent', 'artifacts');
  const sessionManager = SessionManager.create(workDir, join(workDir, 'sessions'));
  sessionManager.appendMessage({ role: 'user', content: 'Build an artifact', timestamp: Date.now() });

  type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
  const handlers = new Map<string, Handler>();
  const commands = new Map<string, Parameters<ExtensionAPI['registerCommand']>[1]>();
  const shortcuts = new Map<string, Parameters<ExtensionAPI['registerShortcut']>[1]>();
  const entryRenderers = new Map<string, Parameters<ExtensionAPI['registerEntryRenderer']>[1]>();
  const tools: ToolDefinition[] = [];
  const notifications: { message: string; level?: string }[] = [];
  const exec = t.mock.fn<ExtensionAPI['exec']>(async () => ({
    stdout: '', stderr: '', code: 0, killed: false, truncated: false,
  }));
  const select = t.mock.fn(async (_title: string, _options: string[]): Promise<string | undefined> => undefined);
  const ctx = {
    cwd: workDir,
    hasUI: false,
    sessionManager,
    ui: {
      select,
      notify: (message: string, level?: string) => notifications.push({ message, level }),
    },
  } as unknown as ExtensionCommandContext & ExtensionToolContext;
  const pi = {
    on: (name: string, handler: Handler) => handlers.set(name, handler),
    registerTool: (tool: ToolDefinition) => tools.push(tool),
    registerCommand: (name: string, command: Parameters<ExtensionAPI['registerCommand']>[1]) =>
      commands.set(name, command),
    registerShortcut: (name: string, shortcut: Parameters<ExtensionAPI['registerShortcut']>[1]) =>
      shortcuts.set(name, shortcut),
    registerEntryRenderer: (customType: string, renderer: Parameters<ExtensionAPI['registerEntryRenderer']>[1]) =>
      entryRenderers.set(customType, renderer),
    appendEntry: (customType: string, data: unknown) => sessionManager.appendCustomEntry(customType, data),
    sendMessage: (message: Parameters<ExtensionAPI['sendMessage']>[0]) =>
      sessionManager.appendCustomMessageEntry(message.customType, message.content, message.display, message.details),
    exec,
  } as unknown as ExtensionAPI;

  // Only factory initialization reads HOME; all asynchronous work uses the captured store path.
  const home = process.env.HOME;
  process.env.HOME = workDir;
  try {
    artifactsExtension(pi);
  } finally {
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
  }

  const emit = async (name: string) => { await handlers.get(name)?.({}, ctx); };
  t.after(async () => {
    try {
      await emit('session_shutdown');
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  const tool = tools.find((entry) => entry.name === 'publish_artifact')!;
  const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text } as Theme;

  return {
    workDir, storeDir, sessionManager, ctx, exec, select, notifications, emit,
    publish: (path: string, toolCallId = 'publish-call', extra: { share?: string; share_target?: string } = {}) =>
      tool.execute(toolCallId, { path, ...extra }, undefined, undefined, ctx),
    command: (args = '') => commands.get('artifacts')!.handler(args, ctx),
    complete: (prefix: string) => commands.get('artifacts')!.getArgumentCompletions!(prefix),
    /** The command outputs shown in the transcript, as rendered. */
    shown: () =>
      sessionManager
        .getEntries()
        .flatMap((entry) => (entry.type === 'custom' && entry.customType === 'artifacts-command' ? [entry] : []))
        .map((entry) =>
          entryRenderers.get(entry.customType)!(
            entry,
            { expanded: false, keyText: () => '', keyHint: (_keybinding, description) => description },
            theme,
          )!
            .render(200)
            .map((line) => line.slice(1).trimEnd())
            .join('\n')
            .trim(),
        ),
    reopen: async () => { await shortcuts.get('ctrl+]')!.handler(ctx); },
    render: (result: Awaited<ReturnType<ToolDefinition['execute']>>, isError = false) =>
      tool.renderResult!(result, { expanded: true, isPartial: false }, theme, {
        args: {}, toolCallId: 'publish-call', invalidate() {}, lastComponent: undefined, state: {},
        cwd: workDir, executionStarted: true, argsComplete: true, isPartial: false, expanded: true,
        showImages: false, isError, durationMs: undefined, outputPad: 0,
        keyText: () => '', keyHint: (_keybinding, description) => description,
      }).render(240).join('\n').trim(),
  };
}

for (const isError of [true, false]) {
  test(`renders result content without inventing success (isError=${isError})`, async (t) => {
    const h = await harness(t);
    const text = 'ENOENT: source file missing';
    const rendered = h.render({ content: [{ type: 'text', text }], details: undefined }, isError);

    assert.equal(rendered, text);
    assert.doesNotMatch(rendered, /✓|published/);
  });
}

test('an error result takes precedence over success-shaped details', async (t) => {
  const h = await harness(t);
  const rendered = h.render({
    content: [{ type: 'text', text: 'Publication blocked' }],
    details: { id: 'page', title: 'Page', url: 'http://127.0.0.1/page/', version: 1, created: true },
  }, true);

  assert.equal(rendered, 'Publication blocked');
});

test('/artifacts distinguishes identical titles, versions, and ages when attaching', async (t) => {
  const h = await harness(t);
  const now = new Date();
  for (const name of ['first.html', 'second.html']) {
    await writeFile(join(h.workDir, name), '<title>Report</title>');
    await publishArtifact(h.storeDir, { sourcePath: name, cwd: h.workDir, now });
  }
  const artifacts = await listArtifacts(h.storeDir);
  h.select.mock.mockImplementation(async (title, options) =>
    title === 'Artifacts' ? options[1] : 'Attach to session');

  await h.command();

  const labels = h.select.mock.calls[0].arguments[1];
  assert.equal(new Set(labels).size, 2);
  assert.ok(labels[1].endsWith(artifacts[1].id));
  assert.equal(latestSessionArtifactId(h.sessionManager.getBranch()), artifacts[1].id);
});

test('records nested publishes durably and follows the active branch rather than the global latest', async (t) => {
  const h = await harness(t);
  await writeFile(join(h.workDir, 'first.html'), '<title>First</title>');
  const first = await h.publish('first.html');
  const firstLeaf = h.sessionManager.appendMessage({
    role: 'toolResult', toolCallId: 'publish-call', toolName: 'publish_artifact',
    content: first.content, details: JSON.parse(JSON.stringify(first.details)),
    isError: false, timestamp: Date.now(),
  });
  const firstId = latestSessionArtifactId(h.sessionManager.getBranch())!;

  await writeFile(join(h.workDir, 'nested.html'), '<title>Nested</title>');
  await h.publish('nested.html', 'codemode-call/0');
  h.sessionManager.appendMessage({
    role: 'toolResult', toolCallId: 'codemode-call', toolName: 'codemode',
    content: [{ type: 'text', text: 'Published the nested artifact' }], isError: false, timestamp: Date.now(),
  });
  const nestedId = (await listArtifacts(h.storeDir)).find((meta) => meta.title === 'Nested')!.id;
  assert.equal(latestSessionArtifactId(h.sessionManager.getBranch()), nestedId);

  await writeFile(join(h.workDir, 'unrelated.html'), '<title>Another session</title>');
  await publishArtifact(h.storeDir, {
    sourcePath: 'unrelated.html', cwd: h.workDir, now: new Date(Date.now() + 60_000),
  });
  const restored = SessionManager.open(h.sessionManager.getSessionFile()!);
  assert.equal(latestSessionArtifactId(restored.getBranch()), nestedId);

  await h.reopen();
  assert.ok(h.exec.mock.calls.at(-1)!.arguments[1][0].endsWith(`/${nestedId}/`));

  h.sessionManager.branch(firstLeaf);
  await h.reopen();
  assert.equal(latestSessionArtifactId(h.sessionManager.getBranch()), firstId);
  assert.ok(h.exec.mock.calls.at(-1)!.arguments[1][0].endsWith(`/${firstId}/`));
});

test('a failed publish adds no artifact entry and renders the actual failure', async (t) => {
  const h = await harness(t);
  const before = h.sessionManager.getEntries();
  await assert.rejects(h.publish('missing.html'), (error: NodeJS.ErrnoException) => {
    assert.equal(error.code, 'ENOENT');
    assert.match(h.render({ content: [{ type: 'text', text: error.message }], details: undefined }, true), /ENOENT/);
    return true;
  });

  assert.deepEqual(h.sessionManager.getEntries(), before);
  assert.equal(h.exec.mock.callCount(), 0);
});

for (const failure of ['nonzero exit', 'rejected exec']) {
  test(`browser ${failure} returns publication success with a visible warning`, async (t) => {
    const h = await harness(t);
    h.ctx.hasUI = true;
    const autoOpen = process.env.PI_ARTIFACT_AUTO_OPEN;
    process.env.PI_ARTIFACT_AUTO_OPEN = '1';
    t.after(() => {
      if (autoOpen === undefined) delete process.env.PI_ARTIFACT_AUTO_OPEN;
      else process.env.PI_ARTIFACT_AUTO_OPEN = autoOpen;
    });
    h.exec.mock.mockImplementation(async () => {
      if (failure === 'rejected exec') throw new Error('Browser unavailable');
      return { stdout: '', stderr: 'Browser unavailable', code: 1, killed: false, truncated: false };
    });
    await writeFile(join(h.workDir, 'page.html'), '<title>Saved</title>');

    const result = await h.publish('page.html');

    assert.equal(h.exec.mock.callCount(), 1);
    const artifacts = await listArtifacts(h.storeDir);
    assert.equal(artifacts.length, 1);
    assert.equal(artifacts[0].version, 1);
    assert.equal(latestSessionArtifactId(h.sessionManager.getBranch()), artifacts[0].id);
    assert.match(await readFile(join(h.storeDir, artifacts[0].id, 'index.html'), 'utf8'), /Saved/);
    const rendered = h.render(result);
    assert.match(rendered, /✓ Saved new http:\/\/127\.0\.0\.1:/);
    assert.match(rendered, /Could not open browser/);
    assert.match(rendered, /Browser unavailable/);
    assert.match(result.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n'),
      /Warning: Could not open browser/);
    assert.equal(h.notifications.at(-1)!.level, 'warning');
  });
}

test('overlapping shortcuts share a server and shutdown closes the owned listener', async (t) => {
  const h = await harness(t);
  h.sessionManager.appendCustomMessageEntry('artifact', 'Attached', true, { id: 'page' });

  await Promise.all([h.reopen(), h.reopen()]);

  const urls = h.exec.mock.calls.map((call) => call.arguments[1][0]);
  assert.equal(urls.length, 2);
  assert.equal(urls[0], urls[1]);
  const identityUrl = new URL('/__pi_artifacts', urls[0]);
  assert.deepEqual(await (await fetch(identityUrl)).json(), { storeDir: h.storeDir });

  await h.emit('session_shutdown');
  await h.emit('session_shutdown');

  await assert.rejects(fetch(identityUrl, { signal: AbortSignal.timeout(1000) }));
  await assert.rejects(h.reopen(), /shutting down/);
  assert.equal(h.exec.mock.callCount(), 2);
});

test('failed server startup is shared and does not prevent a later retry', async (t) => {
  const h = await harness(t);
  h.sessionManager.appendCustomMessageEntry('artifact', 'Attached', true, { id: 'page' });
  const listen = t.mock.method(Server.prototype, 'listen', () => { throw new Error('Cannot listen'); });

  await Promise.all([
    assert.rejects(h.reopen(), /Cannot listen/),
    assert.rejects(h.reopen(), /Cannot listen/),
  ]);
  assert.equal(listen.mock.callCount(), 1);
  assert.equal(h.exec.mock.callCount(), 0);
  listen.mock.restore();

  await h.reopen();
  assert.equal(h.exec.mock.callCount(), 1);
});

test('shutdown drains in-flight startup and a later session can start again', async (t) => {
  const h = await harness(t);
  h.sessionManager.appendCustomMessageEntry('artifact', 'Attached', true, { id: 'page' });

  const opening = assert.rejects(h.reopen(), /shutting down/);
  await h.emit('session_shutdown');
  await opening;
  assert.equal(h.exec.mock.callCount(), 0);

  await h.emit('session_start');
  await h.reopen();
  assert.equal(h.exec.mock.callCount(), 1);
  const identityUrl = new URL('/__pi_artifacts', h.exec.mock.calls[0].arguments[1][0]);
  assert.deepEqual(await (await fetch(identityUrl)).json(), { storeDir: h.storeDir });

  await h.emit('session_shutdown');
  await assert.rejects(fetch(identityUrl, { signal: AbortSignal.timeout(1000) }));
});

test('a failed push keeps the local publish and reports a warning', async (t) => {
  const h = await harness(t);
  await writeFile(join(h.workDir, 'page.html'), '<title>Draft</title>');

  const result = await h.publish('page.html', 'publish-call', { share: 'default' });

  assert.equal((await listArtifacts(h.storeDir)).length, 1);
  assert.equal((result.details as { share?: unknown }).share, undefined);
  assert.match(h.render(result), /✓ Draft new[\s\S]*Could not share publicly: No share configuration: .*config\.json does not exist/);

  // Two targets, no UI to ask, no repository: the push is impossible, the publish still succeeds.
  await configureTargets(h.storeDir);
  const again = await h.publish('page.html', 'publish-call', { share: 'default' });
  assert.match(h.render(again), /✓ Draft v2[\s\S]*Could not share publicly: Cannot ask for a share target without a UI: name one of perso, work\./);
});

const PERSO = 'https://perso.example';
const WORK = 'https://share.example.com';

/** Two targets with their tokens in the store's configuration folder. */
async function configureTargets(storeDir: string, hosts: Record<string, string> = {}) {
  await mkdir(storeDir, { recursive: true });
  await writeFile(join(storeDir, 'config.json'), JSON.stringify({
    hosts, targets: { perso: { url: PERSO }, work: { url: WORK, lifetime: '90d' } },
  }));
  for (const name of ['perso', 'work']) {
    await mkdir(join(storeDir, 'targets', name), { recursive: true });
    await writeFile(join(storeDir, 'targets', name, 'token'), `token-${name}\n`);
  }
}

/** Route each target's requests to the real worker over its own in-memory KV, and stub the clipboard. */
function fakeShareBackend(t: TestContext) {
  const kv = () => {
    const values = new Map<string, string>();
    const namespace: KVNamespace = {
      get: async (key) => values.get(key) ?? null,
      // Pushes here use SHARE_TOKEN, which never records an owner.
      getWithMetadata: async (key) => ({ value: values.get(key) ?? null, metadata: null }),
      put: async (key, value) => {
        values.set(key, value);
      },
      delete: async (key) => {
        values.delete(key);
      },
      list: async ({ prefix }) => ({
        keys: [...values.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name })),
        list_complete: true,
      }),
    };

    return { values, namespace };
  };
  const kvs = { perso: kv(), work: kv() };
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const name = String(input).startsWith(PERSO) ? 'perso' : String(input).startsWith(WORK) ? 'work' : undefined;

    return name
      ? handleRequest(new Request(input, init), { ARTIFACTS: kvs[name].namespace, SHARE_TOKEN: `token-${name}` })
      : realFetch(input, init);
  });

  const clipboard = getNativeClipboard() as { setText(text: string): Promise<void> } | undefined;
  assert.ok(clipboard?.setText, 'tests stub the native clipboard, which macOS provides');

  return {
    perso: kvs.perso.values,
    work: kvs.work.values,
    setText: t.mock.method(clipboard, 'setText', async (_text: string) => {}),
  };
}

test('pushArguments tells the artifact id, the target and the lifetime apart by shape', () => {
  const entries = [
    { type: 'custom', customType: 'artifact-publish', data: { id: 'latest-0001' } },
  ] as unknown as Parameters<typeof pushArguments>[2];
  const targets = ['perso', 'work'];
  const parse = (...args: string[]) => pushArguments(args, targets, entries);

  assert.deepEqual(parse('page-0001'), { id: 'page-0001', target: undefined, lifetime: 'default' });
  assert.deepEqual(parse('7d'), { id: 'latest-0001', target: undefined, lifetime: '7d' });
  assert.deepEqual(parse('never', 'work', 'page-0001'), { id: 'page-0001', target: 'work', lifetime: 'never' });
  assert.deepEqual(parse('page-0001', 'default', 'perso'), { id: 'page-0001', target: 'perso', lifetime: 'default' });
  assert.deepEqual(parse('on', 'perso', 'for', '7d'), { id: 'latest-0001', target: 'perso', lifetime: '7d' });
  assert.deepEqual(parse(), { id: 'latest-0001', target: undefined, lifetime: 'default' });
  assert.deepEqual(pushArguments(['work'], [], entries), { id: 'work', target: undefined, lifetime: 'default' },
    'without the target configured, the word is an id');

  assert.throws(() => pushArguments([], [], []), /No artifact in this session yet/);
  assert.throws(() => pushArguments(['3d', 'work'], targets, []), /No artifact in this session yet/);
  const usage = /Usage: \/artifacts \[list \[here\] \| push \[artifact_id\] \[target\] \[lifetime\]\]/;
  assert.throws(() => parse('a-0001', 'b-0002'), usage);
  assert.throws(() => parse('1d', '2d'), usage);
  assert.throws(() => parse('perso', 'work'), usage);
});

test('/artifacts push uses the host rule, shows both links, and copies the public one', async (t) => {
  const h = await harness(t);
  const backend = fakeShareBackend(t);
  await configureTargets(h.storeDir, { 'gitlab.com': 'work' });
  h.exec.mock.mockImplementation(async (command, args, options) => {
    const isOrigin = command === 'git' && args.join(' ') === 'remote get-url origin' && options?.cwd === h.workDir;

    return { stdout: isOrigin ? 'git@gitlab.com:group/project.git\n' : '', stderr: '', code: 0, killed: false, truncated: false };
  });
  await writeFile(join(h.workDir, 'page.html'), '<title>Pushed page</title><p>v1</p>');
  await h.publish('page.html');
  const [{ id }] = await listArtifacts(h.storeDir);

  await h.command('push 7d');

  const [share] = (await readArtifact(h.storeDir, id))!.shares;
  assert.equal(share.target, 'work', 'the origin of the artifact cwd picks the target');
  assert.equal(backend.work.get(share.id), share.hash);
  assert.deepEqual(backend.setText.mock.calls.map((call) => call.arguments[0]), [share.url]);
  const shown = h.shown();
  assert.equal(shown.length, 1);
  const expiry = share.expiresAt!.slice(0, 16).replace('T', ' ');
  assert.equal(shown[0], [
    `Pushed "Pushed page" (${id}, v1) to work, expires ${expiry} UTC:`,
    `  ${WORK}/${share.id}/`,
    `  this version: ${WORK}/${share.id}/${share.hash}/`,
    'Public link copied.',
  ].join('\n'));
  assert.ok(Date.parse(share.expiresAt!) - Date.now() > 6.9 * 86_400_000);

  await h.command(`publish on perso ${id} for never`);
  const shares = (await readArtifact(h.storeDir, id))!.shares;
  assert.deepEqual(shares.map((entry) => [entry.target, entry.expiresAt]), [['perso', null], ['work', share.expiresAt]],
    '`publish` is an alias of `push`, and a named target adds a second share');
  assert.match(h.shown()[1], /^Pushed "Pushed page" \(.*\) to perso, never expires:\n  https:\/\/perso\.example\//);
  assert.equal(
    h.sessionManager.buildSessionContext().messages.some((message) => JSON.stringify(message).includes(share.url)),
    false,
    'the output stays out of the model context',
  );

  // Two active shares: a push without a target asks which one; without a UI it fails with the list.
  await h.command(`push ${id} 1d`);
  assert.match(h.shown()[2], /Cannot ask for a share target without a UI: name one of perso, work\./);
  h.ctx.hasUI = true;
  h.select.mock.mockImplementation(async (title, options) => (title === 'Share target' ? options[1] : undefined));
  await h.command(`push ${id} 1d`);
  assert.deepEqual(h.select.mock.calls.at(-1)!.arguments, ['Share target', ['perso', 'work']]);
  assert.match(h.shown()[3], /\) to work, expires /);
});

test('the publish tool pushes to the named target, else the single active share', async (t) => {
  const h = await harness(t);
  fakeShareBackend(t);
  await configureTargets(h.storeDir);
  await writeFile(join(h.workDir, 'page.html'), '<title>Tool page</title>');

  const first = await h.publish('page.html', 'publish-call', { share: 'default', share_target: 'perso' });
  const firstShare = (first.details as { share: { target: string; url: string } }).share;
  assert.equal(firstShare.target, 'perso');
  assert.match(first.content.map((part) => (part.type === 'text' ? part.text : '')).join(''),
    /Public link on perso \(anyone with it can read\): https:\/\/perso\.example\//);
  assert.match(h.render(first), /public on perso https:\/\/perso\.example\//);

  const second = await h.publish('page.html', 'publish-call', { share: '1d' });
  assert.equal((second.details as { share: { target: string } }).share.target, 'perso');

  const unknown = await h.publish('page.html', 'publish-call', { share: '1d', share_target: 'nope' });
  assert.match(h.render(unknown), /Could not share publicly: Unknown share target "nope"/);
});

test('/artifacts push shows failures instead of throwing', async (t) => {
  const h = await harness(t);
  const backend = fakeShareBackend(t);

  await h.command('push');
  await h.command('push nope-0000 1d');

  await writeFile(join(h.workDir, 'page.html'), '<title>Page</title>');
  await h.publish('page.html');
  await h.command('push');
  await configureTargets(h.storeDir);
  await h.command('push perso 0m');
  await writeFile(join(h.storeDir, 'targets', 'perso', 'token'), 'wrong');
  await h.command('push perso');
  await rm(join(h.storeDir, 'targets', 'work', 'token'));
  await h.command('push work');
  await h.command('push perso work');

  const [{ id }] = await listArtifacts(h.storeDir);
  const configFile = join(h.storeDir, 'config.json');
  const hint = 'see "Sharing artifacts" in dotfiles/pi/README.md (waxcraft)';
  // Rendering wraps long lines at a space.
  assert.deepEqual(h.shown().map((text) => text.replace(/\n/g, ' ')), [
    'No artifact in this session yet: name one, as in /artifacts push <artifact_id>.',
    'Could not push "nope-0000": Unknown artifact id "nope-0000".',
    `Could not push "${id}": No share configuration: ${configFile} does not exist; ${hint}.`,
    `Could not push "${id}": Invalid share lifetime "0m": use "<n>d", "<n>h", "<n>m" (at least 1m), or "never".`,
    `Could not push "${id}": Push failed: HTTP 401 Unauthorized`,
    `Could not push "${id}": No upload token for share target "work": ${join(h.storeDir, 'targets', 'work', 'token')} is missing or empty; ${hint}.`,
    'Usage: /artifacts [list [here] | push [artifact_id] [target] [lifetime]]',
  ]);
  assert.equal(backend.setText.mock.callCount(), 0);
  assert.deepEqual((await readArtifact(h.storeDir, id))!.shares, []);
});

test('/artifacts list shows one line per active share, with its target and changes since push', async (t) => {
  const h = await harness(t);
  fakeShareBackend(t);
  await configureTargets(h.storeDir);
  const now = Date.now();
  const elsewhere = join(h.workDir, 'a-rather-long-project-directory-name', 'nested');
  await writeFile(join(h.workDir, 'kept.html'), '<p>kept</p>');
  await writeFile(join(h.workDir, 'changed.html'), '<p>v1</p>');
  await writeFile(join(h.workDir, 'other.html'), '<p>other</p>');

  const kept = await publishArtifact(h.storeDir, {
    sourcePath: 'kept.html', cwd: h.workDir, title: 'Kept', sessionId: '019fc6c3-2399-7e3e-aeb5-a07d4057f8a1',
    now: new Date(now - 3 * 3_600_000),
  });
  const changed = await publishArtifact(h.storeDir, {
    sourcePath: 'changed.html', cwd: h.workDir, title: 'A title long enough to be cut in the table',
    now: new Date(now - 2 * 86_400_000),
  });
  const other = await publishArtifact(h.storeDir, {
    sourcePath: join(h.workDir, 'other.html'), cwd: elsewhere, title: 'Other', now: new Date(now - 5 * 60_000),
  });
  await h.command(`push ${kept.meta.id} perso 7d`);
  await h.command(`push ${kept.meta.id} work`);
  await h.command(`push ${changed.meta.id} work never`);
  await writeFile(join(h.workDir, 'changed.html'), '<p>v2</p>');
  await publishArtifact(h.storeDir, { sourcePath: 'changed.html', cwd: h.workDir, now: new Date(now - 86_400_000) });
  const shares = Object.fromEntries((await listArtifacts(h.storeDir)).map((meta) => [meta.id, meta.shares]));

  await h.command('list');
  await h.command('list here');

  const [all, here] = h.shown().slice(3);
  const lines = all.split('\n');
  const expiry = (iso: string | null) => `expires ${iso!.slice(0, 16).replace('T', ' ')} UTC`;
  const [keptPerso, keptWork] = shares[kept.meta.id];
  assert.equal(lines[0], '3 artifacts, most recent first:');
  assert.match(lines[1], /^title +id +ver +updated +cwd +session$/);
  assert.match(lines[2], new RegExp(`^Other +${other.meta.id} +v1 +5m ago +…[^ ]*/nested$`), 'the cwd keeps its end');
  assert.match(lines[3], new RegExp(`^Kept +${kept.meta.id} +v1 +3h ago +[^ ]+ +019fc6c3-2399$`));
  assert.equal(lines[4], `  ↳ perso ${keptPerso.url} (${expiry(keptPerso.expiresAt)})`);
  assert.equal(lines[5], `  ↳ work ${keptWork.url} (${expiry(keptWork.expiresAt)})`);
  assert.ok(Date.parse(keptWork.expiresAt!) - now > 89 * 86_400_000, 'the target default lifetime');
  assert.match(lines[6], new RegExp(`^A title long enough to be c… +${changed.meta.id} +v2 +1d ago `));
  assert.equal(lines[7], `  ↳ work ${shares[changed.meta.id][0].url} (never expires, changed since push)`);
  assert.equal(lines.length, 8);
  const columns = lines.slice(1).filter((line) => !line.startsWith('  ↳')).map((line) => line.indexOf(' v'));
  assert.equal(new Set(columns).size, 1, 'the version column is aligned');

  assert.match(here, new RegExp(`^2 artifacts published from ${h.workDir}, most recent first:\n`));
  assert.doesNotMatch(here, new RegExp(other.meta.id));
});

test('the picker asks which share to copy or stop when there are several', async (t) => {
  const h = await harness(t);
  const backend = fakeShareBackend(t);
  await configureTargets(h.storeDir);
  await writeFile(join(h.workDir, 'page.html'), '<title>Page</title>');
  const { meta } = await publishArtifact(h.storeDir, { sourcePath: 'page.html', cwd: h.workDir });
  await h.command(`push ${meta.id} perso`);
  await h.command(`push ${meta.id} work`);
  h.ctx.hasUI = true;

  const answers = (action: string) =>
    h.select.mock.mockImplementation(async (title, options) =>
      title === 'Artifacts' ? options[0] : title === 'Share target' ? 'work' : action);

  answers('Copy public link');
  await h.command();
  const [, work] = (await readArtifact(h.storeDir, meta.id))!.shares;
  assert.equal(backend.setText.mock.calls.at(-1)!.arguments[0], work.url);
  assert.match(h.select.mock.calls[0].arguments[1][0], / · perso · work · /);

  answers('Stop sharing');
  await h.command();
  assert.deepEqual((await readArtifact(h.storeDir, meta.id))!.shares.map((share) => share.target), ['perso']);
  assert.equal(backend.work.size, 0);
  assert.match(h.notifications.at(-1)!.message, /Stopped sharing "Page" on work/);
});

test('/artifacts completes subcommands and push arguments, and rejects unknown ones', async (t) => {
  const h = await harness(t);
  await writeFile(join(h.workDir, 'page.html'), '<title>Page</title>');
  const { meta } = await publishArtifact(h.storeDir, { sourcePath: 'page.html', cwd: h.workDir });
  await configureTargets(h.storeDir);

  assert.deepEqual((await h.complete(''))!.map((item) => item.value), ['list ', 'push ']);
  assert.deepEqual((await h.complete('pu'))!.map((item) => item.value), ['push ']);
  assert.deepEqual((await h.complete('list h'))!.map((item) => item.value), ['list here']);
  assert.deepEqual((await h.complete('push pa'))!.map((item) => item.value), [`push ${meta.id}`]);
  assert.deepEqual((await h.complete('push pe'))!.map((item) => item.value), ['push perso']);
  assert.deepEqual((await h.complete(`push ${meta.id} n`))!.map((item) => item.value), [`push ${meta.id} never`]);
  assert.deepEqual((await h.complete(`push 7d ${meta.id} `))!.map((item) => item.value), [
    `push 7d ${meta.id} perso`, `push 7d ${meta.id} work`,
  ]);
  assert.deepEqual((await h.complete(`push ${meta.id} 7d `))!.map((item) => item.label), ['perso', 'work'],
    'an id and a lifetime are no longer offered once given');
  assert.deepEqual((await h.complete('push work 7d '))!.map((item) => item.value), [`push work 7d ${meta.id}`]);

  await h.command('share');
  await h.command('list there');
  assert.deepEqual(h.notifications.map((n) => n.message), [
    'Usage: /artifacts [list [here] | push [artifact_id] [target] [lifetime]]',
    'Usage: /artifacts [list [here] | push [artifact_id] [target] [lifetime]]',
  ]);
  assert.deepEqual(h.shown(), []);
});
