// Keeps the agents' browser from coming to the front by itself.
//
// Its windows open behind the user's, and scripted input doesn't bring them
// forward. But a page that opens a window of its own (a sign-in popup, a link
// in a new tab) makes the whole browser the front app, and the user's keys and
// clicks then go to it instead of what they were typing in (11 Dec 2026, with
// Google Chrome as the agents' browser: it stayed in front until they clicked
// away). A page's alert or confirm does the same (17 Dec 2026: 48 seconds in
// front, until they were switched back). So the front app is noted just before an agent's input, and when a
// page opens either soon after and the browser has come forward, the front
// goes back to that app.
//
// Someone already working in the agents' browser (a sign-in handed to them)
// was in front before the input, so a popup they open stays where it is.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

// A note of the front app is good for this long before it's asked again, so
// typing a sentence costs one look, not one per key.
const FRESH_MS = 1_000;
// A window a page opens this long after the agent's last input is still that
// input's doing (a sign-in button that asks its server first).
const RECENT_MS = 10_000;
// When to look after a page's window opens: the browser comes forward a
// moment after the window does, and a popup can come forward again as it loads.
const LOOKS_MS = [120, 300, 600, 1_000, 2_000];

// The front app's pid. Mac only: elsewhere nothing is noted or handed back.
export async function frontPid() {
  if (process.platform !== 'darwin') return null;
  const { stdout: asn } = await run('/usr/bin/lsappinfo', ['front'], { timeout: 2_000 });
  const { stdout } = await run('/usr/bin/lsappinfo', ['info', '-only', 'pid', asn.trim()], { timeout: 2_000 });
  return Number(/pid\s*=\s*(\d+)/.exec(stdout)?.[1]) || null;
}

// Brings an app forward by pid, as the bundle id can't tell the agents'
// Chrome from the user's own. AppKit through osascript: no Apple events, so
// no Automation permission is asked for.
export async function activate(pid) {
  const script = `ObjC.import('AppKit'); const a = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${Number(pid)}); a.isNil() ? false : a.activateWithOptions($.NSApplicationActivateIgnoringOtherApps)`;
  await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], { timeout: 5_000 });
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// `browserPid`: the agents' browser's pid now (it changes when it restarts).
export function stayBehind({ browserPid, front = frontPid, bringForward = activate, log = () => {}, now = Date.now, sleep = wait }) {
  let seen = null; // { pid, at }: the front app when an agent last sent input
  let looking = null;
  let guarding = 0;

  return {
    // Before an agent's input reaches a page: who's in front.
    async note() {
      // While a window that just opened is being handed back, the browser may
      // be in front for a moment: that isn't the user choosing it.
      if (guarding || (seen && now() - seen.at < FRESH_MS)) return;
      looking ||= front()
        .then((pid) => { if (pid && !guarding) seen = { pid, at: now() }; }, () => {})
        .finally(() => { looking = null; });
      await looking;
    },

    // The browser was brought forward on purpose (Show window, a handoff, a
    // pick): the user is in it until a later look says otherwise.
    shown() {
      seen = { pid: browserPid(), at: now() };
    },

    // A page opened a window or a dialog by itself. Resolves true if the front was handed back.
    async cameForward() {
      const was = seen;
      const browser = browserPid();
      if (!was || !browser || was.pid === browser || now() - was.at > RECENT_MS) return false;
      guarding += 1;
      let handedBack = false;
      try {
        for (const ms of LOOKS_MS) {
          await sleep(ms);
          // Brought forward on purpose meanwhile: theirs to keep.
          if (seen !== was) break;
          if ((await front().catch(() => null)) !== browser) continue;
          await bringForward(was.pid);
          handedBack = true;
          log('a page opened a window or a dialog and the browser came forward: handed the front back to pid', was.pid);
        }
      } catch (e) {
        log('handing the front back failed:', e.message);
      } finally {
        guarding -= 1;
        // Still where the user is, for a second window opened straight after.
        if (seen === was) seen = { pid: was.pid, at: now() };
      }
      return handedBack;
    },
  };
}
