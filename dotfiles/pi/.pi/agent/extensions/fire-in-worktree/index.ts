/**
 * fire-in-worktree — "fire in wt": hands a task to a new pi that continues this conversation in an
 * isolated git worktree, in a tab of the Rex session `ai-agents`, and carries it through
 * implementation, cross-provider review, and MR on its own (see brief.md). The launching session
 * then confirms the handoff in a fixed shape (see handoff.md).
 *
 * Worktrees belong to agent-only clones in ~/.pi/src/<repo>, so checkouts under ~/src never gain
 * linked worktrees. The glab skill's `glab_task.py open` first resolves or creates the issue (content
 * written by the launching model), its canonical branch, and a draft MR, in seconds; the worktree is
 * named after that branch. Worktrunk (`wt`) creates it and runs the user's pre-start hooks (env files,
 * uv venv; see dotfiles/worktrunk). The new session is a fork of the launching one, stored as a
 * session of the worktree. Reviewer models come from ~/.pi/agent/fire.json, read at each fire.
 *
 * `/fire <task>` is a shortcut for "fire in wt: <task>", and `/fire run` fires what the conversation
 * settled. `/fire` (or `/fire list`) lists the fired agents of every repository, then jumps to the Rex
 * tab of a running one or opens the session of a stopped one. `/fire prune` closes and removes those
 * whose MR is merged or closed, here and on the Rex hosts. `/fire ping` adds to the conversation where the agents fired from this
 * session are at (state, MR, pipeline, last message), so that the session can pilot them. `/fire switch`
 * moves the Rex focus between a session and the agents it fired: to the pane of one of them, picked
 * in a list, or straight to the pane of the session that fired this one. `/fire self-close`, in a fired
 * agent's session, closes its own Rex pane once its MR is merged or closed; `/fire merge` first enables
 * auto-merge on that MR, then closes the pane once it merged. An agent fired with `autoMerge` runs
 * `/fire merge` by itself once its run settles, so that its tab closes once its MR merged.
 *
 * A fired agent keeps its MR and issue pinned above its editor and marks its Rex tab when it settles
 * (✓ done, ⚠ failed); a session that fired agents shows their count in its footer.
 *
 * Modules: config (fire.json), repo (clones, worktrees, trust), session (session files and their
 * records), rex (tabs and panes), gitlab (MR states), merge-watch (`/fire merge`), report (states and
 * the labels shown of them).
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { clampThinkingLevel, getSupportedThinkingLevels, type Api, type Model, type ModelThinkingLevel } from '@earendil-works/pi-ai';
import { getAgentDir, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Text, truncateToWidth } from '@earendil-works/pi-tui';
import { Type } from 'typebox';
import { loadConfig, reviewersFor, type Review } from './config.ts';
import { errorText, LONG_TIMEOUT_MS, run, runOrThrow } from './exec.ts';
import { describeMr, gitlabGet, mrStates, originMrStates, type Mr } from './gitlab.ts';
import { createMergeWatch, type MergeWatch } from './merge-watch.ts';
import { agentClones, createWorktree, ensureClone, httpsOrigin, isTrustedClone, listLinkedWorktrees, originPath, resolveRepo } from './repo.ts';
import { agentLabels, agentState, firedStatus, pingReport, pinnedLine, pruneLabel, switchLabels, SWITCH_TO_PARENT, type AgentRow, type AgentState, type PingRow } from './report.ts';
import {
  closeTabs,
  copyToHost,
  createHostWorktree,
  findPane,
  focusPane,
  hostFiredWorktrees,
  hostPiCommand,
  jumpToTab,
  listHosts,
  listHostWorktrees,
  listTabs,
  openRexTab,
  ownPane,
  paneExited,
  paneTail,
  probeHost,
  readPane,
  removeHostAgents,
  removeHostWorktree,
  REX_SESSION,
  rexSessionExists,
  tabLabel,
  tabOfPane,
  type Pane,
  type Tab,
  type TabState,
} from './rex.ts';
import {
  firedEntryOfBranch,
  firedSessionsOf,
  findRequest,
  forkSession,
  lastAssistantText,
  lockFileOf,
  lockSession,
  ownFires,
  sessionDirOf,
  paneFileOf,
  readFireRecord,
  readPaneRecord,
  requestText,
  textOf,
  type FireDetails,
  type PaneRecord,
} from './session.ts';

export * from './config.ts';
export * from './gitlab.ts';
export * from './merge-watch.ts';
export * from './repo.ts';
export * from './report.ts';
export * from './rex.ts';
export * from './session.ts';

const STATUS_KEY = 'fire';
const WATCH_INTERVAL_MS = 15_000;
const PINNED_KEY = 'fire-pinned';
const MERGE_STATUS_KEY = 'fire-merge';
// The choices offered when `/fire merge` finds merge conflicts, the default first.
const CONFLICT_CHOICES = { fixAndMerge: 'Yes, fix them and merge', fixOnly: 'Yes, fix them only', no: 'No' } as const;
const PING_TYPE = 'fire-ping';
const BRIEF_TEMPLATE_PATH = fileURLToPath(new URL('brief.md', import.meta.url));
const HANDOFF_TEMPLATE_PATH = fileURLToPath(new URL('handoff.md', import.meta.url));
// The launched pi takes the session lock on start: until then, its launch is not confirmed.
const START_TIMEOUT_MS = 45_000;
// On a host, until its pane shows pi working: it starts a fresh pi with its packages over the network.
const HOST_START_TIMEOUT_MS = 90_000;
// Where the session a pi on a host is forked from is copied, under the host's home.
const HOST_FIRED_DIR = '.pi/fire';

/** What `glab_task.py open` prints. */
interface OpenedTask {
  issue: { iid: number; title: string; web_url: string; created: boolean };
  branch: { name: string; created: boolean; base: string };
  mr: { iid: number; web_url: string; draft: boolean; created: boolean };
}

export type FireCommand =
  | { kind: 'list' }
  | { kind: 'prune' }
  | { kind: 'ping' }
  | { kind: 'switch' }
  | { kind: 'self-close' }
  | { kind: 'merge' }
  | { kind: 'run'; task: string };

interface FiredAgent extends AgentRow {
  sessionFile: string;
  pid?: number;
  tab?: Tab;
  /** The Rex host it runs on, its session there; absent on this machine. */
  host?: string;
  hostSessionId?: string;
}

/** A fired agent, as the session that fired it follows it. */
interface Watched {
  branch: string;
  sessionFile: string;
  host?: string;
  /** Absent until first looked at: an agent found settled then is not announced. */
  state?: AgentState;
}

const fireSchema = Type.Object(
  {
    repo: Type.Optional(
      Type.String({
        description:
          'Repository to fire into, when it is not the current one: a short name or GitLab path from the glab skill\'s references/projects.md (e.g. "venturi"), or the path of a checkout under ~/src.',
      }),
    ),
    issue: Type.Optional(Type.Integer({ description: 'IID of the existing GitLab issue of the task, when one is named.' })),
    newIssue: Type.Optional(
      Type.Object(
        {
          title: Type.String({ description: 'Concise imperative title, without trailing period.' }),
          description: Type.String({
            description:
              'Markdown: "## Context" (why it matters now, the observed pain), "## Requirements" (observable behavior, bullets), and "## Acceptance criteria" only when testable conditions are clear. No restated title, no mention of AI.',
          }),
          labels: Type.Array(Type.String(), {
            description:
              "Exact names of existing labels, emoji included, from the glab skill's references/team-and-labels.md: one `type::*`, at most one per scope, plus difficulty, priority, surface, or the project's `feat::*` labels when clear.",
          }),
        },
        { additionalProperties: false },
      ),
    ),
    task: Type.String({
      description:
        'Self-contained brief for the new agent: the goal, what this conversation already settled (decisions, scope, rejected options), constraints, and the validation expected. The agent inherits this conversation, so point to it rather than copying long content.',
    }),
    model: Type.Optional(
      Type.String({
        description: 'Model of the fired agent, as "provider/modelId", only when the user names one; default from fire.json (Opus).',
      }),
    ),
    thinking: Type.Optional(
      Type.Union(
        [
          Type.Literal('off'),
          Type.Literal('minimal'),
          Type.Literal('low'),
          Type.Literal('medium'),
          Type.Literal('high'),
          Type.Literal('xhigh'),
          Type.Literal('max'),
        ],
        { description: "Thinking level of the fired agent, only when the user names one; default this session's level." },
      ),
    ),
    workerModel: Type.Optional(
      Type.String({
        description:
          'Model of the subagents the fired agent delegates implementation to, as "provider/modelId", or "none" for no delegation; only when the user says so. Default from fire.json by the agent\'s model (Opus under Fable, none otherwise).',
      }),
    ),
    reviewer: Type.Optional(
      Type.String({
        description: 'Reviewer model, as "provider/modelId", only when the user names one; default from fire.json by the agent\'s provider and `review`.',
      }),
    ),
    review: Type.Optional(
      Type.Union([Type.Literal('standard'), Type.Literal('thorough'), Type.Literal('none')], {
        description:
          'Review by the other provider before publishing. "thorough" (its larger model) or "none" only when the user asks for it; default "standard".',
      }),
    ),
    autoMerge: Type.Optional(
      Type.Boolean({
        description: 'true only when the user explicitly asks for the MR to be merged or auto-merged; otherwise the MR is left ready for review.',
      }),
    ),
    host: Type.Optional(
      Type.String({
        description: 'Label of the Rex host to fire on (`rex hosts`), only when the user names one; default this machine.',
      }),
    ),
  },
  { additionalProperties: false },
);

