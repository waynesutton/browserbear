// The installer, in a HOME of its own: the wrapper it writes starts the service,
// over a socket file left by a dead one, and running it twice leaves one service.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const status = (sock) =>
  new Promise((resolve) => {
    const s = net.createConnection(sock, () => s.write('{"id":1,"cmd":"status","args":{}}\n'));
    s.on('data', (d) => { s.destroy(); resolve(JSON.parse(d).result); });
    s.on('error', () => resolve(null));
  });

test('browserbear-service starts the service over a stale socket, once', async () => {
  const home = fs.mkdtempSync('/tmp/bb-in-');
  // Both set: HOME for the installer, BROWSERBEAR_HOME so the service can't
  // reach the real one.
  const bear = path.join(home, 'Library/Application Support/BrowserBear');
  const env = { HOME: home, BROWSERBEAR_HOME: bear, PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin` };
  const sock = path.join(bear, 'browserbear.sock');
  let pid;
  try {
    execFileSync(path.join(root, 'scripts/install.sh'), { env });
    const run = path.join(bear, 'browserbear-service');
    assert.equal(fs.statSync(run).mode & 0o777, 0o755);
    // A socket file with nobody behind it: killed, so it isn't tidied away.
    execFileSync(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(sock)}, () => process.kill(process.pid, 'SIGKILL'))`], { stdio: 'ignore' , timeout: 5000 }, );
  } catch (e) {
    if (e.signal !== 'SIGKILL') throw e;
  }
  try {
    assert.ok(fs.existsSync(sock));
    const bare = { HOME: home, BROWSERBEAR_HOME: bear, PATH: '/usr/bin:/bin' };
    execFileSync(path.join(bear, 'browserbear-service'), { env: bare, timeout: 5000 });
    for (let i = 0; i < 50 && !pid; i++) {
      pid = (await status(sock))?.pid;
      if (!pid) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(pid, 'the service answered');
    execFileSync(path.join(bear, 'browserbear-service'), { env: bare, timeout: 5000 });
    await new Promise((r) => setTimeout(r, 1000));
    assert.equal((await status(sock))?.pid, pid);
  } finally {
    if (pid) process.kill(pid);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
