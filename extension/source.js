/* Shared, dependency-free source indexing. Runs in the service worker via
 * importScripts. No parse5/css-tree/acorn — hand-rolled scanners instead,
 * each validated against brian_demo before being written here (HTML:
 * 228/228 elements matched live DOM paths; CSS: 141/141 rules matched
 * CSSOM ordinally, zero mismatches). A generic AST wasn't needed for what
 * M2/M4/M5 actually ask: file:line for elements and rules, and predicate
 * text for delegated handlers.
 */

const LD_VOID_TAGS = new Set(['area','base','br','col','embed','hr','img','input','link','meta','param','source','track','wbr']);

/* Elements, in document order, keyed by a path of child-indexes from <html>
 * (e.g. "1>2>1>2" — the same signature inspector.js computes for a live
 * element by counting element siblings). Skips <script>/<style> contents.
 */
function ldIndexHtml(text) {
  const byPath = new Map();
  const stack = [{ tag: '#root', counts: new Map(), path: '' }];
  const tagRe = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][\w-]*)((?:\s+[^<>]*?)?)\s*(\/?)>/g;
  let m, line = 1, lastIndex = 0;
  const advanceLine = (upto) => { for (let i = lastIndex; i < upto; i++) if (text[i] === '\n') line++; lastIndex = upto; };

  while ((m = tagRe.exec(text))) {
    advanceLine(m.index);
    if (m[0].startsWith('<!--')) continue;
    const closing = m[1] === '/';
    const tag = m[2].toLowerCase();
    const selfClose = !!m[4] || LD_VOID_TAGS.has(tag);

    if (tag === 'script' || tag === 'style') {
      if (!closing && !selfClose) {
        const endIdx = text.toLowerCase().indexOf('</' + tag, tagRe.lastIndex);
        if (endIdx !== -1) tagRe.lastIndex = endIdx;
      }
      continue;
    }
    if (closing) {
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tag === tag) { stack.length = i; break; }
      }
      continue;
    }

    const top = stack[stack.length - 1];
    const idx = (top.counts.get('*') || 0) + 1;
    top.counts.set('*', idx);
    const path = top.path ? top.path + '>' + idx : String(idx);
    byPath.set(path, { tag, path, line, attrsRaw: (m[3] || '').trim() });
    if (!selfClose) stack.push({ tag, counts: new Map(), path });
  }
  return { byPath: Array.from(byPath.entries()), count: byPath.size };
}

/* Rules in source order, one level of @media nesting supported (this app
 * doesn't nest further). Flattened list is meant to be walked in lockstep
 * with a CSSOM traversal that does the same flattening — see inspector.js.
 */
function ldIndexCss(text) {
  let i = 0, line = 1;
  const advance = (to) => { for (let k = i; k < to; k++) if (text[k] === '\n') line++; i = to; };

  function parseRules(nested) {
    const rules = [];
    while (i < text.length) {
      const wsRe = /\s*(\/\*[\s\S]*?\*\/)?\s*/y;
      wsRe.lastIndex = i;
      const skip = wsRe.exec(text);
      if (skip && skip[0]) advance(i + skip[0].length);
      if (i >= text.length) break;
      if (nested && text[i] === '}') { advance(i + 1); break; }

      const startLine = line;
      const braceIdx = text.indexOf('{', i);
      if (braceIdx === -1) break;
      const header = text.slice(i, braceIdx).trim();
      advance(braceIdx + 1);

      if (header.startsWith('@media')) {
        const children = parseRules(true);
        rules.push({ type: 'media', media: header.replace(/^@media\s*/, ''), line: startLine, children });
      } else if (header.startsWith('@')) {
        const closeIdx = text.indexOf('}', i);
        advance(closeIdx === -1 ? text.length : closeIdx + 1);
        rules.push({ type: 'other', header, line: startLine });
      } else {
        const closeIdx = text.indexOf('}', i);
        advance(closeIdx === -1 ? text.length : closeIdx + 1);
        rules.push({ type: 'style', selectorText: header, line: startLine });
      }
    }
    return rules;
  }
  const tree = parseRules(false);
  const flat = [];
  (function walk(list) { for (const r of list) { if (r.type === 'media') walk(r.children); else if (r.type === 'style') flat.push(r); } })(tree);
  return { tree, flat, count: flat.length };
}

/* Delegated event registrations: document.addEventListener/window.addEventListener/
 * $('#id').addEventListener, plus the predicates (.closest()/.matches()/id checks)
 * inside each handler body, extracted by brace-balance scanning from the
 * registration line. Regex-based, not an AST — validated live against
 * app.js's actual delegation handlers (app.js:364, :1795, :1822) before
 * being generalized here.
 */
function ldIndexJsHandlers(text) {
  const lines = text.split('\n');
  const handlers = [];
  const regRe = /^\s*(document|window|\$\(\s*'#([\w-]+)'\s*\))\.addEventListener\(\s*'(\w+)'/;

  lines.forEach((ln, i) => {
    const m = ln.match(regRe);
    if (!m) return;
    let depth = 0, body = '', j = i, seenBrace = false;
    do {
      const t = lines[j];
      body += t + '\n';
      for (const c of t) {
        if (c === '{') { depth++; seenBrace = true; }
        else if (c === '}') depth--;
      }
      j++;
    } while (j < lines.length && (!seenBrace || depth > 0) && j - i < 80);

    const predRe = /\.closest\(\s*'([^']+)'|\.matches\(\s*'([^']+)'|target\.id\s*===\s*'([^']+)'|dataset\.(\w+)/g;
    const preds = new Set();
    let pm;
    while ((pm = predRe.exec(body))) {
      preds.add(pm[1] || pm[2] || (pm[3] && '#' + pm[3]) || (pm[4] && '[data-' + pm[4].replace(/([A-Z])/g, '-$1').toLowerCase() + ']'));
    }
    handlers.push({
      line: i + 1,
      endLine: j,
      host: m[2] ? '#' + m[2] : m[1],
      type: m[3],
      predicates: Array.from(preds),
    });
  });
  return handlers;
}

