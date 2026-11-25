// Add from page: the user picks something in a page's real window (an
// element, a dragged region, or highlighted text) and Threadbear puts a
// preview of it in the message box of the thread they started from. Nothing
// is sent: they review it there and press Send, or throw it away.
//
// Threadbear's Browser panel starts a pick (panelPick), asks how it's going
// a few times a second (panelPickLook) and can call it off (panelPickCancel).
// The service draws the picker in the page (pick-page.mjs), takes the
// picture once something is chosen, and hands back one capture, by its
// captureId. Asking again for the same id gives the same capture, so a
// repeated message never makes a second one.
//
// Only one pick runs at a time. While it does, agents are kept out of that
// tab (the service asks `blocks`), and whatever way it ends (chosen,
// Escape, the tab closing or going to another page, Threadbear going away,
// an error) goes through `finish`, which takes the picker out of the page.
import { pickerInPage } from './pick-page.mjs';

// Query keys that carry sign-ins, matched whole, in lower case with camelCase,
// - and . read as _.
const SECRET_KEYS = new Set([
  'token', 'auth', 'authorization', 'code', 'session', 'sid', 'key', 'apikey', 'password', 'pwd', 'pass', 'passwd',
  'secret', 'signature', 'sig', 'jwt', 'otp', 'state', 'nonce', 'sessionid', 'authtoken', 'bearer', 'credential', 'credentials',
  'api_key', 'access_key', 'private_key', 'secret_key', 'auth_key',
]);
// And any key with one of these words in it: reset_token, sessionKey,
// X-Amz-Signature. Whole words, so `author` and `keyword` stay.
const SECRET_WORDS = new Set([
  'token', 'secret', 'password', 'passwd', 'pwd', 'signature', 'credential', 'credentials',
  'session', 'sessionid', 'phpsessid', 'jsessionid', 'apikey', 'auth', 'authorization',
  'jwt', 'otp', 'bearer', 'csrf', 'xsrf',
]);
const SECRET_KEY_RE = /(^|_)(api|access|secret|private|auth|session|client|signing)_?key($|_)/;
const secretKey = (name) => {
  const key = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().replace(/[^a-z0-9]+/g, '_');
  return SECRET_KEYS.has(key) || SECRET_KEY_RE.test(key) || key.split('_').some((word) => SECRET_WORDS.has(word));
};

// A page's address as it's safe to keep and show: no user:password, no query
// keys that carry sign-ins, and no fragment that's really a query
// (#access_token=...). `removed` says something was taken out. Anything that
// isn't a web address comes back empty: file paths and data: URLs can hold
// more than the page's name.
export function sanitizeUrl(raw) {
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    return { url: '', removed: Boolean(raw) };
  }
  if (!['http:', 'https:'].includes(url.protocol)) return { url: '', removed: true };
  let removed = Boolean(url.username || url.password);
  url.username = '';
  url.password = '';
  for (const name of [...new Set(url.searchParams.keys())]) {
    if (secretKey(name)) {
      url.searchParams.delete(name);
      removed = true;
    }
  }
  if (/[=&]/.test(url.hash)) {
    url.hash = '';
    removed = true;
  }
  let out = url.toString();
  // Too long to be a page's name: the origin and path, which is enough to
  // say where it was.
  if (out.length > 2000) {
    out = `${url.origin}${url.pathname}`.slice(0, 2000);
    removed = true;
  }
  return { url: out, removed };
}

// The longest side of a capture, in real pixels, and the most it may weigh.
// Threadbear's own limit for a picture is far higher (100 MB); this keeps a
// capture quick to send over the socket and to look at in the message box.
export const MAX_SIDE = 2400;
export const MAX_BYTES = 8 * 1024 * 1024;