/**
 * `list`, `prune`, `ping`, `switch`, `self-close`, and `merge` are subcommands, and a bare `run` fires
 * what the conversation settled. Any other text is a task, one starting with "run" included.
 */
export function parseFireArgs(args: string): FireCommand {
  const text = args.trim();
  if (text === '' || text === 'list') return { kind: 'list' };
  if (text === 'prune') return { kind: 'prune' };
  if (text === 'ping') return { kind: 'ping' };
  if (text === 'switch') return { kind: 'switch' };
  if (text === 'self-close') return { kind: 'self-close' };
  if (text === 'merge') return { kind: 'merge' };

  return { kind: 'run', task: text === 'run' ? '' : text };
}

/** Fill the `{{placeholders}}` of brief.md or handoff.md. */
export function renderTemplate(template: string, values: Record<string, string>): string {
  // One pass over the template: placeholders inside the values themselves are left as written.
  return template.replace(/\{\{(\w+)\}\}/g, (placeholder, key: string) => {
    if (!Object.hasOwn(values, key)) throw new Error(`fire template: unknown placeholder ${placeholder}`);

    return values[key];
  });
}

/** Where a fired agent runs, when not on this machine: what its brief says differently. */
export interface HostBrief {
  host: string;
  /** The glab skill's script on the host. */
  glabTask: string;
  /** Whether the pitot CLI runs on the host. */
  hasPitot: boolean;
}

/**
 * The glab skill's script for each side of a fire: `open` runs here, even for a host, while the
 * brief's commands (`publish`, `merge`) run where the agent does.
 */
export function glabTaskPaths(skillDir: string, onHost?: HostBrief): { open: string; brief: string } {
  const local = join(skillDir, 'scripts', 'glab_task.py');

  return { open: local, brief: onHost?.glabTask ?? local };
}

/**
 * The parts of brief.md that depend on the agent's models, review, merge, and place. On a host, the
 * agent has pi-subagents' default agent types only, and neither this extension nor its `/fire merge`.
 */
export function briefSteps(options: { reviewer?: string; workerModel?: string; autoMerge: boolean; glabTask: string; issueIid: number; onHost?: HostBrief }): {
  workersStep: string;
  reviewStep: string;
  mergeStep: string;
  pitotStep: string;
} {
  const { reviewer, workerModel, onHost } = options;

  const reviewerAgent = onHost
    ? `\`general-purpose\` subagent, told to review only and edit nothing,`
    : '`reviewer` subagent';
  const reviewStep = !reviewer
    ? 'The user asked for no review: skip this step.'
    : `Run a ${reviewerAgent} with thinking \`high\` and the model \`${reviewer}\`. Give it the issue, the diff to review, and the checks already run. Fix the findings you confirm, rerun the reviewer once if the fixes are substantial, and keep each dismissed finding with its reason for the MR description.`;
  const workersStep = !workerModel
    ? 'Implement the change yourself.'
    : `Orchestrate rather than write the code yourself: plan the change, then delegate its implementation, in scoped and self-contained parts, to \`general-purpose\` subagents with the model \`${workerModel}\`, authorized to edit. Keep your own context for planning, integration, and verification, and check their actual changes.`;

  // pitot reviews the pushed MR: it follows the pre-push review, and is skipped along with it.
  const pitotStep = !reviewer
    ? 'The user asked for no review: skip this step.'
    : onHost && !onHost.hasPitot
      ? `The pitot CLI is not installed on ${onHost.host}: skip this step, and end the final message's pitot section with \`pitot · stopped · not installed on ${onHost.host}\`.`
      : 'Once the MR is published, run the pitot skill\'s review loop on it ("pitot loop"): `pitot review` from the worktree, then address its findings, committing and pushing each round on this branch as step 3.1 does. Nobody can answer questions here: when it says to ask the user (`spec` findings, `pitot login`), decide or stop, and report it in your final message instead.';

  const mergeStep = !options.autoMerge
    ? 'Do not merge the MR, nor enable auto-merge.'
    : onHost
      ? `The user asked for the MR to be merged. Once it is published ready (\`--ready\`), enable auto-merge yourself with \`python3 ${options.glabTask} merge --issue ${options.issueIid}\` from the worktree, after the pitot loop when it runs; it merges once the pipeline passes. Do not merge it any other way. A draft MR gets no auto-merge.`
      : 'The user asked for the MR to be merged: do not merge it nor enable auto-merge yourself. Once your turn ends with the MR published ready, `/fire merge` runs by itself: it enables auto-merge, then closes this Rex tab once the MR merged.';

  return { workersStep, reviewStep, mergeStep, pitotStep };
}

/**
 * brief.md for an agent on a host: the section that tells what differs there, before the
 * Authorization section. Added to the rendered brief rather than through placeholders, which a pi
 * started before the change would not fill.
 */
export function withHostSection(brief: string, onHost: HostBrief, userCheckout: string): string {
  const section = [
    `## On the host ${onHost.host}`,
    '',
    `You run on the Rex host \`${onHost.host}\`, not on the user's machine, where the conversation above took`,
    'place. The workspace above is on the host.',
    '',
    `- Paths of the user's machine in the conversation do not exist here. Those under \`${userCheckout}\``,
    '  are the same files in your worktree; the others (other checkouts, env files, local databases,',
    '  apps) may be missing. Bring what the task needs (a repository cloned into `~/src`, a tool',
    '  installed under `~/.local`), and name in the MR description what you could not.',
    '- The host\'s checkouts are under `~/src`, with no `~/.pi/src` agent clones. For a sibling',
    '  repository, replace the three steps above with `test -d ~/src/<repo> || git clone',
    '  <https-origin-url> ~/src/<repo>`, then `wt -C ~/src/<repo> switch <branch> --no-cd --yes < /dev/null`,',
    '  then `uv pip install --no-deps -e <path>` with the path `git -C ~/src/<repo> worktree list` gives.',
    '- The host has neither the user\'s agent definitions nor the `fire` extension: its subagent types are',
    '  pi-subagents\' defaults (`general-purpose`, `Explore`, `Plan`), and `/fire` commands do not exist.',
    '',
  ].join('\n');

  const at = brief.indexOf('\n## Authorization');
  if (at < 0) throw new Error('fire template: brief.md has no Authorization section');

  return `${brief.slice(0, at + 1)}${section}${brief.slice(at + 1)}`;
}

/**
 * The launched pi runs through an interactive shell, as terminals opened by Rex lack the exports of
 * ~/.zshrc (API keys, MCP connection strings), and at a lower priority, so that agents running
 * tests leave the machine responsive.
 */
export function piCommand(sessionFile: string, model: string, thinking: string, brief: string): string[] {
  const script = 'exec nice -n 10 pi "$@"';

  return [process.env.SHELL || '/bin/zsh', '-ic', script, 'pi', '--session', sessionFile, '--model', model, '--thinking', thinking, '--', brief];
}

