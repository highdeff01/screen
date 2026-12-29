// Workbench client. Files, runs, tests and the two grouping slots, all over
// /api/workbench. The page never edits anything the server has not backed up.

const $ = (selector) => document.querySelector(selector);
const VIEW_KEY = 'sightline-workbench-view';
const TAB_KEY = 'sightline-workbench-tab';

function readView() {
  try {
    const saved = JSON.parse(localStorage.getItem(VIEW_KEY) || '{}');
    return saved && typeof saved === 'object' ? saved : {};
  } catch {
    return {};
  }
}

function saveView(patch = {}) {
  try {
    localStorage.setItem(VIEW_KEY, JSON.stringify({ ...readView(), ...patch }));
  } catch {
    /* the current page remains usable when storage is unavailable */
  }
}

const el = {
  projectSelect: $('#project-select'),
  files: $('#files'),
  crumbs: $('#crumbs'),
  backups: $('#backups'),
  editor: $('#editor'),
  fileTitle: $('#file-title'),
  fileMeta: $('#file-meta'),
  dirty: $('#dirty-state'),
  caret: $('#caret'),
  console: $('#console'),
  consoleHint: $('#console-hint'),
  consoleStatus: $('#console-status'),
  toast: $('#toast'),
  reportCard: $('#report-card'),
  report: $('#report'),
  reportHint: $('#report-hint'),
  interpretation: $('#interpretation'),
  pipelines: $('#pipelines'),
  commandsTests: $('#commands-tests'),
  commandsPreviews: $('#commands-previews'),
  commandsSource: $('#commands-source'),
  packList: $('#pack-list'),
  packProgram: $('#pack-program'),
  packOutput: $('#pack-output'),
  agents: $('#agents'),
  feedback: $('#feedback'),
  jobPill: $('#job-pill'),
  jobPillLabel: $('#job-pill-label'),
  runtime: $('#runtime-pill'),
};

const ui = {
  project: '',
  path: '',
  file: null,
  dirty: false,
  jobId: null,
  stream: null,
  lastJob: null,
  interpretation: null,
  state: null,
  loading: false,
  analysis: null,
  graph: null,
  versions: null,
  tasks: [],
  commands: null,
  commandTimer: null,
  activePack: null,
  analyzeToken: 0,
  liveTimer: null,
};

let activeSimulationId = '';

/* -------------------------------------------------------------------- api */

// Shared with the Film tab, which is a module of its own.
export { $, api, toast, ui };

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { 'content-type': 'application/json' },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = { ok: false, error: `HTTP ${response.status}` };
  }
  if (!response.ok || data?.ok === false) throw new Error(data?.error || `HTTP ${response.status}`);
  return data;
}

let toastTimer = null;
function toast(message, kind = 'ok') {
  el.toast.textContent = message;
  el.toast.dataset.kind = kind;
  el.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.toast.hidden = true;
  }, 4200);
}

const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const time = (at) => (at ? new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '—');
const bytes = (size) => (size > 1024 * 1024 ? `${(size / 1048576).toFixed(1)} MB` : size > 1024 ? `${Math.round(size / 1024)} KB` : `${size} B`);

function isTestFile(path) {
  return /\.(test|spec)\.(js|mjs|cjs)$/i.test(path) || /(^|\/)(test_|.*_test)\.py$/i.test(path);
}

function runKind(path) {
  if (/\.py$/i.test(path)) return 'python';
  if (/\.(js|mjs|cjs)$/i.test(path)) return 'node';
  if (/\.ps1$/i.test(path)) return 'powershell';
  if (/\.(html?)$/i.test(path)) return 'html';
  if (/\.(cmd|bat)$/i.test(path)) return 'bat';
  if (/\.sh$/i.test(path)) return 'shell';
  return '';
}

// A disabled Run with no reason reads as broken; say what would run and why
// nothing can.
function runHint(path, kind) {
  if (!path) return 'Open a file to run it.';
  if (kind === 'html') return 'Run opens this page in your browser.';
  if (kind === 'bat') return 'Run executes this batch file.';
  if (kind === 'shell') return 'Run executes this script with bash.';
  if (kind) return `Run executes this file with ${kind}.`;
  const ext = (path.match(/\.[^.\/]+$/) || ['.file'])[0];
  return `Nothing to run for ${ext} files — use Test, Guard or Guard's baseline instead.`;
}

/* ------------------------------------------------------------------- boot */

async function boot() {
  const savedView = readView();
  const requestedProject = new URLSearchParams(location.search).get('project');
  const savedTab = (() => {
    try { return localStorage.getItem(TAB_KEY) || ''; } catch { return ''; }
  })();
  try {
    const state = await api('/api/workbench');
    ui.state = state;
    ui.watches = state.watches || [];
    el.runtime.textContent = state.python.includes('.venv') ? 'python .venv' : 'python system';
    el.runtime.title = state.python;
    renderProjects(state);
    renderBackups(state.backups);
    renderPipelines(state.pipelines);
    renderAgents(state.agents);
    renderFeedback(state.feedback);
    renderTasks(state.tasks || []);
    el.jobPillLabel.textContent = state.jobs?.length ? `${state.jobs.length} recent run(s)` : 'no run';
    const first = state.projects[0]?.path ?? '';
    if (!ui.project) ui.project = requestedProject ?? savedView.project ?? first;
    el.projectSelect.value = ui.project;
    await loadDir(ui.project);
    const restoreFile = !requestedProject || requestedProject === savedView.project ? savedView.path : '';
    const projectPrefix = ui.project ? `${ui.project}/` : '';
    if (restoreFile && restoreFile.startsWith(projectPrefix)) {
      await openFile(restoreFile);
    }
    if (savedTab) [...document.querySelectorAll('.tab')].find((tab) => tab.dataset.tab === savedTab)?.click();
    const latestJob = (state.jobs || []).find((job) => job.project === ui.project) || null;
    if (latestJob) {
      setJobState(latestJob);
      if (latestJob.status === 'running') streamJob(latestJob.id);
      else el.console.textContent = latestJob.output || '';
    }
    syncWatch();
    if (state.watches?.length) toast(`Watching ${state.watches.map((watch) => watch.project || 'the root').join(', ')}`);
    loadSimulations();
  } catch (error) {
    toast(`Workbench unavailable: ${error.message}`, 'bad');
  }
}

// The switch shows what the server is really watching for the folder in view,
// so switching folders (or a restart) cannot leave it showing the wrong thing.
function syncWatch() {
  const box = $('#watch-toggle');
  if (box) box.checked = (ui.watches || []).some((watch) => (watch?.project || '') === (ui.project || ''));
}

function renderProjects(state) {
  const projects = state.projects?.length ? state.projects : [{ name: '(repository root)', path: '' }];
  el.projectSelect.innerHTML = projects
    .map((project) => `<option value="${esc(project.path)}">${esc(project.name)}${project.entries ? ` · ${project.entries}` : ''}</option>`)
    .join('');
  const agentA = $('#agent-a');
  const agentB = $('#agent-b');
  const options = projects.map((project) => `<option value="${esc(project.path)}">${esc(project.name)}</option>`).join('');
  if (agentA) agentA.innerHTML = options;
  if (agentB) {
    agentB.innerHTML = options;
    agentB.selectedIndex = Math.min(1, projects.length - 1);
  }
}

/* ------------------------------------------------------------------- tree */

async function loadDir(path) {
  try {
    const out = await api(`/api/workbench/dir?path=${encodeURIComponent(path || '')}`);
    ui.project = path || '';
    saveView({ project: ui.project });
    renderCrumbs(out);
    el.files.innerHTML = out.entries.length
      ? out.entries
          .map(
            (entry) => `<div class="file-row ${entry.type}" data-path="${esc(entry.path)}" data-type="${entry.type}" title="${esc(entry.path)}">
              <span class="glyph">${entry.type === 'dir' ? '▸' : '·'}</span>
              <span class="name">${esc(entry.name)}</span>
              ${entry.type === 'file' ? `<span class="size">${bytes(entry.size)}</span>` : ''}
            </div>`
          )
          .join('')
      : `<p class="empty-note">This folder is empty or only holds ignored directories.</p>`;
  } catch (error) {
    toast(error.message, 'bad');
  }
}

function renderCrumbs(out) {
  const parts = (out.path || '').split('/').filter(Boolean);
  const buttons = [`<button data-crumb="">root</button>`];
  parts.forEach((part, index) => {
    buttons.push('›', `<button data-crumb="${esc(parts.slice(0, index + 1).join('/'))}">${esc(part)}</button>`);
  });
  if (out.parent) buttons.push('›', `<button data-crumb="${esc(out.parent)}">↑ up</button>`);
  el.crumbs.innerHTML = buttons.join(' ');
}

el.crumbs.addEventListener('click', (event) => {
  const button = event.target.closest('[data-crumb]');
  if (button) loadDir(button.dataset.crumb);
});

el.files.addEventListener('click', (event) => {
  const row = event.target.closest('.file-row');
  if (!row) return;
  if (row.dataset.type === 'dir') return loadDir(row.dataset.path);
  openFile(row.dataset.path);
});

el.projectSelect.addEventListener('change', (event) => {
  ui.project = event.target.value;
  loadDir(ui.project);
  activeSimulationId = '';
  loadSimulations();
  syncWatch();
  if (commandsVisible()) loadCommands();
});

/* ------------------------------------------------------------------- file */

async function openFile(path) {
  if (ui.dirty && !window.confirm('This file has unsaved edits. Discard them?')) return;
  try {
    const out = await api(`/api/workbench/file?path=${encodeURIComponent(path)}`);
    ui.file = out;
    ui.path = out.path;
    saveView({ project: ui.project, path: ui.path });
    ui.dirty = false;
    el.fileTitle.textContent = out.path;
    el.fileMeta.textContent = `${out.language} · ${out.lines || 0} lines · ${bytes(out.size)}${out.truncated ? ' · truncated' : ''}`;
    el.editor.value = out.binary ? 'This file is not text, so the workbench will not open it.' : out.content;
    el.editor.readOnly = out.binary;
    el.editor.scrollTop = 0;
    const kind = runKind(out.path);
    $('#run').disabled = out.binary || !kind;
    const canWindow = !out.binary && /\.pyw?$/i.test(out.path) && /tkinter|customtkinter|\bttk\b/.test(el.editor.value || '');
    $('#run-window').disabled = !canWindow;
    $('#run-window').title = canWindow
      ? 'Start this app in its own window so the mirror can read it'
      : 'Only a tkinter app can be started in a window from here.';
    $('#run').title = out.binary ? 'A binary file cannot be run from here.' : runHint(ui.path, kind);
    $('#test').disabled = out.binary;
    $('#save').disabled = out.binary;
    $('#revert').disabled = out.binary;
    markClean();
    document.querySelectorAll('.file-row').forEach((row) => row.classList.toggle('active', row.dataset.path === out.path));
    updateCaret();
    $('#appview-card').hidden = !/\.pyw?$/i.test(out.path);
    liveAnalyze();
    loadGuard();
  } catch (error) {
    toast(error.message, 'bad');
  }
}

