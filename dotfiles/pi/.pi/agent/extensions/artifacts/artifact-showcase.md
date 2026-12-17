---
description: Generate a local visual QA page for the artifact template and check its rendering
---

Build and publish one local HTML artifact titled **Artifact showcase · Queue health**. This is a
repeatable visual check of the current artifacts extension. Read `artifact-design` and copy its
current `template.html` afresh. Exercise the real shell, components, theme and export paths. Use the
neutral template even inside a branded project. Keep the section order and fixture below stable.
Don't patch the shell, add cosmetic workarounds for defects, edit the repository or share publicly.

## Fixed fixture

Use one embedded array of 24 synthetic queues, Q01–Q24 in order, six per group. These are their
latest waits in milliseconds:

```text
API      0   100   249   250    251    900
Mail    20    30    40    50     60     70
Jobs   100   150   200   300    450    700
Sync   120   125   175   250  12500   null
```

Give Q23 the display name `International reconciliation & historical backfill — Europe (Q23)`.
For each queue, derive the seven daily waits for June 1–7, 2026 by multiplying its latest wait by
`[0.8, 1.1, 0.6, 1, 1.3, 0.9, 1]` and rounding. Missing stays missing, never zero. A queue is late
only **above** the limit. At 250 ms expect 6 late, 17 on time and 1 missing; at 500 ms expect 3 late.

## Page, in order

1. **Overview.** An eyebrow, conclusion headline, short lead, inline code and four live metrics:
   visible queues, late, on time, missing. Use `artifact.param` for a limit slider (50–1000 ms,
   step 50, default 250), group select (all by default) and include-missing switch (on). These
   drive the metrics, charts and table. Give each following section an `h2` with a stable id.
2. **Wait times.** Use `artifact.chart` for a line graph of daily mean wait by group and a bar
   chart comparing latest waits with the limit. Include units, labels, tooltips and Markdown data
   fallbacks. Put the bar chart in a second tab to exercise resizing on reveal. Below, show a
   Sankey of queue counts from group to status. Make empty states explicit.
3. **Queues.** A sticky toolbar with search, status pills, visible count and reset. These filters
   narrow the table only. Use selectable rows, badges, a tooltip on a column heading, right-aligned
   numbers, a dash for missing values and `artifact.spark` trends. Keep the long label readable on
   hover. Include a helpful no-results state. Preserve each queue's id across filters.
4. **Proposed changes.** Show a before/after chip strip and two real `data-diff` blocks: change
   `wait >= limit` to `wait > limit` in JavaScript, then add a multiline missing-value guard in
   Python. Explain the boundary and missing cases. Include an action card with numbered steps and
   two selectable decision cards with distinct Markdown summaries.
5. **How to check this page.** Add a collapsible with the expected counts and a short manual test
   sequence. Include a real documentation link and a footer note identifying the synthetic data.
   If `archify` is available, also embed a static diagram of the filtering and export paths using
   the skill's diagram recipe. Otherwise report that omission rather than imitating the renderer.

## Check the result

Inspect actual screenshots at 1440 px in light and dark mode, at 390 px, and wide enough for the
floating contents list. Check contrast, clipping, page overflow, sticky elements and print preview.
Exercise the slider at 500, reload to check persistence, reset, change tabs, filter to zero rows,
then clear filters. Select two rows and a card; check the selection bar, copy feedback and
`artifact.selectionMarkdown()`. Read `artifact.markdown()` for filtered rows, chart data and both
fenced diffs. Check the HTML download reopens. Block chart and diff CDNs once to inspect fallbacks.

Fix mistakes in the example, but leave template defects visible. Restore defaults and publish the
working page locally with `publish_artifact`. Return the URL, observed defects with reproduction
steps, and any checks skipped. Distinguish a missing dependency from a rendering defect.
