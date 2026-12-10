import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { failure, LONG_TIMEOUT_MS, run, runOrThrow, type RunOptions, type RunResult } from './exec.ts';
import { linkedWorktrees } from './repo.ts';

export const REX_SESSION = 'ai-agents';

// A host's first request after a pause can outlast rex's default 10 s while its connection wakes.
const HOST_REQUEST_TIMEOUT_MS = 30_000;

/**
 * The arguments of a rex command on a host, a label of `rex hosts`, or on this machine without one.
 * The global `--timeout` (10 s by default) bounds each request: a long step raises it.
 */
export function rexArgs(host: string | undefined, args: string[], timeoutMs?: number): string[] {
  const global = [...(host ? ['-S', host] : []), ...(timeoutMs ? ['--timeout', `${Math.ceil(timeoutMs / 1000)}s`] : [])];

  return [...global, ...args];
}

// A run's own timeout raises rex's request timeout too.
function rex(host: string | undefined, args: string[], options?: RunOptions): Promise<RunResult> {
  return run('rex', rexArgs(host, args, options?.timeoutMs), options);
}

function rexOrThrow(host: string | undefined, args: string[], options?: RunOptions): Promise<string> {
  return runOrThrow('rex', rexArgs(host, args, options?.timeoutMs), options);
}

/** What a fired agent's Rex tab says of it: the tab's label is its branch, marked once it settles. */
export type TabState = 'working' | 'done' | 'failed';

const TAB_MARKS: Record<TabState, string> = { working: '', done: '✓ ', failed: '⚠ ' };

export interface Tab {
  windowId: string;
  branch: string;
  state: TabState;
}

export interface Pane {
  sessionId: string;
  windowId: string;
  blockId: string;
}

interface RexWindow {
  windowId: string;
  label: string;
  blocks: { blockId: string; label: string }[];
}

export function tabLabel(branch: string, state: TabState): string {
  return TAB_MARKS[state] + branch;
}

export function parseTabLabel(label: string): { branch: string; state: TabState } {
  for (const state of ['done', 'failed'] as const) {
    if (label.startsWith(TAB_MARKS[state])) return { branch: label.slice(TAB_MARKS[state].length), state };
  }

  return { branch: label, state: 'working' };
}

/** The tabs of a Rex session (a label or an id), with their panes; none when it does not exist. */
async function listWindows(session: string, host?: string, timeoutMs?: number): Promise<{ sessionId?: string; windows: RexWindow[] }> {
  const listing = await rex(host, ['window', 'ls', '-s', session, '--json'], { timeoutMs });
  if (listing.code !== 0) return { windows: [] };

  const { session_id, windows = [] } = JSON.parse(listing.stdout) as {
    session_id: string;
    windows?: { window_id: string; label: string; layers?: { blocks: { block_id: string; label: string }[] }[] }[];
  };

  return {
    sessionId: session_id,
    windows: windows.map((window) => ({
      windowId: window.window_id,
      label: window.label,
      blocks: (window.layers ?? []).flatMap((layer) => layer.blocks).map((block) => ({ blockId: block.block_id, label: block.label })),
    })),
  };
}

/**
 * The Rex session and block of this process's pane, if any. Recent Rex versions export only
 * `REX_BLOCK`, not `REX_SESSION`: the session is then looked up from the block.
 */
export async function ownPane(): Promise<{ session: string; block: string } | undefined> {
  const { REX_SESSION: session, REX_BLOCK: block } = process.env;
  if (!block) return undefined;
  if (session) return { session, block };

  const inspected = await run('rex', ['block', 'inspect', block, '--json']);
  if (inspected.code !== 0) return undefined;

  const { session_id } = JSON.parse(inspected.stdout) as { session_id?: string };

  return session_id ? { session: session_id, block } : undefined;
}

export async function rexSessionExists(host?: string): Promise<boolean> {
  const { sessions } = JSON.parse(await rexOrThrow(host, ['ls', '--json'], { timeoutMs: host ? HOST_REQUEST_TIMEOUT_MS : undefined })) as { sessions: { label: string }[] };

  return sessions.some((session) => session.label === REX_SESSION);
}