function markClean() {
  ui.dirty = false;
  el.dirty.textContent = 'clean';
  el.dirty.classList.remove('dirty');
}

el.editor.addEventListener('input', () => {
  ui.dirty = true;
  el.dirty.textContent = 'unsaved';
  el.dirty.classList.add('dirty');
  el.fileMeta.textContent = `edited · ${el.editor.value.split('\n').length} lines`;
  updateCaret();
});

el.editor.addEventListener('keyup', updateCaret);
el.editor.addEventListener('click', updateCaret);
el.editor.addEventListener('keydown', (event) => {
  if (event.key === 'Tab') {
    event.preventDefault();
    const start = el.editor.selectionStart;
    el.editor.setRangeText('  ', start, el.editor.selectionEnd, 'end');
    ui.dirty = true;
    el.dirty.textContent = 'unsaved';
    el.dirty.classList.add('dirty');
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
    event.preventDefault();
    saveFile();
  }
});

function updateCaret() {
  const upto = el.editor.value.slice(0, el.editor.selectionStart);
  const line = upto.split('\n').length;
  const column = upto.length - upto.lastIndexOf('\n');
  el.caret.textContent = `${line}:${column}`;
}

async function saveFile() {
  if (!ui.path || el.editor.readOnly) return;
  try {
    const out = await api('/api/workbench/file', { method: 'PUT', body: { path: ui.path, content: el.editor.value, note: 'workbench edit' } });
    if (!out.changed) {
      markClean();
      return toast('No change to save.');
    }
    markClean();
    el.fileMeta.textContent = `saved · ${bytes(out.bytes)}${out.backup ? ` · backup kept` : ''}`;
    toast(out.backup ? `Saved. Previous version kept at ${out.backup}` : 'Saved.');
    const state = await api('/api/workbench');
    ui.state = state;
    renderBackups(state.backups);
    liveAnalyze();
    if (document.querySelector('[data-panel="guard"]') && !document.querySelector('[data-panel="guard"]').hidden) loadGuard();
    if ($('#preview-live').checked && /\.pyw?$/i.test(ui.path)) previewCurrent();
    if ($('#test-on-save').checked) {
      if (isTestFile(ui.path)) await runTests();
      else toast('Saved. (Only test files are run on save.)');
    }
  } catch (error) {
    toast(error.message, 'bad');
  }
}

$('#save').addEventListener('click', saveFile);

$('#revert').addEventListener('click', () => {
  if (!ui.path) return;
  if (ui.dirty && !window.confirm('Throw away the unsaved edits?')) return;
  openFile(ui.path);
});

function renderBackups(backups = []) {
  el.backups.innerHTML = backups.length
    ? backups
        .map(
          (backup) => `<div class="backup-row" data-backup="${esc(backup.name)}" title="${esc(backup.path)}">
            <span>${esc(backup.name.replace(/^[\dT-]+-/, ''))}</span><span>${time(backup.at)}</span>
          </div>`
        )
        .join('')
    : `<p class="empty-note">No backups yet. A backup is written before every real change.</p>`;
}

el.backups.addEventListener('click', async (event) => {
  const row = event.target.closest('[data-backup]');
  if (!row) return;
  try {
    const out = await api(`/api/workbench/backups/${encodeURIComponent(row.dataset.backup)}`);
    const looksDifferent = out.content !== el.editor.value;
    if (!window.confirm(`Open backup ${out.name} in the editor instead of the current file?${looksDifferent ? '\n\nThe content differs from the editor.' : ''}`)) return;
    el.editor.value = out.content;
    ui.dirty = true;
    el.dirty.textContent = 'backup loaded';
    el.dirty.classList.add('dirty');
    toast('Backup loaded into the editor. Save to restore it.');
  } catch (error) {
    toast(error.message, 'bad');
  }
});

/* -------------------------------------------------------------------- run */

function clearConsole(note = '') {
  el.console.textContent = note;
}

function appendConsole(text, stream) {
  if (stream === 'err') {
    const span = document.createElement('span');
    span.className = 'err';
    span.textContent = text;
    el.console.appendChild(span);
  } else {
    el.console.appendChild(document.createTextNode(text));
  }
  el.console.scrollTop = el.console.scrollHeight;
}

function setJobState(job) {
  ui.lastJob = job;
  if (!job) {
    el.jobPillLabel.textContent = 'no run';
    el.jobPill.classList.remove('live');
    el.consoleStatus.textContent = '';
    el.consoleStatus.className = '';
    $('#stop').disabled = true;
    return;
  }
  const running = job.status === 'running';
  el.jobPill.classList.toggle('live', running);
  const what = job.kind === 'custom' ? 'command' : job.kind;
  el.jobPillLabel.textContent = `${what} ${running ? 'running' : job.status}`;
  el.consoleHint.textContent = job.label;
  el.consoleStatus.textContent = running ? 'running…' : `exit ${job.code} · ${job.durationMs} ms`;
  el.consoleStatus.className = running ? 'running' : job.status === 'done' ? '' : 'failed';
  $('#stop').disabled = !running;
}

async function streamJob(id) {
  ui.stream?.close();
  ui.jobId = id;
  clearConsole('');
  const source = new EventSource(`/api/workbench/jobs/${encodeURIComponent(id)}/stream`);
  ui.stream = source;
  source.onmessage = (event) => {
    let payload = null;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    if (payload.type === 'snapshot' || payload.type === 'end') {
      if (payload.job) {
        if (payload.type === 'snapshot' && payload.job.output) {
          el.console.textContent = '';
          appendConsole(payload.job.output, 'out');
        }
        setJobState(payload.job);
      }
    }
    if (payload.type === 'chunk') appendConsole(payload.text, payload.stream);
    if (payload.type === 'end') {
      source.close();
      ui.stream = null;
      setJobState(payload.job);
    }
  };
  source.onerror = () => {
    source.close();
    ui.stream = null;
    $('#stop').disabled = true;
  };
}

$('#run').addEventListener('click', async () => {
  if (!ui.path) return;
  const kind = runKind(ui.path);
  if (!kind) return toast('This file type cannot be run here.', 'bad');
  try {
    const out = await api('/api/workbench/run', { method: 'POST', body: { kind, file: ui.path, label: `${kind}: ${ui.path}` } });
    setJobState(out.job);
    streamJob(out.job.id);
  } catch (error) {
    toast(error.message, 'bad');
  }
});

// A tkinter app in the console is a headless build: it never shows a window
// for the mirror to read. This starts the real program on the desktop, then
// asks the server which window it opened, so the label on the next frame is
// the program itself and not desktop.
$('#run-window').addEventListener('click', async () => {
  if (!ui.path) return;
  try {
    const out = await api('/api/workbench/launch', { method: 'POST', body: { file: ui.path } });
    if (out.window) {
      try {
        localStorage.setItem('sightline-mirror-app', out.window.title || out.window.process || '');
      } catch {
        /* nothing to remember */
      }
    }
    toast(out.window
      ? `Started ${out.window.process || 'the app'} in ${out.window.title || 'a window'} — the mirror will use this name on its next frame.`
      : 'Started. Its window was not up yet, so the mirror keeps the label it had.');
  } catch (error) {
    toast(error.message, 'bad');
  }
});

$('#stop').addEventListener('click', async () => {
  if (!ui.jobId) return;
  try {
    await api(`/api/workbench/jobs/${encodeURIComponent(ui.jobId)}/stop`, { method: 'POST' });
    toast('Stop sent to the program.');
  } catch (error) {
    toast(error.message, 'bad');
  }
});

$('#clear-console').addEventListener('click', () => clearConsole(''));

/* ------------------------------------------------------------------- test */

async function runTests() {
  if (!ui.path) return;
  const autoRepair = $('#auto-repair').checked;
  const advanced = $('#advanced').checked;
  clearConsole(`Running tests for ${ui.path}${autoRepair ? ' (auto-repair on)' : ''}…\n`);
  el.consoleHint.textContent = `test: ${ui.path}`;
  el.consoleStatus.textContent = 'testing…';
  el.consoleStatus.className = 'running';
  try {
    const report = await api('/api/workbench/test', { method: 'POST', body: { file: ui.path, autoRepair, advanced } });
    renderReport(report);
    const attempt = report.attempts?.[report.attempts.length - 1];
    if (attempt?.jobId) {
      const job = await api(`/api/workbench/jobs/${encodeURIComponent(attempt.jobId)}`);
      setJobState(job.job);
      clearConsole('');
      appendConsole(job.job.output || '(no output)', 'out');
    }
    const failed = attempt?.status !== 'done';
    toast(failed ? 'Tests failed — see the report.' : 'Tests passed.', failed ? 'bad' : 'ok');
  } catch (error) {
    el.consoleStatus.textContent = 'test failed to start';
    el.consoleStatus.className = 'failed';
    toast(error.message, 'bad');
  }
}

$('#test').addEventListener('click', runTests);

