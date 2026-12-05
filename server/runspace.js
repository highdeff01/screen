/**
 * One PowerShell for many probes.
 *
 * Every probe used to start powershell.exe and compile the desktop classes,
 * and a 400 ms poll paid that startup on every sample. This keeps one
 * PowerShell host alive in its own process, compiles the classes once, and
 * feeds it scripts over a named pipe: a sample pays only for the work it does.
 *
 * The host executes each script in the same session, so a sample must not
 * declare a C# type the prelude already declared. Scripts are queued and run
 * one at a time; a host that times out or exits is killed and the next call
 * starts a fresh one, and a host whose caller never arrives gives up after
 * thirty seconds instead of waiting forever. The write and the answer each
 * have their own deadline: a pipe that stalls before the host reads it must
 * not leave the caller waiting on the write callback forever.
 */
import net from 'node:net';
import { spawn } from 'node:child_process';

const IS_WINDOWS = process.platform === 'win32';
const PS = IS_WINDOWS ? 'powershell.exe' : 'pwsh';

// Length-prefixed blocks in both directions: a 4-byte little-endian length,
// then that many UTF-8 bytes. The host answers each block with
// { ok, out, err, ms } as one JSON line.
const HOST_SCRIPT = `
$ErrorActionPreference = 'Stop'
$pipe = New-Object System.IO.Pipes.NamedPipeServerStream($env:SIGHTLINE_RUNSPACE_PIPE, [System.IO.Pipes.PipeDirection]::InOut, 1, [System.IO.Pipes.PipeTransmissionMode]::Byte)
# A caller that never arrives must not leave this process waiting forever.
$connect = $pipe.WaitForConnectionAsync()
if (-not $connect.Wait(30000)) { exit 0 }
$enc = [System.Text.Encoding]::UTF8
function Read-Block([int]$count) {
  $buf = New-Object byte[] $count
  $read = 0
  while ($read -lt $count) {
    $n = $pipe.Read($buf, $read, $count - $read)
    if ($n -le 0) { return $null }
    $read += $n
  }
  return $buf
}
function Send-Block([string]$text) {
  $bytes = $enc.GetBytes($text)
  $len = [BitConverter]::GetBytes([int]$bytes.Length)
  $pipe.Write($len, 0, 4)
  $pipe.Write($bytes, 0, $bytes.Length)
  $pipe.Flush()
}
Send-Block 'ready'
while ($true) {
  $head = Read-Block 4
  if ($null -eq $head) { break }
  $bytes = Read-Block ([BitConverter]::ToInt32($head, 0))
  if ($null -eq $bytes) { break }
  $payload = $enc.GetString($bytes)
  $watch = [System.Diagnostics.Stopwatch]::StartNew()
  $ok = $true
  $out = ''
  $err = ''
  try {
    $out = [string](& ([scriptblock]::Create($payload)) | Out-String)
  } catch {
    $ok = $false
    $err = $_.Exception.Message
  }
  $watch.Stop()
  Send-Block ([pscustomobject]@{ ok = $ok; out = $out; err = $err; ms = $watch.ElapsedMilliseconds } | ConvertTo-Json -Compress)
}
`;

const state = {
  host: null,
  prelude: '',
  starts: 0,
  lastMs: null,
  lastError: null,
  // Test seams: the host is otherwise started by spawning PowerShell and
  // reached over a named pipe, which cannot run without a real desktop.
  spawn: null,
  connect: null,
};

let queue = Promise.resolve();

/**
 * Swap the process and pipe seams, or restore them with no argument. A test
 * can fake the host end to tell the protocol from PowerShell.
 */
export function setRunspaceSeams(seams = {}) {
  state.spawn = typeof seams.spawn === 'function' ? seams.spawn : null;
  state.connect = typeof seams.connect === 'function' ? seams.connect : null;
}

/**
 * What the host compiles when it starts, before it answers its first sample.
 * Set once at module load by the code that owns the desktop classes.
 */
export function setRunspacePrelude(text) {
  state.prelude = String(text || '');
}

function down(host, reason) {
  host.alive = false;
  if (state.host === host) state.host = null;
  if (host.reader) {
    const reader = host.reader;
    host.reader = null;
    clearTimeout(reader.timer);
    reader.reject(new Error(reason));
  }
  try {
    host.socket.destroy();
  } catch {
    // already gone
  }
  try {
    host.child.kill();
  } catch {
    // already gone
  }
}

function drain(host) {
  const reader = host.reader;
  if (!reader) return;
  const buf = host.buffer;
  if (buf.length < 4) return;
  const size = buf.readUInt32LE(0);
  if (buf.length < 4 + size) return;
  const text = buf.subarray(4, 4 + size).toString('utf8');
  host.buffer = buf.subarray(4 + size);
  host.reader = null;
  clearTimeout(reader.timer);
  reader.resolve(text);
}

function take(host, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (host.reader && host.reader.timer === timer) host.reader = null;
      reject(new Error(`the runspace host did not answer in ${timeoutMs} ms`));
    }, timeoutMs);
    host.reader = { resolve, reject, timer };
    drain(host);
  });
}

function connect(name, timeoutMs, child) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const attempt = () => {
      if (child.exitCode !== null || child.signalCode) return resolve(null);
      const socket = net.connect(`\\\\.\\pipe\\${name}`);
      socket.once('connect', () => resolve(socket));
      socket.once('error', () => {
        socket.destroy();
        if (Date.now() >= deadline) return resolve(null);
        setTimeout(attempt, 25);
      });
    };
    attempt();
  });
}

/**
 * Hand one framed script to the host without waiting forever. The write
 * callback runs only once the host drains the pipe, so a host that stalls
 * before reading it never calls back. This gives that write its own deadline
 * and lets onTimeout tear the host down when it expires; the answer that
 * follows gets its own deadline in take().
 */
