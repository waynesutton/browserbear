// Threadbear's "beside" placement of a page's window in the agents' browser,
// in real Chrome with real windows, so only when asked for:
//   BROWSERBEAR_TEST_WINDOWS=1 node --test test/window-beside.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 9461;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('a window goes where asked, stays where the user moved it, and new ones follow', { skip: !process.env.BROWSERBEAR_TEST_WINDOWS }, async () => {
  const home = fs.mkdtempSync('/tmp/bb-win-');
  const env = { ...process.env, BROWSERBEAR_HOME: home, BROWSERBEAR_AGENT_PORT: String(PORT), BROWSERBEAR_AGENT_APP: 'Google Chrome', BROWSERBEAR_TB: '/usr/bin/false', THREADBEAR_THREAD_ID: 't1' };
  const cli = (...a) => execFileSync(process.execPath, [path.join(root, 'cli.mjs'), ...a], { env, encoding: 'utf8', timeout: 90_000 }).trim();
  const ask = (cmd, args) => new Promise((resolve, reject) => {
    const s = net.createConnection(path.join(home, 'browserbear.sock'), () => s.write(`${JSON.stringify({ id: 1, cmd, args, thread: 't1' })}\n`));
    s.on('data', (d) => { s.destroy(); const r = JSON.parse(d); r.ok ? resolve(r.result) : reject(new Error(r.error)); });
    s.on('error', reject);
  });
  let ws;
  try {
    const tab = Number(cli('open', 'about:blank', '--profile', 'agent', '--id').split('\n').pop());
    const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
    ws = new WebSocket(webSocketDebuggerUrl);
    await new Promise((r) => (ws.onopen = r));
    let n = 0;
    const waiting = new Map();
    ws.onmessage = (m) => { const d = JSON.parse(m.data); waiting.get(d.id)?.(d.result); };
    const cdp = (method, params = {}) => new Promise((r) => { waiting.set(++n, r); ws.send(JSON.stringify({ id: n, method, params })); });
    const targets = async () => (await cdp('Target.getTargets')).targetInfos.filter((t) => t.type === 'page');
    const win = async (targetId) => cdp('Browser.getWindowForTarget', { targetId });
    const near = (b, want) => ['left', 'top', 'width', 'height'].every((k) => Math.abs(b[k] - want[k]) <= 2);
    const [first] = await targets();

    const asked = { left: 120, top: 90, width: 640, height: 520 };
    await ask('panelShow', { tab, profile: 'agent-chrome', place: asked });
    assert.ok(near((await win(first.targetId)).bounds, asked), 'placed where asked');

    // Nonsense is ignored rather than passed to Chrome.
    await ask('panelShow', { tab, profile: 'agent-chrome', place: { left: 0, top: 0, width: 5, height: 1e9 } });
    assert.ok(near((await win(first.targetId)).bounds, asked), 'a bad place changes nothing');

    // The user moves it: that's kept over what's asked next.
    const moved = { left: 200, top: 140, width: 700, height: 560 };
    await cdp('Browser.setWindowBounds', { windowId: (await win(first.targetId)).windowId, bounds: moved });
    await sleep(300);
    await ask('panelShow', { tab, profile: 'agent-chrome', place: asked });
    assert.ok(near((await win(first.targetId)).bounds, moved), 'left where they put it');
    assert.ok(near(JSON.parse(fs.readFileSync(path.join(home, 'agent/window.json'), 'utf8')), moved), 'and remembered');

    const tab2 = Number(cli('open', 'about:blank', '--profile', 'agent', '--id').split('\n').pop());
    const second = (await targets()).find((t) => t.targetId !== first.targetId);
    await ask('panelShow', { tab: tab2, profile: 'agent-chrome', place: asked });
    assert.ok(near((await win(second.targetId)).bounds, moved), 'a new window opens the remembered way');

    // With no place, as before: nothing moves.
    await cdp('Browser.setWindowBounds', { windowId: (await win(second.targetId)).windowId, bounds: asked });
    await ask('panelShow', { tab: tab2, profile: 'agent-chrome' });
    assert.ok(near((await win(second.targetId)).bounds, asked), 'no place, no move');
  } finally {
    ws?.close();
    spawnSync('pkill', ['-f', `user-data-dir=${home}`]);
    spawnSync('pkill', ['-f', `BROWSERBEAR_HOME=${home}`]);
    for (const p of spawnSync('pgrep', ['-f', 'browserbear-add-from-page/(service|agent)/']).stdout.toString().split('\n').filter(Boolean)) {
      // Only ours: those started with this home.
      if (spawnSync('ps', ['eww', '-p', p]).stdout.toString().includes(home)) process.kill(Number(p));
    }
    await sleep(500);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
