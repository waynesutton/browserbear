// Add from page (service/pick.mjs + service/pick-page.mjs): unit checks for
// URL sanitization, crop math and target cleaning, plus real headless Chrome
// tests over test/pages/pick-fixture.html and service concurrency / permission
// checks through startBear.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUrl, cropFor, cleanTarget, createPicker } from '../service/pick.mjs';
import { startBear, headlessChrome } from './harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = fs.readFileSync(path.join(HERE, 'pages', 'pick-fixture.html'), 'utf8');
const SAME_FRAME = `<!doctype html><html><body style="margin:0;padding:12px;background:#eef"><button id="frame-btn" style="padding:6px 10px">Inside same-origin frame</button></body></html>`;
const CROSS_FRAME = `<!doctype html><html><body style="margin:0;padding:12px;background:#fee"><button id="cross-btn">Cross origin secret button</button></body></html>`;

// Read width and height straight out of a PNG's IHDR chunk.
function pngSize(base64) {
  const buf = Buffer.from(base64, 'base64');
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'valid PNG header');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

async function startFixtureServers(t) {
  const make = (handler) => new Promise((resolve) => {
    const s = http.createServer(handler);
    s.listen(0, '127.0.0.1', () => resolve(s));
    t.after(() => s.close());
  });
  const cross = await make((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(CROSS_FRAME);
  });
  const main = await make((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (u.pathname === '/same-origin-frame.html') return res.end(SAME_FRAME);
    if (u.pathname === '/next.html') return res.end('<!doctype html><title>Moved</title><p>Moved</p>');
    res.end(FIXTURE);
  });
  const mainOrigin = `http://127.0.0.1:${main.address().port}`;
  const crossUrl = `http://127.0.0.1:${cross.address().port}/`;
  return {
    url: `${mainOrigin}/?tab=overview&utm_source=test&access_token=tok_123&api_key=k_456&x-api-key=xk_789&code=c_1&sid=s_2&pwd=p_3&cross=${encodeURIComponent(crossUrl)}`,
    nextUrl: `${mainOrigin}/next.html`,
  };
}

// ---------- Unit tests: URL sanitization, crop math, metadata cleaning ----------

test('sanitizeUrl strips token-like query params, credentials and query-like hashes while keeping safe params', () => {
  const dirty = 'https://user:pass@app.example.com/dash?page=2&utm_source=nav&author=mike&keyword=rust&token=a&access_token=b&id_token=c&refresh_token=d&auth=e&authorization=f&code=g&session=h&sid=i&key=j&api_key=k&x-api-key=l&aws_access_key_id=m&password=n&pwd=o#access_token=frag';
  const res = sanitizeUrl(dirty);
  assert.equal(res.removed, true);
  assert.equal(res.url, 'https://app.example.com/dash?page=2&utm_source=nav&author=mike&keyword=rust');

  const clean = sanitizeUrl('https://docs.example.com/guide#section-2');
  assert.equal(clean.removed, false);
  assert.equal(clean.url, 'https://docs.example.com/guide#section-2');

  // Non-web schemes and oversized URLs are safely handled.
  assert.deepEqual(sanitizeUrl('file:///Users/me/.ssh/id_rsa'), { url: '', removed: true });
  assert.deepEqual(sanitizeUrl('javascript:alert(1)'), { url: '', removed: true });
  const huge = `https://example.com/path?q=${'a'.repeat(2500)}`;
  const cut = sanitizeUrl(huge);
  assert.equal(cut.url, 'https://example.com/path');
  assert.equal(cut.removed, true);
});

