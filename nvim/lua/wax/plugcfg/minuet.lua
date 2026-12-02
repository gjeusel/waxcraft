-- Filetypes that are almost always sensitive config (shells, env, secrets).
-- Disabled outright by filetype — covers symlinked dotfiles regardless of path.
local sensitive_filetypes = {
  "dap-repl",
  "jsonc",
  "json",
  "zsh",
  "bash",
  "sh",
  "fish",
  "conf",
  "gitconfig",
  "netrc",
}

local function path_is_sensitive(fpath)
  if not fpath or fpath == "" then
    return false
  end

  local home = vim.env.HOME or ""
  local patterns = {
    -- Shell rc/profile files (matched anywhere — works for ~/.zshrc, ~/.config/zsh/.zshrc, etc.)
    "/%.?zshrc$",
    "/%.?zshenv$",
    "/%.?zprofile$",
    "/%.?zlogin$",
    "/%.?zlogout$",
    "/%.?bashrc$",
    "/%.?bash_profile$",
    "/%.?bash_login$",
    "/%.?bash_logout$",
    "/%.?profile$",
    "/config%.fish$",
    -- Env / secret files
    "/%.envrc$",
    "/%.netrc$",
    "/%.npmrc$",
    "/%.pypirc$",
    "%.env$",
    "%.env%.[%w_-]+$",
    "/secrets",
    "/credentials",
    "%.pem$",
    "%.key$",
    "_rsa$",
    "_ed25519$",
    "_ecdsa$",
    "_dsa$",
    -- sops temp files: $TMPDIR/<numeric>/<filename>
    -- macOS:  /[private/]var/folders/<short>/<hash>/T/<digits>/...
    -- linux:  /tmp/<digits>/...
    "/var/folders/[^/]+/[^/]+/T/%d+/[^/]+$",
    "^/tmp/%d+/[^/]+$",
  }

  -- Filename keyword match (case-insensitive): catches sops-edited files,
  -- vault/age/sealed-secret manifests, etc., regardless of extension or path.
  local basename = fpath:match("([^/]+)$") or ""
  local lower = basename:lower()
  local keywords = { "secret", "sops", "vault", "credential" }
  for _, kw in ipairs(keywords) do
    if lower:find(kw, 1, true) then
      return true
    end
  end

  if home ~= "" then
    local home_dirs = {
      "/%.ssh/",
      "/%.gnupg/",
      "/%.aws/",
      "/%.kube/",
      "/%.docker/",
      "/%.config/zsh/",
      "/%.config/fish/",
      "/%.config/sh/",
      "/%.config/bash/",
      "/%.config/gh/hosts",
      "/%.config/git/credentials",
    }
    local home_pat = vim.pesc(home)
    for _, p in ipairs(home_dirs) do
      table.insert(patterns, "^" .. home_pat .. p)
    end
  end

  for _, pattern in ipairs(patterns) do
    if fpath:match(pattern) then
      return true
    end
  end
  return false
end

local function should_disable()
  local bufname = vim.api.nvim_buf_get_name(0)

  -- Resolve symlinks so ~/.zshrc -> ~/.config/zsh/.zshrc is also caught.
  local realpath = bufname
  if bufname ~= "" then
    local ok, resolved = pcall(vim.uv.fs_realpath, bufname)
    if ok and resolved then
      realpath = resolved
    end
  end

  if path_is_sensitive(bufname) or path_is_sensitive(realpath) then
    return true
  end

  return is_big_file(bufname)
end

require("minuet").setup({
  provider = "codestral",
  provider_options = {
    codestral = {
      model = "codestral-latest",
      -- La Plateforme endpoint, so the regular MISTRAL_API_KEY works (the codestral.mistral.ai
      -- endpoint needs a dedicated Codestral key).
      end_point = "https://api.mistral.ai/v1/fim/completions",
      api_key = "MISTRAL_API_KEY",
      stream = true,
      optional = {
        max_tokens = 256,
        stop = { "\n\n" },
      },
    },
  },
  n_completions = 1,
  -- Keep the context small: lower latency and cost.
  context_window = 8000,
  throttle = 1000,
  debounce = 300,
  request_timeout = 3,
  notify = vim.tbl_contains({ "trace", "debug", "info" }, waxopts.loglevel) and "verbose"
    or "error",
  -- Ghost text only: keep minuet out of blink.cmp's menu.
  blink = { enable_auto_complete = false },
  virtualtext = {
    auto_trigger_ft = { "*" },
    auto_trigger_ignore_ft = sensitive_filetypes,
    show_on_completion_menu = false,
    keymap = {
      accept = "<C-space>",
      accept_word = "<C-j>",
      dismiss = "<C-]>",
    },
  },
  enable_predicates = {
    -- Paid API: off until toggled with <leader>tc.
    function()
      return vim.g.minuet_enabled == true
    end,
    -- Runs on every typing pause: cache the path checks per buffer.
    function()
      if vim.b.minuet_disabled == nil then
        vim.b.minuet_disabled = should_disable()
      end

      return not vim.b.minuet_disabled
    end,
  },
})

vim.keymap.set("n", "<leader>tc", function()
  vim.g.minuet_enabled = not vim.g.minuet_enabled
  if not vim.g.minuet_enabled then
    require("minuet.virtualtext").action.dismiss()
  end

  vim.notify("Minuet completion " .. (vim.g.minuet_enabled and "enabled" or "disabled"))
end, { desc = "Toggle Minuet AI completion" })
