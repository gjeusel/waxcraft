-- Hints on the focused pane's screen, as tmux-thumbs does: each URL, path, hash, UUID, IP address and
-- long number gets a short hint. Typing it copies the text, its uppercase also pastes the text into
-- the pane, and Space starts a multiple selection that Space or Enter copies, joined by spaces.
-- Backspace erases the last letter typed, Esc cancels, as the key that opened the hints does.
--
-- All Lua: the `thumbs` action opens a float over the pane, with the pane's size, that runs this file
-- with `rex do`. The script reads the keys from its own terminal, so it needs no helper program, nor a
-- `rex do` call for each key.
--
-- Patterns, alphabets and the hint algorithm come from https://github.com/fcsonline/tmux-thumbs, by
-- way of its Rex ports https://github.com/chaosteil/rex-thumbs and
-- https://github.com/sfrieds3/rex-thumbs.

local M = {}

local terminal = "com.superlogical.terminal"
-- This file, which the float runs again.
local source = debug.getinfo(1, "S").source:gsub("^@", "")

M.ALPHABETS = {
  numeric = "1234567890",
  abcd = "abcd",
  qwerty = "asdfqwerzxcvjklmiuopghtybn",
  ["qwerty-homerow"] = "asdfjklgh",
  ["qwerty-left-hand"] = "asdfqwerzcxv",
  ["qwerty-right-hand"] = "jkluiopmyhn",
  azerty = "qsdfazerwxcvjklmuiopghtybn",
  ["azerty-homerow"] = "qsdfjkmgh",
  ["azerty-left-hand"] = "qsdfazerwxcv",
  ["azerty-right-hand"] = "jklmuiophyn",
  qwertz = "asdfqweryxcvjkluiopmghtzbn",
  ["qwertz-homerow"] = "asdfghjkl",
  ["qwertz-left-hand"] = "asdfqweryxcv",
  ["qwertz-right-hand"] = "jkluiopmhzn",
  dvorak = "aoeuqjkxpyhtnsgcrlmwvzfidb",
  ["dvorak-homerow"] = "aoeuhtnsid",
  ["dvorak-left-hand"] = "aoeupqjkyix",
  ["dvorak-right-hand"] = "htnsgcrlmwvz",
  colemak = "arstqwfpzxcvneioluymdhgjbk",
  ["colemak-homerow"] = "arstneiodh",
  ["colemak-left-hand"] = "arstqwfpzxcv",
  ["colemak-right-hand"] = "neioluymjhk",
}

-- ---- Matching ----

-- Each pattern is a Lua pattern, where two position captures `()` narrow the part to copy, and:
-- - word: no letter, digit or `_` touches the match on either side. Rex's Lua has no %f frontier.
-- - trim: drop the punctuation that ends a sentence, and a `)` without its `(`.
-- - valid: a function that accepts the copied text, before the suffix.
-- - suffix: a pattern that may follow the match up to twice, such as a path's line and column.
-- - min, max: limits on the length of the copied text.
-- - literal: plain text that each match holds, which skips the lines without it.
-- - head: with literal, the class of the characters that start a match before its literal. The search
--   finds the literal, then backs up over them, at most `max_head`: an unanchored pattern that starts
--   with a repetition, such as a URL's scheme, would rescan the rest of a long line from each byte.
-- When two patterns match at the same column, the first in the list wins.

local url_tail = "[^%s<>\"'`]+"

local function ipv4(text)
  for octet in text:gmatch("%d+") do
    if #octet > 3 or tonumber(octet) > 255 then
      return false
    end
  end

  return true
end

local max_head = 256

