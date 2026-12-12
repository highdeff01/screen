/**
 * The runspace protocol, checked without a real PowerShell.
 *
 * The host is started by spawning PowerShell and reached over a named pipe, so
 * `setRunspaceSeams` lets this test supply both ends: a fake child and a fake
 * socket that speak the same length-prefixed framing. That keeps the checks on
 * the protocol itself: one warm host answers many scripts, a host that stops
 * answering is killed and the call fails, and the call after a dead host
 * starts a fresh one.
 */
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import {
  runInRunspace,
  runspaceState,
  setRunspaceSeams,
  stopRunspace,
  warmRunspace,
} from '../server/runspace.js';

after(() => {
  stopRunspace();
  setRunspaceSeams({});
});

beforeEach(() => {
  stopRunspace();
  setRunspaceSeams({});
});

/** One length-prefixed block, as the host sends it. */
function frameText(text) {
  const body = Buffer.from(text, 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  return Buffer.concat([head, body]);
}

class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.exitCode = null;
    this.signalCode = null;
    this.pid = 4200;
    this.killed = false;
    this.stderr = new EventEmitter();
    this.stdout = new EventEmitter();
    this.scripts = [];
  }

  kill() {
    if (this.killed) return;
    this.killed = true;
    this.exitCode = 0;
    this.emit('exit', 0, null);
  }

  unref() {}
}

class FakeSocket extends EventEmitter {
  constructor(runtime, child) {
    super();
    this.runtime = runtime;
    this.child = child;
    this.buffer = Buffer.alloc(0);
    this.destroyed = false;
  }

  write(frame, callback) {
    if (this.destroyed) {
      callback?.(new Error('the fake socket was destroyed'));
      return;
    }
    this.buffer = Buffer.concat([this.buffer, frame]);
    while (this.buffer.length >= 4) {
      const size = this.buffer.readUInt32LE(0);
      if (this.buffer.length < size + 4) break;
      const script = this.buffer.subarray(4, size + 4).toString('utf8');
      this.buffer = this.buffer.subarray(size + 4);
      this.runtime.receive(script, this);
    }
    queueMicrotask(() => callback?.(null));
  }

  push(text) {
    if (!this.destroyed) this.emit('data', frameText(text));
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit('close');
  }

  unref() {}
}

/**
 * A fake host: spawn() makes a child, connect() attaches its socket. `ready`
 * says whether it says ready; `stall` makes it accept a script and never
 * answer it. Every script it receives is recorded on its child.
 */
function fakeHost({ ready = true, stall = false, readyDelayMs = 0, compileMs = 0 } = {}) {
  const children = [];
  const runtime = {
    children,
    get starts() {
      return children.length;
    },
    get last() {
      return children[children.length - 1] || null;
    },
    spawn() {
      const child = new FakeChild();
      children.push(child);
      return child;
    },
    async connect(name, timeoutMs, child) {
      const socket = new FakeSocket(runtime, child);
      child.socket = socket;
      if (ready) setTimeout(() => socket.push('ready'), readyDelayMs);
      return socket;
    },
    receive(script, socket) {
      socket.child.scripts.push(script);
      if (stall) return;
      const reply = () => socket.push(JSON.stringify({ ok: true, out: `ran:${script}`, err: '', ms: 1 }));
      // The first script stands in for the compile the warm call pays: later
      // samples are warm and answer at once.
      if (compileMs > 0 && !socket.child.compiled) {
        socket.child.compiled = true;
        setTimeout(reply, compileMs);
        return;
      }
      reply();
    },
    /** Make the current host die, as a crashed PowerShell would. */
    crash() {
      const child = runtime.last;
      if (!child || child.exitCode !== null) return;
      child.exitCode = 1;
      child.emit('exit', 1, null);
    },
  };
  return runtime;
}