/** The tabs of the Rex session of fired agents; none when that session does not exist. */
export async function listTabs(host?: string, timeoutMs?: number): Promise<{ sessionId?: string; tabs: Tab[] }> {
  const { sessionId, windows } = await listWindows(REX_SESSION, host, timeoutMs);

  return { sessionId, tabs: windows.map((window) => ({ windowId: window.windowId, ...parseTabLabel(window.label) })) };
}

/** The pane of a Rex session (a label or an id) that `matches`, with the tab holding it. */
export async function findPane(
  session: string,
  matches: (block: { blockId: string; label: string }) => boolean,
  host?: string,
): Promise<Pane | undefined> {
  const { sessionId, windows } = await listWindows(session, host);
  for (const window of windows) {
    const block = window.blocks.find(matches);
    if (block && sessionId) return { sessionId, windowId: window.windowId, blockId: block.blockId };
  }

  return undefined;
}

/**
 * A tab and pane named after the branch: Go to Anything finds the agent by either. Returns the tab's
 * window and its pane.
 */
export async function openRexTab(
  label: string,
  cwd: string,
  command: string[],
  sessionExists: boolean,
  host?: string,
): Promise<{ window: string; block: string }> {
  const options = ['-c', cwd, '--keep-open', '--json', '--', ...command];

  // `rex new` leaves the app's view alone; `window new` needs --focus=false for that.
  let created: { window_id: string; block_ids: string[] };
  if (sessionExists) {
    created = JSON.parse(await rexOrThrow(host, ['window', 'new', '-s', REX_SESSION, label, '--focus=false', ...options]));
  } else {
    created = JSON.parse(await rexOrThrow(host, ['new', REX_SESSION, '--window', label, ...options])).initial_windows[0];
  }
  const tab = { window: created.window_id, block: created.block_ids[0] };
  await rexOrThrow(host, ['block', 'rename', '-s', REX_SESSION, tab.block, label]);

  return tab;
}

export function closeTabs(windowIds: string[], host?: string): Promise<unknown> {
  return windowIds.length > 0 ? rex(host, ['window', 'close', '-s', REX_SESSION, ...windowIds]) : Promise.resolve();
}

interface RexClient {
  client_id: string;
  info?: { kind?: string; label?: string } | null;
}

async function listClients(host?: string): Promise<RexClient[]> {
  const listing = await rex(host, ['client', 'ls', '--json']);
  if (listing.code !== 0) return [];

  return (JSON.parse(listing.stdout) as { clients?: RexClient[] }).clients ?? [];
}

/**
 * Show a tab of a Rex session in the app. Returns whether the app shows it. The app of this machine
 * is also a client of each host it connects to, under the same label: a host's session is shown
 * through that client, as several machines' apps may be connected to the host.
 */
async function showInApp(sessionId: string, windowId: string, host?: string): Promise<boolean> {
  const app = (await listClients()).find((client) => client.info?.kind === 'app');
  const target = host ? (await listClients(host)).find((client) => client.info?.kind === 'app' && client.info.label === app?.info?.label) : app;
  if (!app || !target) return false;

  const shown = await rex(host, ['-C', target.client_id, 'do', 'session.select', `session_id=${sessionId}`, `window_id=${windowId}`]);

  return shown.code === 0;
}

/**
 * Make a tab the active one of the Rex session, then show that session in the app, which the app
 * accepts only with its Remote Control setting on. Returns whether the app shows it.
 */
export async function jumpToTab(sessionId: string, windowId: string, host?: string): Promise<boolean> {
  await rexOrThrow(host, ['focus', '-s', REX_SESSION, windowId]);

  return showInApp(sessionId, windowId, host);
}

/** Focus a pane, then show its tab in the app. Returns whether the app shows it. */
export async function focusPane(pane: Pane, host?: string): Promise<boolean> {
  await rexOrThrow(host, ['focus', '-s', pane.sessionId, pane.blockId]);

  return showInApp(pane.sessionId, pane.windowId, host);
}

