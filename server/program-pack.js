/**
 * Program packs: a program turned into an application on disk.
 *
 * A workflow says what to do on this desktop; it is not something you can keep,
 * read or run outside Sightline. This module takes one program — its steps, plus
 * the knowledge the extraction board already gathered about the apps, files,
 * versions and facts around it — and writes a pack: a folder that stands alone.
 *
 *   pack.json     what the program is, what it needs, what it has learned
 *   app.mjs       the application: carries out the steps that need no desktop
 *                 itself, hands the rest to the console, prints the plan or the
 *                 pack as JSON
 *   README.md     the details: intent, apps and versions, steps, suggestions
 *   program.json  the replayable bundle: steps plus knowledge, no desktop code
 *   test.mjs      a real node:test suite for the pack
 *
 * Building is not the end of it. `buildAndTest` runs that test, `reviewTest`
 * reads the result and names one concrete fix, and a fix that is safe to apply
 * without guessing (naming a step after its own action and target) is applied,
 * the pack rebuilt and retested once. A program that cannot be packed says why
 * instead of failing mute.
 *
 * The folder is the product; the index (packs.json beside it) only remembers
 * where the packs are and what their last test said.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DATA = path.resolve(process.env.SIGHTLINE_WORKBENCH_DATA || path.join(ROOT, 'data', 'workbench'));
const PACKS = path.join(DATA, 'packs');
const INDEX = path.join(DATA, 'packs.json');

export const PACK_FILES = ['pack.json', 'app.mjs', 'README.md', 'program.json', 'test.mjs'];

const items = (box) => (Array.isArray(box?.items) ? box.items : []);
const text = (value, limit = 160) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);
const slug = (value) =>
  String(value || 'pack')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'pack';

function paramSummary(params = {}) {
  return Object.entries(params && typeof params === 'object' ? params : {})
    .filter(([, value]) => value !== '' && value !== null && value !== undefined && typeof value !== 'object')
    .slice(0, 3)
    .map(([key, value]) => `${key}: ${text(value, 60)}`)
    .join(' · ');
}

function stepLabel(step) {
  const type = text(step?.type, 40);
  const target = text(step?.params?.target || step?.params?.title || step?.params?.text || step?.params?.url || '', 60);
  return `${type ? type[0].toUpperCase() + type.slice(1) : 'Step'}${target ? ` · ${target}` : ''}`;
}

/**
 * Which steps the pack can carry out by itself.
 *
 * Only steps whose effect is local and deterministic qualify: a wait, a note, a
 * text file written under the run folder, and file checks. Anything that touches
 * the desktop, a window, the clipboard, the model or the console's own stores is
 * reported as skipped rather than faked.
 */
export function offlineKind(step = {}) {
  const type = String(step.type || '');
  const params = step.params && typeof step.params === 'object' ? step.params : {};
  if (type === 'wait') return 'wait';
  if (type === 'note') return 'note';
  if (type === 'writeTextFile') return 'write-file';
  if (type === 'expect' && params.kind === 'file') return 'expect-file';
  if (type === 'waitFor' && params.kind === 'file') return 'wait-file';
  return null;
}

function skipReason(step = {}) {
  if (!step.type) return 'has no action type, so nothing can carry it out';
  return `${step.type} needs the desktop or the console`;
}

/**
 * Read a program and the board into a pack, without touching the disk.
 *
 * Nothing here invents a step: the manifest carries exactly the steps the
 * program has, with the parameters the app needs to carry one out, and `issues`
 * names what would make the pack unusable so the review can say it before a
 * test fails on it.
 */
