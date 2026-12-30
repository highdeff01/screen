import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const RETRYABLE = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY', 'EMFILE', 'ENFILE']);

/** Windows may keep a just-closed file handle briefly after a child exits. */
function deferTempTreeRemoval(target) {
  const script = `import fs from 'node:fs/promises'; const target = ${JSON.stringify(target)}; for (let i = 0; i < 80; i += 1) { try { await fs.rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); break; } catch { await new Promise((resolve) => setTimeout(resolve, 250)); } }`;
  try {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.once('error', () => {});
    child.unref();
  } catch {}
}

export async function removeTempTree(target, { attempts = 5, delayMs = 250 } = {}) {
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await fs.rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      return;
    } catch (error) {
      if (!RETRYABLE.has(error?.code)) throw error;
      lastError = error;
      await pause(delayMs);
    }
  }
  if (lastError) deferTempTreeRemoval(target);
}

export async function waitForEngineIdle(engine, { attempts = 500, delayMs = 20 } = {}) {
  if (typeof engine?.activeRunCount !== 'function') return;
  for (let attempt = 0; attempt < attempts && engine.activeRunCount() > 0; attempt += 1) await pause(delayMs);
}
