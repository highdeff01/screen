// The Film tab: an animated video of this work, made by this console.
//
// The scenes come from what is already here — the suggestion in the Suggest tab,
// the files open, and the frames the mirror read — so nothing on screen is
// invented for the film. Every frame is drawn by a headless browser and written
// by ffmpeg; progress arrives through the same job stream the console uses for
// programs, and the finished MP4 plays and saves from this panel.
import { $, api, toast, ui } from './workbench.js';

const bar = $('#film-bar');
const note = $('#film-note');
const progress = $('#film-progress');
const player = $('#film-player');
const video = $('#film-video');
const meta = $('#film-meta');
const capLine = $('#film-cap');
const list = $('#films');

let pollTimer = null;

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
  video.src = url;
  video.load();
  $('#film-download').href = url;
  $('#film-download').download = name;
  meta.textContent = bytes ? `${name} · ${Math.round(bytes / 1024)} KB` : name;
}

async function refreshFilms() {
  try {
    const cap = await api('/api/workbench/films');
    capLineFor(cap);
    renderFilms(cap.films || []);
  } catch (error) {
    capLine.textContent = error.message;
  }
}

/**
 * The scenes for a film, from what this page already holds. A frame the mirror
 * read becomes a picture scene; the suggestion becomes the opening scene; the
 * open file becomes the closing scene.
 */
function scenesFromWork({ fromFrames = false } = {}) {
  const state = ui.state || {};
  const frames = (state.recentFrames || state.lastFrame ? [...(state.recentFrames || [])] : []).slice(-6);
  const scenes = [];
  const goal = ($('#suggest-text')?.value || '').trim();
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
      title: frame.app || frame.title || 'A screen the mirror read',
      lines: [at ? `read at ${at}` : 'what the reader saw', `${(frame.lines || []).length || frame.lines || 0} lines`].filter(Boolean),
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
  progress.hidden = false;
  bar.value = 0;
  note.textContent = 'starting…';
  clearInterval(pollTimer);
  const seen = new Set();
  const source = new EventSource(`/api/workbench/jobs/${encodeURIComponent(jobId)}/stream`);
  const stop = () => {
    source.close();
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
        } else if (/Wrote /.test(line)) {
          note.textContent = line.trim();
        }
      }
    }
    if (data.type === 'end') {
      stop();
      bar.value = 100;
      const job = data.job || {};
      const filmLine = [...seen].find((line) => line.startsWith('FILM '));
      if (job.status === 'done' && filmLine) {
        note.textContent = 'film ready';
        showFilm(filmLine.slice(5).trim(), filmLine.split('/').pop(), 0);
        refreshFilms();
        toast('Film ready — it plays here and saves as MP4.');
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
  const scenes = scenesFromWork({ fromFrames });
  if (!scenes.length) {
    toast('Nothing to film yet: write a suggestion or start the mirror so there are frames.', 'bad');
    return;
  }
  const title = $('#film-title').value.trim() || scenes[0].title || 'Sightline film';
  try {
    $('#make-film').disabled = true;
    $('#make-film-shots').disabled = true;
    const out = await api('/api/workbench/films', {
      method: 'POST',
      body: { title, size: $('#film-size').value, scenes, fps: 24 },
    });
    watchJob(out.job.id);
    toast(`Rendering ${out.scenes} scene${out.scenes === 1 ? '' : 's'} (about ${seconds(out.seconds)}).`);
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

// The tab is refreshed when it is opened, so a film made a moment ago is there.
document.addEventListener('click', (event) => {
  const tab = event.target.closest?.('[data-tab="film"]');
  if (tab) refreshFilms();
});

refreshFilms();
