/* Service worker. Two jobs:
 *   1. Message bus between the toolbar/keyboard shortcut and the content
 *      script, plus the per-tab armed-state badge (M1).
 *   2. Source fetching + indexing (M2) — the one context with no page-origin
 *      restrictions, only host_permissions. Confirmed working against
 *      brian_demo over file:// in the M0 spike.
 *
 * MV3 kills idle service workers, so the index cache below is a nicety, not
 * a guarantee — a cold worker just re-fetches and re-indexes, which is
 * <100ms for this app's source files.
 */
importScripts('source.js');

function toggle(tabId) {
  chrome.tabs.sendMessage(tabId, { __ld: true, kind: 'toggle-inspect' }).catch(() => {});
}

chrome.action.onClicked.addListener((tab) => {
  if (tab.id != null) toggle(tab.id);
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (command === 'toggle-inspect' && tab && tab.id != null) toggle(tab.id);
});

/* ---------------------------------------------------------- source index */

const MAX_INDEXABLE_CHARS = 2_000_000;   // data.js is 5.4MB — must not hang the parser
const MAX_LINE_CHARS = 200_000;          // data.js is also one giant line

const indexCache = new Map(); // `${as}:${url}` -> result

async function fetchAndIndex(url, as) {
  const cacheKey = as + ':' + url;
  if (indexCache.has(cacheKey)) return indexCache.get(cacheKey);

  let text;
  try {
    const res = await fetch(url);
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}`, url };
    text = await res.text();
  } catch (e) {
    return { ok: false, error: (e.name || 'Error') + ': ' + (e.message || String(e)), url };
  }

  if (text.length > MAX_INDEXABLE_CHARS) {
    const result = { ok: true, skipped: true, reason: 'file too large to index (' + text.length + ' chars)', url, textLength: text.length };
    indexCache.set(cacheKey, result);
    return result;
  }
  const firstLineLen = text.indexOf('\n') === -1 ? text.length : text.indexOf('\n');
  if (firstLineLen > MAX_LINE_CHARS) {
    const result = { ok: true, skipped: true, reason: 'longest line too large to index (minified/data file)', url, textLength: text.length };
    indexCache.set(cacheKey, result);
    return result;
  }

  let data;
  try {
    if (as === 'html') data = self.ldIndexHtml(text);
    else if (as === 'css') data = self.ldIndexCss(text);
    else if (as === 'js') data = { handlers: self.ldIndexJsHandlers(text), topLevel: self.ldIndexJsTopLevel(text) };
    else return { ok: false, error: 'unknown "as": ' + as, url };
  } catch (e) {
    return { ok: false, error: 'index failed: ' + (e.message || String(e)), url };
  }

  const result = { ok: true, skipped: false, url, textLength: text.length, ...data };
  indexCache.set(cacheKey, result);
  return result;
}

async function getContext(url, line, pad) {
  try {
    const res = await fetch(url);
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const text = await res.text();
    return { ok: true, lines: self.ldSliceContext(text, line, pad) };
  } catch (e) {
    return { ok: false, error: (e.name || 'Error') + ': ' + (e.message || String(e)) };
  }
}

/* --------------------------------------------------------- live globals
 * Top-level `let`/`const`/`class` bindings in a classic <script> are NOT
 * window properties — there is no plain-JS reflection API that can even
 * enumerate their names, let alone read them, once the script that
 * declared them has returned. That's a real language limitation, not
 * something our content-script instrumentation can route around. The one
 * API built for exactly this is the Debugger Protocol's
 * Runtime.globalLexicalScopeNames, which is why this needs chrome.debugger
 * (and shows Chrome's "this extension is debugging this browser" banner)
 * rather than being folded into probe.js like everything else. ---------- */

const attachedTabs = new Set();
const defaultContextByTab = new Map();

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (method === 'Runtime.executionContextCreated' && params.context && params.context.auxData && params.context.auxData.isDefault) {
    defaultContextByTab.set(source.tabId, params.context.id);
  }
});
chrome.debugger.onDetach.addListener((source) => {
  attachedTabs.delete(source.tabId);
  defaultContextByTab.delete(source.tabId);
});

async function attachDebugger(tabId) {
  if (attachedTabs.has(tabId)) return { ok: true, alreadyAttached: true };
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
    attachedTabs.add(tabId);
    await chrome.debugger.sendCommand({ tabId }, 'Runtime.enable');
    await new Promise((r) => setTimeout(r, 150)); // let executionContextCreated land
    return { ok: true };
  } catch (e) {
    attachedTabs.delete(tabId);
    return { ok: false, error: (e.message || String(e)) };
  }
}

async function detachDebugger(tabId) {
  try { await chrome.debugger.detach({ tabId }); } catch (e) { /* already gone */ }
  attachedTabs.delete(tabId);
  defaultContextByTab.delete(tabId);
  return { ok: true };
}

function summarizeRemote(r) {
  if (!r) return { type: 'undefined' };
  return {
    type: r.type,
    subtype: r.subtype || null,
    value: r.type === 'string' || r.type === 'number' || r.type === 'boolean' ? r.value : undefined,
    description: r.description || null,
    objectId: r.objectId || null,
    preview: r.preview ? {
      overflow: !!r.preview.overflow,
      props: (r.preview.properties || []).map((p) => ({ name: p.name, value: p.value, type: p.type })),
    } : null,
  };
}

async function listGlobals(tabId) {
  const ctx = defaultContextByTab.get(tabId);
  try {
    const namesRes = await chrome.debugger.sendCommand({ tabId }, 'Runtime.globalLexicalScopeNames', ctx ? { executionContextId: ctx } : {});
    const names = (namesRes && namesRes.names) || [];
    const out = [];
    for (const name of names) {
      try {
        const evalArgs = { expression: name, generatePreview: true, ...(ctx ? { contextId: ctx } : {}) };
        const res = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', evalArgs);
        out.push({ name, ...summarizeRemote(res.result) });
      } catch (e) {
        out.push({ name, type: 'error', description: String(e) });
      }
    }
    return { ok: true, globals: out };
  } catch (e) {
    return { ok: false, error: (e.message || String(e)) };
  }
}

/* "Peek" rather than a full getProperties tree: DB.sales in brian_demo has
 * 10,496 rows, and getProperties has no pagination — asking for every
 * property of a 10k-element array is the wrong default. callFunctionOn lets
 * us run a small summarizer *in the page* and bring back only a bounded
 * sample via returnByValue, which also sidesteps a second round trip per
 * nested value for typically-flat row data like this app's. */
async function peek(tabId, objectId) {
  const summarizer = `function () {
    try {
      if (Array.isArray(this)) return { kind: 'array', length: this.length, sample: this.slice(0, 20) };
      if (this && typeof this === 'object') {
        const keys = Object.keys(this);
        const sample = {};
        keys.slice(0, 50).forEach((k) => { try { sample[k] = this[k]; } catch (e) { sample[k] = '(unreadable)'; } });
        return { kind: 'object', keyCount: keys.length, sample };
      }
      return { kind: 'primitive', value: this };
    } catch (e) { return { kind: 'error', message: String(e) }; }
  }`;
  try {
    const res = await chrome.debugger.sendCommand({ tabId }, 'Runtime.callFunctionOn', { objectId, functionDeclaration: summarizer, returnByValue: true });
    if (res.exceptionDetails) return { ok: false, error: res.exceptionDetails.text || 'evaluation error' };
    return { ok: true, data: res.result.value };
  } catch (e) {
    return { ok: false, error: (e.message || String(e)) };
  }
}

async function evalName(tabId, name) {
  const ctx = defaultContextByTab.get(tabId);
  try {
    const res = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', { expression: name, generatePreview: true, ...(ctx ? { contextId: ctx } : {}) });
    if (res.exceptionDetails) return { ok: false, error: res.exceptionDetails.text || 'evaluation error' };
    return { ok: true, ...summarizeRemote(res.result) };
  } catch (e) {
    return { ok: false, error: (e.message || String(e)) };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.__ld) return;

  if (msg.kind === 'debugger-eval-name') {
    if (sender.tab && sender.tab.id != null) evalName(sender.tab.id, msg.name).then(sendResponse);
    else sendResponse({ ok: false, error: 'no tab' });
    return true;
  }

  if (msg.kind === 'debugger-attach') {
    if (sender.tab && sender.tab.id != null) attachDebugger(sender.tab.id).then(sendResponse);
    else sendResponse({ ok: false, error: 'no tab' });
    return true;
  }
  if (msg.kind === 'debugger-detach') {
    if (sender.tab && sender.tab.id != null) detachDebugger(sender.tab.id).then(sendResponse);
    else sendResponse({ ok: false, error: 'no tab' });
    return true;
  }
  if (msg.kind === 'debugger-list-globals') {
    if (sender.tab && sender.tab.id != null) listGlobals(sender.tab.id).then(sendResponse);
    else sendResponse({ ok: false, error: 'no tab' });
    return true;
  }
  if (msg.kind === 'debugger-peek') {
    if (sender.tab && sender.tab.id != null) peek(sender.tab.id, msg.objectId).then(sendResponse);
    else sendResponse({ ok: false, error: 'no tab' });
    return true;
  }

  if (msg.kind === 'set-badge') {
    if (sender.tab && sender.tab.id != null) {
      chrome.action.setBadgeText({ tabId: sender.tab.id, text: msg.on ? 'ON' : '' });
      chrome.action.setBadgeBackgroundColor({ tabId: sender.tab.id, color: '#2a78d6' });
    }
    return;
  }

  if (msg.kind === 'fetch-index') {
    fetchAndIndex(msg.url, msg.as).then(sendResponse);
    return true; // async
  }

  if (msg.kind === 'get-context') {
    getContext(msg.url, msg.line, msg.pad).then(sendResponse);
    return true; // async
  }
});