const MODEL_REFRESH_TIMEOUT_MS = 15_000;

/**
 * A session's registry is a snapshot of the model catalog: a model published since is unknown to it
 * until a refresh. A miss therefore refreshes the catalog of that provider once before it is final.
 */
export async function checkModel(registry: Pick<ExtensionContext['modelRegistry'], 'find' | 'refresh'>, ref: string, role: string, signal?: AbortSignal): Promise<string> {
  const slash = ref.indexOf('/');
  if (slash < 1) throw new Error(`unknown ${role} model ${ref}`);

  const provider = ref.slice(0, slash);
  const modelId = ref.slice(slash + 1);
  if (registry.find(provider, modelId)) return ref;

  const timeout = AbortSignal.timeout(MODEL_REFRESH_TIMEOUT_MS);
  await registry.refresh({ providers: [provider], signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (!registry.find(provider, modelId)) throw new Error(`unknown ${role} model ${ref}`);

  return ref;
}

/**
 * The thinking level of the fired agent. A level the user named must be one the model supports, while
 * the inherited one is clamped to the model, as pi does at startup.
 */
export function resolveThinking(model: Model<Api>, requested: ModelThinkingLevel | undefined, inherited: ModelThinkingLevel): ModelThinkingLevel {
  if (!requested) return clampThinkingLevel(model, inherited);

  const supported = getSupportedThinkingLevels(model);
  if (!supported.includes(requested)) {
    throw new Error(`${model.provider}/${model.id} has no thinking level ${requested}: it supports ${supported.join(', ')}`);
  }

  return requested;
}

function glabSkillDir(pi: ExtensionAPI): string {
  const glabSkill = pi.getCommands().find((command) => command.source === 'skill' && command.name === 'skill:glab');
  if (!glabSkill) throw new Error('fire works with the glab skill, which is not loaded');

  return dirname(glabSkill.sourceInfo.path);
}

/**
 * Where an agent on a host is at, from its pane, found by its name, the branch: no pane, or no pi
 * in it, is a stopped agent.
 */
export async function hostAgentState(host: string, branch: string): Promise<{ state: AgentState; excerpt?: string; pane?: Pane }> {
  const pane = await findPane(REX_SESSION, (block) => block.label === branch, host);
  if (!pane) return { state: 'stopped' };

  const { state, excerpt } = readPane(await paneTail(pane.blockId, 80, host));

  // A pi that ran no turn waits for input, as one that is done does.
  return { state: state === 'exited' ? 'stopped' : state === 'idle' ? 'done' : state, excerpt, pane };
}

/**
 * Wait for the pi launched on a host to take its brief: working on it, or done with it, the brief
 * then shown in its pane. A forked pi shows the usage of the conversation it inherited before its
 * first turn, so its state alone does not tell. Fails at once when pi exits, else on timeout, with
 * what its pane shows.
 */
export async function confirmHostStart(host: string, block: string, brief: string, signal: AbortSignal | undefined): Promise<void> {
  // A line of the brief as pi shows it, soft wraps joined.
  const marker = brief.split('\n').find((line) => line.trim().length >= 20)?.trim().slice(0, 40) ?? brief.trim().slice(0, 40);
  const deadline = Date.now() + HOST_START_TIMEOUT_MS;
  let screen = '';
  while (Date.now() < deadline) {
    screen = await paneTail(block, Number.MAX_SAFE_INTEGER, host);
    const { state } = readPane(screen);
    if (state === 'working' || (state !== 'exited' && screen.includes(marker))) return;
    if (state === 'exited' && (await paneExited(block, host))) break;

    await sleep(1_000, undefined, { signal });
  }

  const tail = screen.split('\n').slice(-30).join('\n');
  throw new Error(`the agent did not start on ${host}${Date.now() < deadline ? '' : ` within ${HOST_START_TIMEOUT_MS / 1000}s`}; its pane shows:\n${tail}`);
}

/**
 * The pane where a session is open. A pi started before panes were recorded has none until it
 * reloads: a fired agent is then found by its pane's name, its branch.
 */
async function paneOfSession(sessionFile: string): Promise<Pane | undefined> {
  const record = readPaneRecord(sessionFile);
  if (record) return findPane(record.session, (block) => block.blockId === record.block);

  const fired = existsSync(sessionFile) ? readFireRecord(sessionFile) : undefined;

  return fired && findPane(REX_SESSION, (block) => block.label === fired.branch);
}

/** Wait for the launched pi to take the session lock; on timeout, fail with what its pane shows. */
async function confirmStart(sessionFile: string, block: string, signal: AbortSignal | undefined): Promise<void> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (existsSync(lockFileOf(sessionFile))) return;
    await sleep(500, undefined, { signal });
  }

  throw new Error(`the agent did not start within ${START_TIMEOUT_MS / 1000}s; its pane shows:\n${await paneTail(block)}`);
}

/** Where the agents of `fires` are at: their state, their MR on GitLab, and their last message. */
export async function pingFired(fires: readonly FireDetails[]): Promise<PingRow[]> {
  const { tabs } = await listTabs();

  return Promise.all(
    fires.map(async (fire): Promise<PingRow> => {
      // The report still comes without GitLab: the MR status is then left out.
      const clone = fire.clone ?? dirname(fire.worktree).replace(/\.worktrees$/, '');
      const mrStatus = await gitlabGet<Mr>(clone, `projects/:fullpath/merge_requests/${fire.mr}`).then(describeMr, () => undefined);

      // Its session is on the host: what its pane shows stands for it.
      if (fire.host) {
        const { state, excerpt } = await hostAgentState(fire.host, fire.branch).catch(() => ({ state: 'stopped' as const, excerpt: `${fire.host} did not answer` }));

        return { state, issue: fire.issue, issueTitle: fire.issueTitle, mr: fire.mr, mrUrl: fire.mrUrl, mrStatus, lastMessage: excerpt };
      }

      // A pruned agent has no session left.
      const hasSession = existsSync(fire.sessionFile);

      return {
        state: agentState(fire.sessionFile, fire.branch, tabs).state,
        issue: fire.issue,
        issueTitle: fire.issueTitle,
        mr: fire.mr,
        mrUrl: fire.mrUrl,
        mrStatus,
        active: hasSession ? statSync(fire.sessionFile).mtime : undefined,
        lastMessage: hasSession ? lastAssistantText(readFileSync(fire.sessionFile, 'utf8')) : undefined,
      };
    }),
  );
}

// Listing the agents of hosts waits on each at most this long: an unreachable host is left out.
const HOST_LIST_TIMEOUT_MS = 5_000;

/**
 * The agents running on the hosts of `rex hosts`: the tabs of their `ai-agents` session, named after
 * a branch, with the state their pane shows. A host that does not answer is left out and told.
 */
export async function listHostAgents(): Promise<{ agents: FiredAgent[]; unreachable: string[] }> {
  const hosts = await listHosts().catch(() => [] as string[]);
  const unreachable: string[] = [];

  const perHost = await Promise.all(
    hosts.map(async (host) => {
      try {
        const { sessionId, tabs } = await listTabs(host, HOST_LIST_TIMEOUT_MS);

        return await Promise.all(
          tabs.map(async (tab): Promise<FiredAgent> => {
            const { state } = await hostAgentState(host, tab.branch);

            return { sessionFile: '', tab, state, repo: `@${host}`, branch: tab.branch, host, hostSessionId: sessionId };
          }),
        );
      } catch {
        unreachable.push(host);
        return [];
      }
    }),
  );

  return { agents: perHost.flat(), unreachable };
}

/**
 * The fired agents of every clone, most recently active first: the sessions of their worktrees that
 * have a fire record, which leaves out those of subagents and of a pi started there by hand. Then
 * those of the hosts, whose sessions are not on this machine.
 */
