// The strip listens to what the workbench already read. If the extraction
// poll has not started (the Extracted tab was never opened), this one slow
// read fills the strip, and stops once the workbench takes over.
const $ = (selector) => document.querySelector(selector);
const strip = $('#frame-strip-list');
if (strip) {
  const esc = (value) =>
    String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const time = (at) => (at ? new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—');
  const state = { rev: '', open: '', frames: [] };
  const head = $('#frame-strip-head');
  const viewer = $('#frame-viewer');
  const viewerImage = $('#frame-viewer-img');
  const viewerMeta = $('#frame-viewer-meta');

  function render(frames = []) {
    state.frames = frames;
    const newest = frames[0] || null;
    head.textContent = frames.length
      ? `${frames.length} frame${frames.length === 1 ? '' : 's'} read${newest ? ` · newest ${newest.app} at ${time(newest.at)}` : ''}`
      : 'no frames yet — start the mirror and it fills in';
    if (!frames.length) {
      strip.innerHTML = `<div class="frame-empty">The frames the mirror read appear here, oldest first: the pictures its labels came from.</div>`;
      return;
    }
    strip.innerHTML = frames
      .map(
        (frame) => `<button class="frame-card ${frame.id === state.open ? 'active' : ''}" data-frame="${esc(frame.id)}" title="${esc(`${frame.app} · ${time(frame.at)}`)}">
          <img src="${esc(frame.image)}?v=${encodeURIComponent(frame.id)}" alt="${esc(`${frame.app} at ${time(frame.at)}`)}" loading="lazy" />
          <span class="frame-label">${esc(frame.app)}</span>
          <span class="frame-at">${esc(time(frame.at))}</span>
        </button>`
      )
      .join('');
  }

  function openFrame(id) {
    const frame = state.frames.find((item) => item.id === id);
    if (!frame) return;
    state.open = id;
    viewer.hidden = false;
    viewerImage.src = `${frame.image}?v=${encodeURIComponent(frame.id)}`;
    viewerMeta.textContent = `${frame.app} · ${time(frame.at)}`;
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
  $('#frame-viewer-close')?.addEventListener('click', closeViewer);
  $('#frame-viewer-open')?.addEventListener('click', () => {
    if (viewerImage.src) window.open(viewerImage.src, '_blank', 'noopener');
  });

  function accept(board) {
    const frames = Array.isArray(board?.frames) ? board.frames : [];
    const rev = frames.map((frame) => frame.id).join(',');
    if (rev === state.rev) return true;
    state.rev = rev;
    if (state.open && !frames.some((frame) => frame.id === state.open)) closeViewer();
    render(frames);
    return true;
  }

  let takenOver = false;
  window.addEventListener('sightline:extraction', (event) => {
    takenOver = true;
    accept(event.detail);
  });

  // One read at load; then a slow one only while nothing else is feeding it.
  let tries = 0;
  async function poll() {
    if (takenOver || tries > 20) return;
    tries += 1;
    try {
      const response = await fetch('/api/extraction');
      const board = await response.json();
      if (board?.ok) accept(board);
    } catch {
      /* the console may still be starting; the next try is a few seconds away */
    }
    setTimeout(poll, 4000);
  }
  render([]);
  poll();
}