export function planPack({ workflow = {}, board = {}, now = new Date().toISOString() } = {}) {
  const steps = (Array.isArray(workflow.steps) ? workflow.steps : []).map((step, index) => {
    const params = step.params && typeof step.params === 'object' ? step.params : {};
    const offline = offlineKind({ type: step.type, params });
    return {
      n: index + 1,
      id: String(step.id || `step-${index + 1}`),
      type: text(step.type, 40),
      name: text(step.name, 120),
      detail: paramSummary(params),
      params,
      optional: Boolean(step.optional),
      offline: Boolean(offline),
      why: offline ? '' : skipReason({ type: step.type }),
    };
  });

  const sources = items(board.boxes?.sources);
  const applications = sources
    .filter((item) => item.kind === 'program')
    .slice(0, 8)
    .map((item) => ({ name: text(item.label, 80), detail: text(item.detail, 120) }));
  const filesAndPages = sources
    .filter((item) => item.kind !== 'program')
    .slice(0, 8)
    .map((item) => ({ name: text(item.label, 100), detail: text(item.detail, 120), kind: text(item.kind, 20) }));
  const versions = items(board.boxes?.versions)
    .slice(0, 8)
    .map((item) => ({ name: text(item.label, 100), detail: text(item.detail, 120) }));
  const knowledge = items(board.boxes?.knowledge)
    .slice(0, 8)
    .map((item) => ({ text: text(item.label, 140), detail: text(item.detail, 120) }));

  const issues = [];
  if (!steps.length) {
    issues.push({
      kind: 'no-steps',
      detail: 'The program has no steps, so there is nothing to pack yet.',
      fix: null,
    });
  }
  for (const step of steps) {
    if (!step.type) issues.push({ kind: 'untyped-step', step: step.n, detail: `Step ${step.n} has no action type.`, fix: null });
    if (!step.name) {
      issues.push({
        kind: 'unnamed-step',
        step: step.n,
        detail: `Step ${step.n} (${step.type || 'no type'}) has no name.`,
        fix: 'name the step after its action and target',
      });
    }
  }

  const suggestions = [];
  for (const fact of knowledge.slice(0, 3)) suggestions.push(`Noted while the program ran: ${fact.text}`);
  if (applications.length) {
    suggestions.push(`Pin the versions of ${applications.map((app) => app.name).join(', ')} — an upgrade is how a working pack stops working.`);
  }
  if (filesAndPages.length) suggestions.push(`Keep ${filesAndPages.map((item) => item.name).join(', ')} beside the pack; the steps refer to them.`);
  if (versions.length) suggestions.push(`The newest script version is ${versions[0].name} — compare the pack against it before shipping.`);
  if (steps.some((step) => step.optional)) suggestions.push('Optional steps are skipped when their control is missing; say so in the README so a reader knows what may not happen.');

  const manifest = {
    kind: 'program-pack',
    version: 2,
    id: `pack_${slug(workflow.id || workflow.name)}`,
    name: text(workflow.name, 120) || 'Untitled program',
    intent: text(workflow.description, 400),
    builtAt: now,
    program: {
      id: String(workflow.id || ''),
      name: text(workflow.name, 120),
      steps,
    },
    applications,
    sources: filesAndPages,
    versions,
    knowledge,
    suggestions,
    counts: {
      steps: steps.length,
      offline: steps.filter((step) => step.offline).length,
      live: steps.filter((step) => !step.offline).length,
    },
    files: PACK_FILES.slice(),
  };
  return { manifest, issues, suggestions, steps };
}

/** The workflow a pack was built from, so a retry needs no lookup. */
export function workflowFromPack(manifest = {}) {
  return {
    id: manifest.program?.id || manifest.id,
    name: manifest.name,
    description: manifest.intent,
    steps: (manifest.program?.steps || []).map((step) => ({ id: step.id, type: step.type, name: step.name })),
  };
}

/** The same workflow with every unnamed step named from its own action. */
export function namedWorkflow(workflow = {}) {
  return {
    ...workflow,
    steps: (Array.isArray(workflow.steps) ? workflow.steps : []).map((step, index) => ({
      ...step,
      name: step.name || stepLabel(step) || `Step ${index + 1}`,
    })),
  };
}

