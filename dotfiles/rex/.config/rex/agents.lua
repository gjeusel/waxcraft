-- Coding agents across every Rex session, inspired by https://github.com/benhid/rex-orbit: each pane
-- whose program reports its state (OSC 7501, as pi does) or that runs Claude Code is an agent, which
-- is working, needs you, or is done.
--
-- - `agents` toggles a float, 92% of the window, running rex-orbit in the Nord theme: a bot per
--   agent drawn with Kitty graphics, a click on one goes to its pane through `agents_show`. Without
--   rex-orbit, or node to run it, it picks an agent in the command palette instead.
-- - `agents_pick` picks an agent in the command palette, the ones needing you first, and jumps to it.
-- - `agents_next` jumps to the agent that has needed you the longest.
--
-- rex-orbit runs from ~/src/rex-orbit, a clone on its `pi` branch, which finds pi panes by their
-- status; `setup{ orbit = path }` names another.

local M = {}

local terminal = "com.superlogical.terminal"
local orbit_label = "rex-orbit"

-- ---- Agents ----

-- OSC 7501 states, as the three a person cares about, plus idle and error, drawn apart.
local STATES = {
  working = "work",
  blocked = "wait",
  error = "error",
  done = "done",
  idle = "idle",
}

-- Needing you first, then working, then resting.
local RANK = { wait = 1, error = 2, work = 3, done = 4, idle = 5 }

-- Seconds between the local clock and UTC, to read the server's timestamps.
local function utc_offset()
  local now = os.time()

  return os.difftime(now, os.time(os.date("!*t", now)))
end

-- An RFC 3339 time, such as 2026-12-10T15:02:29.99+01:00, in seconds since the epoch, or nil.
function M.parse_time(text)
  if type(text) ~= "string" then
    return nil
  end

  local y, mo, d, h, mi, s, zone = text:match("^(%d+)-(%d+)-(%d+)T(%d+):(%d+):(%d+)[%.%d]*(.*)$")
  if y == nil then
    return nil
  end

  local zone_seconds = 0
  local sign, zh, zm = zone:match("^([+-])(%d%d):?(%d%d)$")
  if sign then
    zone_seconds = (tonumber(zh) * 3600 + tonumber(zm) * 60) * (sign == "-" and -1 or 1)
  end

  -- os.time reads the fields as local time: undo that, then the timestamp's own zone.
  local fields = {
    year = tonumber(y),
    month = tonumber(mo),
    day = tonumber(d),
    hour = tonumber(h),
    min = tonumber(mi),
    sec = tonumber(s),
    isdst = false,
  }

  return os.time(fields) + utc_offset() - zone_seconds
end

