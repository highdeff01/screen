// The update loop: what the screens said, what the script does about it, and
// whether the last change helped.
//
// Each pass looks at the element list, works out which file is responsible for
// the element that needs attention, writes a suggestion into that file as a
// plain comment above the line it is about, saves it (a save always keeps a
// version), then checks the file again and says whether the suggestion landed
// where it should. Every suggestion records which earlier suggestions it builds
// on, so a second pass reads the first one instead of repeating it.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { elementBoard, elementChecks, readScreens } from './elements.js';
import { applyPatch, diagnoseOutput, jobView, listDir, projectCommands, proposeRepair, readJob, readWorkspaceFile, repairPlan, resolveWorkspace, runProjectCommand, writeWorkspaceFile } from './workbench.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DATA = path.resolve(process.env.SIGHTLINE_WORKBENCH_DATA || path.join(ROOT, 'data', 'workbench'));
const STATE_FILE = path.join(DATA, 'updates.json');
const MAX_SUGGESTIONS = 120;
const MAX_RUNS = 40;
const SCRIPT_EXT = /\.(js|mjs|cjs|ts|tsx|jsx|py|ps1|sh|bat|cmd|html|css)$/i;

const store = { suggestions: [], runs: [] };
let loaded = false;
const now = () => Date.now();
const uid = (prefix) => `${prefix}_${crypto.randomBytes(4).toString('hex')}`;
const clean = (value, limit = 400) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);

function ensure() {
  fs.mkdirSync(DATA, { recursive: true });
  if (loaded) return;
  loaded = true;
  try {
    const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (Array.isArray(saved.suggestions)) store.suggestions.push(...saved.suggestions.slice(-MAX_SUGGESTIONS));
    if (Array.isArray(saved.runs)) store.runs.push(...saved.runs.slice(-MAX_RUNS));
  } catch {
    /* a broken file must not stop the loop */
  }
}