test('cropFor computes exact clips at 1x, 2x DPI, browser zoom, scroll and viewport clamping', () => {
  // 1x DPI, no scroll
  const c1 = cropFor({ rect: { x: 20, y: 30, w: 200, h: 100 }, scroll: { x: 0, y: 0 }, view: { w: 1200, h: 800 }, visual: null, dpr: 1 });
  assert.deepEqual(c1, { clip: { x: 20, y: 30, width: 200, height: 100, scale: 1 }, width: 200, height: 100, cut: false });

  // 2x Retina DPI, scrolled page
  const c2 = cropFor({ rect: { x: 50, y: 40, w: 300, h: 150 }, scroll: { x: 0, y: 600 }, view: { w: 1200, h: 800 }, visual: null, dpr: 2 });
  assert.deepEqual(c2, { clip: { x: 50, y: 640, width: 300, height: 150, scale: 1 }, width: 600, height: 300, cut: false });

  // 2x DPI + 1.5x visual zoom, hitting maxSide cap
  const c3 = cropFor({ rect: { x: 10, y: 10, w: 1000, h: 500 }, scroll: { x: 100, y: 200 }, view: { w: 1200, h: 800 }, visual: { x: 0, y: 0, w: 1200, h: 800, scale: 1.5 }, dpr: 2, maxSide: 1500 });
  assert.equal(c3.clip.scale, 0.5);
  assert.equal(c3.width, 1500);
  assert.equal(c3.height, 750);
  assert.equal(c3.cut, false);

  // Partially offscreen gets clamped to viewport
  const c4 = cropFor({ rect: { x: -40, y: 750, w: 200, h: 120 }, scroll: { x: 0, y: 100 }, view: { w: 1000, h: 800 }, visual: null, dpr: 1 });
  assert.deepEqual(c4, { clip: { x: 0, y: 850, width: 160, height: 50, scale: 1 }, width: 160, height: 50, cut: true });

  // Completely offscreen returns null
  assert.equal(cropFor({ rect: { x: 2000, y: 2000, w: 100, h: 100 }, scroll: { x: 0, y: 0 }, view: { w: 1000, h: 800 }, visual: null, dpr: 1 }), null);
});

test('cleanTarget keeps only small whitelisted metadata fields', () => {
  const cleaned = cleanTarget({
    tag: 'button',
    role: 'button',
    name: 'x'.repeat(200),
    selector: '#ok',
    html: '<script>alert(1)</script>',
    value: 'TOP_SECRET',
    styles: { font: '500 14px sans', color: 'rgb(0,0,0)', dangerous: 'ignored' },
  });
  assert.equal(cleaned.tag, 'button');
  assert.equal(cleaned.name.length, 80);
  assert.equal('html' in cleaned, false);
  assert.equal('value' in cleaned, false);
  assert.deepEqual(cleaned.styles, { font: '500 14px sans', color: 'rgb(0,0,0)' });
});

// ---------- Real headless Chrome E2E tests against pick-fixture.html ----------

