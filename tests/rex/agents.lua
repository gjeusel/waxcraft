-- Run from the repository root: just test rex
local agents = dofile("dotfiles/rex/.config/rex/agents.lua")

-- Titles: pi's, named or not, and Claude Code's spinner and resting marks.
local pi = agents.title_parts("π - Fix the login - waxcraft")
assert(pi.task == "Fix the login" and pi.project == "waxcraft", pi.task)
local unnamed = agents.title_parts("π - waxcraft")
assert(unnamed.task == "" and unnamed.project == "waxcraft")
local claude = agents.title_parts("✳ Refactor auth")
assert(claude.marker == "✳" and claude.task == "Refactor auth" and claude.project == nil)
assert(agents.title_parts("~/src/zefire").marker == nil)

-- Timestamps with a zone and a fraction, the same instant whatever the zone.
local paris = agents.parse_time("2026-12-10T15:02:29.999954+01:00")
local utc = agents.parse_time("2026-12-10T14:02:29Z")
assert(
  paris == utc and agents.parse_time("garbage") == nil,
  tostring(paris) .. " " .. tostring(utc)
)

-- A pi pane: its status gives the state, its message the name; a shell is no agent.
local function pane(id, title, owner, record)
  return {
    block_id = id,
    session_id = "s",
    title = { title = title, owner = { name = owner } },
    status = { records = record and { record } or {} },
  }
end

local working = agents.describe(pane("b1", "π - waxcraft", "node", {
  app = "pi",
  state = "working",
  msg = "Create Rex extension",
  updated_at = "2026-12-10T15:00:00+01:00",
}))
assert(working.state == "work" and working.app == "pi" and working.name == "Create Rex extension")
assert(working.project == "waxcraft")

local blocked = agents.describe(pane("b2", "π - Fix login - zefire", "node", {
  app = "pi",
  state = "blocked",
  updated_at = "2026-12-10T14:00:00+01:00",
}))
assert(blocked.state == "wait" and blocked.name == "Fix login" and blocked.project == "zefire")

assert(agents.describe(pane("b3", "~/src/zefire", "zsh", nil)) == nil)
assert(agents.describe(pane("b4", "⠂ Refactor", "claude", nil)).state == "work")
assert(agents.describe(pane("b5", "✳ Refactor", "claude", nil)).state == "done")

-- Lua sends an empty list as an object.
assert(agents.describe({ block_id = "b6", title = {}, status = { records = {} } }) == nil)

-- Needing you first, the longest waiting first; then working; then the latest done.
local sorted = agents.sort({
  { block_id = "d1", state = "done", since = 10 },
  { block_id = "w1", state = "wait", since = 50 },
  { block_id = "k1", state = "work", since = 5 },
  { block_id = "w2", state = "wait", since = 20 },
  { block_id = "d2", state = "done", since = 30 },
})
local order = {}
for _, agent in ipairs(sorted) do
  table.insert(order, agent.block_id)
end

assert(table.concat(order, " ") == "w2 w1 k1 d2 d1", table.concat(order, " "))

assert(agents.ago(45) == "45s" and agents.ago(600) == "10m" and agents.ago(187, true) == "3:07")
assert(agents.status_text({ state = "wait", since = 0 }, 65) == "needs you · 1:05")
assert(agents.status_text({ state = "work", since = 0 }, 65) == "working")
