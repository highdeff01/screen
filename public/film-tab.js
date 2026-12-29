// The Film tab: an animated video of this work, made by this console.
//
// The scenes come from what is already here — the suggestion in the Suggest tab,
// the files open, and the frames the mirror read — so nothing on screen is
// invented for the film. Every frame is drawn by a headless browser and written
// by ffmpeg; progress arrives through the same job stream the console uses for
// programs, and the finished MP4 plays and saves from this panel.
import { $, api, toast } from './workbench.js';

const bar = $('#film-bar');
const note = $('#film-note');
const progress = $('#film-progress');
const player = $('#film-player');
const video = $('#film-video');
const meta = $('#film-meta');
const capLine = $('#film-cap');
const sourcesLine = $('#film-sources');
const list = $('#films');

let pollTimer = null;
const jobSources = new Map();

const seconds = (value) => `${Math.round(Number(value) * 10) / 10}s`;

function capLineFor(cap) {
  if (!cap) return;
  const parts = [];
  parts.push(cap.ffmpeg?.ok ? `ffmpeg ✓ ${String(cap.ffmpeg.version).split(' ').slice(0, 3).join(' ')}` : 'ffmpeg missing — install it to write the film');
  parts.push(cap.browser?.ok ? 'browser ✓' : 'no Chrome or Edge — nothing to draw with');
  capLine.textContent = parts.join(' · ');
  capLine.classList.toggle('bad', !cap.ffmpeg?.ok || !cap.browser?.ok);
}

function renderFilms(films = []) {
  if (!list) return;
  list.innerHTML = '';
  if (!films.length) {
    list.innerHTML = '<p class="small dim">No films yet.</p>';
    return;
  }
  for (const film of films) {
    const row = document.createElement('div');
    row.className = 'film-row';
    const name = document.createElement('button');
    name.className = 'btn tiny ghost';
    name.textContent = film.name;
    name.addEventListener('click', () => showFilm(film.url, film.name, film.bytes));
    const size = document.createElement('span');
    size.className = 'hint';
    size.textContent = `${Math.round(film.bytes / 1024)} KB`;
    row.append(name, size);
    list.append(row);
  }
}

function showFilm(url, name, bytes) {
  player.hidden = false;
  // A slideshow is HTML: it is shown in a frame, not fed to the video element.
  const isSlideshow = /\.html($|\?)/i.test(url);
  const frame = $('#film-frame');
  if (frame) {
    frame.hidden = !isSlideshow;
    if (isSlideshow) frame.src = url;
  }
  video.hidden = isSlideshow;
  if (!isSlideshow) {
    video.src = url;
    video.load();
  } else {
    video.removeAttribute('src');
  }
  $('#film-download').href = url;
  $('#film-download').download = name;
  meta.textContent = bytes ? `${name} · ${Math.round(bytes / 1024)} KB` : name;
}

async function refreshFilms() {
  try {
    const [cap, mirror, jobState] = await Promise.all([
      api('/api/workbench/films'),
      api('/api/mirror').catch(() => ({ recentFrames: [] })),
      api('/api/workbench/jobs').catch(() => ({ jobs: [] })),
    ]);
    capLineFor(cap);
    renderFilms(cap.films || []);
    for (const job of (jobState.jobs || []).filter((item) => item.kind === 'film' && item.status === 'running')) watchJob(job.id);
    const frames = (mirror.recentFrames || []).filter((frame) => frame?.id);
    const unreadable = frames.filter((frame) => frame.readOk === false).length;
    sourcesLine.textContent = frames.length
      ? `${frames.length} Mirror screenshot${frames.length === 1 ? '' : 's'} available${unreadable ? ` · ${unreadable} kept despite OCR errors` : ''} · latest: ${frames.at(-1)?.label || frames.at(-1)?.app || 'screen'}`
      : 'No Mirror screenshots yet. Start Mirror and let it capture a screen first.';
    sourcesLine.classList.toggle('bad', !frames.length);
  } catch (error) {
    capLine.textContent = error.message;
  }
}

/**
 * The scenes for a film, from what this page already holds. A frame the mirror
 * read becomes a picture scene; the suggestion becomes the opening scene; the
 * open file becomes the closing scene.
 */
