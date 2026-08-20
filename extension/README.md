# Live Debugger

Hover any element on a plain HTML/CSS/JS page and see the whole stack that
produced it: where it's defined (or what code created it), which CSS rules
matched and which lost, custom-property resolution across themes, and what
fires when you click it — including handlers that aren't attached to the
element at all, only to a parent or `document`.

## What's here

- `manifest.json` — MV3
- `probe.js` — MAIN world, `document_start`. Patches element creation,
  `innerHTML`, `addEventListener`, attribute/class mutation. Has no
  `chrome.*` access; talks to `inspector.js` only through the DOM (a shared
  `data-ld-*` attribute) and `postMessage`, since the two run in separate JS
  realms even though they see the same DOM.
- `source.js` — dependency-free HTML/CSS/JS scanners, run in the service
  worker. No parse5/css-tree/acorn — hand-rolled and validated against
  `brian_demo` before being trusted (see `../DESIGN.md` §8–9).
- `background.js` — the service worker: toolbar/shortcut relay, badge, and
  source fetch+index+cache (works over `file://` — confirmed in the M0 spike).
- `inspector.js` — isolated-world content script: the shadow-DOM overlay,
  hover highlight, per-element panel, and the page-level report.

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

- Click the toolbar icon (or `Alt+Shift+I`, or the in-page pill bottom-left)
  to arm/disarm.
- **Hold Alt and hover** to preview elements.
- **Alt+click** to pin one and open the panel (bottom-right):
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
- **Report** button (next to the pill) — a page-level view: every CSS rule
  matching nothing on the page, and every delegated handler that hasn't
  fired yet this session (worded as session-relative, not proof of dead
  code — click around first).
- **Globals** button — the page's actual top-level data (`DB`, `FILTERED`,
  whatever a given app calls its state), read live via the Debugger
  Protocol. Search by name, "hide functions" to cut the noise, click a
  name to peek its contents (bounded to 20 array items / 50 keys, so it's
  safe to click into something the size of `brian_demo`'s 10k-row `DB.sales`).
  **Attaching shows Chrome's "this browser is being debugged" banner** for
  as long as it's on — click **Detach** in the panel to clear it. This is
  the one feature here that needs a real debugger attach rather than DOM
  access; see `../DESIGN.md` M7 for why.
- **graph →** button, inside the per-element panel (next to the element's
  name) — a full-screen view of everything connected to the pinned element:
  its creation call chain, the functions those functions call, the data
  (`DB`, `FILTERED`, …) they read, other functions that read the *same*
  data, matched CSS rules and the custom properties they resolve to, and
  its listeners. Hover any node to dim everything not directly connected
  and see its source (or, for a `data` node, click **peek live value** to
  read it live — reuses the same debugger attach as Globals, so you're
  never prompted twice). Capped at 140 nodes / 3 hops — past that, "what's
  connected to this element" and "the whole file" stop being different
  things; see `../DESIGN.md` M8 for the measurements behind that cap.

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
- Closed shadow root — nothing here is reachable from the page's own scripts
  or DevTools' element picker. Intentional isolation, not a limitation.
