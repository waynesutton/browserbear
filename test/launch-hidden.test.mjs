// The agents' browser started out of Cmd-Tab and the Dock, and staying out of
// them once it has a window. Real Chrome with a throwaway profile; its one
// window opens behind yours.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { launchHidden } from '../agent/launch-hidden.mjs';

const APP = '/Applications/Google Chrome.app';
const ACCESSORY = 1; // NSApplicationActivationPolicyAccessory
const policy = (pid) => Number(execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', `ObjC.import('AppKit'); $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid}).activationPolicy`]).toString());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("the agents' browser isn't in Cmd-Tab or the Dock, with or without a window", { skip: process.platform !== 'darwin' || !fs.existsSync(APP) }, async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'bear-hidden-'));
  const pid = await launchHidden(APP, [`--user-data-dir=${profile}`, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check', '--no-startup-window', '--use-mock-keychain']);
  t.after(async () => {
    try { process.kill(pid); } catch {}
    await sleep(1_000);
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  assert.equal(policy(pid), ACCESSORY);

  const portFile = path.join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 50 && !fs.existsSync(portFile); i++) await sleep(200);
  const [port, route] = fs.readFileSync(portFile, 'utf8').split('\n');
  const ws = new WebSocket(`ws://127.0.0.1:${port}${route}`);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  const made = new Promise((resolve) => { ws.onmessage = (e) => resolve(JSON.parse(e.data)); });
  ws.send(JSON.stringify({ id: 1, method: 'Target.createTarget', params: { url: 'about:blank', newWindow: true, background: true } }));
  assert.ok((await made).result.targetId);
  ws.close();
  await sleep(500);
  assert.equal(policy(pid), ACCESSORY);
});

test("an app that isn't there is an error, for the caller to fall back on", { skip: process.platform !== 'darwin' }, async () => {
  await assert.rejects(launchHidden('No Such Browser 123', []), /no app called/);
});
