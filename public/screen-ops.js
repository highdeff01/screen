// Screen & operate, inside the main console.
//
// Two boxes: the last frame the mirror read (picture plus program name), and the
// operator that reads a program's fields, fills them in and checks the result.
// The console renders this view as one empty div, and this module owns
// everything inside it, so the console's own polling never wipes a half-typed
// form.

const ROOT_ID = 'screen-ops-root';
const POLL_MS = 4000;
// The tick both spots a new (empty) root and schedules the data poll. It is
// short so the panel appears as soon as the view is shown; POLL_MS still gates
// the requests, so this is not a four-times-faster poll.
const CHECK_MS = 200;

const state = {
  mounted: false,
  screen: null,
  shot: null,
  frames: [],
  operate: null,
  inspect: null,
  note: '',
  busy: false,
  form: { window: '', fields: '', submit: '', expect: '' },
};

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}

function clock(ms) {
  const date = new Date(Number(ms) || Date.now());
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

async function api(path, options) {
  try {
    const res = await fetch(path, options);
    const body = await res.json().catch(() => ({}));
    return { ...body, httpStatus: res.status };
  } catch {
    return { ok: false, httpStatus: 0, error: `Nothing answered at ${path} — is the console still running?` };
  }
}

function post(body) {
  return { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
}

function field(name) {
  return document.querySelector(`[data-sops-input="${name}"]`)?.value ?? '';
}

function skeleton() {
  const form = state.form;
  return `
  <div class="page-head">
    <div>
      <h1>Screen &amp; operate</h1>
      <p>The last frame the mirror read, and the window the AI can fill in and test by itself. Typing only happens while the switch is armed; every live step is logged with a screenshot.</p>
      <p class="small" data-part="note" aria-live="polite" style="margin-top:7px"></p>
    </div>
    <div class="page-head-actions">
      <button class="btn" data-sops="plan" title="Show what would happen, without touching the program">Plan</button>
      <button class="btn btn-primary" data-sops="run" title="Fill the fields and read the window back — needs live input armed">Fill + test</button>
      <button class="btn" data-sops="inspect">Read fields</button>
      <button class="btn" data-sops="shot">Screenshot</button>
      <button class="btn" data-sops="refresh">Refresh</button>
    </div>
  </div>
  <div class="sops-grid">
    <section class="card">
      <div class="card-head"><h3>Live screen</h3><span class="badge" data-part="screen-app">no frame yet</span></div>
      <div class="card-body" data-part="screen"></div>
    </section>
    <section class="card">
      <div class="card-head"><h3>Operate a program</h3><span class="badge" data-part="arm-badge">disarmed</span></div>
      <div class="card-body">
        <label class="sops-arm" data-part="arm-label"><input type="checkbox" data-sops="arm" /> <span>Arm live input</span><em>until the console restarts</em></label>
        <label class="field"><span>Window</span><input type="text" data-sops-input="window" placeholder="Leave empty for the window in front" value="${esc(form.window)}" /></label>
        <label class="field"><span>Fields</span><textarea rows="3" data-sops-input="fields" placeholder="Name = Dan&#10;Email = dan@example.com">${esc(form.fields)}</textarea></label>
        <div class="field-row">
          <label class="field"><span>Submit button</span><input type="text" data-sops-input="submit" placeholder="Save" value="${esc(form.submit)}" /></label>
          <label class="field"><span>Expect text</span><input type="text" data-sops-input="expect" placeholder="Saved Dan" value="${esc(form.expect)}" /></label>
        </div>
        <div class="sops-controls" data-part="controls" style="margin-top:9px"></div>
      </div>
    </section>
  </div>
  <section class="card" style="margin-top:13px">
    <div class="card-head"><h3>What it did</h3><span class="badge" data-part="log-count">nothing yet</span></div>
    <div class="card-body" data-part="log"></div>
  </section>
  <section class="card" style="margin-top:13px">
    <div class="card-head"><h3>Frames it read</h3><span class="badge" data-part="frame-count">none yet</span></div>
    <div class="card-body" data-part="frames"></div>
  </section>`;
}

function screenHtml() {
  // A mirror frame wins; the panel's own screenshot fills the box until the
  // mirror has read one, so the program and its picture are there either way.
  const screen = state.screen;
  const shot = !screen || !screen.image ? state.shot : null;
  const shown = screen && screen.image ? screen : shot;
  if (!shown || !shown.image) {
    return `<div class="empty"><strong>No frame yet</strong>Open <a href="./mirror.html" target="_blank" rel="noopener">Live mirror</a> and share the screen, or press “Screenshot” above. The picture and the program's name appear here.</div>`;
  }
  const when = screen && screen.image ? `read ${clock(shown.at)}` : `screenshot ${clock(shown.at)}`;
  return `
    <img class="sops-shot" src="${esc(shown.image)}" alt="Last frame read from ${esc(shown.app || 'the screen')}" />
    <div class="sops-meta">
      <span><strong>${esc(shown.app || 'unknown program')}</strong> · ${esc(when)}</span>
      <span>${esc(shown.file || '')}</span>
    </div>`;
}

// The succession of screens the reader worked through, newest first, so the
// information it pulled out can be traced back to the picture it came from.
function framesHtml() {
  const rows = state.frames || [];
  if (!rows.length) {
    return '<p class="empty-note small">No frame has been read yet. Every screen the mirror reads is kept here, newest on the left, with the program it came from.</p>';
  }
  return `<div class="sops-frames">${rows
    .map(
      (frame) =>
        `<a class="sops-frame" href="${esc(frame.image)}" target="_blank" rel="noopener" title="${esc(frame.app)} · ${esc(clock(frame.at))}">
          <img src="${esc(frame.image)}" alt="${esc(frame.app)}" loading="lazy" />
          <span>${esc(frame.app)}</span>
          <time>${esc(clock(frame.at))}</time>
        </a>`
    )
    .join('')}</div>`;
}

function controlsHtml() {
  const out = state.inspect;
  if (!out) return '';
  const controls = out.window?.controls || [];
  if (!controls.length) {
    return `<p class="empty-note small">${esc(out.window?.reason || 'No fields in that window.')}</p>`;
  }
  return `
    ${out.window?.loose ? '<p class="small dim" style="margin-bottom:7px">This program exposes no proper edit controls, so these were matched loosely — read the plan before running.</p>' : ''}
    ${controls
      .map(
        (control) =>
          `<span class="badge">${esc(control.name || control.controlType)}${control.paired ? ' · via label' : ''}${control.readonly ? ' · read-only' : ''}</span>`
      )
      .join('')}`;
}

function logHtml() {
  const rows = state.operate?.log || [];
  if (!rows.length) return '<p class="empty-note small">Nothing operated yet. “Plan” shows what would happen; arm the switch to run it.</p>';
  return rows
    .slice(0, 12)
    .map((row) => {
      const picture = row.shot ? `<a href="${esc(row.shot)}" target="_blank" rel="noopener">shot</a>` : '';
      return `<div class="sops-step"><span class="badge ${row.ok ? 'okbadge' : 'warnbadge'}">${row.ok ? 'ok' : 'fail'}</span><time>${esc(clock(row.at))}</time><span>${esc(row.text)} ${picture}</span></div>`;
    })
    .join('');
}

function paint() {
  const root = document.getElementById(ROOT_ID);
  if (!root || !state.mounted) return;
  const set = (part, html) => {
    const node = root.querySelector(`[data-part="${part}"]`);
    if (node) node.innerHTML = html;
  };
  set('screen', screenHtml());
  set('controls', controlsHtml());
  set('log', logHtml());
  set('frames', framesHtml());
  const frameCount = root.querySelector('[data-part="frame-count"]');
  if (frameCount) {
    const total = state.frames?.length || 0;
    frameCount.textContent = total ? `${total} read` : 'none yet';
  }
  const armed = Boolean(state.operate?.armed);
  const appBadge = root.querySelector('[data-part="screen-app"]');
  if (appBadge) appBadge.textContent = (state.screen || state.shot)?.app || 'no frame yet';
  const armBadge = root.querySelector('[data-part="arm-badge"]');
  if (armBadge) {
    armBadge.textContent = armed ? 'armed' : 'disarmed';
    armBadge.className = `badge ${armed ? 'warnbadge' : ''}`;
  }
  const armLabel = root.querySelector('[data-part="arm-label"]');
  if (armLabel) armLabel.classList.toggle('on', armed);
  const armBox = root.querySelector('[data-sops="arm"]');
  if (armBox && armBox.checked !== armed) armBox.checked = armed;
  const count = root.querySelector('[data-part="log-count"]');
  if (count) {
    const rows = state.operate?.log?.length || 0;
    count.textContent = rows ? `${rows} step${rows === 1 ? '' : 's'}` : 'nothing yet';
  }
  const note = root.querySelector('[data-part="note"]');
  if (note) {
    const failed = state.operate?.lastShot;
    note.textContent = state.note || (failed ? `Last screenshot ${clock(failed.at)}` : '');
    note.classList.toggle('muted', !state.note);
  }
}

async function refresh() {
  const [board, operate] = await Promise.all([api('/api/extraction'), api('/api/operate')]);
  if (!board.ok && !operate.ok) {
    state.note = board.error || operate.error || 'The console did not answer.';
  } else {
    state.screen = board.screen || null;
    if (Array.isArray(board.frames)) state.frames = board.frames;
    state.operate = operate.armed === undefined ? state.operate : operate;
    const lastShot = operate?.lastShot;
    if (lastShot?.name) {
      state.shot = {
        app: lastShot.app || '',
        at: lastShot.at || null,
        image: `/api/operate/shots/${encodeURIComponent(lastShot.name)}`,
        file: lastShot.name,
      };
    }
  }
  paint();
}

// The console hands the view a fresh, empty div whenever it re-renders it (and
// a fast trip to another view and back can replace it before this module ever
// sees it missing). Tracking the element itself means a new root is always
// filled, while the root we already own is never touched — so a half-typed form
// survives the console's polling.
let mountedRoot = null;

function mount(root) {
  root.innerHTML = skeleton();
  mountedRoot = root;
  state.mounted = true;
  paint();
}

function show(out) {
  if (out.error && !out.ok) state.note = out.error;
  else if (out.blocked) state.note = out.error || 'Arm live input first.';
  else state.note = '';
}

async function action(name) {
  if (state.busy) return;
  if (name === 'refresh') {
    state.note = '';
    await refresh();
    return;
  }
  state.busy = true;
  try {
    if (name === 'inspect') {
      state.note = 'Reading the window…';
      paint();
      state.inspect = await api('/api/operate/inspect', post({ window: field('window').trim() }));
      show(state.inspect);
      if (state.inspect.ok) state.note = state.inspect.window?.found ? `${(state.inspect.window.controls || []).length} field(s) found.` : state.inspect.window?.reason || 'No fields found.';
    }
    if (name === 'shot') {
      state.note = 'Taking a screenshot…';
      paint();
      const out = await api('/api/operate/shot', post({}));
      show(out);
      if (out.ok) {
        state.shot = { app: out.app || '', at: Date.now(), image: out.url, file: out.name };
        state.note = `Screenshot saved${out.app ? ` of ${out.app}` : ''}.`;
      }
    }
    if (name === 'arm') {
      const box = document.querySelector('[data-sops="arm"]');
      const out = await api('/api/operate/arm', post({ allow: Boolean(box?.checked) }));
      show(out);
      state.operate = out.state || state.operate;
      state.note = out.armed ? 'Live input armed — every step is logged with a screenshot.' : 'Live input disarmed.';
    }
    if (name === 'plan' || name === 'run') {
      const live = name === 'run';
      if (live) {
        state.note = 'Running — this window will lose focus while it types.';
        paint();
      }
      const out = await api(
        '/api/operate/fill',
        post({
          window: field('window').trim(),
          fields: field('fields'),
          submit: field('submit').trim(),
          expect: field('expect').trim(),
          live,
        })
      );
      show(out);
      if (out.dryRun) {
        state.note = `Plan only — nothing was sent: ${(out.steps || []).map((step) => step.label).join(' → ')}`;
      } else if (out.ok) {
        const rows = (out.ran || []).length;
        state.note = `${rows} step(s) ran${out.passed === true ? ' · the window shows the expected text' : out.passed === false ? ' · the expected text was not there' : ''}`;
      } else {
        state.note = out.stopReason || out.error || 'The run stopped.';
      }
    }
  } finally {
    state.busy = false;
    await refresh();
  }
}

document.addEventListener('click', (event) => {
  const trigger = event.target.closest?.('[data-sops]');
  if (!trigger || trigger.dataset.sops === 'arm') return;
  action(trigger.dataset.sops);
});

document.addEventListener('change', (event) => {
  if (event.target.matches?.('[data-sops="arm"]')) action('arm');
});

document.addEventListener('input', (event) => {
  const input = event.target.closest?.('[data-sops-input]');
  if (input) state.form[input.dataset.sopsInput] = input.value;
});

let lastPoll = 0;
setInterval(() => {
  const root = document.getElementById(ROOT_ID);
  if (!root) {
    mountedRoot = null;
    state.mounted = false;
    return;
  }
  if (root !== mountedRoot) {
    // A freshly mounted panel asks once straight away, so its boxes fill as the
    // view opens instead of showing the empty state until the next poll.
    mount(root);
    lastPoll = Date.now();
    refresh();
    return;
  }
  if (document.visibilityState === 'hidden') return;
  if (Date.now() - lastPoll < POLL_MS) return;
  lastPoll = Date.now();
  refresh();
}, CHECK_MS);
