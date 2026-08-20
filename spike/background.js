/* Service worker. This is the context the real design (§3.3) proposes to do
 * all source fetching from — no page-origin restrictions apply here, only
 * host_permissions. That's the theory; this is what confirms or kills it.
 */
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.__ldspike || msg.kind !== 'bg-fetch-request') return;

  (async () => {
    try {
      const base = msg.pageUrl || sender.url;
      const target = new URL('styles.css', base).href;
      const res = await fetch(target);
      const text = await res.text();
      sendResponse({ ok: true, bytes: text.length, status: res.status, url: target });
    } catch (e) {
      sendResponse({ ok: false, error: (e.name || 'Error') + ': ' + (e.message || String(e)) });
    }
  })();

  return true; // keep the message channel open for the async sendResponse
});
