// Live mirror client. Everything here is a view over /api/mirror: the browser
// owns the stream and the sampling, the server owns OCR, profiles, lanes and
// approvals. No frame leaves this machine.

const $ = (selector) => document.querySelector(selector);
const ui = {
  state: null,
  elements: [],
  frame: null,
  lane: 1,
  model: '',
  stream: null,
  sampler: null,
  heartbeat: null,
  busy: false,
  boxes: true,
  interactiveOnly: false,
  videoTimer: null,
  owner: '',
  wakeLock: null,
  tab: 'approvals',
  lastThumbnail: null,
  lastSentAt: 0,
};

const el = {
  lanes: $('#lanes'),
  elements: $('#elements'),
  elementHint: $('#element-hint'),
  approvals: $('#approvals'),
  notes: $('#notes'),
  thoughts: $('#thoughts'),
  timeline: $('#timeline'),
  stage: $('#stage'),
  video: $('#video'),
  overlay: $('#overlay'),
  stats: $('#stage-stats'),
  askRail: $('#ask-rail'),
  toast: $('#toast'),
  deckMeta: $('#deck-meta'),
  deckPreview: $('#deck-preview'),
  deckFrame: $('#deck-frame'),
  recordBar: $('#record-bar'),
  recordProgress: $('#record-progress'),
  recordLabel: $('#record-label'),
};

/* -------------------------------------------------------------------- api */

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
  }, 3600);
}

