---
name: artifact-design
description: Build pages for publish_artifact. Use before writing an artifact's HTML or Markdown, or when revising an existing artifact's design.
---

# Artifact design

An artifact is a capture of work: one self-contained page that shows what terminal text cannot. The
reader should be able to act on it: check a row in the app, move a threshold, pick options, and
paste the result back into the session.

## Steps

1. **Pick the format.**
   - [Code changes](#code-changes): HTML from the template, even for a single small diff.
   - Other short, linear reads: Markdown (`.md`), which renders with a readable theme.
   - A page that is one diagram to explore (pan, zoom, step through): the `archify` skill, on its
     own.
   - Everything else: HTML from the template, its diagrams [embedded as figures](#diagrams).
2. **Copy [`template.html`](template.html)** to the scratch directory named in the
   `publish_artifact` guidelines, under a descriptive filename. It carries the shell every artifact
   shares: top bar with the export menu, floating table of contents, selection bar, parameter
   controls, themed charts, print stylesheet. Fill the marked content region and leave the shell
   as it is; its header comment lists the `artifact.*` API.
3. **Find the design system.** Look for design tokens in the project (theme files, Tailwind
   config, CSS variables, `AGENTS.md`). When an installed skill provides a design system that
   applies to the project (for instance its organisation's), load it and use its tokens and assets
   verbatim. They go in the template's two slots, the shell untouched: variable overrides and font
   links in the head slot, the logo in the logo slot. The user's prompt outranks the design
   system, and both outrank the template's neutral look.
4. **Fill it** following the rules below, from one data array embedded in the page.
5. **Open it** in a headless browser before publishing: no console error, no horizontal overflow
   at 1440px, no clipped header or label. Read a screenshot rather than trusting the code.
6. **Publish** with `publish_artifact` and give the URL. To revise, edit the same file and publish
   again: open tabs reload and keep their state.

## Page shape

- **Conclusion, then drill-down.** The first screen answers the question: a headline that states
  the finding, one paragraph, up to four key figures. Detail tables, method and caveats come
  below, the least-read ones folded in `<details>` or set in the footer note.
- **Concise.** A sentence earns its place by changing what the reader does or believes. Put the
  rule behind a number in the footer note, the definition of a column in its `title`.
- **Sections are `<h2 id>`**, named for what they hold. Three or more and the table of contents
  appears by itself in the right margin when the window is wide enough.
- **Recommend an action** when the finding calls for one: an action card with a short title and
  numbered steps, beside the evidence.

## Links

Every entity the reader may want to check is a link, opened in a new tab: an issue, a merge
request, a run, a source file's permalink. When an installed skill documents the URLs of the
project's own application, link each of its entities too: the name to the entity's page, plus a
second small link to the view holding the evidence for the row.

## Code changes

Illustrate each decision with a focused [Pierre](https://diffs.com/) diff. Show just the expression
or block that changes, with one or two lines of context. Label illustrative pseudocode as such.
Follow the diff with one sentence explaining what behaves differently for a concrete input.

```html
<div data-diff="queue.js">
 function enqueue(job, delay) {
-  schedule(job, delay || 500)
+  schedule(job, delay ?? 500)
 }
</div>
<p>A delay of zero now runs the job immediately instead of waiting 500 ms.</p>
```

Use a filename for syntax highlighting (`example.txt` for pseudocode). The first column is a marker:
`-` for removed, `+` for added, one space for context. Keep code indentation **after** the marker.
Escape `&` and `<` as HTML text. The template supplies word highlights, the offline fallback and
Markdown export from that same snippet. Check that the changed words are highlighted in the preview.

## Charts and graphs

A figure the reader must compare, rank or follow over time is a chart, built with
`artifact.chart` (ECharts, themed from the page's variables). Reach for one whenever a table has
a numeric column worth scanning.

- **One message per chart**, said in its title: "GreenYellow holds half of the suspect sites",
  where a weaker title would be "Sites per assetmanager".
- **Colour carries meaning**: the accent for the series that matters, mint for its counterpart,
  warm greys for context. The same category keeps its colour across the whole page.
- **Label directly** on the marks when there are few series; keep a legend for more than three.
- **Sparklines in tables** with `artifact.spark`, one per row, so a trend reads at a glance.
- **Flows of quantities** (money, energy, volumes splitting and merging) are an ECharts `sankey`.
  Anything else made of boxes and arrows is a [diagram](#diagrams), never an ECharts `graph`.
- **Give every chart its Markdown fallback** (`md`): the small table of what it plots, which is
  what the export and an offline reader get.

## Components

Every control on an artifact is a UI SDK web component: menu, select, slider, switch, toggle,
checkbox, tabs, popover, tooltip, toast, dialog. They bring keyboard navigation, focus handling and
ARIA that a hand-written widget lacks. The template loads them and themes them from its own
variables, and its shell already uses them; build any control you add the same way.

- Each component is a set of `ui-*` custom elements wrapped around your own markup, defined the
  first time its tags appear: `<ui-toggle><button>Bold</button></ui-toggle>`.
- Before writing a component the template does not already show, fetch
  `https://ui-sdk.dev/web.md` (conventions and the component list), then
  `https://ui-sdk.dev/docs/web-components/components/<name>.md` for each one used. These files are
  large: search them for the composition, events and properties. The API is in beta, so take tags
  and events from the docs, never from memory.
- State changes are non-bubbling DOM events on the component itself, such as `valuechange` and
  `openchange`, with the new value in `event.detail.value`.
- The components follow the page's theme through the `--ui-*` variables, which the template maps
  onto its own: restyle a control by changing the page's variables, so the two never drift.

## Controls

A control belongs where moving it teaches something.

- **Every rule with a number is a parameter** (`artifact.param`): a threshold, a rate, a horizon,
  a tolerance. Figures, charts and tables recompute live, so the reader finds the right value
  themselves. Default to the value the analysis used and say where it comes from.
- **Lists and tables longer than a screen** get the toolbar: a search input, filters on their
  main dimensions, a visible count. Mark each control with `data-state` so the reader's view
  survives a reload.
- **Scenarios** that change the whole page are a select or toggle pills, with the recommended one
  as the default.

## Decisions

When the page asks the reader to choose (rows to fix, options to keep, findings to accept), mark
each candidate with `data-select`. The reader ticks them and copies the selection as Markdown from
the bar that appears, then pastes it back into the session. Put in each row what the next step
needs to act on it: the identifier, the name, the proposed change.

## Export

The export menu sits top right on every artifact. **Markdown is the export that matters**: it is
what comes back into a session, so read it once before publishing (`artifact.markdown()`).

- It serialises what is visible: filtered rows stay out, parameter values are recorded at the top.
- Give `data-md="…"` to an element whose visual form says more than its text (a sparkline cell, a
  badge with an icon), and `data-export="skip"` to decoration.
- HTML download and print-to-PDF come with the shell.

## Diagrams

A structure, a flow or a set of relationships is a diagram: authored with the `archify` skill when
the page is built, then embedded as a static figure that takes the page's theme. archify places
nothing by itself: you give each node its stage and row, its router draws the edges, and its
`finalize` refuses overlaps and poor routes, which is where the quality comes from.

**First ask whether a diagram earns its place.** Three boxes and two arrows say less than a
sentence, a before → after strip of chips, or a two-column table, and take ten times the room. Draw
when the reader must see how five or more things connect.

1. Write the candidate and run `finalize` as the `archify` skill instructs, in its own folder,
   with `meta.legend.mode: "hidden"` (the page explains its own colours). Repair until it passes.
2. Turn the rendered page into a fragment, with a prefix unique on the page:

   ```bash
   node <this skill's directory>/scripts/archify-embed.mjs <rendered.html> --prefix flow --class page
   ```

   It prints a scoped `<style>` and a `<figure>` holding the SVG alone: no viewer, script or font,
   about 4 kB gzipped.

3. Paste the fragment in a `.card`, with `data-md` on the figure giving its Markdown fallback: the
   edges as a list, `Enedis SGE → Dagster jobs (files)`.

Tones are archify's node types; the template maps them onto the page's variables, so a figure
follows the brand and the colour scheme without an edit:

| Node type  | Reads as                              | Colour            |
| ---------- | ------------------------------------- | ----------------- |
| `database` | What matters: the store, the subject  | The accent        |
| `backend`  | Its counterpart: computed, derived    | The second accent |
| `external` | Sources and outside parties           | Light neutral     |
| `frontend` | Outputs, what the reader ends up with | Dark neutral      |

An `emphasis` edge takes the accent: keep it for the main path.

Put every diagram on a diet:

- **Overview first.** The main path only: 7 to 12 nodes, labels of at most four words, a subtitle
  of two or three.
- **Detail on demand.** Secondary branches, error paths and conditions go to a second figure, each
  answering one question.
- **Cut before you shrink.** A node the question does not need is removed, not made smaller.

The figure is fixed when the page is built. A graph that must follow a filter or a parameter is
rare: prefer a table or a chart that does, and say so to the user if neither fits.

## Page rules

- **Self-contained**: inline CSS and JavaScript; images as SVG or data URIs. Libraries only from a
  CDN (jsDelivr, cdnjs, unpkg) and typefaces from Google Fonts, each with a fallback so the page
  still renders offline.
- **Single page**: nothing is deployed beside it, so relative links and routes do not resolve. Use
  in-page anchors.
- **No backend**: capture the data the session gathered into the page, summarising large datasets.
