-- Run from the repository root: just test rex
local thumbs = dofile("dotfiles/rex/.config/rex/thumbs.lua")

local function texts(line)
  local found = {}
  for _, match in ipairs(thumbs.find(line, thumbs.PATTERNS)) do
    table.insert(found, line:sub(match.first, match.last))
  end

  return table.concat(found, " | ")
end

local cases = {
  { "see https://example.com/a?b=1.", "https://example.com/a?b=1" },
  { "(https://example.com/x)", "https://example.com/x" },
  { "[docs](https://x.io/doc) here", "https://x.io/doc" },
  { "git@github.com:fcsonline/tmux-thumbs.git", "git@github.com:fcsonline/tmux-thumbs.git" },
  { "--- a/src/main.rs", "src/main.rs" },
  { "+++ b/src/state.rs", "src/state.rs" },
  { "error at src/upload/retry.rs:42:17: boom", "src/upload/retry.rs:42:17" },
  { "cd ~/src/waxcraft/", "~/src/waxcraft/" },
  { "9f2c4e1 fix: handle empty input", "9f2c4e1" },
  { "deadbeefcafe0123456789abcdef0123456789ab", "deadbeefcafe0123456789abcdef0123456789ab" },
  { "id 123e4567-e89b-12d3-a456-426614174000", "123e4567-e89b-12d3-a456-426614174000" },
  { "listen 127.0.0.1:8080 and 999.1.1.1", "127.0.0.1:8080" },
  { "color #ff00aa, ptr 0x7ffee4", "#ff00aa | 0x7ffee4" },
  { "took 12345 ms, not 123", "12345" },
  { "sha256:" .. ("ab"):rep(32), "sha256:" .. ("ab"):rep(32) },
  { "release-candidate words only", "" },
}

for _, case in ipairs(cases) do
  local got = texts(case[1])
  assert(got == case[2], ("%q: expected %q, got %q"):format(case[1], case[2], got))
end

-- Hints: unique, none a prefix of another, the first letters single.
local hints = thumbs.hints("abc", 5)
assert(table.concat(hints, " ") == "a b ca cb cc", table.concat(hints, " "))
for i, hint in ipairs(thumbs.hints(thumbs.ALPHABETS.qwerty, 200)) do
  for j, other in ipairs(thumbs.hints(thumbs.ALPHABETS.qwerty, 200)) do
    assert(i == j or other:sub(1, #hint) ~= hint, hint .. " starts " .. other)
  end
end

-- Unwrapped lines from the vt format, styles dropped, cursor moves as spaces: the last ones that
-- fit the screen's rows. The same text keeps one hint, and the bottom gets the shortest.
local vt = "old\r\nopen https://e.io/x now\r\na\27[7Cb https://e.io/x\r\n"
  .. "\27[0m\27[38;5;1mred\27[0m λ 9f2c4e1\r\n"
local lines, rows = thumbs.screen_lines(vt, 5, 15)
assert(#lines == 3 and rows == 5, #lines .. " lines, " .. rows .. " rows")
assert(lines[1].text == "open https://e.io/x now" and lines[1].rows == 2)
assert(lines[2].text == "a       b https://e.io/x" and lines[3].text == "red λ 9f2c4e1")
assert(#lines[3].chars == 13 and lines[3].char_at[6] == 5 and lines[3].char_at[7] == 6)

local marks = thumbs.marks(lines, thumbs.PATTERNS, "asdf")
assert(#marks == 3)
assert(marks[1].text == "9f2c4e1" and marks[1].hint == "a" and marks[1].chars[1] == 7)
assert(marks[2].hint == "s" and marks[3].hint == "s")
assert(marks[3].line == 1 and marks[3].chars[1] == 6 and marks[3].chars[2] == 19)

-- A wide character takes two cells, and moves to the next row rather than straddle it.
local wide = thumbs.line("ab中文x", 4)
assert(wide.chars[3].column == 2 and wide.chars[4].column == 4 and wide.chars[5].column == 6)
assert(wide.rows == 2)
local pushed = thumbs.line("abc中", 4)
assert(pushed.chars[4].column == 4 and pushed.rows == 2)

-- The top line can start above the screen: its bottom rows still show, and their matches.
local cut = thumbs.screen_lines(("x"):rep(15) .. " https://e.io/a\r\nend\r\n", 3, 10)
assert(#cut == 2 and cut[1].text == "xxxxx https://e.io/a" and cut[1].rows == 2, cut[1].text)
assert(thumbs.marks(cut, thumbs.PATTERNS, "asdf")[1].text == "https://e.io/a")

-- Long lines that only look like matches, longer than a screen: their search stays linear.
for _, long in ipairs({
  ("abcdefgh"):rep(4000),
  ("["):rep(32000) .. "]( ",
  "https://e.io/" .. ("x)"):rep(8000),
}) do
  local started = os.clock()
  thumbs.find(long, thumbs.PATTERNS)
  assert(os.clock() - started < 1, "slow search: " .. (os.clock() - started) .. "s")
end

assert(thumbs.trim("https://e.io/a_(b)).") == "https://e.io/a_(b)")

-- A screen's worth of characters, more than Rex's Lua can concatenate in one table.concat call.
local many = {}
for i = 1, 20000 do
  many[i] = "x"
end

assert(thumbs.concat(many) == ("x"):rep(20000))

print("thumbs: ok")