/** The Rex tab of the fired agents' session holding a pane. */
export async function tabOfPane(blockId: string): Promise<string | undefined> {
  const { windows } = await listWindows(REX_SESSION);

  return windows.find((window) => window.blocks.some((block) => block.blockId === blockId))?.windowId;
}

/** Whether the program of a pane has exited, as a pane kept open after it does tells. */
export async function paneExited(blockId: string, host?: string): Promise<boolean> {
  const waited = await rex(host, ['wait', blockId, '--for', '1s', '--json']);

  return /"exit_code"/.test(waited.stdout);
}

/** The last lines a pane shows. */
export async function paneTail(blockId: string, lines = 30, host?: string): Promise<string> {
  const screen = await rex(host, ['capture', '-s', REX_SESSION, '-b', blockId, '--trim', '--unwrap'], { timeoutMs: host ? HOST_REQUEST_TIMEOUT_MS : undefined });

  return screen.stdout.trim().split('\n').slice(-lines).join('\n');
}

/**
 * The command of a fired agent's tab on a host: Rex runs it through the login shell's environment,
 * which holds the host's exports, so no interactive shell wraps it. `--approve` answers pi's
 * project trust question, which nobody is there to answer: the worktree is of a checkout whose
 * origin the fire checked against the user's own repository.
 */
export function hostPiCommand(sessionFile: string, model: string, thinking: string, brief: string): string[] {
  return ['nice', '-n', '10', 'pi', '--approve', '--fork', sessionFile, '--model', model, '--thinking', thinking, '--', brief];
}

/** The labels of the hosts this machine connects to (`rex hosts`). */
export async function listHosts(): Promise<string[]> {
  const { hosts = [] } = JSON.parse(await runOrThrow('rex', ['hosts', '--json'])) as { hosts?: { host: { label: string } }[] };

  return hosts.map(({ host }) => host.label);
}

/**
 * Run a shell script on a host, in a Rex session of its own that is killed afterwards. Its output
 * goes to files there, copied back with `rex cp`, since a terminal capture wraps and reflows lines;
 * `args` reach the script as `$1`… unquoted by any shell. Returns the script's exit status.
 */
export async function runOnHost(host: string, script: string, args: string[] = [], options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<RunResult> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const id = `fire-${randomUUID().slice(0, 8)}`;
  const dir = `/tmp/${id}`;
  // The output files are written by the wrapper, so that the script stays a plain one. It also
  // removes those of earlier runs whose cleanup did not reach the host.
  const stale = `find /tmp -maxdepth 1 -name 'fire-*' -mmin +60 -exec rm -rf {} + 2>/dev/null`;
  const wrapper = `${stale}; mkdir -p ${dir} && cd && { ${script}\n} > ${dir}/out 2> ${dir}/err < /dev/null`;
  const local = mkdtempSync(join(tmpdir(), 'fire-host-'));

  try {
    const created = await rexOrThrow(host, ['new', id, '--keep-open', '--json', '--', 'sh', '-c', wrapper, 'sh', ...args], {
      timeoutMs: HOST_REQUEST_TIMEOUT_MS,
      signal: options.signal,
    });
    const block = (JSON.parse(created) as { initial_windows: { block_ids: string[] }[] }).initial_windows[0].block_ids[0];

    const waited = await rex(host, ['wait', block, '--for', `${Math.ceil(timeoutMs / 1000)}s`, '--json'], { timeoutMs: timeoutMs + 15_000, signal: options.signal });
    const exit = /^\{.*\}$/m.exec(waited.stdout)?.[0];
    if (!exit) return { code: 1, stdout: '', stderr: (waited.stderr.trim() || waited.stdout.trim()), killed: `timeout, its limit being ${timeoutMs / 1000}s` };

    await rexOrThrow(host, ['cp', `:${dir}/out`, `:${dir}/err`, `${local}/`], { timeoutMs });

    return {
      code: (JSON.parse(exit) as { exit_code: number }).exit_code,
      stdout: readFileSync(join(local, 'out'), 'utf8'),
      stderr: readFileSync(join(local, 'err'), 'utf8'),
    };
  } finally {
    rmSync(local, { recursive: true, force: true });
    // In the session the script ran in, then killed with it: nothing stays on the host.
    await rex(host, ['run', '-s', id, '--focus=false', '--wait', '--shell=none', '--', 'rm', '-rf', dir], { timeoutMs: HOST_REQUEST_TIMEOUT_MS }).catch(() => undefined);
    await rex(host, ['kill', id]).catch(() => undefined);
  }
}

