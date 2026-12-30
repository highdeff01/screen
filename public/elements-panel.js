// What the reader took off the screens.
//
// Left: the frames that mattered, with a box drawn over each line of text it
// found. Right: every element as one line — what it says, the file and version
// it belongs to, what the screen is asking for, and the goal it serves — plus
// what to do about it. It keeps reading while the page is open, so a new frame
// or a new version shows up without a reload.
const $ = (selector) => document.querySelector(selector);

const root = $('#el-list');
if (root) {
  const esc = (value) =>
    String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const time = (at) =>
    at ? new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—';

  const state = {
    board: null,
    open: '',
    boxes: true,
    busy: false,
    rev: '',
    timer: 0,
  };

  /* ------------------------------------------------------------- pictures */

  // A frame with its boxes: the picture at its own aspect, one absolutely
  // placed div per line the reader found, sized in percentages.
  function frameView(frame, { big = false } = {}) {
    const boxes = state.boxes
      ? (frame.items || [])
          .map(
            (item, index) => `<span class="el-box ${esc(item.role)}" style="left:${(item.box.xp * 100).toFixed(3)}%;top:${(item.box.yp * 100).toFixed(3)}%;width:${(item.box.wp * 100).toFixed(3)}%;height:${(item.box.hp * 100).toFixed(3)}%" title="${esc(item.text)}"></span>`
          )
          .join('')
      : '';
    return `<div class="el-shot ${big ? 'big' : ''}">
      <img src="${esc(frame.image)}?v=${encodeURIComponent(frame.id)}" alt="${esc(`${frame.app} at ${time(frame.at)}`)}" loading="lazy" />
      ${boxes}
      <span class="el-shot-tag">${esc(frame.app)} · ${esc(time(frame.at))} · ${frame.elements || 0} line${frame.elements === 1 ? '' : 's'}</span>
    </div>`;
  }

  /* ------------------------------------------------------------- the list */

  function elementRow(item, index) {
    const version =
      item.versions > 0
        ? `v${item.version}${item.lastSavedAt ? ` · saved ${time(item.lastSavedAt)}` : ''}`
        : 'no version yet';
    return `<div class="el-item ${esc(item.role)}" data-item="${index}">
      <div class="el-line1">
        <span class="el-role">${esc(item.role)}</span>
        <span class="el-text" title="${esc(item.text)}">${esc(item.label)}</span>
        <span class="el-seen">${item.seen > 1 ? `seen on ${item.seen} frames` : 'on 1 frame'}</span>
      </div>
      <div class="el-line2">
        <span class="el-k">file</span><span class="el-v">${esc(item.file || 'not named on screen')}</span>
        <span class="el-k">version</span><span class="el-v">${esc(version)}</span>
      </div>
      <div class="el-line3">
        <span class="el-k">intent</span><span class="el-v">${esc(item.intent)}</span>
      </div>
      <div class="el-line4">
        <span class="el-k">goal</span><span class="el-v">${esc(item.goal || '—')}</span>
      </div>
      <div class="el-suggest">↳ ${esc(item.suggestion)}</div>
    </div>`;
  }

  function render() {
    const board = state.board;
    if (!board) return;
    $('#el-goal').textContent = board.goal?.goal ? `goal: ${board.goal.goal}` : 'no goal set on the lane yet';

    const checks = (board.checks || [])
      .map((check) => `<span class="el-check ${esc(check.level)}">${esc(check.text)}</span>`)
      .join('');
    $('#el-checks').innerHTML = checks;

    const stats = board.stats || {};
    $('#el-stats').textContent = `${stats.read || 0} of ${stats.frames || 0} screens read · ${stats.elements || 0} lines · ${stats.versions || 0} versions kept${
      stats.failed ? ` · ${stats.failed} unreadable` : ''
    }`;

    const frames = board.important || [];
    const open = frames.find((frame) => frame.id === state.open) || frames[0] || null;
    $('#el-frames').innerHTML = open
      ? `${frameView(open, { big: true })}
         <div class="el-thumbs">
           ${frames
             .map(
               (frame) => `<button class="el-thumb ${frame.id === open.id ? 'active' : ''}" data-frame="${esc(frame.id)}" title="${esc(`${frame.app} · ${time(frame.at)}`)}">
                 <img src="${esc(frame.image)}?v=${encodeURIComponent(frame.id)}" alt="" loading="lazy" />
                 <span>${esc(time(frame.at))}${frame.fresh ? ` · +${frame.fresh} new` : ''}</span>
               </button>`
             )
             .join('')}
         </div>`
      : `<div class="el-empty">No screen has been read yet. Start the mirror and this fills in.</div>`;

    const items = board.items || [];
    root.innerHTML = items.length
      ? items.map(elementRow).join('')
      : `<div class="el-empty">${
          board.stats?.frames
            ? 'The screens it read had no readable text on them (a desktop wallpaper, a blank window). Open the program the lane is working on and read again.'
            : 'Nothing to read yet.'
        }</div>`;
  }

  /* ------------------------------------------------------------ behaviour */

  function selectFrame(id) {
    state.open = id;
    render();
  }

  $('#el-frames').addEventListener('click', (event) => {
    const thumb = event.target.closest('[data-frame]');
    if (thumb) selectFrame(thumb.dataset.frame);
  });

  root.addEventListener('click', (event) => {
    const row = event.target.closest('[data-item]');
    if (!row) return;
    const item = (state.board?.items || [])[Number(row.dataset.item)];
    if (!item) return;
    // Clicking a line shows the picture it came from, so the box can be seen.
    if (item.frameId) selectFrame(item.frameId);
  });

  $('#el-boxes')?.addEventListener('change', (event) => {
    state.boxes = event.target.checked;
    render();
  });

  async function load({ force = false } = {}) {
    if (state.busy) return;
    state.busy = true;
    if (force) $('#el-refresh')?.classList.add('busy');
    try {
      const response = await fetch(`/api/workbench/elements${force ? '?fresh=1' : ''}`, { cache: 'no-store' });
      const board = await response.json();
      if (!board?.ok) return;
      if (board.rev !== state.rev || force) {
        state.rev = board.rev;
        state.board = board;
        render();
      }
    } catch {
      /* the next pass tries again */
    } finally {
      state.busy = false;
      $('#el-refresh')?.classList.remove('busy');
    }
  }

  $('#el-refresh')?.addEventListener('click', () => load({ force: true }));

  load();
  // Read again on its own: new frames arrive as the mirror runs, and the loop
  // is what keeps the list honest about the screen as it changes.
  state.timer = window.setInterval(() => {
    if (!document.hidden) load();
  }, 15000);
}