function save() {
  ensure();
  const tmp = `${STATE_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, suggestions: store.suggestions, runs: store.runs }, null, 2));
  fs.renameSync(tmp, STATE_FILE);
}

/* ------------------------------------------------------------- choosing a file */

// The file the element is about: the one the screen named, else the file open
// in the workbench, else the program the lane is working on. With none of
// those the pass skips: a suggestion needs an owner it can be checked against.
// Never a target: this module, the console entry, and anything under data or bin.
// Reads and writes inside the workspace (root === ROOT) or, for a test, inside
// a fixture folder. Only the fixture path skips the versioned backup.
// The same rule applyPatch enforces: the search text must appear exactly once.
function applyAny(file, patch, root = ROOT) {
  if (root === ROOT) return applyPatch({ file, patch });
  const read = readAny(file, root);
  if (!read.ok) return { ok: false, error: read.error };
  const matches = String(read.content).split(patch.search).length - 1;
  if (matches === 0) return { ok: false, error: 'The patch no longer matches the file.' };
  if (matches > 1) return { ok: false, error: 'The patch matches more than once, so it was not applied.' };
  const saved = writeAny(file, String(read.content).replace(patch.search, String(patch.replace ?? '')), root, patch.why);
  return saved.ok ? { ...saved, ok: true } : saved;
}

function readAny(file, root) {
  if (root === ROOT) return readWorkspaceFile(file);
  try {
    return { ok: true, content: fs.readFileSync(path.join(root, file), 'utf8') };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

function writeAny(file, content, root, note) {
  if (root === ROOT) return writeWorkspaceFile({ path: file, content, note });
  try {
    fs.writeFileSync(path.join(root, file), content);
    return { ok: true, changed: true };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

const NOT_A_TARGET = /^(server[\\/](index|updates|elements)\.js|bin[\\/]|package\.json|data[\\/])/i;

function targetFile(element) {
  if (element?.file) {
    const resolved = resolveWorkspace(element.file);
    if (resolved) return resolved.rel;
    // The screen may show just the name: find it in the workspace.
    const base = path.basename(String(element.file));
    const found = findByBaseName(base);
    if (found) return found;
  }
  const open = lastOpened();
  if (open && !NOT_A_TARGET.test(open)) return open;
  // Nothing open and the screen named nothing: use the file that was saved
  // most recently, since that is what the work is about. This module is never
  // a candidate, and neither is anything else that would not compile or run.
  return recentFile();
}

// The file the program starts with: what the lane is actually running.
// The file worked on most recently: newest by mtime, skipping tests, docs and
// anything that must never be written into.
function recentFile() {
  const candidates = walk(ROOT)
    .filter((full) => SCRIPT_EXT.test(full) && !/[\\/](test|tests|docs|examples|node_modules)[\\/]/i.test(full))
    .map((full) => {
      const rel = path.relative(ROOT, full).split(path.sep).join('/');
      let at = 0;
      try { at = fs.statSync(full).mtimeMs; } catch { at = 0; }
      return { rel, at };
    })
    .filter((item) => !NOT_A_TARGET.test(item.rel))
    .sort((a, b) => b.at - a.at);
  return candidates[0]?.rel || '';
}

function entryFile() {
  for (const candidate of ['server/index.js', 'index.js', 'main.js', 'server.js', 'app.js', 'main.py', 'app.py']) {
    const resolved = resolveWorkspace(candidate);
    if (resolved && fs.existsSync(resolved.full)) return resolved.rel;
  }
  return '';
}

function walk(dir, depth = 0) {
  const out = [];
  if (depth > 3) return out;
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'data') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, depth + 1));
    else out.push(full);
  }
  return out;
}

function findByBaseName(base) {
  const wanted = String(base || '').toLowerCase();
  if (!wanted) return '';
  for (const full of walk(ROOT)) {
    if (path.basename(full).toLowerCase() === wanted) return path.relative(ROOT, full).split(path.sep).join('/');
  }
  return '';
}

function firstScript() {
  const candidates = walk(ROOT)
    .filter((full) => SCRIPT_EXT.test(full) && !/[\\/](test|docs|examples)[\\/]/i.test(full))
    .map((full) => ({ full, at: (() => { try { return fs.statSync(full).mtimeMs; } catch { return 0; } })() }))
    .sort((a, b) => b.at - a.at);
  return candidates[0] ? path.relative(ROOT, candidates[0].full).split(path.sep).join('/') : '';
}

// The file the workbench last opened, read from its own recent list.
function lastOpened() {
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(DATA, 'state.json'), 'utf8'));
    const file = saved?.lastFile || saved?.open || '';
    return file ? String(file) : '';
  } catch {
    return '';
  }
}

/* -------------------------------------------------------------- suggestions */

const COMMENT = {
  js: '//',
  ts: '//',
  mjs: '//',
  cjs: '//',
  tsx: '//',
  jsx: '//',
  py: '#',
  ps1: '#',
  sh: '#',
  bat: 'REM',
  cmd: 'REM',
  html: '<!--',
  css: '/*',
};

function commentStyle(file) {
  const ext = path.extname(file).replace('.', '').toLowerCase();
  return COMMENT[ext] || '//';
}

function markerFor(id) {
  return `sightline:${id}`;
}

// Where the suggestion goes: above the line that mentions the element, else at
// the top of the file under its first block of comments.
function placeFor(content, element) {
  const lines = String(content).split('\n');
  const needle = String(element?.label || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&').trim();
  if (needle && needle.length > 3) {
    const found = lines.findIndex((line) => new RegExp(needle, 'i').test(line));
    if (found >= 0) return found;
  }
  // After the first run of comment lines, so a file header stays on top.
  let index = 0;
  while (index < lines.length && /^\s*(\/\/|#|REM|<!--|\/\*|\*)/.test(lines[index])) index += 1;
  return index;
}

function writeSuggestion(file, element, suggestion, id, root = ROOT) {
  const read = readAny(file, root);
  if (!read?.ok) return { ok: false, error: read?.error || 'That file could not be read.' };
  const content = String(read.content ?? '');
  const marker = markerFor(id);
  if (content.includes(marker)) return { ok: true, skipped: true, reason: 'this suggestion is already in the file' };
  const style = commentStyle(file);
  const at = placeFor(content, element);
  const lines = content.split('\n');
  const body = [
    `${style} ${marker} — what the screen said: "${clean(element?.label || '', 120)}"`,
    `${style} ${clean(suggestion, 300)}`,
    `${style} (written by Sightline on ${new Date().toISOString().slice(0, 19).replace('T', ' ')}; delete these two lines when it is handled)`,
  ];
  if (style === '<!--') body.push('-->');
  lines.splice(at, 0, ...body);
  const saved = writeAny(file, lines.join('\n'), root, 'sightline suggestion');
  if (!saved.ok) return { ok: false, error: saved.error };
  return {
    ok: true,
    file,
    line: at + 1,
    changed: saved.changed,
    backup: saved.backup,
    verified: (() => {
      const after = readAny(file, root);
      return Boolean(after?.ok && String(after.content ?? '').includes(marker));
    })(),
  };
}

function crossReference(entry, all) {
  // What this suggestion builds on: earlier suggestions about the same element,
  // the same file, or the same kind of intent.
  const earlier = all.filter((item) => item.id !== entry.id && item.at <= entry.at);
  const sameElement = earlier.filter((item) => item.elementKey === entry.elementKey).slice(-2);
  const sameFile = earlier.filter((item) => item.file === entry.file && item.elementKey !== entry.elementKey).slice(-2);
  const sameIntent = earlier.filter((item) => item.intent === entry.intent && item.elementKey !== entry.elementKey).slice(-1);
  const refs = [...sameElement, ...sameFile, ...sameIntent];
  const seen = new Set();
  entry.refs = refs
    .filter((item) => (seen.has(item.id) ? false : seen.add(item.id)))
    .map((item) => ({ id: item.id, label: item.label, file: item.file, at: item.at, note: item.note }));
  entry.refsOf = {
    sameElement: sameElement.length,
    sameFile: sameFile.length,
    sameIntent: sameIntent.length,
  };
  return entry;
}

/* --------------------------------------------------------- test and retry */

const MAX_OUTPUT = 4000;

// A short, readable version of what the tests printed: the failure line first,
// then the tail, so a retry note says something a person can act on.
function failureNote(diagnosis, raw) {
  const first = clean(diagnosis?.firstFailure || '', 240);
  const kinds = (diagnosis?.findings || []).map((item) => clean(item.message, 120)).filter(Boolean).slice(0, 3);
  const tail = clean(String(raw || '').split(/\r?\n/).filter((line) => line.trim()).slice(-3).join(' '), 240);
  return [first, kinds.join('; '), tail].filter(Boolean).join(' — ') || 'the tests failed without a readable message';
}

// The test command this project offers, run through the workbench's own job
// runner (so it is the same command the Tests row runs, with the same output).
async function runTests({ timeoutMs = 600000 } = {}) {
  const commands = projectCommands('');
  const entry = (commands?.tests || [])[0];
  if (!entry) return { ok: false, error: 'This project offers no test command to run.' };
  const started = runProjectCommand({ project: commands.project || '', key: entry.key });
  if (!started.ok) return { ok: false, error: started.error || 'The test command did not start.' };
  if (!started.job?.id) return { ok: false, error: 'The test command produced no job to watch.' };
  const deadline = Date.now() + Math.max(60000, Number(timeoutMs) || 600000);
  for (;;) {
    // Re-read the job by id: jobView on the returned copy is a snapshot, and
    // its status never changes, so waiting on it never ends.
    const live = readJob(started.job.id);
    const view = live ? jobView(live) : jobView(started.job);
    // A job that is gone (the console restarted under us) is not a finished
    // test: report it as unknown instead of passing an empty output off as a
    // failure.
    if (!live) {
      return { ok: false, error: 'The test job disappeared before it finished (the console may have restarted).', jobId: started.job.id, unknown: true };
    }
    if (view.status !== 'running') {
      const output = String(view.output || '');
      const diagnosis = diagnoseOutput(output, { file: '' });
      return {
        ok: true,
        command: entry.label,
        durationMs: view.durationMs || 0,
        jobId: view.id,
        status: view.status,
        code: view.code,
        passed: view.status === 'done' && diagnosis.verdict !== 'needs-a-fix',
        diagnosis,
        plan: repairPlan(diagnosis),
        output: output.slice(-MAX_OUTPUT),
        tail: output.split(/\r?\n/).filter((line) => line.trim()).slice(-12).join('\n'),
      };
    }
    if (Date.now() > deadline) {
      return { ok: false, error: `The test command was still running after ${Math.round((Number(timeoutMs) || 600000) / 1000)}s; it was left running in the workbench.`, jobId: view.id, timeout: true };
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
}

// The unattended half: ask the model for one exact search/replace that should
// fix the failure, apply it through applyPatch (which keeps a version and
// refuses a match that is not exactly one place), then run the tests again.
// A patch that does not parse or does not match is never applied.
async function tryFix(file, retry, tests, root = ROOT) {
  const diagnosis = tests?.diagnosis || { findings: [], firstFailure: '' };
  const proposal = await proposeRepair({ file, diagnosis });
  if (!proposal?.ok) return { ok: false, error: proposal?.error || 'The model did not answer.', applied: false };
  if (!proposal.patch) return { ok: true, applied: false, why: proposal.why || 'The model would not propose a safe replacement.', model: proposal.model };
  const applied = applyAny(file, proposal.patch, root);
  if (!applied.ok) return { ok: false, applied: false, error: applied.error, why: proposal.patch.why, model: proposal.model };
  const after = await runTests();
  return {
    ok: true,
    applied: true,
    why: proposal.patch.why,
    model: proposal.model,
    backup: applied.backup || null,
    passed: Boolean(after.passed),
    status: after.status,
    note: after.passed ? 'the tests pass after the fix' : failureNote(after.diagnosis, after.output),
    secondRun: after.ok ? undefined : after.error,
  };
}

// After a write: run the tests, and if they fail, put the failure and the
// retry into the same file as a marked comment. The retry never edits code by
// itself — it says what to look at, next to the line the suggestion went above.
function writeRetry(file, run, tests, root = ROOT) {
  const read = readAny(file, root);
  if (!read?.ok) return { ok: false, error: read?.error || 'That file could not be read.' };
  const marker = markerFor(run.id);
  const content = String(read.content ?? '');
  if (content.includes(marker)) return { ok: true, skipped: true };
  const style = commentStyle(file);
  const lines = content.split('\n');
  const body = [
    `${style} ${marker} — the tests failed after the suggestion above`,
    `${style} ${clean(failureNote(tests.diagnosis, tests.output), 300)}`,
    ...(tests.plan || []).slice(0, 2).map((step) => `${style} try: ${clean(step.action, 40)} — ${clean(step.detail, 160)}`),
    `${style} (\`npm test\` attempt ${run.attempts}; this note does not change any code)`,
  ];
  if (style === '<!--') body.push('-->');
  const at = Math.min(lines.length, Math.max(0, (run.suggestions[0]?.line || 1) - 1));
  lines.splice(at, 0, ...body);
  const saved = writeAny(file, lines.join('\n'), root, 'sightline retry note');
  if (!saved.ok) return { ok: false, error: saved.error };
  const after = readAny(file, root);
  return { ok: true, line: at + 1, backup: saved.backup, verified: Boolean(after?.ok && String(after.content ?? '').includes(marker)) };
}