M.PATTERNS = {
  { pattern = "%[[^%]]*%]%(()[^%)%s]+()%)", literal = "](", head = "[^%]]" }, -- markdown link: its URL
  { pattern = "%a[%w+.%-]*://" .. url_tail, literal = "://", head = "[%w+.%-]", trim = true }, -- URL
  { pattern = "git@[%w.%-]+:" .. url_tail, literal = "git@", trim = true }, -- scp-like git remote
  { pattern = "^%-%-%- a/()%S+()" }, -- diff
  { pattern = "^%+%+%+ b/()%S+()" },
  { pattern = "sha256:" .. ("%x"):rep(64), literal = "sha256:", word = true }, -- docker digest
  {
    pattern = ("%x"):rep(8) .. ("%-" .. ("%x"):rep(4)):rep(3) .. "%-" .. ("%x"):rep(12),
    literal = "-",
    word = true,
  },
  {
    pattern = "[%w_.~@+%-]*/[%w_.~@+%-/]+",
    literal = "/",
    head = "[%w_.~@+%-]",
    trim = true,
    suffix = ":%d+",
  }, -- path[:line[:column]]
  { pattern = "#" .. ("%x"):rep(6), literal = "#", word = true }, -- color
  {
    pattern = "%d+%.%d+%.%d+%.%d+",
    literal = ".",
    head = "%d",
    word = true,
    valid = ipv4,
    suffix = ":%d+",
  }, -- IPv4[:port]
  { pattern = "0x%x+", literal = "0x", word = true }, -- address
  { pattern = "%x+", word = true, min = 7, max = 40 }, -- git hash
  { pattern = "%d+", word = true, min = 4 }, -- number
}

