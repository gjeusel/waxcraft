import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { agentLabels, briefSteps, hostPiCommand, httpsOrigin, parseFireArgs, parseHostProbe, readPane, renderTemplate, rexArgs, withHostSection } from './index.ts';

const RULE = '─'.repeat(80);
const footer = '/tmp\n↑16k ↓27 $0.002 (sub) 5.9%/272k (auto)           (openai-codex) gpt-6-luna • low';

test('rex commands go to the host named, with a timeout raised for long steps', () => {
  assert.deepEqual(rexArgs(undefined, ['ls', '--json']), ['ls', '--json']);
  assert.deepEqual(rexArgs('box', ['ls', '--json']), ['-S', 'box', 'ls', '--json']);
  assert.deepEqual(rexArgs('box', ['cp', 'a', ':b'], 900_000), ['-S', 'box', '--timeout', '900s', 'cp', 'a', ':b']);
  assert.deepEqual(rexArgs(undefined, ['wait', 'b'], 1_500), ['--timeout', '2s', 'wait', 'b']);
});

test('an agent on a host forks the copied session, the brief last, without an interactive shell', () => {
  assert.deepEqual(hostPiCommand('/home/u/.pi/fire/s.jsonl', 'claude-code/claude-opus-5-5', 'high', '--looks like an option'), [
    'nice',
    '-n',
    '10',
    'pi',
    '--fork',
    '/home/u/.pi/fire/s.jsonl',
    '--model',
    'claude-code/claude-opus-5-5',
    '--thinking',
    'high',
    '--',
    '--looks like an option',
  ]);
});

test('a host clones over HTTPS, whatever the form of the origin here', () => {
  for (const url of ['git@gitlab.com:renewex/backend/zefire.git', 'git@gitlab.com:renewex/backend/zefire', 'ssh://git@gitlab.com/renewex/backend/zefire.git', 'https://gitlab.com/renewex/backend/zefire.git']) {
    assert.equal(httpsOrigin(url), 'https://gitlab.com/renewex/backend/zefire.git');
  }
});

test("a host's probe tells its home, tools, sign-ins, checkout, and models", () => {
  const output = [
    'home=/home/u',
    'pi=/home/u/.local/bin/pi',
    'wt=/usr/local/bin/wt',
    'pitot=',
    'glabTask=/home/u/.agents/skills/glab/scripts/glab_task.py',
    'glabSignedIn=yes',
    'pitotSkill=yes',
    'origin=https://gitlab.com/renewex/rnx-cli.git',
    'models:',
    'claude-code/claude-opus-5-5',
    'openai-codex/gpt-6.2-astra',
    '',
  ].join('\n');

  assert.deepEqual(parseHostProbe(output), {
    home: '/home/u',
    tools: { pi: '/home/u/.local/bin/pi', wt: '/usr/local/bin/wt', pitot: undefined },
    glabTask: '/home/u/.agents/skills/glab/scripts/glab_task.py',
    glabSignedIn: true,
    hasPitotSkill: true,
    origin: 'https://gitlab.com/renewex/rnx-cli.git',
    models: ['claude-code/claude-opus-5-5', 'openai-codex/gpt-6.2-astra'],
  });

  const bare = parseHostProbe('home=/home/u\npi=\nwt=\npitot=\nmodels:\n');
  assert.deepEqual(bare.tools, { pi: undefined, wt: undefined, pitot: undefined });
  assert.equal(bare.glabSignedIn, false);
  assert.deepEqual(bare.models, []);
  assert.throws(() => parseHostProbe('sh: 1: oops'), /unexpected probe output/);
});