function renderReport(report) {
  el.reportCard.hidden = false;
  const diagnosis = report.diagnosis;
  const repair = report.repair;
  el.reportHint.textContent = diagnosis ? `verdict: ${diagnosis.verdict}` : 'tests passed';
  const parts = [];

  if (diagnosis) {
    parts.push(`<div class="report-block">
      <div class="finding"><b>First failure</b>${esc(diagnosis.firstFailure || 'no single failure line')}</div>
      ${(diagnosis.findings || [])
        .map((finding) => `<div class="finding"><b>${esc(finding.kind)}</b>${esc(finding.message)}${finding.detail ? `<div class="hint">${esc(finding.detail)}</div>` : ''}</div>`)
        .join('')}
    </div>`);
  }

  if (repair) {
    const steps = repair.plan || [];
    parts.push(`<div class="report-block">
      <h3 class="small-head">What to do about it</h3>
      ${steps.length ? steps.map((step) => `<div class="repair-step"><b>${esc(step.action)}</b> — ${esc(step.detail)}<div class="hint">${esc(step.why || '')}</div></div>`).join('') : `<p class="small dim">Nothing structured to do.</p>`}
      ${repair.proposal?.patch ? `<div><h3 class="small-head">Proposed replacement${repair.proposal.model ? ` (${esc(repair.proposal.model)})` : ''}</h3><div class="patch-box">- ${esc(repair.proposal.patch.search)}\n+ ${esc(repair.proposal.patch.replace)}</div></div>` : ''}
      <div class="small ${repair.applied ? 'dim' : 'hint'}">${repair.applied ? 'A replacement was applied through a backup, then the test was re-run.' : esc(repair.reason || (repair.proposal?.proposal || 'nothing was changed'))}</div>
    </div>`);
  }

  if (report.advanced) {
    parts.push(`<div class="report-block"><h3 class="small-head">Advanced checks</h3><div class="checks">
      ${(report.advanced.checks || [])
        .map((check) => `<span class="check-pill ${check.ok ? 'ok' : 'bad'}" title="${esc(check.detail)}">${check.ok ? '✓' : '✗'} ${esc(check.name)}</span>`)
        .join('')}
    </div></div>`);
  }

  parts.push(`<div class="report-block"><h3 class="small-head">Attempts</h3><div class="checks">
    ${(report.attempts || []).map((attempt, index) => `<span class="check-pill ${attempt.status === 'done' ? 'ok' : 'bad'}">#${index + 1} ${esc(attempt.status)} (${esc(attempt.code)})</span>`).join('')}
  </div></div>`);

  el.report.innerHTML = parts.join('');
}

/* ------------------------------------------------------------- suggestions */

$('#interpret').addEventListener('click', async () => {
  const text = $('#suggest-text').value.trim();
  if (!text) return toast('Write what you want changed first.', 'bad');
  try {
    const out = await api('/api/workbench/interpret', { method: 'POST', body: { text, project: ui.project, file: ui.path } });
    ui.interpretation = out;
    renderInterpretation(out);
    $('#send-chat').disabled = false;
    $('#build-pipe').disabled = false;
  } catch (error) {
    toast(error.message, 'bad');
  }
});

function renderInterpretation(out) {
  el.interpretation.innerHTML = `
    <div><h3>What you probably mean</h3><p>${esc(out.understanding)}</p></div>
    <div><h3>Goals</h3><ul>${out.goals.map((goal) => `<li>${esc(goal)}</li>`).join('')}</ul></div>
    <div><h3>How I would expand it</h3><ul>${out.expansion.map((line) => `<li>${esc(line)}</li>`).join('')}</ul></div>
    ${out.questions.length ? `<div><h3>Worth answering first</h3>${out.questions.map((question) => `<p class="question">${esc(question)}</p>`).join('')}</div>` : ''}
    <p class="source">${esc(out.source === 'model' ? 'from the configured model' : 'read locally — no model was called')}${out.mentions.length ? ` · recognised: ${esc(out.mentions.join(', '))}` : ''}</p>
  `;
}

$('#send-chat').addEventListener('click', async () => {
  const text = $('#suggest-text').value.trim();
  if (!text) return;
  const context = ui.interpretation?.draft || '';
  try {
    await api('/api/workbench/chat', { method: 'POST', body: { text, context } });
    toast('Added to the console chat. Open Files & notes → history to see it.');
  } catch (error) {
    toast(error.message, 'bad');
  }
});

$('#build-pipe').addEventListener('click', buildPipeline);

$('#build-simulation').addEventListener('click', buildSimulation);

async function loadSimulations() {
  try {
    const out = await api('/api/workbench/simulations');
    renderSimulations(out.simulations || []);
  } catch (error) {
    $('#simulation-status').textContent = `Could not load saved simulations: ${error.message}`;
  }
}

function renderSimulations(items = []) {
  const container = $('#simulation-results');
  if (!container) return;
  const active = items.find((item) => item.id === activeSimulationId);
  const ordered = active ? [active, ...items.filter((item) => item.id !== active.id)] : items;
  container.innerHTML = ordered.length
    ? ordered.map((item, index) => `
      <article class="simulation-card">
        <div class="simulation-head"><strong>${esc(item.title)}</strong><span class="badge">${esc(item.model || 'saved simulation')}</span></div>
        <p class="simulation-description">${esc(item.description || '')}</p>
        <div class="row wrap">
          <a class="btn tiny" href="/simulation.html?id=${encodeURIComponent(item.id)}" target="_blank" rel="noopener">Open simulation</a>
          <button class="btn tiny ghost" data-simulation-action="capture" data-simulation-id="${esc(item.id)}">${item.screenshotAt ? 'Recapture PNG' : 'Capture PNG'}</button>
          <button class="btn tiny ghost" data-simulation-action="video" data-simulation-id="${esc(item.id)}">Create video</button>
          <span class="hint">${esc(item.file || item.project || 'workspace root')} · ${new Date(item.createdAt).toLocaleString()}</span>
        </div>
        ${index === 0 && item.id === activeSimulationId ? `<iframe class="simulation-frame" title="Simulation preview: ${esc(item.title)}" src="${esc(item.appUrl)}" sandbox="allow-scripts" referrerpolicy="no-referrer"></iframe>` : ''}
        ${item.screenshotUrl ? `<img class="simulation-shot" src="${esc(item.screenshotUrl)}?v=${item.screenshotAt}" alt="Screenshot of ${esc(item.title)}" />` : ''}
        ${index === 0 && item.id === activeSimulationId ? '<p class="simulation-output-label">Simulation preview · isolated from the desktop and project files</p>' : ''}
      </article>`).join('')
    : '<p class="small dim">No saved simulations in this workbench yet.</p>';
}

async function buildSimulation() {
  const goal = $('#suggest-text').value.trim();
  if (!goal) return toast('Describe the app change or interaction to simulate first.', 'bad');
  const button = $('#build-simulation');
  button.disabled = true;
  $('#simulation-status').textContent = 'Asking the configured model to build an interactive app preview…';
  try {
    const out = await api('/api/workbench/simulations', {
      method: 'POST',
      body: { goal, project: ui.project, file: ui.path },
    });
    activeSimulationId = out.simulation.id;
    $('#simulation-status').textContent = 'Simulation created. Capturing a real browser screenshot…';
    await loadSimulations();
    const capture = await captureSimulationUi(activeSimulationId, { quiet: true });
    if (capture.ok) {
      $('#simulation-status').textContent = 'Simulation opened below and saved with a PNG screenshot. You can reopen it later or render a video.';
      toast('Interactive simulation and PNG screenshot created.');
    } else {
      $('#simulation-status').textContent = `Simulation created; screenshot capture needs Chrome or Edge: ${capture.error}`;
      toast('Simulation created. Screenshot capture did not finish.', 'bad');
    }
  } catch (error) {
    $('#simulation-status').textContent = error.message;
    toast(error.message, 'bad');
  } finally {
    button.disabled = false;
  }
}

async function captureSimulationUi(id, { quiet = false } = {}) {
  $('#simulation-status').textContent = 'Rendering the simulation in a local browser and capturing PNG…';
  try {
    const out = await api(`/api/workbench/simulations/${encodeURIComponent(id)}/screenshot`, { method: 'POST', body: {} });
    activeSimulationId = id;
    await loadSimulations();
    if (!quiet) toast(`PNG captured (${Math.round(out.bytes / 1024)} KB).`);
    return { ok: true, ...out };
  } catch (error) {
    if (!quiet) toast(error.message, 'bad');
    return { ok: false, error: error.message };
  }
}

async function videoSimulation(id) {
  let item = null;
  try {
    const list = await api('/api/workbench/simulations');
    item = (list.simulations || []).find((simulation) => simulation.id === id);
    if (!item) throw new Error('Simulation not found.');
    if (!item.screenshotAt) {
      const capture = await captureSimulationUi(id, { quiet: true });
      if (!capture.ok) throw new Error(capture.error);
      item = capture.simulation;
    }
    const out = await api('/api/workbench/films', {
      method: 'POST',
      body: {
        title: item.title,
        size: 'landscape',
        fps: 24,
        scenes: [{ title: item.title, lines: [item.description || 'Interactive app simulation'], image: item.screenshotUrl, seconds: 4, motion: 'push' }],
      },
    });
    document.dispatchEvent(new CustomEvent('sightline:film-job', { detail: { id: out.job.id } }));
    $('#simulation-status').textContent = 'Rendering an MP4 from the simulation screenshot. Open Film to watch or save it.';
    toast('Started a real MP4 render from the simulation screenshot.');
  } catch (error) {
    $('#simulation-status').textContent = error.message;
    toast(error.message, 'bad');
  }
}

$('#simulation-results').addEventListener('click', async (event) => {
  const button = event.target.closest('[data-simulation-action]');
  if (!button) return;
  const id = button.dataset.simulationId;
  button.disabled = true;
  try {
    if (button.dataset.simulationAction === 'capture') await captureSimulationUi(id);
    if (button.dataset.simulationAction === 'video') await videoSimulation(id);
  } finally {
    button.disabled = false;
  }
});

async function buildPipeline() {
  try {
    const goal = $('#pipe-goal').value.trim() || ui.interpretation?.goals?.[0] || '';
    const out = await api('/api/workbench/pipelines', { method: 'POST', body: { project: ui.project, file: ui.path, goal } });
    const state = await api('/api/workbench?project=' + encodeURIComponent(ui.project));
    ui.state = state;
    renderPipelines(state.pipelines);
    document.querySelector('.tab[data-tab="pipelines"]').click();
    toast(`Pipeline built with ${out.pipeline.steps.length} step(s).`);
  } catch (error) {
    toast(error.message, 'bad');
  }
}

/* --------------------------------------------------------------- pipelines */

function renderPipelines(pipelines = []) {
  $('#tab-pipelines').textContent = pipelines.length || '';
  el.pipelines.innerHTML = pipelines.length
    ? pipelines
        .map(
          (pipeline) => `<article class="pipeline" data-id="${esc(pipeline.id)}">
            <div class="pipeline-head"><strong>${esc(pipeline.name)}</strong><span class="badge">${esc(pipeline.status)}</span></div>
            ${pipeline.goal ? `<div class="hint">${esc(pipeline.goal)}</div>` : ''}
            ${pipeline.steps
              .map(
                (step) => `<div class="step" data-status="${esc(step.status)}"><span class="dot"></span><span>${esc(step.label)}</span><span class="detail">${esc(step.detail || '')}</span></div>`
              )
              .join('')}
            <div class="row wrap">
              <button class="btn tiny" data-run-pipeline="${esc(pipeline.id)}" ${pipeline.status === 'running' ? 'disabled' : ''}>Run pipeline</button>
            </div>
          </article>`
        )
        .join('')
    : `<p class="empty-note">No pipelines for this project yet.</p>`;
}

el.pipelines.addEventListener('click', async (event) => {
  const button = event.target.closest('[data-run-pipeline]');
  if (!button) return;
  button.disabled = true;
  try {
    const out = await api(`/api/workbench/pipelines/${encodeURIComponent(button.dataset.runPipeline)}/run`, { method: 'POST' });
    const state = await api('/api/workbench?project=' + encodeURIComponent(ui.project));
    ui.state = state;
    renderPipelines(state.pipelines);
    toast(out.pipeline.status === 'passed' ? 'Pipeline passed.' : 'Pipeline stopped at a failing step.', out.pipeline.status === 'passed' ? 'ok' : 'bad');
  } catch (error) {
    button.disabled = false;
    toast(error.message, 'bad');
  }
});

$('#new-pipe').addEventListener('click', buildPipeline);

/* --------------------------------------------------------------- commands */

function commandsVisible() {
  const panel = document.querySelector('[data-panel="commands"]');
  return Boolean(panel) && !panel.hidden;
}

function commandRow(entry) {
  const run = entry.run;
  const running = run?.status === 'running';
  // This command is the console serving the page: running it would only start a
  // second copy that exits on the data folder lock, so the row opens it instead.
  if (entry.console) {
    return `<article class="command" data-key="${esc(entry.key)}" data-status="console">
    <div class="command-head"><strong>${esc(entry.label)}</strong><span class="badge">already running</span></div>
    ${entry.detail ? `<div class="hint">${esc(entry.detail)}</div>` : ''}
    <div class="hint">This command starts the console you are using. It is already running, so a second copy would stop on the data lock.</div>
    <div class="row wrap">
      ${entry.open ? `<a class="btn tiny" href="${esc(entry.open)}" target="_blank" rel="noreferrer">Open ${esc(entry.open)}</a>` : '<span class="small dim">Open it from this page\u2019s own tab.</span>'}
    </div>
  </article>`;
  }
  const badge = running ? 'running' : run ? `${run.status}${run.code === null || run.code === undefined ? '' : ` ${run.code}`}` : 'never run';
  const exit = run && !running ? `<span class="small dim">${run.status === 'done' ? 'exited 0' : `exit ${run.code}`}${run.durationMs != null ? ` · ${run.durationMs} ms` : ''} · ${time(run.endedAt)}</span>` : '';
  return `<article class="command" data-key="${esc(entry.key)}" data-status="${esc(run?.status || 'idle')}">
    <div class="command-head"><strong>${esc(entry.label)}</strong><span class="badge">${esc(badge)}</span></div>
    ${entry.detail ? `<div class="hint">${esc(entry.detail)}</div>` : ''}
    <div class="row wrap">
      ${running ? `<button class="btn tiny ghost" data-stop-command="${esc(run.id)}">■ Stop</button>` : `<button class="btn tiny" data-run-command="${esc(entry.key)}">▶ Run</button>`}
      ${run?.url ? `<a class="btn tiny ghost" href="${esc(run.url)}" target="_blank" rel="noreferrer">Open ${esc(run.url)}</a>` : ''}
      ${exit}
    </div>
  </article>`;
}

function renderCommands(out) {
  ui.commands = out;
  const total = (out.tests?.length || 0) + (out.previews?.length || 0);
  $('#tab-commands').textContent = total || '';
  el.commandsSource.textContent =
    out.detected === 'package.json' ? 'read from package.json' : out.note || `detected from the files in ${out.project || 'the repository root'}`;
  el.commandsTests.innerHTML = out.tests?.length
    ? out.tests.map(commandRow).join('')
    : '<p class="empty-note">No test command was found in this folder.</p>';
  el.commandsPreviews.innerHTML = out.previews?.length
    ? out.previews.map(commandRow).join('')
    : '<p class="empty-note">No preview command was found in this folder.</p>';
}

async function loadCommands({ quiet = false } = {}) {
  try {
    const out = await api(`/api/workbench/commands?project=${encodeURIComponent(ui.project || '')}`);
    renderCommands(out);
    return out;
  } catch (error) {
    if (!quiet) toast(error.message, 'bad');
    return null;
  }
}

// While something from this tab is running the tab refreshes itself, so the
// badge, the address and the Stop button follow the real process.
function pollCommands() {
  clearTimeout(ui.commandTimer);
  ui.commandTimer = setTimeout(async () => {
    if (!commandsVisible()) return;
    const out = await loadCommands({ quiet: true });
    const running = out ? [...(out.tests || []), ...(out.previews || [])].some((entry) => entry.run?.status === 'running') : false;
    if (running) pollCommands();
  }, 1500);
}

async function runCommand(key) {
  try {
    const out = await api('/api/workbench/commands/run', { method: 'POST', body: { project: ui.project, key } });
    setJobState(out.job);
    streamJob(out.job.id);
    toast(out.already ? 'That command is already running.' : `Started ${out.job.label}.`);
  } catch (error) {
    toast(error.message, 'bad');
  }
  await loadCommands({ quiet: true });
  pollCommands();
}

async function stopCommand(id) {
  try {
    await api(`/api/workbench/jobs/${encodeURIComponent(id)}/stop`, { method: 'POST' });
    toast('Stop sent to the program.');
  } catch (error) {
    toast(error.message, 'bad');
  }
  await loadCommands({ quiet: true });
  pollCommands();
}

for (const node of [el.commandsTests, el.commandsPreviews]) {
  node?.addEventListener('click', (event) => {
    const runButton = event.target.closest('[data-run-command]');
    if (runButton) return runCommand(runButton.dataset.runCommand);
    const stopButton = event.target.closest('[data-stop-command]');
    if (stopButton) return stopCommand(stopButton.dataset.stopCommand);
  });
}

$('#commands-refresh').addEventListener('click', () => loadCommands());

// Read lazily: scanning a folder is only worth it when the tab is open.
document.querySelector('.tab[data-tab="commands"]')?.addEventListener('click', () => {
  loadCommands();
  const running = [...(ui.commands?.tests || []), ...(ui.commands?.previews || [])].some((entry) => entry.run?.status === 'running');
  if (running) pollCommands();
});

/* ------------------------------------------------------------------ agents */

function renderAgents(agents) {
  if (!agents) return;
  el.agents.innerHTML = ['a', 'b']
    .map((slot) => {
      const agent = agents[slot];
      if (!agent) return '';
      return `<article class="agent" data-slot="${slot}" data-status="${esc(agent.status)}">
        <div class="agent-head"><strong>${esc(agent.name)}</strong><span class="badge">${esc(agent.status)}</span><span class="hint">${agent.progress || 0}%</span></div>
        ${agent.task ? `<div class="hint">${esc(agent.task)}</div>` : ''}
        <div class="agent-log">${(agent.log || []).map((line) => `<span>${time(line.at)} · ${esc(line.text)}</span>`).join('') || '<span>idle</span>'}</div>
        ${
          agent.result
            ? `<div class="agent-plan"><h3>Combination</h3><ol>${agent.result.plan.map((line) => `<li>${esc(line)}</li>`).join('')}</ol>
                <div class="hint">shared: ${esc(agent.result.compare.shared.deps.join(', ') || 'no shared deps')} · score ${esc(agent.result.compare.score)}</div>
                ${agent.result.modelNote ? `<div class="agent-model">${esc(agent.result.modelNote)}</div>` : '<div class="hint">No model was asked.</div>'}
              </div>`
            : ''
        }
      </article>`;
    })
    .join('');
}

document.querySelectorAll('[data-agent-run]').forEach((button) => {
  button.addEventListener('click', async () => {
    const slot = button.dataset.agentRun;
    const projectA = $('#agent-a').value;
    const projectB = $('#agent-b').value;
    if (!projectA || !projectB) return toast('Pick two project folders.', 'bad');
    button.disabled = true;
    try {
      const out = await api(`/api/workbench/agents/${slot}/run`, {
        method: 'POST',
        body: { projectA, projectB, goal: $('#agent-goal').value.trim(), ask: $('#agent-ask').checked },
      });
      const state = await api('/api/workbench');
      ui.state = state;
      renderAgents(state.agents);
      toast(`Slot ${slot.toUpperCase()} finished: ${out.agent.result.plan.length} steps.`);
    } catch (error) {
      toast(error.message, 'bad');
    } finally {
      button.disabled = false;
    }
  });
});

/* ---------------------------------------------------------------- feedback */

$('#send-feedback').addEventListener('click', async () => {
  const text = $('#feedback-text').value.trim();
  if (!text) return toast('Write the feedback first.', 'bad');
  try {
    const out = await api('/api/workbench/feedback', {
      method: 'POST',
      body: { text, file: ui.path, jobId: ui.lastJob?.id || '', mood: $('#feedback-mood').value },
    });
    $('#feedback-text').value = '';
    const state = await api('/api/workbench');
    ui.state = state;
    renderFeedback(state.feedback);
    toast(out.feedback.diagnosis ? 'Saved with a diagnosis of the last run.' : 'Saved.');
  } catch (error) {
    toast(error.message, 'bad');
  }
});

function renderFeedback(list = []) {
  el.feedback.innerHTML = list.length
    ? list
        .map(
          (entry) => `<article class="fb">
            <div class="meta"><span>${time(entry.at)}</span><span>${esc(entry.file || 'no file')}</span>${entry.mood ? `<span>${esc(entry.mood)}</span>` : ''}${entry.diagnosis ? `<span>${esc(entry.diagnosis.verdict)}</span>` : ''}</div>
            <div>${esc(entry.text)}</div>
            ${entry.plan?.length ? `<div class="hint">${esc(entry.plan.map((step) => step.action).join(' · '))}</div>` : ''}
          </article>`
        )
        .join('')
    : `<p class="empty-note">No feedback yet.</p>`;
}

/* ------------------------------------------------------------- live guard */

function setLiveState(text, bad = false) {
  const node = $('#live-state');
  node.textContent = `live: ${text}`;
  node.style.color = bad ? 'var(--bad)' : '';
}

// Every keystroke schedules one read of the draft. The draft never touches the
// file: the server checks it in a scratch copy and re-reads its elements.
async function liveAnalyze() {
  if (!ui.path || el.editor.readOnly) return setLiveState('not text');
  const token = (ui.analyzeToken += 1);
  try {
    const out = await api('/api/workbench/analyze', { method: 'POST', body: { file: ui.path, content: el.editor.value } });
    if (token !== ui.analyzeToken) return;
    ui.analysis = out;
    const removed = out.compare?.removed?.length || 0;
    const syntaxBad = out.syntax?.checked && !out.syntax.ok;
    setLiveState(
      [
        `${out.elements.length} elements`,
        out.syntax?.checked ? (out.syntax.ok ? 'parses' : 'syntax error') : 'not checked',
        removed ? `${removed} removed` : '',
      ]
        .filter(Boolean)
        .join(' · '),
      Boolean(removed || syntaxBad)
    );
    const notes = [];
    if (syntaxBad) notes.push(`Syntax: ${out.syntax.detail}`);
    if (removed) {
      notes.push(`${removed} feature${removed === 1 ? '' : 's'} no longer defined: ${out.compare.removed.slice(0, 4).map((item) => `${item.kind} ${item.name}`).join(', ')}`);
    }
    if (out.compare?.changed?.length) notes.push(`${out.compare.changed.length} element detail change(s)`);
    const warning = $('#live-warning');
    warning.hidden = !notes.length;
    warning.innerHTML = notes.map((line) => `<div>${esc(line)}</div>`).join('');
    renderGuard(out);
  } catch (error) {
    if (token === ui.analyzeToken) setLiveState('analysis unavailable', true);
  }
}

el.editor.addEventListener('input', () => {
  clearTimeout(ui.liveTimer);
  ui.liveTimer = setTimeout(liveAnalyze, 700);
});

function renderGuard(out) {
  const guard = $('#guard');
  if (!out) {
    guard.innerHTML = '<p class="empty-note">Open a file to read its features.</p>';
    return;
  }
  const parts = [];
  if (out.syntax?.checked) {
    parts.push(`<div class="guard-block"><h3>Syntax</h3><div class="checks"><span class="check-pill ${out.syntax.ok ? 'ok' : 'bad'}">${out.syntax.ok ? '✓ parses' : '✗ ' + esc(out.syntax.detail.slice(0, 120))}</span></div></div>`);
  } else if (out.syntax) {
    parts.push(`<div class="guard-block"><h3>Syntax</h3><div class="hint">${esc(out.syntax.detail)}</div></div>`);
  }
  parts.push(`<div class="guard-block"><h3>Features (${out.elements.length})</h3><div class="el-chips">${
    out.elements.slice(0, 40).map((element) => `<span class="el-chip ${element.kind === 'widget' ? 'widget' : ''}" title="line ${element.line} ${esc(element.detail || '')}"><b>${esc(element.kind)}</b>${esc(element.name)}</span>`).join('') || '<span class="hint">nothing named in this file</span>'
  }</div></div>`);
  if (out.baseline) {
    const compare = out.compare;
    parts.push(`<div class="guard-block"><h3>Against the baseline</h3><div class="hint">set ${time(out.baseline.at)} · ${out.baseline.elements} elements</div>${
      compare
        ? `<div class="el-chips">${compare.removed.map((element) => `<span class="el-chip removed"><b>removed</b>${esc(element.name)}</span>`).join('')}${compare.added.map((element) => `<span class="el-chip added"><b>new</b>${esc(element.name)}</span>`).join('')}${!compare.removed.length && !compare.added.length ? '<span class="el-chip">no change to features</span>' : ''}</div>`
        : ''
    }</div>`);
  } else {
    parts.push(`<div class="guard-block"><div class="hint">No baseline for this file yet. Set one now, then an edit that removes a feature will say so.</div></div>`);
  }
  if (ui.graph?.ok) {
    const missing = ui.graph.missing || [];
    parts.push(`<div class="guard-block"><h3>Project references</h3><div class="hint">${ui.graph.nodes.length} files · ${ui.graph.edges.length} imports · ${missing.length} broken</div>${
      missing.length
        ? `<div class="el-chips">${missing.slice(0, 6).map((item) => `<span class="el-chip removed"><b>missing</b>${esc(item.specifier)}</span>`).join('')}</div>`
        : ''
    }${(ui.graph.undeclared || []).length ? `<div class="hint">not declared: ${esc(ui.graph.undeclared.slice(0, 5).join(', '))}</div>` : ''}</div>`);
  }
  guard.innerHTML = parts.join('');
  $('#tab-guard').textContent = out.compare?.removed?.length || '';
}

async function loadGuard() {
  if (!ui.path) return;
  try {
    const [analysis, graph, versions] = await Promise.all([
      api(`/api/workbench/analyze?file=${encodeURIComponent(ui.path)}`),
      api(`/api/workbench/graph?project=${encodeURIComponent(ui.project)}`).catch(() => null),
      api(`/api/workbench/versions?file=${encodeURIComponent(ui.path)}`).catch(() => null),
    ]);
    ui.analysis = analysis;
    ui.graph = graph;
    ui.versions = versions;
    renderGuard(analysis);
    fillVersions(versions);
  } catch (error) {
    toast(error.message, 'bad');
  }
}

function fillVersions(versions) {
  const from = $('#version-from');
  const to = $('#version-to');
  if (!versions?.ok) {
    from.innerHTML = '<option>current</option>';
    to.innerHTML = '<option>current</option>';
    return;
  }
  const options = [versions.current, ...(versions.versions || [])].filter(Boolean);
  const render = (selectedName) =>
    options
      .map((version) => `<option value="${esc(version.name)}" ${version.name === selectedName ? 'selected' : ''}>${esc(version.name === 'current' ? 'current (on disk)' : `${version.label} · ${time(version.at)}`)}</option>`)
      .join('');
  from.innerHTML = render(options[1]?.name || 'current');
  to.innerHTML = render('current');
}

$('#set-baseline').addEventListener('click', async () => {
  if (!ui.path) return toast('Open a file first.', 'bad');
  try {
    const out = await api('/api/workbench/baseline', { method: 'POST', body: { file: ui.path, content: el.editor.value } });
    toast(`Baseline set: ${out.elements} features protected.`);
    await loadGuard();
  } catch (error) {
    toast(error.message, 'bad');
  }
});

$('#refresh-guard').addEventListener('click', loadGuard);

$('#compare-versions').addEventListener('click', async () => {
  if (!ui.path) return toast('Open a file first.', 'bad');
  try {
    const out = await api('/api/workbench/versions/compare', {
      method: 'POST',
      body: { file: ui.path, from: $('#version-from').value, to: $('#version-to').value },
    });
    const diff = out.elements;
    $('#version-diff').className = 'version-diff';
    $('#version-diff').innerHTML = `
      <div>${diff.before} → ${diff.after} features · ${out.lines.grew >= 0 ? '+' : ''}${out.lines.grew} lines</div>
      <div class="el-chips">
        ${diff.removed.map((element) => `<span class="el-chip removed"><b>−</b>${esc(element.name)}</span>`).join('')}
        ${diff.added.map((element) => `<span class="el-chip added"><b>+</b>${esc(element.name)}</span>`).join('')}
      </div>
      ${out.lines.removed.length ? `<pre>${esc(out.lines.removed.slice(0, 12).join('\n'))}</pre>` : ''}
      ${out.lines.added.length ? `<pre>${esc(out.lines.added.slice(0, 12).join('\n'))}</pre>` : ''}`;
  } catch (error) {
    toast(error.message, 'bad');
  }
});

$('#restore-version').addEventListener('click', async () => {
  const version = $('#version-to').value;
  if (!ui.path || !version || version === 'current') return toast('Choose a backup to restore.', 'bad');
  if (!window.confirm(`Restore ${version}? The current file is backed up first.`)) return;
  try {
    const out = await api('/api/workbench/recover', { method: 'POST', body: { file: ui.path, version } });
    toast(`Restored. Current content kept at ${out.backup || 'a new backup'}.`);
    await openFile(ui.path);
    await loadGuard();
  } catch (error) {
    toast(error.message, 'bad');
  }
});

$('#rename-file').addEventListener('click', async () => {
  const to = $('#rename-to').value.trim();
  if (!ui.path || !to) return toast('Open a file and type a new path.', 'bad');
  if (!window.confirm(`Move ${ui.path} → ${to} and update every import that points at it?`)) return;
  try {
    const out = await api('/api/workbench/rename', { method: 'POST', body: { from: ui.path, to } });
    toast(`Moved. ${out.updated.length} reference(s) updated.`);
    $('#rename-to').value = '';
    await loadDir(ui.project);
    await openFile(out.moved.to);
  } catch (error) {
    toast(error.message, 'bad');
  }
});

/* ------------------------------------------------------------------ tasks */

function renderTasks(tasks = []) {
  ui.tasks = tasks;
  const open = tasks.filter((task) => task.status === 'pending' || task.status === 'failed').length;
  $('#tab-tasks').textContent = open || '';
  $('#tasks').innerHTML = tasks.length
    ? tasks
        .map(
          (task) => `<article class="task" data-status="${esc(task.status)}" data-id="${esc(task.id)}">
            <div class="task-top"><span class="task-title">${esc(task.title)}</span><span class="badge">${esc(task.status)}</span></div>
            ${task.detail ? `<div class="task-detail">${esc(task.detail)}</div>` : ''}
            ${task.result ? `<div class="task-detail">→ ${esc(task.result)}</div>` : ''}
            <div class="row wrap">
              ${task.status !== 'done' ? `<button class="btn tiny" data-run-task="${esc(task.id)}">Run this</button>` : ''}
              ${task.status === 'pending' || task.status === 'failed' ? `<button class="btn tiny ghost" data-close-task="${esc(task.id)}" data-status="skipped">Skip</button>` : ''}
              ${task.status === 'failed' ? `<button class="btn tiny ghost" data-close-task="${esc(task.id)}" data-status="done">Mark handled</button>` : ''}
            </div>
          </article>`
        )
        .join('')
    : `<p class="empty-note">No tasks for this project yet.</p>`;
}

async function assemble() {
  try {
    const out = await api('/api/workbench/tasks', {
      method: 'POST',
      body: { project: ui.project, file: ui.path, request: $('#suggest-text').value.trim() || $('#pipe-goal').value.trim() },
    });
    renderTasks(out.tasks);
    toast(`${out.tasks.length} task(s) assembled from the project.`);
  } catch (error) {
    toast(error.message, 'bad');
  }
}

$('#assemble-tasks').addEventListener('click', assemble);

async function continueTasks(mode, ids = []) {
  try {
    const out = await api('/api/workbench/tasks/continue', { method: 'POST', body: { project: ui.project, mode, ids } });
    renderTasks(out.tasks);
    const failed = out.ran.filter((item) => item.status === 'failed').length;
    toast(out.ran.length ? `${out.ran.length} ran, ${failed} failed.` : out.note || 'nothing to run', failed ? 'bad' : 'ok');
  } catch (error) {
    toast(error.message, 'bad');
  }
}

document.querySelectorAll('[data-continue]').forEach((button) => {
  button.addEventListener('click', () => continueTasks(button.dataset.continue));
});

$('#tasks').addEventListener('click', async (event) => {
  const run = event.target.closest('[data-run-task]');
  if (run) return continueTasks('all', [run.dataset.runTask]);
  const close = event.target.closest('[data-close-task]');
  if (!close) return;
  try {
    await api(`/api/workbench/tasks/${encodeURIComponent(close.dataset.closeTask)}/close`, { method: 'POST', body: { status: close.dataset.status } });
    const state = await api('/api/workbench?project=' + encodeURIComponent(ui.project));
    renderTasks(state.tasks || []);
  } catch (error) {
    toast(error.message, 'bad');
  }
});

/* --------------------------------------------------------------- app view */

function drawAppView(preview) {
  const canvas = $('#appview');
  const context = canvas.getContext('2d');
  const width = canvas.width;
  const height = canvas.height;
  context.clearRect(0, 0, width, height);
  context.fillStyle = '#0b1017';
  context.fillRect(0, 0, width, height);
  const widgets = preview.widgets || [];
  if (!widgets.length) {
    context.fillStyle = '#8798ad';
    context.font = '14px "Segoe UI", sans-serif';
    context.fillText(preview.error || 'the app produced no widgets', 20, 40);
    return;
  }
  // ax/ay are absolute (the probe accumulates parent offsets); x/y alone are
  // parent-relative and would draw nested widgets on top of each other.
  const boxOf = (widget) => ({ x: widget.ax ?? widget.x, y: widget.ay ?? widget.y, w: widget.w, h: widget.h });
  const maxX = Math.max(320, ...widgets.map((widget) => boxOf(widget).x + boxOf(widget).w));
  const maxY = Math.max(240, ...widgets.map((widget) => boxOf(widget).y + boxOf(widget).h));
  const scale = Math.min((width - 40) / maxX, (height - 40) / maxY);
  const offsetX = 20;
  const offsetY = 20;
  for (const widget of widgets) {
    const box = boxOf(widget);
    const x = offsetX + box.x * scale;
    const y = offsetY + box.y * scale;
    const w = Math.max(1, box.w * scale);
    const h = Math.max(1, box.h * scale);
    const shade = Math.min(0.34, 0.06 + widget.depth * 0.05);
    context.fillStyle = `rgba(91, 157, 255, ${shade})`;
    context.fillRect(x, y, w, h);
    context.strokeStyle = widget.depth === 0 ? 'rgba(91,157,255,0.9)' : 'rgba(140,170,210,0.45)';
    context.lineWidth = widget.depth === 0 ? 1.5 : 1;
    context.strokeRect(x, y, w, h);
    if (w > 34 && h > 14) {
      context.fillStyle = '#d8e4f2';
      context.font = '11px ui-monospace, Consolas, monospace';
      const label = `${widget.cls}${widget.text ? `: ${widget.text}` : ''}`;
      context.save();
      context.beginPath();
      context.rect(x + 3, y + 2, w - 6, h - 4);
      context.clip();
      context.fillText(label, x + 5, y + 14);
      context.restore();
    }
  }
  $('#appview-meta').textContent = `${widgets.length} widgets · Tk ${preview.tk || '?'} · ${preview.ms} ms${preview.title ? ` · “${preview.title}”` : ''}`;
  $('#appview-hint').textContent = preview.errors?.length ? `${preview.errors.length} warning(s) while building` : 'window built without its event loop';
}

async function previewCurrent() {
  if (!ui.path) return;
  try {
    const out = await api('/api/workbench/preview', { method: 'POST', body: { file: ui.path } });
    drawAppView(out);
    toast(`Window built: ${out.widgets?.length || 0} widgets.`);
  } catch (error) {
    drawAppView({ widgets: [], error: error.message });
    toast(error.message, 'bad');
  }
}

$('#preview-app').addEventListener('click', previewCurrent);

/* --------------------------------------------------------------- extraction */

const extractUi = { rev: null, timer: null, loading: false, refreshQueued: false };

function renderScreen(screen) {
  const strip = $('#screen-strip');
  if (!screen || !screen.image) {
    strip.hidden = true;
    return;
  }
  strip.hidden = false;
  $('#screen-app').textContent = screen.app || 'unknown program';
  $('#screen-at').textContent = screen.at ? time(screen.at) : '';
  $('#screen-note').textContent = screen.readOk === false
    ? `This screenshot was kept, but OCR could not read it: ${screen.error || 'see mirror status.'}`
    : 'The screenshot those labels were read from.';
  const image = $('#screen-shot');
  // Only reload when the frame changes, so the picture does not flicker on
  // every poll.
  if (image.dataset.frame !== screen.id) {
    image.dataset.frame = screen.id;
    image.src = `${screen.image}?v=${encodeURIComponent(screen.id)}`;
    $('#screen-link').href = image.src;
  }
}

function renderBoxes(board) {
  renderScreen(board?.screen);
  const boxes = board?.boxes || {};
  const order = ['knowledge', 'sources', 'versions'];
  $('#boxes').innerHTML = order
    .map((key) => {
      const box = boxes[key] || { title: key, items: [], count: 0, hint: '' };
      const items = (box.items || [])
        .map(
          (item) => `<div class="box-item" data-kind="${esc(item.origin || item.kind || 'file')}">
            <div class="box-label">${esc(item.label)}</div>
            <div class="box-detail">${esc(item.detail || '')}${item.at ? ` · ${time(item.at)}` : ''}</div>
          </div>`
        )
        .join('');
      return `<section class="box">
        <div class="box-head"><b>${esc(box.title)}</b><span class="box-count">${box.count ?? 0}</span></div>
        <p class="box-hint">${esc(box.hint || '')}</p>
        <div class="box-items">${items || `<div class="box-empty">Nothing yet.</div>`}</div>
      </section>`;
    })
    .join('');
  const stats = board?.stats || {};
  $('#tab-extracted').textContent = board?.boxes?.knowledge?.count || '';
  $('#extract-status').textContent = stats.facts || stats.screenLabels || stats.programs
    ? `${stats.facts} fact(s) · ${stats.screenLabels} screen label(s) · ${stats.programs} program(s) · ${stats.backups || 0} backup(s) · ${time(board.at)}`
    : `nothing recorded yet · ${time(board.at)}`;
}

async function loadExtraction({ force = false } = {}) {
  if (extractUi.loading) {
    if (force) extractUi.refreshQueued = true;
    return;
  }
  extractUi.loading = true;
  try {
    const out = await attempt('/api/extraction');
    if (!out.ok) throw new Error(out.error || 'Extraction is unavailable.');
    if (force || out.rev !== extractUi.rev) {
      extractUi.rev = out.rev;
      renderBoxes(out);
    }
    // The strip at the bottom shows the same frames, whether or not the
    // Extracted tab is the one on screen.
    window.dispatchEvent(new CustomEvent('sightline:extraction', { detail: out }));
  } catch (error) {
    $('#boxes').innerHTML = `<p class="empty-note">${esc(error.message)}</p>`;
  } finally {
    extractUi.loading = false;
    if (extractUi.refreshQueued) {
      extractUi.refreshQueued = false;
      queueMicrotask(() => loadExtraction({ force: true }));
    }
  }
}

// Only while the tab is on screen: this is a small read, but it is still a
// loop, and nothing needs it when the boxes are hidden.
function startExtractPoll() {
  loadExtraction({ force: true });
  loadOperate();
  if (extractUi.timer) return;
  extractUi.timer = setInterval(() => {
    const panel = document.querySelector('[data-panel="extracted"]');
    if (panel && !panel.hidden) loadExtraction();
  }, 4000);
}

$('#extract-refresh').addEventListener('click', () => loadExtraction({ force: true }));

/* ----------------------------------------------------------------- operate */

const operateUi = { armed: false, busy: false };

function renderOperateLog(state = {}) {
  operateUi.armed = Boolean(state.armed);
  $('#operate-arm').checked = operateUi.armed;
  const rows = state.log || [];
  $('#operate-log').innerHTML = rows.length
    ? rows
        .map(
          (row) => `<article class="task" data-status="${row.ok ? 'done' : 'failed'}">
            <div class="task-top"><span class="task-title">${esc(row.kind)}</span><span class="badge">${time(row.at)}</span></div>
            ${row.text ? `<div class="task-detail">${esc(row.text)}</div>` : ''}
            ${row.shot ? `<img class="operate-shot" src="${esc(row.shot)}" alt="screenshot after the step" />` : ''}
          </article>`
        )
        .join('')
    : `<p class="empty-note">Nothing operated yet. “Plan” shows what would happen; arm to run it.</p>`;
}

async function loadOperate() {
  const out = await attempt('/api/operate');
  if (out.ok) renderOperateLog(out);
}

async function inspectFields() {
  const out = await attempt('/api/operate/inspect', { method: 'POST', body: { window: $('#operate-window').value.trim() } });
  const controls = out.window?.controls || [];
  $('#operate-controls').innerHTML = controls.length
    ? (out.window?.loose
        ? '<p class="small dim">This app exposes no proper edit controls, so these are matched loosely — read the plan before running.</p>'
        : '') + controls
        .map(
          (control) => `<article class="task"><div class="task-top"><span class="task-title">${esc(control.name || control.controlType)}</span><span class="badge">${esc(control.controlType)}${control.readonly ? ' · read-only' : ''}${control.paired ? ' · via label' : ''}</span></div></article>`
        )
        .join('')
    : `<p class="empty-note">${esc(out.window?.reason || 'No editable fields in that window.')} ${esc(out.foreground?.title ? `In front: ${out.foreground.title}` : '')}</p>`;
  if (!out.ok) toast(out.error || 'Could not read that window.', 'bad');
}

async function operateFill(live) {
  if (operateUi.busy) return;
  operateUi.busy = true;
  try {
    const out = await attempt('/api/operate/fill', {
      method: 'POST',
      body: {
        window: $('#operate-window').value.trim(),
        fields: $('#operate-fields').value,
        submit: $('#operate-submit').value.trim(),
        expect: $('#operate-expect').value.trim(),
        live,
      },
    });
    if (out.blocked || out.httpStatus === 409) {
      toast(out.error || 'Arm live input first.', 'bad');
      return;
    }
    if (out.dryRun) {
      $('#operate-controls').innerHTML = `<p class="small dim">Plan for ${esc(out.window || 'the window in front')}: ${out.steps.map((step) => esc(step.label)).join(' → ')}</p>`;
      toast('Plan only — nothing was sent.');
      return;
    }
    const failed = (out.ran || []).filter((row) => !row.ok).length;
    toast(out.ok ? `${out.ran.length} step(s) ran${out.passed === true ? ' · the window shows the expected text' : ''}` : `${failed} step(s) failed`, out.ok ? 'ok' : 'bad');
    await loadOperate();
  } finally {
    operateUi.busy = false;
  }
}

$('#operate-inspect').addEventListener('click', inspectFields);
$('#operate-shot').addEventListener('click', async () => {
  const out = await attempt('/api/operate/shot', { method: 'POST' });
  if (!out.ok) return toast(out.error || 'Screenshot failed.', 'bad');
  toast(`Screenshot saved (${Math.round((out.bytes || 0) / 1024)} KB).`);
  await loadOperate();
});
$('#operate-plan').addEventListener('click', () => operateFill(false));
$('#operate-run').addEventListener('click', () => operateFill(true));
$('#operate-arm').addEventListener('change', async (event) => {
  const out = await attempt('/api/operate/arm', { method: 'POST', body: { allow: event.target.checked } });
  operateUi.armed = Boolean(out.armed);
  event.target.checked = operateUi.armed;
  toast(operateUi.armed ? 'Live input armed — every step is logged with a screenshot.' : 'Live input disarmed.');
});

document.querySelector('.tab[data-tab="extracted"]')?.addEventListener('click', startExtractPoll);

/* ------------------------------------------------------------------ sources */

const sourceUi = { loaded: false, kinds: [], sources: [], roots: [], fixes: [], machine: null };

// The sources API answers with `ok:false` plus detail (a drive needs
// confirmation, a file needs a root), so it cannot use the throwing helper.
async function attempt(path, options = {}) {
  const response = await fetch(path, {
    headers: { 'content-type': 'application/json' },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = { ok: false, error: `HTTP ${response.status}` };
  }
  return { ...(data || {}), httpStatus: response.status };
}

function renderMachine(stats) {
  if (!stats || stats.ok === false) {
    $('#machine').innerHTML = `<p class="empty-note">${esc(stats?.error || 'Machine stats are not available.')}</p>`;
    $('#machine-summary').textContent = 'unavailable';
    return;
  }
  sourceUi.machine = stats;
  const mb = (value) => (value >= 1024 ? `${(value / 1024).toFixed(1)} GB` : `${Math.round(value)} MB`);
  const hours = Math.round((stats.uptimeSeconds || 0) / 3600);
  $('#machine-summary').textContent = `${stats.host} · ${stats.cpus} cpu · ${stats.source} · ${time(stats.at)}`;
  const disks = (stats.disks || [])
    .map((disk) => {
      const used = disk.totalGb ? Math.round(((disk.totalGb - disk.freeGb) / disk.totalGb) * 100) : 0;
      return `<div class="meter"><b>${esc(disk.id)} ${esc(disk.freeGb)}/${esc(disk.totalGb)} GB</b><span>${used}% used</span></div>`;
    })
    .join('');
  const processes = (stats.processes || [])
    .map(
      (proc) => `<tr><td>${esc(proc.name)}</td><td class="num">${proc.pid || '—'}</td><td class="num">${proc.cpuPercent}%</td><td class="num">${proc.memoryMb} MB</td></tr>`
    )
    .join('');
  $('#machine').innerHTML = `
    <div class="machine-grid">
      <div class="meter"><b>${stats.cpuPercent ?? '—'}%</b><span>cpu</span></div>
      <div class="meter"><b>${stats.memoryPercent ?? '—'}%</b><span>memory used</span></div>
      <div class="meter"><b>${mb(stats.freeMemoryMb)}</b><span>free of ${mb(stats.totalMemoryMb)}</span></div>
      <div class="meter"><b>${hours}h</b><span>uptime</span></div>
      <div class="meter"><b>${stats.busyProcesses ?? 0}</b><span>busy processes</span></div>
      ${disks}
    </div>
    ${stats.osCaption ? `<p class="small dim">${esc(stats.osCaption)} · node ${esc(stats.node)}</p>` : ''}
    <table class="proc-table">
      <thead><tr><th>process</th><th class="num">pid</th><th class="num">cpu</th><th class="num">memory</th></tr></thead>
      <tbody>${processes || '<tr><td colspan="4">No processes reported.</td></tr>'}</tbody>
    </table>`;
}

async function loadMachine(force = false) {
  $('#machine-summary').textContent = 'reading…';
  const out = await attempt(`/api/sources/machine${force ? '?force=1' : ''}`);
  renderMachine(out);
}

function renderSources(list = []) {
  sourceUi.sources = list;
  $('#sources').innerHTML = list.length
    ? list
        .map(
          (source) => `<article class="task source-card" data-source="${esc(source.id)}">
            <div class="task-top">
              <span class="dot" data-state="${source.lastStatus ? (source.lastStatus.ok ? 'ok' : 'bad') : ''}"></span>
              <span class="task-title">${esc(source.name)}</span>
              <span class="badge">${esc(source.kindLabel)}</span>
            </div>
            <div class="task-detail">${esc(source.baseUrl)}</div>
            <div class="task-detail">${source.tokenSet ? `token ${esc(source.tokenHint)}` : 'no token'}${source.lastStatus ? ` · ${esc(source.lastStatus.detail || source.lastStatus.status)}` : ''}</div>
            <div class="row wrap">
              <button class="btn tiny" data-test-source="${esc(source.id)}">Test</button>
              <button class="btn tiny ghost" data-drop-source="${esc(source.id)}">Remove</button>
            </div>
          </article>`
        )
        .join('')
    : `<p class="empty-note">No connections yet. GitHub, OpenAI, or a local OpenCode server.</p>`;
}

function renderRoots(list = []) {
  sourceUi.roots = list;
  $('#roots').innerHTML = list
    .map(
      (root) => `<article class="task">
        <div class="task-top"><span class="task-title">${esc(root.label)}</span><span class="badge">${root.builtin ? 'project' : root.broad ? 'whole drive' : 'folder'}</span></div>
        <div class="task-detail">${esc(root.path)}</div>
        <div class="row wrap">
          ${root.builtin ? '' : `<button class="btn tiny ghost" data-drop-root="${esc(root.id)}">Remove</button>`}
        </div>
      </article>`
    )
    .join('');
  const select = $('#doc-root');
  const previous = select.value;
  select.innerHTML = `${list.map((root) => `<option value="${esc(root.id)}">${esc(root.label)}</option>`).join('')}<option value="all">all paths</option>`;
  if (previous && [...select.options].some((option) => option.value === previous)) select.value = previous;
}

function renderFixes(list = []) {
  sourceUi.fixes = list;
  $('#fixes').innerHTML = list.length
    ? list
        .map(
          (fix) => `<article class="task" data-fix="${esc(fix.id)}">
            <div class="task-top"><span class="task-title">${esc(fix.title)}</span><span class="badge">${fix.readOnly ? 'safe' : 'changes pc'}</span></div>
            <div class="task-detail">${esc(fix.problem)} — ${esc(fix.why)}</div>
            ${fix.commands.map((command) => `<code class="cmd">${esc(command)}</code>`).join('')}
            <div class="row wrap">
              ${fix.readOnly ? `<button class="btn tiny" data-run-fix="${esc(fix.id)}">Run</button>` : `<span class="small dim">listed only — run it yourself</span>`}
            </div>
            <div id="fix-out-${esc(fix.id)}"></div>
          </article>`
        )
        .join('')
    : `<p class="empty-note">No fix matches that.</p>`;
}

function renderRemote(out) {
  if (!out?.ok) {
    $('#remote').innerHTML = `<p class="empty-note">${esc(out?.error || 'Nothing read.')}</p>`;
    return;
  }
  if (Array.isArray(out.models)) {
    $('#remote').innerHTML = `<article class="task"><div class="task-top"><span class="task-title">Models</span><span class="badge">${out.count}</span></div>
      <div class="task-detail">${out.models.map((id) => esc(id)).join(' · ') || 'none'}</div></article>`;
    return;
  }
  const local = out.local;
  const github = out.github;
  const localCard = local?.ok
    ? `<article class="task">
        <div class="task-top"><span class="task-title">${esc(local.name)}</span><span class="badge">local</span></div>
        <div class="task-detail">${local.files} files · ${local.tests} test files · ${Object.entries(local.languages).map(([name, count]) => `${esc(name)} ${count}`).join(' · ') || 'no code yet'}</div>
        ${local.manifest ? `<div class="task-detail">${esc(local.manifest.file)} ${esc(local.manifest.name)} ${esc(local.manifest.version)} · scripts: ${local.manifest.scripts.map((name) => esc(name)).join(', ') || 'none'}</div>` : ''}
        ${local.notes.length ? `<div class="task-detail">${local.notes.map((note) => esc(note)).join(' · ')}</div>` : ''}
      </article>`
    : `<p class="empty-note">${esc(local?.error || 'Local project not read.')}</p>`;
  const gitCard = github
    ? `<article class="task">
        <div class="task-top"><span class="task-title">${esc(github.repo.fullName)}</span><span class="badge">${github.repo.private ? 'private' : 'public'}</span></div>
        <div class="task-detail">${esc(github.repo.description || 'no description')}</div>
        <div class="task-detail">★ ${github.repo.stars} · forks ${github.repo.forks} · open ${github.repo.openIssues} · ${esc(github.repo.defaultBranch)}${github.branchCount !== null ? ` · ${github.branchCount} branches` : ''}</div>
        <div class="task-detail">${Object.keys(github.languages).map((name) => esc(name)).join(', ') || 'languages not reported'}</div>
        ${github.commits.map((commit) => `<div class="task-detail">${esc(commit.sha)} ${esc(commit.message)} — ${esc(commit.author)}</div>`).join('')}
        ${github.issues.map((issue) => `<div class="task-detail">#${issue.number} ${esc(issue.title)}</div>`).join('')}
        ${github.errors.length ? `<div class="task-detail">partial: ${github.errors.map((error) => esc(error)).join(' · ')}</div>` : ''}
      </article>`
    : '';
  $('#remote').innerHTML = localCard + gitCard;
}

async function loadSources() {
  const state = await attempt('/api/sources');
  if (!state.ok) {
    toast(state.error || 'Sources are unavailable.', 'bad');
    return;
  }
  sourceUi.loaded = true;
  sourceUi.kinds = state.kinds || [];
  const select = $('#source-kind');
  select.innerHTML = sourceUi.kinds.map((kind) => `<option value="${esc(kind.id)}">${esc(kind.label)}</option>`).join('');
  renderSources(state.sources);
  renderRoots(state.roots);
  if (!$('#fixes').children.length) renderFixes((await attempt('/api/sources/fixes')).fixes || []);
  await loadMachine();
}

async function addSource() {
  const out = await attempt('/api/sources', {
    method: 'POST',
    body: {
      name: $('#source-name').value.trim(),
      kind: $('#source-kind').value,
      baseUrl: $('#source-base').value.trim(),
      token: $('#source-token').value,
      probe: $('#source-probe').value.trim(),
    },
  });
  if (!out.ok) return toast(out.error, 'bad');
  $('#source-name').value = '';
  $('#source-token').value = '';
  $('#source-base').value = '';
  $('#source-probe').value = '';
  renderSources(out.sources || (await attempt('/api/sources')).sources);
  toast(`Added ${out.source.name}. ${out.note || ''}`.trim());
}

async function testConnection(id) {
  const out = await attempt(`/api/sources/${encodeURIComponent(id)}/test`, { method: 'POST' });
  if (out.connection) renderSources((await attempt('/api/sources')).sources);
  toast(out.ok ? `${out.connection.name}: ${out.detail}` : `${out.connection?.name || 'connection'}: ${out.error}`, out.ok ? 'ok' : 'bad');
}

async function addRoot(confirm = false) {
  const out = await attempt('/api/sources/roots', { method: 'POST', body: { path: $('#root-path').value.trim(), label: $('#root-label').value.trim(), confirm } });
  if (out.needsConfirm) {
    if (window.confirm(`${out.error}\n\nRead-only: nothing there can be written.`)) return addRoot(true);
    return;
  }
  if (!out.ok) return toast(out.error, 'bad');
  $('#root-path').value = '';
  $('#root-label').value = '';
  renderRoots(out.roots || (await attempt('/api/sources/roots')).roots);
  toast(`${out.root.label} is readable now.`);
}

async function docSearch() {
  const out = await attempt('/api/sources/docs/search', { method: 'POST', body: { query: $('#doc-query').value.trim(), root: $('#doc-root').value, limit: 40 } });
  if (!out.ok) return toast(out.error, 'bad');
  $('#doc-hits').innerHTML = out.hits.length
    ? out.hits
        .map(
          (hit) => `<article class="task hit" data-open-doc="${esc(hit.file)}">
            <div class="task-top"><span class="task-title">${esc(hit.file.split(/[\\/]/).pop())}</span><span class="badge">${esc(hit.rootLabel)}:${hit.line}</span></div>
            <div class="task-detail">${esc(hit.text)}</div>
          </article>`
        )
        .join('')
    : `<p class="empty-note">Nothing in ${esc(out.root)} mentions “${esc(out.query)}”.</p>`;
  toast(`${out.hits.length} hit(s) in ${out.files.length} file(s).`);
}

async function openDoc(file) {
  const out = await attempt(`/api/sources/docs?file=${encodeURIComponent(file)}`);
  const view = $('#doc-view');
  view.hidden = false;
  view.textContent = out.ok ? `${out.name} · ${out.lines} lines\n\n${out.text}` : out.error || 'Could not read that document.';
}

$('#machine-refresh').addEventListener('click', () => loadMachine(true));
$('#source-add').addEventListener('click', addSource);
$('#root-add').addEventListener('click', () => addRoot(false));
$('#doc-search').addEventListener('click', docSearch);
$('#fix-search').addEventListener('click', async () => {
  const out = await attempt(`/api/sources/fixes?problem=${encodeURIComponent($('#fix-query').value.trim())}`);
  renderFixes(out.fixes || []);
});

$('#sources').addEventListener('click', (event) => {
  const test = event.target.closest('[data-test-source]');
  if (test) return testConnection(test.dataset.testSource);
  const drop = event.target.closest('[data-drop-source]');
  if (drop) {
    return attempt(`/api/sources/${encodeURIComponent(drop.dataset.dropSource)}`, { method: 'DELETE' }).then(async (out) => {
      if (!out.ok) return toast(out.error, 'bad');
      renderSources((await attempt('/api/sources')).sources);
      toast('Connection removed.');
    });
  }
});

$('#roots').addEventListener('click', async (event) => {
  const drop = event.target.closest('[data-drop-root]');
  if (!drop) return;
  const out = await attempt(`/api/sources/roots/${encodeURIComponent(drop.dataset.dropRoot)}`, { method: 'DELETE' });
  if (!out.ok) return toast(out.error, 'bad');
  renderRoots((await attempt('/api/sources/roots')).roots);
});

$('#fixes').addEventListener('click', async (event) => {
  const run = event.target.closest('[data-run-fix]');
  if (!run) return;
  const id = run.dataset.runFix;
  const slot = $(`#fix-out-${id}`);
  slot.innerHTML = '<p class="small dim">running…</p>';
  const out = await attempt(`/api/sources/fixes/${encodeURIComponent(id)}/run`, { method: 'POST', body: {} });
  if (out.manual) {
    slot.innerHTML = `<p class="small dim">${esc(out.error)}</p>`;
    return;
  }
  if (!out.results) {
    slot.innerHTML = `<p class="small dim">${esc(out.error || 'No output.')}</p>`;
    return;
  }
  slot.innerHTML = out.results
    .map(
      (result) => `<div class="task-detail">${esc(result.command)} · ${result.ok ? 'ok' : 'failed'}${result.skipped ? ` · ${esc(result.skipped)}` : ''}</div>
        ${result.output ? `<pre class="fix-output">${esc(result.output)}</pre>` : ''}`
    )
    .join('');
});

