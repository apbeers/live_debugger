/* MAIN world, document_start — runs in the page's own JS realm, before any
 * script the page itself loads. Patches the handful of native APIs that
 * cover this app's entire element-creation and mutation surface (per the
 * read of brian_demo: two creation chokepoints, innerHTML, addEventListener,
 * setAttribute, classList — see ../DESIGN.md §4.2).
 *
 * Has no chrome.* access (MAIN world), so it talks to inspector.js purely
 * through the DOM: window.postMessage for query/response, and a shared
 * `data-ld-pinned` attribute that inspector.js sets on the pinned element so
 * this script can recognise "the user is watching this one" without ever
 * holding a reference to an object from the other JS realm.
 */
(function () {
  try { Error.stackTraceLimit = 12; } catch (e) { /* non-fatal */ }

  const records = new WeakMap();       // Node -> provenance record
  const firedCounts = new Map();       // handlerKey -> { count, last }

  /* A WeakMap can't be enumerated — there is no way to ask it "what have
   * you got," which is fine for "give me the record for THIS node" but
   * useless for "which elements did function X create" (needed for the
   * variable-seeded graph: variable -> referencing functions -> elements
   * those functions created). So creation and listener events are ALSO
   * logged to this fixed-size circular buffer, holding WeakRefs so it
   * never keeps a removed element alive. Sized for a session of active
   * re-rendering, not a single page load — this app rebuilds hundreds of
   * elements per filter change. */
  const EVENT_LOG_CAP = 4000;
  const eventLog = new Array(EVENT_LOG_CAP);
  let eventLogHead = 0, eventLogCount = 0;
  function logEvent(kind, node, frames) {
    eventLog[eventLogHead] = { kind, node: new WeakRef(node), frames, t: performance.now() };
    eventLogHead = (eventLogHead + 1) % EVENT_LOG_CAP;
    eventLogCount = Math.min(eventLogCount + 1, EVENT_LOG_CAP);
  }
  function frameMatchesRange(frameStr, url, startLine, endLine) {
    if (!frameStr) return false;
    const m = frameStr.match(/([a-zA-Z]+:\/\/[^\s()]+):(\d+):(\d+)\)?\s*$/);
    if (!m) return false;
    return m[1] === url && +m[2] >= startLine && +m[2] <= endLine;
  }

  function touch(node) {
    let rec = records.get(node);
    if (!rec) {
      rec = { origin: null, via: null, frames: [], createdAt: null, mutations: [], listeners: [] };
      records.set(node, rec);
    }
    return rec;
  }

  function captureFrames() {
    const raw = (new Error()).stack || '';
    const out = [];
    for (const l of raw.split('\n').slice(1)) {
      if (l.includes('chrome-extension://')) continue;
      const t = l.trim();
      if (t) out.push(t);
      if (out.length >= 6) break;
    }
    return out;
  }

  function recordMutation(el, kind, detail) {
    try {
      const rec = touch(el);
      rec.mutations.push({ kind, detail, frame: captureFrames()[0] || null, t: performance.now() });
      if (rec.mutations.length > 10) rec.mutations.shift();
    } catch (e) { /* never break the page */ }
  }

  function bumpFired(key) {
    const e = firedCounts.get(key) || { count: 0, last: 0 };
    e.count++; e.last = performance.now();
    firedCounts.set(key, e);
  }

  function describeHost(t) {
    if (t === document) return 'document';
    if (t === window) return 'window';
    if (t && t.nodeType === 1) {
      let s = t.tagName.toLowerCase();
      if (t.id) s += '#' + t.id;
      return s;
    }
    return String(t);
  }

  /* ---- creation: the two chokepoints (el() and svgEl() both bottom out
   * here) plus html-string paths ---------------------------------------- */

  const origCreateElement = document.createElement.bind(document);
  document.createElement = function (...args) {
    const node = origCreateElement(...args);
    const rec = touch(node);
    rec.origin = 'created'; rec.via = 'createElement';
    rec.frames = captureFrames(); rec.createdAt = performance.now();
    logEvent('created', node, rec.frames);
    return node;
  };

  const origCreateElementNS = document.createElementNS.bind(document);
  document.createElementNS = function (...args) {
    const node = origCreateElementNS(...args);
    const rec = touch(node);
    rec.origin = 'created'; rec.via = 'createElementNS';
    rec.frames = captureFrames(); rec.createdAt = performance.now();
    logEvent('created', node, rec.frames);
    return node;
  };

  const innerHtmlDesc = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
  Object.defineProperty(Element.prototype, 'innerHTML', {
    configurable: true,
    get: innerHtmlDesc.get,
    set: function (v) {
      const before = new Set(this.querySelectorAll('*'));
      innerHtmlDesc.set.call(this, v);
      const frames = captureFrames();
      const t = performance.now();
      this.querySelectorAll('*').forEach((node) => {
        if (before.has(node)) return;
        const rec = touch(node);
        rec.origin = 'html-string'; rec.via = 'innerHTML';
        rec.frames = frames; rec.createdAt = t;
        logEvent('created', node, frames);
      });
    },
  });

  const origInsertAdjacentHTML = Element.prototype.insertAdjacentHTML;
  Element.prototype.insertAdjacentHTML = function (pos, html) {
    const scope = this.parentNode || document.documentElement;
    const before = new Set(scope.querySelectorAll('*'));
    const result = origInsertAdjacentHTML.call(this, pos, html);
    const frames = captureFrames();
    const t = performance.now();
    scope.querySelectorAll('*').forEach((node) => {
      if (before.has(node)) return;
      const rec = touch(node);
      rec.origin = 'html-string'; rec.via = 'insertAdjacentHTML';
      rec.frames = frames; rec.createdAt = t;
      logEvent('created', node, frames);
    });
    return result;
  };

  /* ---- listeners: addEventListener (covers document/window delegation and
   * the el() helper's onX attrs) plus a bounded set of on* property setters
   * for the direct-assignment pattern ($('#resetBtn').onclick = fn) -------- */

  const origAdd = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function (type, listener, options) {
    let toRegister = listener;
    try {
      const frames = captureFrames();
      const key = (frames[0] || 'unknown') + '|' + type;
      if (this && this.nodeType === 1) {
        touch(this).listeners.push({ type, frame: frames[0] || null, key, via: 'addEventListener' });
        logEvent('listener', this, frames);
      }
      if (typeof listener === 'function') {
        toRegister = function ldWrapped(e) {
          bumpFired(key);
          try {
            if (e && e.target && e.target.closest && e.target.closest('[data-ld-pinned]')) {
              window.postMessage({
                __ld: true, kind: 'listener-fired',
                entry: { type, key, frame: frames[0] || null, host: describeHost(this), ts: performance.now() },
              }, '*');
            }
          } catch (err) { /* never break the page */ }
          return listener.apply(this, arguments);
        };
      }
    } catch (e) { toRegister = listener; }
    return origAdd.call(this, type, toRegister, options);
  };

  ['onclick', 'onchange', 'oninput', 'onsubmit', 'onkeydown'].forEach((prop) => {
    const d = Object.getOwnPropertyDescriptor(HTMLElement.prototype, prop);
    if (!d || !d.set) return;
    Object.defineProperty(HTMLElement.prototype, prop, {
      configurable: true,
      get: d.get,
      set: function (fn) {
        const frames = captureFrames();
        touch(this).listeners.push({ type: prop.slice(2), frame: frames[0] || null, key: (frames[0] || 'unknown') + '|' + prop, via: 'property' });
        return d.set.call(this, fn);
      },
    });
  });

  /* ---- mutations: attributes and classList. Inline `.style.x =` writes are
   * NOT tracked in this pass — no public API exposes an element's `style`
   * back-reference the way classList does via its getter, and this app only
   * has 2 such call sites, so the Proxy machinery needed wasn't worth it.
   * setAttribute('style', ...) and classList ARE tracked. -------------------- */

  const origSetAttr = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name, value) {
    recordMutation(this, 'setAttribute', name + '=' + value);
    return origSetAttr.call(this, name, value);
  };

  const origRemoveAttr = Element.prototype.removeAttribute;
  Element.prototype.removeAttribute = function (name) {
    recordMutation(this, 'removeAttribute', name);
    return origRemoveAttr.call(this, name);
  };

  const classListProxyCache = new WeakMap();
  const origClassListDesc = Object.getOwnPropertyDescriptor(Element.prototype, 'classList');
  if (origClassListDesc && origClassListDesc.get) {
    Object.defineProperty(Element.prototype, 'classList', {
      configurable: true,
      get: function () {
        const real = origClassListDesc.get.call(this);
        let proxy = classListProxyCache.get(real);
        if (proxy) return proxy;
        const owner = this;
        proxy = new Proxy(real, {
          get(target, prop) {
            const val = Reflect.get(target, prop, target);
            if ((prop === 'add' || prop === 'remove' || prop === 'toggle') && typeof val === 'function') {
              return function (...args) {
                recordMutation(owner, 'classList.' + prop, args.join(' '));
                return val.apply(target, args);
              };
            }
            return typeof val === 'function' ? val.bind(target) : val;
          },
        });
        classListProxyCache.set(real, proxy);
        return proxy;
      },
    });
  }

  /* ---- query/response bridge: inspector.js marks elements with
   * data-ld-probe (in document order) and asks for their records in one
   * round trip; it marks the pinned element with data-ld-pinned so the
   * addEventListener wrapper above can push live fire confirmations. ------ */

  function summarize(rec) {
    if (!rec) return null;
    return {
      origin: rec.origin, via: rec.via, frames: rec.frames, createdAt: rec.createdAt,
      mutations: rec.mutations, listeners: rec.listeners,
    };
  }

  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.__ld !== true) return;
    if (e.data.kind === 'probe-query') {
      const nodes = Array.from(document.querySelectorAll('[data-ld-probe]'));
      const out = nodes.map((n) => summarize(records.get(n)));
      window.postMessage({ __ld: true, kind: 'probe-query-result', records: out, requestId: e.data.requestId }, '*');
    } else if (e.data.kind === 'get-fired-counts') {
      const arr = Array.from(firedCounts.entries()).map(([key, v]) => ({ key, count: v.count, last: v.last }));
      window.postMessage({ __ld: true, kind: 'fired-counts-result', counts: arr, requestId: e.data.requestId }, '*');
    } else if (e.data.kind === 'resolve-by-range') {
      // Answers "which live elements did the function at url:[startLine,endLine]
      // create or attach a listener to" — the reverse direction from
      // probe-query. Can't hand back Node references through postMessage
      // (structured clone doesn't carry DOM nodes), so it tags matches with
      // a marker attribute instead, same bridge as data-ld-probe: both
      // worlds see the same DOM even though they can't share object
      // references directly.
      const { url, startLine, endLine, wantKind } = e.data;
      let count = 0;
      // Linear scan over whatever's currently held (0..eventLogCount-1) is
      // correct regardless of where the circular write head is: once the
      // buffer is full every one of those slots holds SOME valid entry,
      // just not necessarily in recency order — irrelevant for an
      // existence check like this one.
      for (let i = 0; i < eventLogCount; i++) {
        const entry = eventLog[i];
        if (!entry) continue;
        if (wantKind && entry.kind !== wantKind) continue;
        if (!(entry.frames || []).some((f) => frameMatchesRange(f, url, startLine, endLine))) continue;
        const node = entry.node.deref();
        if (!node || !node.isConnected) continue;
        node.setAttribute('data-ld-resolved', '');
        count++;
      }
      window.postMessage({ __ld: true, kind: 'resolve-by-range-result', count, requestId: e.data.requestId }, '*');
    }
  });
})();