async function scenesFromWork({ fromFrames = false } = {}) {
  const mirror = await api('/api/mirror');
  const frames = (mirror.recentFrames || []).filter((frame) => frame?.id).slice(-6);
  const scenes = [];
  const goal = fromFrames ? '' : ($('#suggest-text')?.value || '').trim();
  if (goal) {
    scenes.push({
      title: 'The goal',
      lines: goal.split(/\n+/).slice(0, 3),
      seconds: 4,
      motion: 'rise',
    });
  }
  for (const frame of frames) {
    const at = frame.at ? new Date(frame.at).toLocaleTimeString() : '';
    scenes.push({
      title: frame.label || frame.app || frame.title || 'A screen captured by Mirror',
      lines: [at ? `captured at ${at}` : 'screen captured by Mirror', frame.readOk === false ? 'screenshot saved even though OCR failed' : 'screen read by Mirror', frame.laneName ? `project lane: ${frame.laneName}` : ''].filter(Boolean),
      image: `/api/mirror/frames/${encodeURIComponent(frame.id)}`,
      seconds: 3.2,
      motion: 'push',
    });
  }
  if (!fromFrames) {
    const open = $('#file-title')?.textContent || '';
    if (open && open !== 'No file open') {
      scenes.push({ title: open, lines: ['the file this film is about'], seconds: 3, motion: 'pan' });
    }
  }
  return scenes;
}

function watchJob(jobId) {
  if (!jobId || jobSources.has(jobId)) return;
  progress.hidden = false;
  bar.value = 0;
  note.textContent = 'starting…';
  clearInterval(pollTimer);
  const seen = new Set();
  const narration = [];
  const source = new EventSource(`/api/workbench/jobs/${encodeURIComponent(jobId)}/stream`);
  jobSources.set(jobId, source);
  const stop = () => {
    source.close();
    jobSources.delete(jobId);
    clearInterval(pollTimer);
  };
  source.addEventListener('message', (event) => {
    let data = null;
    try {
      data = JSON.parse(event.data);
    } catch {
      return;
    }
    if (data.type === 'chunk' && data.text) {
      for (const line of String(data.text).split('\n')) {
        if (!line.trim()) continue;
        seen.add(line);
        const frame = /frame (\d+)\/(\d+)/.exec(line);
        if (frame) {
          bar.value = (Number(frame[1]) / Number(frame[2])) * 100;
          note.textContent = `drawing frame ${frame[1]} of ${frame[2]} · ${line.split('·')[1]?.trim() || ''}`;
        } else if (/^FILM /.test(line)) {
          const url = line.slice(5).trim();
          showFilm(url, url.split('/').pop(), 0);
        } else if (/^\s+\d+\. /.test(line)) {
          // A scene's narration, as the job printed it while writing it.
          narration.push(line.trim());
        } else if (/Wrote /.test(line)) {
          note.textContent = line.trim();
        }
      }
    }
    if (data.type === 'end') {
      stop();
      bar.value = 100;
      const job = data.job || {};
      const filmLine = [...seen].find((line) => line.startsWith('FILM ')) || (job.output || '').split('\n').find((line) => line.startsWith('FILM '));
      if (job.status === 'done' && filmLine) {
        note.textContent = 'film ready';
        showFilm(filmLine.slice(5).trim(), filmLine.split('/').pop(), 0);
        refreshFilms();
        toast(
          narration.length
            ? `Film ready with ${narration.length} narrated scene${narration.length === 1 ? '' : 's'}.`
            : 'Film ready — it plays here and saves as MP4.'
        );
      } else if (job.status !== 'done') {
        note.textContent = 'the render stopped';
        toast('The film did not finish. The output panel names why.', 'bad');
      }
    }
  });
  source.addEventListener('error', () => {
    // The stream ends when the job ends; fall back to polling the job once so a
    // finished film is not missed if the last event was lost.
    stop();
    api(`/api/workbench/jobs/${encodeURIComponent(jobId)}`)
      .then((out) => {
        const job = out.job || {};
        const filmLine = (job.output || '').split('\n').find((line) => line.startsWith('FILM '));
        if (job.status === 'done' && filmLine) {
          note.textContent = 'film ready';
          showFilm(filmLine.slice(5).trim(), filmLine.split('/').pop(), 0);
          refreshFilms();
        }
      })
      .catch(() => {});
  });
}