function renderApp(manifest) {
  const pack = JSON.stringify(manifest, null, 2).replace(/\r?\n/g, '\n');
  return (
    [
      '#!/usr/bin/env node',
      `// ${manifest.name} — built by Sightline from the program "${manifest.intent || manifest.name}".`,
      '//',
      '//   node app.mjs             the plan (same as --plan)',
      '//   node app.mjs --run       carry out the steps that need no desktop, no console',
      '//   node app.mjs --console   hand the whole program to the console',
      '//   node app.mjs --json      the pack as JSON',
      '//',
      '// $SIGHTLINE_URL is the console address for --console, default http://127.0.0.1:4317.',
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      "import process from 'node:process';",
      '',
      `const PACK = ${pack};`,
      "const BASE = (process.env.SIGHTLINE_URL || 'http://127.0.0.1:4317').replace(/\\/$/, '');",
      '',
      'function planText() {',
      '  const lines = [PACK.name, `intent: ${PACK.intent || "(none recorded)"}`, ""];',
      '  for (const step of PACK.program.steps) {',
      '    const detail = step.detail ? ` — ${step.detail}` : "";',
      '    const mode = step.offline ? " (offline)" : " (needs the desktop)";',
      '    lines.push(`${step.n}. ${step.name || step.type} [${step.type}]${mode}${detail}`);',
      '  }',
      '  if (PACK.applications.length) lines.push("", `apps: ${PACK.applications.map((app) => app.name).join(", ")}`);',
      '  lines.push("", `${PACK.counts.offline} of ${PACK.counts.steps} step(s) run without the console.`);',
      '  return lines.join("\\n");',
      '}',
      '',
      'function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }',
      '',
      '// Writes stay under out/ in the folder the app runs in; a path that climbs out is refused.',
      'function localName(value) {',
      '  const name = String(value || "").replace(/^[\\\\/]+/, "");',
      '  if (!name || name.split(/[\\\\/]+/).includes("..")) throw new Error(`refusing a path outside the run folder: ${value}`);',
      '  return name;',
      '}',
      '',
      'async function runStep(step) {',
      '  const p = step.params || {};',
      '  if (step.type === "wait") {',
      '    const ms = Math.max(0, Math.min(Number(p.ms === undefined ? 1000 : p.ms) || 0, 10000));',
      '    await sleep(ms);',
      '    return `waited ${ms} ms`;',
      '  }',
      '  if (step.type === "note") return `noted "${String(p.text || "")}"`;',
      '  if (step.type === "writeTextFile") {',
      '    const file = path.join(process.cwd(), "out", localName(p.path || p.filename || "text.txt"));',
      '    fs.mkdirSync(path.dirname(file), { recursive: true });',
      '    const body = p.text === undefined ? (p.content === undefined ? "" : p.content) : p.text;',
      '    fs.writeFileSync(file, String(body));',
      '    return `wrote ${path.relative(process.cwd(), file)}`;',
      '  }',
      '  if (step.type === "expect" && p.kind === "file") {',
      '    const file = String(p.value || "");',
      '    if (!file || !fs.existsSync(path.resolve(process.cwd(), file))) throw new Error(`expected file not found: ${file}`);',
      '    return `found ${file}`;',
      '  }',
      '  if (step.type === "waitFor" && p.kind === "file") {',
      '    const file = String(p.value || "");',
      '    const timeout = Math.min(Math.max(Number(p.timeoutMs === undefined ? (step.timeoutMs || 30000) : p.timeoutMs) || 30000, 100), 60000);',
      '    const until = Date.now() + timeout;',
      '    while (Date.now() < until) {',
      '      if (file && fs.existsSync(path.resolve(process.cwd(), file))) return `found ${file}`;',
      '      await sleep(250);',
      '    }',
      '    throw new Error(`timed out waiting for ${file}`);',
      '  }',
      '  throw new Error(`no offline handler for ${step.type}`);',
      '}',
      '',
      'async function runOffline() {',
      '  console.log(`${PACK.name} — offline run (no console)`);',
      '  let ran = 0;',
      '  let skipped = 0;',
      '  let failed = 0;',
      '  for (const step of PACK.program.steps) {',
      '    const label = `${step.n}. ${step.name || step.type} [${step.type}]`;',
      '    if (!step.offline) {',
      '      skipped += 1;',
      '      console.log(`${label} skipped — ${step.why || "needs the desktop or the console"}`);',
      '      continue;',
      '    }',
      '    try {',
      '      const detail = await runStep(step);',
      '      ran += 1;',
      '      console.log(`${label} ok — ${detail}`);',
      '    } catch (error) {',
      '      failed += 1;',
      '      console.log(`${label} FAILED — ${error.message}`);',
      '    }',
      '  }',
      '  console.log("");',
      '  console.log(`ran ${ran} step(s) offline · skipped ${skipped} that need the desktop or the console${failed ? ` · failed ${failed}` : ""}`);',
      '  if (skipped) console.log("To run the rest on this desktop: node app.mjs --console");',
      '  process.exitCode = failed ? 1 : 0;',
      '}',
      '',
      'async function run() {',
      '  const route = `${BASE}/api/workflows/${encodeURIComponent(PACK.program.id)}/runs`;',
      '  const started = await fetch(route, {',
      '    method: "POST",',
      '    headers: { "content-type": "application/json" },',
      '    body: JSON.stringify({ mode: "simulated", trigger: "pack" }),',
      '  }).then((response) => response.json().catch(() => ({})), (error) => ({ error: error.message }));',
      '  if (!started.run) {',
      '    console.error(`The console at ${BASE} did not start the program: ${started.error || "no run returned"}`);',
      '    process.exitCode = 1;',
      '    return;',
      '  }',
      '  const id = started.run.id;',
      '  console.log(`Started run ${id} in ${BASE}`);',
      '  const terminal = ["done", "passed", "failed", "needs-review", "needs_review", "cancelled", "blocked"];',
      '  const deadline = Date.now() + 120000;',
      '  while (Date.now() < deadline) {',
      '    await new Promise((resolve) => setTimeout(resolve, 700));',
      '    const out = await fetch(`${BASE}/api/runs/${encodeURIComponent(id)}`).then((response) => response.json().catch(() => ({})), () => ({}));',
      '    const run = out.run || {};',
      '    if (terminal.includes(run.status)) {',
      '      console.log(`Run ${id}: ${run.status}`);',
      '      process.exitCode = ["done", "passed"].includes(run.status) ? 0 : 1;',
      '      return;',
      '    }',
      '  }',
      '  console.error(`Run ${id} did not finish within two minutes.`);',
      '  process.exitCode = 1;',
      '}',
      '',
      "const mode = process.argv.slice(2).find((arg) => arg.startsWith('--')) || '--plan';",
      'if (mode === "--json") console.log(JSON.stringify(PACK, null, 2));',
      'else if (mode === "--run") runOffline();',
      'else if (mode === "--console") run();',
      'else if (mode === "--plan") console.log(planText());',
      'else {',
      '  console.error(`Unknown option ${mode}. Use --plan, --run, --console or --json.`);',
      '  process.exitCode = 2;',
      '}',
      '',
    ].join('\n')
  );
}