// Where to cut the picture: a box in the page's own coordinates (CSS pixels
// from the top left of the document), for Page.captureScreenshot's clip.
//   rect    the chosen box in the layout viewport, as getBoundingClientRect gives it
//   scroll  how far the page is scrolled (the layout viewport's place in the page)
//   view    the layout viewport's size
//   visual  the visual viewport inside it (pinch zoom), or null
//   dpr     device pixels per CSS pixel: 2 on a Retina screen, and it goes up
//           with the browser's zoom (200% on Retina is 4)
// Only what's on screen is taken, so a box bigger than the window is cut to
// it (`cut`). `scale` shrinks the picture when it would be longer than
// maxSide real pixels. Null when nothing of the box is on screen.
export function cropFor({ rect, scroll, view, visual, dpr = 1, maxSide = MAX_SIDE }) {
  const seen = visual ? { x: visual.x, y: visual.y, w: visual.w, h: visual.h } : { x: 0, y: 0, w: view.w, h: view.h };
  const x = Math.max(rect.x, seen.x);
  const y = Math.max(rect.y, seen.y);
  const w = Math.min(rect.x + rect.w, seen.x + seen.w) - x;
  const h = Math.min(rect.y + rect.h, seen.y + seen.h) - y;
  if (!(w >= 1 && h >= 1)) return null;
  const zoom = (visual?.scale || 1) * (dpr || 1);
  const scale = Math.min(1, maxSide / (Math.max(w, h) * zoom));
  return {
    clip: { x: scroll.x + x, y: scroll.y + y, width: w, height: h, scale },
    width: Math.round(w * zoom * scale),
    height: Math.round(h * zoom * scale),
    cut: w < rect.w - 0.5 || h < rect.h - 0.5,
  };
}

// What's kept of what the page said about the chosen element: short strings
// only, whatever the page sent.
const text = (v, max) => (typeof v === 'string' && v ? v.slice(0, max) : undefined);
export function cleanTarget(t) {
  if (!t || typeof t !== 'object') return null;
  const out = { tag: text(t.tag, 40), role: text(t.role, 40), name: text(t.name, 80), selector: text(t.selector, 300) };
  if (t.styles && typeof t.styles === 'object') {
    const styles = {};
    for (const k of ['font', 'color', 'background', 'radius', 'padding']) {
      const v = text(t.styles[k], 80);
      if (v) styles[k] = v;
    }
    if (Object.keys(styles).length) out.styles = styles;
  }
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return Object.keys(out).length ? out : null;
}

const WORLD = 'browserbear-pick';
const POLL_MS = Number(process.env.BROWSERBEAR_PICK_POLL_MS) || 200;
// Threadbear stopped asking: it quit, or its connection dropped.
const UNWATCHED_MS = Number(process.env.BROWSERBEAR_PICK_UNWATCHED_MS) || 15_000;
const LONGEST_MS = Number(process.env.BROWSERBEAR_PICK_LONGEST_MS) || 5 * 60_000;
// How long a finished pick's answer is kept for a repeated ask.
const KEEP_MS = 2 * 60_000;

const GONE = "The page closed or moved. Nothing was added.";
const NOTES = {
  cancelled: null,
  replaced: 'Another pick started, so this one stopped.',
  gone: GONE,
  abandoned: 'Threadbear stopped listening, so the pick ended.',
  timeout: 'Nothing was picked in five minutes, so the pick ended.',
};