$('#doc-hits').addEventListener('click', (event) => {
  const hit = event.target.closest('[data-open-doc]');
  if (hit) openDoc(hit.dataset.openDoc);
});

$('#repo-load').addEventListener('click', async () => {
  const out = await attempt('/api/sources/project', { method: 'POST', body: { project: ui.project, repo: $('#repo-name').value.trim() } });
  renderRemote(out);
  if (!out.local?.ok && !out.github) toast(out.error || 'Nothing read.', 'bad');
});

$('#models-load').addEventListener('click', async () => {
  const out = await attempt('/api/sources/openai');
  if (!out.ok) return toast(out.error || 'No OpenAI connection answered.', 'bad');
  renderRemote({ ok: true, models: [...out.chat, ...out.embedding].slice(0, 40), count: out.count });
});

// Loading is lazy: machine stats cost a PowerShell call, so the tab pays for it.
document.querySelector('.tab[data-tab="sources"]')?.addEventListener('click', () => {
  if (!sourceUi.loaded) loadSources();
});

/* ------------------------------------------------------------------- packs */

// A pack is a program turned into files: the build already ran its test and
// reviewed the result, so the card leads with that rather than with a promise.
function packCard(pack) {
  const review = pack.review || null;
  const findings = review && !review.ok ? [review.why, ...(review.findings || [])].filter(Boolean).slice(0, 4) : [];
  const files = (pack.files || [])
    .map((name) => `<a class="btn tiny ghost" href="/api/packs/${encodeURIComponent(pack.id)}/file/${encodeURIComponent(name)}" target="_blank" rel="noreferrer">${esc(name)}</a>`)
    .join('');
  const testLine = pack.test
    ? `<div class="hint">${pack.test.ok ? 'test passed' : 'test failed'} · exit ${esc(pack.test.code)}${pack.test.durationMs != null ? ` · ${pack.test.durationMs} ms` : ''}</div>`
    : '<div class="hint">not tested yet</div>';
  return `<article class="pack" data-pack="${esc(pack.id)}" data-status="${esc(pack.status)}">
    <div class="pack-head"><strong>${esc(pack.name)}</strong><span class="badge">${esc(pack.status)}</span>${pack.retried ? '<span class="badge">retried once</span>' : ''}<span class="hint">${pack.steps} step(s) · ${time(pack.builtAt)}</span></div>
    ${pack.intent ? `<div class="hint">${esc(pack.intent)}</div>` : ''}
    ${testLine}
    ${findings.length ? `<ul class="pack-findings small">${findings.map((line) => `<li>${esc(line)}</li>`).join('')}</ul>` : ''}
    ${(pack.suggestions || []).length ? `<details><summary class="small">${pack.suggestions.length} suggestion(s)</summary><ul class="small">${pack.suggestions.map((line) => `<li>${esc(line)}</li>`).join('')}</ul></details>` : ''}
    <div class="row wrap">${files}</div>
    <div class="row wrap">
      <button class="btn tiny" data-pack-test="${esc(pack.id)}">Test again</button>
      <button class="btn tiny ghost" data-pack-retry="${esc(pack.id)}">Rebuild &amp; retry</button>
      <button class="btn tiny ghost" data-pack-open="${esc(pack.id)}">Show output</button>
    </div>
  </article>`;
}

