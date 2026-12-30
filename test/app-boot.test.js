import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

/** The source of one top-level function, up to the next one, async keyword included. */
function functionSource(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} is defined`);
  const isAsync = source.slice(Math.max(0, start - 6), start) === 'async ';
  const from = isAsync ? start - 6 : start;
  const rest = source.slice(start + 10);
  const next = rest.match(/\r?\nfunction /);
  return next ? source.slice(from, start + 10 + next.index + 1) : source.slice(from);
}

// Exercise the actual browser boot and state-refresh functions with stalled
// optional endpoints, without requiring a browser or a running server.
test('boot renders state without waiting for optional startup requests', async () => {
  const source = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const refresh = source.slice(source.indexOf('async function refresh(options = {})'), source.indexOf('async function loadHealth()'));
  const boot = source.slice(source.indexOf('async function boot()'), source.indexOf('\nboot();'));
  assert.match(refresh, /^async function refresh/);
  assert.match(boot, /^async function boot/);
  const pending = new Promise(() => {});
  const calls = [];
  const listeners = new Map();
  const timers = [];
  const ui = { view: 'builder', data: null, rev: null };
  const context = {
    ui,
    api: async (path) => { calls.push(path); return { ok: true, rev: 1, counts: {} }; },
    loadAuth: () => { calls.push('auth'); return pending; },
    loadCaptures: () => { calls.push('captures'); return pending; },
    loadHealth: () => { calls.push('health'); return pending; },
    loadChat: () => { calls.push('chat'); return pending; },
    loadVision: () => { calls.push('vision'); return pending; },
    render: () => calls.push(ui.data ? 'render-state' : 'render-loading'),
    document: { activeElement: null, hidden: false, addEventListener: (type, listener) => listeners.set(type, listener) },
    window: {},
    setTimeout: (callback, delay) => { timers.push({ callback, delay, cancelled: false }); return timers.length; },
    clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].cancelled = true; },
    setInterval: () => {},
    toast: () => {},
  };
  vm.runInNewContext(`${refresh}\n${boot}\nboot();`, context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(calls.includes('render-loading'));
  assert.ok(calls.includes('/api/state'));
  assert.ok(calls.includes('render-state'));
  assert.ok(timers.some(({ delay, cancelled }) => delay === 3000 && !cancelled), 'the regular recovery poll stays scheduled');
  listeners.get('pointermove')({ type: 'pointermove' });
  assert.ok(timers.some(({ delay, cancelled }) => delay === 850 && !cancelled), 'movement schedules an early refresh after settling');
  listeners.get('input')({ type: 'input' });
  assert.equal(timers.filter(({ delay, cancelled }) => delay === 850 && !cancelled).length, 1, 'each new input restarts the settle timer');
  assert.deepEqual(calls.filter((call) => ['auth', 'captures', 'health', 'chat'].includes(call)).sort(), ['auth', 'captures', 'chat', 'health']);
});

test('window actions and drag-copy have editor metadata', async () => {
  const source = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const definitions = source.slice(source.indexOf('const TYPE_META ='), source.indexOf('function stepSummary('));
  const context = {};
  vm.runInNewContext(`${definitions}\nglobalThis.editor = { TYPE_META, FIELDS, DEFAULTS };`, context);
  const editor = context.editor;
  for (const type of ['windowAction', 'dragCopy']) {
    assert.ok(editor.TYPE_META[type]);
    assert.ok(editor.FIELDS[type]?.length);
    assert.ok(editor.DEFAULTS[type]);
  }
  assert.ok(editor.FIELDS.windowAction.some((field) => field.key === 'action'));
  assert.ok(editor.FIELDS.dragCopy.some((field) => field.key === 'outputVar'));
  // Every coordinate step can be recorded inside its window instead of on the
  // screen, which is what lets it survive the window being moved.
  for (const type of ['click', 'doubleClick', 'rightClick', 'move', 'drag', 'scroll']) {
    const anchor = editor.FIELDS[type].find((field) => field.key === 'anchor');
    assert.ok(anchor, `${type} offers a window anchor`);
    assert.deepEqual([...anchor.options], ['screen', 'window'], 'the editor offers both anchors');
    assert.equal(anchor.default, 'screen', 'existing steps keep absolute coordinates');
  }
});

test('unavailable desktop control is not presented as live mode', () => {
  const source = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const header = source.slice(source.indexOf('function renderHeader()'), source.indexOf('/* ------------------------------------------------------------------ views */'));
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, { textContent: '', title: '', disabled: false, className: '', classList: { toggle() {} } });
    return elements.get(id);
  };
  const ui = {
    data: {
      settings: { dryRun: false, targetPlatform: 'win32' },
      platform: { backend: 'linux', platform: 'linux', label: 'Linux', available: false, reason: 'Linux needs X11 and xdotool.' },
      counts: {},
    },
  };
  const context = { ui, $: element, document: { querySelectorAll: () => [] } };
  vm.runInNewContext(`${header}\nrenderHeader();`, context);
  assert.equal(element('#mode-label').textContent, 'Simulated · check live');
  assert.equal(element('#mode-pill').disabled, false);
  assert.match(element('#mode-pill').title, /Linux needs X11 and xdotool/);
  assert.match(element('#mode-pill').title, /does not connect another computer/);
  assert.equal(element('#target-os-select').value, 'win32');
  assert.equal(element('#platform-tag').textContent, 'Windows 11 plan · executor offline');
  ui.data.settings.dryRun = true;
  vm.runInNewContext(`${header}\nrenderHeader();`, context);
  assert.equal(element('#mode-label').textContent, 'Simulated · check live');
  assert.equal(element('#mode-pill').disabled, false);
});

test('planning target selection persists without changing executor availability', async () => {
  const app = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(html, /id="target-os-select"/);
  assert.match(html, /value="win32">Plan for Windows 11/);
  assert.match(app, /api\/live\/check/);
  assert.match(app, /or \$\{sim \? 'live' : 'simulated'\}/);
  const start = app.indexOf("document.addEventListener('change'");
  const end = app.indexOf("document.addEventListener('input'", start);
  const handlers = {};
  const calls = [];
  const ui = { data: { platform: { backend: 'linux', available: false }, settings: { targetPlatform: 'win32' } } };
  const context = {
    ui,
    document: { addEventListener: (type, handler) => { handlers[type] = handler; } },
    api: async (url, options) => { calls.push({ url, options }); return { ok: true }; },
    toast: (message) => calls.push(message),
    refresh: async () => calls.push('refresh'),
  };
  vm.runInNewContext(app.slice(start, end), context);
  const select = { dataset: { scope: 'target-os' }, value: 'linux', disabled: false };
  handlers.change({ target: select });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls[0].url, '/api/settings');
  assert.equal(calls[0].options.body.targetPlatform, 'linux');
  assert.equal(ui.data.platform.backend, 'linux');
  assert.equal(ui.data.settings.targetPlatform, 'linux');
  assert.equal(calls.at(-1), 'refresh');
});

test('live requests call the readiness endpoint before refusing an unavailable backend', async () => {
  const source = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8').split(String.fromCharCode(13, 10)).join(String.fromCharCode(10));
  const start = source.indexOf('async function queueRun(id, mode)');
  const end = source.indexOf('\n}\n\n/* ------------------------------------------------------------------ events */', start) + 2;
  const calls = [];
  const ui = { data: { platform: { available: false, reason: 'No X11 display.' } }, runStarting: false };
  const context = {
    ui,
    api: async (url) => { calls.push(url); return { ok: true, available: false, reason: 'No X11 display.' }; },
    toast: (message) => calls.push(message),
    render: () => {},
  };
  await vm.runInNewContext(`${source.slice(start, end)}\nqueueRun('wf', 'live');`, context);
  assert.deepEqual(calls, ['/api/live/check', 'Live check failed: No X11 display.']);
});

test('sync settings show opt-in incoming updates and execution warning', () => {
  const source = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const start = source.indexOf('function sharingPanel()');
  const end = source.indexOf('\nfunction settingsFields(', start);
  const ui = { data: { gitSync: { enabled: false }, settings: { autoPull: false }, share: {} }, settingsDraft: null };
  const context = { ui, esc: (value) => String(value), fmtTime: (value) => value };
  const panel = vm.runInNewContext(`${source.slice(start, end)}\nsharingPanel();`, context);
  assert.match(panel, /not a security sandbox/);
  assert.match(panel, /auto-sync off/);
  assert.match(panel, /data-key="autoPull"\s*\/>/);
  assert.match(panel, /value="10000" selected/);
});

test('header renders and clears the relay review badge', () => {
  const source = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const header = source.slice(source.indexOf('function renderHeader()'), source.indexOf('/* ------------------------------------------------------------------ views */'));
  assert.match(header, /^function renderHeader/);
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, { textContent: '', className: '', classList: { toggle() {} } });
    return elements.get(id);
  };
  const ui = {
    data: { settings: { dryRun: true }, counts: { activeRuns: 2 }, relay: { openReviews: 3 } },
    view: 'relay',
    auth: { authenticated: true, username: 'operator' },
  };
  const context = { ui, $: element, document: { querySelectorAll: () => [] } };
  vm.runInNewContext(`${header}\nrenderHeader();`, context);
  assert.equal(element('#badge-relay').textContent, '3');
  assert.equal(element('#admin-btn').textContent, 'Admin · operator');
  assert.equal(element('#engine-label').textContent, '2 run active');
  ui.data.relay.openReviews = 0;
  vm.runInNewContext('renderHeader();', context);
  assert.equal(element('#badge-relay').textContent, '');
  delete ui.data.relay;
  vm.runInNewContext('renderHeader();', context);
  assert.equal(element('#badge-relay').textContent, '');
});

test('a lost console server warns once instead of on every poll', async () => {
  const source = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  // The app's own render() and refresh(), not stand-ins: the assertions below
  // read what the page would actually paint. The slice stops at loadHealth()
  // (the last thing refresh() needs, liveSignature(), is just above it); what
  // follows redeclares sandbox-level consts and a fresh sandbox per poll would
  // die with "already been declared".
  const code = `${source.slice(source.indexOf('function render() {'), source.indexOf('async function loadHealth()')).replace(/\r\n/g, '\n')}\nfunction esc(value) { return String(value == null ? '' : value); }\n`;
  assert.match(code, /^function render\(\) \{/, 'render() is taken from the app, not stubbed');
  assert.match(code, /async function refresh\(options = \{\}\) \{/, 'refresh() is taken from the app, not stubbed');

  // The sandbox gets the test's own `ui` and a `$` that answers from two
  // stand-in elements, so the state refresh() sets is the state asserted on.
  // Only the network and the toast are stubbed, which is what lets this test
  // say exactly which request failed and count how often the page complained.
  const toasts = [];
  let reached = 0;
  const engine = { textContent: '', previousElementSibling: { className: '' } };
  const view = { innerHTML: '' };
  const ui = { view: 'builder', data: null, rev: null };
  let offline = true;
  // A loaded state complete enough for the builder view to paint itself, so the
  // reconnect repaints the page the way the browser would.
  const state = {
    ok: true,
    rev: 1,
    counts: {},
    gitSync: { status: 'idle', ahead: 0, behind: 0 },
    live: { running: false },
    relay: {},
    pipeline: {},
    activity: [],
    workflows: [],
    runs: [],
    proposals: [],
    suggestions: [],
    settings: { dryRun: true },
    platform: { available: true, backend: 'win32' },
    tools: [],
  };
  const poll = () => vm.runInNewContext(`const ui = globalThis.ui;\nconst $ = (selector) => document.querySelector(selector);\nlet lastRenderState = null;\nlet lastViewHtml = null;\n${code}\n(async () => { await refresh(); })()`, {
    ui,
    // The app's api() is in the sandbox too and builds its timeout with an
    // AbortController; fetch is never reached because api() is the stub.
    AbortController,
    setTimeout,
    clearTimeout,
    location: { href: 'http://localhost/' },
    api: async () => (offline ? { ok: false, error: 'Failed to fetch' } : state),
    toast: (message, kind) => toasts.push({ message, kind }),
    renderHeader: () => { reached += 1; },
    document: {
      activeElement: null,
      hidden: false,
      // render() asks for #view; refresh() asks for #engine-label so the rail
      // can say the console is offline without repainting the view.
      querySelector: (selector) => (selector === '#view' ? view : selector === '#engine-label' ? engine : null),
    },
  });

  await poll();
  assert.deepEqual(toasts.map((entry) => entry.message), ['Failed to fetch']);
  assert.equal(engine.textContent, 'console offline · retrying');
  assert.equal(engine.previousElementSibling.className, 'dot bad');
  // With no state yet the page would sit on "Connecting…" forever, so the first
  // failure replaces it with the down state, and says why.
  assert.match(view.innerHTML, /Console server is down\./);
  assert.match(view.innerHTML, /Failed to fetch/);
  assert.match(view.innerHTML, /data-act="refresh"/, 'the down state offers a way to retry');
  assert.equal(ui.offlineError, 'Failed to fetch');

  // The poll after it stays quiet: the toast is not repeated, and the down
  // state it already shows is the same text, so nothing changes on screen.
  const painted = view.innerHTML;
  await poll();
  assert.equal(view.innerHTML, painted, 'a second failed poll paints the same down state');
  assert.deepEqual(toasts.map((entry) => entry.message), ['Failed to fetch']);

  offline = false;
  await poll();
  assert.deepEqual(toasts.map((entry) => entry.message), ['Failed to fetch', 'Reconnected to the console server.']);
  // renderHeader() runs once from refresh() on reconnect and once from the
  // render() that follows it: two repaints of the rail, as on the real page.
  assert.equal(reached, 2, 'the rail label is repainted on reconnect');
  assert.equal(ui.offline, false);
  assert.equal(ui.offlineError, '');
  assert.equal(ui.data.rev, 1, 'the state the page could not load while away is loaded on reconnect');

  // Once there is state, a lost server must not repaint: the poll runs every
  // couple of seconds and rebuilding the view under the pointer is what made
  // the page drift. The rail and the toast still say what happened.
  offline = true;
  view.innerHTML = 'painted state';
  await poll();
  await poll();
  assert.equal(view.innerHTML, 'painted state', 'a poll that loses the server leaves the painted view alone');
  assert.equal(engine.textContent, 'console offline · retrying');
  assert.deepEqual(toasts.map((entry) => entry.message), ['Failed to fetch', 'Reconnected to the console server.', 'Failed to fetch']);
});

test('in-memory status of a running job still reaches its view', async () => {
  const source = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const refresh = source.slice(source.indexOf('async function refresh(options = {})'), source.indexOf('async function loadHealth()'));
  const state = {
    ok: true,
    rev: 7,
    counts: {},
    gitSync: { status: 'idle', ahead: 0, behind: 0, lastCheckAt: null },
    sentinel: { busy: false },
    live: { running: false },
    relay: {},
    pipeline: {},
    activity: [],
  };
  const ui = { view: 'sentinel', data: null, rev: null };
  let renders = 0;
  // A fresh sandbox per poll: a re-used one keeps the previous script's
  // top-level declarations, and the second run would redeclare LIVE_FIELDS.
  const poll = () =>
    vm.runInNewContext(`${refresh}\n(async () => { await refresh(); })()`, {
      ui,
      api: async () => state,
      toast: () => {},
      render: () => { renders += 1; },
      renderHeader: () => {},
      $: () => null,
      document: { activeElement: null, hidden: false },
    });

  await poll();
  assert.equal(renders, 1, 'the first poll paints the view');
  await poll();
  assert.equal(renders, 1, 'an unchanged state does not repaint');

  state.sentinel.busy = true;
  await poll();
  assert.equal(renders, 2, 'the suite starting is shown');
  await poll();
  assert.equal(renders, 2);

  ui.view = 'builder';
  await poll();
  assert.equal(renders, 3, 'a new view is painted once');
  await poll();
  assert.equal(renders, 3);

  state.gitSync.status = 'push-failed';
  await poll();
  assert.equal(renders, 4, 'the sync pill follows a push that starts failing');
  state.gitSync.lastCheckAt = '2026-11-25T20:00:00.000Z';
  await poll();
  assert.equal(renders, 4, 'a quiet sync tick does not repaint');

  state.live.running = true;
  await poll();
  assert.equal(renders, 5, 'a live watcher starting or stopping is shown');
  state.activity.push({ id: 'act_1' });
  await poll();
  assert.equal(renders, 5, 'unrelated activity does not repaint');
});

// The builder's third grid column holds the rail with Step / Rules / AI /
// Factors / Control. An earlier edit to the grid template dropped the rail
// without touching the rail itself, so the Control tab — and the vision engine
// card inside it — vanished from the page while every file still parsed.
test('the builder renders its right rail, and the Control tab renders the vision card', () => {
  const source = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const fn = (name) => functionSource(source, name);
  const ui = {
    data: {
      workflows: [{ id: 'wf_1', steps: [], runHistory: [] }],
      proposals: [],
      suggestions: [],
      settings: { dryRun: true },
      platform: { available: true, backend: 'win32' },
      tools: [],
    },
    selectedWorkflow: 'wf_1',
    railTab: 'control',
    control: { x: 0, y: 0, title: '', text: '' },
    vision: { running: false, stats: {}, goal: {}, current: null, elements: [], frameCount: 0 },
    visionSessions: [],
    visionSession: 'main',
    visionControl: {},
    visionReview: {},
  };
  const empty = () => '';
  const context = {
    ui,
    esc: (value) => String(value ?? ''),
    emptyState: empty,
    statusPill: empty,
    fmtTime: empty,
    renderBuilderMain: () => 'BUILDER-MAIN',
    renderInspector: empty,
    renderRules: empty,
    renderCopilot: empty,
    renderFactoringPanel: empty,
    renderLiveWatch: empty,
    renderLivePreview: empty,
    renderVisionEngine: () => 'VISION-ENGINE-CARD',
  };
  vm.runInNewContext(`${fn('renderBuilder')}\n${fn('renderBuilderRail')}\n${fn('renderControlPanel')}\nglobalThis.html = renderBuilder();`, context);
  const html = context.html;
  assert.match(html, /class="builder-grid"/);
  assert.match(html, /BUILDER-MAIN/);
  assert.match(html, /class="side-rail"/, 'the right rail is part of the grid');
  assert.match(html, /data-tab="control"/, 'the rail offers the Control tab');
  assert.match(html, /VISION-ENGINE-CARD/, 'the Control tab renders the vision engine card');
});

// A frame arrives two ways: pushed over the event stream, or read back by the
// poll on first paint. The card used to get the raw record from the poll and a
// summary from the push, so the same frame printed “[object Object]” as its
// moved-section count and as every label chip.
test('a polled frame is the shape the vision card reads, not a raw record', () => {
  const source = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const ui = { vision: null, visionSessions: [], visionSession: 'main', visionControl: {}, visionReview: {} };
  const context = { ui, esc: (value) => String(value ?? '') };
  vm.runInNewContext(
    `${functionSource(source, 'visionFrameSummary')}\n${functionSource(source, 'renderVisionEngine')}\n`,
    context
  );
  const raw = {
    seq: 4,
    file: 'vision/frame-000004.png',
    at: '2026-11-28T10:00:01.000Z',
    changedPct: 12,
    dirtySections: [{ col: 3, row: 2 }],
    labels: [{ text: 'Save', x: 0.7, y: 0.1, w: 0.1, h: 0.04 }],
    elements: [],
  };
  ui.vision = { running: true, fps: 4, frameCount: 3, stats: { changed: 3 }, goal: {}, current: context.visionFrameSummary(raw), elements: [] };
  const html = context.renderVisionEngine();
  assert.doesNotMatch(html, /\[object Object\]/, 'no raw record leaks into the markup');
  assert.match(html, /Frame #4/);
  assert.match(html, /1 section\(s\) moved/);
  assert.match(html, /Labels on this frame/);
  assert.match(html, /<span class="badge">Save<\/span>/);
});

test('the first paint reads a polled frame the same way as a pushed one', async () => {
  const source = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const context = {
    ui: { visionSession: 'main' },
    api: async () => ({
      ok: true,
      vision: {
        running: true,
        current: { seq: 7, changedPct: 9, dirtySections: [{ col: 1, row: 1 }, { col: 2, row: 1 }], labels: [{ text: 'Cancel', x: 0.8, y: 0.1, w: 0.1, h: 0.04 }] },
      },
      review: {},
      sessions: [],
      control: {},
      stream: {},
    }),
    openVisionStream: () => {},
    renderVisionEngine: () => '',
    document: { getElementById: () => null },
  };
  vm.runInNewContext(`${functionSource(source, 'visionFrameSummary')}\n${functionSource(source, 'loadVision')}\n`, context);
  await context.loadVision();
  assert.equal(context.ui.vision.current.seq, 7);
  assert.equal(context.ui.vision.current.dirtySections, 2, 'moved sections are a count, not a list of objects');
  assert.deepEqual([...context.ui.vision.current.labels], ['Cancel']);
});