const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const time = (at) => (at ? new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—');
const pct = (value) => `${Math.round(Number(value) || 0)}%`;

/* ------------------------------------------------------------------ state */

async function refresh() {
  const data = await api('/api/mirror');
  ui.state = data;
  if (!ui.model && data.model) ui.model = data.model;
  render();
}

function render() {
  if (!ui.state) return;
  // Frames refresh the panel every few seconds; never rebuild a lane while the
  // caret is inside one, or a half-typed project name would be replaced.
  if (!el.lanes.contains(document.activeElement)) renderLanes();
  renderApprovals();
  renderNotes();
  renderThoughts();
  renderTimeline();
  renderControls();
  renderAskRail();
}

function lane() {
  return (ui.state?.lanes || []).find((item) => item.id === ui.lane) || null;
}

function renderControls() {
  const laneSelect = $('#lane-select');
  const wanted = String(ui.lane);
  if ([...laneSelect.options].map((option) => option.value).join(',') !== (ui.state?.lanes || []).map((item) => String(item.id)).join(',')) {
    laneSelect.innerHTML = (ui.state?.lanes || [])
      .map((item) => `<option value="${item.id}">${esc(item.name)}</option>`)
      .join('');
  }
  laneSelect.value = wanted;

  const modelSelect = $('#model-select');
  if (!modelSelect.options.length) {
    const models = [...new Set([ui.model, 'qwen3.5:2b', 'llama3.1:8b', 'gpt-4o-mini', 'claude-sonnet-4.5', 'local:llamacpp'].filter(Boolean))];
    modelSelect.innerHTML = models.map((name) => `<option value="${esc(name)}">${esc(name)}</option>`).join('');
  }
  if (ui.model) modelSelect.value = ui.model;

  const health = ui.state.stats;
  $('#ocr-state').textContent = health.frames
    ? `ocr ${health.ocrMs}ms · ${health.frames} frames`
    : 'ocr ready';
  $('#ocr-state').title = health.lastError ? `Last error: ${health.lastError}` : 'Windows OCR reads each frame on this machine.';
  $('#lane-count').textContent = ui.state.lanes.length;
  $('#tab-approvals').textContent = ui.state.pending || '';
  $('#tab-notes').textContent = ui.state.notes.length || '';
  $('#tab-log').textContent = (lane()?.thoughts || []).length || '';
  updateDeckControls();
}

/* ------------------------------------------------------------------ lanes */

function renderLanes() {
  el.lanes.innerHTML = (ui.state?.lanes || [])
    .map((item) => {
      const thoughts = (item.thoughts || []).length;
      return `<article class="lane ${item.id === ui.lane ? 'active' : ''}" data-lane="${item.id}" data-status="${esc(item.status)}">
        <div class="lane-top">
          <input data-field="name" value="${esc(item.name)}" aria-label="Lane ${item.id} name" />
          <select data-field="status" aria-label="Lane ${item.id} status">
            ${['idle', 'watching', 'running', 'waiting', 'blocked', 'done']
              .map((status) => `<option value="${status}" ${status === item.status ? 'selected' : ''}>${status}</option>`)
              .join('')}
          </select>
        </div>
        <div class="lane-meta">
          <input data-field="project" value="${esc(item.project)}" placeholder="project" aria-label="Lane ${item.id} project" />
          <input data-field="program" value="${esc(item.program)}" placeholder="program" aria-label="Lane ${item.id} program" />
        </div>
        <div class="lane-step" title="${esc(item.step)}">${esc(item.step || 'no step yet')}</div>
        <div class="lane-bar"><span style="width:${pct(item.progress)}"></span></div>
        <div class="lane-foot"><span>${pct(item.progress)}</span><span>·</span><span>${thoughts} thought${thoughts === 1 ? '' : 's'}</span><span class="spacer"></span><span>${item.updatedAt ? time(item.updatedAt) : ''}</span></div>
      </article>`;
    })
    .join('');
}

const laneTimers = new Map();
async function patchLane(id, patch) {
  try {
    const out = await api(`/api/mirror/lanes/${id}`, { method: 'PATCH', body: patch });
    const existing = (ui.state?.lanes || []).find((item) => item.id === id);
    if (existing && out.lane) Object.assign(existing, out.lane);
  } catch (error) {
    toast(error.message, 'bad');
  }
}

el.lanes.addEventListener('input', (event) => {
  const laneEl = event.target.closest('.lane');
  const field = event.target.dataset.field;
  if (!laneEl || !field) return;
  const id = Number(laneEl.dataset.lane);
  const value = field === 'progress' ? Number(event.target.value) : event.target.value;
  const key = `${id}:${field}`;
  clearTimeout(laneTimers.get(key));
  laneTimers.set(
    key,
    setTimeout(() => patchLane(id, { [field]: value }), 450)
  );
});

el.lanes.addEventListener('change', (event) => {
  const laneEl = event.target.closest('.lane');
  if (laneEl && event.target.dataset.field) {
    patchLane(Number(laneEl.dataset.lane), { [event.target.dataset.field]: event.target.value });
  }
});

el.lanes.addEventListener('click', (event) => {
  if (event.target.matches('input, select, option')) return;
  const laneEl = event.target.closest('.lane');
  if (!laneEl) return;
  ui.lane = Number(laneEl.dataset.lane);
  api('/api/mirror', { method: 'PATCH', body: { activeLane: ui.lane } }).catch(() => {});
  render();
});

/* --------------------------------------------------------------- capture */

const canvas = document.createElement('canvas');
const ctx = canvas.getContext('2d', { willReadFrequently: true });
const thumbnailCanvas = document.createElement('canvas');
thumbnailCanvas.width = 96;
thumbnailCanvas.height = 54;
const thumbnailContext = thumbnailCanvas.getContext('2d', { willReadFrequently: true });

const STORED = {
  interval: 'sightline-mirror-interval',
  app: 'sightline-mirror-app',
  lane: 'sightline-mirror-lane',
  model: 'sightline-mirror-model',
};

function remember(key, value) {
  try {
    localStorage.setItem(key, String(value ?? ''));
  } catch {
    /* a private window has nowhere to keep it; the session still works */
  }
}

function recall(key, fallback = '') {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

function mirrorSignal(live = Boolean(ui.stream)) {
  const at = Date.now();
  lastSignalAt = at;
  const signal = { at, live, owner: ui.owner };
  try {
    localStorage.setItem('sightline-mirror-session', JSON.stringify(signal));
    localStorage.setItem('sightline-mirror-signal', JSON.stringify(signal));
  } catch {
    /* the capture still works without cross-tab notifications */
  }
}

let lastSignalAt = 0;
function mirrorHeartbeat() {
  if (!ui.stream || Date.now() - lastSignalAt < 5000) return;
  lastSignalAt = Date.now();
  try {
    // The console uses this timestamp to show whether the browser capture is
    // still alive. Keep its heartbeat current even when the screen is static;
    // don't fan out a full mirror refresh unless a frame or setting changed.
    localStorage.setItem('sightline-mirror-session', JSON.stringify({ at: lastSignalAt, live: true, owner: ui.owner }));
  } catch {
    /* the mirror keeps sampling without cross-tab status */
  }
}

let mirrorRefreshTimer = null;
let mirrorEvents = null;
let lastMirrorError = '';

function scheduleMirrorRefresh() {
  clearTimeout(mirrorRefreshTimer);
  mirrorRefreshTimer = setTimeout(() => refresh().catch(() => {}), 180);
}

function connectMirrorEvents() {
  if (!('EventSource' in window)) return;
  mirrorEvents?.close();
  mirrorEvents = new EventSource('/api/mirror/stream');
  mirrorEvents.onmessage = (event) => {
    try {
      const message = JSON.parse(event.data);
      if (message.type === 'frame' && message.frame) {
        if (ui.frame?.id === message.frame.id || !ui.frame) {
          ui.frame = message.frame;
          if (message.result?.ok) {
            ui.elements = message.result.elements || [];
            ui.frame = { ...message.frame, width: message.result.width, height: message.result.height };
            drawOverlay(ui.frame);
            renderElements();
            el.stats.textContent = `${message.result.width}×${message.result.height} · ${ui.elements.length} elements · ${message.result.ms}ms · ${message.result.lang || 'ocr'}`;
            if (message.result.approval) toast(message.result.approval.question, 'bad');
            lastMirrorError = '';
          } else if (message.result?.error) {
            el.stats.textContent = `OCR failed: ${message.result.error}`;
            if (lastMirrorError !== message.result.error) toast(message.result.error, 'bad');
            lastMirrorError = message.result.error;
          } else if (message.frame.readState) {
            el.stats.textContent = message.frame.readState === 'reading' ? 'screenshot saved · reading OCR…' : `screenshot saved · OCR ${message.frame.readState}…`;
          }
        }
        scheduleMirrorRefresh();
      } else if (message.type === 'changed') {
        scheduleMirrorRefresh();
      } else if (message.type === 'snapshot') {
        scheduleMirrorRefresh();
      }
    } catch (error) { console.warn('Could not read live mirror update:', error); }
  };
}

async function startMirror() {
  if (ui.stream) return;
  if (!navigator.mediaDevices?.getDisplayMedia) {
    return toast('This browser cannot capture a display here.', 'bad');
  }
  // Ask the browser to prefer the whole monitor so switching desktop apps
  // stays visible. The person still picks the source in the browser prompt.
  const video = { frameRate: 4, width: { ideal: 1920 }, height: { ideal: 1080 }, displaySurface: 'monitor' };
  try {
    ui.stream = await navigator.mediaDevices.getDisplayMedia({
      video,
      audio: false,
      selfBrowserSurface: 'exclude',
      preferCurrentTab: false,
    });
  } catch (error) {
    if (error?.name === 'NotAllowedError') return; // the person closed the picker
    return toast(`Capture was not started: ${error.message}`, 'bad');
  }
  const track = ui.stream.getVideoTracks()[0];
  el.video.srcObject = ui.stream;
  await el.video.play().catch(() => {});
  el.stage.classList.add('on');
  $('#start').disabled = true;
  $('#stop').disabled = false;
  $('#read-once').disabled = false;
  const pill = $('#mirror-state');
  pill.classList.add('live');
  $('#mirror-state-label').textContent = 'mirroring';
  mirrorSignal(true);
  clearInterval(ui.heartbeat);
  ui.heartbeat = setInterval(mirrorHeartbeat, 2500);
  track?.addEventListener('ended', stopMirror);
  await patchLane(ui.lane, { status: 'watching' });
  // A screen that is being watched should not be allowed to dim or lock while
  // the read is running.
  requestWakeLock();
  scheduleSampling();
  readFrame({ force: true });
}

async function requestWakeLock() {
  try {
    ui.wakeLock = (await navigator.wakeLock?.request?.('screen')) || null;
    ui.wakeLock?.addEventListener?.('release', () => {
      ui.wakeLock = null;
    });
  } catch {
    ui.wakeLock = null;
  }
}

function stopMirror() {
  clearInterval(ui.sampler);
  ui.sampler = null;
  clearInterval(ui.heartbeat);
  ui.heartbeat = null;
  for (const track of ui.stream?.getTracks?.() || []) track.stop();
  ui.stream = null;
  ui.wakeLock?.release?.().catch(() => {});
  ui.wakeLock = null;
  el.video.srcObject = null;
  el.stage.classList.remove('on');
  $('#start').disabled = false;
  $('#stop').disabled = true;
  $('#read-once').disabled = true;
  $('#mirror-state').classList.remove('live');
  $('#mirror-state-label').textContent = 'idle';
  if (lane()?.status === 'watching') patchLane(ui.lane, { status: 'idle' });
  // The console is the other half of this: it reads what the mirror read, and
  // it should know the stream is no longer live.
  mirrorSignal(false);
}

function scheduleSampling() {
  clearInterval(ui.sampler);
  ui.sampler = setInterval(() => {
    readFrame();
  }, Number($('#interval').value) || 1500);
}

async function readFrame({ force = false } = {}) {
  if (ui.busy || !ui.stream) return;
  if (el.video.readyState < 2) return;
  const sourceWidth = el.video.videoWidth;
  const sourceHeight = el.video.videoHeight;
  if (!sourceWidth || !sourceHeight) return;
  thumbnailContext.drawImage(el.video, 0, 0, thumbnailCanvas.width, thumbnailCanvas.height);
  const thumbnail = thumbnailContext.getImageData(0, 0, thumbnailCanvas.width, thumbnailCanvas.height).data;
  if (!force && ui.lastThumbnail) {
    let changed = 0;
    for (let i = 0; i < thumbnail.length; i += 4) {
      if (Math.abs(thumbnail[i] - ui.lastThumbnail[i]) + Math.abs(thumbnail[i + 1] - ui.lastThumbnail[i + 1]) + Math.abs(thumbnail[i + 2] - ui.lastThumbnail[i + 2]) > 54) changed++;
    }
    const ratio = changed / (thumbnail.length / 4);
    if (ratio < 0.012 && Date.now() - ui.lastSentAt < 12000) return;
  }
  ui.lastThumbnail = new Uint8ClampedArray(thumbnail);
  const scale = Math.min(1, 1400 / sourceWidth);
  canvas.width = Math.round(sourceWidth * scale);
  canvas.height = Math.round(sourceHeight * scale);
  ctx.drawImage(el.video, 0, 0, canvas.width, canvas.height);
  let dataUrl = canvas.toDataURL('image/jpeg', 0.82);
  // The API takes a 2 MB body, and base64 adds a third on top. A dense screen
  // gets one cheaper re-encode instead of a failed read.
  if (dataUrl.length > 1_700_000) {
    const smaller = document.createElement('canvas');
    smaller.width = 1000;
    smaller.height = Math.round((sourceHeight / sourceWidth) * 1000);
    smaller.getContext('2d').drawImage(el.video, 0, 0, smaller.width, smaller.height);
    dataUrl = smaller.toDataURL('image/jpeg', 0.7);
  }
  if (dataUrl.length > 1_950_000) {
    el.stats.textContent = 'frame too large to send — lower the window size';
    return;
  }
  ui.busy = true;
  el.stats.textContent = 'saving screenshot · OCR runs in background…';
  try {
    const out = await api('/api/mirror/capture', {
      method: 'POST',
      body: {
        dataUrl,
        app: $('#app-label').value.trim() || 'desktop',
        laneId: ui.lane,
        model: ui.model,
      },
    });
    ui.frame = out.frame;
    ui.lastSentAt = Date.now();
    el.stats.textContent = `${sourceWidth}×${sourceHeight} · screenshot saved · OCR queued`;
    mirrorSignal(true);
    scheduleMirrorRefresh();
  } catch (error) {
    el.stats.textContent = `read failed: ${error.message}`;
    mirrorSignal(Boolean(ui.stream));
    // The same failure arrives every sample: say it once, and again only when
    // the message changes.
    if (ui.lastReadError !== error.message) {
      ui.lastReadError = error.message;
      toast(error.message, 'bad');
    }
  } finally {
    ui.busy = false;
  }
}

function drawOverlay(frame) {
  el.overlay.width = el.overlay.clientWidth;
  el.overlay.height = el.overlay.clientHeight;
  const w = el.overlay.width;
  const h = el.overlay.height;
  const context = el.overlay.getContext('2d');
  context.clearRect(0, 0, w, h);
  if (!ui.boxes || !frame?.width) return;
  const scale = Math.min(w / frame.width, h / frame.height);
  const offsetX = (w - frame.width * scale) / 2;
  const offsetY = (h - frame.height * scale) / 2;
  context.lineWidth = 1.5;
  context.font = '11px ui-monospace, Consolas, monospace';
  for (const element of ui.elements) {
    if (ui.interactiveOnly && !element.interactive) continue;
    if (!element.w || !element.h) continue;
    const x = offsetX + element.x * scale;
    const y = offsetY + element.y * scale;
    const color = element.interactive ? 'rgba(91,157,255,0.95)' : 'rgba(140,160,185,0.4)';
    context.strokeStyle = color;
    context.strokeRect(x, y, element.w * scale, element.h * scale);
    if (element.interactive) {
      context.fillStyle = 'rgba(91,157,255,0.12)';
      context.fillRect(x, y, element.w * scale, element.h * scale);
    }
  }
}

window.addEventListener('resize', () => {
  if (ui.frame) drawOverlay(ui.frame);
});

$('#start').addEventListener('click', startMirror);
$('#stop').addEventListener('click', stopMirror);
$('#read-once').addEventListener('click', () => readFrame({ force: true }));
$('#interval').addEventListener('change', (event) => {
  remember(STORED.interval, event.target.value);
  if (ui.stream) scheduleSampling();
});
$('#show-boxes').addEventListener('change', (event) => {
  ui.boxes = event.target.checked;
  drawOverlay(ui.frame);
});
$('#interactive-only').addEventListener('change', (event) => {
  ui.interactiveOnly = event.target.checked;
  renderElements();
  drawOverlay(ui.frame);
});

$('#app-label').addEventListener('change', (event) => {
  remember(STORED.app, event.target.value.trim());
  if (ui.stream) readFrame({ force: true });
});

$('#lane-select').addEventListener('change', (event) => {
  ui.lane = Number(event.target.value);
  remember(STORED.lane, ui.lane);
  api('/api/mirror', { method: 'PATCH', body: { activeLane: ui.lane } }).catch(() => {});
  render();
});

$('#model-select').addEventListener('change', async (event) => {
  ui.model = event.target.value;
  remember(STORED.model, ui.model);
  try {
    await api('/api/mirror', { method: 'PATCH', body: { model: ui.model } });
    toast(`Model label set to ${ui.model}`);
  } catch (error) {
    toast(error.message, 'bad');
  }
});

/* -------------------------------------------------------------- elements */

function visibleElements() {
  return ui.elements.filter((element) => (ui.interactiveOnly ? element.interactive : true));
}

function renderElements() {
  const list = visibleElements();
  el.elementHint.textContent = list.length
    ? `${list.length} element${list.length === 1 ? '' : 's'} · ${list.filter((element) => element.interactive).length} interactive`
    : 'no frame read yet';
  if (!list.length) {
    el.elements.innerHTML = `<p class="empty-note">Start the mirror and a frame will be read as soon as it has one.</p>`;
    return;
  }
  el.elements.innerHTML = list
    .map(
      (element) => `<div class="el ${element.interactive ? 'is-interactive' : ''}" data-key="${esc(element.key)}" title="${esc(`${element.role} at ${element.x},${element.y} · seen ${element.hits}×`)}">
        <span class="el-role">${esc(element.role)}</span>
        <span class="el-text">${esc(element.text)}</span>
        <span class="el-meta">${Math.round((element.confidence || 0) * 100)}% · ${element.hits || 1}×</span>
      </div>`
    )
    .join('');
}

el.elements.addEventListener('click', async (event) => {
  const row = event.target.closest('.el');
  if (!row) return;
  const element = ui.elements.find((item) => item.key === row.dataset.key);
  if (!element) return;
  try {
    await navigator.clipboard.writeText(element.text);
    toast(`Copied “${element.text.slice(0, 60)}”`);
  } catch {
    toast('Clipboard is not available here.', 'bad');
  }
});

function extractText() {
  const app = $('#app-label').value.trim() || 'desktop';
  const lanes = ui.state?.lanes || [];
  const active = lanes.find((item) => item.id === ui.lane);
  const lines = [
    `# ${app} — elements read ${new Date().toLocaleString()}`,
    `Lane: ${active?.name || ''}${active?.project ? ` · ${active.project}` : ''}`,
    '',
    ...visibleElements().map((element) => `- ${element.role}: ${element.text}`),
  ];
  return lines.join('\n');
}

$('#copy-all').addEventListener('click', async () => {
  if (!ui.elements.length) return toast('Nothing read yet.', 'bad');
  try {
    await navigator.clipboard.writeText(extractText());
    toast(`Copied ${visibleElements().length} elements`);
  } catch {
    toast('Clipboard is not available here.', 'bad');
  }
});

$('#save-extract').addEventListener('click', async () => {
  if (!ui.elements.length) return toast('Nothing read yet.', 'bad');
  const name = window.prompt('File name (saved under data/mirror/library/<project>/note)', `${($('#app-label').value || 'elements').replace(/[^a-z0-9]+/gi, '-')}-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}`);
  if (!name) return;
  try {
    const out = await api('/api/mirror/files', { method: 'POST', body: { laneId: ui.lane, name, content: extractText(), kind: 'note' } });
    toast(`Saved ${out.path}`);
  } catch (error) {
    toast(error.message, 'bad');
  }
});

/* ------------------------------------------------------------- approvals */

function renderApprovals() {
  const approvals = ui.state?.approvals || [];
  if (!approvals.length) {
    el.approvals.innerHTML = `<p class="empty-note">No questions yet. A dialog on screen becomes one automatically.</p>`;
    return;
  }
  el.approvals.innerHTML = approvals
    .map(
      (approval) => `<article class="approval" data-id="${esc(approval.id)}" data-status="${esc(approval.status)}">
        <div class="approval-q">${esc(approval.question)}</div>
        <div class="approval-meta">
          <span>${approval.source === 'screen' ? 'from screen' : 'from lane'}</span>
          <span>lane ${approval.laneId || '—'}</span>
          <span>${time(approval.createdAt)}</span>
          ${approval.decidedAt ? `<span>${esc(approval.status)} · ${time(approval.decidedAt)}</span>` : ''}
        </div>
        ${
          approval.status === 'pending'
            ? `<div class="approval-actions">
                ${(approval.options || [])
                  .map(
                    (option, index) => `<button class="btn ${index === 0 ? '' : 'ghost'}" data-decide="${esc(approval.id)}" data-decision="${index === 0 ? 'accept' : 'deny'}" data-choice="${esc(option)}">${esc(option)}</button>`
                  )
                  .join('')}
              </div>`
            : `<div class="approval-meta"><span>${esc(approval.choice || '')}</span></div>`
        }
      </article>`
    )
    .join('');
}

el.approvals.addEventListener('click', async (event) => {
  const button = event.target.closest('[data-decide]');
  if (!button) return;
  try {
    const out = await api(`/api/mirror/approvals/${encodeURIComponent(button.dataset.decide)}/decide`, {
      method: 'POST',
      body: { decision: button.dataset.decision, choice: button.dataset.choice },
    });
    toast(`${out.approval.status === 'accepted' ? 'Accepted' : 'Denied'}: ${out.approval.choice}`);
    await refresh();
  } catch (error) {
    toast(error.message, 'bad');
  }
});

function renderAskRail() {
  const pending = (ui.state?.approvals || []).filter((approval) => approval.status === 'pending');
  if (!pending.length) {
    el.askRail.hidden = true;
    return;
  }
  const first = pending[pending.length - 1];
  el.askRail.hidden = false;
  el.askRail.innerHTML = `<div class="ask-text">${esc(first.question)}
      <small>${pending.length} waiting · a lane is blocked until you choose</small></div>
    <div class="approval-actions">
      ${(first.options || [])
        .map(
          (option, index) => `<button class="btn ${index === 0 ? '' : 'ghost'}" data-decide="${esc(first.id)}" data-decision="${index === 0 ? 'accept' : 'deny'}" data-choice="${esc(option)}">${esc(option)}</button>`
        )
        .join('')}
    </div>`;
}

el.askRail.addEventListener('click', async (event) => {
  const button = event.target.closest('[data-decide]');
  if (!button) return;
  try {
    await api(`/api/mirror/approvals/${encodeURIComponent(button.dataset.decide)}/decide`, {
      method: 'POST',
      body: { decision: button.dataset.decision, choice: button.dataset.choice },
    });
    await refresh();
  } catch (error) {
    toast(error.message, 'bad');
  }
});

/* ------------------------------------------------------------------ notes */

function renderNotes() {
  const notes = ui.state?.notes || [];
  if (!notes.length) {
    el.notes.innerHTML = `<p class="empty-note">Notes you want repeated. Adding the same note again raises its count instead of copying it.</p>`;
    return;
  }
  el.notes.innerHTML = notes
    .map(
      (note) => `<article class="note" data-id="${esc(note.id)}">
        <span class="note-text">${esc(note.text)}</span>
        ${note.count > 1 ? `<span class="note-count">×${note.count}</span>` : ''}
        <button class="note-del" data-del="${esc(note.id)}" title="Remove note">×</button>
      </article>`
    )
    .join('');
}

$('#note-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = $('#note-text');
  const text = input.value.trim();
  if (!text) return;
  try {
    const out = await api('/api/mirror/notes', { method: 'POST', body: { laneId: ui.lane, text, pinned: true } });
    toast(out.repeated ? 'Note repeated — count raised.' : 'Note pinned.');
    input.value = '';
    await refresh();
  } catch (error) {
    toast(error.message, 'bad');
  }
});

$('#note-text').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    $('#note-form').requestSubmit();
  }
});