export async function runOnHostOrThrow(host: string, script: string, args: string[] = [], options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<string> {
  const result = await runOnHost(host, script, args, options);
  if (result.code !== 0) throw failure(`(on ${host})`, [script.trim().split('\n')[0], '…'], result);

  return result.stdout;
}

/** Copy a file of this machine to a path on a host, relative to its home unless absolute. */
export async function copyToHost(host: string, file: string, destination: string): Promise<void> {
  await rexOrThrow(host, ['cp', file, `:${destination}`], { timeoutMs: LONG_TIMEOUT_MS });
}

// pi's chrome at the bottom of its pane: a working line while it runs, then the editor between two
// rules, then its footer, which shows token counts (`↑16k`) once a turn ran, or once it resumed one.
const WORKING_LINE = /^── \S+ Working/;
const RULE_LINE = /^─{3}/;
const USAGE = /↑\d/;

// The lines pi's chrome takes below a working line, or below the editor's top rule.
const CHROME_LINES = 8;

/**
 * Where a pi on a host is at, from what its pane shows, its session not being on this machine: its
 * state, and the last paragraph above its chrome. `idle`: pi is up and has run no turn yet;
 * `exited`: no pi chrome, pi is not started yet or has exited.
 */
export function readPane(screen: string): { state: TabState | 'idle' | 'exited'; excerpt?: string } {
  const lines = screen.trimEnd().split('\n');
  const rules = lines.flatMap((line, index) => (RULE_LINE.test(line) ? [index] : []));
  const lastRule = rules.at(-1);
  if (lastRule === undefined || lines.length - lastRule > 4) {
    return { state: 'exited', excerpt: lines.filter((line) => line.trim()).slice(-3).join(' ').trim() || undefined };
  }

  // The editor sits between two rules, the working line above them; pi draws one rule only at times.
  let working = -1;
  for (let index = lines.length - 1; index >= Math.max(0, lastRule - CHROME_LINES); index -= 1) {
    if (WORKING_LINE.test(lines[index])) working = index;
  }
  const editorTop = rules.length >= 2 && lastRule - rules[rules.length - 2] <= 4 ? rules[rules.length - 2] : lastRule;
  const chromeStart = working >= 0 ? working : editorTop;

  const above = lines.slice(0, chromeStart).map((line) => line.trim());
  while (above.length > 0 && (above.at(-1) === '' || RULE_LINE.test(above.at(-1) as string))) above.pop();
  // A paragraph ends at a blank line or a rule, as around pi's notices.
  let start = above.length - 1;
  while (start >= 0 && above[start] !== '' && !RULE_LINE.test(above[start])) start -= 1;
  const excerpt = above.slice(start + 1).join(' ').trim() || undefined;

  if (working >= 0) return { state: 'working', excerpt };
  if (!lines.slice(lastRule).some((line) => USAGE.test(line))) return { state: 'idle', excerpt };

  return { state: excerpt?.startsWith('Error:') ? 'failed' : 'done', excerpt };
}

/** What `fire` needs to know of a host before it creates anything for it. */
export interface HostProbe {
  home: string;
  /** The tools fire's steps call there; absent when missing. */
  tools: { pi?: string; wt?: string; pitot?: string };
  /** The glab skill's script there, the agent's way to publish its MR. */
  glabTask?: string;
  glabSignedIn: boolean;
  hasPitotSkill: boolean;
  /** The origin of `~/src/<repo>` there, when it is cloned. */
  origin?: string;
  /** The models pi lists there, as "provider/modelId". */
  models: string[];
}

// $1: the repository's name. One `key=value` line per fact, then the models.
const PROBE_SCRIPT = `
printf 'home=%s\\n' "$HOME"
for tool in pi wt pitot; do printf '%s=%s\\n' "$tool" "$(command -v "$tool")"; done
glab_task="$HOME/.agents/skills/glab/scripts/glab_task.py"
[ -f "$glab_task" ] && printf 'glabTask=%s\\n' "$glab_task"
glab auth status >/dev/null 2>&1 && echo glabSignedIn=yes
[ -f "$HOME/.agents/skills/pitot/SKILL.md" ] && echo pitotSkill=yes
[ -d "$HOME/src/$1/.git" ] && printf 'origin=%s\\n' "$(git -C "$HOME/src/$1" remote get-url origin)"
echo models:
pi --list-models 2>/dev/null | awk 'NR > 1 { print $1 "/" $2 }'
`;

export function parseHostProbe(output: string): HostProbe {
  const [facts, models = ''] = output.split(/^models:$/m);
  const values = new Map(
    facts
      .split('\n')
      .filter((line) => line.includes('='))
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1).trim()]),
  );
  const value = (key: string) => values.get(key) || undefined;

  const home = value('home');
  if (!home) throw new Error(`unexpected probe output:\n${output.slice(0, 500)}`);

  return {
    home,
    tools: { pi: value('pi'), wt: value('wt'), pitot: value('pitot') },
    glabTask: value('glabTask'),
    glabSignedIn: value('glabSignedIn') === 'yes',
    hasPitotSkill: value('pitotSkill') === 'yes',
    origin: value('origin'),
    models: models.split('\n').map((line) => line.trim()).filter((line) => /^[^/\s]+\/\S+$/.test(line)),
  };
}