function renderReadme(manifest) {
  const lines = [];
  lines.push(`# ${manifest.name}`, '');
  lines.push(manifest.intent ? `**Intent:** ${manifest.intent}` : '**Intent:** not recorded in the program.');
  lines.push('', `Built ${manifest.builtAt} by Sightline from the program \`${manifest.program.id || manifest.id}\`.`, '');
  lines.push('## What it does', '');
  if (!manifest.program.steps.length) lines.push('_The program had no steps when this pack was built._');
  manifest.program.steps.forEach((step) => {
    const mode = step.offline ? 'offline' : 'needs the desktop';
    lines.push(`${step.n}. **${step.name || step.type}** \`${step.type}\` — ${mode}${step.detail ? ` · ${step.detail}` : ''}`);
  });
  const offlineSteps = manifest.program.steps.filter((step) => step.offline);
  const liveSteps = manifest.program.steps.filter((step) => !step.offline);
  lines.push('', '## What runs without the console', '');
  if (offlineSteps.length) {
    lines.push(
      '`node app.mjs --run` carries these out itself, on any machine with Node — no console, no desktop, no model:',
      ''
    );
    offlineSteps.forEach((step) => lines.push(`- ${step.n}. ${step.name || step.type}`));
    lines.push(
      '',
      'Waits are real. `writeTextFile` writes under `out/` beside where you run it, and file `expect`/`waitFor` read paths relative to that folder; a path that climbs out is refused.'
    );
  } else {
    lines.push('None of this program’s steps can run without the desktop, so `--run` carries out nothing and reports each step as skipped.');
  }
  if (liveSteps.length) {
    lines.push('', 'These need the desktop or the console, so `--run` reports them as skipped and `node app.mjs --console` hands the whole program to the console:', '');
    liveSteps.forEach((step) => lines.push(`- ${step.n}. ${step.name || step.type} \`${step.type}\``));
  }
  lines.push('', '## Applications and versions', '');
  if (manifest.applications.length) manifest.applications.forEach((app) => lines.push(`- **${app.name}**${app.detail ? ` — ${app.detail}` : ''}`));
  else lines.push('- None observed on screen yet.');
  if (manifest.versions.length) {
    lines.push('');
    manifest.versions.forEach((version) => lines.push(`- version: ${version.name}${version.detail ? ` — ${version.detail}` : ''}`));
  }
  if (manifest.sources.length) {
    lines.push('', '## Files and pages it uses', '');
    manifest.sources.forEach((source) => lines.push(`- ${source.name}${source.detail ? ` — ${source.detail}` : ''}`));
  }
  if (manifest.knowledge.length) {
    lines.push('', '## What was learned around it', '');
    manifest.knowledge.forEach((fact) => lines.push(`- ${fact.text}${fact.detail ? ` (${fact.detail})` : ''}`));
  }
  lines.push('', '## Suggestions', '');
  if (manifest.suggestions.length) manifest.suggestions.forEach((suggestion) => lines.push(`- ${suggestion}`));
  else lines.push('- Nothing to suggest yet.');
  lines.push(
    '',
    '## Run it',
    '',
    '```',
    'node app.mjs            # the plan',
    'node app.mjs --run      # carry out the offline steps, no console needed',
    'node app.mjs --console  # hand the whole program to the console at $SIGHTLINE_URL',
    'node --test test.mjs    # the pack test',
    '```',
    '',
    'The console address comes from `SIGHTLINE_URL` (default `http://127.0.0.1:4317`); `--run` never contacts it.',
    ''
  );
  return lines.join('\n');
}

