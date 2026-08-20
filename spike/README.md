# M0 spike — load & run

This is not the extension. It's four small files that answer the two open
questions from [`../DESIGN.md`](../DESIGN.md) §8/§9 before any real code gets
written:

1. Can an extension context fetch `file:///…` source at all, and from which
   context (page, content script, service worker)?
2. Does a MAIN-world `document_start` content script actually execute before
   the page's own `<script>` tags?

## Load it

1. Chrome → `chrome://extensions` → enable **Developer mode** (top right).
2. **Load unpacked** → select this `spike` folder.
3. Click **Details** on the card that appears → turn on **Allow access to
   file URLs**. This is off by default and required — without it the content
   scripts simply won't run on `file://` pages, which looks identical to
   "the fetch failed" if you're not careful. If nothing shows up in step 4,
   check this toggle first.

## Run it

**Test A — the real target, `file://`:**
Open `file:///Users/andrewbeers/brian_demo/index.html` directly in Chrome
(paste the URL, or double-click the file). A dark banner should appear
top-right within about a second.

**Test B — the control, `http://`:**
With the demo's own server running —

```bash
cd /Users/andrewbeers/brian_demo
python3 -m http.server 8777
```

— open `http://localhost:8777/index.html`. Same banner, different numbers.
This case is already known to work (validated directly in Chrome DevTools
against this exact app); it's here so you have a working baseline to compare
the `file://` result against.

## Reading the banner

```
MAIN world ran before app.js: ✅ YES / ❌ NO
  (N document/window listeners captured, incl. app.js click handler)
----------------------------------------
✅/❌ page-context fetch (control)
✅/❌ content-script fetch
✅/❌ content-script XHR
✅/❌ service-worker fetch
```

- **Order line** — answers question 2. `app.js` registers several
  `document`/`window`-level listeners on boot; if our patch was installed
  first, we caught them. Expect ✅ in both tests — this doesn't depend on
  the file:// origin restriction, so http:// passing is not informative but
  file:// passing is the actual proof.
- **page-context fetch** — the control. Expected to **fail** on `file://`
  (this is exactly the restriction the whole project exists to route
  around — see `brian_demo/README.md`'s note on why it ships a `data.js`)
  and **succeed** on `http://`.
- **content-script fetch / XHR** and **service-worker fetch** — these are
  the actual question. Both rely on `host_permissions: ["file:///*"]` rather
  than the page's own origin. If either is ✅ on the `file://` test, M0(a) is
  cleared and the design in DESIGN.md §3.3 stands as written. If both are ❌,
  the fallback (offscreen document + XHR, or requiring the page be served)
  needs to move from "risk mitigation" to "the plan."

Full JSON for every result is also in the page console — DevTools → Console
→ filter for `LDSPIKE`.

## Reporting back

Screenshot the banner for both tests, or just paste the four ✅/❌ lines from
each. That's the whole spike.