for (const [name, screen, expected] of [
  [
    'working, with the last paragraph above the working line',
    `\n $ sleep 8; echo ok\n\n Elapsed 4.0s\n\n\n── ⠙ Working ${'─'.repeat(60)}\n\n${RULE}\n\n${RULE}\n${footer}`,
    { state: 'working', excerpt: 'Elapsed 4.0s' },
  ],
  ['done, with its reply', `\n done\n\n${RULE}\n\n${RULE}\n${footer}`, { state: 'done', excerpt: 'done' }],
  [
    'failed, on an error last',
    `\n Error: Incomplete Claude Code upstream response (status 400,\n permitted)\n\n${RULE}\n\n${RULE}\n${footer}`,
    { state: 'failed', excerpt: 'Error: Incomplete Claude Code upstream response (status 400, permitted)' },
  ],
  [
    'idle before its first turn, past pi notices',
    `\n Run the bash command\n\n${RULE}\n Update Available\n New version 1.8.0 is available.\n${RULE}\n\n${RULE}\n\n${RULE}\n/tmp\n$0.000 (sub) 6.4%/272k (auto)   gpt-6-luna • low`,
    { state: 'idle', excerpt: 'Update Available New version 1.8.0 is available.' },
  ],
  [
    'done, its reply after a notice',
    `\n${RULE}\n Update Available\n${RULE}\n\n $ sleep 12; echo ok\n\n ok\n\n Took 12.0s\n\n\n heliotrope\n\n${RULE}\n\n${RULE}\n${footer}`,
    { state: 'done', excerpt: 'heliotrope' },
  ],
  [
    'working, when pi draws a single rule under its working line',
    `${RULE}\n Update Available\n${RULE}\n\n\n $ pwd; sleep 15; echo ok (timeout 30s)\n\n /home/u/wt\n\n Elapsed 6.0s\n\n\n── ⠦ Working ${'─'.repeat(60)}\n\n${RULE}\n~/wt (12-fix) • 12-fix\n↑16k ↓29 $0.002 (sub) 5.9%/272k (auto)   gpt-6-luna • low`,
    { state: 'working', excerpt: 'Elapsed 6.0s' },
  ],
  ['exited, without pi chrome', 'Error: unknown model x/y\n$ ', { state: 'exited', excerpt: 'Error: unknown model x/y $' }],
  ['exited, on an empty pane', '', { state: 'exited', excerpt: undefined }],
] as const) {
  test(`a pane of pi on a host reads ${name}`, () => {
    assert.deepEqual(readPane(screen), expected);
  });
}

const template = readFileSync(new URL('brief.md', import.meta.url), 'utf8');
const placeholders = [...new Set([...template.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1]))];
const onHost = { host: 'box', glabTask: '/home/u/.agents/skills/glab/scripts/glab_task.py', hasPitot: false };

test('a brief for a host tells the agent where it runs, before its authorization', () => {
  const rendered = renderTemplate(template, Object.fromEntries(placeholders.map((key) => [key, `<${key}>`])));
  const brief = withHostSection(rendered, onHost, '/Users/me/src/zefire');

  assert.ok(brief.indexOf('## On the host box') < brief.indexOf('## Authorization'));
  assert.ok(brief.indexOf('## Workspace') < brief.indexOf('## On the host box'));
  assert.match(brief, /Those under `\/Users\/me\/src\/zefire`/);
  assert.match(brief, /`general-purpose`, `Explore`, `Plan`/);
  assert.equal(withHostSection(rendered, onHost, '/x').replace(/## On the host box[\s\S]*?(?=## Authorization)/, ''), rendered);
  assert.throws(() => withHostSection('no sections', onHost, '/x'), /no Authorization section/);
});

const stepCases = [
  { name: 'here', onHost: undefined, reviewer: /`reviewer` subagent/, merge: /`\/fire merge` runs by itself/, pitot: /pitot loop/ },
  { name: 'on a host without pitot', onHost, reviewer: /`general-purpose` subagent, told to review only/, merge: /glab_task\.py merge --issue 12`/, pitot: /pitot · stopped · not installed on box/ },
  { name: 'on a host with pitot', onHost: { ...onHost, hasPitot: true }, reviewer: /`general-purpose` subagent/, merge: /enable auto-merge yourself/, pitot: /pitot loop/ },
];

for (const { name, onHost: where, reviewer, merge, pitot } of stepCases) {
  test(`the workflow steps of an agent ${name}`, () => {
    const steps = briefSteps({ reviewer: 'openai-codex/gpt-6.2-astra', workerModel: 'claude-code/claude-opus-5-5', autoMerge: true, glabTask: onHost.glabTask, issueIid: 12, onHost: where });

    assert.match(steps.reviewStep, reviewer);
    assert.match(steps.reviewStep, /model `openai-codex\/gpt-6\.2-astra`/);
    assert.match(steps.workersStep, /`general-purpose` subagents with the model `claude-code\/claude-opus-5-5`/);
    assert.match(steps.mergeStep, merge);
    assert.match(steps.pitotStep, pitot);
  });
}

test('without review nor merge, a host changes no step', () => {
  const options = { autoMerge: false, glabTask: onHost.glabTask, issueIid: 12 };

  assert.deepEqual(briefSteps({ ...options, onHost }), briefSteps(options));
  assert.equal(briefSteps(options).mergeStep, 'Do not merge the MR, nor enable auto-merge.');
});

test('/fire keeps the host in the task, for the model to read', () => {
  assert.deepEqual(parseFireArgs('bump zefire on box'), { kind: 'run', task: 'bump zefire on box' });
  assert.deepEqual(parseFireArgs('@box #123, merge it'), { kind: 'run', task: '@box #123, merge it' });
});

test('an agent on a host is listed without a session date', () => {
  assert.deepEqual(agentLabels([{ state: 'working', repo: '@box', branch: '12-fix' }]), ['● working  ·  @box  ·  12-fix']);
});
