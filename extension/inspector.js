/* Isolated-world content script. Owns the shadow-DOM overlay and everything
 * that touches the live DOM/CSSOM: hover highlight, the per-element quick
 * panel (source, cascade, listeners), and the full-screen Debugger
 * workspace (graph, variables, page report). Talks to background.js
 * (chrome.runtime) for source fetching/parsing, and to probe.js
 * (window.postMessage, since MAIN and ISOLATED worlds don't share a JS
 * realm) for creation/mutation/listener provenance.
 *
 * M1-M8 shipped the quick panel and an element-seeded graph. This revision
 * consolidates Report/Globals from standalone popups into one workspace,
 * adds the reverse direction (seed the graph from a variable and drill out
 * to every element it reaches — needs a new probe.js index, since a
 * WeakMap can't be enumerated), and adds layout modes, node dragging, edge
 * filters, and pivot/breadcrumb navigation for exploring that graph.
 */
'use strict';

(function () {
  const HOST_ID = '__live-debugger-host__';

  let armed = false;
  let pinned = null;
  let renderGen = 0;

  /* ------------------------------------------------------------- shell */

  const host = document.createElement('div');
  host.id = HOST_ID;
  host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
  const shadow = host.attachShadow({ mode: 'closed' });

  shadow.innerHTML = `
    <style>
      * { box-sizing: border-box; }
      .box {
        position: fixed; border: 1.5px solid #2a78d6; background: rgba(42, 120, 214, 0.12);
        pointer-events: none; display: none;
      }
      .label {
        position: fixed; background: #1a1a19; color: #eee;
        font: 11px/1.4 ui-monospace, Menlo, monospace; padding: 2px 6px; border-radius: 4px;
        pointer-events: none; white-space: nowrap; display: none;
      }
      .pill {
        position: fixed; left: 12px; bottom: 12px; display: flex; gap: 6px; pointer-events: auto;
      }
      .pill button {
        background: #1a1a19; color: #999; font: 11px/1.4 ui-monospace, Menlo, monospace;
        padding: 5px 10px; border-radius: 999px; cursor: pointer; border: 1px solid #333; user-select: none;
      }
      .pill button.on { color: #cde2fb; border-color: #2a78d6; }
      .pill button:hover { color: #fff; }
      .panel, .workspace {
        position: fixed; background: #16150f; color: #eee;
        font: 12px/1.5 ui-monospace, Menlo, monospace; border-radius: 8px; border: 1px solid #333;
        box-shadow: 0 8px 30px rgba(0,0,0,.5); pointer-events: auto; display: none; padding: 10px 12px;
      }
      .panel { right: 12px; bottom: 12px; width: 400px; max-height: 78vh; overflow: auto; }
      .panel h3 { margin: 0 0 6px; font-size: 12px; color: #fff; word-break: break-all; }
      .crumbs { margin-bottom: 8px; color: #7c7b74; }
      .crumbs button { background: none; border: none; color: #6da7ec; font: inherit; cursor: pointer; padding: 0 2px; }
      .crumbs button:hover { text-decoration: underline; }
      .section { margin-top: 10px; }
      .section .head { color: #7c7b74; text-transform: uppercase; font-size: 10px; letter-spacing: .04em; margin-bottom: 3px; }
      .row { display: flex; gap: 6px; align-items: baseline; }
      .row .k { color: #7c7b74; flex: 0 0 auto; }
      .row .v { color: #eee; word-break: break-all; }
      .close { float: right; cursor: pointer; color: #7c7b74; }
      .close:hover { color: #fff; }
      .muted { color: #7c7b74; }
      .ok { color: #6ddc8f; }
      .bad { color: #7c7b74; text-decoration: line-through; }
      .loc { color: #6da7ec; cursor: pointer; }
      .loc:hover { text-decoration: underline; }
      .frame { display: block; color: #999; font-size: 11px; margin-left: 10px; }
      .ctx { background: #0d0c09; border-radius: 4px; padding: 4px 6px; margin: 4px 0 4px 10px; font-size: 11px; white-space: pre; overflow-x: auto; }
      .rule { margin-bottom: 6px; }
      .badge { font-size: 10px; padding: 0 5px; border-radius: 3px; background: #222; color: #999; margin-left: 4px; }
      .live { color: #eda100; }
      .divider { border: none; border-top: 1px solid #2a2a26; margin: 10px 0; }
      .reportSection h4 { margin: 4px 0; color: #fff; font-size: 12px; }
      .loading { color: #7c7b74; font-style: italic; }
      .graphlink { float: right; background: none; border: 1px solid #333; color: #6da7ec; font: 11px ui-monospace, monospace; border-radius: 4px; padding: 2px 8px; cursor: pointer; }
      .graphlink:hover { color: #fff; border-color: #6da7ec; }

      /* -------------------------------------------------- workspace */
      .workspace { left: 2vw; top: 2vh; width: 96vw; height: 96vh; max-height: 96vh; transform: none; display: none; flex-direction: column; padding: 10px 12px; }
      .ws-top { display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px; flex: 0 0 auto; }
      .ws-title { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
      .ws-title h3 { margin: 0; font-size: 13px; color: #fff; }
      .ws-crumbs { color: #7c7b74; font-size: 11px; }
      .ws-crumbs button { background: none; border: none; color: #6da7ec; font: inherit; cursor: pointer; padding: 0 2px; }
      .ws-crumbs button:hover { text-decoration: underline; }
      .ws-crumbs button:disabled { color: #eee; text-decoration: none; cursor: default; }
      .ws-toolbar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 6px; flex: 0 0 auto; font-size: 11px; color: #999; }
      .ws-toolbar .grp { display: flex; gap: 4px; align-items: center; }
      .ws-toolbar button { background: #1a1a19; color: #999; border: 1px solid #333; border-radius: 4px; padding: 3px 8px; cursor: pointer; font: inherit; }
      .ws-toolbar button.on { color: #cde2fb; border-color: #2a78d6; }
      .ws-toolbar button:hover { color: #fff; }
      .ws-toolbar label { display: inline-flex; align-items: center; gap: 3px; cursor: pointer; }
      .ws-body { display: flex; flex: 1; min-height: 0; gap: 10px; }
      .ws-vars { flex: 0 0 230px; min-height: 0; overflow: auto; border-right: 1px solid #232320; padding-right: 8px; }
      .ws-graph { flex: 1; min-width: 0; display: flex; flex-direction: column; }
      .ws-graph svg { flex: 1; min-width: 0; min-height: 0; background: #0d0c09; border-radius: 6px; overflow: hidden; cursor: grab; }
      .ws-info { flex: 0 0 300px; min-height: 0; overflow: auto; }
      .ws-footer { flex: 0 0 auto; border-top: 1px solid #232320; margin-top: 8px; padding-top: 6px; }
      .ws-footer-head { cursor: pointer; color: #7c7b74; font-size: 11px; text-transform: uppercase; letter-spacing: .04em; }
      .ws-footer-head:hover { color: #eee; }
      .ws-footer-body { display: none; max-height: 180px; overflow: auto; margin-top: 6px; }
      .ws-footer.open .ws-footer-body { display: block; }
      .gsearch { width: 100%; background: #0d0c09; border: 1px solid #333; color: #eee; font: inherit; padding: 5px 8px; border-radius: 4px; margin-bottom: 8px; }
      .gtoggle { display: flex; align-items: center; gap: 5px; margin-bottom: 8px; color: #999; font-size: 11px; }
      .gitem { border-top: 1px solid #232320; padding: 5px 0; }
      .gitem:first-child { border-top: none; }
      .gname { color: #cde2fb; cursor: pointer; }
      .gname:hover { text-decoration: underline; }
      .gtype { color: #7c7b74; font-size: 10px; margin-left: 6px; }
      .gpreview { color: #999; margin-left: 6px; word-break: break-all; }
      .gsample { background: #0d0c09; border-radius: 4px; padding: 6px 8px; margin-top: 4px; font-size: 11px; white-space: pre-wrap; word-break: break-all; max-height: 260px; overflow: auto; }
      .attachbar { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; color: #999; font-size: 11px; }
      .peekbtn { background: #1a1a19; border: 1px solid #333; color: #6da7ec; border-radius: 4px; padding: 3px 8px; cursor: pointer; font: inherit; margin-top: 4px; }
      .peekbtn:hover { color: #fff; }
      .legend { display: flex; gap: 10px; flex-wrap: wrap; font-size: 10px; color: #999; }
      .legend span { display: inline-flex; align-items: center; gap: 4px; }
      .legend i { width: 8px; height: 8px; border-radius: 50%; display: inline-block; }
      .gnode text { fill: #ccc; font: 10px ui-monospace, monospace; pointer-events: none; }
      .gnode circle { stroke: #0d0c09; stroke-width: 1.5px; cursor: pointer; }
      .gedge { stroke: #444; stroke-width: 1px; }
    </style>
    <div class="box" id="box"></div>
    <div class="label" id="label"></div>
    <div class="pill">
      <button id="toggleBtn">Live Debugger — off</button>
      <button id="debuggerBtn">Debugger</button>
    </div>
    <div class="panel" id="panel"></div>
    <div class="workspace" id="workspace">
      <div class="ws-top">
        <div class="ws-title">
          <h3>Debugger</h3>
          <span class="ws-crumbs" id="wsCrumbs"></span>
        </div>
        <span class="close" id="ws-close">×</span>
      </div>
      <div class="ws-toolbar">
        <span id="wsSubtitle" class="muted"></span>
        <div class="grp">
          layout:
          <button data-layout="force" class="on">force</button>
          <button data-layout="tree">tree</button>
          <button data-layout="cluster">cluster</button>
          <button id="wsResetLayout">reset</button>
        </div>
        <div class="grp" id="wsEdgeFilters"></div>
        <div class="legend">
          <span><i style="background:#2a78d6"></i>element</span>
          <span><i style="background:#7c7b74"></i>file</span>
          <span><i style="background:#4a3aa7"></i>function</span>
          <span><i style="background:#eda100"></i>data</span>
          <span><i style="background:#1baf7a"></i>css rule</span>
          <span><i style="background:#e87ba4"></i>css var</span>
          <span><i style="background:#e34948"></i>listener</span>
        </div>
      </div>
      <div class="ws-body">
        <div class="ws-vars" id="wsVars"></div>
        <div class="ws-graph"><svg id="gsvg" viewBox="0 0 1000 700" preserveAspectRatio="xMidYMid meet"></svg></div>
        <div class="ws-info" id="wsInfo"></div>
      </div>
      <div class="ws-footer" id="wsFooter">
        <div class="ws-footer-head" id="wsFooterHead">▸ Page report — unused CSS, orphaned handlers</div>
        <div class="ws-footer-body" id="wsFooterBody"></div>
      </div>
    </div>
  `;
  document.documentElement.appendChild(host);

  const $box = shadow.getElementById('box');
  const $label = shadow.getElementById('label');
  const $toggle = shadow.getElementById('toggleBtn');
  const $debuggerBtn = shadow.getElementById('debuggerBtn');
  const $panel = shadow.getElementById('panel');
  const $workspace = shadow.getElementById('workspace');
  const $wsCrumbs = shadow.getElementById('wsCrumbs');
  const $wsSubtitle = shadow.getElementById('wsSubtitle');
  const $wsEdgeFilters = shadow.getElementById('wsEdgeFilters');
  const $wsVars = shadow.getElementById('wsVars');
  const $gsvg = shadow.getElementById('gsvg');
  const $wsInfo = shadow.getElementById('wsInfo');
  const $wsFooter = shadow.getElementById('wsFooter');
  const $wsFooterHead = shadow.getElementById('wsFooterHead');
  const $wsFooterBody = shadow.getElementById('wsFooterBody');

  /* ------------------------------------------------------------- utils */

  function esc(s) {
    return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }
  function describeShort(el) {
    let s = el.tagName.toLowerCase();
    if (el.id) s += '#' + el.id;
    if (el.classList.length) s += '.' + Array.from(el.classList).join('.');
    return s;
  }
  function fileLabel(url) {
    if (!url) return '(inline)';
    try { const u = new URL(url); return u.pathname.split('/').filter(Boolean).pop() || u.pathname; } catch (e) { return url; }
  }
  function timeAgo(t) {
    if (t == null) return '';
    const s = (performance.now() - t) / 1000;
    if (s < 1) return 'just now';
    if (s < 60) return Math.round(s) + 's ago';
    return Math.round(s / 60) + 'm ago';
  }
  function parseFrame(raw) {
    if (!raw) return null;
    const m = raw.match(/([a-zA-Z]+:\/\/[^\s()]+):(\d+):(\d+)\)?\s*$/);
    if (!m) return null;
    return { url: m[1], file: fileLabel(m[1]), line: +m[2], col: +m[3] };
  }
  function computePath(el) {
    const parts = [];
    let n = el;
    while (n && n.nodeType === 1) {
      const parent = n.parentElement;
      if (!parent) break;
      let i = 0;
      for (const c of parent.children) { i++; if (c === n) break; }
      parts.unshift(i);
      n = parent;
    }
    return parts.join('>');
  }
  function ancestorsOf(el) {
    const chain = [];
    let n = el;
    while (n && n.nodeType === 1) { chain.unshift(n); n = n.parentElement; }
    return chain;
  }

  /* -------------------------------------------------- background bridge */

  function fetchIndex(url, as) {
    return chrome.runtime.sendMessage({ __ld: true, kind: 'fetch-index', url, as }).catch((e) => ({ ok: false, error: String(e) }));
  }
  const contextCache = new Map();
  function getContext(url, line) {
    const key = url + ':' + line;
    if (contextCache.has(key)) return contextCache.get(key);
    const p = chrome.runtime.sendMessage({ __ld: true, kind: 'get-context', url, line, pad: 3 }).catch((e) => ({ ok: false, error: String(e) }));
    contextCache.set(key, p);
    return p;
  }

  /* --------------------------------------------------------- probe bridge */

  let probeReq = 0;
  function queryProbe(nodesInDocOrder) {
    return new Promise((resolve) => {
      const requestId = ++probeReq;
      nodesInDocOrder.forEach((n) => n.setAttribute('data-ld-probe', ''));
      const done = (records) => {
        window.removeEventListener('message', handler);
        nodesInDocOrder.forEach((n) => n.removeAttribute('data-ld-probe'));
        resolve(records);
      };
      const handler = (e) => {
        if (e.source !== window || !e.data || e.data.__ld !== true) return;
        if (e.data.kind !== 'probe-query-result' || e.data.requestId !== requestId) return;
        done(e.data.records);
      };
      window.addEventListener('message', handler);
      window.postMessage({ __ld: true, kind: 'probe-query', requestId }, '*');
      setTimeout(() => done(nodesInDocOrder.map(() => null)), 1200);
    });
  }
  function queryFiredCounts() {
    return new Promise((resolve) => {
      const requestId = ++probeReq;
      const handler = (e) => {
        if (e.source !== window || !e.data || e.data.__ld !== true) return;
        if (e.data.kind !== 'fired-counts-result' || e.data.requestId !== requestId) return;
        window.removeEventListener('message', handler);
        resolve(e.data.counts);
      };
      window.addEventListener('message', handler);
      window.postMessage({ __ld: true, kind: 'get-fired-counts', requestId }, '*');
      setTimeout(() => { window.removeEventListener('message', handler); resolve([]); }, 1200);
    });
  }
  /* Reverse direction from queryProbe: "which live elements did the
   * function at url:[startLine,endLine] create or attach a listener to."
   * probe.js can't hand back Node references through postMessage, so it
   * tags matches with a shared marker attribute instead — same bridge as
   * data-ld-probe, just walked in the other direction. */
  function resolveByRange(url, startLine, endLine, wantKind) {
    return new Promise((resolve) => {
      const requestId = ++probeReq;
      const handler = (e) => {
        if (e.source !== window || !e.data || e.data.__ld !== true) return;
        if (e.data.kind !== 'resolve-by-range-result' || e.data.requestId !== requestId) return;
        window.removeEventListener('message', handler);
        const els = Array.from(document.querySelectorAll('[data-ld-resolved]'));
        els.forEach((el) => el.removeAttribute('data-ld-resolved'));
        resolve(els);
      };
      window.addEventListener('message', handler);
      window.postMessage({ __ld: true, kind: 'resolve-by-range', url, startLine, endLine, wantKind, requestId }, '*');
      setTimeout(() => { window.removeEventListener('message', handler); resolve([]); }, 1500);
    });
  }

  const recentFires = []; // live confirmation log while a panel is pinned
  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.__ld !== true) return;
    if (e.data.kind !== 'listener-fired' || !pinned) return;
    recentFires.unshift(e.data.entry);
    recentFires.length = Math.min(recentFires.length, 5);
    renderFireLog();
  });
  function renderFireLog() {
    const el = shadow.getElementById('fireLog');
    if (!el) return;
    el.innerHTML = recentFires.length
      ? recentFires.map((f) => {
          const fr = parseFrame(f.frame);
          return `<div class="row"><span class="ok">✓</span><span class="v">${esc(f.type)} on ${esc(f.host)}${fr ? ' — ' + esc(fr.file) + ':' + fr.line : ''} — fired ${timeAgo(f.ts)}</span></div>`;
        }).join('')
      : '<div class="row muted">(none yet — interact with the page normally, without Alt, to see handlers fire)</div>';
  }

  /* ---------------------------------------------------------- cascade */

  function specificity(sel) {
    const id = (sel.match(/#[\w-]+/g) || []).length;
    const cls = (sel.match(/\.[\w-]+|\[[^\]]+\]|:(?!:)[\w-]+(\([^)]*\))?/g) || []).length;
    const typ = (sel.match(/(^|[\s>+~(,])[a-zA-Z][\w-]*/g) || []).length;
    return [id, cls, typ];
  }
  function cmpSpec(a, b) { for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0; }

  function walkAllStyleRules(sheet) {
    const out = [];
    let ordinal = 0, rules;
    try { rules = sheet.cssRules; } catch (e) { return out; }
    const walk = (list, mediaText, mediaActive) => {
      for (const r of list) {
        if (r.type === 1) {
          out.push({ rule: r, ordinal: ordinal++, mediaText, mediaActive });
        } else if (r.type === 4) {
          let active = mediaActive;
          try { active = mediaActive && matchMedia(r.media.mediaText).matches; } catch (e) { active = false; }
          walk(r.cssRules, mediaText ? mediaText + ' & ' + r.media.mediaText : r.media.mediaText, active);
        }
      }
    };
    walk(rules, null, true);
    return out;
  }

  function matchedRulesFor(el) {
    const hits = [];
    for (let si = 0; si < document.styleSheets.length; si++) {
      const sheet = document.styleSheets[si];
      for (const entry of walkAllStyleRules(sheet)) {
        if (!entry.mediaActive) continue;
        for (const rawSel of entry.rule.selectorText.split(',')) {
          const sel = rawSel.trim();
          let m = false; try { m = el.matches(sel); } catch (e) {}
          if (m) hits.push({ sheetIndex: si, sheetHref: sheet.href, ordinal: entry.ordinal, selector: sel, spec: specificity(sel), rule: entry.rule, media: entry.mediaText });
        }
      }
    }
    return hits;
  }

  function parseDeclarations(cssText) {
    // CSSOM expands shorthands like `background: var(--x)` into longhands
    // whose individual getPropertyValue() comes back empty — the var()
    // reference only survives on the shorthand itself, and the shorthand
    // isn't part of the OM's own iteration. Parsing the raw declaration
    // text sidesteps that and, as a bonus, shows properties the way the
    // author actually wrote them instead of CSSOM's internal expansion.
    const out = [];
    cssText.split(';').forEach((part) => {
      const idx = part.indexOf(':');
      if (idx === -1) return;
      const name = part.slice(0, idx).trim();
      let value = part.slice(idx + 1).trim();
      if (!name || !value) return;
      let important = false;
      const m = value.match(/^(.*?)\s*!\s*important$/i);
      if (m) { important = true; value = m[1].trim(); }
      out.push({ name, value, important });
    });
    return out;
  }

  function propertyWinners(hits) {
    const withProps = hits.map((h) => ({ ...h, props: parseDeclarations(h.rule.style.cssText) }));
    const allProps = new Set();
    withProps.forEach((h) => h.props.forEach((p) => allProps.add(p.name)));
    const perProp = {};
    allProps.forEach((name) => {
      const candidates = withProps
        .filter((h) => h.props.some((p) => p.name === name))
        .map((h) => { const p = h.props.find((pp) => pp.name === name); return { ...h, propImportant: p.important, propValue: p.value }; });
      candidates.sort((a, b) => {
        if (a.propImportant !== b.propImportant) return a.propImportant ? -1 : 1;
        const c = cmpSpec(b.spec, a.spec);
        if (c !== 0) return c;
        if (a.sheetIndex !== b.sheetIndex) return b.sheetIndex - a.sheetIndex;
        return b.ordinal - a.ordinal;
      });
      perProp[name] = candidates;
    });
    return perProp;
  }

  function resolveVar(el, varName) {
    const activeValue = getComputedStyle(el).getPropertyValue(varName).trim();
    const defs = [];
    for (let si = 0; si < document.styleSheets.length; si++) {
      const sheet = document.styleSheets[si];
      for (const entry of walkAllStyleRules(sheet)) {
        const v = entry.rule.style.getPropertyValue(varName);
        if (v) defs.push({ selector: entry.rule.selectorText, media: entry.mediaText, active: entry.mediaActive, value: v.trim(), sheetHref: sheet.href, ordinal: entry.ordinal });
      }
    }
    return { varName, activeValue, defs };
  }

  async function lineForOrdinal(sheetHref, ordinal) {
    if (!sheetHref) return null;
    const idx = await fetchIndex(sheetHref, 'css');
    if (!idx || !idx.ok || idx.skipped) return null;
    const entry = idx.flat[ordinal];
    return entry ? entry.line : null;
  }

  /* --------------------------------------------------------- hover/pin */

  function elementUnderPoint(x, y) {
    const el = document.elementFromPoint(x, y);
    if (!el || el.id === HOST_ID) return null;
    return el;
  }

  function positionBoxAndLabel(el) {
    const r = el.getBoundingClientRect();
    $box.style.display = 'block';
    $box.style.left = r.left + 'px'; $box.style.top = r.top + 'px';
    $box.style.width = r.width + 'px'; $box.style.height = r.height + 'px';
    $label.textContent = `${describeShort(el)}  ${Math.round(r.width)}×${Math.round(r.height)}`;
    $label.style.display = 'block';
    $label.style.left = Math.max(0, r.left) + 'px';
    $label.style.top = (r.top > 20 ? r.top - 20 : r.bottom + 4) + 'px';
  }
  function hideBoxAndLabel() { $box.style.display = 'none'; $label.style.display = 'none'; }

  function setArmed(v) {
    armed = v;
    $toggle.textContent = armed ? 'Live Debugger — hold ⌥ Alt and hover' : 'Live Debugger — off';
    $toggle.classList.toggle('on', armed);
    if (!armed) hideBoxAndLabel();
    try { chrome.runtime.sendMessage({ __ld: true, kind: 'set-badge', on: armed }); } catch (e) {}
  }
  $toggle.addEventListener('click', () => setArmed(!armed));
  $debuggerBtn.addEventListener('click', () => {
    if ($workspace.style.display === 'flex') { $workspace.style.display = 'none'; return; }
    launchWorkspace(null);
  });
  shadow.getElementById('ws-close').addEventListener('click', () => { $workspace.style.display = 'none'; });

  try {
    chrome.runtime.onMessage.addListener((msg) => {
      if (!msg || !msg.__ld) return;
      if (msg.kind === 'toggle-inspect') setArmed(!armed);
    });
  } catch (e) {}

  window.addEventListener('mousemove', (e) => {
    if (!armed || !e.altKey) return;
    const el = elementUnderPoint(e.clientX, e.clientY);
    if (!el) return;
    if (!pinned) positionBoxAndLabel(el);
    e.stopPropagation();
  }, true);

  window.addEventListener('click', (e) => {
    if (!armed || !e.altKey) return;
    const el = elementUnderPoint(e.clientX, e.clientY);
    if (!el) return;
    e.preventDefault(); e.stopPropagation();
    // While the workspace is open, Alt+click pivots the graph directly
    // instead of opening the small panel — lets you point at things on
    // the page without leaving the big view.
    if ($workspace.style.display === 'flex') openWorkspace({ type: 'element', el });
    else pin(el);
  }, true);

  window.addEventListener('keydown', (e) => {
    if (!pinned) return;
    if (e.key === 'Escape') { e.stopPropagation(); unpin(); }
    else if (e.key === 'ArrowUp') { const p = pinned.parentElement; if (p) { e.preventDefault(); e.stopPropagation(); pin(p); } }
  }, true);

  window.addEventListener('scroll', () => { if (pinned) positionBoxAndLabel(pinned); }, true);
  window.addEventListener('resize', () => { if (pinned) positionBoxAndLabel(pinned); });

  function pin(el) {
    if (pinned) pinned.removeAttribute('data-ld-pinned');
    pinned = el;
    pinned.setAttribute('data-ld-pinned', '');
    recentFires.length = 0;
    positionBoxAndLabel(el);
    renderPanel(el);
  }
  function unpin() {
    if (pinned) pinned.removeAttribute('data-ld-pinned');
    pinned = null;
    $panel.style.display = 'none';
    hideBoxAndLabel();
  }

  function loc(fr) {
    if (!fr) return '<span class="muted">(unknown)</span>';
    return `<span class="loc" data-url="${esc(fr.url)}" data-line="${fr.line}">${esc(fr.file)}:${fr.line}</span>`;
  }
  function wireLocHovers(container) {
    container.querySelectorAll('.loc').forEach((elm) => {
      let ctxEl = null, token = 0;
      elm.addEventListener('mouseenter', async () => {
        const myToken = ++token;
        const url = elm.dataset.url, line = +elm.dataset.line;
        const res = await getContext(url, line);
        if (myToken !== token) return; // mouse already left before this resolved
        ctxEl = document.createElement('div');
        ctxEl.className = 'ctx';
        ctxEl.textContent = res.ok ? res.lines.map((l) => (l.n === line ? '▸ ' : '  ') + l.n + '  ' + l.code).join('\n') : '(could not load source)';
        elm.after(ctxEl);
      });
      elm.addEventListener('mouseleave', () => {
        token++; // invalidate any in-flight fetch for this hover
        if (ctxEl) { ctxEl.remove(); ctxEl = null; }
      });
    });
  }

  async function renderPanel(el) {
    const gen = ++renderGen;
    const chain = ancestorsOf(el);
    const crumbs = chain.map((n, i) => `<button data-i="${i}">${esc(describeShort(n))}</button>`).join('<span> › </span>');
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);

    const attrs = Array.from(el.attributes || []).filter((a) => a.name !== 'data-ld-pinned' && a.name !== 'data-ld-probe' && a.name !== 'data-ld-resolved')
      .map((a) => `<div class="row"><span class="k">${esc(a.name)}</span><span class="v">${esc(a.value)}</span></div>`).join('') || '<div class="row muted">(none)</div>';
    const dataset = Object.keys(el.dataset || {}).filter((k) => k !== 'ldPinned' && k !== 'ldProbe' && k !== 'ldResolved')
      .map((k) => `<div class="row"><span class="k">${esc(k)}</span><span class="v">${esc(el.dataset[k])}</span></div>`).join('') || '<div class="row muted">(none)</div>';
    const box = [
      ['size', `${Math.round(r.width)} × ${Math.round(r.height)}`], ['display', cs.display], ['position', cs.position],
      ['margin', `${cs.marginTop} ${cs.marginRight} ${cs.marginBottom} ${cs.marginLeft}`],
      ['padding', `${cs.paddingTop} ${cs.paddingRight} ${cs.paddingBottom} ${cs.paddingLeft}`],
      ['border', `${cs.borderTopWidth} ${cs.borderRightWidth} ${cs.borderBottomWidth} ${cs.borderLeftWidth}`],
    ].map(([k, v]) => `<div class="row"><span class="k">${k}</span><span class="v">${esc(v)}</span></div>`).join('');

    $panel.innerHTML = `
      <span class="close" id="ld-close">×</span>
      <h3>${esc(describeShort(el))} <button id="openGraphBtn" class="graphlink">graph →</button></h3>
      <div class="crumbs">${crumbs}</div>
      <div class="section"><div class="head">Source</div><div id="secSource" class="loading">loading…</div></div>
      <div class="section"><div class="head">Box</div>${box}</div>
      <div class="section"><div class="head">Attributes</div>${attrs}</div>
      <div class="section"><div class="head">Dataset</div>${dataset}</div>
      <div class="section"><div class="head">Styles</div><div id="secStyles" class="loading">loading…</div></div>
      <div class="section"><div class="head">Listeners</div><div id="secListeners" class="loading">loading…</div></div>
      <div class="section"><div class="head">Recent activity <span class="muted">(interact normally, without Alt)</span></div><div id="fireLog"></div></div>
    `;
    $panel.style.display = 'block';
    shadow.getElementById('ld-close').addEventListener('click', unpin);
    shadow.getElementById('openGraphBtn').addEventListener('click', () => launchWorkspace(el));
    chain.forEach((n, i) => shadow.querySelector(`button[data-i="${i}"]`).addEventListener('click', () => pin(n)));
    renderFireLog();

    const [records] = await Promise.all([queryProbe(chain)]);
    if (gen !== renderGen) return;
    const pinnedRecord = records[records.length - 1];
    renderSource(el, pinnedRecord, gen);
    renderStyles(el, gen);
    renderListeners(el, chain, records, gen);
  }

  async function renderSource(el, record, gen) {
    const target = shadow.getElementById('secSource');
    if (!target) return;
    let html = '';
    if (record && record.origin) {
      const frames = (record.frames || []).map((f) => `<span class="frame">${loc(parseFrame(f))}</span>`).join('');
      html = `<div class="row"><span class="k">origin</span><span class="v live">dynamic — via ${esc(record.via)}</span></div>
              <div class="row"><span class="k">call chain</span></div>${frames || '<div class="row muted">(no stack captured)</div>'}`;
      if (record.mutations && record.mutations.length) {
        html += `<div class="row"><span class="k">mutated</span><span class="v">${record.mutations.length} time(s), most recent: ${esc(record.mutations[record.mutations.length - 1].kind)} — ${timeAgo(record.mutations[record.mutations.length - 1].t)}</span></div>`;
      }
    } else {
      const path = computePath(el);
      const idx = await fetchIndex(location.href, 'html');
      if (gen !== renderGen) return;
      if (idx && idx.ok && !idx.skipped) {
        const map = new Map(idx.byPath);
        const rec = map.get(path);
        html = rec
          ? `<div class="row"><span class="k">origin</span><span class="v">static</span></div><div class="row">${loc({ url: location.href, file: fileLabel(location.href), line: rec.line })}</div>`
          : `<div class="row"><span class="k">origin</span><span class="v muted">static, but not found in source index (unusual — check page hasn't changed shape since load)</span></div>`;
      } else {
        html = `<div class="row muted">source unavailable (${esc((idx && idx.error) || (idx && idx.reason) || 'unknown')})</div>`;
      }
      if (record && record.mutations && record.mutations.length) {
        html += `<div class="row"><span class="k">mutated</span><span class="v">${record.mutations.length} time(s) since load</span></div>`;
      }
    }
    target.className = '';
    target.innerHTML = html;
    wireLocHovers(target);
  }

  async function renderStyles(el, gen) {
    const target = shadow.getElementById('secStyles');
    if (!target) return;
    const hits = matchedRulesFor(el);
    if (!hits.length) { target.className = ''; target.innerHTML = '<div class="row muted">(no rules matched)</div>'; return; }
    const perProp = propertyWinners(hits);
    const propNames = Object.keys(perProp).sort();

    const lines = [];
    for (const name of propNames) {
      const candidates = perProp[name];
      const winner = candidates[0];
      const winnerLine = await lineForOrdinal(winner.sheetHref, winner.ordinal);
      if (gen !== renderGen) return;
      let row = `<div class="rule"><div><b>${esc(name)}</b>: ${esc(winner.propValue)}${winner.propImportant ? ' !important' : ''}
        <span class="badge ok">✓ ${winnerLine ? loc({ url: winner.sheetHref, file: fileLabel(winner.sheetHref), line: winnerLine }) : esc(winner.selector)}</span></div>`;
      for (let i = 1; i < candidates.length; i++) {
        const c = candidates[i];
        const cLine = await lineForOrdinal(c.sheetHref, c.ordinal);
        if (gen !== renderGen) return;
        row += `<div class="bad">${esc(c.propValue)} — ${cLine ? loc({ url: c.sheetHref, file: fileLabel(c.sheetHref), line: cLine }) : esc(c.selector)}</div>`;
      }
      const varMatch = winner.propValue.match(/var\((--[\w-]+)\)/);
      if (varMatch) {
        const resolved = resolveVar(el, varMatch[1]);
        const defRows = [];
        for (const d of resolved.defs) {
          const dLine = await lineForOrdinal(d.sheetHref, d.ordinal);
          if (gen !== renderGen) return;
          defRows.push(`<div class="frame">${esc(d.selector)}${d.media ? ' @media ' + esc(d.media) : ''} → ${esc(d.value)} ${dLine ? '(' + loc({ url: d.sheetHref, file: fileLabel(d.sheetHref), line: dLine }) + ')' : ''} ${d.active ? '<span class="badge ok">active</span>' : '<span class="badge">inactive</span>'}</div>`);
        }
        row += `<div class="frame">${esc(varMatch[1])} = ${esc(resolved.activeValue)}</div>${defRows.join('')}`;
      }
      row += '</div>';
      lines.push(row);
    }
    target.className = '';
    target.innerHTML = lines.join('');
    wireLocHovers(target);
  }

  async function renderListeners(el, chain, records, gen) {
    const target = shadow.getElementById('secListeners');
    if (!target) return;
    const parts = [];

    const own = records[records.length - 1];
    if (own && own.listeners && own.listeners.length) {
      parts.push('<div class="row"><span class="k">own</span></div>');
      own.listeners.forEach((l) => parts.push(`<div class="frame">${esc(l.type)} — ${loc(parseFrame(l.frame))}</div>`));
    }
    for (let i = chain.length - 2; i >= 0; i--) {
      const rec = records[i];
      if (rec && rec.listeners && rec.listeners.length) {
        rec.listeners.forEach((l) => parts.push(`<div class="row"><span class="v">${esc(l.type)} — inherited from ${esc(describeShort(chain[i]))} — ${loc(parseFrame(l.frame))}</span></div>`));
      }
    }

    const scripts = Array.from(document.scripts).map((s) => s.src).filter(Boolean);
    const indexes = await Promise.all(scripts.map((src) => fetchIndex(src, 'js')));
    if (gen !== renderGen) return;
    const fired = await queryFiredCounts();
    if (gen !== renderGen) return;
    const firedMap = new Map(fired.map((f) => { const fr = parseFrame(f.key.split('|')[0]); return [(fr ? fr.line : '?') + '|' + f.key.split('|').slice(1).join('|'), f]; }));

    const delegated = [];
    scripts.forEach((src, i) => {
      const idx = indexes[i];
      if (!idx || !idx.ok || idx.skipped) return;
      (idx.handlers || []).forEach((h) => {
        const hostEl = h.host === 'document' ? document : h.host === 'window' ? window : document.querySelector(h.host);
        if (!hostEl) return;
        const inScope = hostEl === document || hostEl === window || (hostEl.contains && hostEl.contains(el));
        if (!inScope) return;
        let matchedPred = null;
        if (h.predicates.length === 0) matchedPred = '(unconditional)';
        else { for (const p of h.predicates) { try { if (el.closest(p)) { matchedPred = p; break; } } catch (e) {} } }
        if (matchedPred == null) return;
        const key = h.line + '|' + h.type;
        const stat = firedMap.get(key);
        delegated.push({ src, h, matchedPred, stat });
      });
    });
    if (delegated.length) {
      parts.push('<div class="row"><span class="k">delegated</span></div>');
      delegated.forEach(({ src, h, matchedPred, stat }) => {
        const badge = stat ? `<span class="badge ok">fired ${stat.count}×, last ${timeAgo(stat.last)}</span>` : '<span class="badge">not yet observed to fire</span>';
        parts.push(`<div class="row"><span class="v">${esc(h.type)} on ${esc(h.host)} — ${loc({ url: src, file: fileLabel(src), line: h.line })} via ${esc(matchedPred)} ${badge}</span></div>`);
      });
    }

    target.className = '';
    target.innerHTML = parts.join('') || '<div class="row muted">(none found — this is normal for elements whose behaviour comes entirely from an ancestor)</div>';
    wireLocHovers(target);
  }

  /* -------------------------------------------------- debugger bridge
   * Top-level let/const in a classic <script> aren't window properties and
   * there's no plain-JS way to enumerate them — the one feature here that
   * genuinely needs the Debugger Protocol rather than DOM/CSSOM access,
   * hence chrome.debugger (and Chrome's "this browser is being debugged"
   * banner while attached — see ../DESIGN.md M7). Shared between the
   * variables sidebar and any "peek live value" button in the graph, so
   * attaching once covers both.
   */
  let debuggerAttached = false;
  let globalsData = null;
  let globalsFilter = '';
  let hideFunctions = true;

  function dbgCall(kind, extra) {
    return chrome.runtime.sendMessage({ __ld: true, kind, ...extra }).catch((e) => ({ ok: false, error: String(e) }));
  }
  function describeGlobal(g) {
    if (g.type === 'function') return g.description ? g.description.split('\n')[0].slice(0, 60) : 'function';
    if (g.type === 'undefined') return 'undefined';
    if (g.value !== undefined) return JSON.stringify(g.value);
    if (g.preview) {
      const inner = g.preview.props.map((p) => `${p.name}: ${p.value}`).join(', ');
      return `${g.subtype || g.type} { ${inner}${g.preview.overflow ? ', …' : ''} }`;
    }
    return g.description || g.type;
  }
  async function findTopLevelBinding(name) {
    const scripts = Array.from(document.scripts).map((s) => s.src).filter(Boolean);
    for (const src of scripts) {
      const idx = await fetchIndex(src, 'js');
      if (!idx || !idx.ok || idx.skipped) continue;
      const rec = (idx.topLevel || []).find((t) => t.name === name);
      if (rec) return { url: src, rec };
    }
    return null;
  }

  /* ------------------------------------------------------- vars sidebar */

  async function openVarsSidebar() {
    if (!debuggerAttached) {
      $wsVars.innerHTML = `<div class="row muted">Variables need the debugger attached (shows Chrome's "being debugged" banner while on).</div><button class="peekbtn" id="ws-attach">Attach</button>`;
      shadow.getElementById('ws-attach').addEventListener('click', async () => {
        $wsVars.innerHTML = '<div class="loading">attaching…</div>';
        const res = await dbgCall('debugger-attach');
        if (!res.ok) { $wsVars.innerHTML = `<div class="row muted">could not attach: ${esc(res.error || 'unknown')}</div>`; return; }
        debuggerAttached = true;
        await refreshVars();
      });
      return;
    }
    await refreshVars();
  }
  async function refreshVars() {
    $wsVars.innerHTML = '<div class="loading">reading top-level variables…</div>';
    const res = await dbgCall('debugger-list-globals');
    if (!res.ok) { $wsVars.innerHTML = `<div class="row muted">${esc(res.error || 'failed to list globals')}</div>`; return; }
    globalsData = res.globals;
    renderVarsList();
  }
  function renderVarsList() {
    if (!globalsData) return;
    const items = globalsData.filter((g) => {
      if (hideFunctions && g.type === 'function') return false;
      if (globalsFilter && !g.name.toLowerCase().includes(globalsFilter.toLowerCase())) return false;
      return true;
    });
    const rows = items.map((g) => `
      <div class="gitem">
        <span class="gname" data-vname="${esc(g.name)}">${esc(g.name)}</span>
        <span class="gtype">${esc(g.subtype || g.type)}</span>
        <div class="gpreview">${esc(describeGlobal(g))}</div>
      </div>`).join('') || '<div class="row muted">(no matches)</div>';

    $wsVars.innerHTML = `
      <div class="attachbar"><span>${items.length} of ${globalsData.length}</span><button id="ws-detach" class="peekbtn">Detach</button></div>
      <input class="gsearch" id="ws-search" placeholder="Filter…" value="${esc(globalsFilter)}">
      <label class="gtoggle"><input type="checkbox" id="ws-hidefn" ${hideFunctions ? 'checked' : ''}> hide functions</label>
      ${rows}
    `;
    shadow.getElementById('ws-detach').addEventListener('click', async () => {
      await dbgCall('debugger-detach'); debuggerAttached = false; globalsData = null; openVarsSidebar();
    });
    const search = shadow.getElementById('ws-search');
    search.addEventListener('input', () => {
      globalsFilter = search.value; renderVarsList();
      const s2 = shadow.getElementById('ws-search'); s2.focus(); s2.selectionStart = s2.value.length;
    });
    shadow.getElementById('ws-hidefn').addEventListener('change', (e) => { hideFunctions = e.target.checked; renderVarsList(); });
    shadow.querySelectorAll('.ws-vars .gname').forEach((elm) => {
      elm.addEventListener('click', () => openWorkspace({ type: 'variable', name: elm.dataset.vname }));
    });
  }

  /* --------------------------------------------------------- page report
   * Page-wide, not seed-specific, so it's computed once per workspace
   * session (fresh open), not re-run on every pivot. */

  let reportLoaded = false;
  $wsFooterHead.addEventListener('click', () => {
    const open = $wsFooter.classList.toggle('open');
    $wsFooterHead.textContent = (open ? '▾' : '▸') + ' Page report — unused CSS, orphaned handlers';
    if (open && !reportLoaded) { reportLoaded = true; renderPageReportInline(); }
  });

  async function renderPageReportInline() {
    $wsFooterBody.innerHTML = '<div class="loading">scanning…</div>';

    const unusedBySheet = [];
    for (let si = 0; si < document.styleSheets.length; si++) {
      const sheet = document.styleSheets[si];
      const idx = sheet.href ? await fetchIndex(sheet.href, 'css') : null;
      const entries = walkAllStyleRules(sheet);
      const dead = [];
      for (const entry of entries) {
        let n = 0; try { n = document.querySelectorAll(entry.rule.selectorText.split(',')[0].trim()).length; } catch (e) { continue; }
        if (n === 0) {
          const line = idx && idx.ok && !idx.skipped ? (idx.flat[entry.ordinal] || {}).line : null;
          dead.push({ selector: entry.rule.selectorText, line });
        }
      }
      if (dead.length) unusedBySheet.push({ href: sheet.href, total: entries.length, dead });
    }

    const scripts = Array.from(document.scripts).map((s) => s.src).filter(Boolean);
    const fired = await queryFiredCounts();
    const firedByLine = new Map();
    fired.forEach((f) => { const fr = parseFrame(f.key.split('|')[0]); if (fr) firedByLine.set(fr.line + '|' + f.key.split('|').slice(1).join('|'), f); });
    const orphaned = [];
    for (const src of scripts) {
      const idx = await fetchIndex(src, 'js');
      if (!idx || !idx.ok || idx.skipped) continue;
      (idx.handlers || []).forEach((h) => {
        const stat = firedByLine.get(h.line + '|' + h.type);
        if (!stat) orphaned.push({ src, h });
      });
    }

    const unusedHtml = unusedBySheet.length
      ? unusedBySheet.map((s) => `<div class="reportSection"><h4>${esc(fileLabel(s.href))} — ${s.dead.length} of ${s.total} rules match nothing on this page</h4>` +
          s.dead.map((d) => `<div class="row"><span class="v">${esc(d.selector)}${d.line ? ' — ' + loc({ url: s.href, file: fileLabel(s.href), line: d.line }) : ''}</span></div>`).join('') + `</div>`).join('')
      : '<div class="row muted">no unused rules found</div>';

    const orphanedHtml = orphaned.length
      ? orphaned.map(({ src, h }) => `<div class="row"><span class="v">${esc(h.type)} on ${esc(h.host)} — ${loc({ url: src, file: fileLabel(src), line: h.line })} — not yet observed to fire this session</span></div>`).join('')
      : '<div class="row muted">every delegated handler has fired at least once this session</div>';

    $wsFooterBody.innerHTML = `
      <div class="section"><div class="head">Unused CSS rules</div>${unusedHtml}</div>
      <hr class="divider">
      <div class="section"><div class="head">Handlers not yet observed to fire <span class="muted">(session-relative, not proof of dead code — click around first)</span></div>${orphanedHtml}</div>
    `;
    wireLocHovers($wsFooterBody);
  }

  /* ------------------------------------------------------------- graph
   * "Select an element (or a variable), see the graph of files, variables
   * and data connected to it, all the way out to the edges." Built
   * entirely from data the other milestones already compute — the one new
   * piece for element seeds is ldIndexJsTopLevel (source.js), which
   * resolves a stack frame's line to its enclosing top-level function and,
   * for functions, which other top-level names its body references. The
   * one new piece for variable seeds is probe.js's resolveByRange (§M9):
   * a WeakMap can't answer "what did this function create," so probe.js
   * also keeps a bounded circular log of creation/listener events to
   * answer that in reverse.
   *
   * "All the way to the edges" can't mean literally unbounded — validated
   * live (see ../DESIGN.md M8): an unrestricted fan-out from one seed
   * function reached 80 of the file's 96 top-level bindings and 1,182
   * edges. Sibling functions discovered via a shared data node are added
   * so you can see them, but not expanded further. Capped at 140 nodes /
   * 3 hops as a backstop beyond that.
   */
  const GRAPH_COLORS = { element: '#2a78d6', file: '#7c7b74', function: '#4a3aa7', data: '#eda100', cssRule: '#1baf7a', cssVar: '#e87ba4', listener: '#e34948' };
  const GRAPH_RADIUS = { element: 12, file: 7, function: 7, data: 8, cssRule: 6, cssVar: 6, listener: 6 };
  const MAX_GRAPH_NODES = 140, MAX_GRAPH_HOPS = 3, MAX_ELEMENTS_PER_FUNCTION = 8;

  function dedupeElements(els) {
    // A table renderer creates dozens of near-identical <tr>s; showing each
    // as its own node would swamp the graph, so identical tag+id+class
    // signatures collapse into one node labelled with a count.
    const bySig = new Map();
    els.forEach((el) => {
      const sig = describeShort(el);
      if (!bySig.has(sig)) bySig.set(sig, []);
      bySig.get(sig).push(el);
    });
    return Array.from(bySig.entries()).map(([sig, list]) => ({ sig, sample: list[0], count: list.length }));
  }

  async function buildGraphFromSeed(seed) {
    const nodes = new Map();
    const edges = [];

    function addNode(id, type, label, meta) {
      if (nodes.has(id)) return nodes.get(id);
      if (nodes.size >= MAX_GRAPH_NODES) return null;
      const n = { id, type, label, meta: meta || {} };
      nodes.set(id, n);
      return n;
    }
    function addEdge(from, to, label) {
      if (!from || !to) return;
      edges.push({ from: from.id, to: to.id, label: label || '' });
    }

    const topLevelByUrl = new Map();
    async function getTopLevel(url) {
      if (topLevelByUrl.has(url)) return topLevelByUrl.get(url);
      const idx = await fetchIndex(url, 'js');
      const tl = (idx && idx.ok && !idx.skipped) ? (idx.topLevel || []) : [];
      topLevelByUrl.set(url, tl);
      return tl;
    }
    function findEnclosing(tl, line) { return tl.find((t) => line >= t.line && line <= t.endLine) || null; }
    async function resolveLineToNode(url, line) {
      const tl = await getTopLevel(url);
      const rec = findEnclosing(tl, line);
      if (!rec) return null;
      const id = (rec.kind === 'data' ? 'data:' : 'fn:') + url + ':' + rec.name;
      return nodes.get(id) || addNode(id, rec.kind === 'data' ? 'data' : 'function', rec.name, { url, line: rec.line, endLine: rec.endLine, refs: rec.refs || [] });
    }
    async function resolveFrameToNode(frame) {
      const fr = parseFrame(frame);
      return fr ? resolveLineToNode(fr.url, fr.line) : null;
    }
    const reverseByUrl = new Map();
    async function getReverse(url) {
      if (reverseByUrl.has(url)) return reverseByUrl.get(url);
      const tl = await getTopLevel(url);
      const rev = new Map();
      tl.forEach((t) => { if (t.kind === 'function') t.refs.forEach((r) => { if (!rev.has(r)) rev.set(r, []); rev.get(r).push(t.name); }); });
      reverseByUrl.set(url, rev);
      return rev;
    }

    async function addStylesAndListenersFor(el, elNode, frontier) {
      const hits = matchedRulesFor(el);
      const perProp = propertyWinners(hits);
      const seenVars = new Set();
      for (const name of Object.keys(perProp)) {
        const winner = perProp[name][0];
        const ruleId = 'rule:' + winner.sheetHref + '#' + winner.ordinal;
        let ruleNode = nodes.get(ruleId);
        if (!ruleNode) {
          const label = winner.selector.length > 28 ? winner.selector.slice(0, 28) + '…' : winner.selector;
          ruleNode = addNode(ruleId, 'cssRule', label, { sheetHref: winner.sheetHref, cssText: winner.rule.cssText, selector: winner.selector });
          if (ruleNode) {
            addEdge(elNode, ruleNode, 'styledBy');
            if (winner.sheetHref) addEdge(ruleNode, addNode('file:' + winner.sheetHref, 'file', fileLabel(winner.sheetHref), { url: winner.sheetHref }), 'in');
          }
        }
        const varMatch = winner.propValue.match(/var\((--[\w-]+)\)/);
        if (varMatch && ruleNode && !seenVars.has(varMatch[1])) {
          seenVars.add(varMatch[1]);
          const resolved = resolveVar(el, varMatch[1]);
          const varNode = addNode('var:' + varMatch[1], 'cssVar', varMatch[1], { varName: varMatch[1], activeValue: resolved.activeValue, defs: resolved.defs });
          if (varNode) addEdge(ruleNode, varNode, 'uses');
        }
      }

      const chain = ancestorsOf(el);
      const chainRecords = await queryProbe(chain);
      const own = chainRecords[chainRecords.length - 1];
      if (own && own.listeners) {
        for (const l of own.listeners) {
          const fr = parseFrame(l.frame);
          const lNode = addNode('listener:own:' + l.type + ':' + (fr ? fr.url + ':' + fr.line : l.key), 'listener', l.type + ' (own)', { url: fr && fr.url, line: fr && fr.line });
          if (lNode) {
            addEdge(elNode, lNode, 'handledBy');
            if (fr) { const fnNode = await resolveFrameToNode(l.frame); if (fnNode) { addEdge(lNode, fnNode, 'in'); frontier.push(fnNode); } }
          }
        }
      }
      const scripts = Array.from(document.scripts).map((s) => s.src).filter(Boolean);
      for (const src of scripts) {
        const idx = await fetchIndex(src, 'js');
        if (!idx || !idx.ok || idx.skipped) continue;
        for (const h of idx.handlers || []) {
          const hostEl = h.host === 'document' ? document : h.host === 'window' ? window : document.querySelector(h.host);
          if (!hostEl) continue;
          const inScope = hostEl === document || hostEl === window || (hostEl.contains && hostEl.contains(el));
          if (!inScope) continue;
          let matchedPred = null;
          if (h.predicates.length === 0) matchedPred = '(unconditional)';
          else { for (const p of h.predicates) { try { if (el.closest(p)) { matchedPred = p; break; } } catch (e) {} } }
          if (matchedPred == null) continue;
          const lNode = addNode('listener:deleg:' + h.type + ':' + src + ':' + h.line, 'listener', h.type + ' (delegated)', { url: src, line: h.line });
          if (lNode) {
            addEdge(elNode, lNode, 'handledBy');
            const fnNode = await resolveLineToNode(src, h.line);
            if (fnNode) { addEdge(lNode, fnNode, 'in'); frontier.push(fnNode); }
          }
        }
      }
    }

    let seedNode = null;
    const frontier = [];

    if (seed.type === 'element') {
      const el = seed.el;
      seedNode = addNode('el:' + describeShort(el) + ':seed', 'element', describeShort(el), { liveEl: el });
      const [record] = await queryProbe([el]);
      if (record && record.origin) {
        let prev = seedNode, prevLabel = 'createdBy';
        const seen = new Set();
        for (const frame of record.frames || []) {
          const node = await resolveFrameToNode(frame);
          if (!node || seen.has(node.id)) continue;
          seen.add(node.id);
          addEdge(prev, node, prevLabel);
          prev = node; prevLabel = 'calledBy';
          frontier.push(node);
        }
      } else {
        const path = computePath(el);
        const idx = await fetchIndex(location.href, 'html');
        if (idx && idx.ok && !idx.skipped) {
          const map = new Map(idx.byPath);
          const rec = map.get(path);
          const fileNode = addNode('file:' + location.href, 'file', fileLabel(location.href), { url: location.href, line: rec ? rec.line : null });
          addEdge(seedNode, fileNode, 'definedIn');
        }
      }
      await addStylesAndListenersFor(el, seedNode, frontier);
    } else if (seed.type === 'variable') {
      const found = await findTopLevelBinding(seed.name);
      if (!found) return { nodes: [], edges: [], truncated: false, seedId: null, error: `"${seed.name}" not found in any script's top-level scope` };
      const { url, rec } = found;
      seedNode = addNode('data:' + url + ':' + rec.name, 'data', rec.name, { url, line: rec.line, endLine: rec.endLine, refs: [] });
      const rev = await getReverse(url);
      const referencing = rev.get(rec.name) || [];
      const tl = await getTopLevel(url);
      for (const fnName of referencing) {
        const fnRec = tl.find((t) => t.name === fnName);
        if (!fnRec) continue;
        const fnId = 'fn:' + url + ':' + fnRec.name;
        let fnNode = nodes.get(fnId);
        if (!fnNode) fnNode = addNode(fnId, 'function', fnRec.name, { url, line: fnRec.line, endLine: fnRec.endLine, refs: fnRec.refs || [] });
        if (!fnNode) continue;
        addEdge(fnNode, seedNode, 'references');
        frontier.push(fnNode);

        const els = await resolveByRange(url, fnRec.line, fnRec.endLine);
        const deduped = dedupeElements(els).slice(0, MAX_ELEMENTS_PER_FUNCTION);
        for (const { sig, sample, count } of deduped) {
          const elId = 'el:' + sig + ':' + fnId;
          const label = count > 1 ? sig + ' ×' + count : sig;
          const elNode = addNode(elId, 'element', label, { liveEl: sample, count });
          if (elNode) addEdge(elNode, fnNode, 'createdBy');
        }
      }
    } else if (seed.type === 'function') {
      seedNode = addNode('fn:' + seed.url + ':' + seed.name, 'function', seed.name, { url: seed.url, line: seed.line, endLine: seed.endLine, refs: seed.refs || [] });
      frontier.push(seedNode);
    }

    let hop = 0;
    let currentFrontier = frontier.filter(Boolean);
    while (hop < MAX_GRAPH_HOPS && currentFrontier.length && nodes.size < MAX_GRAPH_NODES) {
      const nextFrontier = [];
      for (const fnNode of currentFrontier) {
        if (fnNode.type !== 'function' || !fnNode.meta.refs) continue;
        const url = fnNode.meta.url;
        const tl = await getTopLevel(url);
        for (const refName of fnNode.meta.refs) {
          if (nodes.size >= MAX_GRAPH_NODES) break;
          const rec = tl.find((t) => t.name === refName);
          if (!rec) continue;
          const id = (rec.kind === 'data' ? 'data:' : 'fn:') + url + ':' + rec.name;
          let refNode = nodes.get(id);
          const isNew = !refNode;
          if (!refNode) refNode = addNode(id, rec.kind === 'data' ? 'data' : 'function', rec.name, { url, line: rec.line, endLine: rec.endLine, refs: rec.refs || [] });
          if (!refNode) continue;
          addEdge(fnNode, refNode, 'references');
          if (isNew && refNode.type === 'function') nextFrontier.push(refNode);
          if (refNode.type === 'data') {
            const rev = await getReverse(url);
            for (const sibName of rev.get(refName) || []) {
              if (sibName === fnNode.label || nodes.size >= MAX_GRAPH_NODES) continue;
              const sibRec = tl.find((t) => t.name === sibName);
              if (!sibRec) continue;
              const sibId = 'fn:' + url + ':' + sibRec.name;
              let sibNode = nodes.get(sibId);
              if (!sibNode) sibNode = addNode(sibId, 'function', sibRec.name, { url, line: sibRec.line, endLine: sibRec.endLine, refs: sibRec.refs || [] });
              if (!sibNode) continue;
              // Deliberately not pushed onto nextFrontier — see ../DESIGN.md M8.
              addEdge(sibNode, refNode, 'references');
            }
          }
        }
      }
      currentFrontier = nextFrontier;
      hop++;
    }

    return { nodes: Array.from(nodes.values()), edges, truncated: nodes.size >= MAX_GRAPH_NODES, seedId: seedNode ? seedNode.id : null };
  }

  /* --------------------------------------------------------- layouts */

  function layoutForce(nodes, edges, seedId, width, height) {
    const marginL = 40, marginR = 170, marginT = 30, marginB = 30;
    const clampX = (x) => Math.max(marginL, Math.min(width - marginR, x));
    const clampY = (y) => Math.max(marginT, Math.min(height - marginB, y));
    nodes.forEach((n, i) => {
      if (n.id === seedId) { n.x = width / 2; n.y = height / 2; n.fixed = true; }
      else { const a = (i / nodes.length) * 2 * Math.PI; n.x = clampX(width / 2 + Math.cos(a) * 220); n.y = clampY(height / 2 + Math.sin(a) * 220); n.fixed = false; }
      n.vx = 0; n.vy = 0;
    });
    const idIndex = new Map(nodes.map((n, i) => [n.id, i]));
    const pairs = edges.map((e) => [idIndex.get(e.from), idIndex.get(e.to)]).filter(([a, b]) => a != null && b != null);
    const REPULSION = 2600, SPRING = 0.02, SPRING_LEN = 85, DAMPING = 0.82, CENTER = 0.008;
    for (let tick = 0; tick < 220; tick++) {
      for (let i = 0; i < nodes.length; i++) {
        for (let j = i + 1; j < nodes.length; j++) {
          const dx = nodes[i].x - nodes[j].x, dy = nodes[i].y - nodes[j].y;
          const distSq = Math.max(dx * dx + dy * dy, 4);
          const dist = Math.sqrt(distSq);
          const force = REPULSION / distSq;
          const fx = (dx / dist) * force, fy = (dy / dist) * force;
          if (!nodes[i].fixed) { nodes[i].vx += fx; nodes[i].vy += fy; }
          if (!nodes[j].fixed) { nodes[j].vx -= fx; nodes[j].vy -= fy; }
        }
      }
      for (const [a, b] of pairs) {
        const na = nodes[a], nb = nodes[b];
        const dx = nb.x - na.x, dy = nb.y - na.y;
        const dist = Math.max(Math.sqrt(dx * dx + dy * dy), 1);
        const force = SPRING * (dist - SPRING_LEN);
        const fx = (dx / dist) * force, fy = (dy / dist) * force;
        if (!na.fixed) { na.vx += fx; na.vy += fy; }
        if (!nb.fixed) { nb.vx -= fx; nb.vy -= fy; }
      }
      for (const n of nodes) {
        if (n.fixed) continue;
        n.vx += (width / 2 - n.x) * CENTER;
        n.vy += (height / 2 - n.y) * CENTER;
        n.vx *= DAMPING; n.vy *= DAMPING;
        n.x = clampX(n.x + n.vx);
        n.y = clampY(n.y + n.vy);
      }
    }
  }

  function layoutTree(nodes, edges, seedId, width, height) {
    // Hop-distance from the seed, top to bottom — makes an unexpectedly
    // distant connection visually obvious instead of hiding it in a
    // tangle. One-shot placement, no simulation.
    const marginL = 40, marginR = 170, marginT = 30, marginB = 30;
    const adj = new Map(nodes.map((n) => [n.id, []]));
    edges.forEach((e) => { adj.get(e.from) && adj.get(e.from).push(e.to); adj.get(e.to) && adj.get(e.to).push(e.from); });
    const dist = new Map([[seedId, 0]]);
    const queue = [seedId];
    while (queue.length) {
      const cur = queue.shift();
      for (const nb of adj.get(cur) || []) if (!dist.has(nb)) { dist.set(nb, dist.get(cur) + 1); queue.push(nb); }
    }
    const maxHop = Math.max(0, ...Array.from(dist.values()));
    const bands = new Map();
    nodes.forEach((n) => {
      const h = dist.has(n.id) ? dist.get(n.id) : maxHop + 1;
      if (!bands.has(h)) bands.set(h, []);
      bands.get(h).push(n);
    });
    const bandCount = Math.max(...Array.from(bands.keys())) + 1;
    const bandHeight = (height - marginT - marginB) / (bandCount + 1);
    Array.from(bands.entries()).forEach(([hop, list]) => {
      const y = marginT + bandHeight * (hop + 1);
      list.forEach((n, i) => {
        n.x = Math.max(marginL, Math.min(width - marginR, width * (i + 1) / (list.length + 1)));
        n.y = y;
      });
    });
  }

  function layoutCluster(nodes, width, height) {
    // Grouped by type into columns — good for comparing siblings (e.g.
    // every function in one column) rather than tracing distance.
    const marginL = 40, marginR = 170, marginT = 30, marginB = 30;
    const order = ['element', 'data', 'function', 'file', 'cssRule', 'cssVar', 'listener'];
    const groups = new Map();
    nodes.forEach((n) => { if (!groups.has(n.type)) groups.set(n.type, []); groups.get(n.type).push(n); });
    const types = order.filter((t) => groups.has(t));
    const colWidth = (width - marginL - marginR) / (types.length || 1);
    types.forEach((t, ci) => {
      const list = groups.get(t);
      const x = marginL + colWidth * (ci + 0.5);
      list.forEach((n, i) => { n.x = x; n.y = marginT + (height - marginT - marginB) * (i + 1) / (list.length + 1); });
    });
  }

  /* ------------------------------------------------------ workspace state */

  let currentLayout = 'force';
  let currentGraph = null;
  let manualPositions = new Map(); // id -> {x,y}, drag overrides surviving re-render
  let hiddenEdgeLabels = new Set();
  let seedHistory = [];   // past seeds, oldest first
  let activeSeed = null;
  let dragging = null;    // {id, node}

  function crumbLabelFor(seed) {
    if (!seed) return '';
    if (seed.type === 'element') return describeShort(seed.el);
    if (seed.type === 'variable') return seed.name;
    return seed.name || '?';
  }

  function renderBreadcrumb() {
    const trail = activeSeed ? [...seedHistory, activeSeed] : [];
    $wsCrumbs.innerHTML = trail.map((s, i) =>
      `<button data-i="${i}" ${i === trail.length - 1 ? 'disabled' : ''}>${esc(crumbLabelFor(s))}</button>`
    ).join('<span> › </span>');
    trail.forEach((s, i) => {
      const btn = shadow.querySelector(`.ws-crumbs button[data-i="${i}"]`);
      if (btn && i !== trail.length - 1) btn.addEventListener('click', () => {
        seedHistory = trail.slice(0, i);
        openWorkspace(trail[i], { pushCurrent: false });
      });
    });
  }

  function launchWorkspace(el) {
    const fresh = $workspace.style.display !== 'flex';
    $workspace.style.display = 'flex';
    if (fresh) {
      reportLoaded = false;
      $wsFooter.classList.remove('open');
      $wsFooterHead.textContent = '▸ Page report — unused CSS, orphaned handlers';
      seedHistory = [];
      activeSeed = null;
      openVarsSidebar();
    }
    if (el) openWorkspace({ type: 'element', el });
    else {
      $gsvg.innerHTML = '';
      $wsInfo.innerHTML = '';
      $wsSubtitle.textContent = 'click a variable in the sidebar, or Alt+click an element on the page, to start';
      $wsEdgeFilters.innerHTML = '';
      renderBreadcrumb();
    }
  }

  async function openWorkspace(seed, { pushCurrent = true } = {}) {
    if (pushCurrent && activeSeed) seedHistory.push(activeSeed);
    activeSeed = seed;
    manualPositions = new Map();
    renderBreadcrumb();
    $wsSubtitle.textContent = 'building…';
    $gsvg.innerHTML = '';

    const graph = await buildGraphFromSeed(seed);
    currentGraph = graph;
    if (graph.error) {
      $wsSubtitle.textContent = graph.error;
      return;
    }
    hiddenEdgeLabels = new Set();
    $wsSubtitle.textContent = `${graph.nodes.length} nodes, ${graph.edges.length} edges${graph.truncated ? ' — truncated at node/hop cap' : ''}`;
    renderEdgeFilters(graph);
    applyLayoutAndRender();
  }

  function renderEdgeFilters(graph) {
    const labels = Array.from(new Set(graph.edges.map((e) => e.label))).filter(Boolean);
    $wsEdgeFilters.innerHTML = labels.length
      ? 'edges: ' + labels.map((l) => `<label><input type="checkbox" data-label="${esc(l)}" checked> ${esc(l)}</label>`).join(' ')
      : '';
    $wsEdgeFilters.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
      cb.addEventListener('change', () => {
        const label = cb.dataset.label;
        if (cb.checked) hiddenEdgeLabels.delete(label); else hiddenEdgeLabels.add(label);
        applyEdgeVisibility();
      });
    });
  }

  function applyEdgeVisibility() {
    $gsvg.querySelectorAll('.gedge').forEach((line) => {
      line.style.display = hiddenEdgeLabels.has(line.dataset.label) ? 'none' : '';
    });
  }

  shadow.querySelectorAll('[data-layout]').forEach((btn) => {
    btn.addEventListener('click', () => {
      currentLayout = btn.dataset.layout;
      shadow.querySelectorAll('[data-layout]').forEach((b) => b.classList.toggle('on', b === btn));
      manualPositions = new Map();
      applyLayoutAndRender();
    });
  });
  shadow.getElementById('wsResetLayout').addEventListener('click', () => {
    manualPositions = new Map();
    applyLayoutAndRender();
  });

  function applyLayoutAndRender() {
    if (!currentGraph || !currentGraph.nodes.length) return;
    const W = 1000, H = 700;
    if (currentLayout === 'force') layoutForce(currentGraph.nodes, currentGraph.edges, currentGraph.seedId, W, H);
    else if (currentLayout === 'tree') layoutTree(currentGraph.nodes, currentGraph.edges, currentGraph.seedId, W, H);
    else layoutCluster(currentGraph.nodes, W, H);
    currentGraph.nodes.forEach((n) => { if (manualPositions.has(n.id)) Object.assign(n, manualPositions.get(n.id)); });
    renderGraphSvg(currentGraph);
  }

  async function showNodeInfo(node) {
    if (!node) { $wsInfo.innerHTML = ''; return; }
    let html = `<h3 style="margin:0 0 6px;font-size:12px;color:#fff">${esc(node.label)} <span class="muted">(${esc(node.type)})</span></h3>`;
    if (node.type === 'cssRule') {
      html += `<div class="ctx">${esc(node.meta.cssText)}</div>`;
    } else if (node.type === 'cssVar') {
      html += `<div class="row"><span class="k">active</span><span class="v">${esc(node.meta.activeValue)}</span></div>`;
      (node.meta.defs || []).forEach((d) => {
        html += `<div class="frame">${esc(d.selector)}${d.media ? ' @media ' + esc(d.media) : ''} → ${esc(d.value)} ${d.active ? '<span class="badge ok">active</span>' : '<span class="badge">inactive</span>'}</div>`;
      });
    } else if (node.type === 'element') {
      const live = node.meta.liveEl;
      html += live && live.isConnected
        ? `<div class="row muted">${node.meta.count > 1 ? node.meta.count + ' matching elements — showing one' : 'live on the page'}</div><button class="peekbtn" id="gi-pivot">pivot graph here →</button>`
        : `<div class="row muted">no longer on the page</div>`;
    } else if (node.meta.url && node.meta.line) {
      html += `<div class="row muted">${esc(fileLabel(node.meta.url))}:${node.meta.line}</div><div class="ctx" id="gi-ctx">loading…</div>`;
      if (node.type === 'function') html += `<button class="peekbtn" id="gi-pivot">pivot graph here →</button>`;
    }
    if (node.type === 'data') {
      html += `<div><button class="peekbtn" id="gi-pivot">pivot graph here →</button> <button class="peekbtn" id="gi-peek">peek live value</button></div><div class="gsample" id="gi-sample" style="display:none"></div>`;
    }
    $wsInfo.innerHTML = html;

    if (node.meta.url && node.meta.line && node.type !== 'cssRule' && node.type !== 'cssVar' && node.type !== 'element') {
      const res = await getContext(node.meta.url, node.meta.line);
      const ctxEl = shadow.getElementById('gi-ctx');
      if (ctxEl) ctxEl.textContent = res.ok ? res.lines.map((l) => (l.n === node.meta.line ? '▸ ' : '  ') + l.n + '  ' + l.code).join('\n') : '(could not load source)';
    }
    const pivotBtn = shadow.getElementById('gi-pivot');
    if (pivotBtn) pivotBtn.addEventListener('click', () => {
      if (node.type === 'element') openWorkspace({ type: 'element', el: node.meta.liveEl });
      else if (node.type === 'data') openWorkspace({ type: 'variable', name: node.label });
      else if (node.type === 'function') openWorkspace({ type: 'function', name: node.label, url: node.meta.url, line: node.meta.line, endLine: node.meta.endLine, refs: node.meta.refs });
    });
    const peekBtn = shadow.getElementById('gi-peek');
    if (peekBtn) peekBtn.addEventListener('click', async () => {
      const sampleEl = shadow.getElementById('gi-sample');
      sampleEl.style.display = 'block';
      sampleEl.textContent = 'loading…';
      if (!debuggerAttached) {
        const att = await dbgCall('debugger-attach');
        if (!att.ok) { sampleEl.textContent = 'could not attach: ' + (att.error || 'unknown'); return; }
        debuggerAttached = true;
      }
      const evalRes = await dbgCall('debugger-eval-name', { name: node.label });
      if (!evalRes.ok || !evalRes.objectId) { sampleEl.textContent = evalRes.description || evalRes.error || '(no value — not readable as a bare name)'; return; }
      const peekRes = await dbgCall('debugger-peek', { objectId: evalRes.objectId });
      if (!peekRes.ok) { sampleEl.textContent = '(could not read: ' + (peekRes.error || 'unknown error') + ')'; return; }
      const d = peekRes.data;
      if (d.kind === 'array') sampleEl.textContent = `length: ${d.length}\nfirst ${Math.min(20, d.length)}:\n` + JSON.stringify(d.sample, null, 1);
      else if (d.kind === 'object') sampleEl.textContent = `${d.keyCount} keys, first ${Math.min(50, d.keyCount)}:\n` + JSON.stringify(d.sample, null, 1);
      else sampleEl.textContent = JSON.stringify((d && d.value !== undefined) ? d.value : d, null, 1);
    });
  }

  function svgPoint(evt) {
    const pt = new DOMPoint(evt.clientX, evt.clientY);
    const inv = $gsvg.getScreenCTM().inverse();
    return pt.matrixTransform(inv);
  }

  function renderGraphSvg(graph) {
    const neighbors = new Map();
    graph.nodes.forEach((n) => neighbors.set(n.id, new Set([n.id])));
    graph.edges.forEach((e) => { neighbors.get(e.from) && neighbors.get(e.from).add(e.to); neighbors.get(e.to) && neighbors.get(e.to).add(e.from); });

    const edgeSvg = graph.edges.map((e) => {
      const a = graph.nodes.find((n) => n.id === e.from), b = graph.nodes.find((n) => n.id === e.to);
      if (!a || !b) return '';
      return `<line class="gedge" data-a="${esc(e.from)}" data-b="${esc(e.to)}" data-label="${esc(e.label)}" x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}"></line>`;
    }).join('');

    const nodeSvg = graph.nodes.map((n) => {
      const color = GRAPH_COLORS[n.type] || '#888';
      const r = GRAPH_RADIUS[n.type] || 6;
      const label = n.label.length > 20 ? n.label.slice(0, 20) + '…' : n.label;
      return `<g class="gnode" data-id="${esc(n.id)}">
        <circle cx="${n.x}" cy="${n.y}" r="${r}" fill="${color}"></circle>
        <text x="${n.x + r + 3}" y="${n.y + 3}">${esc(label)}</text>
      </g>`;
    }).join('');

    $gsvg.setAttribute('viewBox', '0 0 1000 700');
    $gsvg.innerHTML = edgeSvg + nodeSvg;
    applyEdgeVisibility();

    $gsvg.querySelectorAll('.gnode').forEach((g) => {
      const id = g.dataset.id;
      const node = graph.nodes.find((n) => n.id === id);

      g.addEventListener('mouseenter', () => {
        if (dragging) return;
        const keep = neighbors.get(id) || new Set([id]);
        $gsvg.querySelectorAll('.gnode').forEach((o) => { o.style.opacity = keep.has(o.dataset.id) ? '1' : '0.15'; });
        $gsvg.querySelectorAll('.gedge').forEach((l) => { l.style.opacity = (l.dataset.a === id || l.dataset.b === id) ? '0.9' : '0.08'; });
        showNodeInfo(node);
      });
      g.addEventListener('mouseleave', () => {
        if (dragging) return;
        $gsvg.querySelectorAll('.gnode').forEach((o) => { o.style.opacity = '1'; });
        $gsvg.querySelectorAll('.gedge').forEach((l) => { l.style.opacity = '1'; });
      });
      g.addEventListener('mousedown', (e) => {
        e.preventDefault();
        dragging = { id, node };
        $gsvg.style.cursor = 'grabbing';
      });
      g.addEventListener('dblclick', () => {
        if (node.type === 'element') openWorkspace({ type: 'element', el: node.meta.liveEl });
        else if (node.type === 'data') openWorkspace({ type: 'variable', name: node.label });
        else if (node.type === 'function') openWorkspace({ type: 'function', name: node.label, url: node.meta.url, line: node.meta.line, endLine: node.meta.endLine, refs: node.meta.refs });
      });
    });

  }

  // Wired once, not per-render: the SVG's whole innerHTML is replaced on
  // every layout switch and pivot, so listeners attached inside
  // renderGraphSvg would otherwise accumulate a fresh copy each time.
  // `dragging` is module-scoped, so a one-time listener here still sees
  // whichever node the (freshly re-attached, per-render) mousedown handler
  // most recently set it to.
  $gsvg.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const p = svgPoint(e);
    dragging.node.x = p.x; dragging.node.y = p.y;
    manualPositions.set(dragging.id, { x: p.x, y: p.y });
    const g = $gsvg.querySelector(`.gnode[data-id="${CSS.escape(dragging.id)}"]`);
    if (g) {
      g.querySelector('circle').setAttribute('cx', p.x); g.querySelector('circle').setAttribute('cy', p.y);
      const r = GRAPH_RADIUS[dragging.node.type] || 6;
      const t = g.querySelector('text'); t.setAttribute('x', p.x + r + 3); t.setAttribute('y', p.y + 3);
    }
    $gsvg.querySelectorAll(`.gedge[data-a="${CSS.escape(dragging.id)}"]`).forEach((l) => { l.setAttribute('x1', p.x); l.setAttribute('y1', p.y); });
    $gsvg.querySelectorAll(`.gedge[data-b="${CSS.escape(dragging.id)}"]`).forEach((l) => { l.setAttribute('x2', p.x); l.setAttribute('y2', p.y); });
  });
  window.addEventListener('mouseup', () => { if (dragging) { dragging = null; $gsvg.style.cursor = 'grab'; } });
})();