-- A pane title as its task and its project. Pi titles it "π - Fix the login - waxcraft", the task
-- only once named; Claude Code starts it with a spinner while it works and a ✳ when it rests.
function M.title_parts(title)
  local text = (title or ""):gsub("^%s+", ""):gsub("%s+$", "")
  local first = text:match("^[%z\1-\127\194-\244][\128-\191]*") or ""
  local is_pi = first == "π"
  local marker = first ~= "" and not is_pi and not first:find("^[%w~/%.]") and first or nil
  if is_pi or marker then
    text = text:sub(#first + 1):gsub("^[%s%-]+", "")
  end

  local parts = {}
  for part in (text .. " - "):gmatch("(.-) %- ") do
    table.insert(parts, part)
  end

  local project = is_pi and table.remove(parts) or nil

  return { task = table.concat(parts, " - "), project = project, marker = marker }
end

-- The agent in a terminal pane, or nil. `pane` holds the `title` and `program_status` methods'
-- results, and the IDs and labels that place it.
function M.describe(pane)
  local records = pane.status and pane.status.records
  records = type(records) == "table" and records or {}

  local root
  for _, record in ipairs(records) do
    if record.id == nil then
      root = record
    end
  end

  root = root or records[1]
  local title = pane.title or {}
  local owner = title.owner and title.owner.name
  local parts = M.title_parts(title.title)

  local state, app, since
  if root and STATES[root.state] then
    state = STATES[root.state]
    app = root.effective_app or root.app or owner
    since = M.parse_time(root.updated_at)
  elseif owner == "claude" then
    state = (parts.marker == nil or parts.marker == "✳") and "done" or "work"
    app = "claude"
  else
    return nil
  end

  local task = root and (root.title or root.msg) or nil
  if task == nil or task == "" then
    task = parts.task ~= "" and parts.task or nil
  end

  return {
    block_id = pane.block_id,
    session_id = pane.session_id,
    window_id = pane.window_id,
    session = pane.session_label,
    tab = pane.window_label,
    app = app or "agent",
    state = state,
    since = since,
    project = parts.project,
    name = task or parts.project or pane.window_label or app or "agent",
  }
end

-- Needing you first, the longest waiting first; then working, then the latest done first.
function M.sort(agents)
  table.sort(agents, function(a, b)
    if RANK[a.state] ~= RANK[b.state] then
      return RANK[a.state] < RANK[b.state]
    end

    local a_since, b_since = a.since or 0, b.since or 0
    if a_since ~= b_since then
      if a.state == "wait" or a.state == "error" then
        return a_since < b_since
      end

      return a_since > b_since
    end

    return a.block_id < b.block_id
  end)

  return agents
end

-- Lua sends an empty list as {}.
local function list(value)
  return type(value) == "table" and value or {}
end

-- Every agent in every session, sorted. Works in actions and in `rex do` scripts.
function M.scan()
  local agents = {}
  local sessions = rex.call("session.list") or {}
  for _, session in ipairs(list(sessions.sessions)) do
    local sid = session.session_id
    local view = rex.call("session.view", { session_id = sid }) or {}
    local tabs = {}
    for _, window in ipairs(list(view.windows)) do
      tabs[window.window_id] = window.label
    end

    -- A script isn't always attached to every session: attach and ask again, else skip it.
    local blocks = rex.call("session.list_blocks", { session_id = sid })
    if blocks == nil and rex.call("session.attach", { session_id = sid }) then
      blocks = rex.call("session.list_blocks", { session_id = sid })
    end

    blocks = blocks or {}
    for _, block in ipairs(list(blocks.blocks)) do
      if block.creator_name == terminal and block.placement == "placed" then
        local function method(name)
          local args = { session_id = sid, block_id = block.block_id, method = name }

          return rex.call("block.method", args)
        end

        local agent = M.describe({
          block_id = block.block_id,
          session_id = sid,
          window_id = block.window_id,
          session_label = session.label,
          window_label = tabs[block.window_id],
          title = method("title"),
          status = method("program_status"),
        })
        if agent then
          table.insert(agents, agent)
        end
      end
    end
  end

  return M.sort(agents)
end

-- A duration as `12s`, `4m` or `2h`; waits as a clock, `3:07`.
function M.ago(seconds, clock)
  seconds = math.max(0, math.floor(seconds or 0))
  if clock then
    return ("%d:%02d"):format(math.floor(seconds / 60), seconds % 60)
  end

  if seconds < 60 then
    return seconds .. "s"
  elseif seconds < 3600 then
    return math.floor(seconds / 60) .. "m"
  elseif seconds < 86400 then
    return math.floor(seconds / 3600) .. "h"
  end

  return math.floor(seconds / 86400) .. "d"
end

local WORDS = {
  wait = "needs you",
  error = "failed",
  work = "working",
  done = "done",
  idle = "idle",
}

function M.status_text(agent, now)
  local word = WORDS[agent.state]
  if agent.since == nil or agent.state == "work" then
    return word
  end

  local waiting = agent.state == "wait" or agent.state == "error"

  return word .. " · " .. M.ago(now - agent.since, waiting)
end

-- Focus the agent's pane; switching the app to another session is the client's to do.
local function jump(agent, from_session)
  local focused, err =
    rex.call("session.focus_block", { session_id = agent.session_id, block_id = agent.block_id })
  if focused == nil then
    return nil, err
  end

  if agent.session_id == from_session then
    return true
  end

  rex.client.queue("session.select", { session_id = agent.session_id, window_id = agent.window_id })

  return true
end

-- ---- Actions ----

local ICONS =
  { wait = "person", error = "person", work = "clock", done = "star", idle = "terminal" }

-- Close the session's rex-orbit float if there is one, else open it over the pane's window, or the
-- active one, centred on 92% of its width and height.
local function toggle_orbit(ctx, dir)
  local window_id
  local blocks = rex.session.list_blocks({}) or {}
  for _, block in ipairs(list(blocks.blocks)) do
    if block.label == orbit_label then
      rex.call("block.close", { session_id = ctx.session_id, block_id = block.block_id })

      return { closed = block.block_id }
    end

    if block.block_id == ctx.block_id then
      window_id = block.window_id
    end
  end

  if window_id == nil then
    local view, view_err = rex.session.view({})
    if view == nil then
      error(view_err, 0)
    end

    window_id = view.active_window_id
  end

  -- Through the login shell, which puts node on the PATH. A missing clone or node explains itself
  -- in the float and waits for a key, instead of a pane that flashes and closes.
  local script = dir .. "/bin/rex-orbit.mjs"
  local launch = table.concat({
    'if [ ! -f "$1" ]; then',
    "  printf 'rex-orbit is not installed: no %s\\n\\n' \"$1\"",
    "  printf 'Clone https://github.com/benhid/rex-orbit to %s,\\n' \"$2\"",
    "  printf 'on its pi branch (the one that finds pi agents),\\n'",
    "  printf 'or point agents.setup{ orbit = path } to a checkout.\\n'",
    "elif ! command -v node >/dev/null; then",
    "  printf 'rex-orbit needs Node.js 20 or newer, and node is not on the PATH.\\n'",
    "else",
    '  node "$1" --theme nord',
    -- 0 on `q`, 130 on ctrl+c: rex-orbit quit rather than failed.
    '  status=$?; if [ "$status" -eq 0 ] || [ "$status" -eq 130 ]; then exit 0; fi',
    "  printf '\\nrex-orbit stopped with an error, above.\\n'",
    "fi",
    "printf '\\nPress a key to close.'",
    "read -r -n 1 _ 2>/dev/null || read -r _",
  }, "\n")

  local opened, err = rex.session.new_layer({
    window_id = window_id,
    bounds = { 0.04, 0.04, 0.92, 0.92 },
    focus = true,
    layout = {
      block = {
        flavor = terminal .. ".shell",
        label = orbit_label,
        options = {
          cwd = dir,
          command = { "sh", "-c", launch, "rex-orbit", script, dir },
          exit = { quick_exit_threshold_ms = 0 },
        },
      },
    },
  })
  if opened == nil then
    error(err, 0)
  end

  return { opened = opened.block_ids[1] }
end

-- Whether rex-orbit can run: its clone is there, and node is on the PATH of the login shell the
-- float starts it through.
local function orbit_runs(dir)
  local file = io.open(dir .. "/bin/rex-orbit.mjs", "r")
  if file == nil then
    return false
  end

  file:close()

  -- Older Rex builds have no `rex.exec.session`: run it locally through a login shell instead.
  local probe = { "sh", "-c", "command -v node" }
  local node = type(rex.exec.session) == "function" and rex.exec.session(probe, { timeout = 5 })
    or rex.exec({ "zsh", "-lc", "command -v node" }, { timeout = 5 })

  return node ~= nil and node.ok
end

-- Pick an agent in the command palette, the ones needing you first, and jump to it.
local function pick(ctx)
  local agents = M.scan()
  local now, items, by_id = os.time(), {}, {}
  for _, agent in ipairs(agents) do
    by_id[agent.block_id] = agent
    local where = { agent.session, agent.tab, agent.app }
    local parts = {}
    for _, part in ipairs(where) do
      if part and part ~= "" then
        table.insert(parts, part)
      end
    end

    table.insert(items, {
      id = agent.block_id,
      title = agent.name,
      subtitle = table.concat(parts, " › "),
      icon = ICONS[agent.state],
      detail = M.status_text(agent, now),
    })
  end

  local placeholder = #agents == 0 and "No agent is running" or "Filter agents"
  local id = rex.ui.pick({ title = "Agents", placeholder = placeholder, items = items })
  if id == nil or by_id[id] == nil then
    return
  end

  local ok, err = jump(by_id[id], ctx.session_id)
  if not ok then
    error(err, 0)
  end
end

-- Options, all optional:
-- - orbit: the rex-orbit checkout, ~/src/rex-orbit by default.
function M.setup(opts)
  opts = opts or {}
  local orbit_dir = opts.orbit or (os.getenv("HOME") .. "/src/rex-orbit")

  rex.action({
    name = "agents",
    title = "Agents: Show Agents",
    category = "Workflows",
    keywords = "agents orbit rex-orbit bots dino pi claude status working blocked waiting done jump",
    run = function(ctx)
      local open = false
      for _, block in ipairs(list((rex.session.list_blocks({}) or {}).blocks)) do
        open = open or block.label == orbit_label
      end

      -- An open float closes on the same key, whatever the checks would say now.
      if open or orbit_runs(orbit_dir) then
        return toggle_orbit(ctx, orbit_dir)
      end

      return pick(ctx)
    end,
  })

  rex.action({
    name = "agents_pick",
    title = "Agents: Go to Agent…",
    category = "Workflows",
    keywords = "agents pi claude status working blocked waiting done jump list fuzzy",
    run = pick,
  })

  rex.action({
    name = "agents_next",
    title = "Agents: Go to Agent Needing You",
    category = "Workflows",
    keywords = "agents pi claude blocked waiting needs you next",
    run = function(ctx)
      for _, agent in ipairs(M.scan()) do
        if agent.state == "wait" or agent.state == "error" then
          local ok, err = jump(agent, ctx.session_id)
          if not ok then
            error(err, 0)
          end

          return { block_id = agent.block_id }
        end
      end

      return { block_id = nil }
    end,
  })

  -- Run by rex-orbit through AppleScript's `perform`: queued from inside the app, `session.select`
  -- needs no Remote Control, and the app shows the window the server focused, in whichever session.
  rex.action({
    name = "agents_show",
    title = "Agents: Show Focused Agent",
    category = "Workflows",
    run = function(ctx)
      local path = os.getenv("TMPDIR") .. "/rex-orbit-target"
      local file = io.open(path, "r")
      if file == nil then
        return
      end

      local target = rex.json.decode(file:read("*a"))
      file:close()
      os.remove(path)
      rex.client.queue(
        "session.select",
        { session_id = target.session_id, window_id = target.window_id }
      )
    end,
  })
end

return M