-- table.concat, in chunks: Rex's Lua pushes every item on its stack, which overflows its registry
-- between 2000 and 4000 items, less than a screen's characters.
function M.concat(list)
  local chunks = {}
  for i = 1, #list, 1000 do
    table.insert(chunks, table.concat(list, "", i, math.min(#list, i + 999)))
  end

  return table.concat(chunks)
end

local function is_word(line, i)
  return i >= 1 and i <= #line and line:sub(i, i):find("[%w_]") ~= nil
end

-- Bytes scanned from the end, not patterns anchored with `$`, which Lua tries from every byte.
function M.trim(text)
  local _, opened = text:gsub("%(", "")
  local _, closed = text:gsub("%)", "")
  local last = #text
  while last > 0 do
    local byte = text:sub(last, last)
    if byte:find("[.,;:!?'\"]") then
      last = last - 1
    elseif byte == ")" and closed > opened then
      last, closed = last - 1, closed - 1
    else
      break
    end
  end

  return text:sub(1, last)
end

-- `line:find(p.pattern, init)`, through the literal when the pattern has a head.
local function find_from(p, line, init)
  if p.head == nil then
    return line:find(p.pattern, init)
  end

  local anchored = "^" .. p.pattern
  local at = init
  while true do
    local literal = line:find(p.literal, at, true)
    if literal == nil then
      return nil
    end

    local head = literal
    while head > init and literal - head < max_head and line:sub(head - 1, head - 1):find(p.head) do
      head = head - 1
    end

    -- The leftmost start, as the unanchored search finds.
    for start = head, literal do
      local found = { line:find(anchored, start) }
      if found[1] ~= nil then
        return unpack(found)
      end
    end

    at = literal + 1
  end
end

-- The first match of `p` in `line` from byte `init`: where the whole match starts and stops, and the
-- first and last byte of the part to copy.
local function search(p, line, init)
  local anchored = p.pattern:sub(1, 1) == "^"
  while init <= #line and not (anchored and init > 1) do
    local start, stop, first, last = find_from(p, line, init)
    if start == nil then
      return nil
    end

    if type(first) == "number" then
      last = last - 1
    else
      first, last = start, stop
    end

    if p.trim then
      last = first + #M.trim(line:sub(first, last)) - 1
    end

    local valid = last >= first and (p.valid == nil or p.valid(line:sub(first, last)))
    for _ = 1, p.suffix and 2 or 0 do
      local _, suffix_stop = line:find("^" .. p.suffix, last + 1)
      if suffix_stop == nil then
        break
      end

      last = suffix_stop
    end

    local length = last - first + 1
    local fits = (p.min == nil or length >= p.min) and (p.max == nil or length <= p.max)
    local bounded = not p.word or not (is_word(line, first - 1) or is_word(line, last + 1))
    stop = math.max(stop, last)
    if valid and fits and bounded then
      return { start = start, stop = stop, first = first, last = last }
    end

    -- Past the match, even an empty one of a user's pattern.
    init = math.max(start, stop) + 1
  end

  return nil
end

-- The matches in a line, left to right, without overlaps.
function M.find(line, patterns)
  local found, next_match, init = {}, {}, 1
  for i, p in ipairs(patterns) do
    if p.literal ~= nil and not line:find(p.literal, 1, true) then
      next_match[i] = false
    end
  end

  while true do
    local best
    for i, p in ipairs(patterns) do
      -- A pattern's next match stays valid until the scan passes its start; false: no more matches.
      local match = next_match[i]
      if match == nil or (match and match.start < init) then
        match = search(p, line, init) or false
        next_match[i] = match
      end

      if match and (best == nil or match.start < best.start) then
        best = match
      end
    end

    if best == nil then
      return found
    end

    table.insert(found, best)
    init = math.max(best.start, best.stop) + 1
  end
end

-- `count` hints, none the start of another: the first letters stay single, and the last ones become
-- the prefixes of two-letter hints, as tmux-thumbs does. Matches beyond the square of the alphabet's
-- length get none.
function M.hints(alphabet, count)
  local letters = {}
  for letter in alphabet:gmatch(".") do
    table.insert(letters, letter)
  end

  local single, double = { unpack(letters) }, {}
  while #single + #double < count and #single > 0 do
    local prefix = table.remove(single)
    local expanded = {}
    for i = 1, math.min(#letters, count - #single - #double) do
      table.insert(expanded, prefix .. letters[i])
    end

    for _, hint in ipairs(double) do
      table.insert(expanded, hint)
    end

    double = expanded
  end

  local hints = {}
  for _, list in ipairs({ single, double }) do
    for _, hint in ipairs(list) do
      if #hints < count then
        table.insert(hints, hint)
      end
    end
  end

  return hints
end

-- ---- Screen ----

-- A row of the vt format as plain text: escape sequences dropped, a cursor move forward as spaces.
local function plain(row)
  row = row:gsub("\27%][^\7\27]*\7", ""):gsub("\27%][^\27]*\27\\", "")
  row = row:gsub("\27%[([0-9;:?<=>]*)[ -/]*([@-~])", function(count, final)
    return final == "C" and (" "):rep(tonumber(count) or 1) or ""
  end)

  return (row:gsub("\27[()*+]%w", ""):gsub("\27.", ""):gsub("%c", ""))
end

-- The display width of a UTF-8 character: 0 for combining marks, 2 for the wide East Asian and
-- emoji ranges, 1 otherwise. Close enough for hints, which only need the cells to line up.
local function width(char)
  local a, b, c, d = char:byte(1, 4)
  local code = a < 0x80 and a
    or a < 0xE0 and (a % 0x20) * 0x40 + (b or 0) % 0x40
    or a < 0xF0 and ((a % 0x10) * 0x40 + (b or 0) % 0x40) * 0x40 + (c or 0) % 0x40
    or (((a % 0x08) * 0x40 + (b or 0) % 0x40) * 0x40 + (c or 0) % 0x40) * 0x40 + (d or 0) % 0x40
  local combining = (code >= 0x300 and code <= 0x36F)
    or (code >= 0x200B and code <= 0x200F)
    or (code >= 0xFE00 and code <= 0xFE0F)
  if combining then
    return 0
  end

  local wide = (code >= 0x1100 and code <= 0x115F)
    or (code >= 0x2E80 and code <= 0xA4CF)
    or (code >= 0xAC00 and code <= 0xD7A3)
    or (code >= 0xF900 and code <= 0xFAFF)
    or (code >= 0xFE30 and code <= 0xFE4F)
    or (code >= 0xFF00 and code <= 0xFF60)
    or (code >= 0xFFE0 and code <= 0xFFE6)
    or (code >= 0x1F300 and code <= 0x1FAFF)
    or (code >= 0x20000 and code <= 0x3FFFD)

  return wide and 2 or 1
end

-- A line of the screen, the text one program wrote, as its characters, each with the column it
-- starts at from 0, and the character of each byte. A character never straddles two rows, so a wide
-- one that would is pushed to the next, as terminals do.
function M.line(text, columns)
  local chars, char_at, column = {}, {}, 0
  for start, char in text:gmatch("()([%z\1-\127\194-\244][\128-\191]*)") do
    local w = width(char)
    if w == 2 and column % columns == columns - 1 then
      column = column + 1
    end

    table.insert(chars, { text = char, start = start, column = column, width = w })
    for byte = start, start + #char - 1 do
      char_at[byte] = #chars
    end

    column = column + w
  end

  return {
    text = text,
    chars = chars,
    char_at = char_at,
    rows = math.max(1, math.ceil(column / columns)),
  }
end

-- The last lines of a vt format, unwrapped, that fill `count` rows of `columns`: the screen's.
function M.screen_lines(vt, count, columns)
  local texts = {}
  for text in vt:gmatch("(.-)\r\n") do
    table.insert(texts, text)
  end

  local lines, rows = {}, 0
  for index = #texts, 1, -1 do
    local line = M.line(plain(texts[index]), columns)
    local room = count - rows
    if line.rows > room then
      -- The top line can start above the screen: keep its bottom rows, from a row's first byte.
      local skipped = (line.rows - room) * columns
      for _, char in ipairs(line.chars) do
        if char.column >= skipped then
          line = M.line(line.text:sub(char.start), columns)
          break
        end
      end

      if line.rows <= room then
        table.insert(lines, 1, line)
        rows = rows + line.rows
      end

      break
    end

    rows = rows + line.rows
    table.insert(lines, 1, line)
  end

  -- The rows of the bottom line are the bottom rows of the screen: a cleared screen moves up.
  return lines, rows
end

-- The matches of the lines, each distinct text with one hint: the shortest for the bottom lines,
-- nearest to the prompt.
function M.marks(lines, patterns, alphabet)
  local marks, texts, seen = {}, {}, {}
  for index = #lines, 1, -1 do
    local line = lines[index]
    for _, match in ipairs(M.find(line.text, patterns)) do
      local text = line.text:sub(match.first, match.last)
      table.insert(marks, { line = index, first = match.first, last = match.last, text = text })
      if not seen[text] then
        seen[text] = true
        table.insert(texts, text)
      end
    end
  end

  local hints, hint_of = M.hints(alphabet, #texts), {}
  for index, text in ipairs(texts) do
    hint_of[text] = hints[index]
  end

  for _, mark in ipairs(marks) do
    mark.hint = hint_of[mark.text]
    local line = lines[mark.line]
    mark.chars = { line.char_at[mark.first], line.char_at[mark.last] }
  end

  return marks
end

-- The user's patterns, as Lua pattern strings or tables like M.PATTERNS', then the built-in ones.
local function compile(extra)
  local patterns = {}
  for _, p in ipairs(extra or {}) do
    table.insert(patterns, type(p) == "string" and { pattern = p } or p)
  end

  for _, p in ipairs(M.PATTERNS) do
    table.insert(patterns, p)
  end

  return patterns
end

local function check(result, err)
  if result == nil then
    error(err, 0)
  end

  return result
end

-- A command's result, or an error with its stderr.
local function run_ok(argv, opts)
  local result = check(rex.exec(argv, opts))
  if not result.ok then
    error(("%s failed: %s"):format(argv[1], result.stderr), 0)
  end

  return result
end

-- The most of the history read, at the end of the format: one reply. Rex formats the whole history
-- on each call, so a long one costs that call, but only the tail is sent and parsed.
local max_tail = 983040

-- The end of the block's vt format, unwrapped, holding at least `count` lines when the history
-- does, else as much as `max_tail` allows.
local function tail(block_id, size, count)
  local reply = check(rex.block.call(terminal, "format", {
    block_id = block_id,
    format = "vt",
    unwrap = true,
    max_bytes = 1,
  }))
  if reply.id == nil then
    return reply.content
  end

  -- A screen of plain rows, with room for their styles.
  local budget = math.min(max_tail, size.rows * (size.columns + 2) * 4)
  while true do
    local offset = math.max(0, reply.total - budget)
    local vt = check(rex.block.call(terminal, "blob_read", {
      block_id = block_id,
      id = reply.id,
      offset = offset,
      max_bytes = max_tail,
    })).data

    -- Read from the middle of the format, the first line can start in an escape sequence: drop it.
    if offset > 0 then
      vt = vt:gsub("^.-\r\n", "", 1)
    end

    local _, lines = vt:gsub("\r\n", "")
    if offset == 0 or lines + 1 >= count or budget >= max_tail then
      return vt
    end

    budget = math.min(max_tail, budget * 4)
  end
end

-- The block's screen: its lines, the rows they fill, and its size.
local function screen(block_id)
  local size = check(rex.block.call(terminal, "size", { block_id = block_id }))
  local lines, rows =
    M.screen_lines(tail(block_id, size, size.rows) .. "\r\n", size.rows, size.columns)

  return { lines = lines, rows = rows, columns = size.columns, height = size.rows }
end

-- ---- Picker ----

local styles = {
  text = "\27[0;2m",
  match = "\27[0;32m",
  picked = "\27[0;1;34m",
  hint = "\27[0;1;30;43m",
}

-- The screen with the hints, its bottom row on the float's bottom row: a hint covers the first
-- characters of its text, even across a wrap, and the hints that don't start with the letters
-- typed go dim. Lines above the float's top are left out.
local function render(st, height)
  local out = { "\27[?25l\27[?7l\27[0m\27[2J" }
  local row = height - st.screen.rows
  for index, line in ipairs(st.screen.lines) do
    local style = {}
    for char = 1, #line.chars do
      style[char] = "text"
    end

    local shown = {}
    for _, mark in ipairs(st.marks_of[index] or {}) do
      local candidate = mark.hint ~= nil and mark.hint:sub(1, #st.typed) == st.typed
      local kind = st.picked[mark.text] and "picked" or candidate and "match" or "text"
      for char = mark.chars[1], mark.chars[2] do
        style[char] = kind
      end

      -- One hint letter for each character, so that a wide one keeps its cells.
      local rest = candidate and mark.hint:sub(#st.typed + 1) or ""
      for i = 1, math.min(#rest, mark.chars[2] - mark.chars[1] + 1) do
        local char = mark.chars[1] + i - 1
        shown[char] = rest:sub(i, i) .. (" "):rep(line.chars[char].width - 1)
        style[char] = "hint"
      end
    end

    local current, line_row
    for char, info in ipairs(line.chars) do
      local at = row + math.floor(info.column / st.screen.columns) + 1
      if at ~= line_row then
        line_row, current = at, nil
        if at >= 1 then
          table.insert(out, ("\27[%d;%dH"):format(at, info.column % st.screen.columns + 1))
        end
      end

      if line_row >= 1 then
        if style[char] ~= current then
          current = style[char]
          table.insert(out, styles[current])
        end

        table.insert(out, shown[char] or info.text)
      end
    end

    row = row + line.rows
  end

  io.write(M.concat(out))
  io.flush()
end

local base64_digits = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

local function base64(text)
  local out = {}
  for i = 1, #text, 3 do
    local a, b, c = text:byte(i, i + 2)
    local n = a * 65536 + (b or 0) * 256 + (c or 0)
    for k = 3, 0, -1 do
      local digit = math.floor(n / 64 ^ k) % 64 + 1
      table.insert(out, base64_digits:sub(digit, digit))
    end

    if c == nil then
      out[#out] = "="
    end

    if b == nil then
      out[#out - 1] = "="
    end
  end

  return M.concat(out)
end

-- With pbcopy where there is one, else OSC 52, which the Rex app puts on its clipboard.
local function copy(text)
  local copied = rex.exec({ "pbcopy" }, { stdin = text, env = { LC_CTYPE = "UTF-8" } })
  if copied == nil or not copied.ok then
    io.write("\27]52;c;" .. base64(text) .. "\7")
    io.flush()
  end
end

-- The marks that show in the float: the ones whose first character is on it, as the app can give it
-- fewer rows or columns than the pane.
local function visible(st, height, width)
  local top, row, shown = st.screen.rows - height, 0, {}
  for index, line in ipairs(st.screen.lines) do
    for _, mark in ipairs(st.marks_of[index] or {}) do
      local column = line.chars[mark.chars[1]].column
      local first_row = row + math.floor(column / st.screen.columns)
      if first_row >= top and column % st.screen.columns < width then
        table.insert(shown, mark)
      end
    end

    row = row + line.rows
  end

  return shown
end

-- Read keys and act on them until a pick or a cancel: the picked texts, or nil, and whether to paste
-- them. `size()` gives the float's size; a resize redraws while no key comes.
local function choose(st, alphabet, size)
  local drawn
  local function redraw(force)
    local current = size()
    local key = current.rows .. "x" .. current.columns
    if force or key ~= drawn then
      drawn = key
      st.shown = visible(st, current.rows, current.columns)
      render(st, current.rows)
    end
  end

  redraw(true)
  while true do
    -- Raw mode returns after 0.1s without a key, to follow a resize.
    local key = io.read(1)
    local byte = key and key:byte()
    local ends_multi = st.multi and (key == " " or byte == 13)

    if key == nil then
      redraw(false)
    elseif byte == 27 or byte == 3 or byte == 7 then
      return nil
    elseif byte == 127 or byte == 8 then
      st.typed = st.typed:sub(1, -2)
      st.upper = st.upper and st.typed ~= ""
      redraw(true)
    elseif ends_multi and next(st.picked) ~= nil then
      -- In the order they were picked.
      local texts = {}
      for text in pairs(st.picked) do
        table.insert(texts, text)
      end

      table.sort(texts, function(a, b)
        return st.picked[a].order < st.picked[b].order
      end)

      local paste = false
      for _, pick in pairs(st.picked) do
        paste = paste or pick.upper
      end

      return texts, paste
    elseif key == " " then
      st.multi = not st.multi
    elseif alphabet:find(key:lower(), 1, true) then
      local typed = st.typed .. key:lower()
      local hit, prefix
      for _, mark in ipairs(st.shown) do
        hit = mark.hint == typed and mark.text or hit
        prefix = prefix or (mark.hint ~= nil and mark.hint:sub(1, #typed) == typed)
      end

      -- Uppercase pastes, from any letter of the hint, once the letter is part of a hint.
      local upper = (st.upper or key ~= key:lower()) and (hit ~= nil or prefix == true)
      if hit and st.multi then
        st.picks = st.picks + 1
        st.picked[hit] = not st.picked[hit] and { order = st.picks, upper = upper } or nil
        st.typed, st.upper = "", false
        redraw(true)
      elseif hit then
        return { hit }, upper
      elseif prefix then
        st.typed, st.upper = typed, upper
        redraw(true)
      end
    end
  end
end

local function run(args)
  local file = check(io.open(args.snapshot, "r"))
  local snapshot = file:read("*a")
  file:close()
  os.remove(args.snapshot)

  -- Raw keys, one byte at a time, without echo; a read gives up after 0.1s, for the resizes.
  run_ok({ "sh", "-c", "stty raw -echo min 0 time 1 </dev/tty" })

  local screen_snapshot = rex.json.decode(snapshot)
  local st = { screen = screen_snapshot, marks = screen_snapshot.marks, marks_of = {} }
  st.typed, st.upper, st.picked, st.picks, st.multi = "", false, {}, 0, false
  for _, mark in ipairs(st.marks) do
    st.marks_of[mark.line] = st.marks_of[mark.line] or {}
    table.insert(st.marks_of[mark.line], mark)
  end

  -- The app can give the float fewer rows than the pane, under its title bar: show the bottom ones,
  -- where the float lines up with the pane, and hint only those.
  local own = os.getenv("REX_BLOCK")
  local function size()
    return check(rex.block.call(terminal, "size", { block_id = own }))
  end

  local texts, paste = choose(st, args.alphabet, size)
  if texts ~= nil then
    local text = table.concat(texts, " ")
    copy(text)
    if paste then
      local event = { type = "paste", payload = { text = text } }
      local target = { session_id = args.session_id, block_id = args.pane, event = event }
      check(rex.call("block.event", target))
    end
  end

  rex.session.focus_block({ block_id = args.pane })
end

-- The float's program, run by `rex do`: args are the session, the pane, the options and the
-- snapshot of the pane's screen, in a file of its own.
function M.pick(args)
  local ok, err = pcall(run, args)
  if not ok then
    os.remove(args.snapshot)
    rex.exec({ "sh", "-c", "stty raw -echo min 1 time 0 </dev/tty" })
    io.write("\27[0m\27[2J\27[Hthumbs: " .. tostring(err) .. "\r\n\r\nPress a key to close.")
    io.flush()
    io.read(1)
  end
end

-- ---- Action ----

-- The block's rectangle in a layout, as fractions of the window, or nil if it isn't there.
local function find_rect(node, block_id)
  if node.block_id ~= nil then
    return node.block_id == block_id and node.rect or nil
  end

  return find_rect(node.split.before, block_id) or find_rect(node.split.after, block_id)
end

-- A file readable by the user only, as the screen can hold secrets, with `text` in it.
local function private_file(text)
  local path = run_ok({ "mktemp", "/tmp/rex-thumbs.XXXXXX" }).stdout:gsub("%s+$", "")
  local file = check(io.open(path, "w"))
  local written, write_err = file:write(text)
  local closed, close_err = file:close()
  if not written or not closed then
    os.remove(path)
    error("writing the snapshot failed: " .. tostring(write_err or close_err), 0)
  end

  return path
end

-- Options, all optional:
-- - alphabet: a name of M.ALPHABETS, or the hint letters in lowercase, in order of use.
-- - patterns: Lua patterns tried before the built-in ones, `()` captures narrowing the copy.
function M.setup(opts)
  opts = opts or {}
  local alphabet = M.ALPHABETS[opts.alphabet or "qwerty"] or opts.alphabet
  local patterns = compile(opts.patterns)

  rex.action({
    name = "thumbs",
    title = "Copy Text With Hints",
    category = "Workflows",
    keywords = "thumbs hints fingers tmux-thumbs copy paste url path hash sha ip",
    run = function(ctx)
      local pane = check(ctx.block_id, "no focused pane")

      -- The key again, in the hints: cancel, as Esc does.
      for _, block in ipairs(check(rex.session.list_blocks({})).blocks) do
        if block.block_id == pane and block.label == "thumbs" then
          check(rex.block.call(terminal, "write", { block_id = pane, data = "\27" }))
          return
        end
      end

      -- Read and matched once, here: the float shows this snapshot, rather than format the
      -- history again.
      local snapshot = screen(pane)
      snapshot.marks = M.marks(snapshot.lines, patterns, alphabet)
      if #snapshot.marks == 0 then
        return { matches = 0 }
      end

      -- The marks find their characters; the lines keep only what drawing needs.
      for _, line in ipairs(snapshot.lines) do
        line.text, line.char_at = nil, nil
      end

      for _, mark in ipairs(snapshot.marks) do
        mark.first, mark.last = nil, nil
      end

      local view = check(rex.session.view({}))
      local window
      for _, candidate in ipairs(view.windows) do
        if candidate.window_id == view.active_window_id then
          window = candidate
        end
      end

      local bounds = window.zoomed_block_id == nil and find_rect(window.layers[1].layout, pane)
      local path = private_file(rex.json.encode(snapshot))
      local args =
        { session_id = ctx.session_id, pane = pane, alphabet = alphabet, snapshot = path }
      local rex_bin = (os.getenv("REX_BIN_DIR") and os.getenv("REX_BIN_DIR") .. "/" or "") .. "rex"
      local code = ("dofile(%q).pick(rex.args)"):format(source)
      local _, err = rex.session.new_layer({
        window_id = window.window_id,
        bounds = bounds or { 0, 0, 1, 1 },
        focus = true,
        layout = {
          block = {
            flavor = terminal .. ".shell",
            label = "thumbs",
            options = {
              shell = "none",
              command = { rex_bin, "do", "-e", code, "--args", rex.json.encode(args) },
              size = { columns = snapshot.columns, rows = snapshot.height },
              exit = { quick_exit_threshold_ms = 0 },
            },
          },
        },
      })
      if err ~= nil then
        os.remove(path)
        error(err, 0)
      end
    end,
  })
end

return M