function renderTest() {
  return (
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import fs from 'node:fs';",
      "import os from 'node:os';",
      "import path from 'node:path';",
      "import { execFileSync } from 'node:child_process';",
      "import { fileURLToPath } from 'node:url';",
      '',
      "const here = (name) => fileURLToPath(new URL(name, import.meta.url));",
      "const manifest = JSON.parse(fs.readFileSync(here('./pack.json'), 'utf8'));",
      '',
      "test('the manifest describes a program pack', () => {",
      "  assert.equal(manifest.kind, 'program-pack');",
      '  assert.ok(manifest.name, "has a name");',
      '  assert.ok(manifest.program && manifest.program.id, "remembers its program");',
      '});',
      '',
      "test('every step says what it does and is named', () => {",
      "  assert.ok(manifest.program.steps.length > 0, 'the program has steps');",
      '  for (const step of manifest.program.steps) {',
      '    assert.ok(step.type, `step ${step.n} has an action`);',
      '    assert.ok(step.name, `step ${step.n} is named`);',
      '  }',
      '});',
      '',
      "test('the app prints the plan the manifest describes', () => {",
      "  const out = execFileSync(process.execPath, [here('./app.mjs'), '--plan'], { encoding: 'utf8' });",
      "  const numbered = out.split('\\n').filter((line) => /^\\d+\\. /.test(line));",
      '  assert.equal(numbered.length, manifest.program.steps.length);',
      '});',
      '',
      "test('the app carries out the offline steps with no console running', () => {",
      '  const offline = manifest.program.steps.filter((step) => step.offline).length;',
      '  const live = manifest.program.steps.length - offline;',
      "  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-run-'));",
      '  try {',
      '    // A closed port: any attempt to reach a console would fail loudly.',
      "    const env = { ...process.env, SIGHTLINE_URL: 'http://127.0.0.1:1' };",
      "    const out = execFileSync(process.execPath, [here('./app.mjs'), '--run'], { cwd, encoding: 'utf8', env });",
      '    assert.match(out, /offline run \\(no console\\)/);',
      '    assert.ok(out.includes(`ran ${offline} step(s) offline`), `ran the ${offline} offline step(s)`);',
      '    assert.ok(out.includes(`skipped ${live}`), `reported ${live} skipped step(s)`);',
      "    assert.ok(!out.includes('Started run'), 'no console run was started');",
      '  } finally {',
      '    fs.rmSync(cwd, { recursive: true, force: true });',
      '  }',
      '});',
      '',
      "test('the README carries the name, the intent and the apps', () => {",
      "  const readme = fs.readFileSync(here('./README.md'), 'utf8');",
      "  assert.match(readme, /^# /m);",
      '  assert.ok(readme.includes(manifest.name));',
      '  for (const app of manifest.applications) assert.ok(readme.includes(app.name), `names ${app.name}`);',
      '});',
      '',
    ].join('\n')
  );
}

