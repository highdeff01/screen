import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { loopbackAvailable } from './support/loopback.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function tempApp() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'port-fallback-'));
  fs.mkdirSync(path.join(cwd, 'data'));
  fs.writeFileSync(path.join(cwd, 'data', 'db.json'), JSON.stringify({
    settings: {
      autoRecoverFailures: false,
      continuityAutoContinue: false,
      continuityEnabled: false,
      continuityFrameWatch: false,
      companionEnabled: false,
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

/**
 * Two consecutive free ports: the one a console is started on, and the one the
 * returned listener holds next to it. The listener binds exactly where the
 * console would — same address, same `EADDRINUSE` — so it stands in for the
 * second app bound to a consecutive port.
 */
async function consecutivePorts() {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const port = await freePort();
    const holder = net.createServer();
    try {
      await new Promise((resolve, reject) => {
        holder.once('error', reject);
        holder.listen(port + 1, '127.0.0.1', resolve);
      });
      return { port, holder };
    } catch {
      try {
        holder.close();
      } catch {
        // The failed listener was never bound.
      }
    }
  }
  throw new Error('no two consecutive ports were free');
}

function startConsole(cwd, port) {
  let output = '';
  const child = spawn(process.execPath, [path.resolve('server/index.js')], {
    cwd,
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // A marker line tells a test's own output from anything a console already
  // running in this folder prints (startup sweeps log to the same stream).
  let marked = '';
  const append = (chunk) => {
    output += chunk;
    marked += chunk;
  };
  child.stdout.on('data', append);
  child.stderr.on('data', append);
  return { child, read: () => output, readOwn: () => marked };
}

async function waitFor(fn, timeoutMs = 90000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const value = await fn();
    if (value) return value;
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

test('a console whose port and the next one are taken starts on the third port, once', { timeout: 180000 }, async (t) => {
  if (!(await loopbackAvailable(t))) return;
  const dirs = [tempApp(), tempApp()];
  const { port, holder } = await consecutivePorts();
  let first = null;
  let second = null;
  t.after(async () => {
    await new Promise((resolve) => holder.close(resolve));
    for (const console of [second, first]) {
      if (!console || console.child.exitCode !== null || console.child.signalCode !== null) continue;
      const exited = once(console.child, 'exit');
      console.child.kill();
      await exited;
    }
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  // The first console holds the port it wanted; the listener holds the port
  // right after it, so the two consecutive ports are taken.
  first = startConsole(dirs[0], port);
  assert.ok(await waitFor(() => healthy(port)), `nothing answered on ${port}:\n${first.read()}`);
  assert.ok(holder.listening, `the port after ${port} is not held`);

  // With both taken, the second console walks past both and starts on the
  // third one — and its listening startup runs exactly once.
  second = startConsole(dirs[1], port);
  const chosen = await waitFor(() => {
    const text = second.readOwn();
    if (!text.includes(`Port ${port + 1} is already in use — trying ${port + 2}`)) return 0;
    const match = text.match(/Sightline console running at http:\/\/127\.0\.0\.1:(\d+)/);
    return match && Number(match[1]);
  });
  assert.ok(chosen, `second console never started:\n${second.read()}`);
  assert.equal(chosen, port + 2, 'the console did not land on the third port');
  assert.match(second.readOwn(), new RegExp(`Port ${port} is already in use — trying ${port + 1}`));
  const started = second.readOwn().split('Sightline console running at http://').length - 1;
  assert.equal(started, 1, `the listening startup ran ${started} times, not once:\n${second.read()}`);
  assert.equal(
    fs.readFileSync(path.join(dirs[1], 'data', 'port'), 'utf8').trim(),
    String(port + 2),
    'the bound port was not recorded once, on the third port'
  );
  assert.ok(await waitFor(() => healthy(chosen), 60000), `second console did not answer on ${chosen}`);
  assert.ok(await healthy(port), 'the first console stopped answering on its port');
  assert.ok(holder.listening, 'the port after it was released');
});