/** Probe a host for a fire into the repository `repo`: also tells whether it answers. */
export async function probeHost(host: string, repo: string, signal?: AbortSignal): Promise<HostProbe> {
  return parseHostProbe(await runOnHostOrThrow(host, PROBE_SCRIPT, [repo], { signal }));
}

// $1: the repository, $2: the branch, $3: the origin to clone from when missing, $4: the directory
// of fired sessions. Exits 3 when the branch already has a worktree, else prints wt's status then
// the worktrees; wt's output goes to stderr.
const WORKTREE_SCRIPT = `
set -e
[ -d "$1/.git" ] || git clone --quiet "$3" "$1"
git -C "$1" fetch --quiet --prune origin
existing=$(git -C "$1" worktree list --porcelain | awk -v ref="branch refs/heads/$2" '/^worktree / { path = substr($0, 10) } $0 == ref { print path }')
[ -z "$existing" ] || { echo "$existing" >&2; exit 3; }
mkdir -p "$4"
set +e
wt -C "$1" switch "$2" --no-cd --yes >&2
echo "wt=$?"
git -C "$1" worktree list --porcelain
`;

/**
 * Clone the repository on the host when missing, then create the worktree of the branch where the
 * host's own Worktrunk configuration puts it. A failing pre-start hook leaves the worktree, as here.
 */
export async function createHostWorktree(
  host: string,
  repo: string,
  branch: string,
  originUrl: string,
  firedDir: string,
  signal?: AbortSignal,
): Promise<{ worktree: string; setupFailure?: string }> {
  const result = await runOnHost(host, WORKTREE_SCRIPT, [repo, branch, originUrl, firedDir], { timeoutMs: LONG_TIMEOUT_MS, signal });
  if (result.code === 3) throw new Error(`${branch} already has a worktree on ${host}, ${result.stderr.trim()}: remove it there with \`wt -C ${repo} remove ${branch}\``);
  if (result.code !== 0) throw failure(`(on ${host}) worktree of ${branch} in`, [repo], result);

  const wtStatus = Number(/^wt=(\d+)$/m.exec(result.stdout)?.[1] ?? 1);
  const porcelain = result.stdout.replace(/^wt=\d+\n/m, '');
  const worktree = porcelain.split('\n\n').find((block) => block.split('\n').includes(`branch refs/heads/${branch}`))?.match(/^worktree (.+)$/m)?.[1];
  if (!worktree) throw new Error(`\`wt switch ${branch}\` created no worktree on ${host}:\n${result.stderr.trim().slice(-2000)}`);

  return { worktree, setupFailure: wtStatus === 0 ? undefined : result.stderr.trim().slice(-2000) };
}

