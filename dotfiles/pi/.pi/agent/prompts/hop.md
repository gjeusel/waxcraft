---
description: Hop this session to a remote Rex host, which takes the task over
argument-hint: "[host] [notes, e.g. keep going on the tests]"
---
Hop this session to a Rex host: an agent there takes over the task with this conversation as its
context, and this session stops working on it. Host and notes: ${@:-none}

The host is the first word when it is a label of `rex hosts`; the rest is notes. With no host named,
take the only one `rex hosts` lists, and ask which when it lists several. No host listed ends the
hop: say so and carry on here.

A hop is **all or nothing**. Until the takeover is verified (step 5), this machine stays the place of
work: its tree, branch and session are left exactly as they are, so that a failed hop costs nothing.
This request authorizes what the steps name on the host, and nothing on this machine beyond reading.

Reach the host only through Rex (`rex -S HOST …`, `rex cp`): the rex skill has the commands. A
command on the host is `rex -S HOST run --wait --keep-open --focus=false --json -- sh -c '…'`, read
back with `rex capture`. Close every tab you opened for a check, and leave the others alone.

## 1. Probe

One command on the host, answering only what this task needs:

- the host's home directory, and whether `~/src/<repo>` exists for the task's repository;
- the signed-in providers (`pi --list-models`, first column) and the pi version;
- each tool the remaining work will call: read them from this conversation (test runner, `glab`,
  `docker`, a database, an MCP server), not from a fixed list.

A host that Rex cannot reach, or with no `pi`, ends the hop here: say so and carry on locally.

## 2. Bridge the gaps

The host is a **light** place: it runs the task, it does not mirror this machine. Bridge what the
remaining work needs, and report the rest as a difference.

- Worth bridging: the repository, a tool the task calls (installed under `~/.local`, which survives
  a rebuild of the host), an environment file the tests read, a skill the task relies on (`rex cp`
  its directory into `~/.agents/skills/`).
- Left behind: this machine's pi extensions, agent definitions, themes, prompts, shell and editor
  setup. The agent there works with the pi packages and instructions the host already has.
- Only the user can close: a provider sign-in, an MCP sign-in, a secret. Name the command they run.
- A gap any user of such a host would meet (a missing system tool, a git or network setting) is
  bridged for now and reported as a change for whatever provisions the host.

The agent there keeps this session's model and thinking level (`$PI_PROVIDER/$PI_MODEL`,
`--thinking $PI_REASONING_LEVEL`). Another model is a gap like the others: only when the host does
not list this one in `pi --list-models`, take the closest signed-in model and name it in the report.

## 3. Carry the work

The agent must start from the same tree as this one, in a worktree of its own
(`wt -C ~/src/<repo> switch --create <branch> --no-cd` on the host prints its path; clone the
repository into `~/src` first when missing).

- Commits the remote already has: the host fetches them.
- Commits only this machine has: a `git bundle` sent with `rex cp`, fetched there. Nothing is
  pushed.
- Uncommitted changes: `git diff HEAD --binary` as a patch, plus the untracked files that are not
  ignored, sent with `rex cp` and applied there. Nothing is committed or stashed here.
- Ignored files (`.env`, local data): only the ones the work reads, named in the report.

Carried means `git status --short` and `git rev-parse HEAD` agree on both sides.

## 4. Carry the session

```sh
rex -S HOST cp "$PI_SESSION_FILE" :.pi/hop/<session id>.jsonl
rex -S HOST window new -s ai-agents <branch or task> -c <worktree> --focus=false --json \
  -- pi --approve --fork <host home>/.pi/hop/<session id>.jsonl --model <provider/model> \
     --thinking <level> '<takeover>'
```

`rex -S HOST new ai-agents --window … ` instead when that session does not exist yet. `--approve`
answers pi's project trust question, which nobody is there to answer. The copy holds
the conversation up to your last finished turn, so the `<takeover>` message carries what the copy
lacks:

- where things are now: this machine's paths in the conversation (`<local path>`) are `<worktree>`
  there, and what from this machine does not exist there (a local database, an app, a tool);
- what you bridged and what stays a gap;
- the next action, in one sentence, and the user's notes.

## 5. Verify the takeover

`rex capture` the new pane until it shows the agent's first tool call or reply: that is the
takeover. Then report, and stop working on the task here:

```text
▸ Rex <host> › ai-agents › <tab>  ·  <model>
Worktree  <path on the host>
Bridged   <what you installed or copied, or none>
Gaps      <what differs there, and what only the user can close>
Here      <branch> left as it was: stale from now on
```

## When the hop fails fast

A pane that shows an error, a shell prompt, or nothing after a minute did not take over. Read it
(`rex capture`), close it, then act on the cause:

| The pane says                           | Do                                                      |
| --------------------------------------- | ------------------------------------------------------- |
| No model, or a provider not signed in   | Retry with a signed-in model of the host                |
| The session file cannot be read         | Retry without `--fork`, the whole context in `<takeover>` |
| A command or module is missing          | Bridge it (step 2), retry                               |
| The worktree or patch is wrong          | Remove the worktree you created, redo step 3            |

One retry per cause. When it fails again, undo the hop on the host (the tab, the worktree and
`~/.pi/hop/` file this hop created, nothing older), say what stopped it and what would fix it, and
carry on with the task here as if `/hop` had not been asked.
