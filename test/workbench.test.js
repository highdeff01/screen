import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'sightline-workbench-'));
process.env.SIGHTLINE_WORKBENCH_DATA = DATA;

const FIXTURE = path.join(ROOT, 'test', `tmp-workbench-${process.pid}`);
const A = path.join(FIXTURE, 'proj-a');
const B = path.join(FIXTURE, 'proj-b');

function writeFixture() {
  fs.mkdirSync(path.join(A, 'src'), { recursive: true });
  fs.mkdirSync(path.join(B, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(A, 'package.json'),
    JSON.stringify({
      name: 'a',
      dependencies: { leftpad: '1.0.0' },
      scripts: { test: 'node -e "console.log(\'suite ran\')"', 'test:unit': 'node -e "console.log(\'unit ran\')"', dev: 'node src/a.js', lint: 'node -e "console.log(\'lint\')"' },
    })
  );
  fs.writeFileSync(path.join(A, 'src', 'a.js'), "console.log('a ran');\n");
  fs.writeFileSync(
    path.join(A, 'a.test.js'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('adds', () => { assert.equal(1 + 1, 2); });\n"
  );
  fs.writeFileSync(
    path.join(A, 'failing.test.js'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('adds', () => { assert.equal(1 + 1, 3); });\n"
  );
  fs.writeFileSync(path.join(B, 'package.json'), JSON.stringify({ name: 'b', dependencies: { leftpad: '1.0.0' } }));
  fs.writeFileSync(path.join(B, 'src', 'b.js'), "console.log('b ran');\n");
}

writeFixture();

const wb = await import('../server/workbench.js');
const relA = path.relative(ROOT, A).split(path.sep).join('/');
const relB = path.relative(ROOT, B).split(path.sep).join('/');

async function waitForJob(id, ms = 60000) {
  const started = Date.now();
  while (Date.now() - started < ms) {
    const current = wb.readJob(id);
    if (current.ok && current.job.status !== 'running') return current.job;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  return wb.readJob(id).job;
}

test.after(() => {
  fs.rmSync(FIXTURE, { recursive: true, force: true });
  fs.rmSync(DATA, { recursive: true, force: true });
});

test('paths outside the workspace, and ignored folders, are refused', () => {
  assert.equal(wb.resolveWorkspace('../secrets.txt'), null);
  assert.equal(wb.resolveWorkspace('node_modules/left-pad/index.js'), null);
  assert.equal(wb.resolveWorkspace('data/db.json'), null);
  assert.equal(wb.resolveWorkspace('/etc/passwd'), null, 'an absolute path is never a workspace path');
  assert.equal(wb.resolveWorkspace('C:\\Windows\\System32\\config'), null);
  assert.equal(wb.resolveWorkspace(''), null);
  const ok = wb.resolveWorkspace('package.json');
  assert.equal(ok.rel, 'package.json');
});

test('the root folder lists what is actually there', () => {
  const out = wb.listDir('');
  assert.equal(out.ok, true);
  const names = out.entries.map((entry) => entry.name);
  assert.ok(names.includes('server'));
  assert.ok(names.includes('public'));
  assert.ok(names.includes('package.json'));
  assert.ok(!names.includes('node_modules'));
});

test('a save keeps the previous version as a backup', () => {
  const file = `${relA}/src/a.js`;
  fs.writeFileSync(path.join(A, 'src', 'a.js'), "console.log('first');\n");
  const first = wb.writeWorkspaceFile({ path: file, content: "console.log('second');\n" });
  assert.equal(first.ok, true);
  assert.equal(first.changed, true);
  assert.ok(first.backup);
  const backup = wb.readBackup(path.basename(first.backup));
  assert.equal(backup.content, "console.log('first');\n");
  assert.equal(fs.readFileSync(path.join(A, 'src', 'a.js'), 'utf8'), "console.log('second');\n");

  const again = wb.writeWorkspaceFile({ path: file, content: "console.log('second');\n" });
  assert.equal(again.changed, false, 'an identical save writes nothing');
  assert.equal(again.backup, null);
});

test('a patch applies only when it matches exactly once', () => {
  const file = `${relA}/src/patch-me.js`;
  fs.writeFileSync(path.join(A, 'src', 'patch-me.js'), "alpha\nbeta\ngamma\n");
  const missing = wb.applyPatch({ file, patch: { search: 'delta', replace: 'x' } });
  assert.equal(missing.ok, false);
  const ambiguous = wb.applyPatch({ file, patch: { search: 'a\n', replace: 'x' } });
  assert.equal(ambiguous.ok, false);
  assert.match(ambiguous.error, /more than once/);
  const applied = wb.applyPatch({ file, patch: { search: 'beta', replace: 'BETA' } });
  assert.equal(applied.ok, true);
  assert.equal(fs.readFileSync(path.join(A, 'src', 'patch-me.js'), 'utf8'), "alpha\nBETA\ngamma\n");
});

test('a failed test is diagnosed from its own output', () => {
  const failed = wb.diagnoseOutput(
    ['✖ adds (1.2ms)', 'AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:', '  1 !== 3', '# fail 1'].join('\n'),
    { file: 'a.test.js' }
  );
  assert.equal(failed.verdict, 'needs-a-fix');
  assert.ok(failed.findings.some((finding) => finding.kind === 'assertion'));
  assert.ok(failed.findings.some((finding) => finding.kind === 'summary'));
  const plan = wb.repairPlan(failed);
  assert.ok(plan.some((step) => step.action === 'compare'));

  const missing = wb.diagnoseOutput("Error: Cannot find module 'leftpad'", { file: 'a.js' });
  assert.ok(missing.findings.some((finding) => finding.kind === 'missing-module'));
  assert.ok(wb.repairPlan(missing).some((step) => step.action === 'install'));

  const passing = wb.diagnoseOutput('✔ adds (1ms)\nℹ pass 1\nℹ fail 0');
  assert.equal(passing.verdict, 'looks-passing');
});

test('a program runs, its output is kept, and it can be stopped', async () => {
  const job = wb.startJob({ kind: 'custom', command: process.execPath, args: ['-e', 'console.log("hello from the workbench")'] });
  assert.equal(job.ok, true);
  const done = await wb.readJob(job.job.id) && await (await import('../server/workbench.js'));
  assert.ok(done);
  const finished = await new Promise((resolve) => {
    const check = setInterval(() => {
      const current = wb.readJob(job.job.id);
      if (current.ok && current.job.status !== 'running') {
        clearInterval(check);
        resolve(current.job);
      }
    }, 50);
    setTimeout(() => {
      clearInterval(check);
      resolve(wb.readJob(job.job.id).job);
    }, 10000);
  });
  assert.equal(finished.status, 'done');
  assert.equal(finished.code, 0);
  assert.match(finished.output, /hello from the workbench/);

  const long = wb.startJob({ kind: 'custom', command: process.execPath, args: ['-e', 'setTimeout(() => {}, 60000)'] });
  assert.equal(long.ok, true);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const stopped = wb.stopJob(long.job.id);
  assert.equal(stopped.ok, true);
  const after = await new Promise((resolve) => {
    const check = setInterval(() => {
      const current = wb.readJob(long.job.id);
      if (current.ok && current.job.status !== 'running') {
        clearInterval(check);
        resolve(current.job);
      }
    }, 50);
    setTimeout(() => {
      clearInterval(check);
      resolve(wb.readJob(long.job.id).job);
    }, 10000);
  });
  assert.equal(after.status, 'stopped');
});

test('a failing test file is read back with a diagnosis, and a passing one passes', { timeout: 90000 }, async () => {
  const failing = await wb.runTest({ file: `${relA}/failing.test.js` });
  assert.equal(failing.ok, true);
  assert.equal(failing.attempts[0].status, 'failed');
  assert.ok(failing.diagnosis, 'a failed run carries a diagnosis');
  assert.ok(failing.diagnosis.findings.length > 0);
  assert.equal(failing.repair.applied, false);

  const passing = await wb.runTest({ file: `${relA}/a.test.js`, advanced: true });
  assert.equal(passing.attempts[0].status, 'done');
  assert.ok(passing.advanced.checks.some((check) => check.name === 'syntax' && check.ok));
  assert.ok(passing.advanced.checks.some((check) => check.name === 'no-debug-output' && check.ok));
});

test('a project is scanned for what it can run', () => {
  const scan = wb.scanProject(relA);
  assert.equal(scan.ok, true);
  assert.equal(scan.project, relA);
  assert.ok(scan.tests.includes('a.test.js'));
  assert.ok(scan.deps.includes('leftpad'));
  assert.ok(scan.byExt['.js'] >= 2);
});

test('a project offers the test and preview commands it declares, and refuses the rest', { timeout: 90000 }, async () => {
  const out = wb.projectCommands(relA);
  assert.equal(out.ok, true);
  assert.equal(out.detected, 'package.json');
  assert.deepEqual(out.tests.map((entry) => entry.key).sort(), ['script:test', 'script:test:unit']);
  assert.deepEqual(out.previews.map((entry) => entry.key), ['script:dev']);
  assert.ok(!out.tests.some((entry) => entry.key === 'script:lint'), 'a lint script is neither a test nor a preview');

  const refused = wb.runProjectCommand({ project: relA, key: 'script:lint' });
  assert.equal(refused.ok, false, 'a key this project does not offer cannot be started');

  const started = wb.runProjectCommand({ project: relA, key: 'script:test' });
  assert.equal(started.ok, true, started.error);
  const finished = await waitForJob(started.job.id);
  assert.equal(finished.status, 'done', finished.output);
  assert.match(finished.output, /suite ran/);
  assert.equal(finished.project, relA, 'a run is attributed to the folder it was started for');

  const listed = wb.projectCommands(relA);
  assert.equal(listed.tests.find((entry) => entry.key === 'script:test').run.status, 'done');
});

test('a preview that would start this console is offered as a link, not a second copy', () => {
  const D = path.join(FIXTURE, 'proj-d');
  fs.mkdirSync(path.join(D, 'server'), { recursive: true });
  const entry = path.join(D, 'server', 'index.js');
  fs.writeFileSync(entry, "console.log('console running');\n");
  fs.writeFileSync(
    path.join(D, 'package.json'),
    JSON.stringify({ name: 'd', scripts: { start: 'node server/index.js', dev: 'node --watch server/index.js' } })
  );
  const relD = path.relative(ROOT, D).split(path.sep).join('/');

  wb.setConsoleEntryForTest(entry);
  wb.setConsoleOrigin('http://127.0.0.1:4317/');
  try {
    const offered = wb.projectCommands(relD);
    assert.equal(offered.ok, true, offered.error);
    const start = offered.previews.find((preview) => preview.key === 'script:start');
    assert.equal(start.console, true, 'npm run start runs the entry this console was started with');
    assert.equal(start.open, 'http://127.0.0.1:4317', 'the row opens this console instead of starting a second one');
    const dev = offered.previews.find((preview) => preview.key === 'script:dev');
    assert.equal(dev.console, true, 'npm run dev watches the same entry file');
    assert.ok(!wb.projectCommands(relA).previews[0].console, 'another project\u2019s preview is not this console');

    const refused = wb.runProjectCommand({ project: relD, key: 'script:start' });
    assert.equal(refused.ok, false);
    assert.equal(refused.already, true);
    assert.match(refused.error, /already running/);
    assert.equal(refused.job, undefined, 'no second console was started');
    assert.equal(wb.projectCommands(relD).previews.find((preview) => preview.key === 'script:start').run, null);
  } finally {
    wb.setConsoleEntryForTest('');
    wb.setConsoleOrigin('');
  }
});

test('a project without a manifest still offers commands, and a running one is reported once', { timeout: 90000 }, async () => {
  const C = path.join(FIXTURE, 'proj-c');
  fs.mkdirSync(C, { recursive: true });
  fs.writeFileSync(
    path.join(C, 'probe.test.js'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => { assert.equal(2 + 2, 4); });\n"
  );
  fs.writeFileSync(path.join(C, 'main.js'), "console.log('preview listening on http://127.0.0.1:5999');\nsetTimeout(() => {}, 30000);\n");
  const relC = path.relative(ROOT, C).split(path.sep).join('/');

  const out = wb.projectCommands(relC);
  assert.equal(out.ok, true, out.error);
  assert.equal(out.detected, 'files');
  assert.equal(out.tests[0].key, 'node:test');
  assert.equal(out.previews[0].key, 'node:main.js');

  const ran = wb.runProjectCommand({ project: relC, key: 'node:test' });
  assert.equal(ran.ok, true, ran.error);
  const tested = await waitForJob(ran.job.id);
  assert.equal(tested.status, 'done', tested.output);
  assert.match(tested.output, /pass 1|✔/);

  const first = wb.runProjectCommand({ project: relC, key: 'node:main.js' });
  assert.equal(first.ok, true, first.error);
  const second = wb.runProjectCommand({ project: relC, key: 'node:main.js' });
  assert.equal(second.ok, true);
  assert.equal(second.already, true, 'the same command is not started twice');
  assert.equal(second.job.id, first.job.id);

  // The preview says where it listens in its own output; the workbench reads
  // that address rather than guessing one.
  let preview = wb.readJob(first.job.id).job;
  for (let i = 0; i < 60 && !preview.url; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    preview = wb.readJob(first.job.id).job;
  }
  assert.equal(preview.url, 'http://127.0.0.1:5999', preview.output);
  assert.equal(preview.status, 'running');

  const listed = wb.projectCommands(relC);
  assert.equal(listed.previews[0].run.status, 'running');
  assert.equal(listed.previews[0].run.id, first.job.id);

  wb.stopJob(first.job.id);
  const stopped = await waitForJob(first.job.id);
  assert.equal(stopped.status, 'stopped');
});

test('a pipeline runs its steps in order and stops naming a failure', { timeout: 90000 }, async () => {
  fs.writeFileSync(path.join(A, 'src', 'a.js'), "console.log('a ran');\n");
  const built = wb.buildPipelinePlan({ project: relA, file: `${relA}/src/a.js`, goal: 'prove the project runs' });
  assert.equal(built.ok, true);
  assert.ok(built.pipeline.steps.length >= 2);
  assert.equal(built.pipeline.steps[0].key, 'syntax');
  const ran = await wb.runPipeline(built.pipeline.id);
  assert.equal(ran.ok, true);
  // The fixture holds one deliberately failing test: the pipeline must stop
  // there, name it, and skip the rest instead of reporting a green run.
  assert.equal(ran.pipeline.status, 'failed');
  const failingStep = ran.pipeline.steps.find((step) => step.status === 'failed');
  assert.ok(failingStep, JSON.stringify(ran.pipeline.steps.map((step) => [step.key, step.status])));
  assert.match(failingStep.label, /failing\.test\.js/);
  assert.ok(failingStep.detail.length > 0);
  assert.equal(ran.pipeline.steps.at(-1).status, 'skipped');
  assert.equal(ran.pipeline.steps[0].status, 'passed');
});

test('a message is read back as goals, expansion and open questions', () => {
  const out = wb.interpretRequest({ text: 'fix the export button in a.js and add a test', project: relA, file: `${relA}/src/a.js` });
  assert.equal(out.ok, true);
  assert.equal(out.source, 'local');
  assert.match(out.understanding, /a\.js/);
  assert.ok(out.goals.length >= 2);
  assert.ok(out.expansion.length >= 3);
  assert.ok(out.actions.includes('fix'));
  assert.ok(out.draft.includes('What I think you mean'));
});

test('two projects are compared, and a slot returns a combination plan', async () => {
  const compare = wb.compareProjects(relA, relB);
  assert.equal(compare.ok, true);
  assert.ok(compare.shared.deps.includes('leftpad'));
  assert.equal(compare.shared.sameLanguage, true);
  assert.ok(compare.score > 0);

  const run = await wb.runAgent('a', { projectA: relA, projectB: relB, goal: 'share one runner' });
  assert.equal(run.ok, true);
  assert.equal(run.agent.status, 'done');
  assert.ok(run.agent.result.plan.length >= 4);
  assert.ok(run.agent.result.plan.some((line) => /leftpad/.test(line)));
  assert.ok(run.agent.log.length >= 2);
  assert.equal(wb.agentView('b').status, 'idle', 'the other slot is untouched');
});

test('feedback is stored with the diagnosis of the run it refers to', async () => {
  const job = wb.startJob({ kind: 'custom', command: process.execPath, args: ['-e', 'process.exit(3)'] });
  const finished = await new Promise((resolve) => {
    const check = setInterval(() => {
      const current = wb.readJob(job.job.id);
      if (current.ok && current.job.status !== 'running') {
        clearInterval(check);
        resolve(current.job);
      }
    }, 50);
  });
  const out = wb.addFeedback({ text: 'it just stopped', file: `${relA}/src/a.js`, jobId: finished.id, mood: 'blocked' });
  assert.equal(out.ok, true);
  assert.ok(out.feedback.diagnosis);
  assert.equal(out.feedback.mood, 'blocked');
  assert.ok(wb.listFeedback().length >= 1);
});

test('a baseline turns a draft that drops a feature into a regression', async () => {
  const file = `${relA}/src/baseline.js`;
  fs.writeFileSync(path.join(A, 'src', 'baseline.js'), 'export function one() {}\nexport function two() {}\n');
  const baseline = wb.setBaseline({ file });
  assert.equal(baseline.ok, true);
  assert.equal(baseline.elements, 2);

  const draft = await wb.analyzeDraft({ file, content: 'export function one() {}\n' });
  assert.equal(draft.ok, true);
  assert.equal(draft.syntax.ok, true);
  assert.equal(draft.regression, true);
  assert.deepEqual(draft.compare.removed.map((element) => element.name), ['two']);

  const broken = await wb.analyzeDraft({ file, content: 'const = ;\n' });
  assert.equal(broken.syntax.ok, false, broken.syntax.detail);
  assert.ok(broken.syntax.detail.length > 0);
  assert.deepEqual(fs.readdirSync(path.join(DATA, 'drafts')), [], 'syntax checks remove their scratch files');
});

test('Python draft checks parse source without leaving bytecode', async () => {
  const draft = await wb.analyzeDraft({ file: `${relA}/src/draft.py`, content: 'def answer():\n    return 42\n' });
  assert.equal(draft.ok, true);
  assert.deepEqual(fs.readdirSync(path.join(DATA, 'drafts')), [], 'Python syntax checks remove their scratch files');
  assert.equal(fs.existsSync(path.join(A, 'src', '__pycache__')), false, 'Python syntax checks do not create bytecode beside project files');
});

test('versions are listed, compared, and can be restored', () => {
  const file = `${relA}/src/versioned.js`;
  const target = path.join(A, 'src', 'versioned.js');
  fs.writeFileSync(target, 'export const A = 1;\n');
  wb.setBaseline({ file });
  wb.writeWorkspaceFile({ path: file, content: 'export const A = 1;\nexport const B = 2;\n' });

  const versions = wb.fileVersions({ file });
  assert.equal(versions.ok, true);
  assert.ok(versions.versions.length >= 1, 'the earlier content is a version');
  const oldest = versions.versions.at(-1);
  const diff = wb.compareFileVersions({ file, from: oldest.name, to: 'current' });
  assert.equal(diff.ok, true);
  assert.ok(diff.elements.added.some((element) => element.name === 'B'));
  assert.ok(diff.lines.addedCount >= 1);

  const restored = wb.restoreVersion({ file, version: oldest.name });
  assert.equal(restored.ok, true);
  assert.equal(fs.readFileSync(target, 'utf8'), 'export const A = 1;\n');
  assert.ok(restored.backup, 'the replaced content is kept as its own backup');
});

test('a move rewrites the imports that pointed at the file', () => {
  fs.writeFileSync(path.join(A, 'src', 'util.js'), 'export const value = 7;\n');
  fs.writeFileSync(path.join(A, 'src', 'uses-util.js'), "import { value } from './util.js';\nconsole.log(value);\n");
  const out = wb.renameWithReferenceUpdate({ from: `${relA}/src/util.js`, to: `${relA}/lib/util.js` });
  assert.equal(out.ok, true, out.error);
  assert.equal(out.moved.to, `${relA}/lib/util.js`);
  assert.equal(out.updated.length, 1);
  assert.equal(out.updated[0].to, '../lib/util.js');
  assert.match(fs.readFileSync(path.join(A, 'src', 'uses-util.js'), 'utf8'), /\.\.\/lib\/util\.js/);
  assert.ok(fs.existsSync(path.join(A, 'lib', 'util.js')));
});

test('tasks are assembled from the project and continue until one fails', { timeout: 90000 }, async () => {
  const assembled = wb.assembleTasks({ project: relA, file: `${relA}/src/a.js`, request: 'make the export work' });
  assert.equal(assembled.ok, true);
  const keys = assembled.tasks.map((task) => task.key);
  assert.ok(keys.includes('syntax'));
  assert.ok(keys.some((key) => key.startsWith('test:')));
  assert.ok(keys.includes('request'));

  const ran = await wb.continueTasks({ project: relA, mode: 'pending' });
  assert.equal(ran.ok, true);
  assert.ok(ran.ran.length >= 1);
  assert.ok(ran.ran.some((item) => item.status === 'done'), JSON.stringify(ran.ran));
  assert.ok(ran.ran.some((item) => item.status === 'failed'), 'the deliberately failing test stops the run');
  const pendingLeft = wb.listTasks({ project: relA }).filter((task) => task.status === 'pending');
  assert.ok(pendingLeft.length > 0, 'tasks after the failure are left for a retry');
});

test('an app view is only offered for a tkinter file, and builds a real window', {
  skip: process.platform !== 'win32' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY && 'a GUI display is required',
}, async () => {
  const notTk = await wb.previewApp({ file: `${relA}/src/a.js` });
  assert.equal(notTk.ok, false);
  assert.match(notTk.error, /python/i);

  const script = path.join(A, 'tkapp.py');
  fs.writeFileSync(
    script,
    [
      'import tkinter as tk',
      'from tkinter import ttk',
      'root = tk.Tk()',
      'root.title("Probe")',
      'label = ttk.Label(root, text="Ready")',
      'label.pack()',
      'button = tk.Button(root, text="Start")',
      'button.pack()',
      'root.mainloop()',
    ].join('\n')
  );
  const preview = await wb.previewApp({ file: `${relA}/tkapp.py` });
  assert.equal(preview.ok, true, preview.error);
  assert.ok(preview.widgets.length >= 3, `root plus two widgets, got ${preview.widgets.length}: ${JSON.stringify(preview.errors)}`);
  assert.ok(preview.widgets.some((widget) => /Button/.test(widget.cls)));
  assert.ok(preview.widgets.some((widget) => /Label/.test(widget.cls) && (widget.text || '') === 'Ready'));
  assert.ok(preview.widgets.every((widget) => Number.isFinite(widget.ax) && Number.isFinite(widget.h)));
  assert.equal(preview.title, 'Probe');
});