/* ------------------------------------------------------------------- passes */

let running = null;

// One pass over the screens: read them, take the elements that need attention,
// write a suggestion for each into the file responsible, and check it landed.
export async function updatePass({ write = false, limit = 4, frames = 12, test = false, attempts = 2, fix = false, board: given = null, root = ROOT } = {}) {
  ensure();
  const board = given || (await elementBoard({ limit: frames }));
  const checks = elementChecks(board);
  const items = (board.items || []).slice(0, Math.max(1, Math.min(20, limit)));
  const run = {
    id: uid('run'),
    at: now(),
    written: write,
    tested: test,
    fixing: Boolean(fix),
    fix: null,
    attempts: Math.max(1, Math.min(3, Number(attempts) || 2)),
    tests: null,
    retry: null,
    elements: items.length,
    suggestions: [],
    skipped: [],
    notes: [],
  };

  for (const element of items) {
    const file = targetFile(element);
    if (!file) {
      run.skipped.push({ element: element.label, why: 'no file to put it in' });
      continue;
    }
    const id = uid('sug');
    const elementKey = `${element.app}|${element.label.toLowerCase()}`;
    const previous = store.suggestions.filter((item) => item.elementKey === elementKey);
    const entry = {
      id,
      at: now(),
      elementKey,
      element: clean(element.label, 160),
      role: element.role,
      intent: element.intent,
      goal: element.goal,
      file,
      note: clean(element.suggestion, 300),
      frameId: element.frameId,
      repeatOf: previous.length ? previous[previous.length - 1].id : '',
    };
    if (!write) {
      run.suggestions.push({ ...entry, written: false, verified: null });
      continue;
    }
    const result = writeSuggestion(file, element, element.suggestion, id, root);
    run.suggestions.push({
      ...entry,
      written: Boolean(result.ok && result.changed),
      verified: result.verified ?? null,
      line: result.line || null,
      backup: result.backup || null,
      error: result.error || '',
    });
    if (result.ok) store.suggestions.push(crossReference({ ...entry, written: true }, store.suggestions));
    if (!result.ok) run.notes.push(`${file}: ${result.error}`);
  }

  // Test and retry: the suggestion is in the file, so the question is whether
  // the project still passes. A failure is written back next to the suggestion
  // as a retry note, and the tests are run once more after it.
  const changed = run.suggestions.filter((item) => item.written);
  if (test && write && changed.length) {
    const file = changed[0].file;
    run.tests = await runTests();
    if (run.tests.ok && !run.tests.passed) {
      run.retry = writeRetry(file, run, run.tests, root);
      if (run.retry.ok) {
        const again = await runTests();
        run.retry.secondAttempt = { passed: again.passed, status: again.status, note: failureNote(again.diagnosis, again.output) };
        run.retry.fixed = Boolean(again.passed);
      }
      if (fix && !run.retry?.fixed) {
        run.fix = await tryFix(file, run.retry || run, run.tests, root);
      } else if (fix) {
        run.fix = { ok: false, skipped: true, why: 'the retry note alone was enough' };
      }
    }
    if (!run.tests.ok) run.notes.push(`tests: ${run.tests.error}`);
  }

  // The checks that need a second look: a version saved after the screens were
  // read means the file moved on, so the next pass should read it again.
  run.checks = checks;
  run.verified = run.suggestions.filter((item) => item.verified === true).length;
  run.unverified = run.suggestions.filter((item) => item.written && item.verified === false).length;
  store.runs.push(run);
  if (store.runs.length > MAX_RUNS) store.runs.splice(0, store.runs.length - MAX_RUNS);
  if (store.suggestions.length > MAX_SUGGESTIONS) store.suggestions.splice(0, store.suggestions.length - MAX_SUGGESTIONS);
  save();
  return { ok: true, run, board };
}