function showPackOutput(pack) {
  if (!el.packOutput) return;
  const output = pack?.test?.output || '';
  el.packOutput.hidden = !output;
  el.packOutput.textContent = output;
}

function renderPacks(list = [], activeId = null) {
  const badge = $('#tab-packs');
  if (badge) badge.textContent = list.length || '';
  if (!el.packList) return;
  el.packList.innerHTML = list.length
    ? list.map(packCard).join('')
    : '<p class="empty-note">No pack yet. Pick a program and build one: its test runs here.</p>';
  const active = list.find((pack) => pack.id === activeId) || list[0] || null;
  showPackOutput(active);
}

async function loadPackPrograms() {
  if (!el.packProgram) return;
  try {
    const out = await api('/api/packs/programs');
    const programs = out.programs || [];
    el.packProgram.innerHTML = programs.length
      ? programs
          .map((program) => `<option value="${esc(program.id)}">${esc(program.name)} · ${program.steps} step(s)${program.archived ? ' · archived' : ''}</option>`)
          .join('')
      : '<option value="">No program in the Builder yet</option>';
  } catch (error) {
    toast(error.message, 'bad');
  }
}

async function loadPacks() {
  try {
    const out = await api('/api/packs');
    const packs = out.packs || [];
    renderPacks(packs, ui.activePack);
    return packs;
  } catch (error) {
    toast(error.message, 'bad');
    return [];
  }
}

