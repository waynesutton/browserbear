// The agents' browser handing the front back when a page's own window (a
// popup, a new tab) brings it forward over what the user is typing in.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stayBehind } from '../agent/stay-behind.mjs';

const BROWSER = 100;
const SLACK = 200;

function setup({ front }) {
  const s = { front, clock: 0, activated: [] };
  const behind = stayBehind({
    browserPid: () => BROWSER,
    front: async () => s.front,
    bringForward: async (pid) => { s.activated.push(pid); s.front = pid; },
    now: () => s.clock,
    sleep: async (ms) => { s.clock += ms; s.afterSleep?.(); },
  });
  return { s, behind };
}

test("a popup that brings the browser forward gives the front back to the user's app", async () => {
  const { s, behind } = setup({ front: SLACK });
  await behind.note();
  s.front = BROWSER; // the page's click opened a window
  assert.equal(await behind.pageOpenedWindow(), true);
  assert.deepEqual(s.activated, [SLACK]);
});

test('a popup that comes forward again as it loads is handed back again', async () => {
  const { s, behind } = setup({ front: SLACK });
  await behind.note();
  s.front = BROWSER;
  let again = true;
  s.afterSleep = () => { if (s.activated.length === 1 && again) { again = false; s.front = BROWSER; } };
  await behind.pageOpenedWindow();
  assert.deepEqual(s.activated, [SLACK, SLACK]);
});

test('a window that opens behind is left alone', async () => {
  const { s, behind } = setup({ front: SLACK });
  await behind.note();
  assert.equal(await behind.pageOpenedWindow(), false);
  assert.deepEqual(s.activated, []);
});

test("someone working in the agents' browser keeps the popup they opened", async () => {
  const { s, behind } = setup({ front: BROWSER });
  await behind.note();
  assert.equal(await behind.pageOpenedWindow(), false);
  assert.deepEqual(s.activated, []);
});

test('a window shown on purpose stays in front when its page opens another', async () => {
  const { s, behind } = setup({ front: SLACK });
  await behind.note();
  behind.shown();
  s.front = BROWSER;
  assert.equal(await behind.pageOpenedWindow(), false);
  assert.deepEqual(s.activated, []);
});

test('Show window pressed while a popup is being handed back wins', async () => {
  const { s, behind } = setup({ front: SLACK });
  await behind.note();
  s.afterSleep = () => { behind.shown(); s.front = BROWSER; };
  assert.equal(await behind.pageOpenedWindow(), false);
  assert.deepEqual(s.activated, []);
});

test("with no agent input lately, a window opening isn't the agent's doing", async () => {
  const { s, behind } = setup({ front: SLACK });
  assert.equal(await behind.pageOpenedWindow(), false, 'never noted');
  await behind.note();
  s.clock += 60_000;
  s.front = BROWSER;
  assert.equal(await behind.pageOpenedWindow(), false, 'noted long ago');
  assert.deepEqual(s.activated, []);
});

test("the browser in front while it's being handed back isn't taken for the user's choice", async () => {
  const { s, behind } = setup({ front: SLACK });
  await behind.note();
  s.front = BROWSER;
  s.clock += 2_000; // the note has gone stale
  const handing = behind.pageOpenedWindow();
  await behind.note(); // the click's next call arrives mid hand-back
  await handing;
  s.front = BROWSER; // a second popup straight after
  assert.equal(await behind.pageOpenedWindow(), true);
  assert.deepEqual(s.activated, [SLACK, SLACK]);
});

test('the front app is asked for at most once a second', async () => {
  let asked = 0;
  let clock = 0;
  const behind = stayBehind({ browserPid: () => BROWSER, front: async () => { asked += 1; return SLACK; }, now: () => clock });
  await Promise.all([behind.note(), behind.note()]);
  await behind.note();
  assert.equal(asked, 1);
  clock += 1_500;
  await behind.note();
  assert.equal(asked, 2);
});
