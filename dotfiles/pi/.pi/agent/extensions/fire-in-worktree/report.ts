import { hyperlink } from '@earendil-works/pi-tui';
import type { Tab, TabState } from './rex.ts';
import { lockOwner, type FireDetails, type FireEntry } from './session.ts';

const PING_EXCERPT_CHARS = 400;

/** A fired agent's state. `stopped`: no pi runs its session; `running`: one does, outside Rex. */
export type AgentState = TabState | 'running' | 'stopped';

const STATE_ICONS: Record<AgentState, string> = { working: '●', running: '◐', done: '✓', failed: '⚠', stopped: '○' };

/** A fired agent's state: its Rex tab's while a pi holds its session, `running` without a tab. */
export function agentState(sessionFile: string, branch: string, tabs: readonly Tab[], isAlive?: (pid: number) => boolean): { state: AgentState; pid?: number; tab?: Tab } {
  const pid = lockOwner(sessionFile, isAlive);
  if (!pid) return { state: 'stopped' };

  const tab = tabs.find((candidate) => candidate.branch === branch);

  return { state: tab?.state ?? 'running', pid, tab };
}

/** A row of the `/fire` picker. */
export interface AgentRow {
  state: AgentState;
  repo: string;
  branch: string;
  mr?: string;
  /** Last write of its session; unknown for an agent on a host. */
  modified?: Date;
}

/** The footer status of the agents fired from a session, as icon counts: `fire ●2 ◐1 ✓9`. */
export function firedStatus(states: readonly AgentState[]): string | undefined {
  const counts = (['working', 'running', 'done', 'failed'] as const)
    .map((state) => ({ state, count: states.filter((candidate) => candidate === state).length }))
    .filter(({ count }) => count > 0)
    .map(({ state, count }) => `${STATE_ICONS[state]}${count}`);

  return counts.length > 0 ? `fire ${counts.join(' ')}` : undefined;
}

/** One distinct label per row: the picker returns the chosen label, not its index. */
export function agentLabels(rows: readonly AgentRow[]): string[] {
  const seen = new Map<string, number>();

  return rows.map((row) => {
    const parts = [`${STATE_ICONS[row.state]} ${row.state}`, row.repo, row.branch, row.mr && `MR ${row.mr}`, row.modified?.toLocaleString()];
    const label = parts.filter(Boolean).join('  ·  ');
    const count = (seen.get(label) ?? 0) + 1;
    seen.set(label, count);

    return count === 1 ? label : `${label} (${count})`;
  });
}

/** A line of `/fire prune`'s confirmation: an agent on a host is marked with it, as `/fire list` does. */
export function pruneLabel(row: { host?: string; repo: string; branch: string; state?: string }): string {
  return [row.host && `@${row.host}`, row.repo, `${row.branch} (${row.state})`].filter(Boolean).join(' · ');
}

export const SWITCH_TO_PARENT = '↑ the session that fired this one';

/**
 * The rows of the `/fire switch` picker: the agents this session fired, in the order they were fired,
 * after the session that fired it when there is one. Distinct, as issues are.
 */
export function switchLabels(fires: readonly FireDetails[], states: ReadonlyMap<string, AgentState | undefined>, hasParent: boolean): string[] {
  const children = fires.map((fire) => {
    const state = states.get(fire.branch);

    return [state && STATE_ICONS[state], `#${fire.issue} ${fire.issueTitle}`, `· !${fire.mr}`].filter(Boolean).join(' ');
  });

  return hasParent ? [SWITCH_TO_PARENT, ...children] : children;
}

/** The line pinned above a fired agent's editor. The MR leads: a narrow pane cuts the title. */
export function pinnedLine({ issue, pinned }: FireEntry): string | undefined {
  if (!pinned) return undefined;

  return `⎇ ${hyperlink(`!${pinned.mr}`, pinned.mrUrl)} · ◇ ${hyperlink(`#${issue}`, pinned.issueUrl)} ${pinned.issueTitle}`;
}

/** What `/fire ping` tells of one fired agent. */
export interface PingRow {
  state: AgentState;
  issue: number;
  issueTitle: string;
  mr: number;
  mrUrl: string;
  /** Absent when GitLab could not be reached. */
  mrStatus?: string;
  /** Last write of the agent's session. */
  active?: Date;
  lastMessage?: string;
}

function ago(date: Date, now: Date): string {
  const minutes = Math.max(0, Math.round((now.getTime() - date.getTime()) / 60_000));
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h ago`;

  return `${Math.round(minutes / (24 * 60))} d ago`;
}

function excerptOf(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();

  return flat.length > PING_EXCERPT_CHARS ? `${flat.slice(0, PING_EXCERPT_CHARS).trimEnd()}…` : flat;
}

/**
 * The lines quoted of an agent's last message: its first paragraph, then the status and next step of
 * the footer brief.md prescribes. The pane of an agent on a host gives the footer alone, on one line.
 */
function messageExcerpt(message: string): string[] {
  const footerStart = message.lastIndexOf('◆ Status · ');
  const footer = footerStart < 0 ? null : /^◆ Status · (.+?)\s+→ You · (.+?)\s+◇ /s.exec(message.slice(footerStart));
  const body = footer ? message.slice(0, footerStart).replace(/-{3,}\s*$/, '') : message;
  const paragraph = body.trim().split(/\n\s*\n/)[0];

  return [paragraph, footer && `◆ ${footer[1]}`, footer && `→ You · ${footer[2]}`].flatMap((line) => (line ? [excerptOf(line)] : []));
}

/** The report of `/fire ping`, as Markdown: one item per agent, in the order they were fired. */
export function pingReport(rows: readonly PingRow[], now: Date): string {
  const counts = (['working', 'running', 'done', 'failed', 'stopped'] as const)
    .map((state) => ({ state, count: rows.filter((row) => row.state === state).length }))
    .filter(({ count }) => count > 0)
    .map(({ state, count }) => `${count} ${state}`);

  const items = rows.map((row) => {
    const mr = `[!${row.mr}](${row.mrUrl})${row.mrStatus ? ` ${row.mrStatus}` : ''}`;
    const head = [`${STATE_ICONS[row.state]} ${row.state}`, `#${row.issue} ${row.issueTitle}`, mr, row.active && ago(row.active, now)].filter(Boolean).join(' · ');
    if (!row.lastMessage) return `- ${head}`;

    // Hard breaks between the quoted lines, which Markdown would otherwise join.
    const quoted = messageExcerpt(row.lastMessage).map((line) => `  > ${line}`);

    return `- ${head}\n${quoted.join('  \n')}`;
  });

  return [`Fired agents of this session: ${counts.join(', ')}.`, '', ...items].join('\n');
}