/** Remove what a fire created on a host for an agent that did not start: its worktree and files. */
export async function removeHostWorktree(host: string, repo: string, worktree: string, paths: string[]): Promise<void> {
  await runOnHost(host, 'git -C "$1" worktree remove --force "$2"; shift 2; rm -rf "$@"', [repo, worktree, ...paths]).catch(() => undefined);
}

/** What a host tells of its fired agents, in one script: see `hostFiredWorktrees`. */
export interface HostListing {
  home: string;
  /** The sessions copied there by a fire, with the worktree each was forked into, its `cwd`. */
  copies: { sessionFile: string; worktree: string }[];
  /** The checkouts of `~/src` there, with their origin and linked worktrees. */
  repos: { path: string; origin: string; worktrees: { path: string; branch?: string }[] }[];
  tabs: Tab[];
}

// $1: the directory of copied sessions, under the home. A section per copied session (its header
// line), per checkout of ~/src (its origin, then its worktrees), then the tabs of the agents' session:
// none without that session, `unreadable` when it exists and its tabs cannot be listed.
const HOST_LISTING_SCRIPT = `
printf 'home=%s\\n' "$HOME"
for file in "$HOME/$1"/*.jsonl; do
  [ -f "$file" ] || continue
  printf '== copy %s\\n' "$file"
  head -n 1 "$file"
  echo
done
for repo in "$HOME"/src/*; do
  [ -d "$repo/.git" ] || continue
  printf '== repo %s\\n' "$repo"
  git -C "$repo" remote get-url origin 2>/dev/null || echo
  git -C "$repo" worktree list --porcelain
done
echo '== tabs'
rex window ls -s ${REX_SESSION} --json 2>/dev/null || { rex ls --json | grep -q '"${REX_SESSION}"' && echo unreadable; }
true
`;

export function parseHostListing(output: string): HostListing {
  const [head, ...sections] = output.split(/^== /m);
  const home = /^home=(.+)$/m.exec(head)?.[1]?.trim();
  if (!home) throw new Error(`unexpected listing output:\n${output.slice(0, 500)}`);

  const listing: HostListing = { home, copies: [], repos: [], tabs: [] };
  for (const section of sections) {
    const [title, ...body] = section.split('\n');
    const kind = title.slice(0, title.indexOf(' ') < 0 ? undefined : title.indexOf(' '));
    const path = title.slice(kind.length + 1);

    if (kind === 'copy') {
      try {
        const { cwd } = JSON.parse(body[0]) as { cwd?: string };
        if (cwd) listing.copies.push({ sessionFile: path, worktree: cwd });
      } catch {
        // Not a session header: a file being written, or not pi's.
      }
    } else if (kind === 'repo') {
      listing.repos.push({ path, origin: body[0].trim(), worktrees: linkedWorktrees(body.slice(1).join('\n').trim(), path) });
    } else if (kind === 'tabs' && body.join('\n').trim()) {
      // Its tabs must be known: a tab left open would keep a pi in the worktree being removed.
      let windows: { label: string; window_id: string }[];
      try {
        windows = (JSON.parse(body.join('\n')) as { windows?: { label: string; window_id: string }[] }).windows ?? [];
      } catch {
        throw new Error(`the tabs of ${REX_SESSION} could not be read`);
      }
      listing.tabs = windows.map((window) => ({ windowId: window.window_id, ...parseTabLabel(window.label) }));
    }
  }

  return listing;
}

/** List what a host tells of its fired agents, `firedDir` being where fires copy sessions there. */
export async function listHostWorktrees(host: string, firedDir: string): Promise<HostListing> {
  return parseHostListing(await runOnHostOrThrow(host, HOST_LISTING_SCRIPT, [firedDir]));
}