test('one warm host answers a full round trip and is reused', async () => {
  const host = fakeHost();
  setRunspaceSeams(host);
  const first = await runInRunspace("Write-Output 'hi'", 2000);
  assert.equal(first.ok, true, first.stderr);
  assert.equal(first.stdout, "ran:Write-Output 'hi'");
  assert.equal(first.stderr, '');
  const second = await runInRunspace("Write-Output 'again'", 2000);
  assert.equal(second.ok, true, second.stderr);
  assert.equal(second.stdout, "ran:Write-Output 'again'");
  assert.equal(host.starts, 1, 'the second call reused the warm host');
  assert.deepEqual(host.last.scripts, ["Write-Output 'hi'", "Write-Output 'again'"]);
  assert.equal(runspaceState().alive, true);
  assert.equal(runspaceState().hostPid, 4200);
});

test('a host that never answers is killed and its call fails', async () => {
  const host = fakeHost({ stall: true });
  setRunspaceSeams(host);
  const started = Date.now();
  const result = await runInRunspace("Write-Output 'slow'", 300);
  const elapsed = Date.now() - started;
  assert.equal(result.ok, false);
  assert.match(result.stderr, /did not answer in 300 ms/);
  assert.equal(host.starts, 1);
  assert.deepEqual(host.last.scripts, ["Write-Output 'slow'"]);
  assert.equal(host.last.killed, true, 'the stalled host was killed');
  assert.equal(runspaceState().alive, false);
  assert.match(runspaceState().lastError, /did not answer in 300 ms/);
  assert.ok(elapsed < 5000, `the call took ${elapsed} ms, expected a bounded wait`);
});

test('a host that never says ready fails the call', async () => {
  const host = fakeHost({ ready: false });
  setRunspaceSeams(host);
  const result = await runInRunspace("Write-Output 'hi'", 200);
  assert.equal(result.ok, false);
  assert.match(result.stderr, /did not answer in 200 ms/);
  assert.equal(host.starts, 1);
  assert.equal(runspaceState().alive, false);
});

test('warming the host once keeps the first sample fast', async () => {
  const host = fakeHost({ readyDelayMs: 200, compileMs: 200 });
  setRunspaceSeams(host);
  const warm = await warmRunspace(5000);
  assert.equal(warm.ok, true, warm.error);
  assert.equal(host.starts, 1);
  assert.ok(warm.ms >= 350, `the warm call took ${warm.ms} ms, expected the fake start and compile`);
  const started = Date.now();
  const first = await runInRunspace("Write-Output 'hi'", 2000);
  assert.equal(first.ok, true, first.stderr);
  assert.equal(first.stdout, "ran:Write-Output 'hi'");
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 150, `the first sample after warming took ${elapsed} ms`);
  assert.equal(host.starts, 1, 'the sample reused the warmed host');
});

test('the console warms the host before the ambient clock starts', () => {
  const source = fs.readFileSync(new URL('../server/index.js', import.meta.url), 'utf8');
  const listening = source.slice(source.indexOf('async function onListening()'), source.indexOf('function shutdown()'));
  assert.match(listening, /warmRunspace\(/, 'boot warms the runspace host');
  const warmAt = listening.indexOf('await warming');
  const ambientAt = listening.indexOf('startAmbient()');
  assert.ok(warmAt >= 0, 'boot waits for the warm host');
  assert.ok(warmAt < ambientAt, 'the ambient clock starts after the warm host is awaited');
});

test('the call after a dead host starts a fresh one', async () => {
  const host = fakeHost();
  setRunspaceSeams(host);
  const first = await runInRunspace("Write-Output 'one'", 2000);
  assert.equal(first.ok, true, first.stderr);
  assert.equal(host.starts, 1);

  // The host dies between calls: the state says so before the next call.
  host.crash();
  assert.equal(runspaceState().alive, false);
  assert.equal(host.last.killed, true);

  const second = await runInRunspace("Write-Output 'two'", 2000);
  assert.equal(second.ok, true, second.stderr);
  assert.equal(second.stdout, "ran:Write-Output 'two'");
  assert.equal(host.starts, 2, 'the next call started a fresh host');
  assert.deepEqual(host.children[0].scripts, ["Write-Output 'one'"]);
  assert.deepEqual(host.children[1].scripts, ["Write-Output 'two'"]);
  assert.equal(runspaceState().alive, true);
});
