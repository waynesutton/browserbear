// Starts the agents' browser without a place in Cmd-Tab or the Dock.
//
// Where the agents' browser is Google Chrome it has the same name and icon as
// the user's own, and it stays running between jobs with no windows at all. So
// switching to "Google Chrome" could land on the agents' copy, where keys and
// clicks go nowhere (17 Dec 2026: 13 times in one morning, every one from a
// Cmd-Tab and none from an agent).
//
// Launch Services can start an app as an accessory: no Dock icon and not in
// Cmd-Tab, though its windows still show, come to the front when asked and take
// typing (checked with Chrome 159). The app itself is untouched, so its
// signature, sign-ins and passkeys are too. Nothing public sets this from
// outside the app (`open` has no flag for it, and an app already running can't
// be changed), hence the private option; if macOS ever refuses it, the caller
// falls back to `open`.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

const SCRIPT = `
ObjC.import('AppKit');
function run([app, ...args]) {
  const ws = $.NSWorkspace.sharedWorkspace;
  const file = app.includes('/') ? $(app) : ws.fullPathForApplication(app);
  if (file.isNil()) throw new Error('no app called ' + app);
  const c = $.NSWorkspaceOpenConfiguration.configuration;
  c.activates = false;
  c.createsNewApplicationInstance = true;
  c.addsToRecentItems = false;
  c.arguments = $(args);
  const extra = $.NSMutableDictionary.alloc.init;
  extra.setObjectForKey($(true), $('_kLSOpenOptionUIElementLaunchKey'));
  c._setAdditionalLSOpenOptions(extra);
  let pid = null, error = null;
  ws.openApplicationAtURLConfigurationCompletionHandler($.NSURL.fileURLWithPath(file), c, (a, e) => {
    if (a.isNil()) error = e.isNil() ? 'unknown' : e.localizedDescription.js;
    else pid = a.processIdentifier;
  });
  const until = Date.now() + 15000;
  while (pid === null && error === null && Date.now() < until) $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.05));
  if (pid === null) throw new Error(error || 'no answer from Launch Services');
  return pid;
}`;

// A copy of its own, behind everything. `app`: a name or a path to an .app.
// Resolves to its pid.
export async function launchHidden(app, args) {
  const { stdout } = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', SCRIPT, app, ...args], { timeout: 20_000 });
  const pid = Number(stdout.trim());
  if (!pid) throw new Error(`unexpected answer: ${stdout.trim()}`);
  return pid;
}