export interface HostWorktree {
  repo: string;
  origin: string;
  worktree: string;
  branch: string;
  /** The sessions copied for it by fires, which its pi forked from. */
  copies: string[];
}

/**
 * The fired agents' worktrees of a host. A worktree of a checkout under `~/src` there is a fired
 * agent's when a session that a fire copied to `~/.pi/fire/` names it as its `cwd`, which outlives its
 * tab. The user's own worktrees and other tools' (T3 Code) have no such copy, and a tab's name is no
 * proof, as any tab can be named after a branch. A detached worktree has no MR to tell it done.
 */
export function hostFiredWorktrees(listing: HostListing): HostWorktree[] {
  return listing.repos.flatMap((repo) =>
    repo.worktrees.flatMap((worktree) => {
      const copies = listing.copies.filter((copy) => copy.worktree === worktree.path).map((copy) => copy.sessionFile);
      if (copies.length === 0 || !worktree.branch) return [];

      return [{ repo: repo.path, origin: repo.origin, worktree: worktree.path, branch: worktree.branch, copies }];
    }),
  );
}

// $1: the tabs to close. Then per agent: its checkout, branch, session directory, the count of its
// copied sessions, and those. wt keeps an unmerged branch and refuses a worktree with changes: the
// agent is then kept, with wt's last line. Rex keeps a session whose last tab closed: it is killed.
const HOST_REMOVAL_SCRIPT = `
[ -z "$1" ] || rex window close -s ${REX_SESSION} $1 >/dev/null 2>&1
shift
listing=$(rex window ls -s ${REX_SESSION} --json 2>/dev/null) && ! printf '%s' "$listing" | grep -q '"window_id"' && rex kill ${REX_SESSION} >/dev/null 2>&1
while [ $# -ge 4 ]; do
  repo=$1 branch=$2 sessions=$3 count=$4
  shift 4
  if output=$(wt -C "$repo" remove "$branch" --yes --foreground 2>&1 < /dev/null); then
    while [ "$count" -gt 0 ]; do
      rm -f "$1" "$1".*
      for file in "$sessions"/*.jsonl; do
        [ -f "$file" ] && head -n 1 "$file" | grep -qF "\\"parentSession\\":\\"$1\\"" && rm -f "$file" "$file".*
      done
      shift
      count=$((count - 1))
    done
    rmdir "$sessions" 2>/dev/null
    printf 'removed %s\\n' "$branch"
  else
    shift "$count"
    printf 'kept %s\\t%s\\n' "$branch" "$(printf '%s' "$output" | tail -n 1)"
  fi
done
`;

/** What the removal script did per branch: removed, or kept with wt's reason. */
export function parseRemovals(output: string): { removed: string[]; kept: { branch: string; reason: string }[] } {
  const removed: string[] = [];
  const kept: { branch: string; reason: string }[] = [];
  for (const line of output.split('\n')) {
    if (line.startsWith('removed ')) removed.push(line.slice('removed '.length));
    if (line.startsWith('kept ')) {
      const [branch, reason = ''] = line.slice('kept '.length).split('\t');
      kept.push({ branch, reason: reason.trim() });
    }
  }

  return { removed, kept };
}

/**
 * Prune fired agents on a host: close their tabs, then `wt remove` each worktree and, once removed,
 * delete its copied sessions and the sessions its pi forked from them, in `sessionDir`.
 */
export async function removeHostAgents(
  host: string,
  windowIds: string[],
  agents: { repo: string; branch: string; sessionDir: string; copies: string[] }[],
): Promise<ReturnType<typeof parseRemovals>> {
  const args = [windowIds.join(' '), ...agents.flatMap((agent) => [agent.repo, agent.branch, agent.sessionDir, String(agent.copies.length), ...agent.copies])];

  return parseRemovals(await runOnHostOrThrow(host, HOST_REMOVAL_SCRIPT, args, { timeoutMs: LONG_TIMEOUT_MS }));
}
