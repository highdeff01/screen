// Keep the bottom evidence strip live even when the Extracted tab is closed.
// The mirror owns the frames; this page only reads their saved metadata.
const $ = (selector) => document.querySelector(selector);
const strip = $('#frame-strip-list');
if (strip) {
  const esc = (value) =>
    String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const time = (at) => (at ? new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—');
  const FILTER_KEY = 'sightline-frame-project';
  const state = { rev: '', laneRev: '', open: '', frames: [], lanes: [], filter: '*' };
  const head = $('#frame-strip-head');
  const viewer = $('#frame-viewer');
  const viewerImage = $('#frame-viewer-img');
  const viewerMeta = $('#frame-viewer-meta');
  const filter = $('#frame-project-filter');

  try {
    state.filter = localStorage.getItem(FILTER_KEY) || '*';
  } catch {
    /* the filter still works for this page */
  }

  function renderFilter() {
    if (!filter) return;
    const rev = state.lanes.map((lane) => `${lane.id}:${lane.name}:${lane.project || ''}`).join('|');
    if (rev === state.laneRev) return;
    state.laneRev = rev;
    const value = state.filter;
    filter.innerHTML = '<option value="*">All projects</option>' + state.lanes
      .map((lane) => `<option value="${Number(lane.id)}">${esc(lane.name)}${lane.project ? ` · ${esc(lane.project)}` : ''}</option>`)
      .join('');
    if ([...filter.options].some((option) => option.value === value)) filter.value = value;
    else {
      state.filter = '*';
      filter.value = '*';
    }
  }

  function render() {
    const frames = state.frames.filter((frame) => state.filter === '*' || String(frame.laneId || 0) === state.filter);
    const newest = frames[frames.length - 1] || null;
    head.textContent = frames.length
      ? `${frames.length} frame${frames.length === 1 ? '' : 's'}${newest ? ` · newest ${newest.app} at ${time(newest.at)}` : ''}`
      : 'no frames yet — start the mirror and it fills in';
    if (!frames.length) {
      strip.innerHTML = state.frames.length
        ? `<div class="frame-empty">No screenshots for this project yet. Choose another focus to see the other lanes.</div>`
        : `<div class="frame-empty">Mirror screenshots appear here, oldest first. Select one to inspect the source image.</div>`;
      return;
    }
    strip.innerHTML = frames
      .map(
        (frame) => {
          const readState = frame.readState || (frame.readOk ? 'read' : 'failed');
          const status = readState === 'read' ? '' : readState === 'failed' ? ' · OCR failed' : ` · OCR ${readState}`;
          return `<button class="frame-card ${frame.id === state.open ? 'active' : ''}" data-frame="${esc(frame.id)}" data-read="${esc(readState)}" title="${esc(`${frame.app} · ${frame.laneName || 'Unassigned'} · ${frame.error || time(frame.at)}`)}">
          <img src="${esc(frame.image)}?v=${encodeURIComponent(frame.id)}" alt="${esc(`${frame.app} at ${time(frame.at)}`)}" loading="lazy" />
          <span class="frame-label">${esc(frame.app)}</span>
          <span class="frame-at">${esc(time(frame.at))}${status}</span>
        </button>`;
        }
      )
      .join('');
  }

  function openFrame(id) {
    const frame = state.frames.find((item) => item.id === id);
    if (!frame) return;
    state.open = id;
    viewer.hidden = false;
    viewerImage.src = `${frame.image}?v=${encodeURIComponent(frame.id)}`;
    const stateLabel = frame.readState && frame.readState !== 'read' ? ` · OCR ${frame.readState}${frame.error ? `: ${frame.error}` : ''}` : '';
    viewerMeta.textContent = `${frame.app} · ${frame.laneName || 'Unassigned'}${frame.project ? ` · ${frame.project}` : ''} · ${time(frame.at)}${stateLabel}`;
    strip.querySelectorAll('.frame-card').forEach((card) => card.classList.toggle('active', card.dataset.frame === id));
  }

  function closeViewer() {
    state.open = '';
    viewer.hidden = true;
    strip.querySelectorAll('.frame-card').forEach((card) => card.classList.remove('active'));
  }

  strip.addEventListener('click', (event) => {
    const card = event.target.closest('[data-frame]');
    if (!card) return;
    if (state.open === card.dataset.frame) closeViewer();
    else openFrame(card.dataset.frame);
  });
  filter?.addEventListener('change', () => {
    state.filter = filter.value || '*';
    try {
      localStorage.setItem(FILTER_KEY, state.filter);
    } catch {
      /* the filter still works for this page */
    }
    if (state.open && !state.frames.some((frame) => frame.id === state.open && (state.filter === '*' || String(frame.laneId || 0) === state.filter))) {
      closeViewer();
    }
    render();
  });
  $('#frame-viewer-close')?.addEventListener('click', closeViewer);
  $('#frame-viewer-open')?.addEventListener('click', () => {
    if (viewerImage.src) window.open(viewerImage.src, '_blank', 'noopener');
  });

  function accept(board) {
    const frames = Array.isArray(board?.frames) ? board.frames : [];
    const rev = `${board?.rev || ''}:${frames.map((frame) => `${frame.id}:${frame.readState || frame.readOk}`).join(',')}`;
    state.frames = frames;
    state.lanes = Array.isArray(board?.lanes) ? board.lanes : [];
    renderFilter();
    if (rev === state.rev) return true;
    state.rev = rev;
    if (state.open && !frames.some((frame) => frame.id === state.open)) closeViewer();
    render();
    return true;
  }

  window.addEventListener('sightline:extraction', (event) => {
    accept(event.detail);
  });

  if ('EventSource' in window) {
    const events = new EventSource('/api/mirror/stream');
    events.onmessage = (event) => {
      try {
        const message = JSON.parse(event.data);
        if (message.type === 'frame' || message.type === 'changed' || message.type === 'snapshot') poll();
      } catch { /* the fallback poll will retry */ }
    };
  }

  // Poll continuously: the independent extract panel only refreshes while it
  // is visible, but this bottom strip remains visible on every workbench tab.
  let loading = false;
  let pendingPoll = false;
  async function poll() {
    if (loading) {
      pendingPoll = true;
      return;
    }
    loading = true;
    try {
      const response = await fetch('/api/extraction');
      const board = await response.json();
      if (board?.ok) accept(board);
    } catch {
      /* the server may be restarting; the next poll will retry */
    } finally {
      loading = false;
      const refreshAgain = pendingPoll;
      pendingPoll = false;
      setTimeout(poll, refreshAgain ? 0 : 15000);
    }
  }
  window.addEventListener('storage', (event) => {
    if (event.key === 'sightline-mirror-signal') poll();
  });
  render();
  poll();
}