async function openFixtureInChrome(t, url) {
  const send = await headlessChrome(t);
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  await send('Page.enable', {}, sessionId);
  await send('DOM.enable', {}, sessionId);
  await send('Emulation.setDeviceMetricsOverride', { width: 1000, height: 800, deviceScaleFactor: 1, mobile: false }, sessionId);
  const loaded = new Promise((resolve) => {
    const check = async () => {
      const r = await send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true }, sessionId);
      if (r.result?.value === 'complete') resolve();
      else setTimeout(check, 50);
    };
    setTimeout(check, 50);
  });
  await send('Page.navigate', { url }, sessionId);
  await loaded;
  // Wait for both iframes to finish loading.
  for (let i = 0; i < 40; i++) {
    const r = await send('Runtime.evaluate', { expression: "Boolean(document.getElementById('same-origin-frame')?.contentDocument?.getElementById('frame-btn'))", returnByValue: true }, sessionId);
    if (r.result?.value) break;
    await new Promise((r) => setTimeout(r, 50));
  }

  let closed = false;
  const tabId = 42;
  const own = { tabId, instance: 'agent-chrome' };
  const profile = { instance: 'agent-chrome' };
  const picker = createPicker({
    call: async (_prof, op, args) => {
      if (op === 'focus') return {};
      if (op === 'tabs') return closed ? [] : [{ tabId, url }];
      if (op === 'cdp') return send(args.method, args.params || {}, sessionId);
      throw new Error(`unexpected op ${op}`);
    },
    allowed: async () => {},
    idle: async () => {},
  });

  const evalPage = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result?.value;
  };
  const mouse = async (type, x, y, extra = {}) => send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, ...extra }, sessionId);
  const clickAt = async (x, y) => {
    await mouse('mouseMoved', x, y, { button: 'none', clickCount: 0 });
    await new Promise((r) => setTimeout(r, 60));
    await mouse('mousePressed', x, y);
    await mouse('mouseReleased', x, y);
  };
  const waitDone = async (captureId, thread = 'thread-a') => {
    for (let i = 0; i < 80; i++) {
      const res = picker.look(thread, { captureId });
      if (res.state !== 'picking') return res;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`pick ${captureId} never settled`);
  };
  const centerOf = async (selector) => evalPage(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; })()`);

  return { send, sessionId, picker, own, profile, evalPage, mouse, clickAt, waitDone, centerOf, markClosed: () => { closed = true; } };
}

test('real Chrome: element pick, no navigation/submit, cleanup restores normal clicks, URL sanitized, idempotent captureId', async (t) => {
  const { url } = await startFixtureServers(t);
  const c = await openFixtureInChrome(t, url);

  await c.picker.start('thread-a', { captureId: 'cap-elem-001' }, c.own, c.profile);
  const btn = await c.centerOf('#click-btn');
  await c.clickAt(btn.x, btn.y);
  const res = await c.waitDone('cap-elem-001');

  assert.equal(res.state, 'done');
  assert.equal(res.capture.captureId, 'cap-elem-001');
  assert.equal(res.capture.thread, 'thread-a');
  assert.equal(res.capture.kind, 'element');
  assert.equal(res.capture.source.title, 'Pick Fixture Page');
  assert.ok(!res.capture.source.url.includes('access_token'), 'token stripped');
  assert.ok(!res.capture.source.url.includes('api_key'), 'api_key stripped');
  assert.ok(!res.capture.source.url.includes('x-api-key'), 'x-api-key stripped');
  assert.ok(!res.capture.source.url.includes('pwd='), 'pwd stripped');
  assert.ok(res.capture.source.url.includes('tab=overview'), 'safe query kept');
  assert.equal(res.capture.target.tag, 'button');
  assert.equal(res.capture.target.role, 'button');
  assert.equal(res.capture.target.name, 'Launch build');
  assert.equal(res.capture.target.selector, '#click-btn');
  assert.ok(res.capture.warnings.includes('may_contain_visible_secrets'));
  assert.ok(res.capture.warnings.includes('url_query_removed'));
  assert.ok(res.capture.screenshot?.data);
  const dims = pngSize(res.capture.screenshot.data);
  assert.ok(Math.abs(dims.width - Math.round(btn.w)) <= 2, `width ${dims.width} ~ ${btn.w}`);
  assert.ok(Math.abs(dims.height - Math.round(btn.h)) <= 2, `height ${dims.height} ~ ${btn.h}`);

  // Clicking during pick must not have fired the page's handler or navigated.
  assert.equal(await c.evalPage('window.__clicks'), 0);
  // Overlay host must be gone after cleanup.
  assert.equal(await c.evalPage('Boolean(document.querySelector("bear-pick"))'), false);

  // Normal clicking works again immediately after cleanup.
  await c.clickAt(btn.x, btn.y);
  assert.equal(await c.evalPage('window.__clicks'), 1);

  // Idempotent captureId: asking again returns the same result, and another thread gets unknown.
  const again = await c.picker.start('thread-a', { captureId: 'cap-elem-001' }, c.own, c.profile);
  assert.equal(again.state, 'done');
  assert.equal(again.capture.captureId, 'cap-elem-001');
  assert.equal(c.picker.look('thread-other', { captureId: 'cap-elem-001' }).state, 'unknown');
});

test('real Chrome: password input and hidden elements never leak into metadata or quote', async (t) => {
  const { url } = await startFixtureServers(t);
  const c = await openFixtureInChrome(t, url);

  // Pick the whole form card containing password, hidden, display:none, aria-hidden and contenteditable secrets.
  await c.picker.start('thread-a', { captureId: 'cap-pw-001' }, c.own, c.profile);
  const pw = await c.centerOf('#pw');
  await c.clickAt(pw.x, pw.y);
  const r1 = await c.waitDone('cap-pw-001');
  assert.equal(r1.state, 'done');
  const dump1 = JSON.stringify(r1.capture.target);
  assert.ok(!dump1.includes('TOP_SECRET_PASSWORD_999'), 'password value excluded');
  assert.equal(r1.capture.target.name, 'Account password');

  await c.picker.start('thread-a', { captureId: 'cap-form-002' }, c.own, c.profile);
  const form = await c.evalPage('(() => { const r = document.getElementById("sample-form").getBoundingClientRect(); return { x: r.left + 4, y: r.top + 4 }; })()');
  await c.clickAt(form.x, form.y);
  const r2 = await c.waitDone('cap-form-002');
  assert.equal(r2.state, 'done');
  const dump2 = JSON.stringify(r2.capture.target);
  for (const secret of ['TOP_SECRET_PASSWORD_999', 'HIDDEN_FIELD_SECRET_888', 'DISPLAY_NONE_SECRET_777', 'ATTR_HIDDEN_SECRET_666', 'ARIA_HIDDEN_SECRET_555', 'EDITABLE_SECRET_444']) {
    assert.ok(!dump2.includes(secret), `${secret} must not appear in target metadata`);
  }
  assert.equal(await c.evalPage('window.__submits'), 0, 'form did not submit');
});

test('real Chrome: nested scroller, same-origin iframe, cross-origin iframe and closed shadow root', async (t) => {
  const { url } = await startFixtureServers(t);
  const c = await openFixtureInChrome(t, url);

  // 1. Nested scroller: scroll inside #nested-scroller and pick #nested-inner.
  await c.evalPage('document.getElementById("nested-scroller").scrollTop = 240');
  await c.picker.start('thread-a', { captureId: 'cap-scroll-001' }, c.own, c.profile);
  const inner = await c.centerOf('#nested-inner');
  await c.clickAt(inner.x, inner.y);
  const rScroll = await c.waitDone('cap-scroll-001');
  assert.equal(rScroll.state, 'done');
  assert.equal(rScroll.capture.target.selector, '[data-testid="deep-chip"]');
  assert.equal(rScroll.capture.target.name, 'Deep nested label');

  // 2. Same-origin iframe: pick button inside it.
  await c.picker.start('thread-a', { captureId: 'cap-same-frame' }, c.own, c.profile);
  const samePos = await c.evalPage(`(() => {
    const f = document.getElementById('same-origin-frame');
    const fr = f.getBoundingClientRect();
    const br = f.contentDocument.getElementById('frame-btn').getBoundingClientRect();
    return { x: fr.left + f.clientLeft + br.left + br.width / 2, y: fr.top + f.clientTop + br.top + br.height / 2 };
  })()`);
  await c.clickAt(samePos.x, samePos.y);
  const rSame = await c.waitDone('cap-same-frame');
  assert.equal(rSame.state, 'done');
  assert.equal(rSame.capture.kind, 'element');
  assert.equal(rSame.capture.target.name, 'Inside same-origin frame');

  // 3. Cross-origin iframe: shield catches hover/click, no iframe DOM metadata, warning present.
  await c.evalPage('document.getElementById("cross-origin-frame").scrollIntoView({ block: "center" })');
  await c.picker.start('thread-a', { captureId: 'cap-cross-frame' }, c.own, c.profile);
  await new Promise((r) => setTimeout(r, 80)); // let rAF draw shields
  const crossPos = await c.centerOf('#cross-origin-frame');
  await c.clickAt(crossPos.x, crossPos.y);
  const rCross = await c.waitDone('cap-cross-frame');
  assert.equal(rCross.state, 'done');
  assert.equal(rCross.capture.kind, 'frame');
  assert.ok(rCross.capture.warnings.includes('iframe_unreadable'));
  assert.deepEqual(rCross.capture.target, { tag: 'iframe' });
  assert.ok(!JSON.stringify(rCross.capture).includes('Cross origin secret button'));

  // 4. Closed shadow root: selects host and flags closed_shadow_root.
  await c.evalPage('document.getElementById("closed-host").scrollIntoView({ block: "center" })');
  await c.picker.start('thread-a', { captureId: 'cap-closed-sr' }, c.own, c.profile);
  const hostPos = await c.centerOf('#closed-host');
  await c.clickAt(hostPos.x, hostPos.y);
  const rClosed = await c.waitDone('cap-closed-sr');
  assert.equal(rClosed.state, 'done');
  assert.equal(rClosed.capture.target.tag, 'closed-widget');
  assert.ok(rClosed.capture.warnings.includes('closed_shadow_root'), `expected closed_shadow_root in ${JSON.stringify(rClosed.capture.warnings)}`);
});

test('real Chrome: region drag at 2x DPI, text-only quote, Escape cancel, mid-pick navigation and tab close', async (t) => {
  const { url, nextUrl } = await startFixtureServers(t);
  const c = await openFixtureInChrome(t, url);

  // 1. Region drag at 2x DPI.
  await c.send('Emulation.setDeviceMetricsOverride', { width: 1000, height: 800, deviceScaleFactor: 2, mobile: false }, c.sessionId);
  await c.picker.start('thread-a', { captureId: 'cap-region-2x', mode: 'region' }, c.own, c.profile);
  const sw = await c.evalPage('(() => { const r = document.getElementById("region-swatch").getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; })()');
  await c.mouse('mousePressed', sw.x + 10, sw.y + 10);
  await c.mouse('mouseMoved', sw.x + 110, sw.y + 60);
  await c.mouse('mouseReleased', sw.x + 110, sw.y + 60);
  const rReg = await c.waitDone('cap-region-2x');
  assert.equal(rReg.state, 'done');
  assert.equal(rReg.capture.kind, 'region');
  assert.equal(rReg.capture.target, null);
  const dims2x = pngSize(rReg.capture.screenshot.data);
  assert.equal(dims2x.width, 200, '100 CSS px at 2x DPI = 200 px');
  assert.equal(dims2x.height, 100, '50 CSS px at 2x DPI = 100 px');
  await c.send('Emulation.setDeviceMetricsOverride', { width: 1000, height: 800, deviceScaleFactor: 1, mobile: false }, c.sessionId);

  // 2. Text-only quote mode.
  await c.evalPage(`(() => {
    const p = document.getElementById('quote-para');
    const r = document.createRange();
    r.selectNodeContents(p);
    const s = window.getSelection();
    s.removeAllRanges();
    s.addRange(r);
  })()`);
  await c.picker.start('thread-a', { captureId: 'cap-text-001', mode: 'text' }, c.own, c.profile);
  await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, c.sessionId);
  await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, c.sessionId);
  const rText = await c.waitDone('cap-text-001');
  assert.equal(rText.state, 'done');
  assert.equal(rText.capture.kind, 'text');
  assert.equal(rText.capture.quote, 'Selectable quote text for Threadbear review.');

  // 3. Escape cancels cleanly and restores normal clicking.
  await c.picker.start('thread-a', { captureId: 'cap-esc-001' }, c.own, c.profile);
  await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, c.sessionId);
  await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, c.sessionId);
  const rEsc = await c.waitDone('cap-esc-001');
  assert.equal(rEsc.state, 'cancelled');
  assert.equal(rEsc.capture, null);
  assert.equal(await c.evalPage('Boolean(document.querySelector("bear-pick"))'), false);

  // 4. Mid-pick navigation cancels cleanly.
  await c.picker.start('thread-a', { captureId: 'cap-nav-001' }, c.own, c.profile);
  await c.send('Page.navigate', { url: nextUrl }, c.sessionId);
  const rNav = await c.waitDone('cap-nav-001');
  assert.equal(rNav.state, 'gone');
  assert.match(rNav.note, /closed or moved/);

  // 5. Tab close during pick cancels cleanly.
  await c.picker.start('thread-a', { captureId: 'cap-close-001' }, c.own, c.profile);
  c.markClosed();
  c.picker.closed(42, 'agent-chrome');
  assert.equal(c.picker.look('thread-a', { captureId: 'cap-close-001' }).state, 'gone');
});

test('real Chrome: second pick replaces the first and browser disconnect settles cleanly', async (t) => {
  const { url } = await startFixtureServers(t);
  const c = await openFixtureInChrome(t, url);

  await c.picker.start('thread-a', { captureId: 'cap-first-001' }, c.own, c.profile);
  await c.picker.start('thread-a', { captureId: 'cap-second-002' }, c.own, c.profile);
  const first = c.picker.look('thread-a', { captureId: 'cap-first-001' });
  assert.equal(first.state, 'replaced');
  assert.equal(c.picker.look('thread-a', { captureId: 'cap-second-002' }).state, 'picking');

  c.picker.disconnected('agent-chrome');
  const second = c.picker.look('thread-a', { captureId: 'cap-second-002' });
  assert.equal(second.state, 'gone');
  assert.match(second.note, /disconnected/i);
});

// ---------- Service integration: read-only user tab, agent concurrency, single pick ----------

test('service blocks agent commands during pick and refuses unclaimed user tabs without silently claiming them', async (t) => {
  let tab = { tabId: 9, url: 'https://example.com/', title: 'Example', agent: true, bear: true, status: 'complete' };
  const userTab = { tabId: 10, url: 'https://mail.example.com/', title: 'Inbox', agent: false, bear: false, status: 'complete' };
  const cdpSeen = [];
  const bear = await startBear(t, async ({ op, args }) => {
    if (op === 'tabs') return [tab, userTab];
    if (op === 'open') return tab;
    if (op === 'mark' || op === 'focus') return true;
    if (op === 'cdp') {
      cdpSeen.push(args.method);
      if (args.method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f1' } } };
      if (args.method === 'Page.createIsolatedWorld') return { executionContextId: 7 };
      if (args.method === 'Runtime.evaluate') {
        const expr = args.params?.expression || '';
        if (expr.includes('pickerInPage')) return { result: { value: { ok: true, mode: 'element' } } };
        if (expr.includes('p.poll()')) return { result: { value: { state: 'picking', mode: 'element', pick: null } } };
        return { result: { value: true } };
      }
    }
    throw new Error(`unexpected ${op} ${args?.method || ''}`);
  }, { BROWSERBEAR_PICK_WAIT_MS: '350', THREADBEAR_THREAD_ID: 'thread-one' });

  const rpc = (cmd, args = {}, thread = 'thread-one') => new Promise((resolve, reject) => {
    const conn = net.createConnection(path.join(bear.home, 'browserbear.sock'));
    let buffer = '';
    conn.on('connect', () => conn.write(`${JSON.stringify({ id: 1, cmd, args, thread })}\n`));
    conn.on('data', (d) => {
      buffer += d;
      if (buffer.includes('\n')) {
        conn.end();
        const m = JSON.parse(buffer.split('\n')[0]);
        m.ok ? resolve(m.result) : reject(new Error(m.error));
      }
    });
    conn.on('error', reject);
  });

  // Register tab 9 with thread-one.
  await assert.rejects(rpc('open', { url: 'https://example.com/', profile: 'me@example.com' }), /couldn't look at it yet/);
  const instance = (await rpc('panelState')).tabs[0].profile;

  // Start pick on tab 9.
  const started = await rpc('panelPick', { tab: 9, profile: instance, captureId: 'cap-svc-001' });
  assert.equal(started.state, 'picking');

  // While picking, an agent command on tab 9 waits briefly and is refused.
  await assert.rejects(rpc('click', { tab: 9, ref: 'e1' }), /picking something in tab 9/);
  await assert.rejects(rpc('goto', { tab: 9, url: 'https://other.example.com/' }), /picking something in tab 9/);
  await assert.rejects(rpc('eval', { tab: 9, code: '1+1' }), /picking something in tab 9/);

  // Cancel pick cleanly.
  await rpc('panelPickCancel', { captureId: 'cap-svc-001' });
  assert.equal((await rpc('panelPickLook', { captureId: 'cap-svc-001' })).state, 'cancelled');

  // Now simulate tab 9 having been dragged out into user's own window (unclaimed / read-only):
  // pickAllowed must refuse without silently claiming it.
  tab = { ...tab, agent: false, bear: false };
  await assert.rejects(
    rpc('panelPick', { tab: 9, profile: instance, captureId: 'cap-user-readonly' }),
    /haven't been lent|browserbear claim/,
  );
});
