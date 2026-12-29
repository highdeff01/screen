// The update loop, on screen: what the last pass found, what it would change,
// and what it actually changed. "Check" only looks; "Write" puts a suggestion
// into the file that owns each element, which always keeps a version first.
const $ = (selector) => document.querySelector(selector);

const root = $('#up-list');
if (root) {
  const esc = (value) =>
    String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const toast = (text) => {
    const old = document.getElementById('up-toast');
    if (old) old.remove();
    const box = document.createElement('div');
    box.id = 'up-toast';
    box.className = 'up-toast';
    box.textContent = text;
    document.body.appendChild(box);
    setTimeout(() => box.remove(), 4000);
  };
  const time = (at) => (at ? new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—');
  const state = { data: null, busy: false, open: '', attempts: 2, test: true, fix: false };

  async function api(path, options) {
    const response = await fetch(path, { cache: 'no-store', ...options });
    return response.json().catch(() => null);
  }

  function render() {
    const data = state.data;
    if (!data) return;
    const loop = data.loop || {};
    const latest = data.latest;
    $('#up-loop').textContent = loop.running
      ? `watching every ${Math.round((loop.everyMs || 0) / 1000)}s · ${loop.passes} pass${loop.passes === 1 ? '' : 'es'}${loop.write ? ' · writing' : ' · check only'}`
      : 'not watching';
    $('#up-stats').textContent = `${data.stats.runs} pass${data.stats.runs === 1 ? '' : 'es'} · ${data.stats.written} suggestions kept · ${data.stats.verified} verified in the file · ${data.stats.crossReferenced} built on an earlier one`;

    if (!latest) {
      root.innerHTML = `<div class="up-empty">No pass yet. Press Check to read the screens and see what it would change.</div>`;
      return;
    }
    const checks = (latest.checks || []).map((check) => `<span class="up-check ${esc(check.level)}">${esc(check.text)}</span>`).join('');
    const rows = (latest.suggestions || [])
      .map((item, index) => {
        const written = item.written ? `<span class="up-tag ok">in the file${item.line ? ` · line ${item.line}` : ''}</span>` : `<span class="up-tag">would add a line</span>`;
        const verified = item.verified === true ? '<span class="up-tag ok">checked</span>' : item.verified === false ? '<span class="up-tag bad">did not land</span>' : '';
        return `<div class="up-item ${esc(item.role)}" data-suggestion="${index}">
          <div class="up-line1"><span class="up-role">${esc(item.role)}</span><span class="up-el" title="${esc(item.element)}">${esc(item.element)}</span>${written}${verified}</div>
          <div class="up-line2"><span class="up-k">file</span><span class="up-v">${esc(item.file || '—')}</span></div>
          <div class="up-line3"><span class="up-k">note</span><span class="up-v">${esc(item.note)}</span></div>
          ${item.repeatOf ? `<div class="up-line3"><span class="up-k">after</span><span class="up-v">said before as ${esc(item.repeatOf)}</span></div>` : ''}
          ${item.error ? `<div class="up-line3"><span class="up-v bad">${esc(item.error)}</span></div>` : ''}
        </div>`;
      })
      .join('');
    const skipped = (latest.skipped || []).length
      ? `<div class="up-skip">${esc((latest.skipped || []).map((item) => `${item.element}: ${item.why}`).join(' · '))}</div>`
      : '';
    const fixed = latest.fix && latest.fix.applied
      ? `<div class="up-tests ${latest.fix.passed ? 'ok' : 'bad'}\">${latest.fix.passed ? '✓' : '✗'} model fix applied${latest.fix.why ? ` · ${esc(latest.fix.why)}` : ''}${latest.fix.passed ? '' : ` · ${esc(String(latest.fix.note || '').slice(0, 240))}`}</div>`
      : latest.fix && latest.fix.why
        ? `<div class="up-tests\">no fix applied · ${esc(latest.fix.why)}</div>`
        : '';
    const tests = latest.tests
      ? `<div class="up-tests ${latest.tests.passed ? 'ok' : 'bad'}">${latest.tests.passed ? '✓ tests pass' : '✗ tests fail'} · ${esc(latest.tests.command || '')} · attempt ${latest.attempts || 1}${latest.retry ? ` · retry note ${latest.retry.verified ? 'in the file' : 'not written'}${latest.retry.secondAttempt ? ` · second run ${latest.retry.secondAttempt.passed ? 'passes' : 'still fails'}` : ''}` : ''}${latest.tests.passed || !latest.tests.tail ? '' : `<pre>${esc(String(latest.tests.tail).slice(0, 700))}</pre>`}</div>`
      : '';
    root.innerHTML = `${checks}${rows || '<div class="up-empty">Nothing on the screens needs a change.</div>'}${skipped}${fixed}${tests}`;
  }

  async function load() {
    const data = await api('/api/workbench/updates');
    if (data?.ok) {
      state.data = data;
      render();
    }
  }

  async function pass({ write = false } = {}) {
    if (state.busy) return;
    state.busy = true;
    $('#up-check').disabled = true;
    $('#up-write').disabled = true;
    try {
      const out = await api('/api/workbench/updates', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ write, limit: 4, test: state.test, attempts: state.attempts, fix: state.fix }),
      });
      if (out?.state) {
        state.data = out.state;
        render();
      }
    } finally {
      state.busy = false;
      $('#up-check').disabled = false;
      $('#up-write').disabled = false;
    }
  }

  $('#up-check')?.addEventListener('click', () => pass({ write: false }));
  $('#up-write')?.addEventListener('click', () => {
    // Writing changes files, so it says what it will touch and waits for a yes.
    const latest = state.data?.latest;
    const target = latest?.suggestions?.[0]?.file;
    if (!target) {
      pass({ write: true });
      return;
    }
    if (window.confirm(`Write the suggestions into ${target} (and any other files the elements belong to)?\n\nEvery file keeps a version first, and each change can be reverted from the workbench.`)) {
      pass({ write: true });
    }
  });

  $('#up-loop-toggle')?.addEventListener('click', async () => {
    const running = state.data?.loop?.running;
    const out = await api('/api/workbench/updates/loop', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ running: !running, everyMs: 60000, write: false }),
    });
    if (out?.state) {
      state.data = out.state;
      render();
    }
  });

  const fixBox = document.getElementById('up-fix');
  if (fixBox) {
    fixBox.checked = state.fix;
    fixBox.addEventListener('change', () => {
      state.fix = fixBox.checked;
      if (state.fix) toast('A fix keeps a version and is applied by the model; run the tests again after.');
    });
  }

  const testBox = document.getElementById('up-test');
  if (testBox) {
    testBox.checked = state.test;
    testBox.addEventListener('change', () => {
      state.test = testBox.checked;
    });
  }

  load();
  window.setInterval(() => {
    if (!document.hidden) load();
  }, 20000);
}