// call(profile, op, args, timeoutMs) reaches the profile's browser;
// allowed(own, profile) throws when the user hasn't let agents into the tab;
// idle(tabId) resolves once no agent command is running in it (or throws).
export function createPicker({ call, allowed, idle, log = () => {} }) {
  let live = null; // the one pick under way
  const done = new Map(); // captureId -> { thread, state, note, capture, at }

  const cdp = (s, method, params = {}, timeoutMs = 8_000) => call(s.profile, 'cdp', { tabId: s.tabId, method, params }, timeoutMs);
  const run = async (s, expression, { awaitPromise = false, byValue = true } = {}) => {
    const r = await cdp(s, 'Runtime.evaluate', { expression, contextId: s.context, returnByValue: byValue, awaitPromise });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'the picker failed in the page');
    return byValue ? r.result?.value : r.result;
  };

  function settle(s, state, { note = null, capture = null } = {}) {
    if (s.over) return;
    s.over = true;
    clearTimeout(s.timer);
    if (live === s) live = null;
    done.set(s.captureId, { thread: s.thread, state, note, capture, at: Date.now() });
    for (const [id, d] of done) if (Date.now() - d.at > KEEP_MS) done.delete(id);
    log('pick', s.captureId, state, note || '');
  }

  // Every way out: the picker leaves the page (best effort: a page that has
  // gone needs nothing), then the pick is settled.
  async function finish(s, state, extra = {}) {
    if (s.over) return;
    const said = state === 'done' ? JSON.stringify(extra.toast || 'Added to your Threadbear message') : '';
    const leave = state === 'done' ? `globalThis.__bearPick?.finish(${said})` : `globalThis.__bearPick?.end(${JSON.stringify(state)})`;
    if (s.context && state !== 'gone') await run(s, `(${leave}, delete globalThis.__bearPickEnded, true)`).catch(() => {});
    settle(s, state, extra);
  }

  async function tabThere(s) {
    const tabs = await call(s.profile, 'tabs', {}, 5_000).catch(() => null);
    return tabs ? tabs.some((t) => t.tabId === s.tabId) : null;
  }

  async function shoot(s, pick) {
    const crop = cropFor({ rect: pick.rect, scroll: pick.scroll, view: pick.view, visual: pick.visual, dpr: pick.dpr });
    if (!crop) return { shot: null, cut: false };
    await run(s, 'globalThis.__bearPick?.settled()', { awaitPromise: true }).catch(() => {});
    let format = 'png';
    let { data } = await cdp(s, 'Page.captureScreenshot', { format, clip: crop.clip }, 15_000);
    // base64 is 4 characters for 3 bytes.
    if (data.length * 0.75 > MAX_BYTES) {
      format = 'jpeg';
      ({ data } = await cdp(s, 'Page.captureScreenshot', { format, quality: 80, clip: crop.clip }, 15_000));
    }
    if (data.length * 0.75 > MAX_BYTES) throw new Error('That part of the page is too big to add as a picture. Try a smaller region.');
    return { shot: { data, format, width: crop.width, height: crop.height }, cut: crop.cut };
  }

  // A control whose inside is closed to the page's scripts gives only itself.
  async function closedInside(s) {
    try {
      const picked = await run(s, 'globalThis.__bearPick?.picked', { byValue: false });
      if (!picked?.objectId) return false;
      const { node } = await cdp(s, 'DOM.describeNode', { objectId: picked.objectId, depth: 0 });
      return Boolean(node?.shadowRoots?.some((r) => r.shadowRootType === 'closed'));
    } catch {
      return false;
    }
  }

  async function picked(s, pick) {
    const warnings = new Set(['may_contain_visible_secrets', ...(Array.isArray(pick.warnings) ? pick.warnings.filter((w) => typeof w === 'string').slice(0, 8) : [])]);
    if (pick.kind === 'element' && (await closedInside(s))) warnings.add('closed_shadow_root');
    let shot = null;
    try {
      const got = await shoot(s, pick);
      shot = got.shot;
      if (got.cut) warnings.add('cropped_to_view');
      if (!shot) warnings.add('no_screenshot');
    } catch (e) {
      // Highlighted text is worth having without its picture.
      if (!pick.quote) return finish(s, 'failed', { note: e.message });
      warnings.add('no_screenshot');
    }
    const source = sanitizeUrl(pick.url);
    if (source.removed) warnings.add('url_query_removed');
    const frame = pick.kind === 'frame';
    const capture = {
      captureId: s.captureId,
      thread: s.thread,
      createdAt: Date.now(),
      kind: pick.kind,
      source: { title: text(pick.title, 200) || '', url: source.url },
      screenshot: shot,
      quote: text(pick.quote, 4000) || null,
      // Nothing from inside a frame that can't be read: only that it's a frame.
      target: frame ? { tag: 'iframe' } : cleanTarget(pick.target),
      warnings: [...warnings],
    };
    if (!capture.screenshot && !capture.quote) return finish(s, 'failed', { note: "That couldn't be turned into a picture. Try Region." });
    await finish(s, 'done', { capture });
  }

  async function look(s) {
    if (s.over) return;
    const now = Date.now();
    if (now - s.lookedAt > UNWATCHED_MS) return finish(s, 'abandoned', { note: NOTES.abandoned });
    if (now - s.startedAt > LONGEST_MS) return finish(s, 'timeout', { note: NOTES.timeout });
    let seen;
    try {
      seen = await run(s, `(() => { const p = globalThis.__bearPick; if (p) return p.poll(); const ended = globalThis.__bearPickEnded; delete globalThis.__bearPickEnded; return ended ? { state: 'ended', outcome: ended } : null; })()`);
    } catch (e) {
      // The page went somewhere else or the tab closed: its picker went with it.
      if (s.over) return;
      const there = await tabThere(s);
      if (there === false || /context|navigat|no tab|closed|detached|target/i.test(e.message)) return settle(s, 'gone', { note: GONE });
      if (++s.misses > 10) return finish(s, 'failed', { note: `The picker stopped answering: ${e.message}` });
      return again(s);
    }
    if (s.over) return;
    s.misses = 0;
    if (!seen) return settle(s, 'gone', { note: GONE });
    s.mode = seen.mode || s.mode;
    if (seen.state === 'ended') {
      const how = seen.outcome === 'cancelled' ? 'cancelled' : seen.outcome === 'gone' ? 'gone' : seen.outcome === 'abandoned' ? 'abandoned' : 'cancelled';
      return settle(s, how, { note: NOTES[how] });
    }
    if (seen.state === 'picked' && seen.pick) return picked(s, seen.pick).catch((e) => finish(s, 'failed', { note: e.message }));
    again(s);
  }
  function again(s) {
    if (s.over) return;
    s.timer = setTimeout(() => look(s).catch((e) => finish(s, 'failed', { note: e.message })), POLL_MS);
    s.timer.unref?.();
  }

  const answer = (captureId, d) => ({ captureId, state: d.state, note: d.note, capture: d.capture });

  async function start(thread, { captureId, mode, place }, own, profile) {
    if (typeof captureId !== 'string' || !/^[\w-]{8,80}$/.test(captureId)) throw new Error('A pick needs a captureId.');
    // The same pick asked for twice starts once.
    const before = done.get(captureId);
    if (before) return before.thread === thread ? answer(captureId, before) : { captureId, state: 'unknown' };
    if (live?.captureId === captureId) return { captureId, state: 'picking', mode: live.mode };
    await allowed(own, profile);
    await idle(own.tabId);
    if (live) await finish(live, 'replaced', { note: NOTES.replaced });
    const s = { captureId, thread, tabId: own.tabId, instance: own.instance, profile, mode: mode || 'element', startedAt: Date.now(), lookedAt: Date.now(), misses: 0, over: false };
    live = s;
    try {
      // The page's real window, in front: where the picking happens.
      await call(profile, 'focus', { tabId: s.tabId, ...(place && s.instance === 'agent-chrome' ? { place } : {}) }, 10_000).catch((e) => log('pick focus failed', e.message));
      const { frameTree } = await cdp(s, 'Page.getFrameTree');
      const { executionContextId } = await cdp(s, 'Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: WORLD });
      s.context = executionContextId;
      const begun = await run(s, `(${pickerInPage.toString()})(${JSON.stringify({ mode: s.mode })})`);
      if (!begun?.ok) throw new Error("This page can't show the picker (it isn't an ordinary web page).");
    } catch (e) {
      await finish(s, 'failed', { note: e.message });
      throw new Error(/Cannot attach|cannot access|chrome:\/\//i.test(e.message) ? "Chrome keeps BrowserBear out of this page, so nothing can be picked on it." : e.message);
    }
    again(s);
    return { captureId, state: 'picking', mode: s.mode };
  }

  return {
    start,
    // How a pick is going. Only its own thread hears.
    look(thread, { captureId }) {
      if (live?.captureId === captureId && live.thread === thread) {
        live.lookedAt = Date.now();
        return { captureId, state: 'picking', mode: live.mode };
      }
      const d = done.get(captureId);
      if (d && d.thread === thread) return answer(captureId, d);
      return { captureId, state: 'unknown' };
    },
    async cancel(thread, { captureId }) {
      if (live?.captureId === captureId && live.thread === thread) await finish(live, 'cancelled');
      return {};
    },
    // The tab an agent mustn't touch just now, if there's one.
    blocks: (tabId, instance) => Boolean(live && live.tabId === tabId && (!instance || live.instance === instance)),
    // Waits for a pick on this tab to end, up to `ms`. True when it's clear.
    async clear(tabId, instance, ms) {
      const until = Date.now() + ms;
      while (this.blocks(tabId, instance) && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
      return !this.blocks(tabId, instance);
    },
    // The profile's browser went away: its picker's page is out of reach,
    // and ends itself when nothing asks after it (pick-page.mjs).
    disconnected(instance) {
      if (live?.instance === instance) settle(live, 'gone', { note: 'The browser disconnected. Nothing was added.' });
    },
    closed(tabId, instance) {
      if (live?.tabId === tabId && live.instance === instance) settle(live, 'gone', { note: GONE });
    },
  };
}
