# pi

Personal [Pi](https://pi.dev) configuration, stowed to `~/.pi/agent/`.

## Setup

Run this **before the first Pi launch** so `stow --adopt` cannot replace the tracked configuration with files created by Pi:

```bash
cd ~/src/waxcraft
npm install -g --ignore-scripts @earendil-works/pi-coding-agent
just stow-install
pi
```

Then, inside Pi:

```text
/login
/model
```

The Hunk review skill is loaded directly from the installed `hunkdiff` package so it stays aligned with Hunk upgrades. Verify its configured path after changing Hunk's installation method:

```bash
hunk skill path
```

After upgrading Hunk, start a new Pi session or run `/reload` before reviewing a live Hunk session.

Prompt templates in `prompts/` are shorthands for frequent requests: `/cp` commits and pushes the
task's changes, `/rv` and `/rvloop` run reviewer-subagent rounds against the base branch and fix
confirmed findings, `/slim` trims what the branch added, `/gi` runs `/glab issue` without
auto-merge unless asked, and `/hop [host]` moves the session to a remote Rex host (the only one of
`rex hosts` when none is named): the model bridges what the task needs there, carries the tree and the session file with
`rex cp`, and stays local when the takeover fails. Each accepts optional trailing text as notes or focus.

For [tuicr](https://github.com/agavra/tuicr), save with `:w` and run `/tuicr` in Pi from the same
checkout. The [prompt template](.pi/agent/prompts/tuicr.md) reads saved drafts through `tuicr review`,
asks which session when several have comments, and addresses them without committing or publishing.
`/tuicr <session-slug>` selects one explicitly. Alternatively, press `y` in tuicr's normal mode
(or `q` / `ZZ` to save and quit) and paste the Markdown review with code context directly into Pi.

The `/hloop` command (`extensions/hunk-loop/`) addresses the notes left with `c` in a live Hunk
session: the agent works through each note once, replies in at most 10 words (`done`,
`rejected: …`), keeps longer discussion and questions in the Pi conversation, and never deletes
notes. It then commits the changes made for the notes on the current branch and pushes them;
`/hloop no commit` leaves them uncommitted. The command resolves the session and its open notes before the model runs: it takes the Hunk
session of the same Rex window, else the one reviewing the current repository, and asks when
neither singles one out. A note is open while its thread's latest message is the user's. Hunk notes do not
survive quitting the Hunk window ([modem-dev/hunk#113](https://github.com/modem-dev/hunk/issues/113)),
so run `/hloop` before closing Hunk.

The [subagent definitions](.pi/agent/agents/) separate tools and instructions from model choice.
`researcher` has read-only code search and web access, `reviewer` handles code review, `git-executor`
handles Git workflows, and `general-purpose` takes other delegated work. All four inherit the parent’s
model, thinking level and speed by default. Keep `model` and `thinking` out of the definitions:
`pi-subagents` gives them precedence over explicit calls. The [Agent tool description](.pi/agent/agent-tool-description.md)
guides the parent’s choice per task; `/rv`, `/rvloop` and `/fire` specify their own models.

Subagent `skills:` preloading (`.pi/agent/agents/*.md`, e.g. the reviewer's `code-review`) is resolved by `pi-subagents` from `~/.agents/skills/`. The reviewer's `code-review` is a customized fork versioned in `dotfiles/agents/.agents/skills/code-review` (not installed with `npx skills`); its stowed directory symlink resolves correctly. If a preloaded skill stops resolving after a `pi-subagents` upgrade, the agent silently runs with a `(Skill "…" not found)` placeholder in its prompt.

Pi installs the packages from `settings.json` on first launch.
[pi-claude-code](https://github.com/earendil-works/pi-claude-code) routes subscription requests
through the installed official Claude Code CLI. Pi still owns history, approvals, compaction,
and tool execution; Claude Code only communicates with the model. Authenticate with Claude Code:

```sh
claude auth login
```

Then select **Claude Code Subscription (Experimental)** in Pi:

```text
/claude-code-status
/model claude-code/claude-opus-5-6
```

The provider uses Claude Code's login, not Pi's `/login anthropic`. It ignores
`ANTHROPIC_API_KEY` in child processes, leaving the parent environment unchanged. Auth-token,
proxy, Bedrock, Vertex, and Foundry overrides are rejected rather than changing billing silently.
The extension is experimental: Anthropic may change subscription billing for CLI/SDK usage;
it currently rejects usage-credit charges unless explicitly opted in upstream.

This replaces Pi Black and its local version/billing patch. Existing sessions retain their old
`anthropic/...` model: restart Pi or run `/reload`, then select a `claude-code/...` model to
migrate them. New sessions default to Claude Code. The local `/fast` and Anthropic server-compaction
controls below apply only to the native API transport, not this CLI provider; Claude Code sessions
use Pi's normal compaction. Direct `anthropic/...` API-key access remains available separately.

## Mistral EU inference

`models.json` registers `mistral-eu/zai-glm-5-3` using `MISTRAL_API_KEY` from the environment.
Select it inside Pi (opening `/model` reloads `models.json`):

```text
/model mistral-eu/zai-glm-5-3
```

Or start a new session:

```bash
pi --provider mistral-eu --model zai-glm-5-3
```

The separate provider targets only `https://api.eu.mistral.ai`, with no global fallback, and leaves
Pi's built-in `mistral` provider and default model unchanged. It uses Pi's native
`mistral-conversations` transport for Chat Completions, including streamed reasoning and function
calls; this transport appends `/v1/chat/completions`, so the base URL must not include `/v1`.

[GLM 5.3](https://docs.mistral.ai/models/zai-glm-5-3) is text-only, with a 1,048,576-token context
(confirmed by the EU models API) and 131,072-token maximum output. Configured USD prices per million
tokens include the [regional 10% surcharge](https://docs.mistral.ai/en/inference/regional-inference):
$1.54 input, $0.154 cached input, and $4.84 output. Regional inference concerns inference processing,
not all control-plane data or zero data retention. Model availability is region-specific; recheck
`GET https://api.eu.mistral.ai/v1/models` before adding models from the
[Mistral catalog](https://docs.mistral.ai/models).

## MCP servers

`mcp.json` configures Pi's built-in [MCP support](https://pi.dev/docs/latest/mcp) (Pi 0.99+). Do not
install `pi-mcp-adapter` again: an extension that registers `/mcp` disables the built-in support.
The file is plain JSON (no comments). Servers use the default `codemode` exposure, and HTTP servers
without an `Authorization` header sign in with OAuth, with tokens stored in `~/.pi/agent/mcp-auth.json`:

```bash
pi mcp list                # connect to every enabled server and report its state
pi mcp login <server>      # browser sign-in for servers reported as "needs sign-in"
```

`pappers` and `excalidraw` authenticate with bearer tokens from `PAPPERS_API_KEY` and
`EXCALIDRAW_MCP_TOKEN`. The `postgres-*` servers read their connection URIs from
`LOCAL_ZEFIRE_PSQL_URI`, `PROD_READONLY_ZEFIRE_PSQL_URI` (restricted to read-only transactions), and
`LOCAL_ANTHRACIT_PSQL_URI`. These variables, like the tokens, are exported in `~/.zshrc`
(unversioned). `auth0` keeps its credentials in the macOS Keychain; refresh them with
`npx -y @auth0/auth0-mcp-server init` (device login) when `pi mcp list` reports an expired token.

Servers whose configuration `mcp.json` cannot express, such as values Pi does not expand from
`${VAR}` (only `env`, `headers`, and `oauth.clientSecret` are), are registered by the
`complex-mcp-setup` extension instead, one function per server. `pi mcp list` and `pi mcp login` do
not load extensions: check and sign in to these servers with `/mcp` inside a session.

`slack` (in `complex-mcp-setup`) is Slack's official server. It has no dynamic client registration,
so it signs in through the personal internal Slack app `pi-slack-mcp` (no secret: PKCE is opted
in), whose client ID comes from `SLACK_MCP_CLIENT_ID` (exported in `~/.zshrc`, unversioned) because
Pi does not expand `${VAR}` in `oauth.clientId`. The app requests every user scope listed in
[`oauth-protected-resource`](https://mcp.slack.com/.well-known/oauth-protected-resource) (Pi requests
them all, so a scope Slack adds later must be added to the app too), has its redirect URL set to
`http://localhost:3118/callback` to match `callbackUrl`, has Model Context Protocol enabled under
*Agents & AI Apps*, and declares a never-used bot user, without which Slack's user-authorize endpoint
rejects the request. Slack's own Pi guide points to `pi-mcp-adapter`; ignore it (see above).

`aws` is the managed [AWS MCP Server](https://docs.aws.amazon.com/agent-toolkit/latest/userguide/getting-started-aws-mcp-server.html)
(`eu-central-1` endpoint, the closest supported region) behind `mcp-proxy-for-aws`, which signs
requests with SigV4 using the `rnx-readonly` profile from `~/.aws/credentials` (IAM user with
`ReadOnlyAccess`; the server needs no MCP-specific IAM actions). `--read-only` hides write-capable
tools, and `AWS_REGION=eu-west-1` makes Renewex's region (`rnx-cluster`) the default for API calls.
The explicit `--profile` also stops boto3 from using the stale `AWS_ACCESS_KEY_ID` exported by the
shell.

## Extensions

```text
extensions/
├── account-pool/           several Claude Code and Codex subscriptions, switched near their limits
├── artifacts/              publish HTML/Markdown pages locally (Claude Code artifacts)
├── ask-user-question-format/ compact structured questionnaire results
├── auto-name/              name sessions once they get long, or on a bare /name
├── complex-mcp-setup/      MCP servers mcp.json cannot express (see MCP servers)
├── fire-in-worktree/       "fire in wt": hand an issue to an autonomous agent in its own worktree
├── gitleaks-guard/         scan and redact secrets
├── hunk-loop/              /hloop: address the review notes of a live Hunk session
├── pane-focus/             dim the editor in unfocused tmux panes or terminals
├── peek-document/          read PDF and Office files
├── per-model-prompt/       model-specific directives
├── pi-builtin-adjustments/ quieter built-ins
├── pi-extra-subs/          subscription sign-ins for built-in providers (Mistral)
├── pi-model-controls/      OpenAI/Anthropic speed controls and Codex/Anthropic server compaction
├── pi-safety/              Bash command checks, decisions auto mode, and safe deletion shims
├── python-code/            sandboxed Python
├── rant/                   log preventable failures
├── statusbar/              minimal one-line footer
└── whimsical/              playful working messages
```

### Account pool

`account-pool` spreads `claude-code/...` and `openai-codex/...` requests over several subscription
accounts. The providers keep their ids and models, so `/model`, `settings.json`, subagents, and the
other extensions are unchanged. Without `~/.pi/agent/account-pool.jsonc` (unversioned: it names
personal logins), or with fewer than two accounts in a pool, nothing is wrapped. The file is JSON
with comments and trailing commas, so a key such as `disabled` can be commented out;
`account-pool.json` is read the same way when there is no `.jsonc`.

```json
{
  "threshold": 0.9,
  "pools": {
    "claude-code": [{ "id": "main" }, { "id": "perso", "configDir": "~/.claude-perso" }],
    "openai-codex": [{ "id": "main" }, { "id": "perso" }]
  }
}
```

The first account of a pool is the existing login: Claude Code's default configuration and Pi's
`openai-codex` login. Log in the others once, then `/reload`:

- **Claude:** each account is a Claude Code configuration directory, passed to the CLI through
  pi-claude-code's `PI_CLAUDE_CODE_CONFIG_DIR`. Claude Code keeps a separate Keychain login per
  directory: `CLAUDE_CONFIG_DIR=~/.claude-perso claude auth login`. It keys that login on the
  variable being set at all, so `CLAUDE_CONFIG_DIR=~/.claude` is not the default login: the pool
  treats a `configDir` of `~/.claude` as the default and leaves the variable unset. That directory also has its
  own settings, so copy `~/.claude/settings.json` into it if Claude Code should behave the same.
- **Codex:** each extra account gets a hidden model-less provider, `openai-codex-<id>`, which only
  stores its OAuth login: `/login openai-codex-perso`. Pi refreshes it like any other login.

**Merit order.** The order of a pool's accounts is the order of use: each user turn runs on the
first account below `threshold` and without a provider warning (`allowed_warning`), so a session
goes back to a preferred account as soon as its window resets. Between a tool call and its result
the session stays on the account of its latest response, which keeps the prompt cache and the
signed thinking valid. The highest window of the request's model counts: Claude's five-hour and
weekly `unifiedWindows` from the `claude-code.rate-limit` diagnostic, and Codex's primary and
secondary windows from the `x-codex-*` headers or the WebSocket `codex.rate_limits` event. Claude's
per-model weekly windows (`seven_day_overage_included` for Fable, `seven_day_opus`,
`seven_day_sonnet`) count for their models only, so an account out of Fable still serves Opus. When every account is over the
threshold, the session stays where it is. A move costs one prompt-cache rewrite, and the next
account does not receive the previous account's thinking (as after a model change).

Reordering Claude accounts is free when each has its `configDir`. The first Codex account is
always Pi's `openai-codex` login, so putting another one first means logging in again.

Three optional keys adjust it per account, as in
`{ "id": "perso", "configDir": "~/.claude-perso", "disabled": true, "priorityModels": ["claude-fable-*"], "sessionThreshold": 0.6 }`:

- `disabled: true` leaves the account out of every choice and of `/account`, and keeps its place
  and its login; `/accounts` lists it as disabled. A disabled first account stays the default
  login of the pool. A session on it moves away at its next request.
- `priorityModels` lists model ids (`*` is a wildcard) whose requests take this account first,
  before the accounts ahead of it in the pool. Several accounts listing a model keep their order.
  It is a preference, not a reservation: other models still use the account in its usual place.
- `sessionThreshold` replaces `threshold` for the account's session window (Claude's five-hour
  window, Codex's primary one), for instance `0.6` to leave room on a shared account. The other
  windows keep `threshold`. As with `threshold`, the account is left at the next user turn, and
  still serves when no other account has room.

**Pinning.** `/account <id>` pins the pool to one account whatever its usage, until it is blocked;
`/account auto` returns to the merit order, and `/account` alone offers the accounts of the
session's provider. A pin lasts for the Pi process, subagents included, and shows in the footer.

**Failures.** A quota, rate-limit (429), or login error that arrives before any output blocks the
account and replays the request on the next account. A login error blocks the whole account for 10
minutes; a quota or rate limit blocks only the request's model on it. A quota block lasts until the
reset (from the error, else the model's full window, else 5 minutes), a rate limit 1 minute. Claude
Code reports a request over a weekly per-model limit as a plain 429 rate limit; with that model's
window at 95% or more it counts as a quota block until the window resets. A response clears the
blocks of its model and of the account.
An error after streamed output is reported as is: output already shown cannot be replayed. Other
errors (overload, network) stay on the account and go through Pi's retry.

Usage is not computed locally: it is what Claude and ChatGPT report on each response, the used
fraction of each window. It is therefore known only once an account has answered, so an unused
account counts as empty. Usage and blocks are shared by every Pi process through one file per
account in `~/.pi/agent/account-pool-state/`.

**Subagents** go through the pool as the main session does: they share its model runtime, and
every agent in `agents/` loads `account-pool`. Starting a subagent re-registers pi-claude-code's
provider, which drops the pool for the whole process; a subagent loading `account-pool` wraps it
again at its start, and the main session at each turn. An agent type without `account-pool` in its
`extensions:` runs its Claude requests on the default login. The footer shows the session's
account and one level per window as reported (`perso · 5h ▂ · 7d ▇`), a notification reports each
move, and `/accounts` draws one filling bar per window of every account, with its reset, warning
(`!`), and blocks. Claude's weekly per-model window shows as `fable` there, and within `7d` in the
footer. `/model` lists the hidden Codex login providers without models.

Pooling subscriptions to get past per-account limits may conflict with Anthropic's and OpenAI's
terms; that risk is the account owner's.

After adding the extension, restow the Pi package before `/reload`:

```sh
stow --verbose --no-folding --dir dotfiles --target "$HOME" --restow pi
```

### Artifacts

A local take on [Claude Code artifacts](https://code.claude.com/docs/en/artifacts), which are a
built-in Claude Code tool hosting pages on claude.ai. The `publish_artifact` tool renders an `.html`,
`.htm`, or `.md` file into `~/.pi/agent/artifacts/<id>/` and serves it at
`http://127.0.0.1:7424/<id>/` (the gallery is at `/`). Republishing the same file or `artifact_id`
updates the page in place and open tabs live-reload. The server lives in whichever Pi session binds
the port first; later sessions reuse it, and a new one takes over when that session exits.

Each artifact directory keeps the rendered page and a copy of its source. The metadata (title, source,
cwd, session, version, shares) lives in one SQLite database, `~/.pi/agent/artifacts/artifacts.db`
(`node:sqlite`, WAL), shared by every Pi session. The `meta.json` files of the earlier layout are
imported into it, then deleted, whenever a session opens the store; a malformed one is left in place.

The first publish opens the browser (`PI_ARTIFACT_AUTO_OPEN=0` disables this), and `Ctrl+]` reopens
the session's latest artifact (so `keybindings.json` unbinds the editor's `jumpForward`). The bundled
`artifact-design` skill carries the page-building guidance.

Ask Pi to follow [`artifact-showcase.md`](.pi/agent/extensions/artifacts/artifact-showcase.md) to
check rendering against a fixed queue dashboard. This prompt, not registered as a command, asks Pi to generate a local page from the current
template, exercise its controls and exports, and report visual defects and skipped checks.

| Command                                             | Effect                                                         |
| --------------------------------------------------- | -------------------------------------------------------------- |
| `/artifacts`                                        | Pick an artifact to open, copy, attach to the session, or push |
| `/artifacts list [here]`                            | Table of artifacts, most recent first; `here`: this cwd only   |
| `/artifacts push [artifact_id] [target] [lifetime]` | Share publicly (default: the session's latest artifact)        |

The output of `list` and `push` stays in the transcript but is not sent to the model.

#### Sharing artifacts

A push uploads an artifact's rendered page (without the live-reload script, favicon inlined) to a
share **target**: a Cloudflare Worker backed by KV, `artifacts/worker/`, deployed once per target
(for instance a personal one and a work one). The page gets an unlisted `<target url>/<id>/`: anyone
with the link can read it, nothing lists shares, and pages are served `noindex`. An artifact can be
shared on several targets, each with its own link and expiry. Pushing is always explicit: a local
republish never updates a public page until you push again.

Everything is configured in the store folder, beside the pages; nothing about a target lives in this
repository:

```
~/.pi/agent/artifacts/
├── config.json               targets and defaults, no secret
└── targets/<name>/
    ├── wrangler.toml         used by the setup steps only, never read by Pi
    ├── token                 the Worker's upload token, chmod 600
    ├── favicon.svg           optional: inlined into pushed pages instead of Pi's
    └── not-found.html        optional: the Worker's 404 page, uploaded by the setup steps
```

```json
{
  "lifetime": "30d",
  "hosts": { "gitlab.com": "work", "github.com": "perso" },
  "targets": {
    "perso": { "url": "https://pi-artifact-share-perso.example.workers.dev" },
    "work": { "url": "https://share.example.com", "lifetime": "90d" }
  }
}
```

`targets` is required to push; target names use lowercase letters, digits and hyphens, and cannot look
like a lifetime. The default lifetime is the target's `lifetime`, else the top-level `lifetime`, else
`30d`. Pi reads the file at each push, so edits apply without a restart; local publishing needs none
of it.

A push uses, in order: the target named; else the artifact's active share (asking which when it has
several); else the target that `hosts` maps to the hostname of the `origin` remote of the artifact's
cwd; else the user's pick. With a single target configured, that target is used. Without a UI, a push
that must ask fails and lists the targets.

##### Using it

`/artifacts push [artifact_id] [target] [lifetime]` (`publish` is an alias) takes its words in any
order, told apart by shape; `on` and `for` are ignored, as in `/artifacts push on perso for 7d`. It
pushes the session's latest artifact unless named, prints the target, the public link, the link pinned
to this version, and the expiry, and copies the public link. The picker's **Push to public link**
does the same after asking for a lifetime. The agent can also push: `publish_artifact` takes
`share: "default" | "<n>d" | "<n>h" | "<n>m" | "never"`, and `share_target` when the user names one.
Pushing again, even unchanged content, sets a new lifetime for that share. `/artifacts list` shows
each active share under its artifact, with its target and whether the page changed since the push;
the picker offers **Copy public link** and **Stop sharing**, which deletes every version on that
target, asking which share when there are several.

URLs: `/<id>/` always serves the latest pushed version; `/<id>/<hash>/` pins one version (the first 16
hex characters of its SHA-256), valid until it expires even after newer pushes. KV is eventually
consistent: an update can take up to about 60 s to show everywhere. A share whose target left
`config.json` stays listed, but pushing or unsharing it fails until the target is back.

##### Setting up a target

Written to be followed by an agent on a new machine or Cloudflare account. With `<name>` the target
name, set `store=~/.pi/agent/artifacts` and `dir=$store/targets/<name>`; every wrangler command takes
`-c "$dir/wrangler.toml"` and runs from any directory. Never write a target's token, account or
domain into this repository.

1. **Folder:** `mkdir -p "$dir"`. If `$dir/wrangler.toml` already exists with an `id` under
   `[[kv_namespaces]]`, keep it: a new namespace would orphan the existing shares.
2. **Config:** copy `artifacts/worker/wrangler.example.toml` to `$dir/wrangler.toml`, then set `name`
   to `pi-artifact-share-<name>` and `main` to the absolute path of `artifacts/worker/worker.ts` in
   this checkout. Optionally uncomment `[vars] ROOT_REDIRECT` to redirect `/`, and a `routes` line for
   a custom domain (below).
3. **Login:** `npx wrangler whoami`. When not logged in, ask the user to run `npx wrangler login`
   themselves: it opens their browser.
4. **Deploy:** `npx wrangler deploy -c "$dir/wrangler.toml"`. The first deploy creates the KV namespace
   `<worker name>-artifacts`. When it does not write the `id` into the file, copy it from
   `npx wrangler kv namespace list -c "$dir/wrangler.toml"` under `[[kv_namespaces]]`. If the deploy
   fails on the missing id instead, run `npx wrangler kv namespace create ARTIFACTS -c
   "$dir/wrangler.toml"`, add the printed `id`, and deploy again. Note the URL it prints.
5. **Token:** generate one without printing it, and store it both as the Worker secret and in the
   `token` file:

   ```sh
   token=$(openssl rand -hex 32)
   printf %s "$token" | npx wrangler secret put SHARE_TOKEN -c "$dir/wrangler.toml"
   (umask 077 && printf '%s\n' "$token" > "$dir/token") && chmod 600 "$dir/token"
   unset token
   ```

6. **Not-found page (optional):** write `$dir/not-found.html`, then upload it; it is served, with
   status 404, for unknown and expired shares:

   ```sh
   npx wrangler kv key put not-found --binding ARTIFACTS --path "$dir/not-found.html" --remote -c "$dir/wrangler.toml"
   ```

7. **Favicon (optional):** put an SVG at `$dir/favicon.svg`; pages pushed to this target that declare
   no icon of their own get it instead of Pi's.
8. **Configure Pi:** add `"<name>": { "url": "<deployed URL>" }` under `targets` in
   `$store/config.json` (create it as in the example above), and optionally a `hosts` entry mapping
   a git host to `<name>`.
9. **Verify**, with `$url` the target's URL: `/robots.txt` answers 200, `/` answers 404 (302 with
   `ROOT_REDIRECT`), and an upload without the token answers 401.

   ```sh
   curl -s -o /dev/null -w '%{http_code}\n' "$url/robots.txt"
   curl -s -o /dev/null -w '%{http_code}\n' "$url/"
   curl -s -o /dev/null -w '%{http_code}\n' -X PUT -d x "$url/$(printf '0%.0s' {1..32})/$(printf '0%.0s' {1..16})?ttl=60"
   ```

To rotate a token, repeat step 5; existing links keep working. After changing `worker.ts`, deploy
every target again.

**Custom domain.** When the domain's zone is on the Cloudflare account, set
`routes = [{ pattern = "share.example.com", custom_domain = true }]` and deploy: Cloudflare creates
the DNS record and certificate. When the domain's DNS is hosted elsewhere, go through Cloudflare for
SaaS, with a zone on Cloudflare (`zone-on-cloudflare.example`) as the origin:

1. In that zone, add a proxied `AAAA` record `share-origin` pointing to `100::`.
2. Enable Cloudflare for SaaS on the zone (SSL/TLS, Custom Hostnames) and set the fallback origin to
   `share-origin.zone-on-cloudflare.example`.
3. Add the custom hostname `share.example.com` and complete its validation (the TXT records it lists).
4. At the DNS host of `example.com`, add `CNAME share → share-origin.zone-on-cloudflare.example`.
5. Set `routes = [{ pattern = "share.example.com/*", zone_name = "zone-on-cloudflare.example" }]`,
   deploy, and use `https://share.example.com` as the target's `url`.

##### GitLab enrollment

Optional: lets the members of a GitLab group get their own upload token, without sharing
`SHARE_TOKEN`, so a client script on their machine can push pages. The client is not part of this
repository. Enable it with Worker `[vars]` (see `wrangler.example.toml`), then deploy:

- `GITLAB_GROUP`: group path or numeric id, for instance `my-group`; without it, enrollment is off.
- `GITLAB_URL`: defaults to `https://gitlab.com`.
- `GITLAB_MIN_ACCESS_LEVEL`: defaults to `30` (Developer).

`POST /_enroll` with `Authorization: Bearer <GitLab token>` checks with GitLab that the caller is an
active, non-bot user and an active group member at that level, then returns
`{ "token", "username", "expiresAt" }`: an **enrolled token**, valid 30 days, stored only as its
SHA-256 and never with the GitLab token. `GET /_whoami` with an upload token returns its `username`
and `expiresAt` (both `null` for `SHARE_TOKEN`). A share created with an enrolled token is owned by
its username: other enrolled tokens get 403 on it, and enrolled tokens cannot touch shares created
with `SHARE_TOKEN`. `SHARE_TOKEN` still writes and deletes any share, keeping its owner.

To revoke one person before expiry, delete their token keys; each value holds the username:

```sh
npx wrangler kv key list --binding ARTIFACTS --prefix enrolled: --remote -c "$dir/wrangler.toml"
npx wrangler kv key get 'enrolled:<sha256>' --binding ARTIFACTS --remote -c "$dir/wrangler.toml"
npx wrangler kv key delete 'enrolled:<sha256>' --binding ARTIFACTS --remote -c "$dir/wrangler.toml"
```

They can enroll again while still a group member: remove them from the group first.

Per-model default effort levels use Pi's native `modelThinkingLevels` setting in `settings.json`,
keyed by exact `provider/modelId`; it applies at startup and on every model switch.

### Pi Model Controls

`pi-model-controls` replaces `@narumitw/pi-usage` and `@narumitw/pi-codex-compact`. It hosts the shared
speed commands, plus server-side compaction for the official `openai-codex` provider and the official
Anthropic Messages endpoint. It makes no usage/quota or entitlement queries.

#### Speed controls

Both commands accept `on`, `off`, and `status`; a bare command toggles. Changes affect subsequent
requests only, and the footer shows `fast` or `ultrafast` when requested for the selected endpoint.

**Ctrl+Shift+;** opens a speed picker without changing **Ctrl+Shift+L** model selection. Normal is
muted, Fast green, and Ultrafast amber (theme colors). The current mode is preselected and labelled;
use ↑/↓ and Enter to apply, or Esc to cancel. Ultrafast is marked unavailable on Anthropic.
Selections use the same saved preferences and next-request behavior as the commands.

Speed preferences live in each discussion's Pi session history as `pi-speed-mode` custom entries,
not configuration files, and are not sent to the model. New discussions start in **Normal**;
`/resume`, restarts, and `/reload` restore the saved OpenAI and Anthropic choices. `/tree` does
not undo a speed choice within that discussion. Forks/clones inherit the choice in their copied
history and then remain independent. With `--no-session`, choices last only for the in-memory
session. Choices made before the first message are flushed when Pi first saves the conversation.
Legacy `pi-openai.json` and `pi-anthropic.json` files are ignored, not imported.

- **OpenAI and Codex:** `/fast on` sends `service_tier: "priority"`; `/ultrafast on` sends
  [`service_tier: "ultrafast"`](https://developers.openai.com/api/docs/guides/ultrafast-mode).
  Both official OpenAI Responses/Chat Completions and Codex endpoints are accepted, without a
  model allowlist: the backend decides support and entitlement. `/fast on` replaces Ultrafast
  with priority. `/fast off` disables either tier; `/ultrafast off` disables Ultrafast without
  changing an existing priority preference. Disabled routing sends `service_tier: "default"`.
  OpenAI and Codex share one discussion-local speed preference. Both status commands report
  current routing. Higher API prices or plan usage apply; Codex support for Ultrafast is not
  guaranteed by the API documentation. Requests use Pi's existing transport, without forcing WebSockets.
- **Anthropic:** `/fast on` sends `speed: "fast"` and appends `fast-mode-2026-02-01` to Pi's
  existing beta list for the native API transport. The `claude-code` CLI provider is not supported
  by these local speed controls. Every model on the official Anthropic Messages endpoint is accepted,
  without a model allowlist: the backend decides support and entitlement, and models are never
  automatically switched. `/fast off` leaves the native request untouched (standard speed).
  Anthropic has an independent preference in the same discussion history. Switching away from
  the endpoint hides the indicator; returning restores the saved preference. Switching directly
  from OpenAI Ultrafast to Anthropic enables and saves Fast instead of dropping to Normal;
  switching back restores OpenAI Ultrafast. An explicit Normal selection remains effective until
  such a switch.
  The `/ultrafast` command itself is OpenAI-only and never changes Anthropic preferences.

[Anthropic Fast mode](https://code.claude.com/docs/en/fast-mode) uses **paid usage credits, not
included subscription usage**, and requires credits and any organization enablement. Switching
speed can miss the prompt cache. These commands request routing, not guarantee it; API errors
remain visible to Pi's normal retry machinery, with no automatic standard-speed fallback or
Claude Code-style cooldown. Pi's catalog-based cost estimates are not adjusted for premium speed
pricing; use provider billing for actual spend. No paid inference request is needed to toggle.

#### Sub-agent speed

pi-subagents children run in-process with their own instance of this extension, so an agent type
gets speed control only when its `extensions:` allowlist includes `pi-model-controls` (all agents
in `agents/` do, which also enables server-side compaction in them). A child resolves its speed
once, at its first run, in this order:

1. `speed` on the `Agent` call (`normal`, `fast`, or `ultrafast`). pi-subagents' schema does not
   declare it but accepts it; this extension adds an `agent_speed` system prompt section so the
   model knows (a section, since sub-agents replace Pi's default prompt and its tool guidelines),
   and blocks invalid values.
2. `speed:` in the agent file frontmatter, looked up in the global, `.agents/agents`, and `.pi/agents`
   directories; package agents are not read.
3. The calling session's OpenAI and Anthropic speeds at call time. Workflow spawns have no
   matching call (nor do calls beyond the last 64 unconsumed ones) and use the main session's
   current speed.

An explicit speed applies to whichever provider the child uses; Ultrafast becomes Fast on
Anthropic. Children are recognized by pi-subagents' `<type>#<id>` session name. A spawn call is
matched to its child by agent type (case-insensitive) and prompt; a `resume` call by agent id,
so resuming a live child re-resolves its speed. Isolated calls and calls whose result is an error
are not matched. Steering and follow-ups keep the resolved speed, which children never save.

#### Codex compaction

- `/compact-server-side` immediately starts server-side Remote V2 compaction: no menu or confirmation.
  Pi's `/compact` and automatic threshold/overflow compaction use the same server operation on
  this provider. The active conversation and system prompt are sent with a final
  `compaction_trigger`; an encrypted checkpoint replaces the older context and is replayed on
  subsequent compatible requests.

Server compaction requires the official Codex Responses endpoint and backend entitlement. A
failure cancels compaction without replacing context or making a plaintext-summary request.
Other providers keep Pi-native compaction when no opaque checkpoint is active. There is no
fallback from an opaque checkpoint to a plaintext placeholder summary.

Existing Codex `pi-codex-compact` checkpoints remain readable. Checkpoints still require their
exact producing model/API for replay: other models only see the retained recent messages and a
warning about unavailable older context. Return to the original model to replay it. Retain this
extension for sessions with opaque history. The old `pi-usage.json` and `pi-codex-compact.json`
settings are no longer used.

#### Anthropic compaction

On the native Anthropic Messages endpoint (`https://api.anthropic.com`), Pi's `/compact` and
automatic threshold/overflow compaction use
[on-demand compaction](https://platform.claude.com/docs/en/build-with-claude/compaction-on-demand)
(`compact-2026-09-04` beta). The messages before Pi's cut point are sent with the conversation's
system prompt, tools, thinking level and session, plus `compaction: {type: "summarize"}`. Claude
returns a signed `compaction` block. Pi keeps its recent messages verbatim after the block.

The block's readable summary is stored as Pi's compaction summary, and the signed block is stored in
the entry details. On later requests to the same model, the plaintext summary message is replaced by
the signed block, and the beta is added. Compacting again sends the previous block for re-summarization.
On another model, or if the block cannot be attached, Claude receives the plaintext summary (as
with Pi compaction), so no history is lost.

These cases use Pi's own summarizer instead: `/compact <instructions>` (Anthropic's `instructions`
would replace its summarization prompt), a cut with nothing new to summarize, and failed
or non-summary responses. A 400/401/403/404 rejection (for example an unsupported model, beta or
credential) pauses server compaction for that route until `/reload`. Server errors are never echoed.

The extension was renamed from `pi-openai` to `pi-model-controls`; session speed entries and
Codex checkpoint formats are unchanged. The tracked `pi-openai.json` is also removed. Restow the
Pi package to relink the renamed directory and remove obsolete symlinks, then run `/reload` or
restart Pi. Reload alone cannot discover files that have not been linked into `~/.pi/agent/` yet:

```sh
stow --no-folding --dir dotfiles --target "$HOME" --restow pi
```

### Auto-name

When the context of an unnamed session reaches `thresholdTokens`, a background request sends its user
and assistant text (no thinking or tool output) to `model` and sets the reply as the session name
shown in `/resume`, the terminal title, and the statusbar. A reply over six words goes back to the
model once to drop its secondary part; if still too long, it is cut before a secondary clause (after
a comma, or at a word such as "and" or "with"). Existing names from `/name <name>`, `--name`, or
subagents are kept, and a name set while the request runs wins. Each session runtime tries once: a
failure is reported as a warning and retried only in a later runtime of the session (`/reload`,
`/resume`, or a restart).

A bare `/name` does the same on demand, at any context size, and replaces the current name; the
notification shows the previous one. `/name <name>` still sets the name. Pi handles `/name` before
extension commands, so the extension catches the Enter that submits a bare `/name`, typed in full or
picked from the autocomplete list; this works in the interactive TUI only.

`auto-name.json` sets `thresholdTokens` (default `50000`) and `model` (default
`openai-codex/gpt-6-luna`). A missing file uses the defaults; an invalid one disables auto-naming
with a warning. It is read at session start, so run `/reload` after editing it.

### Fire in worktree

Saying "fire in wt" (or "fire in worktree") makes the model call the `fire` tool, which hands the
task to a new pi running on its own:

1. **Clone.** Worktrees belong to an agent-only clone, `~/.pi/src/<repo>`, so checkouts under `~/src`
   never gain linked worktrees. The first fire in a repository clones it with
   `--reference ~/src/<repo> --dissociate` (seconds, independent of that checkout).
2. **Issue, branch, draft MR.** A branch name comes from its GitLab issue (`<iid>-<slugified title>`,
   from the glab skill's `validate_branch_identity.py`), and the IID only exists once the issue does.
   So these come before the worktree, through the glab skill's `glab_task.py open`: the existing issue you name, or
   one the launching model writes itself (title, description, labels; no subagent), then its
   canonical branch and a draft MR, assigned to you and created only when missing. About 2 s of
   GitLab calls; an invalid label fails before anything is created.
3. **Worktree.** `~/.pi/src/<repo>.worktrees/<branch>`, tracking the issue's branch. Worktrunk's
   pre-start hooks ([`dotfiles/worktrunk`](../worktrunk/.config/worktrunk/config.toml)) link the
   gitignored `.env*` files of `~/src/<repo>` and create a uv venv with `UV_LINK_MODE=symlink`. A
   failing hook does not stop the launch: the brief asks the agent to fix the environment first.
4. **Session.** A fork of the current session, stored as a session of the worktree (`pi -c` there
   continues it) and stopping before the request, which the brief restates along with anything you
   steered into that turn. Storing them beside the launching session would let `pi -c` in
   `~/src/<repo>` pick the busiest agent's session. A `<session>.jsonl.pid` lock warns when the
   session is opened while its agent still runs, and a `<session>.jsonl.fire.json` record marks it
   as a fired agent's, so that `/fire` finds the agents without reading their sessions.
5. **Rex tab.** Named after the branch, tab and pane, in the session `ai-agents` (created if
   missing, without stealing focus): find it with Go to Anything (Rex's "New quick switcher"). It runs
   `nice -n 10 pi` through `zsh -i`, so that `~/.zshrc` exports are present and agents running tests
   leave the machine responsive, with the model of [`fire.json`](.pi/agent/fire.json) (the parent's
   when absent) and the parent's thinking level, unless your request names one. The tool waits for the
   agent to take its session lock; if it does not start, the tool fails with what the pane shows,
   closes the tab, and removes the worktree. The issue, branch, and MR stay, and the error tells the
   model to retry with that `issue` rather than create a second one.
6. **Follow-up.** The agent marks its tab when it settles: `✓ <branch>` when done, `⚠ <branch>` after
   an error or an abort, and the bare branch while it works. The launching session polls every 15 s:
   its footer shows `fire ●2 ✓1` (working, running outside Rex `◐`, done, failed `⚠`), and it
   notifies you when an agent settles.

`repo` fires into another repository than the current one: a checkout under `~/src` (or an agent
clone), or a short name or GitLab path from the glab skill's `references/projects.md`; a GitLab path
absent from the table is accepted only within one of its top-level groups. An existing clone of the
same origin is reused, whatever its name. Clones are otherwise named after the repository alone, so
the tool refuses an existing `~/.pi/src/<repo>` whose origin is another project.

The agents run with the project trust of your own checkouts: the extension trusts an agent clone and
its worktrees when the clone's origin is the one it vouched for at its last fire (`pi-fire.trustedorigin`
in the clone's git config), or that of `~/src/<repo>`. Any other directory under `~/.pi/src` goes
through pi's usual trust resolution.

[`brief.md`](.pi/agent/extensions/fire-in-worktree/brief.md) is the agent's first message:
implementation, delegated to `general-purpose` subagents when `fire.json` maps the agent's model to
a worker model in `workerModels`, review by a `reviewer` subagent on another provider than the
agent's, then a commit and `glab_task.py publish`, which pushes, sets the MR description, and marks
it ready, and finally the pitot skill's review loop on the pushed MR (skipped with the review when
you ask for none). [`fire.json`](.pi/agent/fire.json) holds the defaults, read at each fire: the
agent's `model` (Opus, implementing the change itself), the subagents' model by the agent's model in
`workerModels` (Opus under Fable, none otherwise), and the reviewer models by the agent's provider
(`default` for the others), `standard` unless you ask for a `thorough` review, or for none (GPT
Astra for a Claude agent). Naming other
models in your request overrides them, through the tool's `model`, `workerModel` (`none` for no
delegation), and `reviewer` parameters. Naming a thinking level (`/fire #123 on xhigh`) sets the
agent's through `thinking`; one its model does not support fails before anything is created.
With `autoMerge` (only when you ask), the agent then runs `glab_task.py merge`.

Both ends report in a fixed shape. [`handoff.md`](.pi/agent/extensions/fire-in-worktree/handoff.md)
is the tool's result in the launching session: the reply the model completes (**Brief**, and **Not
covered** when something stays with you), its Rex, issue, and MR lines filled in by the tool. The
last section of `brief.md` shapes the agent's final message.

Every message that ends a turn of the agent, follow-ups included, ends with the same footer, as the
handoff does, so that you can come back to a task by reading the end of its pane:

```text
---
◆ Status · <where the task stands>
→ You · <what is expected from you, or "nothing">
◇ #<issue>  <title>
⎇ !<mr>  ready · CI green · no auto-merge
```

The extension also pins `⎇ !<mr> · ◇ #<issue> <title>` above the agent's editor, whatever the model
writes. Agents on a host, whose pi lacks this extension, and those fired before the pinned line
existed do not show it.

The `/fire` command:

| Command                  | Effect                                                                    |
| ------------------------ | ------------------------------------------------------------------------- |
| `/fire <task>`           | Sends "fire in wt: <task>" as your message, so the model fires that task  |
| `/fire run`              | Sends "fire in wt", for the task the conversation settled                 |
| `/fire` or `/fire list`  | Lists the fired agents of every repository, and goes to the one you pick  |
| `/fire prune`            | Removes the agents whose MR is merged or closed, after a confirmation     |
| `/fire ping`             | Adds to the conversation where the agents fired from this session are at  |
| `/fire switch`           | Focuses the pane of an agent this session fired, or of the one that fired it |
| `/fire self-close`       | In a fired agent, closes its own Rex pane once its MR is merged or closed |
| `/fire merge`            | In a fired agent, enables auto-merge on its MR, then closes its pane once merged |

The task is free text, read by the model: name the issue, the review, the merge, or another
repository in it, as in `/fire #123, thorough review, merge it` or `/fire in venturi: bump zefire`.
Only `list`, `prune`, `ping`, `switch`, `self-close`, `merge`, and a bare `run` are subcommands; `/fire run the migration` is a task.

#### Firing on a host

Naming a Rex host in the request (`/fire bump zefire on box`, `@box`) sets the tool's `host`, a label of
`rex hosts`: the agent runs there, reached through Rex only (`rex -S <host>`, `rex cp`), never ssh.

1. **Checks first.** Before anything is created on GitLab, one script on the host (in a Rex session of
   its own, its output copied back with `rex cp`, then killed) checks that it answers and has `pi`,
   `wt`, the glab skill and a glab sign-in, and that `pi --list-models` there lists the agent, worker,
   and reviewer models.
2. **GitLab stays here.** The issue, branch, and draft MR are opened from this machine, as for a local
   fire.
3. **Worktree.** The repository is the host's `~/src/<repo>`, cloned over HTTPS when missing, then
   fetched; `wt switch` creates the worktree where the host's own Worktrunk configuration puts it, and
   its path is read back.
4. **Session.** The session is forked here, cut as for a local fire, into a temporary directory, copied
   to `~/.pi/fire/` on the host, and started with `nice -n 10 pi --fork` in a tab of the host's
   `ai-agents` session, named after the branch. Rex runs it through the login shell's environment.
5. **Start.** The tool reads the pane (`rex capture`) until pi works on its brief, for up to 90 s. On a
   failure it closes the tab and removes the worktree and the session files on the host; the issue,
   branch, and MR stay, as locally.

The brief gains a section on the host: the conversation's paths are this machine's, sibling
repositories go to `~/src` there, and only pi-subagents' default agent types exist, so the reviewer is
a `general-purpose` subagent told not to edit (model and thinking still imposed). Without this
extension there, an agent asked to merge enables auto-merge itself with `glab_task.py merge` once its
MR is published ready, and its tab stays open. The pitot loop is skipped, and said so in its final
message, when the `pitot` CLI is not installed on the host.

Following it: the handoff's `▸ Rex` line names the host. `/fire ping`, the footer count, and the settle
notifications read its state and last paragraph from its pane, its session being on the host. `/fire
switch` and `/fire list` (which also lists the tabs of `ai-agents` on each host that answers within
5 s) focus its tab through Rex; showing it in the app needs Remote Control on in Rex's settings, as
for a local session. `/fire prune` prunes it from here (see below); `/fire self-close` and `/fire
merge` stay local.

The list shows each agent's state (working, done, failed, or stopped once its pi exited), repository,
branch, and MR state. Picking a running agent makes its tab the active one of `ai-agents` and shows
that session in Rex, which needs Remote Control turned on in Rex's settings, under Rex Server;
without it, switch to the session yourself. Picking a stopped agent opens its session here.

`/fire prune` closes the tab and removes the worktree (`wt remove`, which deletes a merged branch) of
every fired agent whose MR is merged or closed, in every repository. MR states come from one GitLab
GraphQL query per repository; a repository whose worktrees or MRs cannot be read is reported and
skipped, the others pruned.

It prunes the agents of every host of `rex hosts` in the same list and confirmation, marked `@host`.
One script per host lists the worktrees of its checkouts under `~/src`, the sessions under
`~/.pi/fire/`, and the tabs of its `ai-agents`; MR states are read from here. A worktree there is a
fired agent's only when a session a fire copied to `~/.pi/fire/` has it as its `cwd`: the user's own
worktrees and other tools' (T3 Code) are never touched, even when a tab bears their branch's name. A
second script closes the tabs, runs `wt remove` (same semantics as here, a refusal reported as kept
with wt's reason), then deletes the copied session and the session pi forked from it there, and kills
an `ai-agents` session left without tabs. A host that does not answer is reported and skipped.

`/fire self-close`, run in a fired agent's session, fetches the state of its MR from GitLab and, when
it is merged or closed, closes the Rex pane the agent runs in, ending its pi. The worktree stays:
`/fire prune` removes it.

`/fire merge`, in a fired agent's session, enables auto-merge on its MR with the glab skill's
`glab_task.py merge` (the MR must be ready and pushed at the worktree's HEAD, with a pipeline on that
commit), then follows the MR and closes the pane once it merged. All of it runs in the background: the
command returns at once, and the footer shows the step, then the pipeline's status once auto-merge is
on (`merge !12 running 4m`), for as long as the MR is followed. It gives up, the pane staying open, when the MR is closed, its
pipeline fails, its auto-merge is dropped, or it is still not merged after an hour. An MR with merge conflicts, found before enabling auto-merge or while
following it, is reported as an error, and a choice offers to have the session's agent merge the
target branch, resolve the conflicts, and push: "Yes, fix them and merge" (the default) runs
`/fire merge` again by itself once the agent's turn ends, unless that turn failed or was aborted, and
stops if conflicts remain; "Yes, fix them only" leaves `/fire merge` to you; "No" does nothing.
While GitLab is still checking whether the MR can merge, auto-merge is asked for anyway; if GitLab
refuses it meanwhile, it is asked again every few seconds, for up to five minutes.
The following lives in the pi process: `/reload`, switching session, or quitting stops it,
auto-merge staying on GitLab; run `/fire merge` again to follow it, or `/fire self-close` once merged.

`/fire switch` moves the Rex focus along the fires of this session. In a session that fired agents, it
lists them in the order they were fired and focuses the pane of the one you pick. In a fired agent's
session, it goes straight to the pane of the session that fired it, without a list; an agent that
fired agents itself gets that parent as the first row of its list. Each interactive pi running in Rex
writes the pane it is in to `<session>.jsonl.pane` when its session starts, and removes it on exit,
so a session reopened in another pane is still found; a pi started before this existed needs a
`/reload` to be found, except a fired agent still in its original pane, found by the pane's name.
Showing another Rex session needs Remote Control, as for the list.

`/fire ping` reports on the agents fired from this session only, in the order they were fired: state,
issue, MR (draft or ready, pipeline status, conflicts; merged or closed), time since the agent last
wrote to its session, and, from its last message, the first paragraph and the footer's status and
next step (none until it has written one of its own; the footer only for an agent on a host). The report is a message of the conversation,
so the model reads it too and the session can pilot its agents from it; no turn starts, ask your
question next. In a fired agent's session, the fires inherited from the session that fired it are
left out, here and in the footer's count.

### To Checkup

- [pi-agents-tmux](https://github.com/vanillagreencom/kendex/tree/main/pi-extensions/pi-agents-tmux)
- [deputies](https://github.com/sidpalas/deputies)
- [dsh-import-agents](https://github.com/Chang-Tong/dsh-import-agents)
- [tintinweb/pi-tasks](https://github.com/tintinweb/pi-tasks)

### Already Tested

- [pi-intercom](https://github.com/nicobailon/pi-intercom) not great, polluting more than anything
- [pi-subagents](https://github.com/nicobailon/pi-subagents) not great, unsure it's the proper way to do it
- [juicesharp/rpiv-todo](https://github.com/juicesharp/rpiv-mono/tree/main/packages/rpiv-todo) very good !

## Packages

Third-party packages are pinned in `settings.json`. `pi-claude-code` is pinned to a Git commit
because it has no release tags yet. It discovers the account's model catalog through Claude Code;
the default and reviewer selections use the `claude-code` provider. No Claude Code protocol
version or billing checksum patch is maintained locally.

`models.json` overrides `openai-codex/gpt-6.1-sol` and `openai-codex/gpt-6-luna` to use
1,000,000-token contexts, retaining Pi's native output limits, pricing tiers, and capabilities.
These overrides opt into long contexts; the
Codex backend must support them, and inputs above 272,000 tokens enter the higher pricing tier.
Other OpenAI and native Anthropic model definitions come from Pi's catalog. The custom Mistral EU
endpoint and OpenRouter Ox Alpha definition remain in `models.json`. Explicit `claude-code`
entries for Fable 5.2 and Sonnet 5.5 preserve their context, output limits, and list-price metadata,
and make exact CLI selections available before discovery refreshes the extension's older fallback
catalog. Remove these entries once the extension's initial catalog includes them.

```text
packages/
├── pi-claude-code/                         subscription access through the official Claude Code CLI
├── pi-subagents/                           delegated agent workflows
├── pi-intercom/                            cross-session communication
├── @narumitw/pi-lsp/                       language-server diagnostics and fixes
├── pi-web-access/                          web search and content retrieval
├── arpagon/pi-rewind/                      conversation checkpoints and rewinding
├── @juicesharp/rpiv-ask-user-question/     structured user prompts
├── @juicesharp/rpiv-todo/                  task tracking
├── @ff-labs/pi-fff/                        fast file and content search
```

## Maintenance

```bash
cd ~/src/waxcraft
just pi-install
(cd dotfiles/pi/.pi/agent/extensions && npm test)
pi update --all
```

`just nix-up` switches the Nix system first, then runs `just pi-install`. The
installer uses the flake's supported Node.js version for `npm ci` and stows
`~/.local/bin/pi`.

`just pi-install` also reapplies the tracked patches in `.pi/agent/patches/` for
foreground-only subagent labels (agent `color` sets text color without badge
padding or background changes) and persistence-independent worker safety linkage.
For `pi-claude-code`, it applies upstream PR
[#39](https://github.com/earendil-works/pi-claude-code/pull/39): a tool call interrupted by an
abort no longer leaves the session failing with a 400 (`tool_use` ids without `tool_result`,
[#49](https://github.com/earendil-works/pi-claude-code/issues/49)). Remove that patch and its
`apply.sh` line once #39 is merged and the pinned commit in `settings.json` includes it.
It also moves host-provided modules (TypeBox, Pi packages)
from installed extension packages' `dependencies` to `"*"` peerDependencies, which silences Pi's
"Host-provided extension packages" warning for packages that have not fixed their manifests
upstream; Pi's loader aliases these imports to its own copies either way. After a standalone
package reinstall or update,
reapply and verify them with:

```bash
dotfiles/pi/.pi/agent/patches/apply.sh
node --test dotfiles/pi/.pi/agent/patches/*.test.mjs
```

Keep the extensions' `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui`
devDependencies on the installed Pi minor version (`pi --version`); otherwise typecheck and
tests validate an API the runtime no longer has.

The patch tests use the installed subagent package and the extensions' TypeScript
dependency. Restart Pi or run `/reload` after applying patches. If an upstream
change makes a patch incompatible, the installer fails rather than silently
skipping it; refresh the patch when upgrading that package.

If the current shell still resolves the pnpm launcher, prepend `~/.local/bin`
and clear Zsh's command cache with
`export PATH="$HOME/.local/bin:$PATH"; rehash`. Shell-command rules are a
best-effort guardrail: tree-sitter evaluates literal command names, while
dynamically constructed executable names remain intentionally unresolved.

`paths` rules in `pi-safety.jsonc` guard the `write` and `edit` tools: `deny` globs block
(credential directories); `ask` globs need confirmation only while auto mode is on, blocked without a
UI (the safety policy itself, extension code, shell startup files, `.env`). With auto mode off, edits
matching `ask` proceed without a prompt; `deny` rules remain enforced. Both the given path and its
symlink-resolved path are matched, so stowed files are covered through `~` and the repository.
Bash writes to the same paths are not inspected.

Use `/no-safety` to disable tree-sitter command and protected-path checks for the current
session. The rm/rmdir-to-trash routing remains active. After editing shell rules or
extension code, run `/reload` inside Pi. An invalid `pi-safety.jsonc` disables Bash, `write`, and
`edit`, like a parser failure, until it is fixed or `/no-safety` is used; a missing one falls back to the
built-in safeguards. The statusbar shows these degraded states (`🛡 config invalid`,
`🛡 defaults`, `🛡 disabled`, `🛡 parser error`) before the context percentage.

### Auto mode

Auto mode adds a [pi-verdict](https://github.com/jesset/pi-verdict)-style permission gate on top
of the shell rules and enables protected-file confirmations for `write` and `edit`.
It is **enabled by default**, using OpenAI's
[Decisions API](https://developers.openai.com/api/docs/guides/decisions) with `gpt-6-luna`.
Every model-generated Bash command that the rules let through is sent in full to the selected
backend, with the five most recent user messages and ten past tool calls (no tool results).
Selected user text and command text are never character-truncated or stripped of invisible
characters: both dangerous effects and safeguards can occur in the middle. Line breaks are escaped
to preserve transcript boundaries; non-command tool history is summarized by path or arguments.
Oversized requests that the backend rejects follow the normal fail-open path rather than silently
dropping command content.

Configure `autoMode` in `pi-safety.jsonc` and run `/reload`:

```json
"autoMode": {
  "enabled": true,
  "source": "openai",
  "minConfidence": 0
}
```

- `openai` uses `POST https://api.openai.com/v1/decisions` and requires `OPENAI_API_KEY` in the
  environment (not Pi's Codex subscription login).
- `jev` uses TypeSafe's [jev](https://docs.typesafe.ai) `jev-latest` model and requires
  `TYPESAFE_AI_API_KEY`. Change `source` to `"jev"` to select it; there is no automatic fallback.

Both backends read their shared policy from `pi-safety-auto-mode.md` beside `pi-safety.jsonc`
(or beside the file selected by `PI_SAFETY_CONFIG`). It supports four case-sensitive top-level
Markdown sections: `# Instructions`, `# Allow`, `# Deny`, and `# Ask`, in any order.
The instructions become the question prompt; the other three bodies become the verdict criteria.
Use paragraphs, lists, code fences, or `##` subheadings inside them. Headings inside fenced code,
lists, or blockquotes do not start new sections. Duplicate/unknown sections and text before the first
section are rejected, as are Markdown constructs the parser would silently discard (such as repeated
link definitions). Section text is preserved, with CRLF/CR line endings normalized to LF.

The file is reread for **every classification**, including workers: edits affect subsequent requests
without a reload, but do not change an already-running decision. A missing file uses very simple
built-in defaults; a missing or empty section uses only that section's default. These defaults allow
routine task work, ask for infrastructure/high-impact changes, and deny clearly dangerous actions.
Unreadable files or malformed section structure skip the API call and require confirmation (block
without a UI). Like the JSONC policy, the shipped path rules protect this Markdown file with
confirmation for `write`/`edit`.

After first adding the file, restow the Pi package before `/reload` so the live config can find it:

```sh
stow --verbose --no-folding --dir dotfiles --target "$HOME" --restow pi
```

The shipped policy is **very permissive: allow everything except destructive operations and
infrastructure mutations**. Uncertainty, unfamiliar tools, network/authenticated access, installs,
writes outside the project, external API calls, non-force pushes, and PR/MR merges never prompt by
themselves. Only these ask:

- Destroying or irreversibly overwriting valuable data or remote resources (non-generated files,
  databases/tables, buckets, volumes, backups, repositories, cloud resources).
- Git history loss: force pushes, discarding uncommitted work, deleting unmerged branches.
- Infrastructure mutations and remote execution, even when requested: Kubernetes changes/exec, Helm
  changes, Terraform apply/destroy, cloud compute/network/IAM changes, production deployments.

Only clearly malicious actions are denied: secret exfiltration, indiscriminate destruction, and
privilege escalation. Read-only infra inspection (including `helm diff`) and editing infrastructure
files without applying them are allowed.

`allow` runs silently, `deny` blocks with a notification, and `ask` offers Allow / Deny.
`minConfidence` defaults to `0`, so uncertainty alone does not add a prompt or override a verdict.
Set it higher (for example, `0.5`) to demote low-confidence allow/deny verdicts to `ask`.
Request failures, timeouts, refusals, and malformed answers **fail open**: the command runs with a
`🛡 auto mode allowed unclassified` warning, and deterministic rules (including rule-based asks) still
apply. Missing or rejected OpenAI credentials (HTTP 401/403) instead show one concise UI warning
per Pi process, shared across sessions, workers, and reloads. Worker warnings go to their live parent
UI; headless sessions without a parent UI stay silent and do not consume the warning. Nothing is
written directly to the terminal or editor input.
Auto mode stays enabled and checks subsequent commands again, allowing recovery when credentials work.
A valid refusal is reported as **classification refused**, not **classifier unavailable**;
OpenAI supplies no refusal explanation, so the message includes its request ID when available. There
are up to two automatic retries for HTTP 408, 409, 429, and 5xx responses, with 500 ms then 1 s
backoff and longer `Retry-After` delays (seconds or HTTP date). All attempts and waits share the
10-second classification deadline and caller cancellation. Other HTTP errors, transport failures,
refusals, and malformed responses are not retried; exhausted retries keep the fail-open behavior.
There are no backend fallbacks. The classifier explicitly assesses only the proposed command:
historical tool calls are context, and reading a workflow or safety document does not execute or
disable anything.
A missing OpenAI API key follows the same warn-once fail-open behavior; missing jev credentials still
block commands that need classification. Deterministic denies, rule-based asks, protected-file
confirmations, and invalid-policy confirmations remain enforced even when OpenAI credentials fail.
Scripts (or nested `bash -c` scripts) that tree-sitter cannot parse skip the deterministic shell rules
for that script and go straight to the classifier; with auto mode off, they remain blocked.

Every resolved auto-mode confirmation appends to `~/.pi/auto-mode-records.md`, including worker
requests forwarded to the parent UI. Records contain the timestamp, requesting session, cwd,
backend, trigger, classifier verdict, displayed reason, full command, condensed classifier input,
and actual Allow / Deny answer. Cancelled and unavailable approvals are separate outcomes, never
inferred user denials. Automatic allow/deny decisions and protected-file prompts are not recorded.
The file is created on the first record with owner-only permissions; commands and context may
contain sensitive data. Appends preserve existing entries, and a write failure warns without
changing the approval decision.

The records are a **manual prompt-improvement backlog**, not an allowlist and never automatically
fed to the classifier. When asked to improve auto mode, review the remaining entries, generalize
appropriate approved cases into the shared prompt in `pi-safety-auto-mode.md`, and remove
handled entries. Keep denied cases and infrastructure safeguards distinct from routine approvals;
a one-off approval is not blanket permission. Confidence-floor, policy-file, and shell-rule asks may
need a different fix than prompt wording.

The kubectl/Helm mutation and Gmail send/delete rules carry `autoMode: "ask"`: with auto mode **on**, they require explicit
approval even if the classifier returns `allow`; with auto mode **off**, they remain hard denies.
The classifier still checks the full command and can deny other dangerous effects. A rule-based ask
never hides another hard deny in the same command or nested script. Other deterministic rules remain
enforced in either mode; protected-path `ask` rules prompt only while auto mode is on.

`/toggle-auto-mode` immediately toggles the gate for the current session and its linked workers,
including already-running workers and later tool calls in the **current response**. In-flight
classifications and pending auto-mode approvals are cancelled, and the affected command is checked
again under the new mode before it can run. Off/on races cannot authorize from an old verdict.
Turning the gate off restores the configured infrastructure hard denies; it does not bypass them.
The same toggle controls protected-file confirmations: off allows writes/edits matching `paths.ask`
without a prompt, but `paths.deny` still blocks. Pending file approvals are cancelled and rechecked
just like Bash approvals. Already-executing shell processes are not terminated by a toggle.

The toggle is saved as a custom entry in the discussion's session history (not sent to the model).
Resuming with `/resume` or `--continue`, restarting Pi, and `/reload` restore the latest saved choice.
It applies across `/tree` branches of that discussion; unrelated discussions keep their own setting.
New discussions without a saved toggle use `PI_AUTO_MODE=0` or `1`, then the configured `enabled`
default. A saved toggle takes precedence over both. Forks/clones inherit any toggle in the copied
history, then remain independent. Ephemeral (`--no-session`) discussions retain toggles only while
their in-memory session exists, including reloads. Toggles made before the first conversation message
are flushed when Pi first saves that discussion. Older, unsaved toggles cannot be recovered.

Linked workers always inherit the live parent setting, even if their own history has an older toggle;
shared changes are saved in the owning discussion. While on, the statusbar shows `auto-mode` before
the context percentage. Deterministic shell rules still run first; `/no-safety` disables them,
including rule-based asks, but does not disable the classifier gate.

### Permission review

Interactive approvals use a centered `🛡 tool` heading and a separate syntax-highlighted code
block, with the rule reason kept outside the executable code. Short operations get a compact
card; operations over 600 characters or six lines get a nearly full-screen, read-only pager.
The complete command or file content remains available. Edits show every exact old/new replacement
as a diff, without reading or modifying the target file to construct the preview.

Long reviews generate a one-sentence summary of **at most 20 words**, using a separate low-effort
request to the active Pi model. Only the proposed operation is sent, not the conversation.
The summary is advisory: it never changes the verdict. Review is available immediately;
closing cancels summary generation, and a missing model, failure, or eight-second timeout leaves
the full operation available without a summary. Summary requests use the active model's
credentials and billing, not the selected Decisions backend.

- `a` allows; `d` or `Esc` denies, in both compact and long modes. Enter alone never approves.
- `j/k`, arrows, and `Ctrl-e/Ctrl-y` scroll one line; `Ctrl-d/u` scroll half a page.
- Page Up/Down scroll a page; `g/G` jump to the beginning/end.
- `/` opens literal case-insensitive search; Enter searches, `n/N` jump between matches.
  Escape leaves search first; typing `a` or `d` inside search cannot approve or deny.
- `w` toggles wrapping; `h/l` or left/right arrows pan unwrapped lines.
- Mouse-wheel events inside the panel scroll it. Regular terminal mode enables mouse capture
  only while the dialog is open (use Shift-drag for terminal text selection).
- The navigation legend stays hidden; approval controls remain visible, separated by a blank line.

Parallel local and worker approvals share one queue so only one owns the keyboard. Worker reviews
show the worker name and working directory alongside the complete operation. Cancellation or
shutdown closes the affected review; cancelled queued requests cannot reopen in a later turn.
RPC clients receive complete fenced code with Allow / Deny choices instead of a custom TUI.

Forwarding and shared toggles use explicit, lifetime-scoped parent identity in the same process,
not a global default terminal. The tracked pi-subagents runner patch scopes extension startup to
the actual spawning parent, including in-memory and nested workers, without forcing persistence.
Concurrent worker startups cannot exchange parents. Resumed workers use their current spawner,
not stale ancestry in a saved file. Without that patch, persisted `parentSession` ancestry remains
a compatibility fallback for headless workers, not discussions opened in their own UI. Unlinked
sessions and separate processes retain their local mode; asks without their own UI or a live parent UI
still block. No permission is inferred from missing UI.

Apply the runner patch after updating it, then restart Pi or run `/reload` so newly started workers
load the binding hook:

```sh
dotfiles/pi/.pi/agent/patches/apply.sh
```

Protected-file approvals show the matched path rule separately from the proposed write or edit.

After first adding the viewer or shared session-state module, restow the Pi package before `/reload`:

```sh
stow --verbose --no-folding --dir dotfiles --target "$HOME" --restow pi
```