async function listFiredAgents(clones: string[]): Promise<{ agents: FiredAgent[]; sessionId?: string; unreachable: string[] }> {
  const [{ sessionId, tabs }, onHosts] = await Promise.all([listTabs(), listHostAgents()]);

  const perClone = await Promise.all(
    clones.map(async (clone) => {
      const worktrees = await listLinkedWorktrees(clone);
      const fired = worktrees.flatMap((worktree) => firedSessionsOf(worktree.path));
      // The picker still opens without GitLab: the MR state is then left out.
      const states = await mrStates(clone, [...new Set(fired.map(({ entry }) => entry.branch))]).catch(() => new Map<string, string>());

      return fired.map(({ sessionFile, entry }): FiredAgent => {
        const { state, pid, tab } = agentState(sessionFile, entry.branch, tabs);

        return { sessionFile, pid, tab, state, repo: basename(clone), branch: entry.branch, mr: states.get(entry.branch), modified: statSync(sessionFile).mtime };
      });
    }),
  );
  const local = perClone.flat().sort((a, b) => (b.modified?.getTime() ?? 0) - (a.modified?.getTime() ?? 0));

  return { agents: [...local, ...onHosts.agents], sessionId, unreachable: onHosts.unreachable };
}

/** A fired agent's worktree `/fire prune` looks at: of a clone here, or of a checkout on a host. */
interface PruneCandidate {
  repo: string;
  branch: string;
  state?: string;
  /** Here, the agent clone; on a host, the checkout there. */
  clone: string;
  host?: string;
  /** On a host: the worktree there, and the sessions fires copied for it. */
  worktree?: string;
  copies?: string[];
}

/**
 * The fired agents' worktrees of a host, with their MR state read from here, GitLab staying on this
 * machine, and the host's home and agents' tabs: one script on the host.
 */
async function hostPruneCandidates(host: string): Promise<{ candidates: PruneCandidate[]; home: string; tabs: Tab[] }> {
  const listing = await listHostWorktrees(host, HOST_FIRED_DIR);
  const worktrees = hostFiredWorktrees(listing);

  const perOrigin = await Promise.all(
    [...new Set(worktrees.map((worktree) => worktree.origin))].map(async (origin) => {
      const ofOrigin = worktrees.filter((worktree) => worktree.origin === origin);
      const states = await originMrStates(origin, [...new Set(ofOrigin.map((worktree) => worktree.branch))]);

      return ofOrigin.map(
        (worktree): PruneCandidate => ({ repo: basename(worktree.repo), branch: worktree.branch, state: states.get(worktree.branch), clone: worktree.repo, host, worktree: worktree.worktree, copies: worktree.copies }),
      );
    }),
  );

  return { candidates: perOrigin.flat(), home: listing.home, tabs: listing.tabs };
}

/**
 * Close the tab and remove the worktree of every fired agent whose MR is merged or closed, here and
 * on the hosts of `rex hosts`, after one confirmation. A clone whose worktrees or MRs cannot be read,
 * or a host that does not answer, is skipped and told, the others pruned.
 */
async function pruneFired(clones: string[], ctx: ExtensionCommandContext): Promise<void> {
  const hosts = await listHosts().catch(() => [] as string[]);
  const places = [...clones.map((clone) => basename(clone)), ...hosts.map((host) => `@${host}`)];
  if (places.length === 0) {
    ctx.ui.notify('No agent has been fired yet', 'info');
    return;
  }

  ctx.ui.notify(`Checking the MRs of the fired worktrees of ${places.join(', ')}…`, 'info');

  const skipped: string[] = [];
  const onHosts = new Map<string, { home: string; tabs: Tab[] }>();
  const [perClone, perHost] = await Promise.all([
    Promise.all(
      clones.map(async (clone) => {
        try {
          const branches = (await listLinkedWorktrees(clone)).flatMap((worktree) => (worktree.branch ? [worktree.branch] : []));
          const states = branches.length > 0 ? await mrStates(clone, branches) : new Map<string, string>();

          return branches.map((branch): PruneCandidate => ({ repo: basename(clone), clone, branch, state: states.get(branch) }));
        } catch (error: unknown) {
          skipped.push(`${basename(clone)}: ${errorText(error).split('\n')[0]}`);
          return [];
        }
      }),
    ),
    Promise.all(
      hosts.map(async (host) => {
        try {
          const { candidates, home, tabs } = await hostPruneCandidates(host);
          onHosts.set(host, { home, tabs });

          return candidates;
        } catch (error: unknown) {
          skipped.push(`@${host}: ${errorText(error).split('\n')[0]}`);
          return [];
        }
      }),
    ),
  ]);
  if (skipped.length > 0) ctx.ui.notify(`Skipped, not checked:\n${skipped.join('\n')}`, 'warning');

  const done = [...perClone.flat(), ...perHost.flat()].filter((worktree) => worktree.state === 'merged' || worktree.state === 'closed');
  if (done.length === 0) {
    ctx.ui.notify('Nothing to prune: no fired worktree has a merged or closed MR', 'info');
    return;
  }

  const list = done.map(pruneLabel).join('\n');
  if (!(await ctx.ui.confirm(`Prune ${done.length} fired agent(s)?`, `Closes their Rex tab and removes their worktree:\n${list}`))) return;

  ctx.ui.notify(`Removing ${done.length} worktree(s)…`, 'info');
  const failures: string[] = [];

  // One script per host, run alongside the local removals.
  const hostRemovals = [...onHosts].map(async ([host, { home, tabs }]) => {
    const ofHost = done.filter((worktree) => worktree.host === host);
    if (ofHost.length === 0) return;

    const branches = new Set(ofHost.map((worktree) => worktree.branch));
    const windowIds = tabs.filter((tab) => branches.has(tab.branch)).map((tab) => tab.windowId);
    const agents = ofHost.map((worktree) => ({
      repo: worktree.clone,
      branch: worktree.branch,
      sessionDir: sessionDirOf(worktree.worktree as string, `${home}/.pi/agent`),
      copies: worktree.copies ?? [],
    }));
    try {
      const { removed, kept } = await removeHostAgents(host, windowIds, agents);
      failures.push(...kept.map(({ branch, reason }) => `@${host} · ${branch}: ${reason}`));
      const unreported = ofHost.filter((worktree) => !removed.includes(worktree.branch) && !kept.some((entry) => entry.branch === worktree.branch));
      failures.push(...unreported.map((worktree) => `@${host} · ${worktree.branch}: the removal did not finish`));
    } catch (error: unknown) {
      failures.push(...ofHost.map((worktree) => `@${host} · ${worktree.branch}: ${errorText(error).split('\n')[0]}`));
    }
  });

  const localDone = done.filter((worktree) => !worktree.host);
  const localRemovals = (async () => {
    if (localDone.length === 0) return;

    const { tabs } = await listTabs();
    for (const worktree of localDone) {
      await closeTabs(tabs.filter((tab) => tab.branch === worktree.branch).map((tab) => tab.windowId));

      // wt deletes a merged branch and keeps an unmerged one, and refuses a worktree with changes.
      const removal = await run('wt', ['-C', worktree.clone, 'remove', worktree.branch, '--yes', '--foreground'], { timeoutMs: LONG_TIMEOUT_MS });
      if (removal.code !== 0) failures.push(`${worktree.branch}: ${(removal.stderr.trim() || removal.stdout.trim()).split('\n').at(-1)}`);
    }
  })();
  await Promise.all([localRemovals, ...hostRemovals]);

  const pruned = done.length - failures.length;
  ctx.ui.notify(
    [`Pruned ${pruned} fired agent(s)`, ...failures.map((line) => `kept ${line}`)].join('\n'),
    failures.length > 0 ? 'warning' : 'info',
  );
}

