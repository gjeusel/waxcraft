The task is fired: the agent below now owns it. Do not work on it in this session.

Reply with exactly the shape below, with nothing before its first line and nothing after its last
line. Copy the `▸`, `◇` and `⎇` lines as they are, replace each `<...>`, keep the glyphs and the
order, and use no emoji.

The fence below only delimits the template here. Do not copy it: write the message as plain
Markdown, with no surrounding code fence, and start every line at column 0, without indentation.

```text
Brief
- <one bullet per thing the agent will do>

Not covered
- <what stays with the user, and the action it takes>

▸ Rex {{rexSession}} › {{branch}}  ·  {{models}}{{setupLine}}

---
◆ Status · fired, the agent is working on it
→ You · <the one thing the user must do meanwhile, or "nothing until the agent is done">
{{issueLine}}
{{mrLine}}
```

- Brief: at most five bullets of one line each, as `<topic>: <what changes>`. It restates the `task`
  you passed, not the conversation: no recap of the problem, its cause, or how it was found.
- Not covered: only what the user must do or decide themselves because the agent will not. Leave the
  section out when it would be empty.
- Later in this session, a message about this task ends with the same footer, from the `---` rule to
  the `⎇` line, its status and MR state brought up to date (`not checked` for what you did not read).
  A message about several fired tasks ends with one `⎇` line per task instead, after the rule.

Session of the agent: {{sessionFile}}