function writePackFiles(manifest) {
  const dir = path.join(PACKS, manifest.id);
  fs.mkdirSync(dir, { recursive: true });
  const bundle = {
    kind: 'sightline-program',
    version: 1,
    id: manifest.id,
    name: manifest.name,
    intent: manifest.intent,
    steps: manifest.program.steps,
    applications: manifest.applications,
    knowledge: manifest.knowledge,
  };
  fs.writeFileSync(path.join(dir, 'pack.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'app.mjs'), renderApp(manifest));
  fs.writeFileSync(path.join(dir, 'README.md'), renderReadme(manifest));
  fs.writeFileSync(path.join(dir, 'program.json'), `${JSON.stringify(bundle, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'test.mjs'), renderTest());
  return dir;
}

function readIndex() {
  try {
    const parsed = JSON.parse(fs.readFileSync(INDEX, 'utf8'));
    return Array.isArray(parsed.packs) ? parsed.packs : [];
  } catch {
    return [];
  }
}

function writeIndex(packs) {
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(INDEX, `${JSON.stringify({ packs }, null, 2)}\n`);
}

function saveRecord(record) {
  const packs = readIndex().filter((entry) => entry.id !== record.id);
  packs.unshift(record);
  writeIndex(packs.slice(0, 50));
  return record;
}

/** Write the pack folder for a program. The folder is the product. */
export function buildPack({ workflow = {}, board = {}, now = new Date().toISOString() } = {}) {
  const plan = planPack({ workflow, board, now });
  const dir = writePackFiles(plan.manifest);
  return { ...plan, dir };
}

/** Run the pack's own test with node's test runner. */
export function runPackTest(dir, { timeoutMs = 30000 } = {}) {
  // A console spawned under node's own test runner would otherwise hand the
  // child NODE_TEST_CONTEXT, and the child exits 0 without running a test. The
  // pack test has to run for real wherever this is called from.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return new Promise((resolve) => {
    const started = Date.now();
    execFile(
      process.execPath,
      ['--test', 'test.mjs'],
      { cwd: dir, env, timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          code: error ? (typeof error.code === 'number' ? error.code : null) : 0,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          durationMs: Date.now() - started,
          error: error ? error.message : null,
        });
      }
    );
  });
}

/**
 * Read a test result into one verdict and one fix.
 *
 * A fix is only offered when applying it cannot invent behaviour: naming a step
 * after the action it already is, or rebuilding from the program. A program with
 * no steps gets no fix, only the reason.
 */
export function reviewTest({ issues = [], test } = {}) {
  if (test?.ok) return { ok: true, verdict: 'passed', findings: [], fix: null, why: '' };
  const output = String(test?.stderr || '') + String(test?.stdout || '');
  const findings = output
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /not ok|AssertionError|Error|expected|actual/.test(line))
    .slice(0, 4);
  if (test?.error && !findings.length) findings.push(test.error);
  const noSteps = issues.find((issue) => issue.kind === 'no-steps');
  if (noSteps) {
    return {
      ok: false,
      verdict: 'blocked',
      findings: [noSteps.detail, ...findings].slice(0, 5),
      fix: null,
      why: 'A program with no steps has nothing to build. Add steps in the Builder, then build the pack again.',
    };
  }
  const unnamed = issues.filter((issue) => issue.kind === 'unnamed-step');
  if (unnamed.length) {
    return {
      ok: false,
      verdict: 'failed',
      findings,
      fix: {
        kind: 'name-steps',
        steps: unnamed.map((issue) => issue.step),
        detail: `Name step ${unnamed.map((issue) => issue.step).join(', ')} from its own action and target, then rebuild.`,
      },
      why: '',
    };
  }
  return {
    ok: false,
    verdict: 'failed',
    findings,
    fix: { kind: 'rebuild', detail: 'Rebuild the pack from the program and run its test again.' },
    why: '',
  };
}

function attemptSummary(test, review) {
  return {
    ok: Boolean(test?.ok),
    code: test?.code ?? null,
    durationMs: test?.durationMs ?? null,
    verdict: review?.verdict || (test?.ok ? 'passed' : 'failed'),
    findings: review?.findings || [],
    fix: review?.fix || null,
    why: review?.why || '',
    at: new Date().toISOString(),
  };
}

function packView(record) {
  const test = record.test || null;
  const output = test ? `${String(test.stdout || '')}\n${String(test.stderr || '')}`.trim() : '';
  return {
    id: record.id,
    name: record.name,
    intent: record.intent,
    programId: record.programId,
    status: record.status,
    builtAt: record.builtAt,
    retried: Boolean(record.retried),
    steps: record.manifest?.program?.steps?.length || 0,
    files: record.files || PACK_FILES,
    dir: record.dir,
    test: test ? { ok: Boolean(test.ok), code: test.code, durationMs: test.durationMs, output: output.split('\n').slice(-24).join('\n') } : null,
    review: record.review || null,
    attempts: record.attempts || [],
    suggestions: record.manifest?.suggestions || [],
    applications: record.manifest?.applications || [],
    manifest: record.manifest || null,
  };
}

/**
 * Build, test, review, and retry once when the review names a safe fix.
 *
 * The pack id is derived from the program, so rebuilding a program updates the
 * same folder instead of leaving the old pack beside the new one.
 */
export async function buildAndTest({ workflow = {}, board = {}, now = new Date().toISOString() } = {}) {
  const attempts = [];
  let built = buildPack({ workflow, board, now });
  let test = await runPackTest(built.dir);
  let review = reviewTest({ issues: built.issues, test });
  attempts.push(attemptSummary(test, review));
  let retried = false;

  if (!review.ok && review.fix) {
    retried = true;
    const source = review.fix.kind === 'name-steps' ? namedWorkflow(workflow) : workflow;
    built = buildPack({ workflow: source, board, now });
    test = await runPackTest(built.dir);
    review = reviewTest({ issues: built.issues, test });
    attempts.push(attemptSummary(test, review));
  }

  const record = {
    id: built.manifest.id,
    name: built.manifest.name,
    intent: built.manifest.intent,
    programId: built.manifest.program.id,
    builtAt: built.manifest.builtAt,
    dir: built.dir,
    files: PACK_FILES.slice(),
    status: review.ok ? 'passed' : 'failed',
    manifest: built.manifest,
    test,
    review,
    attempts,
    retried,
  };
  saveRecord(record);
  return packView(record);
}

export function getPack(id) {
  const record = readIndex().find((entry) => entry.id === String(id));
  return record ? packView(record) : null;
}

export function listPacks() {
  return readIndex().map(packView);
}

/** Rebuild a pack from its own recorded program and test it again. */
export async function retryPack(id, { board = {}, now = new Date().toISOString() } = {}) {
  const record = readIndex().find((entry) => entry.id === String(id));
  if (!record) return null;
  return buildAndTest({ workflow: workflowFromPack(record.manifest), board, now });
}

/** Test an existing pack again, without rebuilding it. */
export async function testPackFile(id) {
  const record = readIndex().find((entry) => entry.id === String(id));
  if (!record) return null;
  const test = await runPackTest(record.dir);
  const review = reviewTest({ issues: [], test });
  const updated = { ...record, test, review, status: review.ok ? 'passed' : 'failed', attempts: [...(record.attempts || []), attemptSummary(test, review)] };
  saveRecord(updated);
  return packView(updated);
}

/** One of the pack's own files, never a path outside it. */
export function readPackFile(id, name) {
  const record = readIndex().find((entry) => entry.id === String(id));
  if (!record) return null;
  const file = String(name || '');
  if (!PACK_FILES.includes(file)) return null;
  try {
    return fs.readFileSync(path.join(record.dir, file), 'utf8').slice(0, 200000);
  } catch {
    return null;
  }
}
