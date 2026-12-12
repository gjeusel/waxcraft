---
description: Address my saved tuicr review comments for this checkout, without committing
argument-hint: "[session-slug]"
---
Address my saved tuicr review in this checkout. Requested session: ${@:-choose below}.

1. Get the checkout root with `git rev-parse --show-toplevel`. Run `tuicr review list --repo "<root>"`
   there. Only consider entries with `comment_count > 0` from that listing.
2. Match a requested slug exactly. Otherwise use the sole candidate, or ask me to choose among
   multiple candidates by slug, comment count and last update. If none match, tell me to save with
   `:w` in tuicr and show any available slugs. Stop rather than guessing.
3. Run `tuicr review comments --session "<path>"` with the selected entry's absolute `path` as a
   single quoted argument. Work only from my `local_draft` comments. If there are none, say so and stop.
4. Check each comment against the current code, respecting old/new sides and line ranges. If the
   review targets another branch or MR, confirm it matches this checkout before editing. Answer
   questions, fix applicable issues and run relevant checks. Report what changed and why you skipped
   anything. Leave the review intact and changes uncommitted. Do not push or publish comments.