// The loop the page starts: a pass every so often, writing only when told to.
export function startUpdateLoop({ everyMs = 60000, write = false } = {}) {
  ensure();
  if (running) return { ok: true, already: true, running };
  const state = { startedAt: now(), everyMs, write, passes: 0, lastAt: 0, lastError: '', timer: null, busy: false };
  const tick = async () => {
    if (state.busy) return;
    state.busy = true;
    try {
      const out = await updatePass({ write: state.write });
      state.passes += 1;
      state.lastAt = now();
      state.lastError = '';
      state.lastRun = out.run;
    } catch (error) {
      state.lastError = error.message;
    } finally {
      state.busy = false;
    }
  };
  state.timer = setInterval(tick, Math.max(15000, Number(everyMs) || 60000));
  state.timer.unref?.();
  running = state;
  tick();
  return { ok: true, running: viewOf(state) };
}

export function stopUpdateLoop() {
  if (!running) return { ok: true, stopped: false };
  clearInterval(running.timer);
  running = null;
  return { ok: true, stopped: true };
}

function viewOf(state) {
  return {
    running: Boolean(state),
    everyMs: state?.everyMs || 0,
    write: Boolean(state?.write),
    passes: state?.passes || 0,
    startedAt: state?.startedAt || 0,
    lastAt: state?.lastAt || 0,
    lastError: state?.lastError || '',
  };
}

/* -------------------------------------------------------------------- view */

export function updateState() {
  ensure();
  const latest = store.runs[store.runs.length - 1] || null;
  const suggestions = store.suggestions.slice(-40).reverse();
  return {
    ok: true,
    at: now(),
    loop: viewOf(running),
    runs: store.runs.slice(-10).reverse(),
    latest,
    suggestions,
    stats: {
      runs: store.runs.length,
      written: store.suggestions.length,
      verified: store.suggestions.filter((item) => item.verified === true).length,
      crossReferenced: store.suggestions.filter((item) => (item.refs || []).length > 0).length,
    },
  };
}

// A suggestion's own history: what it built on, and what was said after it.
export function suggestionTrace(id) {
  ensure();
  const entry = store.suggestions.find((item) => item.id === id);
  if (!entry) return { ok: false, error: 'No such suggestion.' };
  const after = store.suggestions.filter((item) => item.at > entry.at && item.elementKey === entry.elementKey).slice(0, 5);
  return { ok: true, suggestion: entry, builtOn: entry.refs || [], followedBy: after };
}

export function resetUpdates() {
  ensure();
  store.suggestions = [];
  store.runs = [];
  save();
  return { ok: true };
}