el.notes.addEventListener('click', async (event) => {
  const id = event.target.dataset.del;
  if (!id) return;
  try {
    await api(`/api/mirror/notes/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await refresh();
  } catch (error) {
    toast(error.message, 'bad');
  }
});

/* ------------------------------------------------------- thoughts / log */

function renderThoughts() {
  const active = lane();
  const thoughts = [...(active?.thoughts || [])].reverse();
  el.thoughts.innerHTML = thoughts.length
    ? thoughts.map((thought) => `<div class="thought"><time>${time(thought.at)}</time>${esc(thought.text)}</div>`).join('')
    : `<p class="empty-note">No recorded thinking for ${esc(active?.name || 'this lane')} yet.</p>`;
}

function renderTimeline() {
  const events = ui.state?.timeline || [];
  el.timeline.innerHTML = events.length
    ? events.map((event) => `<div class="ev"><time>${time(event.at)}</time><span>${esc(event.text)}</span></div>`).join('')
    : `<p class="empty-note">Frames, approvals and saves appear here.</p>`;
}

$('#thought-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = $('#thought-text');
  const text = input.value.trim();
  if (!text) return;
  try {
    await api('/api/mirror/thoughts', { method: 'POST', body: { laneId: ui.lane, text } });
    input.value = '';
    await refresh();
  } catch (error) {
    toast(error.message, 'bad');
  }
});

/* ------------------------------------------------------------------ tabs */

function showTab(name) {
  const target = document.querySelector(`.tab[data-tab="${name}"]`);
  if (!target) return;
  ui.tab = name;
  remember('sightline-mirror-tab', name);
  document.querySelectorAll('.tab').forEach((other) => other.classList.toggle('active', other === target));
  document.querySelectorAll('[data-panel]').forEach((panel) => {
    panel.hidden = panel.dataset.panel !== name;
  });
}

document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => showTab(tab.dataset.tab));
});

/* ------------------------------------------------------------------ deck */

let lastSlides = null;
let buildingDeck = false;

function updateDeckControls() {
  const hasFrames = (ui.state?.recentFrames || []).length > 0;
  $('#build-deck').disabled = recording || buildingDeck;
  $('#create-video').disabled = recording || buildingDeck || !hasFrames;
  $('#record-video').disabled = recording || buildingDeck || !lastSlides?.length;
}

$('#build-deck').addEventListener('click', async () => {
  if (recording || buildingDeck) return;
  buildingDeck = true;
  updateDeckControls();
  try {
    const out = await api('/api/mirror/decks', { method: 'POST', body: { laneId: ui.lane, title: lane()?.name || '', frames: (ui.state?.recentFrames || []).map((frame) => frame.id) } });
    lastSlides = out.slides;
    el.deckMeta.textContent = `${out.slides.length} slides · ${out.name}`;
    el.deckPreview.hidden = false;
    el.deckFrame.src = out.url;
    const link = $('#open-deck');
    link.href = out.url;
    link.hidden = false;
    updateDeckControls();
    toast('Deck built from the current mirror.');
  } catch (error) {
    toast(error.message, 'bad');
  } finally {
    buildingDeck = false;
    updateDeckControls();
  }
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function wrapLines(context, text, maxWidth) {
  const words = String(text).split(/\s+/);
  const lines = [];
  let current = '';
  for (const word of words) {
    const next = current ? `${current} ${word}` : word;
    if (context.measureText(next).width > maxWidth && current) {
      lines.push(current);
      current = word;
    } else {
      current = next;
    }
  }
  if (current) lines.push(current);
  return lines;
}

// Frames the mirror read, decoded once per recording. A picture that will not
// load is skipped: a slide without its shot is still a slide.
const pictureCache = new Map();
function loadPicture(url) {
  if (pictureCache.has(url)) return pictureCache.get(url);
  const pending = new Promise((resolve) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => resolve(null);
    image.src = url;
  });
  pictureCache.set(url, pending);
  return pending;
}

async function drawSlide(context, slide, index, total) {
  const w = 1280;
  const h = 720;
  context.fillStyle = '#0b0f16';
  context.fillRect(0, 0, w, h);
  const glow = context.createRadialGradient(w * 0.15, 0, 0, w * 0.15, 0, w * 0.9);
  glow.addColorStop(0, 'rgba(43,74,124,0.55)');
  glow.addColorStop(1, 'rgba(11,15,22,0)');
  context.fillStyle = glow;
  context.fillRect(0, 0, w, h);
  context.fillStyle = '#5b9dff';
  context.fillRect(0, 0, 6, h);

  // A slide made from a frame the mirror read shows that picture: the video is
  // evidence of what was on screen, not a page of text about it.
  if (slide.image) {
    const picture = await loadPicture(slide.image);
    if (picture) {
      const room = { w: w - 192, h: h - 300 };
      const scale = Math.min(room.w / picture.width, room.h / picture.height, 1.6);
      const pw = picture.width * scale;
      const ph = picture.height * scale;
      context.fillStyle = '#06090f';
      context.fillRect(96, 150, pw, ph);
      context.drawImage(picture, 96, 150, pw, ph);
      context.strokeStyle = 'rgba(91,157,255,0.55)';
      context.lineWidth = 1.5;
      context.strokeRect(96, 150, pw, ph);
    }
  }

  context.fillStyle = '#e8eef7';
  context.font = '600 54px "Segoe UI", system-ui, sans-serif';
  let y = 170;
  for (const line of wrapLines(context, slide.title || '', w - 200).slice(0, 3)) {
    context.fillText(line, 96, y);
    y += 66;
  }
  context.fillStyle = '#c3d0e2';
  context.font = '26px "Segoe UI", system-ui, sans-serif';
  y += 24;
  for (const bullet of slide.body || []) {
    for (const line of wrapLines(context, bullet, w - 220).slice(0, 2)) {
      context.fillText(`•  ${line}`, 96, y);
      y += 40;
    }
    y += 8;
    if (y > h - 90) break;
  }
  context.fillStyle = '#5b6b80';
  context.font = '18px ui-monospace, Consolas, monospace';
  context.fillText(`${index + 1} / ${total}`, w - 120, h - 40);
  context.fillStyle = 'rgba(91,157,255,0.2)';
  context.fillRect(0, h - 4, (w * (index + 1)) / total, 4);
}

let recording = false;

// One recorder for both buttons: the deck's slides, each held long enough to
// read, written out as a WebM the browser can play and the person can keep.
async function recordDeck({ label = 'mirror-deck' } = {}) {
  if (recording || buildingDeck) return toast('A deck or video is already being created.', 'bad');
  if (!lastSlides?.length) return toast('Build a deck first.', 'bad');
  if (typeof MediaRecorder === 'undefined') return toast('This browser cannot record video.', 'bad');
  recording = true;
  el.recordBar.hidden = false;
  updateDeckControls();
  let stream = null;
  let recorder = null;
  try {
    const board = document.createElement('canvas');
    board.width = 1280;
    board.height = 720;
    const context = board.getContext('2d');
    if (!context) throw new Error('The browser could not open a video canvas.');
    stream = board.captureStream(30);
    const mime = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find((type) => MediaRecorder.isTypeSupported(type));
    recorder = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: 2500000 } : undefined);
    const chunks = [];
    let recordingError = null;
    recorder.ondataavailable = (event) => {
      if (event.data.size) chunks.push(event.data);
    };
    const finished = new Promise((resolve) => {
      recorder.onerror = (event) => {
        recordingError = event.error || new Error('The browser stopped recording unexpectedly.');
        try {
          if (recorder.state !== 'inactive') recorder.stop();
        } catch {
          // The recorder can already be stopping after an error event.
        }
      };
      recorder.onstop = () => resolve(new Blob(chunks, { type: 'video/webm' }));
    });
    recorder.start(200);
    const holdMs = 2600;
    for (let index = 0; index < lastSlides.length; index += 1) {
      const started = performance.now();
      await drawSlide(context, lastSlides[index], index, lastSlides.length);
      el.recordLabel.textContent = `recording slide ${index + 1} / ${lastSlides.length}`;
      while (performance.now() - started < holdMs) {
        if (recordingError) throw recordingError;
        await drawSlide(context, lastSlides[index], index, lastSlides.length);
        el.recordProgress.value = (index + (performance.now() - started) / holdMs) / lastSlides.length;
        await sleep(1000 / 30);
      }
    }
    if (recorder.state !== 'inactive') recorder.stop();
    const blob = await finished;
    if (recordingError) throw recordingError;
    if (!blob.size) throw new Error('The browser produced an empty video.');
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${label}-${Date.now().toString(36)}.webm`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    toast(`Recorded ${lastSlides.length} slides (${Math.round(blob.size / 1024)} KB).`);
    return { ok: true, bytes: blob.size };
  } finally {
    try {
      if (recorder && recorder.state !== 'inactive') recorder.stop();
    } catch {
      // The recorder may already have stopped after a browser error.
    }
    for (const track of stream?.getTracks?.() || []) track.stop();
    el.recordBar.hidden = true;
    recording = false;
    updateDeckControls();
  }
}

$('#record-video').addEventListener('click', () => recordDeck({ label: 'mirror-deck' }).catch((error) => toast(`Video could not be recorded: ${error.message}`, 'bad')));

// Create video: the deck is built from this lane and the frames the mirror
// actually read, so the video is made of the screens behind the labels rather
// than of text alone.
$('#create-video').addEventListener('click', async () => {
  if (recording || buildingDeck) return toast('A deck or video is already being created.', 'bad');
  buildingDeck = true;
  updateDeckControls();
  try {
    const frames = (ui.state?.recentFrames || []).map((frame) => frame.id);
    const out = await api('/api/mirror/decks', {
      method: 'POST',
      body: { laneId: ui.lane, title: lane()?.name || '', frames },
    });
    lastSlides = out.slides;
    const shots = out.slides.filter((slide) => slide.image).length;
    el.deckMeta.textContent = `${out.slides.length} slides · ${shots} screen${shots === 1 ? '' : 's'} · ${out.name}`;
    el.deckPreview.hidden = false;
    el.deckFrame.src = out.url;
    const link = $('#open-deck');
    link.href = out.url;
    link.hidden = false;
    updateDeckControls();
    toast(shots ? `Video built from ${shots} frame${shots === 1 ? '' : 's'} the mirror read.` : 'Video built. Start the mirror first to include the screens.');
    buildingDeck = false;
    updateDeckControls();
    await recordDeck({ label: 'sightline-video' });
  } catch (error) {
    toast(error.message, 'bad');
  } finally {
    buildingDeck = false;
    updateDeckControls();
  }
});

/* ------------------------------------------------------------------ boot */

async function boot() {
  ui.owner = (() => {
    try {
      let id = sessionStorage.getItem('sightline-mirror-owner');
      if (!id) {
        id = globalThis.crypto?.randomUUID?.() || `mirror-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        sessionStorage.setItem('sightline-mirror-owner', id);
      }
      return id;
    } catch {
      return `mirror-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    }
  })();
  const priorSession = (() => {
    try {
      return JSON.parse(localStorage.getItem('sightline-mirror-session') || '{}');
    } catch {
      return {};
    }
  })();
  const wasLive = priorSession.owner === ui.owner && priorSession.live === true;
  if (wasLive) toast('The page reloaded, so the capture stopped. Press Start mirror to pick the screen up again.', 'bad');
  if (priorSession.owner === ui.owner) mirrorSignal(false);
  window.addEventListener('pagehide', () => mirrorSignal(false));
  window.addEventListener('beforeunload', () => mirrorSignal(false));

  // Settings first, so the first frame is labelled with the right app and lane.
  const savedInterval = recall(STORED.interval);
  if (savedInterval && $('#interval').querySelector(`option[value="${savedInterval}"]`)) {
    $('#interval').value = savedInterval;
  }
  const savedApp = recall(STORED.app);
  if (savedApp) $('#app-label').value = savedApp;
  const savedModel = recall(STORED.model);
  if (savedModel) ui.model = savedModel;
  const savedLane = Number(recall(STORED.lane)) || 0;
  if (savedLane >= 1 && savedLane <= 5) ui.lane = savedLane;
  showTab(recall('sightline-mirror-tab', 'approvals'));

  try {
    await refresh();
    connectMirrorEvents();
  } catch (error) {
    toast(`Mirror API unavailable: ${error.message}`, 'bad');
    connectMirrorEvents();
  }

  setInterval(() => {
    if (!ui.busy) refresh().catch(() => {});
  }, 15000);
  // The console and the workbench write into the same mirror state; when one of
  // them changes a lane or records a thought, this page shows it at once.
  window.addEventListener('storage', (event) => {
    if (event.key === STORED.app && event.newValue) {
      $('#app-label').value = event.newValue;
      if (ui.stream && !ui.busy) readFrame();
    }
    if (event.key === STORED.lane && event.newValue) {
      const next = Number(event.newValue);
      if (next >= 1 && next <= 5) {
        ui.lane = next;
        $('#lane-select').value = String(next);
      }
    }
    if (event.key === STORED.model && event.newValue) {
      ui.model = event.newValue;
      const models = $('#model-select');
      if (![...models.options].some((option) => option.value === event.newValue)) {
        models.add(new Option(event.newValue, event.newValue));
      }
      models.value = event.newValue;
    }
    if (event.key === STORED.interval && event.newValue && $('#interval').querySelector(`option[value="${event.newValue}"]`)) {
      $('#interval').value = event.newValue;
      if (ui.stream) scheduleSampling();
    }
    if (event.key === 'sightline-mirror-signal' && !ui.busy) refresh().catch(() => {});
  });
}

boot();
