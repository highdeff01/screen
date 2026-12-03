import fs from 'node:fs';
import path from 'node:path';

// A console owns its data folder through this file. A second instance on the
// same database would overwrite the first one's saves, so it has to name the
// running console and stop instead of starting quietly.
const LOCK_NAME = 'console.lock';

export function lockPath(dataDir) {
  return path.join(dataDir, LOCK_NAME);
}

function readOwner(file) {
  try {
    const owner = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Number.isInteger(owner?.pid) && owner.pid > 0 ? owner : null;
  } catch {
    return null;
  }
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to someone else.
    return err?.code === 'EPERM';
  }
}

/** Write the owner record through a temp file, so a reader never sees half of it. */
function writeOwner(file, owner) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(owner, null, 2));
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    throw err;
  }
}

// A reloading console (`node --watch`, a supervisor restarting it) kills the
// previous child and starts the next one at once. On Windows that kill is a hard
// terminate, so the old child never runs its release: the new one has to wait out
// the moment when the dead owner's pid still looks alive, instead of refusing and
// ending a reload that should have gone through.
const RELOAD_POLL_MS = 50;

/** Block this thread briefly: claiming happens at boot, before anything is served. */
function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const until = Date.now() + ms;
    while (Date.now() < until) { /* keep polling the clock */ }
  }
}

/**
 * One look at the folder. { ok: true } means the lock is ours now; `replaced`
 * is the stale owner record that had to be cleared first, if there was one.
 */
function claimOnce(file, body) {
  let stale = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const fd = fs.openSync(file, 'wx');
      try {
        fs.writeFileSync(fd, JSON.stringify(body, null, 2));
      } finally {
        fs.closeSync(fd);
      }
      return { ok: true, replaced: stale };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      const owner = readOwner(file);
      if (owner && owner.pid !== process.pid && isRunning(owner.pid)) {
        return { ok: false, owner };
      }
      // Written by a console that exited, or unreadable: take it over, and
      // remember whose record it was so boot can say the lock was stale.
      stale = owner || stale || { pid: null };
      try {
        fs.rmSync(file, { force: true });
      } catch {}
    }
  }
  return { ok: false, owner: readOwner(file) };
}

/**
 * Take the data folder for this process, replacing a lock whose console is gone.
 * `waitMs` lets a restarted console wait for its predecessor to let go before it
 * gives up; a console that stays alive and keeps the folder is refused either way.
 * Returns { ok: true, waitedMs } when the folder is ours, or { ok: false, owner }
 * naming the console that already has it.
 */
export function claimDataFolder(dataDir, { port = null, waitMs = 0 } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = lockPath(dataDir);
  const body = { pid: process.pid, port, startedAt: new Date().toISOString() };
  const grace = Number.isFinite(waitMs) && waitMs > 0 ? waitMs : 0;
  const deadline = Date.now() + grace;
  let waitedMs = 0;
  for (;;) {
    const attempt = claimOnce(file, body);
    if (attempt.ok) return { ok: true, owner: body, waitedMs, replaced: attempt.replaced || null };
    const left = deadline - Date.now();
    if (left <= 0) return { ok: false, owner: attempt.owner };
    sleepSync(Math.min(RELOAD_POLL_MS, left));
    waitedMs = grace - Math.max(0, deadline - Date.now());
  }
}

/** Record the port that actually bound, for the console the folder belongs to. */
export function updateDataLock(dataDir, port) {
  const file = lockPath(dataDir);
  const owner = readOwner(file);
  if (owner?.pid !== process.pid) return false;
  writeOwner(file, { ...owner, port });
  return true;
}

/** Drop the lock, but only if this process still owns it. */
export function releaseDataFolder(dataDir) {
  const file = lockPath(dataDir);
  const owner = readOwner(file);
  if (owner && owner.pid !== process.pid) return false;
  try {
    fs.rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}