async function makeFilm({ fromFrames = false } = {}) {
  let scenes;
  try {
    scenes = await scenesFromWork({ fromFrames });
  } catch (error) {
    toast(`Could not load the mirror screenshots: ${error.message}`, 'bad');
    return;
  }
  if (!scenes.length) {
    toast(fromFrames ? 'No Mirror screenshots are available yet. Start Mirror and capture a screen first.' : 'Nothing to film yet: write a suggestion or start Mirror so there are screenshots.', 'bad');
    return;
  }
  const title = $('#film-title').value.trim() || scenes[0].title || 'Sightline film';
  const narration = Boolean($('#film-narration')?.checked);
  const panels = Boolean($('#film-panels')?.checked);
  try {
    $('#make-film').disabled = true;
    $('#make-film-shots').disabled = true;
    const out = await api('/api/workbench/films', {
      method: 'POST',
      body: { title, size: $('#film-size').value, scenes, fps: 24, narration, panels, goal: ($('#suggest-text')?.value || '').trim() },
    });
    watchJob(out.job.id);
    toast(
      `Rendering ${out.scenes} scene${out.scenes === 1 ? '' : 's'}${narration ? ' with narration' : ''} (about ${seconds(out.seconds)}).`
    );
  } catch (error) {
    toast(error.message, 'bad');
    progress.hidden = true;
  } finally {
    $('#make-film').disabled = false;
    $('#make-film-shots').disabled = false;
  }
}

$('#make-film').addEventListener('click', () => makeFilm({}));
$('#make-film-shots').addEventListener('click', () => makeFilm({ fromFrames: true }));

document.addEventListener('sightline:film-job', (event) => {
  if (event.detail?.id) watchJob(event.detail.id);
});

// A slideshow is the same scenes as one HTML file: steppable, printable, and
// with the mirror's pictures inlined so it opens anywhere.
$('#make-slides')?.addEventListener('click', async () => {
  const scenes = await scenesFromWork({});
  if (!scenes.length) {
    toast('Nothing to show yet: write a suggestion or start the mirror so there are frames.', 'bad');
    return;
  }
  const title = $('#film-title').value.trim() || scenes[0].title || 'Sightline slideshow';
  const narration = Boolean($('#film-narration')?.checked);
  const panels = Boolean($('#film-panels')?.checked);
  try {
    $('#make-slides').disabled = true;
    progress.hidden = false;
    bar.value = 40;
    note.textContent = narration ? 'writing the narration…' : 'building the slides…';
    const out = await api('/api/workbench/slideshows', {
      method: 'POST',
      body: { title, scenes, narration, panels, goal: ($('#suggest-text')?.value || '').trim() },
    });
    bar.value = 100;
    note.textContent = `${out.scenes} slides · ${out.pictures} picture${out.pictures === 1 ? '' : 's'} · ${out.narrated} narrated`;
    showFilm(out.url, out.name, 0);
    refreshFilms();
    toast('Slideshow ready — step through it with ← →, print with P.');
  } catch (error) {
    toast(error.message, 'bad');
    progress.hidden = true;
  } finally {
    $('#make-slides').disabled = false;
  }
});

// The tab is refreshed when it is opened, so a film made a moment ago is there.
document.addEventListener('click', (event) => {
  const tab = event.target.closest?.('[data-tab="film"]');
  if (tab) refreshFilms();
});

refreshFilms();

if ('EventSource' in window) {
  const mirrorEvents = new EventSource('/api/mirror/stream');
  let refreshTimer = null;
  mirrorEvents.onmessage = (event) => {
    try {
      const message = JSON.parse(event.data);
      if (!['frame', 'changed', 'snapshot'].includes(message.type)) return;
      clearTimeout(refreshTimer);
      refreshTimer = setTimeout(refreshFilms, 220);
    } catch { /* a later mirror event will refresh the source list */ }
  };
}
