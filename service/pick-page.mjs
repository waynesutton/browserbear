// The picker that Add from page puts in a page while the user is choosing
// something for a Threadbear thread: an outline that follows the pointer, a
// small bar to switch between an element, a dragged region and selected
// text, and Cancel. The service (pick.mjs) runs it in an isolated world, so
// the page's own scripts can't reach it or swap the functions it uses, and
// asks it every 200 ms how the pick is going.
//
// It is one self-contained function: the service sends its source, so it
// can't use anything from outside itself.
//
// What it must never do: leave anything behind. Every way out goes through
// end(), which takes the listeners and the overlay away, and if the service
// stops asking (it restarted, Threadbear quit, the connection dropped) the
// picker ends itself a few seconds later.
export function pickerInPage(opts) {
  const KEY = '__bearPick';
  const ENDED = '__bearPickEnded';
  delete globalThis[ENDED];
  if (globalThis[KEY]) globalThis[KEY].end('replaced');
  const doc = document;
  if (!doc.documentElement || !doc.documentElement.attachShadow || !doc.elementFromPoint) {
    return { ok: false, why: 'unsupported' };
  }

  const ACCENT = '#2f9fd0';
  const QUIET_MS = opts.quietMs || 4000; // no poll for this long: the service has gone
  const MAX_QUOTE = opts.maxQuote || 4000;
  const S = { state: 'picking', mode: opts.mode || 'element', beat: Date.now(), pick: null, picked: null, hover: null, drag: null, pointer: null };

  // ---- the overlay: one host with a closed shadow root. Styles are set
  // through the CSSOM, which a page's content security policy doesn't block.
  const make = (tag, css, text) => {
    const e = doc.createElement(tag);
    if (css) e.style.cssText = css;
    if (text != null) e.textContent = text;
    return e;
  };
  const FONT = 'font: 500 12px/16px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; letter-spacing: 0;';
  const host = make('bear-pick', 'all: initial; position: fixed; inset: 0; z-index: 2147483647; pointer-events: none; display: block;');
  const root = host.attachShadow({ mode: 'closed' });
  const shields = make('div', 'position: fixed; inset: 0; pointer-events: none;');
  const region = make('div', 'position: fixed; inset: 0; pointer-events: auto; cursor: crosshair; background: rgba(10, 16, 22, 0.18); display: none;');
  const box = make('div', `position: fixed; left: 0; top: 0; width: 0; height: 0; display: none; box-sizing: border-box; border: 2px solid ${ACCENT}; background: rgba(47, 159, 208, 0.14); border-radius: 3px; pointer-events: none; transition: left 70ms ease-out, top 70ms ease-out, width 70ms ease-out, height 70ms ease-out; box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.55);`);
  const label = make('div', `position: fixed; left: 0; top: 0; display: none; max-width: 420px; padding: 3px 7px; border-radius: 5px; background: #10161c; color: #fff; ${FONT} white-space: nowrap; overflow: hidden; text-overflow: ellipsis; pointer-events: none; box-shadow: 0 2px 8px rgba(0, 0, 0, 0.3);`);
  const bar = make('div', `position: fixed; top: 12px; left: 50%; transform: translateX(-50%); display: flex; align-items: center; gap: 4px; padding: 5px; border-radius: 11px; background: rgba(16, 22, 28, 0.94); color: #fff; ${FONT} pointer-events: auto; cursor: default; user-select: none; box-shadow: 0 6px 24px rgba(0, 0, 0, 0.35), 0 0 0 1px rgba(255, 255, 255, 0.12);`);
  const title = make('div', 'padding: 0 8px 0 6px; opacity: 0.8; white-space: nowrap;', opts.title || 'Add to Threadbear');
  const hint = make('div', 'padding: 0 6px; opacity: 0.7; white-space: nowrap; max-width: 300px; overflow: hidden; text-overflow: ellipsis;');
  const button = (text, tip) => {
    const b = make('div', 'padding: 4px 9px; border-radius: 7px; white-space: nowrap; cursor: pointer;', text);
    b.title = tip;
    b.setAttribute('role', 'button');
    return b;
  };
  const modes = {
    element: button('Element', 'Click one thing on the page'),
    region: button('Region', 'Drag a box around part of the page'),
    text: button('Text', 'Highlight text, then press Add selected text'),
  };
  const addText = button('Add selected text', 'Add the highlighted text as a quote (Return)');
  const cancel = button('Cancel', 'Stop without adding anything (Esc)');
  bar.append(title, modes.element, modes.region, modes.text, hint, addText, cancel);
  root.append(shields, region, box, label, bar);

  const paintBar = () => {
    for (const [name, b] of Object.entries(modes)) {
      const on = S.mode === name;
      b.style.background = on ? ACCENT : 'transparent';
      b.style.color = on ? '#06131a' : '#fff';
    }
    const picked = selectedText();
    addText.style.display = S.mode === 'text' ? 'block' : 'none';
    addText.style.background = picked ? ACCENT : 'rgba(255, 255, 255, 0.1)';
    addText.style.color = picked ? '#06131a' : 'rgba(255, 255, 255, 0.5)';
    cancel.style.background = 'rgba(255, 255, 255, 0.1)';
    hint.textContent = S.note || (S.mode === 'element' ? (picked ? 'Your highlighted text goes along as a quote' : '') : S.mode === 'region' ? 'Drag a box' : picked ? '' : 'Highlight some text');
    hint.style.display = hint.textContent ? 'block' : 'none';
    region.style.display = S.mode === 'region' ? 'block' : 'none';
  };

  // ---- the page's documents: the top one and same-origin frames inside it.
  // A frame from another origin can't be read, so it gets a shield that
  // catches the pointer over it (see drawShields).
  const docs = new Map(); // document -> { chain: [iframe elements, outermost first], off: remove listeners }
  const frameDoc = (frame) => {
    try {
      const d = frame.contentDocument;
      return d && d.documentElement ? d : null;
    } catch {
      return null;
    }
  };
  // Where a frame's content starts in its parent's viewport.
  const frameOrigin = (frame) => {
    const r = frame.getBoundingClientRect();
    const cs = frame.ownerDocument.defaultView.getComputedStyle(frame);
    return { x: r.left + frame.clientLeft + (parseFloat(cs.paddingLeft) || 0), y: r.top + frame.clientTop + (parseFloat(cs.paddingTop) || 0) };
  };
  const chainOrigin = (chain) => chain.reduce((at, frame) => {
    const o = frameOrigin(frame);
    return { x: at.x + o.x, y: at.y + o.y };
  }, { x: 0, y: 0 });
  // An element's box in the top viewport, kept inside every frame it's in.
  const topRect = (el, chain) => {
    let r = el.getBoundingClientRect();
    let rect = { x: r.left, y: r.top, w: r.width, h: r.height };
    for (let i = chain.length - 1; i >= 0; i--) {
      const frame = chain[i];
      const o = frameOrigin(frame);
      rect = { x: rect.x + o.x, y: rect.y + o.y, w: rect.w, h: rect.h };
      const f = frame.getBoundingClientRect();
      rect = clipTo(rect, { x: f.left, y: f.top, w: f.width, h: f.height });
    }
    return rect;
  };
  const clipTo = (r, c) => {
    const x = Math.max(r.x, c.x);
    const y = Math.max(r.y, c.y);
    return { x, y, w: Math.max(0, Math.min(r.x + r.w, c.x + c.w) - x), h: Math.max(0, Math.min(r.y + r.h, c.y + c.h) - y) };
  };

  // The deepest thing under a point in the top viewport: through open shadow
  // roots and same-origin frames. { el, chain, frame: true } for a frame that
  // can't be read; null over the picker's own bar.
  const under = (x, y) => {
    let d = doc;
    const chain = [];
    let el = d.elementFromPoint(x, y);
    for (let depth = 0; el && depth < 20; depth++) {
      if (el === host) return null;
      if (el.shadowRoot && el.shadowRoot.elementFromPoint) {
        const inner = el.shadowRoot.elementFromPoint(x, y);
        if (inner && inner !== el) {
          el = inner;
          continue;
        }
      }
      if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
        const inner = frameDoc(el);
        if (!inner) return { el, chain: chain.slice(), frame: true };
        const o = frameOrigin(el);
        x -= o.x;
        y -= o.y;
        chain.push(el);
        d = inner;
        el = d.elementFromPoint(x, y) || d.documentElement;
        continue;
      }
      break;
    }
    return el ? { el, chain } : null;
  };

  // ---- what's said about a picked element: little, and nothing typed.
  const ROLES = { A: 'link', BUTTON: 'button', IMG: 'img', NAV: 'navigation', MAIN: 'main', HEADER: 'banner', FOOTER: 'contentinfo', ASIDE: 'complementary', FORM: 'form', TABLE: 'table', UL: 'list', OL: 'list', LI: 'listitem', TEXTAREA: 'textbox', SELECT: 'combobox', H1: 'heading', H2: 'heading', H3: 'heading', H4: 'heading', H5: 'heading', H6: 'heading', DIALOG: 'dialog', SUMMARY: 'button', VIDEO: 'video', SVG: 'img' };
  const INPUT_ROLES = { button: 'button', submit: 'button', reset: 'button', checkbox: 'checkbox', radio: 'radio', range: 'slider', search: 'searchbox', email: 'textbox', tel: 'textbox', text: 'textbox', url: 'textbox', number: 'spinbutton', password: 'textbox' };
  const short = (s, n) => {
    const t = String(s || '').replace(/\s+/g, ' ').trim();
    return t.length > n ? `${t.slice(0, n - 1)}…` : t;
  };
  const roleOf = (el) => {
    const given = el.getAttribute && el.getAttribute('role');
    if (given) return short(given, 40);
    const tag = String(el.tagName).toUpperCase();
    if (tag === 'INPUT') return INPUT_ROLES[(el.type || 'text').toLowerCase()] || 'textbox';
    if (tag === 'A') return el.hasAttribute('href') ? 'link' : null;
    return ROLES[tag] || null;
  };
  const isField = (el) => ['INPUT', 'TEXTAREA', 'SELECT'].includes(String(el.tagName).toUpperCase()) || el.isContentEditable;
  const hiddenNode = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (el.hidden || el.getAttribute('aria-hidden') === 'true') return true;
    const cs = el.ownerDocument?.defaultView?.getComputedStyle(el);
    return Boolean(cs && (cs.display === 'none' || cs.visibility === 'hidden'));
  };
  // Visible text of an element, leaving out hidden nodes and anything typed
  // into fields or editable areas.
  const safeText = (rootEl) => {
    if (!rootEl || hiddenNode(rootEl) || isField(rootEl)) return '';
    const parts = [];
    let len = 0;
    const walk = (node) => {
      if (len >= 120) return;
      if (node.nodeType === 3) {
        const t = node.nodeValue || '';
        if (t.trim()) {
          parts.push(t);
          len += t.length;
        }
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = String(node.tagName).toUpperCase();
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || isField(node) || hiddenNode(node)) return;
      for (let c = node.firstChild; c; c = c.nextSibling) walk(c);
    };
    walk(rootEl);
    return parts.join(' ');
  };
  // The name a screen reader would say, near enough. A field's own value is
  // never read: what's typed there may be private, a password above all.
  const nameOf = (el) => {
    if (hiddenNode(el)) return '';
    const attr = (n) => (el.getAttribute && el.getAttribute(n)) || '';
    let name = attr('aria-label');
    if (!name && attr('aria-labelledby')) {
      name = attr('aria-labelledby').split(/\s+/).map((id) => el.ownerDocument.getElementById(id)).filter((n) => n && !hiddenNode(n)).map((n) => safeText(n)).join(' ');
    }
    if (!name) name = attr('alt');
    if (!name && isField(el)) {
      const lab = el.labels && el.labels[0];
      name = (lab && !hiddenNode(lab) && safeText(lab)) || attr('placeholder') || attr('name');
    }
    if (!name && !isField(el)) name = safeText(el);
    if (!name) name = attr('title');
    return short(name, 80);
  };
  const esc = (s) => (globalThis.CSS && CSS.escape ? CSS.escape(s) : String(s).replace(/[^\w-]/g, '\\$&'));
  // Classes a build tool made up (hashes, long utility strings) say nothing.
  const plainClass = (c) => c.length <= 24 && /^[a-zA-Z][\w-]*$/.test(c) && !/\d{4,}|[a-f0-9]{6,}/i.test(c);
  // Best effort: enough for an agent to find the same thing again, not a promise.
  const selectorOf = (el) => {
    const parts = [];
    for (let at = el, depth = 0; at && at.nodeType === 1 && depth < 6; depth++) {
      const tag = String(at.tagName).toLowerCase();
      const test = at.getAttribute('data-testid') || at.getAttribute('data-test');
      if (test) {
        parts.unshift(`[data-testid="${short(test, 60).replace(/"/g, '\\"')}"]`);
        break;
      }
      const scope = at.getRootNode();
      if (at.id && at.id.length <= 60 && scope.querySelectorAll && scope.querySelectorAll(`#${esc(at.id)}`).length === 1) {
        parts.unshift(`#${esc(at.id)}`);
        break;
      }
      if (tag === 'html' || tag === 'body') {
        parts.unshift(tag);
        break;
      }
      let part = tag + [...at.classList].filter(plainClass).slice(0, 2).map((c) => `.${esc(c)}`).join('');
      const parent = at.parentElement;
      if (parent) {
        const same = [...parent.children].filter((c) => c.tagName === at.tagName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(at) + 1})`;
      }
      parts.unshift(part);
      at = parent;
    }
    return short(parts.join(' > '), 300);
  };
  const stylesOf = (el) => {
    const cs = el.ownerDocument.defaultView.getComputedStyle(el);
    const out = { font: short(`${cs.fontWeight} ${cs.fontSize}/${cs.lineHeight} ${cs.fontFamily.split(',')[0].replace(/["']/g, '')}`, 80), color: cs.color };
    if (cs.backgroundColor && !/rgba\(0, 0, 0, 0\)|transparent/.test(cs.backgroundColor)) out.background = cs.backgroundColor;
    if (cs.borderRadius && cs.borderRadius !== '0px') out.radius = short(cs.borderRadius, 40);
    if (cs.padding && cs.padding !== '0px') out.padding = short(cs.padding, 40);
    return out;
  };
  const describe = (el) => {
    const tag = String(el.tagName).toLowerCase();
    const out = { tag, selector: selectorOf(el) };
    const role = roleOf(el);
    if (role) out.role = role;
    const name = nameOf(el);
    if (name) out.name = name;
    try {
      out.styles = stylesOf(el);
    } catch {}
    return out;
  };
  const tagLine = (el, rect) => {
    const d = { role: roleOf(el), name: nameOf(el) };
    const what = d.role || String(el.tagName).toLowerCase();
    return `${what}${d.name ? ` "${short(d.name, 40)}"` : ''} · ${Math.round(rect.w)} × ${Math.round(rect.h)}`;
  };

  // ---- highlighted text, as a quote. Not what's selected inside a password box.
  const activeDeep = () => {
    let a = doc.activeElement;
    for (let i = 0; a && i < 10; i++) {
      const inner = (a.shadowRoot && a.shadowRoot.activeElement) || (frameDoc(a) && frameDoc(a).activeElement);
      if (!inner || inner === a) break;
      a = inner;
    }
    return a;
  };
  const selectionOf = () => {
    const a = activeDeep();
    if (a && String(a.tagName).toUpperCase() === 'INPUT' && String(a.type).toLowerCase() === 'password') return null;
    for (const d of [a && a.ownerDocument, doc, ...docs.keys()]) {
      const sel = d && d.getSelection && d.getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim()) return { sel, d };
    }
    return null;
  };
  const selectedText = () => {
    const s = selectionOf();
    return s ? s.sel.toString().trim() : '';
  };

  // ---- drawing
  const place = (rect) => {
    box.style.display = 'block';
    box.style.left = `${rect.x}px`;
    box.style.top = `${rect.y}px`;
    box.style.width = `${rect.w}px`;
    box.style.height = `${rect.h}px`;
  };
  const say = (text, rect) => {
    label.textContent = text;
    label.style.display = 'block';
    const below = rect.y + rect.h + 6;
    label.style.left = `${Math.max(4, Math.min(rect.x, innerWidth - 300))}px`;
    label.style.top = `${below + 24 < innerHeight ? below : Math.max(4, rect.y - 28)}px`;
  };
  const clear = () => {
    box.style.display = 'none';
    label.style.display = 'none';
  };
  const drawHover = () => {
    const h = S.hover;
    if (S.mode !== 'element' || !h || !h.el.isConnected) return clear();
    const rect = topRect(h.el, h.chain);
    if (rect.w < 1 || rect.h < 1) return clear();
    place(rect);
    say(h.frame ? "Can't select inside this embedded frame. Click to add what it shows, or use Region" : tagLine(h.el, rect), rect);
  };
  // A box over each frame from another origin, so a click there comes to the
  // picker rather than going into the frame.
  const drawShields = () => {
    const want = [];
    const walk = (d, chain) => {
      for (const frame of d.querySelectorAll('iframe, frame')) {
        if (want.length >= 40) return;
        const inner = frameDoc(frame);
        if (inner) walk(inner, [...chain, frame]);
        else {
          const rect = clipTo(topRect(frame, chain), { x: 0, y: 0, w: innerWidth, h: innerHeight });
          if (rect.w >= 2 && rect.h >= 2) want.push({ frame, chain, rect });
        }
      }
    };
    if (S.mode === 'element' || S.mode === 'text') walk(doc, []);
    while (shields.children.length > want.length) shields.lastChild.remove();
    want.forEach((w, i) => {
      let s = shields.children[i];
      if (!s) {
        s = make('div', 'position: fixed; pointer-events: auto; background: transparent;');
        s.addEventListener('mousemove', () => {
          S.hover = { el: s.bearFrame, chain: s.bearChain, frame: true };
        });
        s.addEventListener('click', (e) => {
          e.preventDefault();
          if (S.mode === 'element' && S.state === 'picking') chooseElement({ el: s.bearFrame, chain: s.bearChain, frame: true });
        });
        shields.append(s);
      }
      s.bearFrame = w.frame;
      s.bearChain = w.chain;
      s.style.left = `${w.rect.x}px`;
      s.style.top = `${w.rect.y}px`;
      s.style.width = `${w.rect.w}px`;
      s.style.height = `${w.rect.h}px`;
    });
  };

  // ---- choosing
  const chosen = (kind, rect, el, warnings = []) => {
    if (S.state !== 'picking') return;
    let quote = selectedText();
    if (quote.length > MAX_QUOTE) {
      quote = quote.slice(0, MAX_QUOTE);
      warnings.push('quote_truncated');
    }
    const vv = globalThis.visualViewport;
    S.pick = {
      kind,
      rect,
      scroll: { x: scrollX, y: scrollY },
      view: { w: doc.documentElement.clientWidth || innerWidth, h: doc.documentElement.clientHeight || innerHeight },
      visual: vv ? { x: vv.offsetLeft, y: vv.offsetTop, w: vv.width, h: vv.height, scale: vv.scale } : null,
      dpr: devicePixelRatio || 1,
      quote,
      target: el ? describe(el) : null,
      title: short(doc.title, 200),
      url: location.href,
      warnings,
    };
    S.picked = el || null;
    S.state = 'picked';
    // Out of the picture the service takes next; the listeners stay until
    // it's taken, so the page can't change under it.
    clear();
    bar.style.display = 'none';
    region.style.display = 'none';
  };
  const chooseElement = (h) => {
    const rect = topRect(h.el, h.chain);
    if (rect.w < 1 || rect.h < 1) return;
    chosen(h.frame ? 'frame' : 'element', rect, h.el, h.frame ? ['iframe_unreadable'] : []);
  };
  const chooseText = () => {
    const s = selectionOf();
    if (!s) {
      S.note = 'Highlight some text first';
      return paintBar();
    }
    let r = { left: 0, top: 0, width: 0, height: 0 };
    try {
      r = s.sel.getRangeAt(0).getBoundingClientRect();
    } catch {}
    const chain = [];
    for (let w = s.d.defaultView; w && w !== globalThis && w.frameElement && chain.length < 10; w = w.parent) chain.unshift(w.frameElement);
    const o = chainOrigin(chain);
    chosen('text', { x: r.left + o.x, y: r.top + o.y, w: r.width, h: r.height }, null);
  };
  const setMode = (mode) => {
    S.mode = mode;
    S.note = null;
    S.hover = null;
    S.drag = null;
    clear();
    paintBar();
  };

  // ---- events. Everything is caught at the top of each document, before
  // the page's own handlers on anything inside it.
  const ours = (e) => e.target === host;
  const stop = (e, prevent = true) => {
    if (prevent) e.preventDefault();
    e.stopImmediatePropagation();
  };
  const handler = (chain) => (e) => {
    if (S.state === 'ended') return;
    if (e.type === 'pagehide') return end('gone');
    if (e.type === 'keydown') {
      if (e.key === 'Escape') {
        stop(e);
        end('cancelled');
      } else if (e.key === 'Enter' && S.mode === 'text' && S.state === 'picking') {
        stop(e);
        chooseText();
      } else if (e.key === 'Enter' && S.state === 'picking') {
        // Keep Return on a focused link, button or form from navigating or submitting.
        stop(e);
      }
      return;
    }
    if (ours(e)) return; // the bar, the shields and the region layer answer for themselves
    if (e.type === 'scroll') {
      if (S.pointer && S.mode === 'element') S.hover = under(S.pointer.x, S.pointer.y);
      return;
    }
    if (S.state !== 'picking') return stop(e);
    if (e.type === 'mousemove') {
      const o = chainOrigin(chain);
      S.pointer = { x: e.clientX + o.x, y: e.clientY + o.y };
      if (S.mode === 'element') S.hover = under(S.pointer.x, S.pointer.y);
      return;
    }
    if (e.type === 'selectionchange') return paintBar();
    // Text: the mouse still highlights, but nothing on the page hears of it.
    if (S.mode === 'text' && ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'dblclick'].includes(e.type)) return stop(e, false);
    stop(e);
    // A click from the keyboard (Return on a focused link) picks nothing.
    if (e.type === 'click' && S.mode === 'element' && e.detail > 0 && e.button === 0) {
      const o = chainOrigin(chain);
      const h = under(e.clientX + o.x, e.clientY + o.y) || S.hover;
      if (h) chooseElement(h);
    }
  };
  const EVENTS = ['click', 'dblclick', 'auxclick', 'contextmenu', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'submit', 'dragstart', 'mousemove', 'keydown', 'scroll', 'selectionchange', 'pagehide'];
  const listen = (d, chain) => {
    if (docs.has(d)) return;
    const fn = handler(chain);
    const on = d === doc ? globalThis : d.defaultView || d;
    for (const type of EVENTS) (type === 'selectionchange' ? d : on).addEventListener(type, fn, true);
    docs.set(d, { chain, off: () => { for (const type of EVENTS) (type === 'selectionchange' ? d : on).removeEventListener(type, fn, true); } });
  };
  const findFrames = (d, chain) => {
    for (const frame of d.querySelectorAll('iframe, frame')) {
      const inner = frameDoc(frame);
      if (!inner) continue;
      listen(inner, [...chain, frame]);
      if (chain.length < 6) findFrames(inner, [...chain, frame]);
    }
  };

  // The bar's own buttons, and the region layer.
  const press = (el, fn) => el.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (S.state === 'picking') fn();
  });
  for (const name of Object.keys(modes)) press(modes[name], () => setMode(name));
  press(addText, chooseText);
  press(cancel, () => end('cancelled'));
  bar.addEventListener('mousedown', (e) => e.preventDefault()); // keeps the page's highlighted text
  region.addEventListener('mousedown', (e) => {
    e.preventDefault();
    if (e.button === 0) S.drag = { x: e.clientX, y: e.clientY, x2: e.clientX, y2: e.clientY };
  });
  const dragRect = (d) => ({ x: Math.min(d.x, d.x2), y: Math.min(d.y, d.y2), w: Math.abs(d.x2 - d.x), h: Math.abs(d.y2 - d.y) });
  region.addEventListener('mousemove', (e) => {
    if (!S.drag) return;
    S.drag.x2 = e.clientX;
    S.drag.y2 = e.clientY;
    const r = dragRect(S.drag);
    place(r);
    say(`${Math.round(r.w)} × ${Math.round(r.h)}`, r);
  });
  region.addEventListener('mouseup', (e) => {
    if (!S.drag) return;
    S.drag.x2 = e.clientX;
    S.drag.y2 = e.clientY;
    const r = dragRect(S.drag);
    S.drag = null;
    if (r.w < 8 || r.h < 8) return clear(); // a click, not a drag
    chosen('region', r, null);
  });
  region.addEventListener('click', (e) => e.preventDefault());

  // ---- the loop, and the ways out
  let frame = 0;
  let lastFrames = 0;
  const tick = () => {
    if (S.state === 'ended') return;
    if (S.state === 'picking') {
      const now = Date.now();
      if (now - lastFrames > 1000) {
        lastFrames = now;
        try {
          findFrames(doc, []);
        } catch {}
      }
      try {
        drawShields();
        if (S.mode === 'element') drawHover();
      } catch {}
      if (!host.isConnected) doc.documentElement.append(host); // a page that rewrote itself
    }
    frame = requestAnimationFrame(tick);
  };
  const watch = setInterval(() => {
    if (Date.now() - S.beat > QUIET_MS) end('abandoned');
  }, 1000);

  function end(why) {
    if (S.state === 'ended') return;
    S.outcome = S.state === 'picked' && why === 'done' ? 'picked' : why;
    S.state = 'ended';
    clearInterval(watch);
    cancelAnimationFrame(frame);
    for (const d of docs.values()) {
      try {
        d.off();
      } catch {}
    }
    docs.clear();
    host.remove();
    S.picked = null;
    if (globalThis[KEY] === api) delete globalThis[KEY];
    // How it ended, for the service's next ask, which takes it away; gone by
    // itself soon after if the service never asks.
    globalThis[ENDED] = S.outcome;
    setTimeout(() => delete globalThis[ENDED], 10_000);
  }

  // A word once it's in the thread's message box, then gone.
  const toast = (text) => {
    const t = make('bear-pick-note', `all: initial; position: fixed; top: 14px; left: 50%; transform: translateX(-50%); z-index: 2147483647; pointer-events: none; padding: 7px 12px; border-radius: 9px; background: rgba(16, 22, 28, 0.94); color: #fff; ${FONT} box-shadow: 0 6px 24px rgba(0, 0, 0, 0.35); transition: opacity 300ms ease; opacity: 1;`, text);
    doc.documentElement.append(t);
    setTimeout(() => (t.style.opacity = '0'), 1200);
    setTimeout(() => t.remove(), 1600);
  };

  const api = {
    poll() {
      S.beat = Date.now();
      return { state: S.state, outcome: S.outcome || null, mode: S.mode, pick: S.state === 'picked' ? S.pick : null };
    },
    // Two frames on, so the overlay is out of what's drawn.
    settled: () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))),
    get picked() {
      return S.picked;
    },
    finish(text) {
      end('done');
      if (text) toast(text);
      return true;
    },
    end(why) {
      end(why || 'cancelled');
      return true;
    },
    // What's still in the page, for the tests: nothing, after any way out.
    left: () => ({ host: host.isConnected, listeners: docs.size }),
  };
  globalThis[KEY] = api;
  listen(doc, []);
  try {
    findFrames(doc, []);
  } catch {}
  doc.documentElement.append(host);
  paintBar();
  frame = requestAnimationFrame(tick);
  return { ok: true, mode: S.mode };
}
