# Live Debugger

Hover any element on a plain HTML/CSS/JS page and see the whole stack that
produced it: where it's defined (or what code created it), which CSS rules
matched and which lost, custom-property resolution across themes, and what
fires when you click it — including handlers that aren't attached to the
element at all, only to a parent or `document`. Open the full-screen
Debugger workspace to explore that as a graph, starting from either an
element or one of the page's own variables, and drill anywhere from there.

## What's here

- `manifest.json` — MV3
- `probe.js` — MAIN world, `document_start`. Patches element creation,
  `innerHTML`, `addEventListener`, attribute/class mutation. Keeps a
  per-node `WeakMap` (for "what created THIS element") and a bounded
  circular event log (for the reverse question, "what did THIS function
  create" — a `WeakMap` can't be enumerated, so that needs its own index).
  Has no `chrome.*` access; talks to `inspector.js` only through the DOM
  (shared `data-ld-*` attributes) and `postMessage`, since the two run in
  separate JS realms even though they see the same DOM.
- `source.js` — dependency-free HTML/CSS/JS scanners, run in the service
  worker. No parse5/css-tree/acorn — hand-rolled and validated against
  `brian_demo` before being trusted (see `../DESIGN.md` §8–9).
- `background.js` — the service worker: toolbar/shortcut relay, badge,
  source fetch+index+cache (works over `file://`), and the Debugger
  Protocol calls behind the Globals/variables features.
- `inspector.js` — isolated-world content script: the shadow-DOM overlay,
  hover highlight, the per-element quick panel, and the full-screen
  Debugger workspace (graph, variables, page report).

## Load it

1. `chrome://extensions` → Developer mode → **Load unpacked** → select this
   `extension` folder.
2. For `file://` pages, click **Details** on the card → enable **Allow
   access to file URLs**.
3. If you loaded an earlier version of this extension already, click the
   refresh icon on its card, then hard-reload (`Cmd+Shift+R`) any test page
   — `probe.js` only takes effect from page load, so a stale tab won't have
   it.

## Use it

### Quick panel — a fast glance at one element

- Click the toolbar icon (or `Alt+Shift+I`, or the in-page pill bottom-left)
  to arm/disarm.
- **Hold Alt and hover** to preview elements. **Alt+click** to pin one and
  open the panel (bottom-right):
  - **Source** — for static elements, the file:line from the actual HTML;
    for elements created by JavaScript, the call chain that made them and
    how many times they've been mutated since.
  - **Styles** — every matched CSS rule per property, which one won, which
    lost and why, `var(--token)` traced back to every place it's defined
    (including inactive theme blocks).
  - **Listeners** — own, inherited from an ancestor, and delegated (e.g. a
    click handler on `document` that matches via `closest(...)`), each with
    a file:line. Hover any file:line to preview the surrounding source.
  - **Recent activity** — once pinned, click the real element **without**
    holding Alt (Alt-held clicks are intercepted for pinning, so a normal
    click is how you let the page's own handler actually run) and watch the
    matching handler confirm it fired, live.
- **↑** selects the parent element. **Esc** unpins.

### Debugger workspace — the full-screen view

Open it from **graph →** in the quick panel (seeded from that element), or
the **Debugger** pill button (opens blank — pick a variable from the
sidebar, or Alt+click an element on the page; while the workspace is open,
Alt+click pivots the graph directly instead of opening the quick panel).

- **Variables sidebar** (left) — the page's actual top-level data (`DB`,
  `FILTERED`, whatever a given app calls its state), read live via the
  Debugger Protocol. Search by name, "hide functions" to cut the noise.
  **Attaching shows Chrome's "this browser is being debugged" banner** for
  as long as it's on — Detach clears it. Click a variable to seed the graph
  from it — it'll show every function that references it and, from each of
  those, the actual live elements they create (identical elements, like
  fifty table rows from one render call, collapse into one node labelled
  with a count).
- **Graph** (center) — creation chain, referenced data, sibling functions
  that touch the same data, matched CSS rules and the custom properties
  they resolve to, and listeners, radiating from whatever's seeded.
  - **Layout**: force (physics-based), tree (ranked by distance from the
    seed — makes an unexpectedly far connection visually obvious), or
    cluster (grouped into columns by type, for comparing siblings). Reset
    clears manual drags and re-runs the current layout.
  - **Drag** any node to reposition it by hand; it stays put until you
    change layout or hit Reset.
  - **Edge filters** — toggle checkboxes to hide/show one relationship type
    at a time (e.g. hide CSS edges to isolate just the call chain).
  - **Double-click** a node (or its info panel's "pivot graph here" button)
    to re-seed the graph from there — the breadcrumb trail at the top
    tracks where you've been; click an earlier crumb to jump back.
- **Node info** (right) — hover any node for its source snippet, resolved
  CSS, or (for a `data` node) a **peek live value** button — same
  attach/eval/peek path as the sidebar, so you're never prompted for the
  banner twice.
- **Page report** (bottom, collapsible) — every CSS rule matching nothing
  on the page, and every delegated handler that hasn't fired yet this
  session (worded as session-relative, not proof of dead code — click
  around first). Computed once per workspace session, not on every pivot.

Both the variable-seeded and element-seeded graphs are capped at 140 nodes
/ 3 hops — past that, "what's connected to this" and "the whole file" stop
being different things; see `../DESIGN.md` M8–M9 for the measurements
behind that cap.

## Known gaps (by design, not bugs)

- Top-level document only — no iframe support.
- Inline `.style.x = ...` writes aren't tracked as mutations (`setAttribute`
  and `classList` are). No public API exposes a `style` object's owner
  element, and the Proxy machinery to work around that wasn't worth it for
  the 2 call sites this app has — see `../DESIGN.md` M4 notes.
- Delegated-handler prediction is regex-based pattern matching over
  `addEventListener(...)` call sites, not a real parser — computed or
  template-literal selectors, and non-literal event-type registrations
  (e.g. `['dragenter','dragover'].forEach(t => document.addEventListener(t, …))`),
  won't be found. Runtime confirmation (the live "fired" badge) has no such
  gap — it observes what actually ran.
- The reverse-lookup event log (variable → elements it created) only knows
  about the last 4,000 creation/listener events. On a page that re-renders
  constantly, very old elements can age out of it — a static-analysis
  fallback (matching selectors used in that function's source against the
  live DOM) isn't built, so the affected case just shows fewer or no
  elements rather than degrading gracefully. Static analysis for element
  seeds isn't affected — only elements discovered by pivoting *from* a
  variable use this path.
- Closed shadow root — nothing here is reachable from the page's own scripts
  or DevTools' element picker. Intentional isolation, not a limitation.
