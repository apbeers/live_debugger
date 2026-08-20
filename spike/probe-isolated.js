/* ISOLATED world, document_idle. Has chrome.* access, so it's the piece
 * that talks to the service worker and renders the on-page readout.
 * Waits for MAIN world's report over postMessage (they don't share a JS
 * realm, only the DOM, so postMessage/CustomEvent is the only bridge).
 */
(function () {
  let mainReport = null;

  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || !e.data.__ldspike) return;
    if (e.data.kind === 'main-report') mainReport = e.data;
  });

  function fmtErr(e) {
    return (e && e.name ? e.name + ': ' + e.message : String(e)) || 'unknown error';
  }

  async function testIsolatedFetch() {
    try {
      const res = await fetch('styles.css');
      const text = await res.text();
      return { ok: true, bytes: text.length, status: res.status };
    } catch (e) {
      return { ok: false, error: fmtErr(e) };
    }
  }

  function testIsolatedXHR() {
    return new Promise((resolve) => {
      try {
        const x = new XMLHttpRequest();
        x.open('GET', 'styles.css');
        x.onload = () => resolve({ ok: x.status >= 200 && x.status < 400, status: x.status, bytes: x.responseText.length });
        x.onerror = () => resolve({ ok: false, error: 'XHR error event' });
        x.send();
      } catch (e) {
        resolve({ ok: false, error: fmtErr(e) });
      }
    });
  }

  function testPageContextFetch() {
    return new Promise((resolve) => {
      const handler = (e) => {
        if (e.source !== window || !e.data || e.data.__ldspike !== true || e.data.kind !== 'main-fetch-result') return;
        window.removeEventListener('message', handler);
        resolve(e.data.result);
      };
      window.addEventListener('message', handler);
      window.postMessage({ __ldspike: true, kind: 'main-fetch-request' }, '*');
      setTimeout(() => resolve({ ok: false, error: 'timeout — no response from MAIN world probe' }), 1500);
    });
  }

  function renderBanner(results) {
    const old = document.getElementById('ldspike-banner');
    if (old) old.remove();

    const line = (label, r) => {
      const ok = r && r.ok;
      const detail = ok ? (r.bytes != null ? `${r.bytes}b read` : 'ok') : ((r && r.error) || 'fail');
      return `${ok ? '✅' : '❌'} ${label}: ${detail}`;
    };

    const wrap = document.createElement('div');
    wrap.id = 'ldspike-banner';
    wrap.style.cssText =
      'position:fixed;top:8px;right:8px;z-index:2147483647;background:#111;color:#eee;' +
      'font:12px/1.5 ui-monospace,Menlo,monospace;padding:12px 16px;border-radius:8px;' +
      'max-width:440px;box-shadow:0 4px 20px rgba(0,0,0,.4);white-space:pre-wrap';

    wrap.textContent =
      `Live Debugger — M0 spike   (${location.protocol})\n` +
      `----------------------------------------\n` +
      `MAIN world ran before app.js: ${results.orderProof ? '✅ YES' : '❌ NO / inconclusive'}\n` +
      `  (${results.listenerCount} document/window listeners captured` +
      (results.appJsHit ? ', incl. app.js click handler' : '') + `)\n` +
      `----------------------------------------\n` +
      line('page-context fetch (control)', results.pageFetch) + '\n' +
      line('content-script fetch', results.isoFetch) + '\n' +
      line('content-script XHR', results.isoXHR) + '\n' +
      line('service-worker fetch', results.bgFetch) + '\n' +
      `----------------------------------------\n` +
      `Full details logged to console — filter "LDSPIKE"`;

    const btn = document.createElement('button');
    btn.textContent = '×';
    btn.style.cssText = 'position:absolute;top:4px;right:8px;background:none;border:none;color:#999;cursor:pointer;font-size:14px;line-height:1';
    btn.onclick = () => wrap.remove();
    wrap.appendChild(btn);

    (document.body || document.documentElement).appendChild(wrap);
  }

  async function run() {
    // give MAIN world's postMessage report time to land
    await new Promise((r) => setTimeout(r, 900));

    const listenerCount = mainReport ? mainReport.log.length : 0;
    const appJsHit = mainReport ? mainReport.log.some((l) => l.type === 'click' && /app\.js/.test(l.stack)) : false;
    // Any document/window-level listener capture at all is proof MAIN ran
    // first: only page scripts (app.js) register those, and our patch was
    // already installed by the time they did.
    const orderProof = listenerCount > 0;

    const [pageFetch, isoFetch, isoXHR] = await Promise.all([
      testPageContextFetch(),
      testIsolatedFetch(),
      testIsolatedXHR(),
    ]);

    let bgFetch = { ok: false, error: 'no response from service worker' };
    try {
      bgFetch = await chrome.runtime.sendMessage({ __ldspike: true, kind: 'bg-fetch-request', pageUrl: location.href });
    } catch (e) {
      bgFetch = { ok: false, error: fmtErr(e) };
    }

    const results = { orderProof, listenerCount, appJsHit, pageFetch, isoFetch, isoXHR, bgFetch };
    console.log('[LDSPIKE] full results:', results);
    console.log('[LDSPIKE] MAIN world report:', mainReport);
    renderBanner(results);
  }

  run();
})();
