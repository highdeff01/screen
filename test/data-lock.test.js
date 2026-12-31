import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { loopbackAvailable } from './support/loopback.js';
import { claimDataFolder, releaseDataFolder } from '../server/data-lock.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const MODULE = pathToFileURL(path.resolve(import.meta.dirname, '..', 'server', 'data-lock.js')).href;

function tempApp() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'data-lock-console-'));
  fs.mkdirSync(path.join(cwd, 'data'));
  fs.writeFileSync(path.join(cwd, 'data', 'db.json'), JSON.stringify({
    settings: {
      autoRecoverFailures: false,
      continuityAutoContinue: false,
      continuityEnabled: false,
      continuityFrameWatch: false,
      companionEnabled: false,
      localModelAutoStart: false,
      agentTickMs: 600000,
    },
  }));
  return cwd;
}

async function freePort() {
  const socket = net.createServer();
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.listen(0, '127.0.0.1', resolve);
  });
  const { port } = socket.address();
  await new Promise((resolve) => socket.close(resolve));
  return port;
}

function startConsole(cwd, port) {
  let output = '';
  const child = spawn(process.execPath, [path.resolve('server/index.js')], {
    cwd,
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  return { child, read: () => output };
}

async function waitFor(fn, timeoutMs = 30000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const value = await fn();
    if (value !== null && value !== undefined && value !== false) return value;
    await sleep(50);
  }
  return null;
}

const healthy = async (port) => {
  try {
    return (await fetch(`http://127.0.0.1:${port}/api/health`)).ok;
  } catch {
    return false;
  }
};

test('a folder held by a running console is refused, and a dead owner is replaced', { timeout: 120000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'data-lock-'));
  const script = path.join(dir, 'holder.mjs');
  fs.writeFileSync(script, `
import { claimDataFolder } from ${JSON.stringify(MODULE)};
const claim = claimDataFolder(process.argv[2], { port: 4517 });
console.log(claim.ok ? 'claimed' : 'refused');
if (claim.ok) setInterval(() => {}, 1000);
`);
  const holder = spawn(process.execPath, [script, dir], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  holder.stdout.on('data', (chunk) => { output += chunk; });
  try {
    for (let attempt = 0; attempt < 100 && !output.includes('claimed'); attempt += 1) await sleep(50);
    assert.match(output, /claimed/);
    const refused = claimDataFolder(dir);
    assert.equal(refused.ok, false);
    assert.equal(refused.owner.pid, holder.pid);
    assert.equal(refused.owner.port, 4517);
  } finally {
    if (holder.exitCode === null && holder.signalCode === null) {
      const exited = once(holder, 'exit');
      holder.kill('SIGKILL');
      await exited;
    }
  }

  const taken = claimDataFolder(dir, { port: 4599 });
  assert.equal(taken.ok, true, 'the lock of a console that exited can be replaced');
  assert.equal(releaseDataFolder(dir), true);
  assert.equal(fs.existsSync(path.join(dir, 'console.lock')), false);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('a stale lock left by a dead console is cleared and reported', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'data-lock-stale-'));
  const dead = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  await once(dead, 'exit');
  fs.writeFileSync(
    path.join(dir, 'console.lock'),
    JSON.stringify({ pid: dead.pid, port: 4517, startedAt: '2020-01-01T00:00:00.000Z' })
  );
  try {
    const claim = claimDataFolder(dir, { port: 4611 });
    assert.equal(claim.ok, true, 'the stale lock blocked startup');
    assert.equal(claim.replaced?.pid, dead.pid, 'boot does not know which dead console left the lock');
    const written = JSON.parse(fs.readFileSync(path.join(dir, 'console.lock'), 'utf8'));
    assert.equal(written.pid, process.pid, 'the lock does not name this console');
    assert.equal(written.port, 4611);
  } finally {
    releaseDataFolder(dir);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('a second console on one data folder stops and names the console that owns it', { timeout: 90000 }, async (t) => {
  if (!(await loopbackAvailable(t))) return;
  const cwd = tempApp();
  const firstPort = await freePort();
  const secondPort = await freePort();
  const first = startConsole(cwd, firstPort);
  let second = null;
  t.after(async () => {
    for (const console of [second, first]) {
      if (!console || console.child.exitCode !== null || console.child.signalCode !== null) continue;
      const exited = once(console.child, 'exit');
      console.child.kill();
      await exited;
    }
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  assert.ok(await waitFor(() => healthy(firstPort)), first.read());
  await sleep(300);
  second = startConsole(cwd, secondPort);

  const exitCode = await waitFor(() => (second.child.exitCode === null ? null : second.child.exitCode), 30000);
  assert.equal(exitCode, 1, `the second console did not stop:\n${second.read()}`);
  assert.match(
    second.read(),
    new RegExp(`is already owned by the console on http://127\\.0\\.0\\.1:${firstPort} \\(pid ${first.child.pid}\\)`)
  );
  assert.match(second.read(), /SIGHTLINE_ALLOW_SHARED_DATA=1/);
  assert.ok(await healthy(firstPort), 'the owning console stopped answering');
  assert.deepEqual(
    fs.readdirSync(path.join(cwd, 'data')).filter((name) => name.endsWith('.tmp')),
    [],
    'the refused console left a temp file behind'
  );
});

/** End a `node --watch` parent and the child it is running. */
async function stopTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  if (process.platform === 'win32') {
    // The watcher owns a separate child process, so end the tree rather than the watcher alone.
    const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    await Promise.race([once(killer, 'exit').catch(() => {}), sleep(3000)]);
  } else {
    child.kill('SIGTERM');
  }
  const stopped = await Promise.race([exited.then(() => true), sleep(3000).then(() => false)]);
  if (!stopped) {
    child.kill('SIGKILL');
    await Promise.race([exited, sleep(3000)]);
  }
}

function watchedConsole(dir) {
  const script = path.join(dir, 'watched-console.mjs');
  fs.writeFileSync(script, `
import { claimDataFolder, releaseDataFolder } from ${JSON.stringify(MODULE)};
const dir = process.env.PROBE_DATA;
// The console waits for a predecessor that is still letting go, as it does at boot.
const claim = claimDataFolder(dir, { waitMs: 2000 });
if (!claim.ok) {
  console.log('REFUSED by ' + claim.owner.pid);
  process.exit(1);
}
console.log('CLAIMED ' + process.pid);
setInterval(() => {}, 1000);
process.on('SIGTERM', () => {
  releaseDataFolder(dir);
  process.exit(0);
});
`);
  return script;
}

test('a node --watch reload hands the folder to the new child instead of refusing it', { timeout: 45000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'data-lock-watch-'));
  const script = watchedConsole(dir);
  let log = '';
  const watcher = spawn(process.execPath, ['--watch', script], {
    cwd: dir,
    env: { ...process.env, PROBE_DATA: dir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  watcher.stdout.on('data', (chunk) => { log += chunk; });
  watcher.stderr.on('data', (chunk) => { log += chunk; });
  const claimed = () => [...log.matchAll(/CLAIMED (\d+)/g)].map((match) => Number(match[1]));

  try {
    assert.ok(await waitFor(() => claimed().length >= 1), `the first child never claimed the folder:\n${log}`);
    const first = claimed()[0];
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'console.lock'), 'utf8')).pid, first);

    // What an edit does: the watcher ends this child and starts the next one.
    fs.appendFileSync(script, '\n// trigger a real source edit for node --watch\n');

    assert.ok(await waitFor(() => claimed().length >= 2, 15000), `the reload did not start a new child:\n${log}`);
    const second = claimed()[1];
    assert.notEqual(second, first, 'the reload should be a new process');
    assert.doesNotMatch(log, /REFUSED/, 'the new child was refused the folder its predecessor was killed out of');
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(dir, 'console.lock'), 'utf8')).pid,
      second,
      'the reloaded child does not own the folder'
    );
  } finally {
    await stopTree(watcher);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('a restarting console waits for a predecessor that is still letting go, and a live one is still refused', { timeout: 150000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'data-lock-handover-'));
  const script = path.join(dir, 'letting-go.mjs');
  fs.writeFileSync(script, `
import { claimDataFolder, releaseDataFolder } from ${JSON.stringify(MODULE)};
const dir = process.env.PROBE_DATA;
const claim = claimDataFolder(dir);
if (!claim.ok) {
  console.log('REFUSED by ' + claim.owner.pid);
  process.exit(1);
}
console.log('HOLDING ' + process.pid);
// Shutting down: the folder is released partway through, while the process lives on.
setTimeout(() => {
  console.log('RELEASED ' + releaseDataFolder(dir));
}, 800);
setInterval(() => {}, 1000);
`);
  let log = '';
  const holder = spawn(process.execPath, [script], {
    cwd: dir,
    env: { ...process.env, PROBE_DATA: dir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  holder.stdout.on('data', (chunk) => { log += chunk; });
  holder.stderr.on('data', (chunk) => { log += chunk; });

  try {
    assert.ok(await waitFor(() => /HOLDING/.test(log)), `the holder never claimed the folder:\n${log}`);

    // A console that does not wait is refused by the predecessor that is mid-release:
    // that is the case a reload used to hit, with no second chance.
    const impatient = claimDataFolder(dir, { waitMs: 0 });
    assert.equal(impatient.ok, false, 'the folder was free before the predecessor released it');
    assert.equal(impatient.owner.pid, holder.pid);

    const startedAt = Date.now();
    const claim = claimDataFolder(dir, { waitMs: 3000 });
    assert.equal(claim.ok, true, 'a console taking over from a predecessor that let go was refused');
    assert.ok(claim.waitedMs >= 500, `expected to wait for the release, waited ${claim.waitedMs}ms`);
    assert.ok(Date.now() - startedAt >= 500, 'returned before the predecessor released the folder');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'console.lock'), 'utf8')).pid, process.pid);
    releaseDataFolder(dir);
  } finally {
    await stopTree(holder);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }

  // Waiting is for a predecessor on its way out, not for a console that is using the folder.
  const held = fs.mkdtempSync(path.join(os.tmpdir(), 'data-lock-live-'));
  const script2 = path.join(held, 'still-holding.mjs');
  fs.writeFileSync(script2, `
import { claimDataFolder } from ${JSON.stringify(MODULE)};
const claim = claimDataFolder(process.env.PROBE_DATA);
console.log(claim.ok ? 'HOLDING ' + process.pid : 'REFUSED');
setInterval(() => {}, 1000);
`);
  let log2 = '';
  const live = spawn(process.execPath, [script2], {
    cwd: held,
    env: { ...process.env, PROBE_DATA: held },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  live.stdout.on('data', (chunk) => { log2 += chunk; });
  live.stderr.on('data', (chunk) => { log2 += chunk; });
  try {
    assert.ok(await waitFor(() => /HOLDING/.test(log2)), `the live console never claimed the folder:\n${log2}`);
    const refused = claimDataFolder(held, { waitMs: 800 });
    assert.equal(refused.ok, false, 'a waiting console took a folder from a console that is using it');
    assert.equal(refused.owner.pid, live.pid);
  } finally {
    await stopTree(live);
    fs.rmSync(held, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