export default function (pi: ExtensionAPI) {
  // Set in a fired agent's session that this process owns.
  let lockFile: string | undefined;
  // Where this pi says which Rex pane it runs in, for /fire switch.
  let paneFile: string | undefined;
  // In a fired agent's session: its branch, and the Rex tab it runs in, once looked up.
  let firedBranch: string | undefined;
  let ownWindow: string | undefined;
  // The agents fired from this session, and the timer following them while one runs.
  const watched = new Map<string, Watched>();
  let watchTimer: NodeJS.Timeout | undefined;

  // The `/fire merge` watch while it lives.
  let mergeWatch: MergeWatch | undefined;
  // Set while the agent fixes merge conflicts that the user chose to merge after: the merge runs again
  // when it settles.
  let pendingMerge = false;
  // Changes at each session shutdown: work started for a session tells whether it still runs.
  let sessionGeneration = 0;

  const stopMergeWatch = () => {
    mergeWatch?.stop();
    mergeWatch = undefined;
  };

  const stopWatching = () => {
    clearInterval(watchTimer);
    watchTimer = undefined;
  };

  /** Refresh the footer's count of fired agents, and tell when one of them settles. */
  const watch = async (ctx: ExtensionContext) => {
    const { tabs } = await listTabs();
    for (const agent of watched.values()) {
      // An agent on a host marks no tab, its pi lacking this extension: its pane tells its state. A
      // host that does not answer keeps the last state seen.
      const { state } = agent.host
        ? await hostAgentState(agent.host, agent.branch).catch(() => ({ state: agent.state ?? 'working' }))
        : agentState(agent.sessionFile, agent.branch, tabs);

      const settled = state === 'done' || state === 'failed';
      if (settled && agent.state && state !== agent.state) {
        const outcome = state === 'done' ? 'is done' : 'stopped on a failure';
        ctx.ui.notify(`Fired agent ${agent.branch} ${outcome}: /fire jumps to it`, state === 'done' ? 'info' : 'warning');
      }
      agent.state = state;
    }

    const status = firedStatus([...watched.values()].flatMap((agent) => agent.state ?? []));
    ctx.ui.setStatus(STATUS_KEY, status);

    if (!status) stopWatching();
  };

  const startWatching = (ctx: ExtensionContext) => {
    if (watchTimer || watched.size === 0 || !ctx.hasUI) return;

    // A failing poll (Rex restarting) is retried at the next tick.
    const tick = () => void watch(ctx).catch(() => undefined);
    watchTimer = setInterval(tick, WATCH_INTERVAL_MS);
    watchTimer.unref();
    tick();
  };

  pi.registerTool({
    name: 'fire',
    label: 'fire',
    description:
      'Hand a task off to a new pi agent ("fire in wt"): it continues this conversation in an isolated git worktree of an agent-only clone (~/.pi/src/<repo>) and a tab of the Rex session "ai-agents", then runs implementation, cross-provider review, and MR on its own.',
    promptSnippet: 'Hand a task off to an autonomous agent in its own worktree ("fire in wt").',
    promptGuidelines: [
      'fire: Call it when the user says "fire in wt" or "fire in worktree", or otherwise asks to hand a task off to a worktree agent; one call per task. Never create the clone, worktree, or Rex tab yourself for this.',
      'fire: Pass `issue` when the user names one. Otherwise write `newIssue` yourself from this conversation, without a subagent; read the glab skill\'s references/team-and-labels.md first unless you already know its labels. The tool creates the issue, its branch, and a draft MR, assigned to the user, in seconds; an invalid label fails fast with the existing ones.',
      'fire: The agent inherits this conversation up to the user\'s request. Write `task` as a self-contained brief of the goal and what was settled. Set `review` and `autoMerge` only from what the user says.',
      'fire: By default the agent runs on Opus and implements the change itself; on Fable, only when the user asks for it, it delegates implementation to Opus subagents. Its work is reviewed by GPT Astra (fire.json). Set `model`, `workerModel` (or "none"), or `reviewer` only when the user asks for other models; their request overrides these defaults.',
      'fire: Set `thinking` when the user names a thinking level for the agent ("on xhigh", "with max thinking"); otherwise leave it out, and the agent runs at this session\'s level.',
      'fire: Once it returns, reply with the message its result prescribes, in that exact shape, and do not work on that task in this session.',
      'fire: Set `host` only when the user names a Rex host to fire on, as in "fire on <host>", "/fire … on <host>", or "@<host>": the agent then runs there, its issue, branch, and MR still opened from here.',
    ],
    parameters: fireSchema,
    // Calls share the clone and the Rex session, which the first call may be creating.
    executionMode: 'sequential',

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const parentFile = ctx.sessionManager.getSessionFile();
      if (!parentFile) throw new Error('fire forks the session, and this one is not saved (--no-session)');
      if ((params.issue === undefined) === (params.newIssue === undefined)) throw new Error('pass exactly one of `issue` and `newIssue`');

      // Read at each fire, so that an edit applies without /reload. The models the user names override
      // its defaults; all are checked before anything is created.
      const config = loadConfig(join(getAgentDir(), 'fire.json'));
      const currentModel = ctx.model && `${ctx.model.provider}/${ctx.model.id}`;
      const modelRef = params.model ?? config.model ?? currentModel;
      if (!modelRef) throw new Error('fire needs a model for the new agent: none in fire.json, nor a current one');
      const model = await checkModel(ctx.modelRegistry, modelRef, 'agent', signal);
      const slash = model.indexOf('/');
      const agentModel = ctx.modelRegistry.find(model.slice(0, slash), model.slice(slash + 1));
      if (!agentModel) throw new Error(`unknown agent model ${model}`);
      const thinking = resolveThinking(agentModel, params.thinking, pi.getThinkingLevel());

      const workerRef = params.workerModel ?? config.workerModels[model];
      const workerModel = workerRef && workerRef !== 'none' ? await checkModel(ctx.modelRegistry, workerRef, 'worker', signal) : undefined;

      const review: Review = params.review ?? 'standard';
      const reviewerRef = review === 'none' ? undefined : (params.reviewer ?? reviewersFor(config, model.split('/')[0])[review]);
      const reviewer = reviewerRef && (await checkModel(ctx.modelRegistry, reviewerRef, 'reviewer', signal));

      // Read before anything is created: the reply to the user is built from it once the agent runs.
      const handoffTemplate = readFileSync(HANDOFF_TEMPLATE_PATH, 'utf8');

      const skillDir = glabSkillDir(pi);
      const progress = (text: string) => onUpdate?.({ content: [{ type: 'text', text }], details: undefined });
      const layout = await resolveRepo(params.repo, ctx.cwd, join(skillDir, 'references', 'projects.md'));

      // On a host, the repository is the host's checkout ~/src/<name>, and the agent's tools are the
      // host's: all checked, models included, before anything is created on GitLab.
      const host = params.host?.trim() || undefined;
      let onHost: (HostBrief & { home: string; repo: string; originUrl: string }) | undefined;
      if (host) {
        const hosts = await listHosts();
        if (!hosts.includes(host)) throw new Error(`unknown Rex host "${host}": \`rex hosts\` lists ${hosts.join(', ') || 'none'}`);

        progress(`Checking ${host}…`);
        const name = basename(layout.userCheckout);
        const probe = await probeHost(host, name, signal).catch((error: unknown) => {
          throw new Error(`${host} did not answer through Rex: ${errorText(error)}`);
        });

        const missing = [!probe.tools.pi && 'pi', !probe.tools.wt && 'wt (Worktrunk)', !probe.glabTask && 'the glab skill', !probe.glabSignedIn && 'a glab sign-in'].filter(Boolean);
        if (missing.length > 0) throw new Error(`${host} lacks ${missing.join(', ')}: fire there once it has them`);

        for (const [role, ref] of [['agent', model], ['worker', workerModel], ['reviewer', reviewer]] as const) {
          if (ref && !probe.models.includes(ref)) throw new Error(`${host} has no ${role} model ${ref} (\`pi --list-models\` there): sign in there, or name another model`);
        }

        const repo = `${probe.home}/src/${name}`;
        if (probe.origin && originPath(probe.origin) !== originPath(layout.originUrl)) {
          throw new Error(`${repo} on ${host} is a clone of ${probe.origin}, not of ${layout.originUrl}`);
        }

        onHost = { host, glabTask: probe.glabTask as string, hasPitot: Boolean(probe.tools.pitot && probe.hasPitotSkill), home: probe.home, repo, originUrl: httpsOrigin(layout.originUrl) };
      }

      const glabTask = glabTaskPaths(skillDir, onHost);
      const [sessionExists] = await Promise.all([rexSessionExists(host), host ? undefined : runOrThrow('wt', ['--version'])]);

      if (!existsSync(layout.clone)) progress(`Cloning ${layout.originUrl} into ${layout.clone} (first fire in this repository)…`);
      await ensureClone(layout, layout.originUrl, signal);

      progress(params.newIssue ? 'Creating the issue, its branch, and a draft MR…' : `Opening the branch and MR of issue #${params.issue}…`);
      const issueDir = mkdtempSync(join(tmpdir(), 'fire-'));
      const issueFile = join(issueDir, 'issue.json');
      let opened: OpenedTask;
      try {
        if (params.newIssue) writeFileSync(issueFile, JSON.stringify(params.newIssue));
        const source = params.newIssue ? ['--new-issue', issueFile] : ['--issue', String(params.issue)];
        const output = await runOrThrow('python3', [glabTask.open, 'open', ...source], { cwd: layout.clone, timeoutMs: 5 * 60_000, signal });
        opened = JSON.parse(output) as OpenedTask;
      } catch (error: unknown) {
        throw new Error(`${errorText(error)}\nObjects already created are reused: once fixed, call again with \`issue\` set to the created issue.`);
      } finally {
        rmSync(issueDir, { recursive: true, force: true });
      }
      const branch = opened.branch.name;
      // The last two lines of every message about the task, here and in the agent's session.
      const issueLine = `◇ [#${opened.issue.iid}](${opened.issue.web_url})  ${opened.issue.title}`;
      const mrLink = `⎇ [!${opened.mr.iid}](${opened.mr.web_url})`;

      const request = findRequest(ctx.sessionManager.getBranch());
      const clone = onHost?.repo ?? layout.clone;
      let worktree: string | undefined;
      let setupFailure: string | undefined;
      let sessionFile: string | undefined;
      let tab: { window: string; block: string } | undefined;
      // On a host: the fork made here, before its copy there becomes `sessionFile`.
      let forkDir: string | undefined;

      try {
        progress(`Fetching origin and creating the worktree of ${branch}${host ? ` on ${host}` : ''}…`);
        if (onHost) {
          ({ worktree, setupFailure } = await createHostWorktree(onHost.host, onHost.repo, branch, onHost.originUrl, `${onHost.home}/${HOST_FIRED_DIR}`, signal));
        } else {
          await runOrThrow('git', ['-C', layout.clone, 'fetch', '--quiet', '--prune', 'origin'], { timeoutMs: LONG_TIMEOUT_MS, signal });
          ({ worktree, setupFailure } = await createWorktree(layout.clone, branch, signal));
        }

        signal?.throwIfAborted();
        const pinned = { issueTitle: opened.issue.title, issueUrl: opened.issue.web_url, mr: opened.mr.iid, mrUrl: opened.mr.web_url };
        const entry = { worktree, clone, issue: opened.issue.iid, branch, autoMerge: params.autoMerge ?? false, pinned };
        if (onHost) {
          // Forked here with the same cut as a local fire, then copied: the host's pi forks the copy
          // into a session of its own.
          forkDir = mkdtempSync(join(tmpdir(), 'fire-fork-'));
          const fork = forkSession(parentFile, request, entry, branch, forkDir);
          sessionFile = `${onHost.home}/${HOST_FIRED_DIR}/${basename(fork)}`;
          progress(`Copying the session to ${host}…`);
          await copyToHost(onHost.host, fork, sessionFile);
        } else {
          sessionFile = forkSession(parentFile, request, entry, branch);
        }

        const steps = briefSteps({ reviewer, workerModel, autoMerge: params.autoMerge ?? false, glabTask: glabTask.brief, issueIid: opened.issue.iid, onHost });
        const rendered = renderTemplate(readFileSync(BRIEF_TEMPLATE_PATH, 'utf8'), {
          request: requestText(request),
          task: params.task.trim(),
          worktree,
          clone,
          userCheckout: layout.userCheckout,
          issue: `#${opened.issue.iid} "${opened.issue.title}", ${opened.issue.web_url}`,
          issueIid: String(opened.issue.iid),
          mr: `!${opened.mr.iid}, ${opened.mr.draft ? 'draft' : 'ready'}, ${opened.mr.web_url}`,
          branch: `\`${branch}\`, the issue's canonical branch, tracking \`origin/${branch}\`.`,
          glabTask: glabTask.brief,
          setup: setupFailure
            ? `the worktree's pre-start hooks (env files, venv) failed. Fix the environment before anything else:\n\n  \`\`\`text\n${setupFailure.replace(/^/gm, '  ')}\n  \`\`\``
            : "the worktree's pre-start hooks (env files, venv) succeeded.",
          ...steps,
          mrIid: String(opened.mr.iid),
          issueLine,
          mrLine: `${mrLink}  <ready | draft | merged | closed> · CI <green | running | failed | none> · <auto-merge | no auto-merge>`,
        });
        const brief = onHost ? withHostSection(rendered, onHost, layout.userCheckout) : rendered;

        signal?.throwIfAborted();
        progress(`Opening the Rex tab ${host ? `${host} › ` : ''}${REX_SESSION} › ${branch}…`);
        if (onHost) {
          tab = await openRexTab(branch, worktree, hostPiCommand(sessionFile, model, thinking, brief), sessionExists, onHost.host);
          await confirmHostStart(onHost.host, tab.block, brief, signal);
        } else {
          tab = await openRexTab(branch, worktree, piCommand(sessionFile, model, thinking, brief), sessionExists);
          await confirmStart(sessionFile, tab.block, signal);
        }
      } catch (error: unknown) {
        // The agent did not start: close its tab first, so that a slow pi cannot start in the worktree
        // being removed, then remove its session and worktree, so that a retry starts clean.
        if (tab) await closeTabs([tab.window], host);
        if (onHost) {
          // With the session the host's pi may have forked into the worktree's session directory there.
          const forked = worktree && sessionDirOf(worktree, `${onHost.home}/.pi/agent`);
          if (worktree) await removeHostWorktree(onHost.host, onHost.repo, worktree, [sessionFile, forked].filter((path): path is string => Boolean(path)));
        } else {
          if (sessionFile) for (const file of [sessionFile, `${sessionFile}.fire.json`]) rmSync(file, { force: true });
          if (worktree) await run('git', ['-C', layout.clone, 'worktree', 'remove', '--force', worktree]);
        }
        if (signal?.aborted) throw error;

        // The issue, its branch, and its MR stay: a retry with `newIssue` would create them again.
        throw new Error(
          `${errorText(error)}\nIssue #${opened.issue.iid}, its branch, and MR !${opened.mr.iid} exist (${opened.issue.web_url}): once fixed, call again with \`issue: ${opened.issue.iid}\`, not \`newIssue\`.`,
        );
      } finally {
        if (forkDir) rmSync(forkDir, { recursive: true, force: true });
      }

      watched.set(branch, { branch, sessionFile, host, state: 'working' });
      startWatching(ctx);

      const modelId = (ref: string) => ref.slice(ref.indexOf('/') + 1);
      const handoff = renderTemplate(handoffTemplate, {
        issueLine,
        mrLine: `${mrLink}  ${opened.mr.draft ? 'draft' : 'ready'} · CI not checked · ${params.autoMerge ? 'auto-merge once published' : 'no auto-merge'}`,
        rexSession: host ? `${host} › ${REX_SESSION}` : REX_SESSION,
        branch,
        models: [`${modelId(model)} (${thinking})`, `workers ${workerModel ? modelId(workerModel) : 'none'}`, `review ${reviewer ? modelId(reviewer) : 'none'}`].join(', '),
        setupLine: setupFailure ? '\n⚠ worktree setup failed · the agent fixes its environment first' : '',
        sessionFile: host ? `${sessionFile}, on ${host}, forked into a session of the worktree there` : sessionFile,
      });
      const details: FireDetails = {
        issue: opened.issue.iid,
        issueTitle: opened.issue.title,
        issueUrl: opened.issue.web_url,
        mr: opened.mr.iid,
        mrUrl: opened.mr.web_url,
        repo: basename(layout.clone),
        worktree,
        branch,
        sessionFile,
        model,
        review,
        autoMerge: params.autoMerge ?? false,
        setupFailure,
        ...(host && { host, clone: layout.clone }),
      };

      return { content: [{ type: 'text', text: handoff.trim() }], details };
    },

    renderResult(result, { expanded }, theme) {
      const text = textOf(result.content);
      const details = result.details as FireDetails | undefined;
      // A failure or a progress update: no details yet.
      if (!details?.mrUrl) return new Text(text, 0, 0);

      const options = [details.host && `on ${details.host}`, `review ${details.review}`, details.autoMerge && 'auto-merge', details.setupFailure && 'setup failed'].filter(Boolean).join(', ');
      const summary = [
        `${theme.fg(details.setupFailure ? 'warning' : 'success', '✓')} fired ${theme.fg('accent', `${details.repo} #${details.issue}`)} ${details.issueTitle} ${theme.fg('dim', `(${options})`)}`,
        `  ${theme.fg('muted', 'MR')} ${details.mrUrl}`,
      ].join('\n');

      return new Text(expanded ? `${summary}\n\n${text}` : summary, 0, 0);
    },
  });

  /**
   * `/fire self-close` and `/fire merge`. The merge runs again by itself once the agent fixed the
   * conflicts it was asked to, when the user chose to merge after the fix: `retried` is then set, and
   * conflicts found again stop it rather than asking a second time.
   */
  const closeOrMerge = async (kind: 'self-close' | 'merge', ctx: ExtensionContext, retried = false): Promise<void> => {
    const fired = firedEntryOfBranch(ctx.sessionManager.getBranch());
    if (!fired) {
      ctx.ui.notify(`Nothing to ${kind}: this session is not a fired agent`, 'info');
      return;
    }

    const pane = await ownPane();
    if (!pane) {
      ctx.ui.notify('This pi does not run in a Rex pane', 'warning');
      return;
    }

    const { session: rexSession, block: rexBlock } = pane;

    // Ends this pi with its pane: the stale lock and pane record are told apart by their dead pid.
    const closePane = async () => {
      await runOrThrow('rex', ['block', 'close', '-s', rexSession, rexBlock]);
    };

    if (kind === 'self-close') {
      const state = (await mrStates(fired.clone, [fired.branch])).get(fired.branch);
      if (state !== 'merged' && state !== 'closed') {
        ctx.ui.notify(`The MR of ${fired.branch} is ${state}: the pane stays open`, 'info');
        return;
      }

      await closePane();
      return;
    }

    // The conflicts are reported, and their fix offered to this session's agent, the merge following
    // it by default.
    const offerConflictFix = async (mr: Mr) => {
      pendingMerge = false;
      ctx.ui.notify(`!${mr.iid} has merge conflicts with ${mr.target_branch}: it cannot merge (${mr.web_url})`, 'error');
      if (retried) {
        ctx.ui.notify(`!${mr.iid} still has conflicts after the agent's fix: the merge stops, run /fire merge once they are resolved`, 'warning');
        return;
      }

      const choice = await ctx.ui.select(`Fix the conflicts of !${mr.iid} with ${mr.target_branch}?`, Object.values(CONFLICT_CHOICES));
      if (choice === undefined || choice === CONFLICT_CHOICES.no) return;

      const mergeAfter = choice === CONFLICT_CHOICES.fixAndMerge;
      const request = [
        `MR !${mr.iid} (${mr.web_url}) has merge conflicts with \`${mr.target_branch}\`.`,
        `Fetch origin, merge \`origin/${mr.target_branch}\` into \`${fired.branch}\`, resolve the conflicts, rerun the checks, and push.`,
        mergeAfter ? 'Once your turn ends, `/fire merge` runs again by itself.' : 'Then tell me it is ready, for me to run `/fire merge` again.',
      ].join(' ');
      // A follow-up joins the running run: the agent settles only once the request is handled.
      pendingMerge = mergeAfter;
      if (ctx.isIdle()) pi.sendUserMessage(request);
      else pi.sendUserMessage(request, { deliverAs: 'followUp' });
    };

    // A second watch would retire the live one, which may be about to see the merge and close the pane.
    if (mergeWatch?.isLive()) {
      ctx.ui.notify('/fire merge already runs in the background: its step is in the footer', 'info');
      return;
    }

    // All in the background, the session staying usable.
    stopMergeWatch();
    const glabTask = join(glabSkillDir(pi), 'scripts', 'glab_task.py');
    const watch = createMergeWatch({
      branch: fired.branch,
      gitlab: (path) => gitlabGet(fired.clone, path),
      enableAutoMerge: () => run('python3', [glabTask, 'merge', '--issue', String(fired.issue)], { cwd: fired.worktree, timeoutMs: 5 * 60_000 }),
      closePane,
      onConflicts: offerConflictFix,
      notify: (message, level) => ctx.ui.notify(message, level),
      setStatus: (text) => ctx.ui.setStatus(MERGE_STATUS_KEY, text),
      now: Date.now,
      schedule: (callback, ms) => {
        const timer = setTimeout(callback, ms);
        timer.unref();

        return () => clearTimeout(timer);
      },
    });
    mergeWatch = watch;
    void watch.step();
  };

  const subcommands = [
    { value: 'run', label: 'run', description: 'Fire the task this conversation settled' },
    { value: 'list', label: 'list', description: 'Jump to a fired agent, or open its session when it stopped' },
    { value: 'prune', label: 'prune', description: 'Close and remove the agents whose MR is merged or closed' },
    { value: 'ping', label: 'ping', description: 'Add to the conversation where the agents fired from this session are at' },
    { value: 'switch', label: 'switch', description: 'Focus the pane of an agent this session fired, or of the session that fired this one' },
    { value: 'self-close', label: 'self-close', description: "Close this fired agent's Rex pane when its MR is merged or closed" },
    { value: 'merge', label: 'merge', description: "Auto-merge this fired agent's MR, then close its Rex pane once merged" },
  ];

  pi.registerCommand('fire', {
    description: 'Fire a task in a worktree, e.g. `/fire #123, thorough review, merge it`; `/fire` lists the fired agents',
    getArgumentCompletions: (prefix) => {
      // No popup once a subcommand is typed in full: pi's Enter on an argument completion only fills
      // it in, while without a popup it submits the command.
      const typed = prefix.trim();
      if (subcommands.some((subcommand) => subcommand.value === typed)) return null;

      const matches = subcommands.filter((subcommand) => subcommand.value.startsWith(typed));

      return matches.length > 0 ? matches : null;
    },
    handler: async (args, ctx) => {
      const command = parseFireArgs(args);
      if (command.kind === 'run') {
        // The model calls the tool as for a typed "fire in wt" request.
        const request = command.task ? `fire in wt: ${command.task}` : 'fire in wt';
        if (ctx.isIdle()) pi.sendUserMessage(request);
        else pi.sendUserMessage(request, { deliverAs: 'followUp' });

        return;
      }

      if (command.kind === 'ping') {
        const fires = ownFires(ctx.sessionManager.getBranch());
        if (fires.length === 0) {
          ctx.ui.notify('This session fired no agent', 'info');
          return;
        }

        ctx.ui.notify(`Pinging ${fires.length} fired agent(s)…`, 'info');
        const report = pingReport(await pingFired(fires), new Date());
        // In the conversation, for the model to pilot from; no turn starts: the user asks next.
        pi.sendMessage({ customType: PING_TYPE, content: report, display: true }, { triggerTurn: false });

        return;
      }

      if (command.kind === 'switch') {
        const branch = ctx.sessionManager.getBranch();
        const fired = firedEntryOfBranch(branch);
        const fires = ownFires(branch);
        if (!fired && fires.length === 0) {
          ctx.ui.notify('Nowhere to switch: this session fired no agent, and no session fired it', 'info');
          return;
        }

        // Nothing to pick when the only way is up.
        let choice: string | undefined = SWITCH_TO_PARENT;
        const states = new Map([...watched.values()].map((agent) => [agent.branch, agent.state]));
        const labels = switchLabels(fires, states, fired !== undefined);
        if (fires.length > 0) choice = await ctx.ui.select('Switch to', labels);
        if (choice === undefined) return;

        const fire = choice === SWITCH_TO_PARENT ? undefined : fires[labels.indexOf(choice) - (fired ? 1 : 0)];
        const name = fire ? `#${fire.issue} ${fire.issueTitle}` : 'The session that fired this one';

        if (fire?.host) {
          const { pane } = await hostAgentState(fire.host, fire.branch);
          if (!pane) {
            ctx.ui.notify(`${name}: no tab named ${fire.branch} in ${fire.host} › ${REX_SESSION}`, 'warning');
            return;
          }

          const shown = await focusPane(pane, fire.host);
          if (!shown) ctx.ui.notify(`${name} is focused in ${fire.host} › ${REX_SESSION}: switch to it in Rex. For /fire to switch itself, connect Rex to ${fire.host} and turn on Remote Control there.`, 'info');

          return;
        }

        const targetSession = fire ? fire.sessionFile : ctx.sessionManager.getHeader()?.parentSession;
        const pane = targetSession && (await paneOfSession(targetSession));
        if (!pane) {
          const hint = fire ? 'it is not open in a Rex pane: /fire list opens its session' : 'it is not open in a Rex pane, or its pi needs a /reload to say where it is';
          ctx.ui.notify(`${name}: ${hint}`, 'warning');
          return;
        }

        const shown = await focusPane(pane);
        if (!shown) ctx.ui.notify(`${name} is focused in its Rex session: switch to that session. For /fire to switch itself, turn on Remote Control in Rex's settings, under Rex Server.`, 'info');

        return;
      }

      if (command.kind === 'self-close' || command.kind === 'merge') {
        await closeOrMerge(command.kind, ctx);
        return;
      }

      const clones = agentClones();

      // Agents on a host have no clone here.
      if (command.kind === 'prune') {
        await pruneFired(clones, ctx);
        return;
      }

      if (clones.length === 0) {
        ctx.ui.notify('No agent has been fired yet', 'info');
        return;
      }

      const { agents, sessionId, unreachable } = await listFiredAgents(clones);
      if (unreachable.length > 0) ctx.ui.notify(`Not listed, not answering: ${unreachable.join(', ')}`, 'warning');
      if (agents.length === 0) {
        ctx.ui.notify('No fired agent session', 'info');
        return;
      }

      const labels = agentLabels(agents);
      const choice = await ctx.ui.select('Fired agents', labels);
      if (choice === undefined) return;

      const agent = agents[labels.indexOf(choice)];
      if (agent.host && agent.tab && agent.hostSessionId) {
        const shown = await jumpToTab(agent.hostSessionId, agent.tab.windowId, agent.host);
        if (!shown) ctx.ui.notify(`${agent.branch} is now the active tab of ${agent.host} › ${REX_SESSION}: switch to it in Rex. For /fire to switch itself, connect Rex to ${agent.host} and turn on Remote Control there.`, 'info');

        return;
      }

      if (!agent.pid) {
        await ctx.switchSession(agent.sessionFile);
        return;
      }

      // A running agent owns its session: go to its tab rather than open the session a second time.
      if (!agent.tab || !sessionId) {
        ctx.ui.notify(`${agent.branch} runs in pi (pid ${agent.pid}), outside the Rex session ${REX_SESSION}: quit it to open its session here`, 'warning');
        return;
      }

      const shown = await jumpToTab(sessionId, agent.tab.windowId);
      if (!shown) {
        ctx.ui.notify(
          `${agent.branch} is now the active tab of the Rex session ${REX_SESSION}: switch to that session. For /fire to switch itself, turn on Remote Control in Rex's settings, under Rex Server.`,
          'info',
        );
      }
    },
  });

  /** Mark this fired agent's Rex tab with its state. The mark is a courtesy: failing to set it is ignored. */
  const markTab = async (state: TabState) => {
    const block = process.env.REX_BLOCK;
    if (!firedBranch || !block) return;

    try {
      ownWindow ??= await tabOfPane(block);
      if (ownWindow) await run('rex', ['window', 'rename', '-s', REX_SESSION, ownWindow, tabLabel(firedBranch, state)]);
    } catch {
      // Rex is absent or restarting.
    }
  };

  // An agent clone and its worktrees are as trusted as the user's own checkouts when the clone's
  // origin is one this extension cloned from a known repository, or that of the user's checkout.
  pi.on('project_trust', async (event) => ({ trusted: (await isTrustedClone(event.cwd)) ? 'yes' : 'undecided' }));

  pi.on('agent_start', () => markTab('working'));

  pi.on('agent_settled', (event, ctx) => {
    // The run's last message tells how it ended: an aborted or failed run leaves the task unfinished.
    const messages = ctx.sessionManager.getBranch().filter((entry) => entry.type === 'message');
    const last = messages.at(-1)?.message;
    const failed = last?.role === 'assistant' && (last.stopReason === 'error' || last.stopReason === 'aborted');

    // An abort while compacting or settling leaves the last message's stop reason intact: the event
    // tells it, though the typings in use predate its `aborted` field.
    const aborted = (event as { aborted?: boolean }).aborted === true;

    // Not awaited: GitLab calls would hold the other settled handlers. A reload meanwhile makes `ctx`
    // stale, its notifications throwing: the failure is then dropped with the session.
    const startMerge = (retried: boolean) => {
      const generation = sessionGeneration;
      void closeOrMerge('merge', ctx, retried).catch((error: unknown) => {
        if (generation === sessionGeneration) ctx.ui.notify(`/fire merge failed: ${errorText(error)}`, 'error');
      });
    };

    // Only the fired agent's own pi: a subagent holding the entry too would close its parent's pane.
    const askedToMerge = firedBranch !== undefined && ctx.hasUI && firedEntryOfBranch(ctx.sessionManager.getBranch())?.autoMerge === true;

    if (pendingMerge) {
      pendingMerge = false;
      if (failed || aborted) ctx.ui.notify('The conflict fix did not finish: the merge stops, run /fire merge once it is done', 'warning');
      else startMerge(true);
    } else if (askedToMerge && !failed && !aborted && !mergeWatch?.isLive()) {
      // At each settled run until it merges: a run that left the MR a draft, or a pipeline that
      // failed, stops the watch, and the run fixing it starts it again.
      startMerge(false);
    }

    return markTab(failed ? 'failed' : 'done');
  });

  pi.on('session_start', (_event, ctx) => {
    const branch = ctx.sessionManager.getBranch();
    const fired = firedEntryOfBranch(branch);
    const sessionFile = ctx.sessionManager.getSessionFile();

    // The agents this session fired: their count comes back in the footer after a reload or a resume.
    for (const fire of ownFires(branch)) watched.set(fire.branch, { branch: fire.branch, sessionFile: fire.sessionFile, host: fire.host });
    startWatching(ctx);

    // An interactive pi only: a subagent runs in its parent's pane, which is not its own to claim.
    if (sessionFile && process.env.REX_BLOCK && ctx.hasUI) {
      const file = paneFileOf(sessionFile);
      paneFile = file;
      void ownPane()
        .then((pane) => {
          // The session may have shut down, or changed, while the pane was looked up.
          if (pane && paneFile === file) writeFileSync(file, JSON.stringify({ pid: process.pid, ...pane } satisfies PaneRecord));
        })
        .catch(() => {});
    }

    if (!fired || !sessionFile) return;

    // A subagent that inherited the conversation holds the entry too, as a fork stored beside its
    // parent: the tab is not its own to mark.
    const parentSession = ctx.sessionManager.getHeader()?.parentSession;
    const isSubagent = parentSession !== undefined && dirname(parentSession) === dirname(sessionFile);
    if (!isSubagent) firedBranch = fired.branch;

    const line = pinnedLine(fired);
    if (line && !isSubagent && ctx.hasUI) {
      ctx.ui.setWidget(PINNED_KEY, (_tui, theme) => ({ render: (width) => [truncateToWidth(theme.fg('muted', ` ${line}`), width, '…')], invalidate: () => {} }));
    }

    const owner = lockSession(lockFileOf(sessionFile));
    if (owner) {
      ctx.ui.notify(`This session is already open in pi (pid ${owner}), probably in the Rex session ${REX_SESSION}: quit here and jump there.`, 'error');
      return;
    }

    lockFile = lockFileOf(sessionFile);
  });

  pi.on('session_shutdown', (_event, ctx) => {
    if (lockFile && existsSync(lockFile) && readFileSync(lockFile, 'utf8') === String(process.pid)) rmSync(lockFile);
    lockFile = undefined;
    // Another pi may have opened the session since: its record stays.
    if (paneFile && existsSync(paneFile) && readFileSync(paneFile, 'utf8').includes(`"pid":${process.pid},`)) rmSync(paneFile);
    paneFile = undefined;
    firedBranch = undefined;
    ownWindow = undefined;
    stopWatching();
    stopMergeWatch();
    ctx.ui.setStatus(MERGE_STATUS_KEY, undefined);
    ctx.ui.setWidget(PINNED_KEY, undefined);
    pendingMerge = false;
    sessionGeneration += 1;
    watched.clear();
  });
}
