/* MAIN world, document_start. Runs in the page's own JS realm, before any
 * <script> tag the page itself loads — that's the entire thing under test.
 *
 * Proof of order: patch EventTarget.prototype.addEventListener right now.
 * app.js registers several document/window-level listeners as it boots
 * (a click delegator at app.js:364, another at app.js:1795, a resize
 * handler, etc.). If our patch is in place before app.js runs, we will see
 * those registrations. If app.js beat us to it, our log stays empty.
 */
(function () {
  const log = [];

  const origAdd = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function (type, listener, options) {
    try {
      if (this === document || this === window) {
        const stack = (new Error().stack || '').split('\n').slice(2, 6).join(' | ');
        log.push({ target: this === document ? 'document' : 'window', type, stack });
      }
    } catch (e) { /* never let instrumentation break the page */ }
    return origAdd.call(this, type, listener, options);
  };

  let createCount = 0;
  const origCreate = document.createElement.bind(document);
  document.createElement = function (...args) {
    createCount++;
    return origCreate(...args);
  };

  const startedAt = performance.now();

  function postReport() {
    window.postMessage({
      __ldspike: true,
      kind: 'main-report',
      log,
      createCountAtReport: createCount,
      startedAt,
    }, '*');
  }

  // Report once shortly after DOMContentLoaded (app.js has run by then —
  // it's a plain blocking <script src>, not defer/async) and again a bit
  // later in case the isolated-world listener attaches after our first shot.
  document.addEventListener('DOMContentLoaded', () => setTimeout(postReport, 50));
  setTimeout(postReport, 800);

  // On request from the isolated-world probe: try a page-context fetch of a
  // sibling source file. This is the control — the README for brian_demo
  // says this should fail on file:// (opaque origin), and it's expected to
  // succeed on http://. It tells us nothing new on its own; it just confirms
  // the baseline the extension is trying to beat.
  window.addEventListener('message', async (e) => {
    if (e.source !== window || !e.data || !e.data.__ldspike) return;
    if (e.data.kind !== 'main-fetch-request') return;
    let result;
    try {
      const res = await fetch('styles.css');
      const text = await res.text();
      result = { ok: true, bytes: text.length, status: res.status };
    } catch (err) {
      result = { ok: false, error: (err.name || 'Error') + ': ' + (err.message || String(err)) };
    }
    window.postMessage({ __ldspike: true, kind: 'main-fetch-result', result }, '*');
  });
})();