async function buildPackFromProgram() {
  const button = $('#pack-build');
  const workflowId = el.packProgram?.value;
  if (!workflowId) return toast('Build a program in the Builder first.', 'bad');
  button.disabled = true;
  button.textContent = 'Building…';
  try {
    const out = await api('/api/packs/build', { method: 'POST', body: { workflowId } });
    ui.activePack = out.pack.id;
    await loadPacks();
    toast(
      out.pack.status === 'passed'
        ? `Packed ${out.pack.name}; its test passed${out.pack.retried ? ' after one retry' : ''}.`
        : `Packed ${out.pack.name}, but its test did not pass. Review says why.`,
      out.pack.status === 'passed' ? 'ok' : 'bad'
    );
  } catch (error) {
    toast(error.message, 'bad');
  } finally {
    button.disabled = false;
    button.textContent = 'Build pack';
  }
}

async function runPackAction(button, kind) {
  const id = button.dataset.packTest || button.dataset.packRetry;
  button.disabled = true;
  try {
    const out = await api(`/api/packs/${encodeURIComponent(id)}/${kind}`, { method: 'POST', body: {} });
    ui.activePack = out.pack.id;
    await loadPacks();
    toast(out.pack.status === 'passed' ? `${out.pack.name}: test passed.` : `${out.pack.name}: test failed.`, out.pack.status === 'passed' ? 'ok' : 'bad');
  } catch (error) {
    button.disabled = false;
    toast(error.message, 'bad');
  }
}

