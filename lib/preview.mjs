const offlinePolicy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
export const PREVIEW_POLICY = `sandbox allow-scripts; ${offlinePolicy}`;

export function* htmlTags(html) {
  let cursor = 0;
  while (cursor < html.length) {
    const start = html.indexOf("<", cursor); if (start < 0) break;
    if (html.startsWith("<!--", start)) { const end = html.indexOf("-->", start + 4); cursor = end < 0 ? html.length : end + 3; continue; }
    const tag = /^<(\/?)(!doctype|[a-z][\w:-]*)\b/i.exec(html.slice(start));
    if (!tag) { cursor = start + 1; continue; }
    let end = start + tag[0].length, quote = "";
    for (; end < html.length; end++) {
      const ch = html[end];
      if (quote) { if (ch === quote) quote = ""; }
      else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === ">") break;
    }
    if (end >= html.length) break;
    cursor = end + 1;
    const name = tag[2].toLowerCase(), closing = Boolean(tag[1]);
    yield { start, end: cursor, name, closing };
    if (!closing && ["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes", "noscript"].includes(name)) {
      const ending = new RegExp(`</${name}\\s*>`, "gi"); ending.lastIndex = cursor;
      const match = ending.exec(html); cursor = match ? match.index + match[0].length : html.length;
    } else if (!closing && name === "plaintext") cursor = html.length;
  }
}

function previewInsertion(html) {
  let root = -1, templates = 0;
  for (const { name, closing, end } of htmlTags(html)) {
    if (name === "template") { templates = Math.max(0, templates + (closing ? -1 : 1)); continue; }
    if (!closing && !templates) {
      if (name === "head") return { at: end, hasHead: true };
      if (name === "html" && root < 0) root = end;
      if (name === "body") break;
    }
  }
  return { at: root, hasHead: false };
}

function previewStorage() {
  for (const name of ['sessionStorage', 'localStorage']) {
    try { void globalThis[name]; continue; }
    catch (error) { if (error.name !== 'SecurityError') continue; }
    const entries = new Map();
    let size = 0;
    const storage = {
      get length() { return entries.size; },
      key(index) { return [...entries.keys()][index >>> 0] ?? null; },
      getItem(key) { return entries.get(String(key)) ?? null; },
      setItem(key, value) {
        key = String(key); value = String(value);
        const next = size + value.length + (entries.has(key) ? -entries.get(key).length : key.length);
        if (next > 1024 * 1024) throw new DOMException('Preview storage quota exceeded', 'QuotaExceededError');
        entries.set(key, value); size = next;
      },
      removeItem(key) {
        key = String(key);
        if (entries.has(key)) { size -= key.length + entries.get(key).length; entries.delete(key); }
      },
      clear() { entries.clear(); size = 0; }
    };
    Reflect.defineProperty(globalThis, name, { configurable: true, value: storage });
  }
}

function injectPreview(run, events) {
  const { at, hasHead } = previewInsertion(run.html);
  if (at < 0) return run.html;
  const diagnostic = `<script>(()=>{const id=${JSON.stringify(run.id)};const report=(kind,message)=>parent.postMessage({type:'pelican-preview',id,kind,message:String(message||'').slice(0,400)},'*');addEventListener('error',event=>report('error',event.message));addEventListener('unhandledrejection',event=>report('error',event.reason&&event.reason.message||event.reason));addEventListener('load',()=>{report('ready','');requestAnimationFrame(()=>{const root=document.documentElement,body=document.body;parent.postMessage({type:'pelican-preview',id,kind:'size',width:Math.max(innerWidth,root.scrollWidth,body?.scrollWidth||0),height:Math.max(innerHeight,root.scrollHeight,body?.scrollHeight||0)},'*');});});(${previewStorage.toString()})();})();</script>`;
  const scripts = events + diagnostic;
  return run.html.slice(0, at) + (hasHead ? scripts : `<head>${scripts}</head>`) + run.html.slice(at);
}

export function previewDocument(run) {
  return injectPreview(run, '');
}

function hostedEvents() {
  const nonce = document.currentScript.nonce;
  const marker = 'data-model-lab-event-' + nonce;
  const assigned = new WeakMap();
  let sequence = 0;
  const bind = element => {
    if (!element.attributes) return;
    let previous = assigned.get(element);
    if (!previous) assigned.set(element, previous = new Map());
    for (const attribute of [...element.attributes]) {
      const name = attribute.name.toLowerCase();
      if (!/^on[a-z]+$/.test(name) || previous.get(name) === attribute.value) continue;
      previous.set(name, attribute.value);
      const identity = String(++sequence);
      const script = document.createElement('script');
      const original = element.getAttribute(marker);
      element.setAttribute(marker, identity);
      script.nonce = nonce;
      script.textContent = 'document.querySelector(' + JSON.stringify('[' + marker + '="' + identity + '"]') + ')[' + JSON.stringify(name) +
        '] = function(event, source, lineno, colno, error) { with(document) { with(this.form || {}) { with(this) {\n' + attribute.value + '\n} } } };';
      try { (document.head || document.documentElement).append(script); }
      finally {
        script.remove();
        if (original === null) element.removeAttribute(marker);
        else element.setAttribute(marker, original);
      }
    }
  };
  const scan = root => {
    bind(root);
    for (const element of root.querySelectorAll?.('*') || []) bind(element);
  };
  new MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'attributes') {
        if (/^on[a-z]+$/i.test(record.attributeName)) {
          assigned.get(record.target)?.delete(record.attributeName.toLowerCase());
          bind(record.target);
        }
      } else for (const node of record.addedNodes) scan(node);
    }
  }).observe(document, { childList: true, subtree: true, attributes: true });
  scan(document);
}

export function hostedPreview(run, nonce) {
  if (!/^[a-f0-9]{32}$/.test(nonce)) throw new Error('页面预览配置无效，请重新加载');
  const events = `<script>(${hostedEvents.toString()})();</script>`;
  const html = injectPreview(run, events).replace(/^\s*<!doctype\s+html\s*>/i, '');
  const parts = [`<!doctype html><meta http-equiv="Content-Security-Policy" content="${offlinePolicy}">`];
  let offset = 0;
  for (const tag of htmlTags(html)) {
    if (tag.closing || tag.name !== 'script') continue;
    const insertion = tag.start + '<script'.length;
    parts.push(html.slice(offset, insertion), ` nonce="${nonce}"`);
    offset = insertion;
  }
  parts.push(html.slice(offset));
  return parts.join('');
}