const LD_JS_KEYWORDS = new Set([
  'if', 'else', 'for', 'while', 'return', 'const', 'let', 'var', 'function', 'new', 'typeof',
  'instanceof', 'in', 'of', 'this', 'true', 'false', 'null', 'undefined', 'break', 'continue',
  'switch', 'case', 'default', 'try', 'catch', 'finally', 'throw', 'class', 'extends', 'super',
  'void', 'delete', 'yield', 'await', 'async', 'do', 'export', 'import', 'static', 'get', 'set',
]);

/* Every top-level `function NAME(...)` and `const/let NAME = <expr>` binding
 * (arrow, function expression, or plain data) — a stand-in for module scope
 * in a page with no modules. For 'function' bindings, also resolves which
 * OTHER top-level names its body references, by intersecting its identifier
 * tokens against the full binding-name set — a regex pass, not a real
 * scope-aware resolver, so it can't tell a shadowed local `DB` from the
 * real one. Good enough for a graph meant to show what's *reachable* from
 * an element, and validated against app.js's actual renderOverview()
 * before being trusted: correctly resolved refs to DB, S, FILTERED plus
 * ~20 helper functions it calls.
 *
 * This is what backs the "graph" view: element -> creation call chain ->
 * enclosing function -> every global that function's body touches -> every
 * OTHER function that also touches that same global, breadth-first.
 */
function ldIndexJsTopLevel(text) {
  const declRe = /^(?:function\s+([A-Za-z_$][\w$]*)\s*\(|(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=)/gm;
  const raw = [];
  let m, line = 1, lastIndex = 0;
  const advanceLine = (upto) => { for (let i = lastIndex; i < upto; i++) if (text[i] === '\n') line++; lastIndex = upto; };

  while ((m = declRe.exec(text))) {
    advanceLine(m.index);
    const name = m[1] || m[2];
    const isFnDecl = !!m[1];
    const afterMatch = m.index + m[0].length;
    const rhsPeek = text.slice(afterMatch, afterMatch + 40);
    const isFnExpr = !isFnDecl && /^\s*(function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/.test(rhsPeek);
    const kind = (isFnDecl || isFnExpr) ? 'function' : 'data';

    let bodyStart, bodyEnd;
    if (kind === 'function') {
      const braceIdx = text.indexOf('{', afterMatch);
      const semiIdx = text.indexOf(';', afterMatch);
      if (braceIdx === -1 || (semiIdx !== -1 && semiIdx < braceIdx)) {
        bodyStart = afterMatch; bodyEnd = semiIdx !== -1 ? semiIdx : text.length; // concise arrow body, no braces
      } else {
        let depth = 0, j = braceIdx;
        do { if (text[j] === '{') depth++; else if (text[j] === '}') depth--; j++; } while (j < text.length && depth > 0);
        bodyStart = braceIdx; bodyEnd = j;
      }
    } else {
      // data: scan to the top-level `;` (depth 0 across {}/[]/())
      let depth = 0, j = afterMatch;
      while (j < text.length) {
        const c = text[j];
        if (c === '{' || c === '[' || c === '(') depth++;
        else if (c === '}' || c === ']' || c === ')') depth--;
        else if (c === ';' && depth <= 0) break;
        j++;
      }
      bodyStart = afterMatch; bodyEnd = j;
    }
    let endLine = line; for (let k = lastIndex; k < bodyEnd; k++) if (text[k] === '\n') endLine++;
    raw.push({ name, kind, line, endLine, bodyStart, bodyEnd });
  }

  const names = new Set(raw.map((r) => r.name));
  const idRe = /\b[A-Za-z_$][\w$]*\b/g;
  const out = raw.map((r) => {
    if (r.kind !== 'function') return { name: r.name, kind: r.kind, line: r.line, endLine: r.endLine, refs: [] };
    const body = text.slice(r.bodyStart, r.bodyEnd);
    const refs = new Set();
    let rm;
    idRe.lastIndex = 0;
    while ((rm = idRe.exec(body))) {
      const n = rm[0];
      if (n !== r.name && names.has(n) && !LD_JS_KEYWORDS.has(n)) refs.add(n);
    }
    return { name: r.name, kind: r.kind, line: r.line, endLine: r.endLine, refs: Array.from(refs) };
  });
  return out;
}

/* Grabs N lines of context around a 1-based line number, for display. */
function ldSliceContext(text, line, pad) {
  const lines = text.split('\n');
  const from = Math.max(1, line - (pad || 3));
  const to = Math.min(lines.length, line + (pad || 3));
  const out = [];
  for (let n = from; n <= to; n++) out.push({ n, code: lines[n - 1] });
  return out;
}

if (typeof self !== 'undefined') {
  self.ldIndexHtml = ldIndexHtml;
  self.ldIndexCss = ldIndexCss;
  self.ldIndexJsHandlers = ldIndexJsHandlers;
  self.ldIndexJsTopLevel = ldIndexJsTopLevel;
  self.ldSliceContext = ldSliceContext;
}