export function writeFrame(socket, frame, timeoutMs, onTimeout) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        onTimeout?.();
      } catch {
        // The timeout reason below is the answer either way.
      }
      reject(new Error(`the runspace host did not accept its script in ${timeoutMs} ms`));
    }, timeoutMs);
    timer.unref?.();
    const done = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    };
    try {
      socket.write(frame, done);
    } catch (err) {
      done(err);
    }
  });
}

async function ask(host, script, timeoutMs) {
  const started = Date.now();
  const payload = Buffer.from(String(script), 'utf8');
  const frame = Buffer.alloc(4 + payload.length);
  frame.writeUInt32LE(payload.length, 0);
  payload.copy(frame, 4);
  await writeFrame(host.socket, frame, timeoutMs, () => {
    down(host, `the runspace host did not accept its script in ${timeoutMs} ms`);
  });
  const text = await take(host, timeoutMs);
  let reply = null;
  try {
    reply = JSON.parse(text);
  } catch {
    // answered with something else
  }
  if (!reply || typeof reply !== 'object') throw new Error('the runspace host answered with something else');
  return {
    ok: reply.ok === true,
    code: reply.ok === true ? 0 : 1,
    stdout: String(reply.out || '').trim(),
    stderr: String(reply.err || '').trim(),
    ms: Math.max(0, Math.round(Number(reply.ms) || Date.now() - started)),
  };
}

async function openHost(timeoutMs) {
  const launch = state.spawn || spawn;
  const link = state.connect || connect;
  if (!IS_WINDOWS && !state.spawn) throw new Error('the runspace host runs on Windows only');
  const name = `sightline-runspace-${process.pid}-${Date.now().toString(36)}`;
  const child = launch(
    PS,
    ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-Command', HOST_SCRIPT],
    {
      env: { ...process.env, SIGHTLINE_RUNSPACE_PIPE: name },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }
  );
  let tail = '';
  child.stderr.on('data', (chunk) => {
    tail = (tail + String(chunk)).slice(-4000);
  });
  const socket = await link(name, Math.min(timeoutMs, 15000), child);
  if (!socket) {
    child.kill();
    const reason = tail.trim().split(/\r?\n/).pop();
    throw new Error(`the runspace host did not answer${reason ? `: ${reason}` : ''}`);
  }
  const host = { child, socket, buffer: Buffer.alloc(0), reader: null, alive: true };
  socket.on('data', (chunk) => {
    host.buffer = Buffer.concat([host.buffer, chunk]);
    drain(host);
  });
  socket.on('close', () => down(host, 'the runspace host closed the pipe'));
  socket.on('error', () => down(host, 'the runspace host pipe failed'));
  child.on('exit', () => down(host, 'the runspace host exited'));
  // The host keeps the loop alive only while a caller is waiting; a caller that
  // gives up still gets its timeout and the next call starts a fresh host. The
  // pipes are handles too, so they are let go as well: a script that ends does
  // not wait on a host it will no longer use.
  socket.unref?.();
  child.unref?.();
  child.stdout?.unref?.();
  child.stderr?.unref?.();
  state.host = host;
  state.starts += 1;
  let hello;
  try {
    hello = await take(host, Math.min(timeoutMs, 15000));
  } catch (err) {
    // A host that never said ready is still tracked in state.host: leaving it
    // alive would make the next call reuse a host that cannot answer.
    down(host, String(err?.message || err));
    throw err;
  }
  if (hello !== 'ready') {
    down(host, 'the runspace host did not say ready');
    throw new Error('the runspace host did not say ready');
  }
  if (state.prelude) {
    const primed = await ask(host, state.prelude, Math.max(timeoutMs, 20000));
    if (!primed.ok) {
      down(host, 'the runspace host could not compile its classes');
      throw new Error(`the runspace host could not compile its classes: ${primed.stderr || primed.stdout}`);
    }
  }
  return host;
}

/**
 * Start the host and compile its classes now, instead of on the first sample.
 * The console calls this at boot: a start and compile costs about two seconds,
 * and the first ambient sample would otherwise miss a poll waiting for it.
 */
export async function warmRunspace(timeoutMs = 20000) {
  const started = Date.now();
  // A zero-length block is not sent: the host's own reader returns an empty
  // array as $null and closes the pipe. A harmless script costs nothing and
  // still makes the host compile its classes.
  const reply = await runInRunspace('$null', timeoutMs);
  return { ok: reply.ok, ms: Date.now() - started, error: reply.ok ? '' : reply.stderr || reply.stdout };
}

/**
 * Run one script in the long-lived host. Shape matches runPowerShell, so a
 * caller can switch paths without changing how it reads the answer.
 */
export function runInRunspace(script, timeoutMs = 20000) {
  const job = queue.then(async () => {
    const started = Date.now();
    let host = state.host;
    try {
      if (!host || !host.alive) host = await openHost(timeoutMs);
      const reply = await ask(host, script, timeoutMs);
      state.lastMs = Date.now() - started;
      return reply;
    } catch (err) {
      state.lastError = String(err?.message || err);
      if (host) down(host, state.lastError);
      state.lastMs = Date.now() - started;
      return { ok: false, code: -1, stdout: '', stderr: state.lastError, ms: Date.now() - started };
    }
  });
  queue = job.then(
    () => {},
    () => {}
  );
  return job;
}

export function runspaceState() {
  return {
    alive: Boolean(state.host?.alive),
    hostPid: state.host?.child?.pid || null,
    starts: state.starts,
    lastMs: state.lastMs,
    lastError: state.lastError,
  };
}

export function stopRunspace() {
  if (state.host) down(state.host, 'the runspace host was stopped');
}