el.packList?.addEventListener('click', (event) => {
  const testButton = event.target.closest('[data-pack-test]');
  if (testButton) return runPackAction(testButton, 'test');
  const retryButton = event.target.closest('[data-pack-retry]');
  if (retryButton) return runPackAction(retryButton, 'retry');
  const openButton = event.target.closest('[data-pack-open]');
  if (openButton) {
    ui.activePack = openButton.dataset.packOpen;
    return loadPacks();
  }
});

$('#pack-build')?.addEventListener('click', buildPackFromProgram);
$('#pack-refresh')?.addEventListener('click', () => {
  loadPackPrograms();
  loadPacks();
});

// Read lazily: the programs and the packs only matter when the tab is open.
document.querySelector('.tab[data-tab="packs"]')?.addEventListener('click', () => {
  loadPackPrograms();
  loadPacks();
});

/* -------------------------------------------------------------------- misc */

document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    try { localStorage.setItem(TAB_KEY, tab.dataset.tab); } catch { /* optional preference */ }
    document.querySelectorAll('.tab').forEach((other) => other.classList.toggle('active', other === tab));
    document.querySelectorAll('[data-panel]').forEach((panel) => {
      panel.hidden = panel.dataset.panel !== tab.dataset.tab;
    });
  });
});

$('#watch-toggle').addEventListener('change', async (event) => {
  try {
    if (event.target.checked) {
      const out = await api('/api/workbench/watch', {
        method: 'POST',
        body: { project: ui.project, autoRepair: $('#auto-repair').checked, advanced: $('#advanced').checked },
      });
      ui.watches = [...(ui.watches || []).filter((watch) => (watch?.project || '') !== (ui.project || '')), out.watcher].filter(Boolean);
      toast(`Watching ${out.watcher.project || 'the root'} for test files.`);
    } else {
      await api(`/api/workbench/watch?project=${encodeURIComponent(ui.project)}`, { method: 'DELETE' });
      ui.watches = (ui.watches || []).filter((watch) => (watch?.project || '') !== (ui.project || ''));
      toast('Stopped watching.');
    }
  } catch (error) {
    event.target.checked = !event.target.checked;
    toast(error.message, 'bad');
  }
});

$('#refresh').addEventListener('click', () => loadDir(ui.project));

window.addEventListener('beforeunload', (event) => {
  if (!ui.dirty) return;
  event.preventDefault();
  event.returnValue = '';
});

boot();

// Mirror screenshots and OCR results are shared with this page. Refresh the
// extracted info boxes as the stream changes, even while another workbench tab
// is selected; the bottom screenshot strip also listens directly for frames.
if ('EventSource' in window) {
  const mirrorEvents = new EventSource('/api/mirror/stream');
  let mirrorRefreshTimer = null;
  mirrorEvents.onmessage = (event) => {
    try {
      const message = JSON.parse(event.data);
      if (!['frame', 'changed', 'snapshot'].includes(message.type)) return;
      clearTimeout(mirrorRefreshTimer);
      mirrorRefreshTimer = setTimeout(() => {
        loadExtraction({ force: true });
        window.dispatchEvent(new CustomEvent('sightline:mirror-update', { detail: message }));
      }, 180);
    } catch { /* the next frame event will try again */ }
  };
}
